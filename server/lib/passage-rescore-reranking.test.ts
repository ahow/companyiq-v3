process.env.DATABASE_URL ??= "postgresql://ciq-test:test@127.0.0.1:1/ciq_test_placeholder";
// C4 + C6 — RETRIEVAL_PRIMARY_DISCLOSURE re-ranking fix for passage-rescore.ts.
//
// THE BUG this fix addresses: rescorePackWithLLM used to REBUILD the graded pack
// from scratch out of `combinedText` (its own BM25 top-N over the whole combined
// corpus), DISCARDING the ordered candidate set the profile pack builder had
// carefully selected (primary-disclosure reserve / junk filter / recency). So with
// the profile ON the grader still saw a combinedText-rebuilt pack and verdicts
// barely moved.
//
// THE FIX (gated behind RETRIEVAL_PRIMARY_DISCLOSURE, default OFF): when the profile
// is ON and the profile-built candidates are threaded in, rescorePackWithLLM
// RE-RANKS those candidates instead of rebuilding from combinedText, applies a
// primary-document reserve AFTER re-ranking, and lifts the 40k per-doc ceiling for
// PRIMARY disclosures only.
//
//   • C4 (regression guard): with the profile OFF the new optional param is INERT —
//     rescorePackWithLLM / rescorePacksForCategory produce BYTE-IDENTICAL graded
//     packs whether or not profile candidates are passed, and the new diagnostic
//     field (gradedIncludedDocUrls) is ABSENT. This is the "OFF is inert" guard.
//   • C6a: with the profile ON + re-ranking ON, Michelin's URD passages
//     (url substring "michelin-deu-2019-en") REACH the graded G1, A5 and L3 packs.
//   • C6b: with the profile ON, a PRIMARY disclosure larger than the 40k per-doc
//     ceiling is admitted in FULL (the 40k cap is lifted for primary disclosures).
//
// Hermetic: the LLM re-rank provider is a deterministic in-process mock injected via
// __setProvidersForTests (no network, no paid calls). Ledger pools are stubbed so an
// incidental flush never opens a real pg pool. Pure fixtures, no --test-force-exit.
// Run: node --import tsx --test server/lib/passage-rescore-reranking.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import type { Chunk } from "./passage-retrieval.js";
import type { FrameworkMeasure } from "../../shared/schema.js";
// Dynamic import AFTER the DATABASE_URL guard: passage-retrieval transitively loads
// server/db.ts (throws at module-eval if DATABASE_URL is unset); static ESM imports
// hoist above the env assignment, so the runtime functions are imported here.
const { buildEvidencePackForMeasure, buildBM25Index } = await import("./passage-retrieval.js");
const { rescorePackWithLLM, rescorePacksForCategory } = await import("./passage-rescore.js");
const aiProviders = await import("./ai-providers.js");
const paidCall = await import("./paid-call-attribution.js");
const usage = await import("./llm-usage.js");

// ─── env hygiene ────────────────────────────────────────────────────────────────

function clearRpdEnv() {
  for (const k of [
    "RETRIEVAL_PRIMARY_DISCLOSURE",
    "RETRIEVAL_PRIMARY_DISCLOSURE_NO_TRUNCATE",
    "RETRIEVAL_PRIMARY_DISCLOSURE_JUNK_FILTER",
    "RETRIEVAL_PRIMARY_DISCLOSURE_FORCE_INCLUDE",
    "RETRIEVAL_PRIMARY_DISCLOSURE_RESERVE_CAP",
    "RETRIEVAL_PRIMARY_DISCLOSURE_RESERVE_PER_DOC",
    "RETRIEVAL_PRIMARY_DISCLOSURE_RECENCY",
    "RETRIEVAL_PRIMARY_DISCLOSURE_CHAR_CEILING",
  ]) {
    delete process.env[k];
  }
}

