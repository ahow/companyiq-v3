// I69 — LLM Passage Rescoring
//
// Motivation: BM25 keyword density does not reliably surface the definitive
// evidentiary passage for a measure inside a large corporate document. Truth-
// baseline validation on fw9 (batch 1109 vs primary sources for 6 companies)
// showed 100% precision but only 26% recall — the app was systematically
// missing evidence that exists in the corpus but does not win BM25 selection.
//
// This module re-ranks the top BM25 candidates using a cheap LLM (DeepSeek),
// which evaluates each candidate for evidentiary relevance to the measure's
// scoring guidance rather than keyword density.
//
// The rescoring is:
//   - Framework-agnostic: uses only measure.title, measure.definition, and
//     measure.scoringGuidance from the framework schema. No topic literals.
//   - Optional: gated by RETRIEVAL_LLM_RESCORE env flag. Off by default.
//   - Cached: results keyed on (measureId, chunkTextHash) so replays are free.
//   - Deterministic (temperature=0).
//   - Bounded: at most one LLM call per measure per company (batched candidates).
//
// The blended final score is 0.3 * BM25_normalized + 0.7 * LLM_score, tunable
// via env. The 0.7 weight on the LLM reflects that BM25 has already been shown
// to under-rank definitive-evidence passages; letting the LLM dominate is the
// point of the change.

import { createHash } from "crypto";
import { buildBM25Index, bm25Score, chunkDocuments, tokenize, type Chunk, type EvidencePack, type BM25Index, type ChunkRankAudit, type ChunkRankAuditEntry } from "./passage-retrieval.js";
import type { FrameworkMeasure } from "../../shared/schema.js";
// RETRIEVAL_PRIMARY_DISCLOSURE (re-ranking fix): flags + primary-disclosure helpers.
// All new behaviour below is gated behind retrievalPrimaryDisclosureEnabled(); with
// the profile OFF the pre-existing combinedText-rebuild path runs unchanged.
import { retrievalPrimaryDisclosureEnabled, rpdForceIncludePerMeasureCap, rpdForceIncludeChunksPerDoc } from "./scoring-fix-flags.js";
import { isJunkDoc as rpdIsJunkDoc, isPrimaryDisclosureTier as rpdIsPrimaryDisclosureTier } from "../../shared/retrieval-primary-disclosure.js";

// I70: default flipped from opt-in to opt-out. Batch 1114 vs primary-source
// truth baseline (25 companies × 34 measures = 850 cells, 2026-08-24) showed
// recall +6.3 pts (19% → 25%), F1 +25% relative, precision -2.8 pts (mostly
// borderline calls). Rescoring is now ON by default; set RETRIEVAL_LLM_RESCORE=0
// to disable per-deployment.
const RESCORE_ENABLED = process.env.RETRIEVAL_LLM_RESCORE !== "0" && process.env.RETRIEVAL_LLM_RESCORE !== "false";
const RESCORE_MODEL = process.env.RETRIEVAL_LLM_RESCORE_MODEL || "deepseek";
const RESCORE_CANDIDATES = parseInt(process.env.RETRIEVAL_LLM_RESCORE_CANDIDATES || "30", 10);
const RESCORE_BM25_WEIGHT = parseFloat(process.env.RETRIEVAL_LLM_RESCORE_BM25_WEIGHT || "0.3");
const RESCORE_MAX_CHARS_PER_CANDIDATE = parseInt(process.env.RETRIEVAL_LLM_RESCORE_MAX_CHARS || "600", 10);
// Task D — deterministic ranking layer. The rescore completion is temperature 0
// but was UNSEEDED, so chunk selection churned run-to-run. Seed it (and ONLY it,
// not the scoring model) for a stable ranking. RETRIEVAL_LLM_RESCORE_SEED, default
// 42. Providers that support seed (see ai-providers.ts) honour it; ones that
// ignore seed are unaffected (they were already non-deterministic).
const RESCORE_SEED = parseInt(process.env.RETRIEVAL_LLM_RESCORE_SEED || "42", 10);

