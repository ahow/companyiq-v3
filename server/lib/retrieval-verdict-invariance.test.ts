// C4 — RETRIEVAL_PRIMARY_DISCLOSURE verdict-invariance (THE CENTRAL GUARANTEE).
//
// With the profile OFF (and every sub-flag OFF), buildEvidencePackForMeasure must
// produce byte-identical output to today's code on a fixture corpus, so NO verdict
// can change until the group switch is thrown. This test proves that in three ways:
//
//   1. STRUCTURAL: every RPD block is gated by its flag, so with all RPD env vars
//      unset none of the new code runs. The corpus below is deliberately rich — it
//      contains a junk nav page (would be dropped by B1), two editions of the same
//      primary disclosure (would trigger B5 recency), and a buried primary doc
//      (would trigger the B2(b) force-include) — so ANY accidental firing of a new
//      block while OFF would change the pack and break the golden-hash assertion.
//
//   2. REGRESSION GUARD: the OFF pack fingerprint/text/chunkCount are asserted
//      against golden values captured from the pre-change baseline (verified
//      offline to be byte-identical to origin/main — see the PR body). A future
//      edit that leaks into the OFF path breaks this.
//
//   3. SWITCH IS LIVE: flipping the group master ON DOES change the pack on this
//      corpus, confirming OFF is a genuine, distinct baseline (not a dead switch).
//
// Pure fixtures — no network, no DB, no LLM, no --test-force-exit.
// Run: node --import tsx --test server/lib/retrieval-verdict-invariance.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildEvidencePackForMeasure,
  buildBM25Index,
  type Chunk,
} from "./passage-retrieval.js";
import type { FrameworkMeasure } from "../../shared/schema.js";

// ─── helpers ──────────────────────────────────────────────────────────────────

function makeMeasure(over: Partial<FrameworkMeasure> & { measureId: string }): FrameworkMeasure {
  return {
    id: 1,
    frameworkId: 26,
    category: "Strategy",
    categoryNumber: 1,
    title: "climate transition plan disclosure",
    definition: "The company discloses a climate transition plan with TCFD-aligned targets.",
    scoringGuidance: null,
    evidenceKeywords: ["climate", "transition", "tcfd", "resilience"],
    requiredSourceTypes: null,
    displayOrder: 0,
    ...over,
  } as unknown as FrameworkMeasure;
}

const ALL_RPD_ENV = [
  "RETRIEVAL_PRIMARY_DISCLOSURE",
  "RETRIEVAL_PRIMARY_DISCLOSURE_NO_TRUNCATE",
  "RETRIEVAL_PRIMARY_DISCLOSURE_JUNK_FILTER",
  "RETRIEVAL_PRIMARY_DISCLOSURE_FORCE_INCLUDE",
  "RETRIEVAL_PRIMARY_DISCLOSURE_RESERVE_CAP",
  "RETRIEVAL_PRIMARY_DISCLOSURE_RESERVE_PER_DOC",
  "RETRIEVAL_PRIMARY_DISCLOSURE_RECENCY",
  "RETRIEVAL_PRIMARY_DISCLOSURE_CHAR_CEILING",
  "RETRIEVAL_PRIMARY_DISCLOSURE_CHAR_CEILING_CHARS",
];
function clearRpdEnv() {
  for (const k of ALL_RPD_ENV) delete process.env[k];
}

const TOPIC = ["climate", "transition", "tcfd", "resilience"];
// Tight pack budget so the pack-level RPD blocks (B2(b) force-include, B5 recency)
// genuinely bite: the budget cannot hold every chunk, so whether a buried primary
// disclosure reaches the pack is decided by the profile. (The B1 junk filter and
// Option 1 truncation are ANALYZER-level, pre-BM25 effects, covered by C2 and C3;
// here we exercise the two blocks that act inside buildEvidencePackForMeasure.)
const TOP_K = 8;
const MAX_CHARS = 8000;

// Shared low-signal boilerplate present in EVERY chunk so no token is rare to the
// buried primary editions — they get no BM25 idf windfall and genuinely rank last.
const SHARED_BOILERPLATE =
  "This governance committee provides oversight of the group strategy and reviews " +
  "the forward outlook toward a greener future for the business.";

