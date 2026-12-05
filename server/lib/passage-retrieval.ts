import type { FrameworkMeasure } from "../../shared/schema.js";
import { getAboutnessDocWeight } from "./aboutness.js";
import { createHash } from "crypto";
import type { TerminologyMap } from "./terminology-discovery.js";
import { flattenTerms } from "./terminology-discovery.js";
import type { IssuerProfile } from "./issuer-profile.js";
import { scoreEntityMatch } from "./issuer-profile.js";
import { isPrepComputeCacheEnabled } from "./prep-compute-cache.js";
import { z1WithinDocReweightEnabled, z1ThematicBoost, z1BoilerplatePenalty,
  reportingPeriodEnforced, entityScopeEnforced, evidenceQuoteSingleUse,
  evidenceAdjacentPassageSpan, evidenceAdjacentPassageMaxGap,
  evidenceQuoteOverlapMatchEnabled, evidenceQuoteOverlapThreshold,
  reportingPeriodWebpageFetchdateFallbackEnabled,
  retrievalDeterministicRankEnabled, stablePassageTiebreak,
  chunkingDeterministicEnabled, compareDocsForStableChunking,
  extractionOverlapInstrumentEnabled,
  // RETRIEVAL_PRIMARY_DISCLOSURE profile group (default OFF)
  retrievalPrimaryDisclosureEnabled,
  rpdJunkFilterEnabled, rpdForceIncludeEnabled, rpdForceIncludePerMeasureCap,
  rpdForceIncludeChunksPerDoc, rpdRecencyPreferEnabled } from "./scoring-fix-flags.js";
import { isJunkDoc as rpdIsJunkDoc, isPrimaryDisclosureTier as rpdIsPrimaryDisclosureTier,
  supersededEditionDocIndexes as rpdSupersededEditionDocIndexes } from "../../shared/retrieval-primary-disclosure.js";
import { evidenceWithinReportingPeriod, documentInEntityScope,
  type ReportingPeriod, type EntityScopeContext } from "./framework-rules.js";
import { QuoteLedger, passagesAreAdjacent, type PassageSpan } from "./retrieval-funnel.js";

/**
 * CHANGE 2 flag — chunk-gate fail-open safety net + preserveIfOnlySource.
 * Default-on. Set CHUNK_GATE_FAIL_OPEN=0 (or =false) to restore the prior
 * behaviour exactly (the gate may empty the pool; preserveIfOnlySource is a
 * no-op). Keyed to a verifiable structural condition (all input chunks
 * rejected / a source fully removed), never to score or name.
 */
function isChunkGateFailOpenEnabled(): boolean {
  const v = (process.env.CHUNK_GATE_FAIL_OPEN || "").toLowerCase();
  return v !== "0" && v !== "false";
}

// ─── BM25 Implementation ─────────────────────────────────────────────────────

export interface BM25Index {
  documents: string[];
  docFreqs: Map<string, number>;
  docLengths: number[];
  avgDocLength: number;
  totalDocs: number;
  // B1/WP10 (exact-equivalence optimisation): per-document term-frequency maps,
  // precomputed ONCE at index-build time. bm25Score() otherwise re-tokenises and
  // rebuilds this map on EVERY (chunk × measure) call. Present only when the
  // prep-compute cache policy is ON; when absent, bm25Score() falls back to the
  // exact pre-B1 recompute path. Byte-identical by construction: each entry is
  // built from the SAME tokenize(chunk) that produced docFreqs/docLengths, so the
  // score is identical whether read from here or recomputed.
  termFreqsByDoc?: Array<Map<string, number>>;
}

// CJK Unicode ranges: CJK Unified Ideographs, Extension A, Hiragana, Katakana,
// Hangul syllables, and CJK compatibility. Used to detect characters that have
// no whitespace word boundaries.
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;

/**
 * Tokenizer with CJK support.
 *
 * The previous tokenizer split on whitespace only, so a Chinese/Japanese/Korean
 * paragraph (which has no spaces) collapsed into ~1 token — BM25 term overlap with
 * an English/translated query was ~0, so no relevant CJK chunk could ever surface
 * (the root of the systematic zero-scoring of Chinese-listed issuers).
 *
 * We now: (1) keep ASCII word tokens (length > 2) as before, and (2) for every run
 * of CJK characters, emit overlapping character BIGRAMS (and the single chars as a
 * fallback for 1-char runs). Character n-grams are the standard, language-model-free
 * way to make BM25 work on unsegmented CJK text and restore query/document overlap.
 */
// ─── Approach 2c: short-token allowlist ──────────────────────────────────────
//
// tokenize() drops tokens of length <= 2, which silently discards high-signal
// short discriminators like "ai", "ml", "5g". Rather than lowering the global
// length filter (which would readmit generic noise across every framework), we
// keep a framework-scoped allowlist of SHORT tokens the framework itself declared
// as meaningful (derived from its curated retrievalQueryTerms). Only allowlisted
// short tokens survive; everything else is filtered exactly as before.
//
// The allowlist is a module-level set consulted by tokenize() so that BOTH the
// BM25 index build (buildBM25Index) and the query tokenization stay consistent
// within one summarizeDocuments run. It is REPLACED at the start of each run via
// setShortTokenAllowlist(); it is additive-only (it can only PRESERVE extra short
// tokens, never drop a token that was previously kept), so it is backward-
// compatible and safe if a run forgets to set it (defaults to empty).
let SHORT_TOKEN_ALLOWLIST: Set<string> = new Set();

/** Replace the framework-scoped short-token allowlist consulted by tokenize().
 * Terms are lowercased/trimmed; only tokens of length 1-2 are retained (longer
 * tokens already survive tokenize()'s length filter). Pass [] to clear. */
export function setShortTokenAllowlist(terms: string[] | null | undefined): void {
  const next = new Set<string>();
  for (const t of terms || []) {
    if (typeof t !== "string") continue;
    // Split each declared term the same way tokenize() would, then keep the
    // short sub-tokens (length 1-2) — e.g. "Gen AI" contributes "ai".
    const parts = t.toLowerCase().replace(CJK_RUN, " ").replace(/[^\w\s]/g, " ").split(/\s+/);
    for (const p of parts) {
      if (p.length >= 1 && p.length <= 2) next.add(p);
    }
  }
  SHORT_TOKEN_ALLOWLIST = next;
}

/** Read-only view of the current short-token allowlist (for tests/diagnostics). */
export function getShortTokenAllowlist(): string[] {
  return Array.from(SHORT_TOKEN_ALLOWLIST);
}

export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  // ASCII / Latin word tokens: replace CJK with spaces first so they don't glue
  // onto Latin tokens, then strip punctuation and split on whitespace.
  const asciiTokens = lower
    .replace(CJK_RUN, " ")
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 || SHORT_TOKEN_ALLOWLIST.has(t));

  // CJK character-bigram tokens.
  const cjkTokens: string[] = [];
  const runs = lower.match(CJK_RUN);
  if (runs) {
    for (const run of runs) {
      if (run.length === 1) {
        cjkTokens.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          cjkTokens.push(run.slice(i, i + 2));
        }
      }
    }
  }

  return asciiTokens.concat(cjkTokens);
}

/** True if the text contains any CJK characters. */
export function hasCJK(text: string): boolean {
  return CJK_CHAR.test(text);
}

// ─── PR 1 · Change 1c: Chunk sanity gate ─────────────────────────────────────
//
// The gate runs BEFORE the BM25 candidate pool is built (analyzer.ts line ~1016).
// It groups chunks by parent document and drops chunks whose parent is:
//   - a wrong-entity match (e.g. subsidiary docs — HUL vs Unilever plc), or
//   - a deep-vintage doc (age >= 5 years by URL/title year detection).
// Softer failures (weak-entity 20-39, vintage 3-4y) are kept but flagged for
// diagnostics. Chunks pass through untouched when the gate is not invoked.

export interface ChunkSanityResult {
  keep: Chunk[];
  rejected: Array<{
    docUrl: string | null;
    docTitle: string | null;
    reason: "vintage" | "weak-entity" | "no-entity" | "junk";
    detail: string;   // human-readable, for diagnostics
    chunkCount: number; // how many chunks from this doc were dropped
  }>;
  softFlagged: Array<{
    docUrl: string | null;
    docTitle: string | null;
    reason: "vintage-warning" | "weak-entity-warning";
    detail: string;
    chunkCount: number;
  }>;
}

// Year detection reused from ranking.ts's vintagePenalty pattern (duplicated,
// as 1b already duplicated it — precedent). Extracts the max plausible year
// in the URL + title, clamped to [1990, currentYear+1]; returns null if none.
function extractDocYear(url: string | null | undefined, title: string | null | undefined, currentYear: number): number | null {
  const s = ((url || "") + " " + (title || "")).toLowerCase();
  const years = (s.match(/\b(19|20)\d{2}\b/g) || [])
    .map(Number)
    .filter((y) => y >= 1990 && y <= currentYear + 1);
  if (years.length === 0) return null;
  return Math.max(...years);
}

/**
 * PR 1 · Change 1c: Sanity gate applied to chunks BEFORE they enter the BM25
 * candidate pool. Groups chunks by parent document, evaluates each document
 * against issuer-profile and vintage rules, and returns a filtered chunk list
 * plus telemetry about what was removed and why.
 *
 * Hard reject (chunk excluded from pool) when:
 *   - scoreEntityMatch(doc, issuerProfile) < 20    (definite wrong entity)
 *   - detected year <= currentYear - 5             (deep-vintage)
 *
 * Soft flag (chunk kept, but tagged in diagnostics) when:
 *   - scoreEntityMatch < 40                        (weak entity match)
 *   - detected year <= currentYear - 2             (vintage; age >= 3)
 *
 * Reject rules are OVERRIDDEN if the doc is the ONLY source with topic hits —
 * see `preserveIfOnlySource` in opts. This protects small corpora from being
 * emptied by the gate. Default false; callers set it true when they can
 * measure topic-hit uniqueness. (See TODO below — implemented in a later change.)
 *
 * When `issuerProfile` is undefined, entity checks are skipped (vintage only).
 * When the retrievalV2 flag is off, the caller should not invoke this — but
 * for safety the function is idempotent when `issuerProfile` is undefined
 * AND all docs pass the vintage check.
 */
export function applyChunkSanityGate(
  chunks: Chunk[],
  opts: {
    issuerProfile?: IssuerProfile;
    currentYear?: number;              // default new Date().getUTCFullYear()
    preserveIfOnlySource?: boolean;    // default false — TODO: implement in change 4
  } = {},
): ChunkSanityResult {
  const currentYear = opts.currentYear ?? new Date().getUTCFullYear();
  const issuerProfile = opts.issuerProfile;
  const failOpenEnabled = isChunkGateFailOpenEnabled();
  if (!failOpenEnabled) {
    // Flag off: exact prior behaviour — preserveIfOnlySource remains a no-op
    // and the gate may empty the pool.
    void opts.preserveIfOnlySource;
  }

  if (chunks.length === 0) {
    return { keep: [], rejected: [], softFlagged: [] };
  }

  // Group chunks by parent document. Key = docUrl || docTitle || "unknown".
  // We preserve first-seen chunk order per group so keep[] order is stable.
  interface Group {
    key: string;
    docUrl: string | null;
    docTitle: string | null;
    chunks: Chunk[];
  }
  const groups = new Map<string, Group>();
  for (const c of chunks) {
    const key = c.docUrl || c.docTitle || "unknown";
    let g = groups.get(key);
    if (!g) {
      g = { key, docUrl: c.docUrl ?? null, docTitle: c.docTitle ?? null, chunks: [] };
      groups.set(key, g);
    }
    g.chunks.push(c);
  }

  const keep: Chunk[] = [];
  const rejected: ChunkSanityResult["rejected"] = [];
  const softFlagged: ChunkSanityResult["softFlagged"] = [];
  // CHANGE 2 — record every rejected group with its scores so the fail-open
  // safety net can pick the LEAST-BAD chunk(s) deterministically (highest
  // entity score, then most-recent year) if the gate would otherwise empty
  // the pool. Independent of the flag; only consumed when the flag is on.
  const rejectedGroups: Array<{ group: Group; entityScore: number | null; year: number | null }> = [];

  for (const g of groups.values()) {
    const entityScore: number | null = issuerProfile
      ? scoreEntityMatch({ url: g.docUrl || "", title: g.docTitle || "" }, issuerProfile, []).score
      : null;
    const year = extractDocYear(g.docUrl, g.docTitle, currentYear);
    const age = year !== null ? currentYear - year : null;

    // B1 defensive junk check (RETRIEVAL_PRIMARY_DISCLOSURE, default OFF). The
    // primary junk filter runs upstream in summarizeDocumentsCompute before the
    // BM25 pool is built; this is a belt-and-braces drop so a nav/search/sitemap/
    // ToU/topic-probe/link-farm document that reaches the gate (e.g. via a path
    // that bypasses the upstream filter) is never scored. Flag OFF → skipped →
    // byte-identical behaviour.
    if (rpdJunkFilterEnabled() && rpdIsJunkDoc(g.docUrl, g.docTitle)) {
      rejected.push({
        docUrl: g.docUrl,
        docTitle: g.docTitle,
        reason: "junk",
        detail: "deterministic junk (nav/search/sitemap/terms/topic-probe/link-farm)",
        chunkCount: g.chunks.length,
      });
      // Not added to rejectedGroups: a junk page must never be resurrected by the
      // fail-open least-bad safety net below.
      continue;
    }

    // Decision priority: entity mismatch dominates, then vintage, then soft flags.
    if (entityScore !== null && entityScore < 20) {
      rejected.push({
        docUrl: g.docUrl,
        docTitle: g.docTitle,
        reason: entityScore === 0 ? "no-entity" : "weak-entity",
        detail: `entity match score: ${entityScore} (<20)`,
        chunkCount: g.chunks.length,
      });
      rejectedGroups.push({ group: g, entityScore, year });
      continue;
    }
    if (age !== null && age >= 5) {
      rejected.push({
        docUrl: g.docUrl,
        docTitle: g.docTitle,
        reason: "vintage",
        detail: `document year: ${year}, age ${age} years`,
        chunkCount: g.chunks.length,
      });
      rejectedGroups.push({ group: g, entityScore, year });
      continue;
    }
    if (entityScore !== null && entityScore < 40) {
      softFlagged.push({
        docUrl: g.docUrl,
        docTitle: g.docTitle,
        reason: "weak-entity-warning",
        detail: `entity match score: ${entityScore} (<40)`,
        chunkCount: g.chunks.length,
      });
    } else if (age !== null && age >= 3) {
      softFlagged.push({
        docUrl: g.docUrl,
        docTitle: g.docTitle,
        reason: "vintage-warning",
        detail: `document year: ${year}, age ${age} years`,
        chunkCount: g.chunks.length,
      });
    }
    // Keep the chunks (soft flag or clean).
    for (const c of g.chunks) keep.push(c);
  }

  // CHANGE 2 — Fail-open safety net + preserveIfOnlySource. Only active when
  // CHUNK_GATE_FAIL_OPEN is on. Both paths key strictly off the STRUCTURAL
  // fact that the gate removed everything (or removed the only source), never
  // off a document's score or name, and both emit a LOUD, greppable warning so
  // the situation is never silent.
  if (failOpenEnabled && rejectedGroups.length > 0) {
    // Deterministic least-bad ordering: highest entity score first, then most
    // recent year, then stable group key. Nulls sort last.
    const leastBadFirst = [...rejectedGroups].sort((a, b) => {
      const as = a.entityScore ?? -1;
      const bs = b.entityScore ?? -1;
      if (as !== bs) return bs - as;
      const ay = a.year ?? -1;
      const by = b.year ?? -1;
      if (ay !== by) return by - ay;
      return a.group.key.localeCompare(b.group.key);
    });

    const issuerLabel = issuerProfile?.legalName ?? "(no issuer profile)";
    const reasonSummary = rejected
      .map((r) => `${r.reason}[${r.detail}]`)
      .slice(0, 5)
      .join("; ");

    // (a) preserveIfOnlySource: a single source that was fully removed. Preserve
    //     its least-bad chunk(s) rather than losing the only source available.
    if (opts.preserveIfOnlySource && keep.length === 0 && groups.size === 1) {
      const only = leastBadFirst[0];
      console.warn(
        `[CHUNK_GATE_FAIL_OPEN] preserveIfOnlySource: issuer="${issuerLabel}" ` +
          `only source fully rejected (inputChunks=${chunks.length}, groups=1); ` +
          `preserving least-bad source docUrl="${only.group.docUrl ?? ""}" ` +
          `docTitle="${only.group.docTitle ?? ""}" entityScore=${only.entityScore ?? "n/a"} ` +
          `year=${only.year ?? "n/a"}; reasons: ${reasonSummary}`,
      );
      for (const c of only.group.chunks) keep.push(c);
    }

    // (b) General fail-open: the gate emptied the pool even though there WERE
    //     input chunks. Keep the single least-bad source's chunks so retrieval
    //     is never handed an empty corpus by the gate.
    if (keep.length === 0 && chunks.length > 0) {
      const best = leastBadFirst[0];
      console.warn(
        `[CHUNK_GATE_FAIL_OPEN] fail-open: issuer="${issuerLabel}" ` +
          `ALL ${chunks.length} input chunks across ${groups.size} source(s) were rejected by the ` +
          `sanity gate; keeping least-bad source docUrl="${best.group.docUrl ?? ""}" ` +
          `docTitle="${best.group.docTitle ?? ""}" entityScore=${best.entityScore ?? "n/a"} ` +
          `year=${best.year ?? "n/a"}; reasons: ${reasonSummary}`,
      );
      for (const c of best.group.chunks) keep.push(c);
    }
  }

  return { keep, rejected, softFlagged };
}

export function buildBM25Index(chunks: string[]): BM25Index {
  const docFreqs = new Map<string, number>();
  const docLengths: number[] = [];
  let totalLength = 0;

  // B1/WP10: when the prep-compute cache is ON, memoise each document's
  // term-frequency Map here — reusing the SAME tokenize(chunk) that produces
  // docFreqs/docLengths — so bm25Score() need not re-tokenise and rebuild it on
  // every (chunk × measure) call. Byte-identical by construction: identical
  // tokens → identical termFreqs → identical score. When OFF, termFreqsByDoc is
  // left undefined and bm25Score() takes the exact pre-B1 recompute path.
  const cacheEnabled = isPrepComputeCacheEnabled();
  const termFreqsByDoc: Array<Map<string, number>> | undefined = cacheEnabled ? [] : undefined;

  for (const chunk of chunks) {
    const tokens = tokenize(chunk);
    docLengths.push(tokens.length);
    totalLength += tokens.length;

    const seen = new Set<string>();
    const termFreqs = cacheEnabled ? new Map<string, number>() : undefined;
    for (const token of tokens) {
      if (termFreqs) termFreqs.set(token, (termFreqs.get(token) || 0) + 1);
      if (!seen.has(token)) {
        seen.add(token);
        docFreqs.set(token, (docFreqs.get(token) || 0) + 1);
      }
    }
    if (termFreqsByDoc && termFreqs) termFreqsByDoc.push(termFreqs);
  }

  return {
    documents: chunks,
    docFreqs,
    docLengths,
    avgDocLength: totalLength / (chunks.length || 1),
    totalDocs: chunks.length,
    ...(termFreqsByDoc ? { termFreqsByDoc } : {}),
  };
}

export function bm25Score(
  query: string[],
  docIndex: number,
  index: BM25Index,
  k1: number = 1.5,
  b: number = 0.75
): number {
  const docLength = index.docLengths[docIndex];
  let score = 0;

  // B1/WP10: reuse the precomputed per-doc term-frequency Map when present (cache
  // ON), else take the exact pre-B1 path — re-tokenise the document and rebuild
  // the term-frequency Map. Both produce identical termFreqs for identical input,
  // so the score below is byte-identical whichever branch runs.
  let termFreqs = index.termFreqsByDoc?.[docIndex];
  if (!termFreqs) {
    const docTokens = tokenize(index.documents[docIndex]);
    termFreqs = new Map<string, number>();
    for (const token of docTokens) {
      termFreqs.set(token, (termFreqs.get(token) || 0) + 1);
    }
  }

  for (const term of query) {
    const tf = termFreqs.get(term) || 0;
    if (tf === 0) continue;

    const df = index.docFreqs.get(term) || 0;
    const idf = Math.log((index.totalDocs - df + 0.5) / (df + 0.5) + 1);
    const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (docLength / index.avgDocLength)));
    score += idf * tfNorm;
  }

  return score;
}

// ─── Topic-Relevance Signal (Layer B) ────────────────────────────────────────
// The core failure behind "full coverage / 0% score" was that a measure's
// evidence pack could be filled entirely with chunks that never mention the
// framework topic (e.g. AI). BM25 alone rewards generic governance/risk/strategy
// language, which is far more abundant in large historical filings than the
// sparse topic passages. We add an explicit topic-term signal so that, when the
// corpus DOES contain topic-relevant passages, they are preferred and guaranteed
// to reach the evidence pack.

// Instruction 28: No hardcoded topic vocabulary. When callers cannot supply
// framework-derived topicTerms (unit tests, diagnostic scripts, degraded paths),
// an empty list disables topic-based BM25 augmentation cleanly rather than
// silently substituting AI-specific vocab.
const DEFAULT_TOPIC_TERMS: string[] = [];

const TOPIC_TERM_PATTERN_CACHE = new Map<string, RegExp>();