// ─── deterministic LLM re-rank provider (no network) ─────────────────────────────
// Scores each candidate passage by scanning the rescore prompt for a unique marker
// embedded in the URD chunk text: marked passages score 9, everything else 2. This
// makes the LLM re-rank step deterministic and makes the URD win on evidentiary
// relevance (not just BM25 keyword density).
const URD_MARKER = "ZURDEVIDENCEZ";
function makeRerankProvider(name: string): any {
  return {
    name,
    model: `${name}-mock-rerank`,
    family: "mock",
    isAvailable: () => true,
    async complete(opts: { prompt: string; json?: boolean; onUsage?: (u: any) => void; onMeta?: (m: any) => void }) {
      opts.onUsage?.({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, mock: true });
      opts.onMeta?.({ finishReason: "stop", truncated: false });
      // Parse the "[i] <text>" passage list out of the prompt. The instruction line
      // contains `[{"id":0,...}]` which does NOT match \[\d+\] (it is "[{"), so only
      // real passages match.
      const re = /\[(\d+)\]\s([\s\S]*?)(?=\n\n\[\d+\]|\s*$)/g;
      const scores: Array<{ id: number; s: number }> = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(opts.prompt)) !== null) {
        const id = parseInt(m[1], 10);
        const text = m[2] || "";
        scores.push({ id, s: text.includes(URD_MARKER) ? 9 : 2 });
      }
      return JSON.stringify(scores);
    },
  };
}

let restoreProviders: (() => void) | null = null;
before(() => {
  // Stub the ledger pools so an incidental flush triggered by the rescore LLM call's
  // usage/paid-call recording never opens a real pg pool against the placeholder DSN.
  const noopPool = { query: async () => ({ rows: [] }) } as unknown as import("pg").Pool;
  paidCall.__setPaidCallPoolForTests(noopPool);
  usage.__setUsagePoolForTests(noopPool);
  // RESCORE_MODEL defaults to "deepseek"; register the mock under that name so
  // completeWithFallback("deepseek", …) resolves to it. Replacing the WHOLE registry
  // guarantees no real provider can be reached.
  restoreProviders = aiProviders.__setProvidersForTests([makeRerankProvider("deepseek")]);
});
after(() => {
  if (restoreProviders) restoreProviders();
  paidCall.__setPaidCallPoolForTests(null);
  usage.__setUsagePoolForTests(null);
  clearRpdEnv();
});

// ─── fixtures ────────────────────────────────────────────────────────────────────

const TOPIC = ["climate", "transition", "tcfd", "resilience", "governance"];

function makeMeasure(measureId: string): FrameworkMeasure {
  return {
    id: 1,
    frameworkId: 26,
    category: "Strategy",
    categoryNumber: 1,
    measureId,
    title: "climate transition plan disclosure",
    definition: "The company discloses a climate transition plan with TCFD-aligned targets and governance.",
    scoringGuidance: { yes: "Specific disclosure of a climate transition plan with TCFD-aligned targets." },
    evidenceKeywords: TOPIC,
    requiredSourceTypes: null,
    displayOrder: 0,
  } as unknown as FrameworkMeasure;
}

// Michelin URD (doc id 3581746) url substring "michelin-deu-2019-en"; recognised as
// a PRIMARY disclosure by its url/title (registration document), not its lexical
// signal.
const URD_URL = "https://www.michelin.com/assets/michelin-deu-2019-en.pdf";
const URD_TITLE = "2019 Universal Registration Document";
const MICROSITE_URL = "https://mobilitystory.example.com/greener-future";
const MICROSITE_TITLE = "Our greener climate story";

// A small fixture: a URD primary doc (a few topic+marker chunks) crowded by a
// keyword-stuffed marketing microsite spread over sibling pages (higher raw BM25).
function buildSmallMichelinFixture(): { chunks: Chunk[]; combinedText: string } {
  const specs: Array<Partial<Chunk> & { text: string }> = [];
  for (let i = 0; i < 3; i++) {
    specs.push({
      docIndex: 0, docUrl: URD_URL, docTitle: URD_TITLE, seqInDoc: i,
      text: `${URD_MARKER} The group's climate transition plan sets TCFD-aligned targets and ` +
        `describes board governance of climate resilience (URD section ${i}).`,
    });
  }
  for (let d = 1; d <= 3; d++) {
    for (let i = 0; i < 4; i++) {
      specs.push({
        docIndex: d, docUrl: `${MICROSITE_URL}/page-${d}`, docTitle: `${MICROSITE_TITLE} ${d}`, seqInDoc: i,
        text: "Climate transition plan tcfd targets resilience governance climate transition. " +
          `Moving toward a greener climate transition future (page ${d} chapter ${i}).`,
      });
    }
  }
  const chunks: Chunk[] = specs.map((s) => ({
    docIndex: s.docIndex!, docUrl: s.docUrl, docTitle: s.docTitle, seqInDoc: s.seqInDoc ?? 0, text: s.text,
  }));
  return { chunks, combinedText: chunks.map((c) => c.text).join("\n\n") };
}