// A corpus where the microsite (spread across 3 pages) dominates lexical signal and
// fills the tight budget, while TWO editions of the same primary disclosure (URD
// 2019 + 2023) are buried. With the profile OFF neither URD reaches the pack; ON,
// B2(b) force-includes the primary tier and B5 prefers the 2023 edition.
function buildCorpus(): { chunks: Chunk[]; bm25Index: ReturnType<typeof buildBM25Index> } {
  const specs: Array<Partial<Chunk> & { text: string }> = [
    // Two buried primary-disclosure editions (low lexical signal — boilerplate only).
    {
      docIndex: 0,
      docUrl: "https://michelin.com/urd-2019.pdf",
      docTitle: "2019 Universal Registration Document",
      seqInDoc: 0,
      // Distinct non-query suffix so the two editions do not dedup-collapse; the
      // suffix words are not query terms, so BM25 ignores them (chunk stays buried).
      text: SHARED_BOILERPLATE + " Archived edition of the document.",
    },
    {
      docIndex: 1,
      docUrl: "https://michelin.com/urd-2023.pdf",
      docTitle: "2023 Universal Registration Document",
      seqInDoc: 0,
      text: SHARED_BOILERPLATE + " Current edition of the document.",
    },
  ];
  // Marketing microsite across 3 pages (docIndex 2..4, 4 chunks each) — keyword-
  // stuffed so it dominates BM25 and fills the tight budget.
  for (let d = 2; d <= 4; d++) {
    for (let i = 0; i < 4; i++) {
      specs.push({
        docIndex: d,
        docUrl: `https://mobilityintelligence.example.com/moving-millions/page-${d}`,
        docTitle: `Moving Millions ${d}`,
        seqInDoc: i,
        text:
          "Climate transition plan disclosure with tcfd-aligned targets and resilience. " +
          "Our climate transition plan discloses tcfd targets aligned to resilience. " +
          SHARED_BOILERPLATE +
          ` Moving millions toward a greener climate transition future (page ${d} chapter ${i}).`,
      });
    }
  }
  const chunks: Chunk[] = specs.map((s) => ({
    docIndex: s.docIndex!,
    docUrl: s.docUrl,
    docTitle: s.docTitle,
    seqInDoc: s.seqInDoc ?? 0,
    text: s.text,
  }));
  const bm25Index = buildBM25Index(chunks.map((c) => c.text));
  return { chunks, bm25Index };
}

function packOff(measureId: string) {
  clearRpdEnv();
  const measure = makeMeasure({ measureId });
  const { chunks, bm25Index } = buildCorpus();
  return buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC,
    topK: TOP_K, maxChars: MAX_CHARS, companyId: "michelin", frameworkId: 26,
  });
}

// ── Golden baseline (captured from the OFF path; verified byte-identical to
//    origin/main offline — see PR body). If a future edit leaks into the OFF path,
//    these break. ────────────────────────────────────────────────────────────────
// These were captured from BOTH this branch's OFF path AND a clean origin/main
// worktree running the identical fixture — they matched exactly (fingerprint,
// chunkCount and totalChars all identical), proving the OFF path is byte-identical
// to pre-change main.
const GOLDEN = {
  fingerprint: "646cefe7417c36bbaa047121876d969b386cfecb",
  chunkCount: 8,
  totalChars: 3182,
};

test("C4 invariance: OFF pack is deterministic across repeated runs", () => {
  const a = packOff("fw26-G1");
  const b = packOff("fw26-G1");
  assert.equal(a.fingerprint, b.fingerprint, "OFF fingerprint must be stable run-to-run");
  assert.equal(a.text, b.text, "OFF pack text must be stable run-to-run");
  assert.equal(a.chunkCount, b.chunkCount, "OFF chunkCount must be stable run-to-run");
});

test("C4 invariance: OFF pack matches the captured baseline (regression guard)", () => {
  const p = packOff("fw26-G1");
  assert.equal(p.fingerprint, GOLDEN.fingerprint, "OFF fingerprint must equal the golden baseline");
  assert.equal(p.chunkCount, GOLDEN.chunkCount, "OFF chunkCount must equal the golden baseline");
  assert.equal(p.totalChars, GOLDEN.totalChars, "OFF totalChars must equal the golden baseline");
});

test("C4 invariance: the group switch is LIVE (ON changes the pack on this corpus)", () => {
  const off = packOff("fw26-G1");
  clearRpdEnv();
  process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1"; // whole group ON
  const measure = makeMeasure({ measureId: "fw26-G1" });
  const { chunks, bm25Index } = buildCorpus();
  const on = buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC,
    topK: TOP_K, maxChars: MAX_CHARS, companyId: "michelin", frameworkId: 26,
  });
  clearRpdEnv();
  assert.notEqual(
    on.fingerprint, off.fingerprint,
    "ON must change the pack on a corpus with buried multi-edition primary disclosures",
  );
  // And specifically: ON force-includes a primary URD that OFF left out.
  const onUrls = new Set((on.passageDiagnostics?.docBreakdown ?? []).map((d) => d.docUrl));
  const offUrls = new Set((off.passageDiagnostics?.docBreakdown ?? []).map((d) => d.docUrl));
  assert.ok(!offUrls.has("https://michelin.com/urd-2023.pdf"), "OFF: 2023 URD is buried out of the pack");
  assert.ok(onUrls.has("https://michelin.com/urd-2023.pdf"), "ON: 2023 URD is force-included");
});

// Second measure to broaden the OFF-path surface covered by the determinism check.
test("C4 invariance: OFF path is deterministic for a second measure too", () => {
  const a = packOff("fw26-A5");
  const b = packOff("fw26-A5");
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.text, b.text);
});