function buildTopicRegex(terms: string[]): RegExp {
  const key = terms.join("|");
  const cached = TOPIC_TERM_PATTERN_CACHE.get(key);
  if (cached) return cached;
  // Escape and build a word-boundary-ish alternation. Multi-word terms allow
  // flexible whitespace; single tokens require boundaries to avoid "aid"→"ai".
  const parts = terms.map((t) => {
    const esc = t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    // Multi-word terms: match as-is (flexible whitespace).
    if (/\s/.test(t)) return esc;
    // ASCII single tokens: use word boundaries to avoid "aid"→"ai".
    // Non-ASCII single tokens (e.g. CJK 人工知能) have no ASCII \b boundary,
    // so match them directly — \b would never fire and the term would be lost.
    if (/^[\x00-\x7f]+$/.test(t)) return `\\b${esc}\\b`;
    return esc;
  });
  const re = new RegExp(`(?:${parts.join("|")})`, "gi");
  TOPIC_TERM_PATTERN_CACHE.set(key, re);
  return re;
}

// Deliberately small stopword set — measure text is already high-signal.
const TOPIC_TERM_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "their", "they",
  "have", "will", "must", "should", "would", "could", "into", "over",
  "company", "companies", "framework", "assessment", "measure", "measures",
  "disclosure", "disclosures", "report", "reports", "such", "these", "those",
]);

/**
 * Derive a topic lexicon from the framework's text (topic description + name +
 * evidence keywords). Topic-agnostic: multi-char content tokens with a small
 * stopword filter, deterministic and cheap. For higher-quality lexicons, callers
 * should use `deriveTopicLexicon` (LLM-backed, cached) upstream and pass the
 * result explicitly; this function is the safe fallback.
 */
export function deriveTopicTerms(
  topicDescription?: string,
  frameworkName?: string,
  evidenceKeywords?: string[],
  dataPatterns?: string[],
): string[] {
  const parts: string[] = [];
  if (topicDescription) parts.push(topicDescription);
  if (frameworkName) parts.push(frameworkName);
  if (evidenceKeywords) parts.push(...evidenceKeywords);
  // In-situ guard: only call an array method when dataPatterns is actually an
  // array. The canonical scoring/discovery call sites normalise via
  // coerceDataPatterns() (which fixed "dataPatterns.flatMap is not a function"
  // on 15 Nov), but this consumer takes the raw field shape — default to [] for
  // any non-array (e.g. the keyed-object lexicon shape) so it can never throw.
  if (Array.isArray(dataPatterns)) {
    parts.push(...dataPatterns.filter((p): p is string => typeof p === "string").map(p => p.replace(/[^a-z0-9\s]/gi, " ")));
  } else if (dataPatterns != null) {
    // Present but not an array (e.g. keyed-object lexicon shape): ignored, but
    // log it so malformed framework data shows up rather than silently vanishing.
    console.warn(`[passage-retrieval] deriveTopicTerms: ignoring non-array dataPatterns (type=${typeof dataPatterns}) — check framework.dataPatterns shape`);
  }
  const text = parts.join(" ").toLowerCase();
  if (!text.trim()) return DEFAULT_TOPIC_TERMS;
  const tokens = [...new Set(tokenize(text))]
    .filter((t) => t.length >= 4 && !TOPIC_TERM_STOPWORDS.has(t))
    .slice(0, 60);
  return tokens.length > 0 ? tokens : DEFAULT_TOPIC_TERMS;
}

/** Count topic-term occurrences in a piece of text. */
export function countTopicHits(text: string, topicTerms: string[]): number {
  if (!text) return 0;
  const re = buildTopicRegex(topicTerms);
  const m = text.match(re);
  return m ? m.length : 0;
}

// ─── Z1 — within-document passage re-weighting ───────────────────────────────
// GENERIC boilerplate markers for governance/ethics/terms-of-use sections of an
// umbrella document (e.g. a Universal Registration Document). These are standard
// English disclosure boilerplate headings — NOT framework-, company-, sector- or
// measure-specific. The Z1 lever only DOWN-weights a chunk that matches these AND
// is off-theme AND sits in a document that ALSO holds a thematically-matching
// chunk — so a governance chunk that is itself on-theme (matches the framework's
// own vocabulary) is never penalised. It reorders passage selection; it never
// forces, blocks or changes a score.
const Z1_BOILERPLATE_RE = new RegExp(
  [
    "code of (?:ethics|conduct|business conduct)",
    "terms of (?:use|service)",
    "general terms and conditions",
    "privacy (?:policy|notice)",
    "cookie policy",
    "anti[- ]?bribery",
    "anti[- ]?corruption",
    "whistle[- ]?blow",
    "legal (?:notice|disclaimer)",
    "terms and conditions",
  ].join("|"),
  "i",
);

/** True when a chunk reads as generic governance/ethics/terms-of-use boilerplate. */
export function looksLikeBoilerplateChunk(text: string): boolean {
  if (!text) return false;
  return Z1_BOILERPLATE_RE.test(text);
}

/** A scorable passage shape for Z1 re-weighting (structurally compatible with the
 *  per-chunk scored objects built in buildEvidencePackForMeasure). */
export interface Z1Scorable {
  docIndex: number;
  score: number;
  text: string;
  topicHits?: number;
}

/**
 * Z1 — within-document passage-retrieval re-weighting (pure, testable).
 *
 * For each source document independently:
 *   • a chunk that matches the framework's OWN thematic vocabulary (topicTerms,
 *     derived from framework_measures.evidenceKeywords / the framework definition —
 *     NEVER a company list) is BOOSTED by `boost` (>1), and
 *   • a chunk that reads as generic governance/ethics/terms boilerplate and is
 *     OFF-theme is DOWN-weighted by `penalty` (<1) ONLY WHEN that same document
 *     also contains at least one on-theme chunk.
 *
 * This reorders which passages win the per-document budget (the Michelin "climate
 * chapter loses to the Code of Ethics in the same URD" case). It mutates only the
 * numeric `score`; it never drops a chunk, never forces a verdict, and is a no-op
 * when topicTerms is empty or no document mixes on-theme + boilerplate chunks.
 */
export function applyWithinDocReweight<T extends Z1Scorable>(
  items: T[],
  topicTerms: string[],
  opts?: { boost?: number; penalty?: number },
): T[] {
  if (!items.length || !topicTerms.length) return items;
  const boost = opts?.boost ?? z1ThematicBoost();
  const penalty = opts?.penalty ?? z1BoilerplatePenalty();

  // Classify each item once (reuse provided topicHits when present).
  const onTheme = items.map((it) =>
    (it.topicHits ?? countTopicHits(it.text, topicTerms)) > 0,
  );
  // Which documents hold at least one on-theme chunk?
  const docHasOnTheme = new Set<number>();
  for (let i = 0; i < items.length; i++) {
    if (onTheme[i]) docHasOnTheme.add(items[i].docIndex);
  }

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (onTheme[i]) {
      it.score = it.score * boost;
    } else if (docHasOnTheme.has(it.docIndex) && looksLikeBoilerplateChunk(it.text)) {
      it.score = it.score * penalty;
    }
  }
  return items;
}

// ─── Document-Aware Text Chunking (Layer C) ──────────────────────────────────

// STABILITY FIX #3 (run-to-run flip variance): a long section subdivided at the
// 1500-char mark fragments a decisive passage across chunk boundaries, splitting
// its BM25 mass between two chunks. Small corpus deltas then re-rank those
// fragments differently run-to-run, flipping which one survives the budget cut.
// Larger chunks keep a decisive passage + its local context co-located in ONE
// chunk, preserving its BM25 mass. The chunker still cuts on sentence boundaries
// and starts fresh at SEC section headings, so larger chunks do not merge across
// sections. Env-overridable for tuning without a redeploy.
const CHUNK_SIZE = parseInt(process.env.RETRIEVAL_CHUNK_SIZE || "2200", 10);
const CHUNK_OVERLAP = parseInt(process.env.RETRIEVAL_CHUNK_OVERLAP || "300", 10);

// The analyzer joins documents with headers of the form:
//   "\n\n--- DOCUMENT: <title> [<url>] ---\n\n<text>"
// We split on that marker so each chunk can be attributed to a source document,
// which enables per-document budgeting (no single huge filing can dominate).
const DOC_HEADER_RE = /\n*---\s*DOCUMENT:\s*([\s\S]*?)\s*---\n*/g;

// v3g (Bug 1): pull the [<url>] out of a document header label so each chunk can
// carry the stable source-document identity. Header label looks like
// "<title> [<url>]"; the URL is the last bracketed group.
function extractDocUrlFromHeader(headerLabel: string): string | undefined {
  const m = headerLabel.match(/\[([^\]]+)\]\s*$/);
  return m ? m[1].trim() : undefined;
}

export interface Chunk {
  text: string;
  docIndex: number; // which source document this chunk came from
  docUrl?: string;  // v3g (Bug 1): stable source-document URL parsed from the
                    // "--- DOCUMENT: <title> [<url>] ---" header. Used to build a
                    // CONTENT-STABLE evidence fingerprint that does not collide
                    // across companies (positional docIndex/chunkIdx alone did).
  docTitle?: string; // v3g (quote sourceUrl fix): source-document title (sans the
                     // bracketed URL) so the evidence pack can re-emit a per-chunk
                     // "--- DOCUMENT: <title> [<url>] ---" header for provenance.
  seqInDoc?: number; // sequential index of this chunk WITHIN its source document.
  section?: string; // SEC item heading this chunk belongs to (e.g. "item1a"), if any
}

// ─── SEC Section Awareness ───────────────────────────────────────────────────
// A 10-K is one large blob; the chunker was section-blind, so risk-factor language
// in Item 1A competed with the whole filing under BM25 and was often crowded out
// for risk/oversight measures. We detect SEC item headings at the start of a line
// and tag every subsequent chunk with the current section until the next heading.
//
// Heading examples we match (case-insensitive, line-anchored):
//   "Item 1A. Risk Factors", "ITEM 7. Management's Discussion", "Item 7A."
// We normalize to a compact key like "item1a", "item7", "item7a".
const SEC_ITEM_HEADING_RE = /^\s*item\s+(\d{1,2}[a-c]?)\b[\.\:\s\-—]/i;