const includedHasUrd = (pack: { gradedIncludedDocUrls?: string[] }) =>
  (pack.gradedIncludedDocUrls || []).some((u) => u.toLowerCase().includes("michelin-deu-2019-en"));

// ─── C4: profile OFF → the new param is INERT (byte-identical graded packs) ──────

test("C4: profile OFF — rescorePackWithLLM is byte-identical with vs without profileCandidates, and emits no diagnostic field", async () => {
  clearRpdEnv(); // profile OFF
  const measure = makeMeasure("C4-M1");
  const { chunks, combinedText } = buildSmallMichelinFixture();
  const bm25Index = buildBM25Index(chunks.map((c) => c.text));
  const pack = buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC, topK: 10, maxChars: 8000, companyId: "michelin", frameworkId: 26,
  });
  // With the profile OFF the builder must NOT attach profile candidates.
  assert.equal(pack.profileCandidateChunks, undefined, "OFF: builder must not attach profileCandidateChunks");

  // An explicit candidate set we deliberately pass to the rescore call to prove it
  // is IGNORED when the profile is OFF.
  const bait: Chunk[] = chunks.filter((c) => c.docIndex === 0);

  const withoutParam = await rescorePackWithLLM(pack, measure, combinedText, 45000, 45);
  const withParam = await rescorePackWithLLM(pack, measure, combinedText, 45000, 45, undefined, bait);

  assert.equal(
    JSON.stringify(withParam), JSON.stringify(withoutParam),
    "OFF: passing profileCandidates must produce a BYTE-IDENTICAL graded pack (new path inert)",
  );
  assert.equal(withoutParam.gradedIncludedDocUrls, undefined, "OFF: gradedIncludedDocUrls must be ABSENT");
  assert.equal(withParam.gradedIncludedDocUrls, undefined, "OFF: gradedIncludedDocUrls must be ABSENT even when the param is passed");
  clearRpdEnv();
});

test("C4: profile OFF — rescorePacksForCategory is byte-identical with vs without profileCandidatesByMeasure", async () => {
  clearRpdEnv(); // profile OFF
  const measure = makeMeasure("C4-M2");
  const { chunks, combinedText } = buildSmallMichelinFixture();
  const bm25Index = buildBM25Index(chunks.map((c) => c.text));
  const pack = buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC, topK: 10, maxChars: 8000, companyId: "michelin", frameworkId: 26,
  });

  const map = new Map<string, Chunk[]>([[measure.measureId, chunks.filter((c) => c.docIndex === 0)]]);
  const withoutMap = await rescorePacksForCategory([pack], [measure], combinedText, 45000, 45);
  const withMap = await rescorePacksForCategory([pack], [measure], combinedText, 45000, 45, undefined, map);

  assert.equal(
    JSON.stringify(withMap), JSON.stringify(withoutMap),
    "OFF: passing profileCandidatesByMeasure must produce BYTE-IDENTICAL graded packs (new path inert)",
  );
  assert.equal(withoutMap[0].gradedIncludedDocUrls, undefined, "OFF: gradedIncludedDocUrls must be ABSENT");
  clearRpdEnv();
});

// ─── C6a: profile ON → the URD reaches the graded G1, A5, L3 packs ───────────────