// I71 — FULL-DOCUMENT ACCESS FOR SMALL TOPIC-PRIMARY DOCS.
// When a document classified as topic-primary is small enough to fit in the
// pack budget, include its ENTIRE text rather than BM25-selected chunks. This
// bypasses chunk-selection failures entirely for narrow AI-policy PDFs, board
// charters, dedicated ESG policy documents, etc. — the specific documents that
// were being under-mined in fw9 batches (Bell RAI Policy, BCE proxy AI
// paragraphs, AXA Responsible AI page, FactSet GenAI Governance policy).
// The default 40000 char ceiling roughly matches a 15-page policy PDF or a
// ~10K-word governance section — the natural upper bound of a dedicated
// framework artefact. Larger documents (multi-hundred-page 10-Ks, integrated
// annual reports) still go through BM25 + LLM rescoring as before.
const FULL_DOC_ENABLED = process.env.RETRIEVAL_FULL_DOC_ACCESS !== "0" && process.env.RETRIEVAL_FULL_DOC_ACCESS !== "false";
const FULL_DOC_MAX_CHARS = parseInt(process.env.RETRIEVAL_FULL_DOC_MAX_CHARS || "40000", 10);
// Cap the number of full-doc inclusions per measure so a corpus with many
// small topic-primary docs cannot swallow the pack.
const FULL_DOC_MAX_PER_MEASURE = parseInt(process.env.RETRIEVAL_FULL_DOC_MAX_PER_MEASURE || "2", 10);

export function isRescoreEnabled(): boolean { return RESCORE_ENABLED; }

// In-process cache keyed by (measureId + chunkText hash). Postgres cache is a
// future extension. This alone is sufficient because the same chunk is often
// scored across companies (SEC boilerplate) and the same measure runs 25x
// per batch on different companies with mostly-disjoint chunks; a shared
// per-process map still cuts duplicated calls.
const rescoreCache = new Map<string, number>();
function cacheKey(measureId: string, chunkText: string): string {
  const h = createHash("sha256").update(chunkText).digest("hex").slice(0, 24);
  return `${measureId}::${h}`;
}

interface Candidate {
  idx: number;         // index into the source chunks array
  chunk: Chunk;
  bm25: number;        // raw BM25 score for the measure
  llm?: number;        // LLM-assigned evidence score 0..10 (assigned after rescoring)
}