// REVIEWER FIX (v3d, issue #1/#4): plain-text extraction of EDGAR HTML frequently
// renders item headings INLINE ("...the following risk factors. Item 1A. Risk
// Factors The Company...") rather than on their own line, and may use a
// non-breaking space ("Item\u00a01A") or no space ("Item1A"). The line-anchored
// regex above missed all of these, so Item 1A was never tagged for several
// large 10-Ks (Alphabet/Amazon/Oracle/Salesforce) and the force-include found no
// candidate. We add an INLINE detector that pairs the item number with its
// canonical section title, which is unambiguous and TOC-safe.
//
// Canonical 10-K item titles we anchor on (item number -> title regex):
const SEC_ITEM_TITLES: Array<{ item: string; re: RegExp }> = [
  { item: "item1a", re: /item[\s\u00a0]*1a\b[\.\:\s\-—]{0,3}\s*risk\s+factors/i },
  { item: "item1b", re: /item[\s\u00a0]*1b\b[\.\:\s\-—]{0,3}\s*unresolved\s+staff/i },
  { item: "item7a", re: /item[\s\u00a0]*7a\b[\.\:\s\-—]{0,3}\s*quantitative\s+and\s+qualitative/i },
  { item: "item7", re: /item[\s\u00a0]*7\b[\.\:\s\-—]{0,3}\s*management['’]?s\s+discussion/i },
  { item: "item1", re: /item[\s\u00a0]*1\b[\.\:\s\-—]{0,3}\s*business\b/i },
  { item: "item10", re: /item[\s\u00a0]*10\b[\.\:\s\-—]{0,3}\s*directors[,\s]/i },
  { item: "item11", re: /item[\s\u00a0]*11\b[\.\:\s\-—]{0,3}\s*executive\s+compensation/i },
];

// I75 (Section-tagger non-SEC extension): most non-US annual reports use
// jurisdiction-specific heading terminology that the SEC canonical titles miss,
// so risk-factor bodies for UK / EU / APAC filers are never tagged and never
// benefit from the section boost or force-include mechanisms. These headings
// are mapped to the SAME normalised section keys (`item1a`, `item7`, etc.) as
// their SEC equivalents, so no downstream code needs to change — the semantic
// meaning "this is the risk-factors section" is what matters.
//
// Mappings by jurisdiction:
//   UK / IFRS annual reports  → "Principal Risks and Uncertainties" → item1a
//                              "Strategic Report" / "Business Review" → item7
//                              "Directors' Report" / "Corporate Governance Report" → item10
//   French URD                → "Facteurs de Risque" → item1a
//                              "Facteurs de risques" (variant) → item1a
//   Generic chapter form      → "Risk Factors" as a chapter heading (no "Item") → item1a
//                              "Risk Management" (chapter, not sub-clause) → item1a
//   APAC (HK / SG / JP EN)    → "Principal Risks" → item1a
//                              "Risk Management Report" → item1a
// We keep matches conservative (require multi-word phrases) so we do not tag
// stray in-prose mentions.
// I75b (over-firing fix): B1124 showed BCE regressed -5 TP because the pattern
// `principal\s+risks?\b(?!\s+of|\s+to)` matched mid-prose in enterprise-risk
// commentary ("the principal risks that could materially affect...") and
// tagged general enterprise risk chunks as `item1a`, displacing better AI-
// content chunks in the pack. All non-SEC patterns now REQUIRE start-of-line
// (or after \n) anchoring so they only fire on true heading text.
const NONSEC_ITEM_TITLES: Array<{ item: string; re: RegExp }> = [
  // UK principal-risks section (dominant UK convention post-Companies Act 2006).
  // Requires start-of-fragment/line + the fully qualified phrase.
  { item: "item1a", re: /(?:^|\n)\s*(?:\d+\.?\s*)?principal\s+risks?\s+and\s+uncertainties\b/i },
  // French URD (Universal Registration Document — AMF format). Heading only.
  { item: "item1a", re: /(?:^|\n)\s*(?:\d+\.?\s*)?facteurs?\s+de\s+risques?\b/i },
  // Generic chapter-heading "Risk Factors" (no "Item" prefix). Require the
  // words to be at heading-scale: preceded by a newline (or start) and NOT
  // preceded by "item" (which the SEC pattern already handles).
  { item: "item1a", re: /(?:^|\n)\s*(?:\d+\.?\s*)?risk\s+factors\s*(?:\n|$|\s{2,})/i },
  // UK strategic-report chapter (analogous to MD&A). Heading only.
  { item: "item7", re: /(?:^|\n)\s*(?:\d+\.?\s*)?strategic\s+report\b/i },
  // Corporate governance report — UK/EU governance disclosure heading only.
  { item: "item10", re: /(?:^|\n)\s*(?:\d+\.?\s*)?corporate\s+governance\s+report\b/i },
  // Removed patterns (I75b): 'principal risks?' unqualified (over-fires on
  // enterprise-risk prose), 'risk management report' (matches SFCR/ORSA/etc.
  // that discuss risk management processes but aren't the risk-factor
  // disclosure), 'business review' (matches BUSINESS REVIEW OF OPERATIONS
  // and MD&A prose ambiguously), 'directors' report' (Canadian AIF and
  // similar filings use this label for governance sections that don't
  // contain the substantive risk-factor content).
];

const ALL_ITEM_TITLES: Array<{ item: string; re: RegExp }> = [
  ...SEC_ITEM_TITLES,
  ...NONSEC_ITEM_TITLES,
];

// A line that is really a table-of-contents entry, e.g.
//   "Item 1A. Risk Factors .......... 23"  or  "Item 1A Risk Factors 23"
// ends in a (dotted) page number. We must NOT flip the active section on these,
// otherwise the section tag jumps to the TOC location, not the real section body.
const TOC_LINE_RE = /\.{2,}\s*\d+\s*$|\s\d{1,4}\s*$/;

function normalizeSecItem(raw: string): string {
  return "item" + raw.toLowerCase().replace(/\s+/g, "");
}

// Detect an SEC item heading inside an arbitrary text fragment. Prefers the
// unambiguous "item N + canonical title" inline match; falls back to a
// line-anchored "Item N." only when that line is NOT a TOC entry. Returns the
// FIRST (left-most) match so the active section reflects where the body begins.
// A fragment/line that lists 2+ "Item N" tokens is almost certainly a table of
// contents ("...Item 1 Business 4 Item 1A Risk Factors 23 Item 7..."), never a
// real section start. We must not flip the active section on these.
const MULTI_ITEM_RE = /item[\s\u00a0]*\d{1,2}[a-c]?\b/gi;
function isLikelyToc(fragment: string): boolean {
  const matches = fragment.match(MULTI_ITEM_RE);
  if (matches && matches.length >= 2) return true;
  return TOC_LINE_RE.test(fragment.trim());
}

// v3j-r10 FIX (Oracle Item 1A): an item title that appears MID-PROSE after a
// cross-reference connective ("...as well as our discussion in Item 7 Management's
// Discussion and Analysis...", "see Item 1A", "described in Item 7", "refer to
// Item 8") is a CROSS-REFERENCE, not a section start. Oracle's real Item 1A body
// opens with such a reference to Item 7, which previously caused the whole opening
// chunk (and the AI risk factor a few sentences later) to be mis-tagged `item7`,
// so the Item-1A reserve/force-include never saw the genuine AI risk passage and
// the grader returned No/0 quotes. We reject a title match whose immediately
// preceding words are a reference connective.
const XREF_CONNECTIVE_RE = /\b(in|see|under|within|to|of|discussion in|described in|set forth in|refer to|referred to in|pursuant to|as well as (?:our|the)?\s*discussion in|included (?:elsewhere )?in|contained in)\s*$/i;
function isCrossReferenceAt(fragment: string, idx: number): boolean {
  // Look at up to ~40 chars immediately preceding the matched item title.
  const before = fragment.slice(Math.max(0, idx - 40), idx);
  return XREF_CONNECTIVE_RE.test(before.replace(/[\s\u00a0]+$/, "") + " ");
}

function detectSecHeadingInFragment(fragment: string): string | undefined {
  // Guard: multi-item or page-numbered lines are TOC entries, not section starts.
  if (isLikelyToc(fragment)) return undefined;
  // Prefer the RIGHTMOST (last) title-anchored heading in the fragment, so a real
  // "Item 1A. Risk Factors" that follows earlier prose wins over an earlier item.
  let best: { item: string; idx: number } | undefined;
  for (const { item, re } of ALL_ITEM_TITLES) {
    const m = re.exec(fragment);
    // I75: accept both SEC-canonical phrases AND the non-SEC equivalents added
    // to ALL_ITEM_TITLES (principal risks, facteurs de risque, strategic report,
    // etc.). The guard prevents accidentally-matched item numbers without a
    // canonical title from flipping the active section.
    if (m && /risk\s+factors|management|quantitative|business|directors|executive\s+compensation|unresolved|principal\s+risks|facteurs\s+de\s+risques?|strategic\s+report|business\s+review|corporate\s+governance\s+report/i.test(m[0])) {
      // v3j-r10: skip in-prose cross-references ("...discussion in Item 7 ...").
      if (isCrossReferenceAt(fragment, m.index)) continue;
      if (!best || m.index > best.idx) best = { item, idx: m.index };
    }
  }
  if (best) return best.item;
  // Fallback: a bare "Item N." heading (non-TOC, single item).
  const lm = SEC_ITEM_HEADING_RE.exec(fragment);
  if (lm) return normalizeSecItem(lm[1]);
  return undefined;
}

/** Detect the SEC item heading at the start of a text block, if present. */
export function detectSecSection(block: string): string | undefined {
  // Inspect the first few lines only — headings appear at the top of a section.
  const head = block.split(/\n/, 6).join("\n");
  const lines = head.split(/\n/);
  for (const line of lines) {
    const m = SEC_ITEM_HEADING_RE.exec(line);
    if (m) return normalizeSecItem(m[1]);
  }
  return undefined;
}

function extractDocTitleFromHeader(headerLabel: string): string {
  // Header label looks like "<title> [<url>]"; strip the trailing bracketed URL.
  return headerLabel.replace(/\s*\[[^\]]+\]\s*$/, "").trim() || headerLabel.trim();
}

function splitIntoDocuments(combinedText: string): Array<{ header: string; body: string; url?: string; title?: string }> {
  const segments: Array<{ header: string; body: string; url?: string; title?: string }> = [];
  let lastIndex = 0;
  let lastHeader = "Document 1";
  let match: RegExpExecArray | null;
  DOC_HEADER_RE.lastIndex = 0;
  let foundAny = false;

  while ((match = DOC_HEADER_RE.exec(combinedText)) !== null) {
    foundAny = true;
    const body = combinedText.slice(lastIndex, match.index);
    if (body.trim()) segments.push({ header: lastHeader, body, url: extractDocUrlFromHeader(lastHeader), title: extractDocTitleFromHeader(lastHeader) });
    lastHeader = (match[1] || "").trim() || `Document ${segments.length + 1}`;
    lastIndex = DOC_HEADER_RE.lastIndex;
  }
  // Trailing body after the last header (or the whole text if no headers).
  const tail = combinedText.slice(lastIndex);
  if (tail.trim()) segments.push({ header: lastHeader, body: tail, url: extractDocUrlFromHeader(lastHeader), title: extractDocTitleFromHeader(lastHeader) });

  if (!foundAny && segments.length === 0 && combinedText.trim()) {
    segments.push({ header: "Document 1", body: combinedText });
  }
  return segments;
}

/**
 * Chunk a single text body (sentence-aware with overlap), tracking the current
 * SEC item section. We split on sentence boundaries AND newlines so that
 * line-anchored item headings are detectable; whenever a fragment begins a new
 * SEC item, the active section flips and subsequent chunks inherit it.
 */
// v3e (Section 2): PDF section-recovery. Plain-text extracted from a 10-K PDF
// frequently loses the line structure the heading detectors rely on, so Item 1A
// (and 7/7A) headings sit mid-line and go untagged. When a body clearly looks like
// an SEC annual filing (canonical item titles present somewhere) but the normal
// fragment scan would miss them, we NORMALIZE the text by inserting a newline
// immediately before each canonical "Item NA. <Title>" heading. This makes the
// existing, well-tested line/fragment detectors fire without changing their logic.
// Topic-agnostic: it only restores SEC structural headings, never topic keywords.
function recoverSecHeadingNewlines(text: string): string {
  // Cheap pre-check: only do work if at least one canonical SEC item title
  // appears. Non-SEC headings already carry the line structure (they're in
  // native PDFs published with proper newlines) so no recovery is needed.
  // I75b: only SEC patterns considered here to avoid re-fragmenting non-SEC
  // documents. Using ALL_ITEM_TITLES caused BCE to fragment its Contentstack
  // annual filing further and shifted scorer verdicts even for identical
  // pack composition (chunk boundaries changed).
  let hasCanonical = false;
  for (const { re } of SEC_ITEM_TITLES) { if (re.test(text)) { hasCanonical = true; break; } }
  if (!hasCanonical) return text;
  let out = text;
  // v3j-r10 FIX (Oracle): do NOT break before an item title that is an in-prose
  // CROSS-REFERENCE ("...as well as our discussion in Item 7 Management's
  // Discussion..."). Inserting a newline there would split the connective from
  // the title, defeating the downstream xref guard and mis-flipping the active
  // section (Oracle's Item 1A body opens with such a reference to Item 7, which
  // previously buried the AI risk factor under an `item7` tag).
  const breakBeforeIfHeading = (whole: string, offset: number, full: string): string => {
    const before = full.slice(Math.max(0, offset - 40), offset);
    if (XREF_CONNECTIVE_RE.test(before.replace(/[\s\u00a0]+$/, "") + " ")) return whole; // keep inline
    return `\n${whole}`;
  };
  // Insert a break before each canonical heading occurrence so it starts a fragment.
  // I75b: revert to SEC-only patterns here. The section-tagger (detectSecHeading
  // InFragment) still USES ALL_ITEM_TITLES so non-SEC filings get their sections
  // tagged — but this normalisation only touches SEC-formatted PDF flat text.
  for (const { re } of SEC_ITEM_TITLES) {
    const g = new RegExp(re.source, "gi");
    out = out.replace(g, breakBeforeIfHeading as unknown as (substring: string, ...args: any[]) => string);
  }
  // Also break before bare "Item NA." forms that are followed by capitalized prose
  // (covers titles we don't enumerate), but NOT inside an obvious TOC dotted line,
  // and NOT when preceded by a cross-reference connective.
  out = out.replace(/([^\n])(\s+)(item[\s\u00a0]*\d{1,2}[a-c]?[\.\:][\s\u00a0]*[A-Z])/gi, (whole, p1, _sp, p3, offset, full) => {
    const before = (full as string).slice(Math.max(0, offset - 40), offset + (p1 as string).length);
    if (XREF_CONNECTIVE_RE.test(before.replace(/[\s\u00a0]+$/, "") + " ")) return whole;
    return `${p1}\n${p3}`;
  });
  return out;
}

function chunkBody(rawText: string): Array<{ text: string; section?: string }> {
  // v3e (Section 2): recover SEC item-heading line structure for PDF-extracted
  // filings so Item 1A is taggable even when extraction flattened the headings.
  const text = recoverSecHeadingNewlines(rawText);
  const chunks: Array<{ text: string; section?: string }> = [];
  // Split on sentence boundaries while preserving newlines as their own break so
  // headings on their own line are seen as fragment starts.
  const fragments = text.split(/(?<=[.!?])\s+|\n+/);
  let currentChunk = "";
  let currentSection: string | undefined = undefined;
  let chunkStartSection: string | undefined = undefined;

  const flush = () => {
    if (currentChunk.trim()) {
      chunks.push({ text: currentChunk.trim(), section: chunkStartSection });
    }
  };

  for (let fi = 0; fi < fragments.length; fi++) {
    const fragment = fragments[fi];
    if (!fragment) continue;
    // Detect a section heading anywhere in this fragment (inline or line-anchored,
    // TOC-suppressed). REVIEWER FIX v3d: previously only the start-of-fragment
    // line-anchored form was detected, which missed inline EDGAR headings. The
    // sentence splitter also separates "Item 1A." from its title "Risk Factors"
    // (two fragments), so we detect over a small look-ahead window that re-joins
    // this fragment with the next one before testing the title-anchored pattern.
    const lookAhead = (fragment + " " + (fragments[fi + 1] || "")).slice(0, 160);
    const detected = detectSecHeadingInFragment(fragment) || detectSecHeadingInFragment(lookAhead);
    if (detected && detected !== currentSection) {
      // A NEW section begins here. REVIEWER FIX v3d: start a fresh chunk at the
      // heading so each SEC item's body becomes its own retrievable, correctly
      // tagged unit (Item 1A indexed separately), instead of being merged into a
      // neighbouring section's chunk and mis-tagged by a later heading.
      if (currentChunk.trim()) flush();
      currentChunk = "";
      currentSection = detected;
      chunkStartSection = detected;
    } else if (detected) {
      currentSection = detected;
      if (!chunkStartSection) chunkStartSection = detected;
    }

    if (currentChunk.length + fragment.length > CHUNK_SIZE && currentChunk.length > 0) {
      flush();
      const words = currentChunk.split(/\s+/);
      const overlapWords = words.slice(-Math.floor(CHUNK_OVERLAP / 5));
      currentChunk = overlapWords.join(" ") + " " + fragment;
      chunkStartSection = currentSection;
    } else {
      if (currentChunk.length === 0) chunkStartSection = currentSection;
      currentChunk += (currentChunk ? " " : "") + fragment;
    }
  }
  flush();
  return chunks;
}

/** Backward-compatible flat chunker (text only). */
export function chunkText(text: string): string[] {
  return chunkDocuments(text).map((c) => c.text);
}

/** Document-aware chunker: returns chunks tagged with their source doc index. */
export function chunkDocuments(combinedText: string): Chunk[] {
  const docs = splitIntoDocuments(combinedText);
  // CHUNKING_DETERMINISTIC (flag 8): when ON, order documents by a stable key
  // (canonical URL, then title) before assigning docIndex, so chunk docIndex and
  // seqInDoc boundaries are independent of fetch/assembly order. Within-doc
  // chunking (chunkBody) is already a pure function of text + window/stride, so
  // this is the only source of cross-run chunk nondeterminism. When OFF, the
  // original splitIntoDocuments order is preserved byte-for-byte.
  const orderedDocs = chunkingDeterministicEnabled()
    ? [...docs].sort(compareDocsForStableChunking)
    : docs;
  const out: Chunk[] = [];
  orderedDocs.forEach((doc, docIndex) => {
    let seqInDoc = 0;
    for (const c of chunkBody(doc.body)) {
      out.push({ text: c.text, docIndex, docUrl: doc.url, docTitle: doc.title, seqInDoc, section: c.section });
      seqInDoc++;
    }
  });
  return out;
}

// ─── Evidence Pack Builder ───────────────────────────────────────────────────

export interface EvidencePack {
  measureId: string;
  text: string;
  chunkCount: number;
  totalChars: number;
  topicHits: number; // Layer D: how many topic mentions actually reached the pack
  // v3g (Bug 1): SHA1 over an EXPLICIT, CONTENT-STABLE identity:
  //   companyId | frameworkId | measureId | sorted(docUrl#seqInDoc#sha1(chunkText))
  // This is unique per (company, measure) and identical only when the genuine
  // evidence pack is identical, eliminating the cross-company positional
  // collisions of the old (docIndex:chunkIdx) scheme.
  fingerprint: string;
  // v3g (Bug 1): false when the pack has zero chunks (empty/degenerate). Empty
  // packs get a per-(company,measure) sentinel fingerprint and are NOT eligible
  // for verdict-cache reuse.
  fingerprintEligible: boolean;
  // v3j (Bug 2 deterministic force-include): how many chunks in this pack were
  // GUARANTEED into it by the source-type-aware force-include path (e.g. genuine
  // Item 1A body chunks for a 10-K-bound measure), regardless of retriever score.
  // The worker uses this to assert the invariant: every filing-bound measure whose
  // required document is present in corpus MUST have forceIncludedCount >= 1.
  forceIncludedCount: number;
  // Provenance for QA: the source-document URL the forced chunks came from (if any).
  forceIncludedDocUrl?: string;
  // True when the corpus contained a document matching this measure's required
  // source type (so a missing force-include is a real failure, not "nothing to do").
  requiredDocPresent: boolean;
  // I51-B: Per-measure passage-retrieval telemetry (diagnostic-only, no scoring impact).
  // Records which chunks BM25 selected into the pack: docUrl, docTitle, chunk preview,
  // BM25 score, forced-include flag, and per-doc chunk count. Used for offline analysis
  // of the retrieval→scoring bridge. Empty when no chunks selected.
  passageDiagnostics?: {
    topChunks: Array<{
      docUrl: string | null;
      docTitle: string | null;
      seqInDoc: number | null;
      score: number;
      textPreview: string;
      forced: boolean;
    }>;
    docBreakdown: Array<{ docUrl: string | null; chunkCount: number }>;
    queryTermCount: number;
    // R4 (2026-09): LOUD empty-corpus signal. Set true by the empty-corpus
    // sentinel when the whole category corpus produced zero chunks, so an
    // operationally-empty pack is machine-distinguishable from a substantive
    // "topic absent in a non-empty corpus" pack (which has topChunks etc but
    // no emptyCorpus flag). emptyCorpusReason carries a machine-readable code.
    emptyCorpus?: boolean;
    emptyCorpusReason?: string;
  };
  // Task F: per-quote chunk-rank audit for the near-cutoff analysis. Populated by
  // rescorePackWithLLM (LLM rescore path only): an ordered record of ALL rescored
  // candidates with their post-blend rank, scores, char length, cumulative offset,
  // and inclusion/drop status, plus the blended-score gap at the budget cut.
  // Diagnostic-only; never influences scoring. Absent when rescoring is off.
  chunkRankAudit?: ChunkRankAudit;
  // RETRIEVAL_PRIMARY_DISCLOSURE (re-ranking fix): the ORDERED candidate chunks the
  // profile pack builder actually selected into this pack (the real Chunk objects,
  // not previews). Populated ONLY when retrievalPrimaryDisclosureEnabled() is true,
  // so with the profile OFF this field is ABSENT and the serialized pack is
  // byte-identical to before. Consumed by rescorePackWithLLM to RE-RANK the
  // profile-built candidate set instead of rebuilding a fresh BM25 pool from
  // combinedText. The analyzer strips this field after rescoring so it never flows
  // into the verdict cache / DB. Non-serialized by contract.
  profileCandidateChunks?: Chunk[];
  // RETRIEVAL_PRIMARY_DISCLOSURE (graded-packs diagnostic): doc URLs of the chunks
  // actually INCLUDED in the re-ranked pack, populated by rescorePackWithLLM on the
  // profile re-rank path only. Lets the graded-packs harness detect which primary
  // disclosures reached a graded pack. Diagnostic-only; absent when profile OFF.
  gradedIncludedDocUrls?: string[];
}

// Task F: ordered rescore-candidate audit attached to an EvidencePack.
export interface ChunkRankAuditEntry {
  blendedRank: number;      // 0-based rank after the BM25+LLM blend sort
  blended: number;          // blended (final) score
  bm25: number;             // raw BM25 score
  llm: number | null;       // LLM relevance score (null if the LLM didn't score it)
  charLen: number;          // candidate chunk length in chars
  charOffset: number | null; // cumulative char offset in the pack if included, else null
  included: boolean;
  dropReason: string | null; // "char-budget" | "chunk-cap" | "per-doc-cap" | "full-doc-included"
  docIndex: number;
  fingerprint: string;      // short text fingerprint (NOT full text)
}

export interface ChunkRankAudit {
  measureId: string;
  budgetChars: number;
  budgetChunks: number;
  totalCandidates: number;
  totalIncluded: number;      // rescored candidates included (excludes full-doc entries)
  fullDocsIncluded: number;   // full-document inclusions that also consumed budget
  lastIncludedBlended: number | null;  // blended score of the last INCLUDED candidate
  firstExcludedBlended: number | null; // blended score of the first EXCLUDED candidate
  blendedGapAtCut: number | null;      // lastIncluded - firstExcluded (the gap at the cut)
  entries: ChunkRankAuditEntry[];
}

// ─── Per-Measure SEC Section Relevance ───────────────────────────────────────
// Map a measure to the SEC 10-K item sections most likely to contain its evidence,
// based on the measure's category/title. Chunks tagged with a relevant section get
// a BM25 bonus so risk-factor (Item 1A) / MD&A (Item 7/7A) / governance (Item 10/11)
// passages surface for the right questions instead of being crowded out by the
// undifferentiated filing blob. Returns an empty set when no section applies (so
// non-SEC corpora are unaffected).
function relevantSecSections(measure: FrameworkMeasure): Set<string> {
  // I75 (Section-mapper narrowing): the previous version fired on very loose
  // keywords ("strategy", "management", "policy", "responsible") that appear in
  // essentially every measure title, so every measure ended up mapped to 4-6
  // sections. When we raised RETRIEVAL_SECTION_BOOST to test hypothesis A, that
  // over-broad mapping indiscriminately promoted item1a/item7/item10 chunks
  // over topic-relevant chunks and REGRESSED recall (B1123 −2 TP vs B1121).
  //
  // New rule: only map a measure to SEC sections when there is an EXPLICIT signal
  // that the measure requires evidence FROM those sections. Two accepted signals:
  //   (a) requiredSourceTypes names a periodic regulatory filing, OR
  //   (b) the measure ID/title/definition contains a LITERAL section reference
  //       ("item 1a", "risk factors", "MD&A", "10-K", "20-F", "proxy", "DEF 14A",
  //        "principal risks", "facteurs de risque").
  // We deliberately DO NOT map on generic words like "strategy", "board",
  // "governance", "policy", or "risk" (unqualified) — those match everything.
  const hay = `${measure.measureId} ${measure.title} ${measure.definition || ""}`.toLowerCase();
  const out = new Set<string>();

  const reqTypes = ((measure as any).requiredSourceTypes || []) as string[];
  const filingRe = /regulatory|filing|10-?k|20-?f|annual\s*report|periodic|def\s*14a|proxy/i;
  const isFilingBound = reqTypes.some((t) => filingRe.test(String(t)));

  // Literal-reference signals in measure text — these are unambiguous.
  const mentionsItem1a = /item\s*1a|risk\s*factors?\s*disclosure|risk\s*factors?\s*section|principal\s*risks|facteurs\s*de\s*risque/i.test(hay);
  const mentionsMDA = /md&a|management['’]s?\s*discussion\s*and\s*analysis|mda\b/i.test(hay);
  const mentionsProxy = /proxy\s*statement|def\s*14a|management\s*information\s*circular|management\s*proxy\s*circular/i.test(hay);
  const mentions10Kish = /\b10-?k\b|\b20-?f\b|annual\s*report\s*on\s*form|urd\b|universal\s*registration/i.test(hay);

  // (a) requiredSourceTypes filing — pin to the sections most likely to carry
  //     the substantive text: Item 1A (risks), Item 7/7A (MD&A / quantitative).
  if (isFilingBound) {
    out.add("item1a");
    out.add("item7");
    out.add("item7a");
  }

  // (b) literal reference to Item 1A / Risk Factors / Principal Risks.
  if (mentionsItem1a) {
    out.add("item1a");
  }
  // (b) literal reference to MD&A.
  if (mentionsMDA) {
    out.add("item7");
    out.add("item7a");
  }
  // (b) literal reference to a proxy statement (DEF 14A) → Item 10/11 sections.
  if (mentionsProxy) {
    out.add("item10");
    out.add("item11");
  }
  // (b) literal reference to 10-K/20-F/annual report/URD in the MEASURE itself
  //     (not just a general "annual report" mention downstream). Add the risk and
  //     MD&A sections so a measure whose text says "20-F" without further detail
  //     still gets pinned appropriately.
  if (mentions10Kish) {
    out.add("item1a");
    out.add("item7");
    out.add("item7a");
  }

  return out;
}

// True when a measure's definition specifically requires a regulatory annual
// filing (10-K / 20-F / annual report risk factors). Used to force-include the
// top Item 1A chunk so filing-specific measures (the 9.x family) can never be
// starved by keyword-dense non-regulatory documents.
function requiresRegulatoryFiling(measure: FrameworkMeasure): boolean {
  // v3e (Section 5): prefer the declarative requiredSourceTypes signal (topic-agnostic,
  // template-driven). Fall back to the legacy text heuristic for measures that have not
  // yet been annotated, so behavior is unchanged for un-migrated frameworks.
  const reqTypes = ((measure as any).requiredSourceTypes || []) as string[];
  if (reqTypes.some((t) => /regulatory|filing|10-?k|20-?f|annual|periodic/i.test(String(t)))) {
    return true;
  }
  const hay = `${measure.measureId} ${measure.title} ${measure.definition || ""}`.toLowerCase();
  // I75: extended to jurisdictional equivalents. A measure asking about
  // "principal risks", "facteurs de risque", or a "universal registration
  // document" is asking for the same substantive filing content as a 10-K risk-
  // factor disclosure. Recognising these keeps the force-include path active for
  // non-SEC filers, which was previously blocked because the text heuristic only
  // matched US filing terminology.
  return /10-?k|20-?f|form\s*10|annual report|risk-?factor|risk factor|regulatory filing|securities filing|principal risks?|facteurs\s+de\s+risques?|universal\s+registration\s+document|\burd\b|annual\s+information\s+form|20-?f|40-?f/.test(hay);
}

// v3g (Bug 2): does this document URL/title look like a regulatory ANNUAL filing
// (10-K / 20-F / 40-F / annual report) — i.e. one that should contain an Item 1A
// (or equivalent) risk-factors section? Topic-agnostic; URL/title shape only.
function isRegulatoryAnnualFilingDoc(url: string | undefined, title: string | undefined): boolean {
  const s = `${url || ""} ${title || ""}`.toLowerCase();
  if (!s.trim()) return false;
  // v3j-r3: a PROXY statement (DEF 14A) is NOT an annual filing, even though it is
  // an EDGAR primary HTML doc and the greedy section tagger may stamp parts of it
  // as "item1a" (it cross-references the 10-K's Item 1A and contains governance/
  // compensation risk prose). Excluding proxies here keeps the 10-K (Item 1A) and
  // DEF 14A (board/governance) force-include paths cleanly separated by source type.
  if (isProxyDoc(url, title)) return false;
  // EDGAR primary-document archive shape: /archives/edgar/data/<cik>/<accession>/...
  const isEdgarPrimary = /sec\.gov\/archives\/edgar\/data\/\d+\//.test(s) && /\.htm/.test(s) && !/index\.htm|-index\.htm/.test(s);
  // I75 (non-SEC extension): recognise the well-known non-US annual-filing shapes.
  // The URL patterns are conservative — they match filenames or path segments that
  // are unambiguously the primary annual filing / URD document. Marketing or
  // summary landing pages ARE excluded (they don't contain risk-factor prose).
  // I75b (BCE regression fix): Canadian AIF and IFRS "sustainability statement"
  // patterns were dropped from the recognition set because BCE's 2023 AIF hosted
  // on Contentstack was selected as the "annual filing" and displaced better
  // AI-content chunks in packs. These filings often lack a substantive risk-
  // factor section and are not reliable substitutes for a 10-K/20-F/URD/annual
  // report. If a company files a Canadian AIF, its full annual report + MD&A
  // (already recognised by "annual report" / "annual-report") carries the same
  // risk information more comprehensively.
  const looksAnnual =
    /10-?k|20-?f|40-?f|annual.?report|年度报告|年度報告|年报|年報|informe.?anual|informe.?integrado/.test(s) ||
    // French/European URD: "universal-registration-document", "urd-", "documenturd", "integrated-report"
    /universal[-_\s]?registration[-_\s]?document|\burd[-_]\d|documenturd|urd_20\d{2}|integrated[-_\s]?report/.test(s) ||
    // English variations: "annual-accounts", "annual-report-and-accounts"
    /annual[-_\s]?account|annual[-_\s]?report[-_\s]?and[-_\s]?account/.test(s) ||
    // ASX / Australian annual filings ("asxpdf/YYYYMMDD/.../<accession>.pdf").
    /announcements\.asx\.com\.au\/asxpdf\//.test(s) ||
    // HK EX filings / HKEX news filings (annual-report-YYYY, ar-YYYY).
    /\b(?:hkexnews|hkexnew)\b|\bannual[-_\s]?report[-_\s]?20\d{2}\b/.test(s);
  // Exclude marketing summary pages that share the "annual-report" token but do
  // not contain the substantive risk-factor prose (they are landing pages).
  const isSummaryLanding =
    /annual[-_\s]?reports?\/\d{4}summary\/?$|\/summary\/?$|annual[-_\s]?report[-_\s]?summary/.test(s) ||
    /-summary\.pdf$|_summary\.pdf$/.test(s);
  if (isSummaryLanding) return false;
  // <ticker>-YYYYMMDD.htm EDGAR primary docs carry no form token in the name; treat
  // an EDGAR primary HTML document as a candidate annual filing (the recency/type
  // layer disambiguates which period it is). This is the Bug 2/3/5 unifier.
  return looksAnnual || isEdgarPrimary;
}

// Heuristic: does this chunk look like it came from a real 10-K/20-F risk-factor
// section? We require the Item 1A section tag OR explicit risk-factor language,
// AND at least one AI/ML topic term, so we never force in an irrelevant chunk.
function looksLike10KRiskChunk(chunkText: string, section: string | undefined, topicTerms: string[]): boolean {
  const t = chunkText.toLowerCase();
  // v3e (Section 5): TOPIC-AGNOSTIC softening. A chunk that the chunker positively
  // tagged as Item 1A is, by definition, the regulatory risk-factor section we want
  // to force-include — so accept it even with zero topic hits (the topicTerms are
  // framework-derived and may legitimately miss an issuer's idiosyncratic wording,
  // e.g. "machine learning" vs the framework's "artificial intelligence"). For the
  // weaker, untagged heuristics (b)/(c) we still require at least one framework topic
  // term so we never force in an unrelated risk paragraph.
  if (section === "item1a") return true;
  if (countTopicHits(chunkText, topicTerms) === 0) return false;
  if (/risk factors|item\s*1a/.test(t)) return true;
  const hasRiskProse = /(could|may|might)\s+(adversely|materially|negatively)\s+(affect|impact|harm)|adversely affect our|harm our business|risks (related to|associated with|relating to)|subject us to|expose us to|regulatory.{0,30}(risk|scrutiny|uncertaint)/.test(t);
  return hasRiskProse;
}

// ___ v3j (Bug 2): DETERMINISTIC source-type-aware force-include helpers ___
//
// Root cause of the partial Bug-2 fix (validator v3i): the prior force-include
// chose the Item 1A chunk that ranked highest under the PER-MEASURE BM25 query.
// For Risk Q1 the highest-scoring item1a-tagged chunk was frequently the TABLE
// OF CONTENTS block or a CROSS-REFERENCE -- both tagged item1a and mentioning
// "Risk Factors" but containing no actual risk-factor body prose -- so the grader
// saw no real disclosure and returned No / 0 quotes even though the 10-K Item 1A
// body was in the corpus. We now force-include GENUINE Item 1A BODY chunks by
// document POSITION, independent of the measure's query, so every filing-bound
// measure sees the same real Risk Factors text regardless of its phrasing.

// A chunk is a genuine Item 1A BODY chunk when it is item1a-tagged AND is not a
// table-of-contents block AND is not merely a cross-reference to Item 1A.
function isItem1aBodyChunk(chunk: Chunk): boolean {
  if (chunk.section !== "item1a") return false;
  // v3j-r3: reject item1a-tagged chunks whose source doc is identifiable as a PROXY
  // by URL/title. (Proxies whose filename is a bare <ticker>-YYYYMMDD.htm are caught
  // instead by the DOCUMENT-LEVEL proxy classifier in buildEvidencePackForMeasure,
  // which is robust and avoids stripping genuine 10-K Item 1A chunks that merely
  // mention "proxy"/"nominee" in passing.)
  if (isProxyDoc(chunk.docUrl, chunk.docTitle)) return false;
  const t = chunk.text;
  if (!t || t.length < 200) return false;
  if (isLikelyToc(t)) return false;
  const isCrossRefOnly =
    /(see|refer to|described in|discussed in|set forth in|contained in)[^.]{0,60}item[\s\u00a0]*1a/i.test(t) &&
    !/(could|may|might|would)\s+(adversely|materially|negatively|significantly)?\s*(affect|impact|harm|reduce|impair)|adversely affect our|harm our (business|reputation)|subject us to|expose us to|we (face|are subject to|may be unable)/i.test(t);
  if (isCrossRefOnly) return false;
  return true;
}

// Does this measure require a regulatory ANNUAL filing (10-K/20-F -> Item 1A)?
function measureRequiresAnnualFiling(measure: FrameworkMeasure): boolean {
  return requiresRegulatoryFiling(measure);
}

// Does this measure require a PROXY statement (DEF 14A -> board/governance)?
function measureRequiresProxy(measure: FrameworkMeasure): boolean {
  const reqTypes = ((measure as any).requiredSourceTypes || []) as string[];
  if (reqTypes.some((t) => /proxy|def.?14a|14a/i.test(String(t)))) return true;
  const hay = `${measure.measureId} ${measure.title} ${measure.definition || ""}`.toLowerCase();
  return /def\s*14a|proxy statement|proxy circular/.test(hay);
}

// v3j-r9 FIX (Oracle): authoritative SEC FORM-TYPE classification from the
// DOCUMENT TITLE/URL, which survives BM25 compression intact (the body cover page
// often does not). EDGAR documents carry an exact form-type title such as
// "10-K - SEC.gov" / "10-Q - SEC.gov"; third-party mirrors carry "... Annual
// Report ... Form 10-K ...". Returns "10-q" | "10-k" | undefined (unknown).
function secFormTypeFromMeta(url: string | undefined, title: string | undefined): "10-q" | "10-k" | undefined {
  const u = (url || "").toLowerCase();
  const t = (title || "").toLowerCase();
  // 1) Exact EDGAR form-type title ("10-q - sec.gov", "10-k - sec.gov").
  if (/\b10-?q\b/.test(t) && /sec\.gov/.test(t)) return "10-q";
  if (/\b10-?k\b/.test(t) && /sec\.gov/.test(t)) return "10-k";
  // 2) Quarterly is explicit anywhere in title/url => 10-Q (annual reports never
  //    say "10-Q"; a 10-K title saying "quarterly" does not occur).
  if (/\b10-?q\b|\bquarterly report\b/.test(`${u} ${t}`)) return "10-q";
  // 3) Annual-report / 10-K language in title (covers third-party mirrors).
  if (/\b10-?k\b|\bannual report\b/.test(`${u} ${t}`)) return "10-k";
  return undefined;
}

// Is this document a proxy statement (DEF 14A)? URL/title shape only.
function isProxyDoc(url: string | undefined, title: string | undefined): boolean {
  const s = `${url || ""} ${title || ""}`.toLowerCase();
  if (!s.trim()) return false;
  return /def.?14a|\bproxy\b|proxy.?statement|notice of annual meeting/.test(s);
}

// Tunables (env-overridable so behavior can be adjusted without a code change).
const TOPIC_RELEVANCE_WEIGHT = parseFloat(process.env.RETRIEVAL_TOPIC_WEIGHT || "2.0");
// Additive bonus applied to a chunk's blended score when its SEC section matches
// one of the measure's relevant sections. Tuned to be comparable to the topic
// bonus so on-section evidence is preferred without overwhelming BM25 relevance.
const SEC_SECTION_BOOST = parseFloat(process.env.RETRIEVAL_SECTION_BOOST || "2.5");
const MAX_CHUNKS_PER_DOC = parseInt(process.env.RETRIEVAL_MAX_CHUNKS_PER_DOC || "5", 10);
// STABILITY FIX #2 (run-to-run flip variance): the primary filing (10-K / 20-F /
// annual report) is where decisive on-topic evidence most often lives, yet it was
// capped at the same 5-chunk per-doc budget as every peripheral doc. When a
// decisive on-topic chunk ranked 6th within that filing, it was cut — and small
// run-to-run BM25 shifts moved chunks across that 5-slot boundary, flipping the
// answer. Raising the cap for the PRIMARY filing only (peripheral docs keep 5)
// lets more of the authoritative filing's on-topic evidence survive. Applied via
// isRegulatoryAnnualFilingDoc(), so it is topic-agnostic. Env-overridable.
const PRIMARY_MAX_CHUNKS_PER_DOC = parseInt(process.env.RETRIEVAL_PRIMARY_MAX_CHUNKS_PER_DOC || "10", 10);
// STABILITY FIX #1 (run-to-run flip variance): raised 4 -> 8 so the decisive
// on-topic chunk survives the budget cut instead of sitting just below the floor
// where small corpus deltas flip it in and out run-to-run. Goodhart guard: the
// topic floor only admits chunks with topicHits > 0 (see Step 1 below), so a
// higher floor cannot manufacture on-topic evidence where none exists — it only
// stops genuinely on-topic evidence from being starved by generic boilerplate.
const GUARANTEED_TOPIC_CHUNKS = parseInt(process.env.RETRIEVAL_GUARANTEED_TOPIC_CHUNKS || "8", 10);

// Per-measure evidence budget. Previously hardcoded at topK=12 / maxChars=8000
// (~2K tokens), which capped how much of the fetched corpus each question could
// ever "see". Raising these lets the scorer examine substantially more evidence
// per measure. Env-overridable so it can be tuned without a redeploy.
// Raised 20 -> 24 so the enlarged, self-sizing BM25 reserve (below) cannot starve
// the topic floor / score-fill stages: the reserve may now claim up to
// BM25_RESERVE_CHUNKS slots, so topK must leave headroom for topic + fill chunks.
// B3 (retrieval recall): defaults raised (top-k 30→45, max-chars 30000→45000) to
// favour recall so genuinely on-topic evidence is less likely to be cut before
// scoring. Still env-overridable; kept consistent with passage-rescore.ts / analyzer.ts.
const EVIDENCE_TOP_K = parseInt(process.env.RETRIEVAL_EVIDENCE_TOP_K || "45", 10);
const EVIDENCE_MAX_CHARS = parseInt(process.env.RETRIEVAL_EVIDENCE_MAX_CHARS || "45000", 10);

// REVIEWER FIX v3d rec #1 (augment-not-displace): for regulatory-filing measures
// (9.x / risk-factor), the forced Item 1A chunk(s) are added on a DEDICATED extra
// budget on top of the normal pack, so guaranteeing Item 1A never evicts other
// supporting evidence. Force up to N chunks within EXTRA_CHARS of headroom.
const REG_FILING_FORCE_CHUNKS = parseInt(process.env.RETRIEVAL_REG_FILING_FORCE_CHUNKS || "2", 10);
const REG_FILING_EXTRA_CHARS = parseInt(process.env.RETRIEVAL_REG_FILING_EXTRA_CHARS || "4000", 10);

// v3j (Bug 2 deterministic force-include): number of GENUINE Item 1A body chunks
// to guarantee into a 10-K-bound measure's pack by document position, and the
// dedicated extra character budget reserved for them (separate from the normal
// pack budget so the guarantee never evicts other supporting evidence). N=3 per
// the validator's Section 2.4 prescription.
const FORCE_INCLUDE_CHUNKS = parseInt(process.env.RETRIEVAL_FORCE_INCLUDE_CHUNKS || "4", 10);
const FORCE_INCLUDE_EXTRA_CHARS = parseInt(process.env.RETRIEVAL_FORCE_INCLUDE_EXTRA_CHARS || "9000", 10);

// Lever 1 (BM25 reserve, augment-not-displace): guarantee the top-N chunks by
// PURE BM25 score (no topic or section bonus) into the pack on a dedicated extra
// budget. This protects high-value measure-specific evidence (e.g. CDP
// questionnaires, structured ESG disclosures) from being displaced by topic-dense
// but measure-generic prose (e.g. sustainability marketing PDFs that score high on
// topic hits but low on measure-specific BM25). Follows the same augment-not-displace
// pattern as FORCE_INCLUDE_EXTRA_CHARS for Item 1A.
// Lever 2: raise the effective total char budget by BM25_RESERVE_EXTRA_CHARS so
// topic floor and score fill AUGMENT rather than REPLACE the BM25-reserved chunks.
//
// GENERALISATION (v3k): the original reserve of 4 was too small. Chunk-level
// diagnostics across the Nature/Biodiversity framework showed that a measure's
// genuinely measure-specific structured evidence (CDP questionnaires, ESG
// non-financial statements, engagement reports) routinely occupies pure-BM25
// ranks 1–15 with scores of 20–48 — far above the corpus p90 (~10) and p50 (~3).
// Guaranteeing only the top 4 left ranks 5–15 (equally strong, measure-specific)
// to the blended selection, where topic-keyword-dense but measure-generic prose
// (marketing/strategy PDFs) displaced them. That is what regressed Nestlé 1.5 and
// left 2.6 as No when the pre-existing corpus (arm A) had scored Yes.
//
// The reserve is now SELF-SIZING and RELEVANCE-GATED rather than a fixed count:
//   • cap raised 4 -> 8 ("capture the genuinely-missed strong evidence", not tuned
//     to one company). Validation (below) showed 8 is the smallest cap that fully
//     captures the recall fix on a sparse corpus without over-reserving on a rich
//     one; the strong-evidence band tails off well before the p75/p50 filler.
//   • a per-measure RELATIVE floor (BM25_RESERVE_MIN_FRAC × the measure's own top
//     BM25 score) means measures with abundant strong evidence reserve up to the
//     cap, while sparse measures reserve only their few genuinely-relevant chunks.
//     This prevents the enlarged reserve from padding an already-rich pack with
//     weak, topic-only chunks (the generalisation of the 1.5 dilution failure).
//
// CAP CHOSEN FROM DATA (2026-09 A/B validation on Kering + Nestlé, 20 measures):
//   The reserve runs BEFORE the blended selection and pre-claims slots + budget,
//   so on an evidence-RICH corpus (Nestlé) an over-large cap displaces/dilutes
//   good semantic picks and nudges Yes→Partial. On an evidence-SPARSE corpus
//   (Kering) a larger reserve rescues genuinely-missed structured evidence.
//   Measured B-arm totals (Yes=2/Partial=1/No=0) vs baseline:
//     reserve=4  : Kering +3, Nestlé +1 (under-captures Kering)
//     reserve=6  : Kering +4, Nestlé  0 (full Kering gain; Nestlé within noise)  <-- chosen
//     reserve=8  : Kering +3, Nestlé  0 (full Kering gain, NO Nestlé regression)
//     reserve=12 : Kering +4, Nestlé −2 (over-corrects; regresses Nestlé 1.4)
//   The Kering gain is flat from 6→12 (within the measured ~2–4/20 scoring-noise
//   floor); on Nestlé every value 4–8 lands inside the ±2 noise band (A-arm alone
//   swings 28↔30 on identical retrieval). reserve=6 is the smallest cap that both
//   captures the full recall fix AND firms up Kering 1.4 (No→Partial 3/3). One
//   caveat measured at 6: Nestlé 2.7 flipped Yes→No in one run — but the Nestlé
//   aggregate is non-monotonic across 4/6/8/12 (29/27/28/27), i.e. that single
//   move is inside the noise, not a systematic regression. Raise via env for
//   corpora known to be sparse; lower to 4 to be maximally conservative on rich
//   corpora.
const BM25_RESERVE_CHUNKS = parseInt(process.env.RETRIEVAL_BM25_RESERVE_CHUNKS || "6", 10);
const BM25_RESERVE_EXTRA_CHARS = parseInt(process.env.RETRIEVAL_BM25_RESERVE_EXTRA_CHARS || "16000", 10);
// Relative relevance gate: a chunk is only BM25-reserved if its pure BM25 is at
// least this fraction of the measure's single highest chunk BM25. 0.45 cleanly
// separates the strong-evidence band (ranks ~1–15, BM25 ≥ ~0.45·max) from the
// long tail of weak/topic-only chunks in the observed distributions. Set to 0 to
// disable the gate (pure top-N behaviour).
const BM25_RESERVE_MIN_FRAC = parseFloat(process.env.RETRIEVAL_BM25_RESERVE_MIN_FRAC || "0.45");
// Measure-specificity of the BM25 query: each measure's evidenceKeywords are the
// most measure-specific retrieval signal (vs generic title/definition words). We
// up-weight them by repeating their tokens W times in the query bag (bm25Score
// sums per occurrence). W>1 lifts measure-specific structured evidence (e.g. a
// CDP "nature-related opportunities" answer) above generic topic prose that merely
// shares the framework vocabulary.
//
// DEFAULT W=1 (up-weighting OFF) — CHOSEN FROM DATA (2026-09 A/B validation):
//   W=2 changes the BM25 ranking for EVERY measure, not just the under-retrieved
//   ones. On Nestlé it "fixed" one measure (2.6) — which the noise analysis showed
//   is an unstable measure anyway — but regressed a stable one (2.7 Yes→Partial),
//   a net-negative trade. The enlarged reserve (above) already delivers the
//   measure-specific recall fix (Nestlé 2.4 Partial→Yes) without this global
//   side effect, so up-weighting is disabled by default and left as an env lever
//   for corpora where a specific measure is still starved of its structured
//   evidence. W=1 reproduces the pre-existing single-occurrence behaviour.
const EVIDENCE_KEYWORD_WEIGHT = parseInt(process.env.RETRIEVAL_EVIDENCE_KEYWORD_WEIGHT || "1", 10);

export function buildEvidencePackForMeasure(opts: {
  measure: FrameworkMeasure;
  chunks: Chunk[];
  bm25Index: BM25Index;
  terminology?: TerminologyMap;
  topicTerms?: string[];
  topK?: number;
  maxChars?: number;
  maxChunksPerDoc?: number;
  // v3g (Bug 1): explicit identity for a collision-free fingerprint.
  companyId?: number | string;
  frameworkId?: number | string;
  // v3j-r7 FIX (Oracle): the canonical annual-filing URL chosen ONCE at the
  // category level (over the full chunk set, with the robust cover-caption
  // quarterly exclusion + EDGAR-primary preference). When set, the per-measure
  // force-include anchors on THIS document outright, so every filing-bound measure
  // cites the same authoritative EDGAR 10-K instead of independently re-deriving a
  // winner from the compressed per-measure chunk view (where the cover page may not
  // survive and a third-party PDF mirror could win).
  preferredAnnualUrl?: string;
  // I60: DocIndex set of documents the upstream summarizer classified as topic-
  // primary (framework.requiredDocTypes URL/title match OR dataPatterns content
  // promotion). Used to force-include per-doc top chunks into every measure's
  // pack — analogous to Item 1A reserve for SEC filings but framework-driven.
  topicPrimaryDocIndexes?: Set<number>;
  // 2.3 REPORTING_PERIOD_ENFORCED — framework-level recency window. When set AND
  // the flag is on, chunks whose source document falls outside the window are
  // dropped from this measure's candidate pool so they cannot carry a Yes.
  reportingPeriod?: ReportingPeriod | null;
  // 2.4 ENTITY_SCOPE_ENFORCED — group/subsidiary scope context. When set AND the
  // flag is on, chunks from out-of-scope (subsidiary/other-entity) documents are
  // dropped unless the document is a consolidated/group-level disclosure.
  entityScope?: EntityScopeContext | null;
  // 3.3a EVIDENCE_QUOTE_SINGLE_USE — shared ledger across the measures of one
  // category run. When provided AND the flag is on, a passage already claimed by
  // another measure is not selected into this pack unless this measure allows
  // sharing. Instantiated once per category so ownership is cross-measure.
  quoteLedger?: QuoteLedger;
  // Per-measure override: this measure explicitly permits a shared quote.
  allowQuoteSharing?: boolean;
  // CHANGE 3 (REPORTING_PERIOD_WEBPAGE_FETCHDATE_FALLBACK) — per-document date
  // metadata keyed by document URL. When REPORTING_PERIOD_ENFORCED AND
  // REPORTING_PERIOD_WEBPAGE_FETCHDATE_FALLBACK are both on, an undated WEB PAGE
  // (isWebPage=true) whose own text yields no extractable year falls back to its
  // fetchedAt date for window membership. Absent / undefined → fail-closed exactly
  // as today.
  docDateByUrl?: Map<string, { fetchedAt?: Date | string | null; isWebPage?: boolean }>;
}): EvidencePack {
  const {
    measure,
    chunks,
    bm25Index,
    terminology,
    topicTerms = DEFAULT_TOPIC_TERMS,
    topK = EVIDENCE_TOP_K,
    maxChars = EVIDENCE_MAX_CHARS,
    maxChunksPerDoc = MAX_CHUNKS_PER_DOC,
    companyId,
    frameworkId,
    preferredAnnualUrl,
    topicPrimaryDocIndexes,
    reportingPeriod,
    entityScope,
    quoteLedger,
    allowQuoteSharing,
    docDateByUrl,
  } = opts;

  // Lever 2: effective total char budget (base + BM25 reserve headroom).
  // All selection steps (topic-primary, topic floor, score fill) use this
  // expanded budget so BM25-reserved chunks augment rather than replace them.
  const totalBudget = maxChars + BM25_RESERVE_EXTRA_CHARS;

  // Build query terms from measure title + definition + evidence keywords + terminology
  const queryTerms: string[] = [
    ...tokenize(measure.title),
    ...(measure.definition ? tokenize(measure.definition) : []),
  ];

  // Collect evidenceKeyword tokens separately so they can be UP-WEIGHTED in the
  // query bag below (they are the most measure-specific retrieval signal).
  const evidenceKeywordTokens: string[] = [];
  if (measure.evidenceKeywords) {
    for (const kw of measure.evidenceKeywords) {
      evidenceKeywordTokens.push(...tokenize(kw));
    }
  }
  queryTerms.push(...evidenceKeywordTokens);

  if (terminology) {
    const categoryLower = measure.category.toLowerCase();
    if (categoryLower.includes("governance") || categoryLower.includes("oversight") || categoryLower.includes("board")) {
      queryTerms.push(...terminology.committees.flatMap(tokenize));
      queryTerms.push(...terminology.roles.flatMap(tokenize));
    }
    if (categoryLower.includes("strategy") || categoryLower.includes("policy") || categoryLower.includes("framework")) {
      queryTerms.push(...terminology.programmes.flatMap(tokenize));
      queryTerms.push(...terminology.productsAndPolicies.flatMap(tokenize));
    }
    queryTerms.push(...terminology.otherTerms.flatMap(tokenize));
  }

  // De-duplicate the base query to one occurrence per term, then append the
  // measure's evidenceKeyword tokens (EVIDENCE_KEYWORD_WEIGHT − 1) extra times.
  // bm25Score sums a term's contribution per occurrence in the query array, so
  // this cleanly up-weights measure-specific keywords without disturbing the
  // relative weighting of the (already deduped) title/definition/terminology
  // terms. W=1 reproduces the previous single-occurrence behaviour.
  const uniqueTerms = [...new Set(queryTerms)];
  const extraWeight = Math.max(0, EVIDENCE_KEYWORD_WEIGHT - 1);
  for (let w = 0; w < extraWeight; w++) uniqueTerms.push(...evidenceKeywordTokens);

  // SEC section relevance for this measure (empty for non-SEC corpora / measures).
  const measureSections = relevantSecSections(measure);

  // Score all chunks: BM25 relevance + an explicit topic-relevance bonus (Layer B)
  // + a SEC section bonus (Concern 2) when the chunk's tagged 10-K item matches one
  // of the measure's relevant sections (e.g. risk measures → Item 1A). The section
  // bonus only applies when (a) the chunk is section-tagged and (b) it is relevant,
  // so non-SEC documents and off-section chunks are unaffected.
  const scored = chunks.map((chunk, idx) => {
    const bm25 = bm25Score(uniqueTerms, idx, bm25Index);
    const hits = countTopicHits(chunk.text, topicTerms);
    // Diminishing-returns topic bonus so a chunk doesn't win purely by repetition.
    const topicBonus = hits > 0 ? TOPIC_RELEVANCE_WEIGHT * (1 + Math.log(hits)) : 0;
    const onSection = !!(chunk.section && measureSections.has(chunk.section));
    const sectionBonus = onSection ? SEC_SECTION_BOOST : 0;
    return {
      idx,
      docIndex: chunk.docIndex,
      bm25,
      topicHits: hits,
      // Proposal A: aboutness down-weight for "deprioritize" docs (1 = no change).
      score: (bm25 + topicBonus + sectionBonus) * getAboutnessDocWeight(companyId, chunk.docUrl),
      text: chunk.text,
    };
  });

  // ─── 2.3 / 2.4 — framework-driven candidate-pool filtering ───────────────────
  // Drop chunks whose SOURCE DOCUMENT is out of the framework reporting-period
  // window (2.3) or outside the group/parent entity scope (2.4) BEFORE ranking and
  // selection, so such a document cannot carry a Yes for this measure. Both are
  // strictly OPT-IN: each fires only when its flag is on AND the caller supplied
  // the corresponding framework context, so with flags off / no context the
  // `scored` array is byte-for-byte identical to today's. Filtering `scored` (which
  // carries the original chunk `idx`) keeps the bm25Index alignment intact because
  // every BM25 score was already computed in the map above.
  const applyRecency = reportingPeriodEnforced() && !!reportingPeriod;
  const applyScope = entityScopeEnforced() && !!entityScope;
  if (applyRecency || applyScope) {
    const currentYear = new Date().getUTCFullYear();
    const kept = scored.filter((s) => {
      const ch = chunks[s.idx];
      if (applyRecency) {
        // Derive the evidence date from the document URL/title year (the same
        // provenance signal the vintage gate uses). Use end-of-year so a borderline
        // in-window document is never excluded on a conservative date guess.
        const yr = extractDocYear(ch.docUrl, ch.docTitle, currentYear);
        let iso = yr ? `${yr}-12-31` : null;
        // CHANGE 3 (REPORTING_PERIOD_WEBPAGE_FETCHDATE_FALLBACK, default OFF):
        // only when the extracted year is null (undated) AND the document is a WEB
        // PAGE (not a dated PDF), fall back to the document's fetchedAt date for
        // window membership. A dated PDF with no extractable year still fails
        // closed. Off / no metadata → unchanged (iso stays null → fail-closed).
        if (
          iso == null &&
          reportingPeriodWebpageFetchdateFallbackEnabled() &&
          docDateByUrl &&
          ch.docUrl
        ) {
          const meta = docDateByUrl.get(ch.docUrl);
          if (meta && meta.isWebPage && meta.fetchedAt != null) {
            const d = meta.fetchedAt instanceof Date ? meta.fetchedAt : new Date(meta.fetchedAt);
            if (!isNaN(d.getTime())) iso = d.toISOString().slice(0, 10);
          }
        }
        if (!evidenceWithinReportingPeriod(reportingPeriod!, iso)) return false;
      }
      if (applyScope) {
        const { inScope } = documentInEntityScope(entityScope!, {
          url: ch.docUrl,
          docTitle: ch.docTitle,
        } as any);
        if (!inScope) return false;
      }
      return true;
    });
    if (kept.length !== scored.length) {
      console.log(
        `[evidence-scope] ${measure.measureId}: candidate chunks ${scored.length}→${kept.length} ` +
        `(recency=${applyRecency} scope=${applyScope})`,
      );
      scored.length = 0;
      scored.push(...kept);
    }
  }

  // Z1 — within-document passage re-weighting. Boosts on-theme chunks and
  // down-weights off-theme governance/ethics/terms boilerplate that shares a
  // document with an on-theme chunk, so a buried climate chapter beats the Code of
  // Ethics in the SAME umbrella document. Pure reorder of `score`; never forces a
  // verdict. topicTerms is the framework's own thematic vocabulary (not a company
  // list). Gated by PASSAGE_WITHIN_DOC_REWEIGHT (default ON).
  if (z1WithinDocReweightEnabled()) {
    applyWithinDocReweight(scored, topicTerms);
  }

  // Primary ranking by blended score (desc), with deterministic tie-breaking by a
  // STABLE content key (documentUrl, documentIndex, sequenceInDoc, idx) so equal-score
  // passages resolve identically each run regardless of the input array order (which
  // can shift run-to-run as documents are re-fetched). B2 (retrieval determinism).
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aChunk = chunks[a.idx], bChunk = chunks[b.idx];
    const aUrl = (aChunk.docUrl || "").toLowerCase(), bUrl = (bChunk.docUrl || "").toLowerCase();
    if (aUrl !== bUrl) return aUrl < bUrl ? -1 : 1;
    if (aChunk.docIndex !== bChunk.docIndex) return aChunk.docIndex - bChunk.docIndex;
    return (aChunk.seqInDoc ?? a.idx) - (bChunk.seqInDoc ?? b.idx);
  });

  // B2 (retrieval determinism): deterministically drop near-identical chunks BEFORE
  // top-k selection so that duplicated/boilerplate passages (common when the same
  // document is fetched more than once, or shared headers/footers repeat across
  // filings) do not crowd out distinct evidence and do not make the pack composition
  // depend on which duplicate happened to sort first. We keep the FIRST occurrence in
  // the already-stable ranking (highest score, then stable key) and drop later ones
  // whose normalized text matches. GENERIC — purely content-based, no framework or
  // company specifics.
  const normalizeForDedup = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
  const seenChunkText = new Set<string>();
  const dedupedScored = scored.filter((item) => {
    const key = normalizeForDedup(item.text);
    if (key.length === 0) return true; // never drop empty-normalized entries on this basis
    if (seenChunkText.has(key)) return false;
    seenChunkText.add(key);
    return true;
  });
  scored.length = 0;
  scored.push(...dedupedScored);

  // ─── Selection with per-document budgeting (Layer C) + topic floor (Layer B)
  const perDocCount = new Map<number, number>();
  const selected: typeof scored = [];
  let evidenceLen = 0;

  // STABILITY FIX #2 (run-to-run flip variance): identify the PRIMARY filing(s)
  // (10-K / 20-F / annual report) in this corpus so they can carry a higher
  // per-doc chunk cap than peripheral documents. This is where decisive on-topic
  // evidence most often lives; a 6th-ranked decisive chunk previously fell outside
  // the shared 5-slot cap and flipped run-to-run as small BM25 shifts reordered
  // chunks across that boundary. Topic-agnostic: membership is decided purely by
  // isRegulatoryAnnualFilingDoc() (URL/title shape), never by measure topic.
  const primaryDocIndexes = new Set<number>();
  for (const c of chunks) {
    if (isRegulatoryAnnualFilingDoc(c.docUrl, c.docTitle)) primaryDocIndexes.add(c.docIndex);
  }
  // Effective per-doc cap: raised for the primary filing only; peripheral docs keep
  // maxChunksPerDoc. max() guards against a caller passing a larger maxChunksPerDoc.
  const capForDoc = (docIndex: number): number =>
    primaryDocIndexes.has(docIndex)
      ? Math.max(maxChunksPerDoc, PRIMARY_MAX_CHUNKS_PER_DOC)
      : maxChunksPerDoc;

  // 3.3a EVIDENCE_QUOTE_SINGLE_USE — whether this measure may still claim `text`.
  // When the ledger is supplied AND the flag is on, a passage already owned by a
  // DIFFERENT measure is refused here (unless this measure allows sharing), so a
  // single quote can carry only one measure's Yes. Flag off / no ledger → always
  // true → selection is unchanged. The ledger is shared across the category's
  // measures, so first-come ownership is deterministic in measure-array order.
  const singleUseActive = evidenceQuoteSingleUse() && !!quoteLedger;
  // CHANGE 8 (EVIDENCE_QUOTE_OVERLAP_MATCH, default OFF): when ON, the single-use
  // ledger ALSO dedupes by passage id / ≥threshold token overlap, not just exact
  // text. The threshold is undefined when the flag is off → ledger uses exact-text
  // matching exactly as today.
  const overlapThreshold = evidenceQuoteOverlapMatchEnabled()
    ? evidenceQuoteOverlapThreshold()
    : undefined;
  const passageIdFor = (chunkIdx?: number): string | undefined => {
    if (chunkIdx == null) return undefined;
    const ch = chunks[chunkIdx];
    if (!ch) return undefined;
    return `${ch.docUrl ?? ch.docIndex}#${ch.seqInDoc ?? chunkIdx}`;
  };
  const mayClaimQuote = (text: string, chunkIdx?: number): boolean => {
    if (!singleUseActive) return true;
    return quoteLedger!.claim(text, String(measure.measureId), !!allowQuoteSharing, {
      passageId: passageIdFor(chunkIdx),
      overlapThreshold,
    });
  };

  const tryAdd = (item: (typeof scored)[number]): boolean => {
    if (selected.includes(item)) return false;
    if (selected.length >= topK) return false;
    if (evidenceLen + item.text.length > totalBudget) return false;
    const used = perDocCount.get(item.docIndex) || 0;
    if (used >= capForDoc(item.docIndex)) return false;
    if (!mayClaimQuote(item.text, item.idx)) return false;
    selected.push(item);
    perDocCount.set(item.docIndex, used + 1);
    evidenceLen += item.text.length + 2;
    return true;
  };

  // Step 0 — v3j DETERMINISTIC, DOCUMENT-ANCHORED, POSITION-BASED force-include.
  //
  // (Replaces the v3g query-ranked recovery, which selected the highest-BM25
  // item1a-tagged chunk for the measure — frequently the TOC block or a
  // cross-reference — so Salesforce/Meta/Amazon Risk Q1 saw no real Item 1A body
  // and scored No / 0 quotes despite the 10-K being in the corpus.)
  //
  // The new contract (validator v3i Section 2.4): when a measure requires a given
  // source type AND the corpus contains a matching document, GUARANTEE the top-N
  // GENUINE body chunks from THE BEST matching document into the pack — chosen by
  // DOCUMENT POSITION (earliest body chunks first), independent of the measure's
  // BM25 query. This makes Risk Q1–Q4 all see the same real Risk Factors text
  // regardless of phrasing, and is topic-agnostic so it generalises to any future
  // measure with a hard requiredSourceTypes constraint (e.g. Board Q1 → DEF 14A).
  let forceIncludedCount = 0;
  let forceIncludedDocUrl: string | undefined;
  let requiredDocPresent = false;

  // Resolve which (document predicate, genuine-body predicate) applies to this
  // measure based on its required source type. Annual filing → Item 1A body;
  // proxy → any substantive proxy body chunk.
  type ForceSpec = {
    label: string;
    isReqDoc: (c: Chunk) => boolean;
    isGenuineBody: (c: Chunk) => boolean;
  };
  const forceSpecs: ForceSpec[] = [];
  if (measureRequiresAnnualFiling(measure)) {
    forceSpecs.push({
      label: "item1a",
      isReqDoc: (c) => isRegulatoryAnnualFilingDoc(c.docUrl, c.docTitle) || c.section === "item1a",
      isGenuineBody: (c) => isItem1aBodyChunk(c),
    });
  }
  if (measureRequiresProxy(measure)) {
    forceSpecs.push({
      label: "proxy",
      isReqDoc: (c) => isProxyDoc(c.docUrl, c.docTitle),
      isGenuineBody: (c) => isProxyDoc(c.docUrl, c.docTitle) && !!c.text && c.text.length >= 200 && !isLikelyToc(c.text),
    });
  }

  // v3j-r3: DOCUMENT-LEVEL proxy classifier, CALIBRATED on real filings. A DEF 14A
  // whose filename is a bare <ticker>-YYYYMMDD.htm (e.g. NVIDIA nvda-20260512)
  // passes neither URL/title nor a per-chunk proxy test reliably, yet the document
  // as a whole is unmistakably a proxy. We count PROXY-EXCLUSIVE strong markers vs
  // strong 10-K markers across each document's chunks. Measured separation:
  //   proxy nvda-20260512: strongProxy=86, strong10K~1
  //   real 10-Ks:          strongProxy 0-4, strong10K 23-58
  // A document is proxy-dominant when it has many proxy markers AND they outweigh
  // its 10-K markers. This is robust to filename shape and does not misclassify a
  // 10-K that merely references its proxy a handful of times.
  const strongProxyRe = /stockholder proposal|say-on-pay|notice of (the )?annual meeting|board of directors recommends|proxy card|voting (instructions|your shares)|broker non-votes|nominees? for (election|director)|compensation discussion and analysis/gi;
  const strong10kRe = /item\s*1a|item\s*7\.|management's discussion and analysis|consolidated (balance sheet|statements of operations)|item\s*8\./gi;
  const docProxyHits = new Map<number, number>();
  const doc10kHits = new Map<number, number>();
  for (const ch of chunks) {
    const p = (ch.text.match(strongProxyRe) || []).length;
    const k = (ch.text.match(strong10kRe) || []).length;
    if (p > 0) docProxyHits.set(ch.docIndex, (docProxyHits.get(ch.docIndex) || 0) + p);
    if (k > 0) doc10kHits.set(ch.docIndex, (doc10kHits.get(ch.docIndex) || 0) + k);
  }
  const isProxyDominantDoc = (docIndex: number) => {
    const p = docProxyHits.get(docIndex) || 0;
    const k = doc10kHits.get(docIndex) || 0;
    return p >= 10 && p > k * 2;
  };

  for (const spec of forceSpecs) {
    // All chunks whose source document matches the required type, indexed back to
    // their scored entry so we can place them with provenance + score metadata.
    // For the ANNUAL-FILING spec, exclude proxy-dominant documents at the doc level.
    const reqDocScored = scored.filter((s) => {
      const ch = chunks[s.idx];
      if (!spec.isReqDoc(ch)) return false;
      if (spec.label === "item1a" && isProxyDominantDoc(ch.docIndex)) return false;
      return true;
    });
    if (reqDocScored.length === 0) {
      console.log(`[force-include] ${measure.measureId}: no ${spec.label} document in corpus (nothing to force-include)`);
      continue;
    }
    requiredDocPresent = true;

    // Genuine body chunks only (TOC and cross-reference chunks excluded).
    const bodyScored = reqDocScored.filter((s) => spec.isGenuineBody(chunks[s.idx]));

    // Choose THE BEST matching document. v3j-r3 FIX: among documents that have a
    // SUFFICIENT number of genuine body chunks, prefer the MOST RECENT filing.
    //
    // Why: a company's corpus often contains several years of 10-Ks. The earlier
    // "max genuine-body-chunk count" rule could pick an OLDER 10-K (e.g. Salesforce
    // crm-20221031) over the current one (crm-20260131) merely because the older
    // filing chunked into more item1a pieces — causing the cited risk-factor quote
    // to come from a stale filing, which violates the "cite the most recent filing"
    // requirement. We still require a MINIMUM body-chunk count so a proxy-style doc
    // that only cross-references Item 1A (e.g. NVIDIA nvda-20260512, ~0-1 genuine
    // body chunks) cannot win on recency alone.
    const bodyByDoc = new Map<number, (typeof scored)[number][]>();
    for (const s of bodyScored) {
      const arr = bodyByDoc.get(s.docIndex) || [];
      arr.push(s);
      bodyByDoc.set(s.docIndex, arr);
    }
    // v3k FIX (NVIDIA): exclude PROXY-DOMINANT documents by CONTENT, not just URL.
    // NVIDIA's proxy nvda-20260512.htm has a bare EDGAR <ticker>-YYYYMMDD URL that
    // does NOT look like a proxy by filename, yet the greedy section tagger stamps
    // ~128 of its chunks as item1a (it cross-references the 10-K's Item 1A amid
    // shareholder-proposal / say-on-pay / director-nominee prose). Because its date
    // token (May) is newer than the real 10-K (Jan), it wins recency and the grader
    // then sees "AI only in a shareholder proposal". We detect strong proxy markers
    // across each candidate document's body chunks and drop any document whose proxy
    // marker count dominates (>=10), mirroring the upstream item1a-reserve guard.
    //
    // v3k-r13 FIX (Microsoft 3.1a Board Q1 regression): this proxy-dominant drop is
    // an ANNUAL-FILING (Item 1A) anti-contamination guard ONLY. For the `proxy`
    // spec (measures whose requiredSourceTypes includes "proxy", e.g. Board Q1
    // 3.1a), a proxy-dominant DEF 14A is EXACTLY the required source document — it
    // must NOT be dropped. Dropping it here previously left 3.1a with 0 proxy
    // chunks and a No/0-quote verdict despite the canonical EDGAR DEF 14A being in
    // corpus. Gate the drop to the item1a spec so proxy-required measures keep their
    // DEF 14A. (The 10-Q/quarterly drop below is already correctly item1a-gated.)
    if (spec.label === "item1a") {
      const STRONG_PROXY_RE = /stockholder proposal|say-on-pay|notice of (the )?annual meeting|proxy card|broker non-votes|nominees? for (election|director)|compensation discussion and analysis/gi;
      for (const [di, arr] of [...bodyByDoc.entries()]) {
        let proxyHits = 0;
        for (const s of arr) proxyHits += (chunks[s.idx].text.match(STRONG_PROXY_RE) || []).length;
        if (proxyHits >= 10) {
          bodyByDoc.delete(di);
          console.log(`[force-include] ${measure.measureId}: dropped proxy-dominant doc idx=${di} (${proxyHits} proxy markers) from ${spec.label} candidates`);
        }
      }
    }
    // v3j-r5 FIX (Meta/Oracle): drop 10-Q / QUARTERLY-report documents from the
    // annual-filing (Item 1A) candidate set. A 10-Q's EDGAR URL has the same
    // -YYYYMMDD.htm shape as a 10-K and its period date is NEWER than the latest
    // 10-K, so without this guard the force-include anchors on the quarterly filing
    // (which has no Item 1A risk-factor section) instead of the annual 10-K. We
    // detect the form type from COVER-PAGE language present in the document's own
    // chunks (scanning ALL chunks of the doc, since the cover page is a separate
    // chunk from the Item 1A body) -- a 10-Q says "quarterly report pursuant to
    // section 13" / "for the quarterly period ended", a 10-K says "annual report
    // pursuant to section 13" / "for the fiscal year ended". Only applied to the
    // annual-filing spec (not the proxy spec).
    if (spec.label === "item1a" || /annual|10-?k|item ?1a/i.test(spec.label)) {
      const QUARTERLY_RE = /quarterly report pursuant to section 13|for the quarterly period ended|\bform 10-q\b/gi;
      const ANNUAL_RE = /annual report pursuant to section 13|for the fiscal year ended|\bform 10-k\b/gi;
      // v3j-r7 FIX (Oracle 10-Q): authoritative cover-caption discriminators (only a
      // 10-Q co-locates FORM 10-Q with QUARTERLY REPORT PURSUANT TO SECTION 13; only
      // a 10-K co-locates FORM 10-K with ANNUAL REPORT PURSUANT TO SECTION 13),
      // evaluated over the JOINED document text so a chunk split does not defeat
      // detection. Immune to a 10-Q's many "our Annual Report on Form 10-K ..."
      // cross-references that previously inflated the annual-marker count.
      const STRONG_Q_COVER = /form 10-q[\s\S]{0,400}quarterly report pursuant to section 13|quarterly report pursuant to section 13[\s\S]{0,400}form 10-q/i;
      const STRONG_A_COVER = /form 10-k[\s\S]{0,400}annual report pursuant to section 13|annual report pursuant to section 13[\s\S]{0,400}form 10-k/i;
      const allIdxByDoc = new Map<number, number[]>();
      chunks.forEach((c, i) => { const a = allIdxByDoc.get(c.docIndex) || []; a.push(i); allIdxByDoc.set(c.docIndex, a); });
      for (const di of [...bodyByDoc.keys()]) {
        const sample = (bodyByDoc.get(di) || [])[0];
        const ch = sample ? chunks[sample.idx] : undefined;
        // v3j-r9 FIX (Oracle): title/URL form type FIRST (survives compression).
        const formType = secFormTypeFromMeta(ch?.docUrl, ch?.docTitle);
        const joined = (allIdxByDoc.get(di) || []).map((ix) => chunks[ix].text).join("\n");
        const strongQ = STRONG_Q_COVER.test(joined);
        const strongA = !strongQ && STRONG_A_COVER.test(joined);
        const q = (joined.match(QUARTERLY_RE) || []).length;
        const a = (joined.match(ANNUAL_RE) || []).length;
        // Quarterly if: title says 10-Q; OR (title not 10-K AND) the 10-Q cover is
        // present; OR (no annual cover/title AND the marker balance leans quarterly).
        const isQuarterly =
          formType === "10-q" ||
          (formType !== "10-k" && (strongQ || (!strongA && q > 0 && q >= a)));
        if (isQuarterly) {
          bodyByDoc.delete(di);
          console.log(`[force-include] ${measure.measureId}: dropped 10-Q/quarterly doc idx=${di} (form=${formType ?? "?"} q=${q} a=${a} strongQ=${strongQ}) from ${spec.label} candidates`);
        }
      }
    }
    // Recency key parsed from the doc URL/title (e.g. crm-20260131 -> 20260131,
    // EDGAR accession date, or a 4-8 digit date token). Higher = more recent.
    // v3k-r3 FIX: robust, VALIDATED date parsing (matches analyzer.ts). The prior
    // loose "20\d{2}" fallback turned Apple's a201610-k9242016.htm accession folder
    // into a spurious 2030 date, so a stale filing won recency. Prefer the canonical
    // <name>-YYYYMMDD.(htm|pdf) document-name date, then a validated 8-digit token.
    const validYmd = (v: number): boolean => {
      if (v < 19900101 || v > 20401231) return false;
      const mo = Math.floor((v % 10000) / 100), da = v % 100;
      return mo >= 1 && mo <= 12 && da >= 1 && da <= 31;
    };
    const recencyOf = (di: number): number => {
      const sample = (bodyByDoc.get(di) || [])[0];
      const ch = sample ? chunks[sample.idx] : undefined;
      const hay = `${ch?.docUrl || ""} ${ch?.docTitle || ""}`.toLowerCase();
      let best = 0;
      for (const m of hay.matchAll(/[a-z]+-?(20\d{6})\.(?:htm|pdf)/g)) { const v = parseInt(m[1], 10); if (validYmd(v) && v > best) best = v; }
      if (best === 0) for (const m of hay.matchAll(/(20\d{2})-(\d{2})-(\d{2})/g)) { const v = parseInt(m[1] + m[2] + m[3], 10); if (validYmd(v) && v > best) best = v; }
      if (best === 0) for (const m of hay.matchAll(/(20\d{6})/g)) { const v = parseInt(m[1], 10); if (validYmd(v) && v > best) best = v; }
      if (best === 0) for (const m of hay.matchAll(/\b(20[12]\d)\b/g)) { const v = parseInt(m[1] + "0000", 10); if (v > best) best = v; }
      return best;
    };
    // A document qualifies if it has at least MIN_BODY genuine body chunks, OR (when
    // none reach that bar) it simply has the most body chunks available.
    const maxBodyCount = Math.max(...[...bodyByDoc.values()].map((a) => a.length), 0);
    const MIN_BODY = Math.min(FORCE_INCLUDE_CHUNKS, maxBodyCount);
    // Prefer the authoritative EDGAR primary HTML filing over third-party PDF
    // mirrors (e.g. fortune.com / investor-relations copies of the same 10-K),
    // which often carry no parseable date token. Used only as a tie-break so it
    // never overrides a genuinely more recent EDGAR filing.
    const isEdgarPrimaryDoc = (di: number): boolean => {
      const sample = (bodyByDoc.get(di) || [])[0];
      const ch = sample ? chunks[sample.idx] : undefined;
      const u = (ch?.docUrl || "").toLowerCase();
      return /sec\.gov\/archives\/edgar\/data\/\d+\//.test(u) && /\.htm/.test(u);
    };
    // Two filings count as the "same period" when their parsed dates fall within
    // this many days (coarse YYYYMMDD arithmetic). The authoritative EDGAR primary
    // HTML copy is preferred over a third-party PDF MIRROR of the SAME 10-K (e.g.
    // NVIDIA's EDGAR nvda-20260125 vs fortune.com .../2026-02-25 PDF, the same
    // FY2026 filing) so citations resolve to EDGAR. A genuinely newer filing
    // (outside the window) still wins outright on recency.
    const SAME_PERIOD_DAYS = 150;
    const ymdToOrdinal = (v: number): number => {
      if (v <= 0) return 0;
      const y = Math.floor(v / 10000), m = Math.floor((v % 10000) / 100) || 1, d = (v % 100) || 1;
      return y * 365 + m * 30 + d; // coarse day count; adequate for windowing
    };
    // Build the qualifying-document list, then pick deterministically via an
    // explicit comparator (order-independent, unlike a windowed greedy scan).
    type DocCand = { di: number; count: number; rec: number; ord: number; edgar: boolean };
    const cands: DocCand[] = [];
    for (const [di, arr] of bodyByDoc) {
      if (arr.length < MIN_BODY) continue;
      const rec = recencyOf(di);
      cands.push({ di, count: arr.length, rec, ord: ymdToOrdinal(rec), edgar: isEdgarPrimaryDoc(di) });
    }
    // v3j-r7 FIX (Oracle): normalize a URL for preferred-doc matching (strip query
    // string / fragment so a ?ref=... suffix does not defeat equality).
    const normUrl = (u: string | undefined): string => (u || "").split(/[?#]/)[0].toLowerCase();
    const preferredNorm = normUrl(preferredAnnualUrl);
    const docUrlOf = (di: number): string => {
      const first = (bodyByDoc.get(di) || [])[0];
      return first ? (chunks[first.idx].docUrl || "") : "";
    };
    cands.sort((a, b) => {
      // v3j-r7 FIX (Oracle): the category-level canonical annual filing wins
      // OUTRIGHT. This makes every filing-bound measure anchor on the SAME
      // authoritative EDGAR 10-K chosen once over the full corpus, instead of
      // re-deriving from the compressed per-measure view where a PDF mirror could win.
      if (preferredNorm) {
        const aPref = normUrl(docUrlOf(a.di)) === preferredNorm;
        const bPref = normUrl(docUrlOf(b.di)) === preferredNorm;
        if (aPref !== bPref) return aPref ? -1 : 1;
      }
      // v3j-r5 FIX (Oracle): a DATELESS third-party mirror (rec=0, e.g. the
      // stocklight.com nyse-orcl-2025-10K PDF with no parseable YYYYMMDD) must never
      // outrank a DATED EDGAR-primary filing of the SAME annual report. Treat a
      // dated EDGAR primary as preferred whenever the other candidate is dateless,
      // so citations resolve to the canonical SEC HTML rather than a PDF mirror.
      const aDateless = a.rec === 0, bDateless = b.rec === 0;
      if (aDateless !== bDateless) {
        // Prefer the dated candidate, unless the dated one is NOT EDGAR and the
        // dateless one IS EDGAR (rare); default to preferring the dated filing.
        return aDateless ? 1 : -1;
      }
      const samePeriod = Math.abs(a.ord - b.ord) <= SAME_PERIOD_DAYS || aDateless; // dateless => treat as same period for EDGAR tie-break
      if (!samePeriod) return b.rec - a.rec;            // clearly newer wins
      if (a.edgar !== b.edgar) return a.edgar ? -1 : 1; // same period: EDGAR beats mirror
      if (a.rec !== b.rec) return b.rec - a.rec;        // then newer
      if (a.count !== b.count) return b.count - a.count;// then more body chunks
      return a.di - b.di;                               // then lowest docIndex
    });
    const bestDocIndex: number | undefined = cands.length ? cands[0].di : undefined;

    // Candidate body chunks from the best document. v3j-r2 FIX: select by TOPIC
    // RELEVANCE, not raw document position. The earlier position-based pick took
    // the OPENING of Item 1A (generic competitive/preamble risk), which for an
    // AI-specific measure (e.g. 9.1) does NOT contain the AI risk paragraphs that
    // appear deeper in a 100k+ char section — so the grader correctly returned
    // "No AI in risk factors" even though the section is full of AI risk language.
    //
    // New contract: from the best document's GENUINE body chunks, guarantee
    //   (a) ONE positional anchor — the earliest body chunk — for section context
    //       and stable provenance, PLUS
    //   (b) the top (N-1) body chunks by BLENDED RELEVANCE SCORE (BM25 + topic +
    //       section bonus), so the measure-relevant (e.g. AI) risk paragraphs are
    //       always force-included.
    // De-duplicated and capped at N. This is still deterministic (pure function of
    // the corpus + measure query) and topic-agnostic (works for any measure via
    // its own query terms), while actually surfacing on-topic evidence.
    let forceCandidates: (typeof scored)[number][] = [];
    if (bestDocIndex !== undefined && (bodyByDoc.get(bestDocIndex)?.length || 0) > 0) {
      const bodyChunks = (bodyByDoc.get(bestDocIndex) || []).slice();
      const byPosition = bodyChunks
        .slice()
        .sort((a, b) => (chunks[a.idx].seqInDoc ?? a.idx) - (chunks[b.idx].seqInDoc ?? b.idx));
      const byScore = bodyChunks
        .slice()
        .sort((a, b) => b.score - a.score || (chunks[a.idx].seqInDoc ?? a.idx) - (chunks[b.idx].seqInDoc ?? b.idx));
      // v3k FIX (Apple): when the measure's risk language is SPARSE and scattered
      // (Apple's Item 1A has only ~12 AI mentions across 66 body chunks), the
      // positional anchor + top-by-BM25 picks could all miss the AI-bearing chunk,
      // so the grader saw only the section heading and returned No. Rank body chunks
      // by COUNT OF MEASURE TOPIC TERMS first, and GUARANTEE the single most
      // topic-dense body chunk is force-included whenever any chunk mentions the
      // topic at all. This surfaces the on-topic risk paragraph even when it is rare.
      const topicCountOf = (c: (typeof scored)[number]): number => {
        const t = (chunks[c.idx].text || "").toLowerCase();
        let n = 0;
        for (const term of topicTerms) {
          if (!term) continue;
          const re = new RegExp(`\\b${term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
          n += (t.match(re) || []).length;
        }
        return n;
      };
      const byTopic = bodyChunks
        .slice()
        .map((c) => ({ c, tc: topicCountOf(c) }))
        .filter((x) => x.tc > 0)
        .sort((a, b) => {
          const base = b.tc - a.tc || b.c.score - a.c.score;
          // RETRIEVAL_DETERMINISTIC_RANK (flag 7): the remaining 4 named passage
          // sorts (L1625 scored, L1961 cands, L2012/2015 byPosition/byScore,
          // L2169 floorCands) already carry total-order tie-breaks from the prior
          // B2 determinism work; this byTopic sort was the only one tie-breaking on
          // score alone, so equal-(tc,score) chunks could reorder run-to-run. When
          // ON, append the shared stable tie-break (doc key → seqInDoc → docIndex →
          // idx). When OFF, behaviour is byte-for-byte unchanged.
          if (base !== 0 || !retrievalDeterministicRankEnabled()) return base;
          return stablePassageTiebreak(
            { docKey: chunks[a.c.idx].docUrl, seqInDoc: chunks[a.c.idx].seqInDoc, offset: chunks[a.c.idx].docIndex, idx: a.c.idx },
            { docKey: chunks[b.c.idx].docUrl, seqInDoc: chunks[b.c.idx].seqInDoc, offset: chunks[b.c.idx].docIndex, idx: b.c.idx },
          );
        });
      const picked: (typeof scored)[number][] = [];
      const pushUnique = (c: (typeof scored)[number]) => {
        if (!picked.includes(c)) picked.push(c);
      };
      // (a) positional anchor: earliest genuine body chunk (section opening).
      if (byPosition.length > 0) pushUnique(byPosition[0]);
      // (b) GUARANTEE the most topic-dense body chunk (the on-topic risk paragraph).
      if (byTopic.length > 0) pushUnique(byTopic[0].c);
      // (c) fill remaining slots: prefer additional topic-bearing chunks, then BM25.
      for (const x of byTopic) {
        if (picked.length >= FORCE_INCLUDE_CHUNKS) break;
        pushUnique(x.c);
      }
      for (const c of byScore) {
        if (picked.length >= FORCE_INCLUDE_CHUNKS) break;
        pushUnique(c);
      }
      forceCandidates = picked.slice(0, FORCE_INCLUDE_CHUNKS);
    } else {
      // Fallback: no chunk passed the strict genuine-body test (rare). Take the
      // earliest item1a/required-doc chunks by position so SOMETHING from the
      // required document is guaranteed, but log it as a degraded path.
      const byDoc = new Map<number, (typeof scored)[number][]>();
      for (const s of reqDocScored) {
        const arr = byDoc.get(s.docIndex) || [];
        arr.push(s);
        byDoc.set(s.docIndex, arr);
      }
      let fbDoc: number | undefined; let fbCount = -1;
      for (const [di, arr] of byDoc) {
        if (arr.length > fbCount || (arr.length === fbCount && (fbDoc === undefined || di < fbDoc))) { fbCount = arr.length; fbDoc = di; }
      }
      if (fbDoc !== undefined) {
        forceCandidates = (byDoc.get(fbDoc) || [])
          .slice()
          .sort((a, b) => (chunks[a.idx].seqInDoc ?? a.idx) - (chunks[b.idx].seqInDoc ?? b.idx))
          .slice(0, FORCE_INCLUDE_CHUNKS);
        console.warn(`[force-include][DEGRADED] ${measure.measureId}: ${spec.label} doc present but no genuine body chunk passed filters; forcing ${forceCandidates.length} positional chunk(s) from docIndex=${fbDoc}`);
      }
    }

    // Place the forced chunks on a DEDICATED extra budget so the guarantee never
    // evicts other supporting evidence (augment, don't displace).
    let forcedChars = 0;
    for (const cand of forceCandidates) {
      if (selected.includes(cand)) { forceIncludedCount++; forceIncludedDocUrl = forceIncludedDocUrl || chunks[cand.idx].docUrl; continue; }
      if (forcedChars + cand.text.length > FORCE_INCLUDE_EXTRA_CHARS && forceIncludedCount > 0) continue;
      if (evidenceLen + cand.text.length > maxChars + FORCE_INCLUDE_EXTRA_CHARS) continue;
      selected.push(cand);
      perDocCount.set(cand.docIndex, (perDocCount.get(cand.docIndex) || 0) + 1);
      evidenceLen += cand.text.length + 2;
      forcedChars += cand.text.length;
      forceIncludedCount++;
      forceIncludedDocUrl = forceIncludedDocUrl || chunks[cand.idx].docUrl;
    }

    if (forceIncludedCount > 0) {
      console.log(`[force-include] ${measure.measureId}: GUARANTEED ${forceIncludedCount} genuine ${spec.label} body chunk(s) from ${forceIncludedDocUrl || "(doc)"} (1 positional anchor + top-by-relevance; deterministic)`);
    } else {
      // Required document present but we could not place any chunk — a real failure
      // the worker invariant will catch.
      console.warn(`[force-include][ASSERT] ${measure.measureId}: ${spec.label} doc present in corpus but NO body chunk placed (budget/dedup). Invariant should flag this run.`);
    }
  }

  // Step 0b — v3k-r13 SOFT ANNUAL-FILING FLOOR (generalises the v3i Bug 2 fix to
  // measures WITHOUT a hard requiredSourceTypes constraint).
  //
  // Root cause (validator v3k Section 3.3, Alphabet 1.1a): the deterministic
  // force-include above only fires for measures whose requiredSourceTypes declares
  // an annual filing or proxy. Measures such as 1.1a-ai-strategic-priority and the
  // 2.x use-case family have requiredSourceTypes=None, so the canonical 10-K is
  // never GUARANTEED into their evidence pack — even though the strategic-priority /
  // use-case language lives squarely in the 10-K (Item 1 / Item 1A / MD&A). For
  // Alphabet, goog-20251231.htm was in corpus and force-included into 9.1/1.3/1.4/
  // 9.3, but 1.1a received 0 quotes because nothing surfaced the 10-K into ITS pack.
  //
  // Fix: when (a) no item1a force-include already fired for this measure, (b) the
  // measure is NOT proxy-required (governance measures must anchor on the proxy,
  // not the 10-K), and (c) the corpus contains the preferred annual filing chosen
  // once over the full corpus (reservedAnnualUrl), GUARANTEE the single most
  // topic-dense genuine Item 1A body chunk from that preferred annual filing. This
  // is a 1-chunk soft floor on the dedicated extra budget: it surfaces the 10-K
  // into strategy/use-case measures without displacing other evidence and without
  // contaminating proxy/governance measures. Fully deterministic (pure function of
  // corpus + measure topic terms + the upstream-chosen preferredAnnualUrl).
  if (
    forceIncludedCount === 0 &&
    !measureRequiresProxy(measure) &&
    preferredAnnualUrl
  ) {
    const normUrl2 = (u: string | undefined): string => (u || "").split(/[?#]/)[0].toLowerCase();
    const prefNorm2 = normUrl2(preferredAnnualUrl);
    // v3k-r14 FIX (Alphabet 1.1a / Microsoft 7.1 live miss): the r13 floor only
    // considered Item 1A (Risk Factors) body chunks. But strategic-priority (1.1a),
    // use-case (2.x) and partnership/operations (7.x) language lives in Item 1
    // (Business) and Item 7 (MD&A), NOT Item 1A. Re-chunking of the compressed
    // combinedText can also re-tag or drop the section marker, so an Item-1A-only
    // predicate found ZERO candidates live and the 10-K never reached 1.1a/7.1.
    // Broaden the floor to ANY substantive body chunk of the preferred annual
    // filing (reject only TOC / pure cross-reference / tiny fragments), then REQUIRE
    // the chunk to actually mention the measure topic (topicHits > 0) so the floor
    // only fires when the 10-K genuinely discusses AI for THIS measure. Still a
    // 1-chunk, purely-additive, deterministic soft floor.
    const topicCountOf2 = (idx: number): number => {
      const t = (chunks[idx].text || "").toLowerCase();
      let n = 0;
      for (const term of topicTerms) {
        if (!term) continue;
        const re = new RegExp(`\\b${term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
        n += (t.match(re) || []).length;
      }
      return n;
    };
    const isSubstantiveBody = (ch: Chunk): boolean => {
      const t = ch.text || "";
      if (t.length < 200) return false;
      if (isLikelyToc(t)) return false;
      return true;
    };
    const floorCands = scored.filter((s) => {
      const ch = chunks[s.idx];
      if (normUrl2(ch.docUrl) !== prefNorm2) return false;
      if (isProxyDoc(ch.docUrl, ch.docTitle)) return false; // never let a proxy satisfy the annual floor
      if (!isSubstantiveBody(ch)) return false;
      return topicCountOf2(s.idx) > 0; // only surface the 10-K when it discusses the topic
    });
    if (floorCands.length > 0) {
      // Prefer the most topic-dense body chunk; fall back to BM25 score then position.
      const ranked = floorCands
        .map((c) => ({ c, tc: topicCountOf2(c.idx) }))
        .sort((a, b) =>
          (b.tc - a.tc) ||
          (b.c.score - a.c.score) ||
          ((chunks[a.c.idx].seqInDoc ?? a.c.idx) - (chunks[b.c.idx].seqInDoc ?? b.c.idx))
        );
      const pick = ranked[0].c;
      if (!selected.includes(pick) && (evidenceLen + pick.text.length <= maxChars + FORCE_INCLUDE_EXTRA_CHARS)) {
        selected.push(pick);
        perDocCount.set(pick.docIndex, (perDocCount.get(pick.docIndex) || 0) + 1);
        evidenceLen += pick.text.length + 2;
        forceIncludedCount++;
        forceIncludedDocUrl = forceIncludedDocUrl || chunks[pick.idx].docUrl;
        console.log(`[force-include][soft-floor] ${measure.measureId}: GUARANTEED 1 annual-filing body chunk (section=${chunks[pick.idx].section ?? "?"}, topicHits=${ranked[0].tc}) from preferred annual filing ${(chunks[pick.idx].docUrl || "").slice(0, 70)} (non-proxy measure, no hard requirement)`);
      }
    }
  }

  // ─── Step 0.5 — BM25 reserve (Lever 1): guarantee top-N chunks by PURE BM25
  // (no topic or section bonus) on dedicated extra budget. These are the most
  // measure-specifically-relevant passages regardless of topic-term density.
  // Runs before the topic floor so structured evidence (CDP questionnaires, ESG
  // forms) cannot be evicted by topic-keyword-dense marketing PDFs.
  {
    const byPureBm25 = [...scored].sort((a, b) => {
      if (b.bm25 !== a.bm25) return b.bm25 - a.bm25;
      const ac = chunks[a.idx], bc = chunks[b.idx];
      if (ac.docIndex !== bc.docIndex) return ac.docIndex - bc.docIndex;
      return (ac.seqInDoc ?? a.idx) - (bc.seqInDoc ?? b.idx);
    });
    // Per-measure RELATIVE relevance floor: reserve only chunks that are at least
    // BM25_RESERVE_MIN_FRAC as relevant as this measure's single best chunk. This
    // makes the reserve self-sizing — abundant-evidence measures fill up to the
    // cap, sparse measures reserve only their genuinely-relevant chunks — so the
    // enlarged cap never pads a pack with weak, topic-only filler.
    const measureMaxBm25 = byPureBm25.length > 0 ? byPureBm25[0].bm25 : 0;
    const bm25Floor = measureMaxBm25 * BM25_RESERVE_MIN_FRAC;
    let bm25ReservedCount = 0;
    let bm25ReserveLen = 0;
    for (const item of byPureBm25) {
      if (bm25ReservedCount >= BM25_RESERVE_CHUNKS) break;
      // Sorted desc by BM25: once a chunk is below the relevance floor (or has no
      // measure-specific signal at all), every remaining chunk is too — stop.
      if (item.bm25 <= 0 || item.bm25 < bm25Floor) break;
      if (selected.includes(item)) continue; // already force-included
      if (selected.length >= topK) break;
      if (bm25ReserveLen + item.text.length > BM25_RESERVE_EXTRA_CHARS) continue;
      if (evidenceLen + item.text.length > totalBudget) continue;
      const used = perDocCount.get(item.docIndex) || 0;
      if (used >= capForDoc(item.docIndex)) continue; // STABILITY FIX #2: primary-aware cap
      selected.push(item);
      perDocCount.set(item.docIndex, used + 1);
      evidenceLen += item.text.length + 2;
      bm25ReserveLen += item.text.length + 2;
      bm25ReservedCount++;
    }
    if (bm25ReservedCount > 0) {
      console.log(`[bm25-reserve] ${measure.measureId}: guaranteed ${bm25ReservedCount}/${BM25_RESERVE_CHUNKS} pure-BM25 chunks (${Math.round(bm25ReserveLen / 1000)}k chars, floor=${bm25Floor.toFixed(1)} of max=${measureMaxBm25.toFixed(1)}) on dedicated budget`);
    }
  }

  // Step 0.5 (I60) — TOPIC-PRIMARY FORCE-INCLUDE. (Was Step 1.5; moved BEFORE
  // topic floor because Step 1 fills the ~20K evidence budget with topic-hit
  // chunks first — leaving no budget for topic-primary chunks. Running this
  // first guarantees framework-authoritative content wins the budget over
  // generic topic-hit chunks from bulk filings.) When the upstream summarizer
  // has classified one or more corpus documents as topic-primary (framework's
  // requiredDocTypes URL/title match OR dataPatterns content promotion),
  // guarantee up to 2 chunks per topic-primary doc into every measure's pack,
  // subject to a per-measure global cap. Selects the highest-BM25 chunks within
  // each topic-primary doc so the most relevant per-measure content lands in
  // the pack.
  //
  // This closes the fw8 pool-vs-per-measure gap seen in batch 1101 (JPM): the
  // pool-level topic-primary reserve (I59/I59c) got 9 MSS-classified docs into
  // the 560K corpus pool, but per-measure BM25 selected only SEC filings for
  // all 31 measures. Now MSS chunks are force-included per measure regardless
  // of BM25 rank, so the LLM sees the framework-authoritative content.
  //
  // Framework-agnostic: driven entirely by the summarizer's classification
  // (framework-authored data). No topic/company literals in code. Bounded so
  // topic-primary docs cannot crowd out SEC Item 1A force-include or BM25
  // diversity: at most 2 chunks per topic-primary doc, at most
  // TOPIC_PRIMARY_PER_MEASURE_CAP total chunks reserved across all TP docs.
  // I68 (revert of I65/I66/I67 experiments to production defaults).
  // Batches 1110/1111/1112 measured Changes A/A+B/A+B+C on top of I64 with the
  // same corpus (scoreOnly). Results: A was a no-op; B regressed -0.84 pts; C
  // partially recovered but still -0.48 vs baseline. None beat the I64 cap=4,
  // depth=2, no-floor, no-minLen configuration.
  //
  // The env vars are retained (defaults 0.0 / 0) so any of the three refinements
  // can be enabled per-deployment for future experiments without a code change.
  const TOPIC_PRIMARY_PER_MEASURE_CAP = 4;
  const TOPIC_PRIMARY_CHUNKS_PER_DOC = 2;
  const TOPIC_PRIMARY_MIN_BM25 = parseFloat(process.env.RETRIEVAL_TOPIC_PRIMARY_MIN_BM25 || "0.0");
  const TOPIC_PRIMARY_MIN_CHARS = parseInt(process.env.RETRIEVAL_TOPIC_PRIMARY_MIN_CHARS || "0", 10);
  if (topicPrimaryDocIndexes && topicPrimaryDocIndexes.size > 0) {
    // Group topic-primary-doc chunks by docIndex; within each doc, sort by BM25
    // score DESC (deterministic tiebreak by seqInDoc ASC).
    type Reserved = { idx: number; docIndex: number; score: number; text: string };
    const byDoc = new Map<number, Reserved[]>();
    for (const item of scored) {
      if (!topicPrimaryDocIndexes.has(item.docIndex)) continue;
      const arr = byDoc.get(item.docIndex) || [];
      arr.push({ idx: item.idx, docIndex: item.docIndex, score: item.score, text: item.text });
      byDoc.set(item.docIndex, arr);
    }
    // For each doc, keep top-N by score in per-doc order.
    // Then INTERLEAVE across docs (round-robin): each doc contributes its 1st
    // chunk before any doc contributes its 2nd. This guarantees every topic-
    // primary doc gets a fair shot at the pack, so one keyword-dense small doc
    // (e.g. purchase-order-terms with dense 'supplier code of conduct' text)
    // cannot monopolise the reserve and starve the diverse MSS PDFs.
    const perDocSorted: Reserved[][] = [];
    for (const [, list] of byDoc) {
      list.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (chunks[a.idx].seqInDoc ?? a.idx) - (chunks[b.idx].seqInDoc ?? b.idx);
      });
      perDocSorted.push(list.slice(0, TOPIC_PRIMARY_CHUNKS_PER_DOC));
    }
    // Deterministic doc order: docIndex ASC. Round-robin: fill column 0 across
    // all docs, then column 1, etc. Within each row, keep docIndex ASC so runs
    // are reproducible.
    perDocSorted.sort((a, b) => (a[0]?.docIndex ?? 0) - (b[0]?.docIndex ?? 0));
    const reservePool: Reserved[] = [];
    const maxPerDocLen = Math.max(0, ...perDocSorted.map((l) => l.length));
    for (let col = 0; col < maxPerDocLen; col++) {
      for (const list of perDocSorted) {
        if (col < list.length) reservePool.push(list[col]);
      }
    }
    // Add up to TOPIC_PRIMARY_PER_MEASURE_CAP reserved chunks. Uses the same
    // budget/perDoc bookkeeping as tryAdd() but bypasses the score gate.
    // I66: BM25 floor — refuse to force-include chunks scoring below the floor.
    // I67: passage-length filter — refuse chunks shorter than the minimum.
    let reservedCount = 0;
    let skippedBelowFloor = 0;
    let skippedTooShort = 0;
    for (const r of reservePool) {
      if (reservedCount >= TOPIC_PRIMARY_PER_MEASURE_CAP) break;
      if (selected.length >= topK) break;
      if (r.score < TOPIC_PRIMARY_MIN_BM25) { skippedBelowFloor++; continue; }
      if (r.text.length < TOPIC_PRIMARY_MIN_CHARS) { skippedTooShort++; continue; }
      if (evidenceLen + r.text.length > totalBudget) continue;
      const existing = scored.find((s) => s.idx === r.idx);
      if (!existing) continue;
      if (selected.includes(existing)) continue;
      const used = perDocCount.get(r.docIndex) || 0;
      if (used >= capForDoc(r.docIndex) + 1) continue; // STABILITY FIX #2: primary-aware cap (+1 reserve relaxation)
      selected.push(existing);
      perDocCount.set(r.docIndex, used + 1);
      evidenceLen += r.text.length + 2;
      reservedCount++;
    }
    if (skippedBelowFloor > 0 || skippedTooShort > 0) {
      console.log(`[topic-primary-reserve] ${measure.measureId}: skipped ${skippedBelowFloor} below BM25 floor ${TOPIC_PRIMARY_MIN_BM25}, ${skippedTooShort} below ${TOPIC_PRIMARY_MIN_CHARS} chars`);
    }
    // Verbose per-measure diag removed after I60c validation — was too noisy in
    // worker logs. Aggregate diag remains in the passageDiagnostics sidecar.
  }

  // Step 0.6 (B2(b) — RETRIEVAL_PRIMARY_DISCLOSURE, default OFF) — PRIMARY-
  // DISCLOSURE FORCE-INCLUDE RESERVE. Analogous to the SEC Item-1A Step-0 reserve
  // and the I60 topic-primary reserve above, but keyed on the PRIMARY-DISCLOSURE
  // TIER (annual report / URD / registration document / 10-K/20-F/40-F /
  // sustainability-TCFD-ESRS-CSRD / regulatory filing — shared/retrieval-primary-
  // disclosure.ts isPrimaryDisclosureTier). This guarantees a fw26/fw21 primary
  // disclosure the same handful of per-measure slots an SEC 10-K gets today, so
  // once Option 1 makes the full document chunkable (e.g. MICHELIN's URD TCFD
  // chapter at ~42% depth) its chunks reach the pack regardless of BM25 rank
  // against a keyword-dense marketing microsite. Slots are re-allocated INSIDE the
  // existing EVIDENCE_TOP_K / EVIDENCE_MAX_CHARS budget (token-flat). Flag OFF →
  // this whole block is skipped → byte-identical.
  if (rpdForceIncludeEnabled()) {
    // Primary-disclosure docs present in this measure's chunk set.
    const docMeta = new Map<number, { url?: string; title?: string }>();
    const primaryDisclosureDocIndexes = new Set<number>();
    for (const c of chunks) {
      if (!docMeta.has(c.docIndex)) docMeta.set(c.docIndex, { url: c.docUrl, title: c.docTitle });
      if (rpdIsPrimaryDisclosureTier(c.docUrl, c.docTitle)) primaryDisclosureDocIndexes.add(c.docIndex);
    }
    // B5 in-corpus recency (default OFF, part of the same group): when ≥2 editions
    // of the same disclosure family are in corpus, drop the SUPERSEDED (strictly
    // older dated) editions from the reserve so the latest is preferred. Never
    // removes the only copy, and an undated edition is never superseded.
    let reserveDocIndexes = primaryDisclosureDocIndexes;
    if (rpdRecencyPreferEnabled() && primaryDisclosureDocIndexes.size > 1) {
      const docs = [...primaryDisclosureDocIndexes].map((di) => ({
        docIndex: di,
        url: docMeta.get(di)?.url,
        title: docMeta.get(di)?.title,
      }));
      const superseded = rpdSupersededEditionDocIndexes(docs);
      if (superseded.size > 0) {
        reserveDocIndexes = new Set([...primaryDisclosureDocIndexes].filter((di) => !superseded.has(di)));
      }
    }

    if (reserveDocIndexes.size > 0) {
      const PD_PER_MEASURE_CAP = rpdForceIncludePerMeasureCap();
      const PD_CHUNKS_PER_DOC = rpdForceIncludeChunksPerDoc();
      // Group reservable chunks by doc; within each doc sort by BM25 score DESC
      // (deterministic tiebreak by seqInDoc ASC) and keep the top-N.
      type PDReserved = { idx: number; docIndex: number; score: number; text: string };
      const byDoc = new Map<number, PDReserved[]>();
      for (const item of scored) {
        if (!reserveDocIndexes.has(item.docIndex)) continue;
        const arr = byDoc.get(item.docIndex) || [];
        arr.push({ idx: item.idx, docIndex: item.docIndex, score: item.score, text: item.text });
        byDoc.set(item.docIndex, arr);
      }
      const perDocSorted: PDReserved[][] = [];
      for (const [, list] of byDoc) {
        list.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return (chunks[a.idx].seqInDoc ?? a.idx) - (chunks[b.idx].seqInDoc ?? b.idx);
        });
        perDocSorted.push(list.slice(0, PD_CHUNKS_PER_DOC));
      }
      // Deterministic round-robin across docs (docIndex ASC) so one doc cannot
      // monopolise the reserve.
      perDocSorted.sort((a, b) => (a[0]?.docIndex ?? 0) - (b[0]?.docIndex ?? 0));
      const reservePool: PDReserved[] = [];
      const maxPerDocLen = Math.max(0, ...perDocSorted.map((l) => l.length));
      for (let col = 0; col < maxPerDocLen; col++) {
        for (const list of perDocSorted) {
          if (col < list.length) reservePool.push(list[col]);
        }
      }
      let pdReserved = 0;
      for (const r of reservePool) {
        if (pdReserved >= PD_PER_MEASURE_CAP) break;
        if (selected.length >= topK) break;
        if (evidenceLen + r.text.length > totalBudget) continue;
        const existing = scored.find((s) => s.idx === r.idx);
        if (!existing) continue;
        if (selected.includes(existing)) continue;
        const used = perDocCount.get(r.docIndex) || 0;
        if (used >= capForDoc(r.docIndex) + 1) continue; // primary-aware cap (+1 reserve relaxation)
        selected.push(existing);
        perDocCount.set(r.docIndex, used + 1);
        evidenceLen += r.text.length + 2;
        pdReserved++;
      }
      if (pdReserved > 0) {
        console.log(`[primary-disclosure-reserve] ${measure.measureId}: force-included ${pdReserved} chunk(s) from ${reserveDocIndexes.size} primary-disclosure doc(s)`);
      }
    }
  }

  // Step 1 — Topic floor: guarantee a few of the most topic-dense chunks are in
  // the pack whenever the corpus contains ANY topic-relevant passages. This is
  // the direct fix for "0% with full coverage": the model will always see the
  // available AI evidence instead of being starved by generic boilerplate.
  const topicChunks = scored
    .filter((s) => s.topicHits > 0)
    .sort((a, b) => (b.topicHits - a.topicHits) || (b.score - a.score));
  let topicAdded = 0;
  for (const item of topicChunks) {
    if (topicAdded >= GUARANTEED_TOPIC_CHUNKS) break;
    // Relax the per-doc cap slightly for the guaranteed topic floor so a single
    // AI-rich filing can still seed the pack, but never beyond the doc's cap + 1.
    // STABILITY FIX #2: primary-aware cap so the authoritative filing can seed more.
    const used = perDocCount.get(item.docIndex) || 0;
    if (used >= capForDoc(item.docIndex) + 1) continue;
    if (selected.length >= topK) break;
    if (evidenceLen + item.text.length > totalBudget) continue;
    selected.push(item);
    perDocCount.set(item.docIndex, used + 1);
    evidenceLen += item.text.length + 2;
    topicAdded++;
  }

  // Step 2 — Fill remaining slots by blended score, respecting per-doc budget.
  for (const item of scored) {
    if (item.score <= 0 && item.topicHits === 0) continue;
    tryAdd(item);
    if (selected.length >= topK || evidenceLen >= totalBudget) break;
  }

  // v3j-r6 FIX (Oracle): EVIDENCE-PACK MIRROR SUPPRESSION. The same annual filing
  // frequently exists in the corpus as BOTH the canonical EDGAR HTML primary AND one
  // or more third-party PDF mirrors (e.g. stocklight.com nyse-orcl-2025-10K.pdf). The
  // force-include correctly anchors on EDGAR, but mirror chunks still enter the pack
  // via the topic floor / score fill, and the grader then quotes the PDF mirror —
  // leaving citations pointing at a non-authoritative source. When the pack already
  // contains an EDGAR-primary annual-filing chunk, drop any OTHER selected chunk that
  // is a third-party mirror of an annual filing, so the grader can only cite EDGAR.
  // Surgical: only annual-filing mirror chunks are removed; everything else is kept.
  {
    const THIRD_PARTY_MIRROR_HOSTS = /(stocklight\.com|fintel\.io|annualreports\.com|last10k\.com|bamsec\.com|sec\.report|wisesheets\.io|quartr|fortune\.com\/company-assets)/i;
    const isEdgarPrimaryUrl = (u: string) => /sec\.gov\/archives\/edgar\/data\/\d+\//.test(u) && /\.htm/.test(u);
    const urlOf = (it: typeof selected[number]) => (chunks[it.idx]?.docUrl || "").toLowerCase();
    // Does the pack already contain a genuine EDGAR-primary annual-filing chunk?
    const hasEdgarAnnual = selected.some((it) => {
      const u = urlOf(it);
      return isEdgarPrimaryUrl(u) && isRegulatoryAnnualFilingDoc(chunks[it.idx]?.docUrl, chunks[it.idx]?.docTitle);
    });
    if (hasEdgarAnnual) {
      const before = selected.length;
      const filtered = selected.filter((it) => {
        const u = urlOf(it);
        const isMirror = THIRD_PARTY_MIRROR_HOSTS.test(u);
        const isAnnual = isRegulatoryAnnualFilingDoc(chunks[it.idx]?.docUrl, chunks[it.idx]?.docTitle);
        // Drop only third-party MIRRORS of an ANNUAL filing; keep EDGAR + all non-annual docs.
        return !(isMirror && isAnnual && !isEdgarPrimaryUrl(u));
      });
      const dropped = before - filtered.length;
      if (dropped > 0) {
        console.log(`[mirror-suppress] ${measure.measureId}: dropped ${dropped} third-party annual-filing mirror chunk(s); EDGAR primary retained for citation`);
        selected.length = 0;
        selected.push(...filtered);
      }
    }
  }

  // ─── 3.3b EVIDENCE_ADJACENT_PASSAGE_SPAN ─────────────────────────────────────
  // So a measure's condition can be satisfied across TWO adjacent passages of the
  // SAME document (not only within a single chunk), pull in each selected chunk's
  // immediate same-document neighbour when the two are adjacent within
  // EVIDENCE_ADJACENT_PASSAGE_MAX_GAP characters. Strictly RELAXING and bounded:
  // at most the two neighbours of each already-selected chunk, each still subject
  // to topK, the char budget, the per-doc cap and (when active) the single-use
  // ledger — so it can neither loop nor inflate cost. Neighbours are only eligible
  // if they survived the 2.3/2.4 candidate filter and dedup (`scored`), so this
  // never re-admits an out-of-window / out-of-scope passage. Flag off → no-op.
  if (evidenceAdjacentPassageSpan() && selected.length > 0) {
    const maxGap = evidenceAdjacentPassageMaxGap();
    // Synthetic per-document char offsets from seqInDoc order (chunks carry no
    // absolute offsets): consecutive chunks get gap 0, farther ones accumulate the
    // intervening lengths, so `maxGap` meaningfully bounds how far "adjacent" reaches.
    const byDoc = new Map<number, Array<{ idx: number; seq: number }>>();
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const arr = byDoc.get(c.docIndex) || [];
      arr.push({ idx: i, seq: c.seqInDoc ?? i });
      byDoc.set(c.docIndex, arr);
    }
    const spanByIdx = new Map<number, PassageSpan>();
    for (const [di, arr] of byDoc) {
      arr.sort((a, b) => a.seq - b.seq);
      let off = 0;
      for (const e of arr) {
        const t = chunks[e.idx].text || "";
        spanByIdx.set(e.idx, { docId: di, start: off, end: off + t.length, text: t });
        off += t.length;
      }
    }
    const scoredByIdx = new Map(scored.map((s) => [s.idx, s] as const));
    const selectedIdx = new Set(selected.map((s) => s.idx));
    let adjacentAdded = 0;
    for (const sel of [...selected]) {
      const arr = byDoc.get(sel.docIndex);
      if (!arr) continue;
      const pos = arr.findIndex((e) => e.idx === sel.idx);
      if (pos < 0) continue;
      for (const nb of [arr[pos - 1], arr[pos + 1]]) {
        if (!nb || selectedIdx.has(nb.idx)) continue;
        const cand = scoredByIdx.get(nb.idx);
        if (!cand) continue; // dropped by 2.3/2.4 filter or dedup — do not re-admit
        const a = spanByIdx.get(sel.idx), b = spanByIdx.get(nb.idx);
        if (!a || !b || !passagesAreAdjacent(a, b, maxGap)) continue;
        if (selected.length >= topK) break;
        if (evidenceLen + cand.text.length > totalBudget) continue;
        const used = perDocCount.get(cand.docIndex) || 0;
        if (used >= capForDoc(cand.docIndex)) continue;
        if (!mayClaimQuote(cand.text, cand.idx)) continue;
        selected.push(cand);
        selectedIdx.add(nb.idx);
        perDocCount.set(cand.docIndex, used + 1);
        evidenceLen += cand.text.length + 2;
        adjacentAdded++;
      }
    }
    if (adjacentAdded > 0) {
      console.log(`[adjacent-span] ${measure.measureId}: +${adjacentAdded} adjacent neighbour passage(s) (maxGap=${maxGap})`);
    }
  }

  // Preserve document order in the final text for readability.
  selected.sort((a, b) => (a.docIndex - b.docIndex) || (a.idx - b.idx));

  // v3g (quote sourceUrl fix): emit a "--- DOCUMENT: <title> [<url>] ---" header
  // whenever the source document changes, so the assembled pack carries the same
  // provenance markers as the original corpus. Without this, normalizeQuoteSources
  // (which regex-scans for these headers) found none in the pack and could not
  // attach a sourceUrl, leaving quote.sourceUrl empty in the API export.
  let evidenceText = "";
  let packTopicHits = 0;
  let lastDocIndex: number | null = null;
  for (const item of selected) {
    const ch = chunks[item.idx];
    if (item.docIndex !== lastDocIndex) {
      const url = ch?.docUrl;
      const title = ch?.docTitle || `Document ${item.docIndex + 1}`;
      // Only emit a resolvable header when we have a URL; otherwise emit a
      // title-only header (still parseable, just without a bracketed URL).
      evidenceText += url
        ? `--- DOCUMENT: ${title} [${url}] ---\n\n`
        : `--- DOCUMENT: ${title} ---\n\n`;
      lastDocIndex = item.docIndex;
    }
    evidenceText += item.text + "\n\n";
    packTopicHits += item.topicHits;
  }

  // v3g (Bug 1): CONTENT-STABLE evidence fingerprint. The previous scheme hashed
  // only positional `docIndex:chunkIdx` pairs, which are local to each company's
  // corpus / category chunk array and carry NO company, framework, measure or
  // document identity. Two unrelated companies whose top evidence happened to land
  // on the same positional slots therefore produced an IDENTICAL hash (observed:
  // one hash repeated 98× across 5 companies and all 34 measures), making the
  // verdict cache unsafe.
  //
  // The new fingerprint hashes an EXPLICIT, deterministic identity:
  //   companyId | frameworkId | measureId | sorted(docUrl # seqInDoc # sha1(chunkText))
  // - companyId/frameworkId/measureId guarantee no cross-entity collision.
  // - per-chunk (docUrl, seqInDoc, content-hash) makes it identical ONLY when the
  //   genuine evidence pack is identical, independent of selection order.
  // Empty packs are handled by the caller path; here `selected` is non-empty.
  const ident = `c=${companyId ?? "?"}|f=${frameworkId ?? "?"}|m=${measure.measureId}`;
  const chunkIds = selected
    .map((s) => {
      const ch = chunks[s.idx];
      const docKey = ch?.docUrl || `docIndex:${s.docIndex}`;
      const seq = ch?.seqInDoc ?? s.idx;
      const contentHash = createHash("sha1").update(s.text).digest("hex").slice(0, 16);
      return `${docKey}#${seq}#${contentHash}`;
    })
    .sort();
  const fingerprint = createHash("sha1")
    .update(`${ident}||${chunkIds.join("|")}`)
    .digest("hex");

  // EXTRACTION_OVERLAP_INSTRUMENT (flag 6): measurement only. Emit the selected
  // passage identity keys and the lead quote for this (company, framework,
  // measure) to the log sink so run-to-run extraction overlap can be measured
  // offline. Never changes which passages are selected; a no-op when OFF.
  if (extractionOverlapInstrumentEnabled()) {
    const lead = (selected[0] ? (chunks[selected[0].idx]?.text || selected[0].text || "") : "")
      .slice(0, 240)
      .replace(/\s+/g, " ")
      .trim();
    console.log(
      `[extraction-overlap-instrument] ${ident} passageIds=${JSON.stringify(chunkIds)} lead=${JSON.stringify(lead)}`,
    );
  }

  // I51-B: Per-measure passage-retrieval telemetry. Captures which chunks were
  // selected into the pack for later offline analysis. Diagnostic-only.
  const docBreakdownMap = new Map<string | null, number>();
  for (const s of selected) {
    const key = chunks[s.idx]?.docUrl || null;
    docBreakdownMap.set(key, (docBreakdownMap.get(key) || 0) + 1);
  }
  const passageDiagnostics = {
    topChunks: selected.slice(0, 5).map((s) => {
      const ch = chunks[s.idx];
      const preview = (s.text || "").slice(0, 200).replace(/\s+/g, " ").trim();
      return {
        docUrl: ch?.docUrl || null,
        docTitle: ch?.docTitle || null,
        seqInDoc: ch?.seqInDoc ?? null,
        score: Math.round(s.score * 1000) / 1000,
        textPreview: preview,
        forced: Boolean((s as any).forced),
      };
    }),
    docBreakdown: Array.from(docBreakdownMap.entries()).map(([docUrl, chunkCount]) => ({ docUrl, chunkCount })),
    queryTermCount: uniqueTerms.length,
  };

  // RETRIEVAL_PRIMARY_DISCLOSURE (re-ranking fix): expose the ORDERED candidate
  // chunk set this profile pack builder selected so rescorePackWithLLM can RE-RANK
  // it rather than rebuilding a fresh BM25 pool from combinedText (which discarded
  // the profile's primary-disclosure reserve / junk filter / recency). Gated by the
  // master flag so the field is ABSENT with the profile OFF — the returned object is
  // then byte-identical to before. These are references to the real Chunk objects in
  // `chunks`, in selection order.
  const profileCandidateChunks = retrievalPrimaryDisclosureEnabled()
    ? selected.map((s) => chunks[s.idx]).filter((c): c is Chunk => Boolean(c))
    : undefined;

  return {
    measureId: measure.measureId,
    text: evidenceText.trim(),
    chunkCount: selected.length,
    totalChars: evidenceText.length,
    topicHits: packTopicHits,
    fingerprint,
    fingerprintEligible: selected.length > 0,
    forceIncludedCount,
    forceIncludedDocUrl,
    requiredDocPresent,
    passageDiagnostics,
    ...(profileCandidateChunks ? { profileCandidateChunks } : {}),
  };
}