test("C6a: profile ON — Michelin URD passages reach the graded G1, A5 and L3 packs", async () => {
  for (const measureId of ["G1", "A5", "L3"]) {
    clearRpdEnv();
    process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1"; // master switch ON → re-ranking active
    const measure = makeMeasure(measureId);
    const { chunks, combinedText } = buildSmallMichelinFixture();
    const bm25Index = buildBM25Index(chunks.map((c) => c.text));
    const pack = buildEvidencePackForMeasure({
      measure, chunks, bm25Index, topicTerms: TOPIC, topK: 10, maxChars: 8000, companyId: "michelin", frameworkId: 26,
    });
    // The profile builder must have attached its ordered candidate set, and it must
    // contain the URD (so there is something to re-rank into the graded pack).
    assert.ok(Array.isArray(pack.profileCandidateChunks), `${measureId}: ON builder must attach profileCandidateChunks`);
    assert.ok(
      pack.profileCandidateChunks!.some((c) => (c.docUrl || "").includes("michelin-deu-2019-en")),
      `${measureId}: profile-built candidates must include the URD`,
    );

    const graded = await rescorePackWithLLM(
      pack, measure, combinedText, 45000, 45, undefined, pack.profileCandidateChunks,
    );

    assert.ok(
      includedHasUrd(graded),
      `${measureId}: the Michelin URD must appear in the graded pack's included docs (${JSON.stringify(graded.gradedIncludedDocUrls)})`,
    );
    assert.ok(graded.text.includes(URD_MARKER), `${measureId}: graded pack text must contain the URD evidence`);
    clearRpdEnv();
  }
});

// ─── C6b: profile ON → a PRIMARY disclosure > 40k is admitted in FULL (cap lifted) ─

test("C6b: profile ON — a primary disclosure larger than the 40k per-doc ceiling is admitted in full", async () => {
  clearRpdEnv();
  process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1";
  const measure = makeMeasure("C6b-M1");

  // A single LARGE URD doc reconstructed from ~60 chunks of ~1000 chars each (~60k,
  // well above FULL_DOC_MAX_CHARS=40000), plus a couple of small noise chunks. These
  // stand in for the ordered set the profile builder selected for this measure.
  const urdChunks: Chunk[] = [];
  const para = `${URD_MARKER} The group's climate transition plan sets TCFD-aligned targets with board ` +
    "governance of climate resilience and a detailed decarbonisation roadmap. ".padEnd(1000, "x");
  for (let i = 0; i < 60; i++) {
    urdChunks.push({ docIndex: 0, docUrl: URD_URL, docTitle: URD_TITLE, seqInDoc: i, text: `${para} (section ${i})` });
  }
  const noiseChunks: Chunk[] = [
    { docIndex: 1, docUrl: `${MICROSITE_URL}/a`, docTitle: MICROSITE_TITLE, seqInDoc: 0, text: "Climate transition tcfd resilience governance marketing blurb." },
    { docIndex: 1, docUrl: `${MICROSITE_URL}/a`, docTitle: MICROSITE_TITLE, seqInDoc: 1, text: "Greener future climate transition plan microsite copy." },
  ];
  const profileCandidates = [...urdChunks, ...noiseChunks];
  const combinedText = profileCandidates.map((c) => c.text).join("\n\n");
  const urdFullLen = urdChunks.map((c) => c.text).join("\n\n").length;
  assert.ok(urdFullLen > 40000, `fixture sanity: reconstructed URD must exceed 40k chars (got ${urdFullLen})`);

  // A valid seed pack (its text just needs to be non-empty); profileCandidates is
  // what the re-rank path actually consumes.
  const bm25Index = buildBM25Index(profileCandidates.map((c) => c.text));
  const pack = buildEvidencePackForMeasure({
    measure, chunks: profileCandidates, bm25Index, topicTerms: TOPIC, topK: 5, maxChars: 4000, companyId: "michelin", frameworkId: 26,
  });

  // Large char budget so the full >40k URD fits; topicPrimaryDocUrls=[URD_URL] drives
  // the full-document inclusion path, which lifts the 40k ceiling for this primary doc.
  const graded = await rescorePackWithLLM(
    pack, measure, combinedText, 300000, 500, [URD_URL], profileCandidates,
  );

  assert.ok(includedHasUrd(graded), `URD must be in the graded included docs (${JSON.stringify(graded.gradedIncludedDocUrls)})`);
  assert.ok(
    graded.totalChars > 40000,
    `the primary URD must be admitted in FULL beyond the 40k ceiling (graded totalChars=${graded.totalChars})`,
  );
  clearRpdEnv();
});