// B2 (retrieval determinism): a STABLE total-ordering key for a chunk, used as a
// tie-break so that equal primary scores never leave the final order dependent on
// the input array order (which can shift run-to-run as docs are re-fetched). Key
// is (docUrl, docIndex, seqInDoc, text) — all content-stable, GENERIC.
export function stableChunkKey(chunk: Chunk, idx: number): string {
  return [
    (chunk.docUrl || "").toLowerCase(),
    String(chunk.docIndex ?? 0).padStart(6, "0"),
    String(chunk.seqInDoc ?? 0).padStart(6, "0"),
    String(idx).padStart(6, "0"),
  ].join("\u0000");
}
export function compareStableByChunk(a: { chunk: Chunk; idx: number }, b: { chunk: Chunk; idx: number }): number {
  const ka = stableChunkKey(a.chunk, a.idx);
  const kb = stableChunkKey(b.chunk, b.idx);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

// Score all chunks with BM25 for the given measure and return top-N candidates.
function selectTopBM25Candidates(chunks: Chunk[], bm25Index: BM25Index, measure: FrameworkMeasure, topN: number): Candidate[] {
  const queryText = [measure.title || "", measure.definition || "", ...((measure as any).evidenceKeywords || [])].join(" ");
  const q = tokenize(queryText);
  const scored: Candidate[] = chunks.map((chunk, idx) => ({ idx, chunk, bm25: bm25Score(q, idx, bm25Index) }));
  // B2: primary by BM25 desc, then STABLE tie-break so equal scores are ordered
  // deterministically regardless of input array order.
  scored.sort((a, b) => (b.bm25 - a.bm25) || compareStableByChunk(a, b));
  return scored.slice(0, topN).filter(c => c.bm25 > 0 || c.chunk.text.length > 0);
}

// Build the rescoring prompt. Frames the measure with its Yes rule so the LLM
// judges evidentiary relevance to the SPECIFIC criterion, not just topical
// relevance.
function buildRescorePrompt(measure: FrameworkMeasure, candidates: Candidate[]): { system: string; user: string } {
  const sg: any = measure.scoringGuidance || {};
  const yesRule = (typeof sg === "string" ? "" : (sg.yes || "")) || "Specific evidence directly answering the question.";
  const exclusions = (typeof sg === "string" ? [] : (sg.explicit_exclusions || [])) as string[];

  const system = "You are a strict evidence-relevance judge for corporate disclosure assessment. Given a scoring question, its YES rule, and a list of candidate text passages retrieved from the company's public documents, score each passage 0-10 for how directly it would support a YES verdict. High scores go only to passages containing specific, verbatim evidence of what the YES rule requires. Low scores go to passages that mention the topic without providing the specific evidence the rule requires. Return valid JSON only.";

  const rulesBlock = [
    `Question: ${measure.title || ""}`,
    `Definition: ${(measure.definition || "").slice(0, 400)}`,
    `YES rule: ${yesRule.slice(0, 400)}`,
    exclusions.length > 0 ? `Exclusions (score 0-2 if the passage matches an exclusion): ${exclusions.slice(0, 3).map(e => e.slice(0, 100)).join(" | ")}` : "",
  ].filter(Boolean).join("\n");

  const passages = candidates.map((c, i) => {
    const t = c.chunk.text.replace(/\s+/g, " ").trim().slice(0, RESCORE_MAX_CHARS_PER_CANDIDATE);
    return `[${i}] ${t}`;
  }).join("\n\n");

  const user = `${rulesBlock}

Score each of the following candidate passages 0-10 on evidentiary relevance to the YES rule. Return JSON array only:
[{"id":0,"s":<0-10>},{"id":1,"s":<0-10>},...]

Passages:
${passages}`;

  return { system, user };
}

// Parse the LLM response into a scores map. Robust to markdown code blocks and
// stray text.
function parseLLMScores(raw: string, n: number): Map<number, number> {
  const out = new Map<number, number>();
  const cleaned = raw.replace(/```json\s*|\s*```/g, "").trim();
  const arrayMatch = cleaned.match(/\[[\s\S]*\]/);
  if (!arrayMatch) return out;
  try {
    const arr = JSON.parse(arrayMatch[0]);
    if (Array.isArray(arr)) {
      for (const item of arr) {
        const id = typeof item?.id === "number" ? item.id : (typeof item?.i === "number" ? item.i : null);
        const s = typeof item?.s === "number" ? item.s : (typeof item?.score === "number" ? item.score : null);
        if (id !== null && s !== null && id >= 0 && id < n) {
          out.set(id, Math.max(0, Math.min(10, s)));
        }
      }
    }
  } catch { /* fall through */ }
  return out;
}

// Async: call the LLM to score the candidates. Returns Map<candidateIdx, llmScore>
// where candidateIdx is the position in the input array (0..n-1).
async function scoreCandidatesWithLLM(measure: FrameworkMeasure, candidates: Candidate[]): Promise<Map<number, number>> {
  const { completeWithFallback } = await import("./ai-providers.js");

  // Check per-chunk cache first; batch only uncached items.
  const uncachedIndexes: number[] = [];
  const scores = new Map<number, number>();
  for (let i = 0; i < candidates.length; i++) {
    const key = cacheKey(measure.measureId, candidates[i].chunk.text);
    if (rescoreCache.has(key)) scores.set(i, rescoreCache.get(key)!);
    else uncachedIndexes.push(i);
  }
  if (uncachedIndexes.length === 0) return scores;

  const toScore = uncachedIndexes.map((globalIdx, localIdx) => ({ globalIdx, localIdx, cand: candidates[globalIdx] }));

  const localBatch: Candidate[] = toScore.map(t => t.cand);
  const { system, user } = buildRescorePrompt(measure, localBatch);

  let raw = "";
  try {
    const resp = await completeWithFallback(RESCORE_MODEL, {
      system,
      prompt: user,
      maxTokens: 2048,
      temperature: 0,
      json: true,
      seed: RESCORE_SEED, // Task D: seed the ranking layer only (not the scoring model)
    });
    raw = resp.text || "";
  } catch (err: any) {
    console.warn(`[llm-rescore] ${measure.measureId}: LLM call failed (${err?.message || err}); falling back to BM25 order`);
    return scores; // fall back: uncached candidates get no LLM score, blended score will fall back to BM25
  }

  const parsed = parseLLMScores(raw, toScore.length);
  if (parsed.size === 0) {
    console.warn(`[llm-rescore] ${measure.measureId}: LLM returned no parseable scores (raw ${raw.length} chars); falling back to BM25`);
    return scores;
  }
  // Map local ids back to global candidate indexes and cache
  for (const [localId, score] of parsed) {
    const t = toScore[localId];
    if (!t) continue;
    scores.set(t.globalIdx, score);
    rescoreCache.set(cacheKey(measure.measureId, t.cand.chunk.text), score);
  }
  return scores;
}

// I71 helper: reconstruct full-document texts from chunks, filter to topic-primary
// docs under FULL_DOC_MAX_CHARS. Returns Map<docIndex, {url, text, len}>.
// `liftPrimaryCap` (RETRIEVAL_PRIMARY_DISCLOSURE): when true, documents identified
// as PRIMARY disclosures (annual report / URD / 10-K/20-F / proxy / filing host,
// via isPrimaryDisclosureTier) are NOT subject to the FULL_DOC_MAX_CHARS ceiling —
// a primary disclosure may legitimately exceed 40k chars. Non-primary docs keep the
// 40k cap. Defaults false, so with the profile OFF behaviour is byte-identical.
function buildSmallTopicPrimaryFullDocs(chunks: Chunk[], topicPrimaryDocUrls: string[] | undefined, liftPrimaryCap: boolean = false): Map<number, { url: string; text: string; len: number }> {
  const out = new Map<number, { url: string; text: string; len: number }>();
  if (!FULL_DOC_ENABLED) return out;
  if (!topicPrimaryDocUrls || topicPrimaryDocUrls.length === 0) return out;

  const normUrl = (u?: string) => (u || "").trim().toLowerCase().replace(/[#?].*$/, "").replace(/\/$/, "");
  const tpNormSet = new Set<string>(topicPrimaryDocUrls.map(normUrl).filter(u => u.length > 0));

  // Group chunks by docIndex, preserving seqInDoc order
  const byDoc = new Map<number, Chunk[]>();
  for (const c of chunks) {
    if (!tpNormSet.has(normUrl(c.docUrl))) continue;
    const list = byDoc.get(c.docIndex) || [];
    list.push(c);
    byDoc.set(c.docIndex, list);
  }

  for (const [docIndex, docChunks] of byDoc) {
    docChunks.sort((a, b) => (a.seqInDoc ?? 0) - (b.seqInDoc ?? 0));
    const text = docChunks.map(c => c.text).join("\n\n");
    if (text.length === 0) continue;
    // RETRIEVAL_PRIMARY_DISCLOSURE: lift the per-doc ceiling for primary disclosures.
    const isPrimary = liftPrimaryCap && rpdIsPrimaryDisclosureTier(docChunks[0].docUrl, docChunks[0].docTitle);
    if (isPrimary || text.length <= FULL_DOC_MAX_CHARS) {
      out.set(docIndex, { url: docChunks[0].docUrl || "", text, len: text.length });
    }
  }
  return out;
}

// Public: re-rank the candidates of an evidence pack using LLM rescoring. Returns
// a new EvidencePack whose text and chunkCount reflect the new ranking. If the
// LLM call fails, returns the original pack unchanged.
// I74: pack budgets are env-tunable so we can test wider packs without a code
// change. Defaults match passage-retrieval.ts's EVIDENCE_MAX_CHARS/TOP_K.
// B3 (retrieval recall): defaults raised (top-k 30→45, max-chars 30000→45000) to
// favour recall so on-topic evidence is less likely to be cut before scoring. Still
// env-overridable and kept consistent with passage-retrieval.ts / analyzer.ts.
const RESCORE_DEFAULT_BUDGET_CHARS = parseInt(process.env.RETRIEVAL_EVIDENCE_MAX_CHARS || "45000", 10);
const RESCORE_DEFAULT_BUDGET_CHUNKS = parseInt(process.env.RETRIEVAL_EVIDENCE_TOP_K || "45", 10);

export async function rescorePackWithLLM(
  pack: EvidencePack,
  measure: FrameworkMeasure,
  combinedText: string,
  budgetChars: number = RESCORE_DEFAULT_BUDGET_CHARS,
  budgetChunks: number = RESCORE_DEFAULT_BUDGET_CHUNKS,
  topicPrimaryDocUrls?: string[],
  // RETRIEVAL_PRIMARY_DISCLOSURE (re-ranking fix): the ORDERED candidate chunks the
  // profile pack builder already selected for THIS measure (with its primary-
  // disclosure reserve / junk filter / recency). When present AND the profile is ON,
  // we RE-RANK these candidates instead of rebuilding a fresh BM25 pool from
  // combinedText. Absent OR profile OFF → the pre-existing combinedText path runs
  // unchanged (byte-identical).
  profileCandidates?: Chunk[],
): Promise<EvidencePack> {
  if (!RESCORE_ENABLED) return pack;
  if (!pack.text || pack.text.length === 0) return pack;

  // RETRIEVAL_PRIMARY_DISCLOSURE: re-rank the profile-built candidate set rather
  // than rebuilding from combinedText. Only taken when the master flag is ON AND
  // the profile builder supplied its candidates. Everything else is the literal
  // pre-existing path below.
  const useProfileRerank = retrievalPrimaryDisclosureEnabled() && Array.isArray(profileCandidates) && profileCandidates.length > 0;

  let chunks: Chunk[];
  let candidates: Candidate[];
  if (useProfileRerank) {
    // Re-rank the candidates the profile pack builder selected. Keep the junk
    // filter applied (defensive — the profile builder already drops junk, but a
    // candidate list threaded in from elsewhere must not re-admit junk docs).
    const filtered = profileCandidates!.filter(c => !rpdIsJunkDoc(c.docUrl, c.docTitle));
    chunks = filtered.length > 0 ? filtered : profileCandidates!;
    if (chunks.length === 0) return pack;
    const bm25 = buildBM25Index(chunks.map(c => c.text));
    // Re-rank the WHOLE profile candidate set (already bounded by the builder's
    // topK); do not re-slice to RESCORE_CANDIDATES — the selection was the point.
    candidates = selectTopBM25Candidates(chunks, bm25, measure, chunks.length);
  } else {
    // Recompute chunks and BM25 index over the same corpus the original pack was
    // built from. This is idempotent; the sync builder already did this work but
    // did not expose the full candidate pool.
    chunks = chunkDocuments(combinedText);
    if (chunks.length === 0) return pack;

    const bm25 = buildBM25Index(chunks.map(c => c.text));
    candidates = selectTopBM25Candidates(chunks, bm25, measure, RESCORE_CANDIDATES);
  }
  if (candidates.length === 0) return pack;

  // Score candidates with LLM
  const llmScores = await scoreCandidatesWithLLM(measure, candidates);
  if (llmScores.size === 0) {
    // Fell back — keep original pack
    return pack;
  }

  // Normalize BM25 to 0..10 range for blending
  const maxBM25 = Math.max(...candidates.map(c => c.bm25), 1e-6);
  candidates.forEach(c => {
    (c as any).bm25Norm = (c.bm25 / maxBM25) * 10;
  });

  // Blend scores. Candidates without an LLM score fall back to BM25 (weight 1.0
  // implicitly, since they can't win any LLM signal).
  let blended = candidates.map((c, i) => {
    const bm = (c as any).bm25Norm as number;
    const llm = llmScores.get(i);
    const final = llm !== undefined
      ? RESCORE_BM25_WEIGHT * bm + (1 - RESCORE_BM25_WEIGHT) * llm
      : bm; // no LLM score → keep BM25 order
    return { c, final, llm };
  });

  // B2: primary by blended score desc, then STABLE tie-break (docUrl/docIndex/
  // seqInDoc/idx) so equal blended scores never depend on input array order.
  blended.sort((a, b) => (b.final - a.final) || compareStableByChunk(a.c, b.c));

  // RETRIEVAL_PRIMARY_DISCLOSURE: PRIMARY-DOCUMENT RESERVE applied AFTER re-ranking.
  // Once the LLM re-rank order is known, guarantee that primary-disclosure passages
  // get reserved slots at the front of the composition order so a definitive annual
  // report / URD / filing passage can never be crowded out of the pack by keyword-
  // dense non-primary chunks. Bounded by the same reserve caps as the B2(b)
  // force-include (RESERVE_CAP total, RESERVE_PER_DOC per document). Only runs on
  // the profile re-rank path — with the profile OFF `blended` is untouched.
  if (useProfileRerank) {
    const reserveCap = rpdForceIncludePerMeasureCap();   // default 4
    const perDocCap = rpdForceIncludeChunksPerDoc();     // default 2
    if (reserveCap > 0) {
      const reserved: typeof blended = [];
      const reservedPerDoc = new Map<number, number>();
      for (const b of blended) { // blended is already in re-ranked (score desc) order
        if (reserved.length >= reserveCap) break;
        if (!rpdIsPrimaryDisclosureTier(b.c.chunk.docUrl, b.c.chunk.docTitle)) continue;
        const doc = b.c.chunk.docIndex;
        if ((reservedPerDoc.get(doc) || 0) >= perDocCap) continue;
        reserved.push(b);
        reservedPerDoc.set(doc, (reservedPerDoc.get(doc) || 0) + 1);
      }
      if (reserved.length > 0) {
        const reservedSet = new Set(reserved);
        // Primary-disclosure passages first (in their re-ranked order), then the
        // remaining candidates in their re-ranked order.
        blended = [...reserved, ...blended.filter(b => !reservedSet.has(b))];
      }
    }
  }

  // I71: Full-document access for small topic-primary docs. Rank candidate TP
  // docs by the max LLM score of any of their chunks in the candidate pool —
  // this gives us a per-doc evidentiary-relevance signal. Include up to
  // FULL_DOC_MAX_PER_MEASURE of the top-ranked ones as full-text.
  const fullDocs = buildSmallTopicPrimaryFullDocs(chunks, topicPrimaryDocUrls, useProfileRerank);
  const perDocMaxLLM = new Map<number, number>(); // docIndex -> best LLM score seen
  const perDocMaxBlended = new Map<number, number>(); // docIndex -> best blended score seen
  for (const b of blended) {
    const doc = b.c.chunk.docIndex;
    if (fullDocs.has(doc)) {
      const currentLLM = perDocMaxLLM.get(doc) ?? -1;
      if ((b.llm ?? -1) > currentLLM) perDocMaxLLM.set(doc, b.llm ?? -1);
      const currentBlended = perDocMaxBlended.get(doc) ?? -1;
      if (b.final > currentBlended) perDocMaxBlended.set(doc, b.final);
    }
  }
  // Rank eligible full-doc candidates: prefer any TP doc that has at least one
  // top-rescored chunk (LLM score >= 4). Tiebreak on blended score.
  const fullDocsRanked = Array.from(fullDocs.entries())
    .map(([docIndex, info]) => ({ docIndex, info, bestLLM: perDocMaxLLM.get(docIndex) ?? -1, bestBlended: perDocMaxBlended.get(docIndex) ?? -1 }))
    .filter(x => x.bestLLM >= 4) // only include if LLM believes at least one chunk is meaningfully relevant
    // B2: primary by best blended desc, then stable tie-break on docIndex so
    // equal scores are ordered deterministically.
    .sort((a, b) => (b.bestBlended - a.bestBlended) || (a.docIndex - b.docIndex))
    .slice(0, FULL_DOC_MAX_PER_MEASURE);

  // Build the new pack text respecting budgets. Full docs first (they are the
  // whole document, ordered by evidentiary relevance), then rescored chunks
  // (skipping chunks that belong to already-fully-included docs).
  let text = "";
  let chunkCount = 0;
  const perDocCount = new Map<number, number>();
  const fullyIncludedDocs = new Set<number>();
  const MAX_PER_DOC = 5; // matches the sync builder's default cap

  // RETRIEVAL_PRIMARY_DISCLOSURE (graded-packs diagnostic): track the doc URLs of
  // every chunk/full-doc actually INCLUDED in the re-ranked pack, so the graded-packs
  // harness can detect which primary disclosures reached the pack. Populated on the
  // profile re-rank path only (attached to the returned pack iff useProfileRerank).
  const includedDocUrls = new Set<string>();

  let fullDocsIncluded = 0;
  for (const fd of fullDocsRanked) {
    if (text.length + fd.info.len > budgetChars) continue;
    text += (text.length > 0 ? "\n\n" : "") + fd.info.text;
    chunkCount += 1; // count each full doc as one entry in the pack
    fullyIncludedDocs.add(fd.docIndex);
    perDocCount.set(fd.docIndex, MAX_PER_DOC); // block further additions from this doc
    fullDocsIncluded++;
    if (fd.info.url) includedDocUrls.add(fd.info.url);
  }

  // Task F: record an ordered audit of ALL rescored candidates (included AND
  // excluded) as we compose the pack. The inclusion decision is byte-identical to
  // the previous loop — a candidate is included iff none of the exclusion
  // conditions hold; the extra bookkeeping only observes it. Full-doc inclusions
  // above already consumed chunkCount/chars, so the cut reflects real budget use.
  const auditEntries: ChunkRankAuditEntry[] = [];
  let lastIncludedBlended: number | null = null;
  let firstExcludedBlended: number | null = null;
  for (let rank = 0; rank < blended.length; rank++) {
    const b = blended[rank];
    const doc = b.c.chunk.docIndex;
    const charLen = b.c.chunk.text.length;
    let included = false;
    let dropReason: string | null = null;
    let charOffset: number | null = null;

    if (chunkCount >= budgetChunks) {
      dropReason = "chunk-cap";
    } else if (fullyIncludedDocs.has(doc)) {
      dropReason = "full-doc-included";
    } else if ((perDocCount.get(doc) || 0) >= MAX_PER_DOC) {
      dropReason = "per-doc-cap";
    } else if (text.length + charLen > budgetChars) {
      dropReason = "char-budget";
    } else {
      charOffset = text.length;
      text += (text.length > 0 ? "\n\n" : "") + b.c.chunk.text;
      chunkCount++;
      perDocCount.set(doc, (perDocCount.get(doc) || 0) + 1);
      included = true;
      if (b.c.chunk.docUrl) includedDocUrls.add(b.c.chunk.docUrl);
    }

    if (included) lastIncludedBlended = b.final;
    else if (firstExcludedBlended === null) firstExcludedBlended = b.final;

    auditEntries.push({
      blendedRank: rank,
      blended: Number(b.final.toFixed(4)),
      bm25: Number(b.c.bm25.toFixed(4)),
      llm: b.llm ?? null,
      charLen,
      charOffset,
      included,
      dropReason,
      docIndex: doc,
      fingerprint: b.c.chunk.text.slice(0, 80),
    });
  }

  const chunkRankAudit: ChunkRankAudit = {
    measureId: measure.measureId,
    budgetChars,
    budgetChunks,
    totalCandidates: blended.length,
    totalIncluded: auditEntries.filter((e) => e.included).length,
    fullDocsIncluded,
    lastIncludedBlended,
    firstExcludedBlended,
    blendedGapAtCut:
      lastIncludedBlended !== null && firstExcludedBlended !== null
        ? Number((lastIncludedBlended - firstExcludedBlended).toFixed(4))
        : null,
    entries: auditEntries,
  };

  // Diagnostic
  const top5Before = candidates.slice(0, 5).map(c => `bm=${c.bm25.toFixed(1)}`).join(",");
  const top5After = blended.slice(0, 5).map(b => `bm=${b.c.bm25.toFixed(1)},llm=${b.llm ?? "-"}`).join(",");
  const fdIncluded = fullDocsRanked.length > 0 ? ` fullDocs=${fullDocsRanked.length}(${fullDocsRanked.map(fd => `${fd.info.len}c`).join(",")})` : "";
  console.log(`[llm-rescore] ${measure.measureId}: before=[${top5Before}] after=[${top5After}]${fdIncluded}`);

  return {
    ...pack,
    text,
    chunkCount,
    totalChars: text.length,
    chunkRankAudit, // Task F: attach the per-measure near-cutoff audit
    // RETRIEVAL_PRIMARY_DISCLOSURE (graded-packs diagnostic): included doc URLs,
    // profile re-rank path only. Absent otherwise so OFF output is unchanged.
    ...(useProfileRerank ? { gradedIncludedDocUrls: Array.from(includedDocUrls) } : {}),
    // Preserve fingerprint eligibility semantics of the original pack
  };
}

// Public: bulk rescoring for a category. Fires all measures in parallel but
// respects the shared LLM semaphore in ai-providers.ts, so total in-flight
// stays bounded.
export async function rescorePacksForCategory(
  packs: EvidencePack[],
  measures: FrameworkMeasure[],
  combinedText: string,
  budgetChars: number = RESCORE_DEFAULT_BUDGET_CHARS,
  budgetChunks: number = RESCORE_DEFAULT_BUDGET_CHUNKS,
  topicPrimaryDocUrls?: string[],
  // RETRIEVAL_PRIMARY_DISCLOSURE (re-ranking fix): per-measure profile-built
  // candidate chunk sets, keyed by measureId. When present AND the profile is ON,
  // rescorePackWithLLM re-ranks these instead of rebuilding from combinedText.
  // Absent OR profile OFF → the pre-existing path runs unchanged.
  profileCandidatesByMeasure?: Map<string, Chunk[]>,
): Promise<EvidencePack[]> {
  if (!RESCORE_ENABLED) return packs;
  if (packs.length === 0 || measures.length === 0) return packs;

  // Match packs to measures by measureId
  const measureById = new Map(measures.map(m => [m.measureId, m]));
  const results = await Promise.all(packs.map(async (pack) => {
    const m = measureById.get(pack.measureId);
    if (!m) return pack;
    try {
      const profileCandidates = profileCandidatesByMeasure?.get(pack.measureId);
      return await rescorePackWithLLM(pack, m, combinedText, budgetChars, budgetChunks, topicPrimaryDocUrls, profileCandidates);
    } catch (err: any) {
      console.warn(`[llm-rescore] measure ${pack.measureId} rescoring failed (${err?.message || err}); keeping original pack`);
      return pack;
    }
  }));
  return results;
}