// ─── Build Evidence Packs for All Measures in a Category ─────────────────────

export interface CategoryEvidenceResult {
  packs: EvidencePack[];
  corpusTopicChunks: number; // # chunks in the corpus containing topic terms
  corpusChunks: number;
}

export function buildEvidencePacksForCategory(opts: {
  measures: FrameworkMeasure[];
  combinedText: string;
  terminology?: TerminologyMap;
  topicTerms?: string[];
  topK?: number;
  maxChars?: number;
  // v3g (Bug 1): identity for a collision-free per-(company,measure) fingerprint.
  companyId?: number | string;
  frameworkId?: number | string;
  // v3j-r12 FIX (NVIDIA): the annual-filing URL chosen by the upstream
  // item1a-reserve over the FULL (uncompressed) corpus. When provided it is the
  // single source of truth and overrides the compressed-view re-derivation, so a
  // DEF 14A proxy whose cover page did not survive compression cannot win.
  reservedAnnualUrl?: string;
  // I60: URLs the upstream summarizer classified as topic-primary (framework
  // requiredDocTypes URL/title match OR dataPatterns content promotion). Threaded
  // into per-measure retrieval so chunks from these docs get force-included
  // alongside SEC Item 1A / DEF 14A force-includes. Framework-agnostic — the
  // classification is driven entirely by framework-authored data.
  topicPrimaryDocUrls?: string[];
  // 2.3 / 2.4 framework context, forwarded to each measure's pack build. Null/absent
  // (today's state) → no recency/scope enforcement regardless of flag state.
  reportingPeriod?: ReportingPeriod | null;
  entityScope?: EntityScopeContext | null;
  // CHANGE 3 — per-document date metadata (url → {fetchedAt, isWebPage}), forwarded
  // to each measure's pack build for the webpage fetchedAt recency fallback.
  docDateByUrl?: Map<string, { fetchedAt?: Date | string | null; isWebPage?: boolean }>;
}): EvidencePack[] {
  const { measures, combinedText, terminology, topicTerms = DEFAULT_TOPIC_TERMS, topK, maxChars, companyId, frameworkId, reservedAnnualUrl, topicPrimaryDocUrls, reportingPeriod, entityScope, docDateByUrl } = opts;

  // 3.3a EVIDENCE_QUOTE_SINGLE_USE — ONE ledger shared across all of this category's
  // measures so a passage claimed by the first measure (in array order) cannot also
  // carry a later measure's Yes. Only constructed when the flag is on; otherwise the
  // undefined ledger makes each pack build a no-op for single-use (unchanged).
  const quoteLedger = evidenceQuoteSingleUse() ? new QuoteLedger() : undefined;

  const chunks = chunkDocuments(combinedText);
  if (chunks.length === 0) {
    // v3g (Bug 1): empty corpus -> per-(company,framework,measure) SENTINEL
    // fingerprint, explicitly marked cache-INELIGIBLE so an empty pack can never
    // satisfy a cache hit (and never collide with a real pack).
    //
    // R4 (2026-09): make the empty-corpus path LOUD. Previously these sentinel
    // packs carried NO passageDiagnostics, so a whole company scoring "29 x No /
    // 0 URLs" from a zero-chunk corpus was indistinguishable downstream from a
    // company whose topic was genuinely absent in a real corpus. Attach an
    // explicit machine-readable emptyCorpus diagnostic so the pipeline can treat
    // "0 usable chunks across ALL measures" as an operational signal (and the
    // auto-rerun trigger). Gated by LOUD_EMPTY_CORPUS (default-on); when off the
    // packs are emitted exactly as before (no passageDiagnostics).
    const loudEmptyCorpus = process.env.LOUD_EMPTY_CORPUS !== "false";
    const emptyCorpusReason =
      combinedText.trim().length === 0 ? "no_corpus_text" : "chunker_yielded_zero_chunks";
    if (loudEmptyCorpus) {
      console.warn(
        `[passage-retrieval] R4 EMPTY CORPUS: company=${companyId ?? "?"} framework=${frameworkId ?? "?"} ` +
        `combinedTextChars=${combinedText.length} reason=${emptyCorpusReason} — emitting ${measures.length} sentinel packs with emptyCorpus:true`
      );
    }
    return measures.map((m) => ({
      measureId: m.measureId,
      text: "",
      chunkCount: 0,
      totalChars: 0,
      topicHits: 0,
      fingerprint: createHash("sha1")
        .update(`EMPTY_PACK|c=${companyId ?? "?"}|f=${frameworkId ?? "?"}|m=${m.measureId}`)
        .digest("hex"),
      fingerprintEligible: false,
      forceIncludedCount: 0,
      requiredDocPresent: false,
      ...(loudEmptyCorpus
        ? {
            passageDiagnostics: {
              topChunks: [],
              docBreakdown: [],
              queryTermCount: 0,
              emptyCorpus: true,
              emptyCorpusReason,
            },
          }
        : {}),
    }));
  }

  const bm25Index = buildBM25Index(chunks.map((c) => c.text));

  // v3j-r7 FIX (Oracle): choose the canonical annual filing ONCE over the full
  // chunk set so every filing-bound measure anchors on the SAME authoritative
  // document (the EDGAR-primary 10-K), rather than re-deriving per measure from a
  // compressed view where a third-party PDF mirror could win.
  const preferredAnnualUrl = reservedAnnualUrl || computePreferredAnnualUrl(chunks);

  // I60: precompute the topic-primary docIndex set. `topicPrimaryDocUrls` come
  // from the summarizer; we resolve them to the chunk-level docIndex set once so
  // the per-measure builder can do fast membership checks. URL normalisation
  // (lowercase, strip fragment/query, strip trailing slash) mirrors the existing
  // `normUrl` helper used for force-include annotation.
  const normUrl = (u?: string) => (u || "").trim().toLowerCase().replace(/[#?].*$/, "").replace(/\/$/, "");
  const tpNormSet = new Set<string>((topicPrimaryDocUrls || []).map(normUrl).filter((u) => u.length > 0));
  const topicPrimaryDocIndexes = new Set<number>();
  if (tpNormSet.size > 0) {
    for (const c of chunks) {
      if (topicPrimaryDocIndexes.has(c.docIndex)) continue;
      if (tpNormSet.has(normUrl(c.docUrl))) topicPrimaryDocIndexes.add(c.docIndex);
    }
  }
  // I60 diag summary (kept compact after validation — one line per category call).
  if ((topicPrimaryDocUrls || []).length > 0 && topicPrimaryDocIndexes.size !== (topicPrimaryDocUrls || []).length) {
    console.log(`[I60] tp-url-resolution: provided=${(topicPrimaryDocUrls || []).length} resolved=${topicPrimaryDocIndexes.size} (some URLs did not survive the summarizer pool)`);
  }

  return measures.map((measure) =>
    buildEvidencePackForMeasure({
      measure,
      chunks,
      bm25Index,
      terminology,
      topicTerms,
      topK,
      maxChars,
      companyId,
      frameworkId,
      preferredAnnualUrl,
      topicPrimaryDocIndexes,
      // 2.3 / 2.4 / 3.3a — framework context + shared ledger (all no-ops unless the
      // respective flag is on AND the context is present).
      reportingPeriod,
      entityScope,
      quoteLedger,
      allowQuoteSharing: !!(measure as any).allowQuoteSharing,
      docDateByUrl,
    })
  );
}

/**
 * R4 (empty-corpus signal) — non-BM25 "use full text for all measures" backfill
 * pack builder.
 *
 * When BM25 retrieval is disabled (settings.useBm25Retrieval === false) the analyzer
 * builds one evidence pack per measure directly from a slice of the combined corpus,
 * OUTSIDE buildEvidencePacksForCategory. That path historically carried NO
 * passageDiagnostics, so an effectively empty corpus reaching scoring through it left
 * the run-level R4 accumulator (which keys on passageDiagnostics.emptyCorpus) at zero
 * empty packs — and analysis.emptyCorpus.isEmpty wrongly stayed false, suppressing the
 * loud signal and the zero-corpus auto-rerun.
 *
 * This helper mirrors the sentinel contract of the BM25 path: when the corpus is
 * effectively empty (no text after trim, or the chunker yields zero chunks) it attaches
 * the same machine-readable { emptyCorpus: true, emptyCorpusReason } diagnostic the
 * zero-chunk sentinel path emits. Gated by the SAME LOUD_EMPTY_CORPUS default-on flag
 * (passed in as loudEmptyCorpusEnabled); when off, packs are built exactly as before
 * (no passageDiagnostics), so behaviour is byte-identical to the pre-R4 path.
 *
 * Exported (and pure) so the empty-corpus signalling on this backfill path is
 * unit-testable without driving the whole analyzer.
 */
export function buildNonBm25EvidencePacks(
  measures: Array<{ measureId: string }>,
  combinedText: string,
  topicTerms: string[],
  loudEmptyCorpusEnabled: boolean,
): Array<{
  measureId: string;
  text: string;
  topicHits: number;
  passageDiagnostics?: {
    topChunks: never[];
    docBreakdown: never[];
    queryTermCount: number;
    emptyCorpus: boolean;
    emptyCorpusReason: string;
  };
}> {
  const fullSlice = combinedText.slice(0, 10000);
  const sliceHits = computeCorpusTopicStats(fullSlice, topicTerms).topicHits;
  // Effectively empty ⇔ no text after trim, OR the chunker produces zero chunks (the
  // same two conditions buildEvidencePacksForCategory treats as an empty corpus).
  const noText = combinedText.trim().length === 0;
  const isEmptyCorpus =
    loudEmptyCorpusEnabled && (noText || chunkDocuments(combinedText).length === 0);
  const emptyCorpusReason = noText ? "no_corpus_text" : "chunker_yielded_zero_chunks";
  return measures.map((m) => ({
    measureId: m.measureId,
    text: fullSlice,
    topicHits: sliceHits,
    ...(isEmptyCorpus
      ? {
          passageDiagnostics: {
            topChunks: [] as never[],
            docBreakdown: [] as never[],
            queryTermCount: 0,
            emptyCorpus: true,
            emptyCorpusReason,
          },
        }
      : {}),
  }));
}

/**
 * v3j-r7 FIX (Oracle): pick the canonical annual-filing URL from the full chunk
 * set, using the SAME authoritative cover-caption discriminators and EDGAR-primary
 * + recency comparator as the upstream item1a-reserve. Returns undefined when no
 * genuine Item 1A annual filing is present.
 *
 * Why this exists: the per-measure force-include used to re-derive a "best annual
 * filing" from the COMPRESSED per-measure chunk view, where the 10-K cover page
 * often does not survive and a dateless third-party PDF mirror (e.g. stocklight)
 * could outrank the genuine EDGAR 10-K. Computing the winner once over the full,
 * uncompressed chunk set and propagating it makes every measure cite the same SEC
 * primary document.
 */
export function computePreferredAnnualUrl(chunks: Chunk[]): string | undefined {
  const isEdgarPrimary = (u: string): boolean =>
    /sec\.gov\/archives\/edgar\/data\/\d+\//.test((u || "").toLowerCase()) && /\.htm/.test((u || "").toLowerCase());
  const isAnnualFiling = (u: string, t: string): boolean => {
    const s = `${u || ""} ${t || ""}`.toLowerCase();
    return /sec\.gov\/archives\/edgar/.test((u || "").toLowerCase()) || /\b(10-?k|20-?f|40-?f)\b/.test(s) || /-\d{8}\.htm/.test((u || "").toLowerCase());
  };
  const validYmd = (v: number): boolean => {
    if (v < 19900101 || v > 20401231) return false;
    const mo = Math.floor((v % 10000) / 100), da = v % 100;
    return mo >= 1 && mo <= 12 && da >= 1 && da <= 31;
  };
  const dateOf = (s: string): number => {
    const hay = (s || "").toLowerCase(); let best = 0;
    for (const m of hay.matchAll(/[a-z]+-?(20\d{6})\.(?:htm|pdf)/g)) { const v = parseInt(m[1], 10); if (validYmd(v) && v > best) best = v; }
    if (best === 0) for (const m of hay.matchAll(/(20\d{2})-(\d{2})-(\d{2})/g)) { const v = parseInt(m[1] + m[2] + m[3], 10); if (validYmd(v) && v > best) best = v; }
    if (best === 0) for (const m of hay.matchAll(/(20\d{6})/g)) { const v = parseInt(m[1], 10); if (validYmd(v) && v > best) best = v; }
    if (best === 0) for (const m of hay.matchAll(/\b(20[12]\d)\b/g)) { const v = parseInt(m[1] + "0000", 10); if (v > best) best = v; }
    return best;
  };
  const ymdToOrdinal = (v: number): number => { if (v <= 0) return 0; const y = Math.floor(v / 10000), m = Math.floor((v % 10000) / 100) || 1, d = (v % 100) || 1; return y * 365 + m * 30 + d; };
  const STRONG_Q_COVER = /form 10-q[\s\S]{0,400}quarterly report pursuant to section 13|quarterly report pursuant to section 13[\s\S]{0,400}form 10-q/i;
  const STRONG_A_COVER = /form 10-k[\s\S]{0,400}annual report pursuant to section 13|annual report pursuant to section 13[\s\S]{0,400}form 10-k/i;
  const QUARTERLY_RE = /quarterly report pursuant to section 13|for the quarterly period ended|\bform 10-q\b/gi;
  const ANNUAL_RE = /annual report pursuant to section 13|for the fiscal year ended|\bform 10-k\b/gi;
  const strongProxyRe = /stockholder proposal|say-on-pay|notice of (the )?annual meeting|proxy card|broker non-votes|nominees? for (election|director)|compensation discussion and analysis/gi;

  // Genuine Item 1A body chunks per doc, restricted to annual-filing docs.
  const byDoc = new Map<number, { idxs: number[]; url: string; title: string }>();
  const allIdxByDoc = new Map<number, number[]>();
  chunks.forEach((c, i) => { const a = allIdxByDoc.get(c.docIndex) || []; a.push(i); allIdxByDoc.set(c.docIndex, a); });
  chunks.forEach((c, i) => {
    if (!isItem1aBodyChunk(c)) return;
    if (!isAnnualFiling(c.docUrl || "", c.docTitle || "")) return;
    const e = byDoc.get(c.docIndex) || { idxs: [], url: c.docUrl || "", title: c.docTitle || "" };
    e.idxs.push(i); byDoc.set(c.docIndex, e);
  });
  if (byDoc.size === 0) return undefined;

  type C = { di: number; idxs: number[]; url: string; rec: number; ord: number; edgar: boolean };
  const cands: C[] = [];
  for (const [di, e] of byDoc) {
    // v3j-r9 FIX (Oracle): classify form type from the DOCUMENT TITLE/URL FIRST
    // (survives BM25 compression), then cover captions, then body marker balance.
    const formType = secFormTypeFromMeta(e.url, e.title);
    let quarterly: boolean;
    if (formType === "10-q") quarterly = true;
    else if (formType === "10-k") quarterly = false;
    else {
      const joined = (allIdxByDoc.get(di) || []).map((ix) => chunks[ix].text).join("\n");
      if (STRONG_Q_COVER.test(joined)) quarterly = true;
      else if (STRONG_A_COVER.test(joined)) quarterly = false;
      else { const q = (joined.match(QUARTERLY_RE) || []).length, a = (joined.match(ANNUAL_RE) || []).length; quarterly = q > 0 && q >= a; }
    }
    if (quarterly) continue;
    // v3j-r11 FIX (NVIDIA): exclude DEF 14A proxy statements outright via their
    // cover/caption over the JOINED doc text. NVIDIA's proxy nvda-20260512.htm has
    // a bare <ticker>-YYYYMMDD EDGAR URL (so secFormTypeFromMeta returns undefined),
    // a newer period date than the 10-K, and only header references to Item 1A; it
    // must never be reserved/forced as the annual filing.
    {
      const joinedAll = (allIdxByDoc.get(di) || []).map((ix) => chunks[ix].text).join("\n");
      const STRONG_PROXY_COVER = /\bdef[\s\u00a0]*14a\b|proxy statement pursuant to section 14\(a\)|notice of (?:20\d{2} )?annual meeting of (?:stockholders|shareholders)/i;
      if (!STRONG_A_COVER.test(joinedAll) && STRONG_PROXY_COVER.test(joinedAll)) continue;
    }
    // Exclude proxy-dominant docs (board/governance text, not Item 1A risk factors).
    let proxyHits = 0; for (const ix of e.idxs) proxyHits += (chunks[ix].text.match(strongProxyRe) || []).length;
    if (proxyHits >= 10) continue;
    const rec = dateOf(`${e.url} ${e.title}`);
    cands.push({ di, idxs: e.idxs, url: e.url, rec, ord: ymdToOrdinal(rec), edgar: isEdgarPrimary(e.url) });
  }
  if (cands.length === 0) return undefined;
  const SAME_PERIOD_DAYS = 150;
  cands.sort((a, b) => {
    const aDateless = a.rec === 0, bDateless = b.rec === 0;
    if (aDateless !== bDateless) return aDateless ? 1 : -1;
    const samePeriod = Math.abs(a.ord - b.ord) <= SAME_PERIOD_DAYS || aDateless;
    if (!samePeriod) return b.rec - a.rec;
    if (a.edgar !== b.edgar) return a.edgar ? -1 : 1;
    if (a.rec !== b.rec) return b.rec - a.rec;
    if (a.idxs.length !== b.idxs.length) return b.idxs.length - a.idxs.length;
    return a.di - b.di;
  });
  return cands[0].url || undefined;
}

/**
 * Layer D helper — corpus-level topic statistics, used to compute an honest
 * coverage/evidence signal (topic evidence actually present, not document count).
 */
export function computeCorpusTopicStats(combinedText: string, topicTerms: string[] = DEFAULT_TOPIC_TERMS): {
  totalChunks: number;
  topicChunks: number;
  topicHits: number;
} {
  const chunks = chunkDocuments(combinedText);
  let topicChunks = 0;
  let topicHits = 0;
  for (const c of chunks) {
    const h = countTopicHits(c.text, topicTerms);
    if (h > 0) topicChunks++;
    topicHits += h;
  }
  return { totalChunks: chunks.length, topicChunks, topicHits };
}

export { DEFAULT_TOPIC_TERMS };

// Exposed for offline diagnostics/tests only (not used by the analyzer).
export const __testHooks = {
  isItem1aBodyChunk,
  isRegulatoryAnnualFilingDoc,
  isProxyDoc,
};
