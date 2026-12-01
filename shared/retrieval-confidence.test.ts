// Deterministic unit tests for the read-only retrieval confidence flags.
// No DB, no network, no --test-force-exit.
//
// Run: node --import tsx --test shared/retrieval-confidence.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeRetrievalConfidenceFlags,
  normalizeDocUrl,
  isOwnDomainUrl,
  parseFedChunkCounts,
  type ConfidenceMeasureInput,
} from "./retrieval-confidence.js";

// Build a diag://retrieval-v1 sidecar measure from a docUrl->chunkCount map.
function diagMeasure(docBreakdown: Array<{ docUrl: string; chunkCount: number }>): ConfidenceMeasureInput {
  return {
    quotes: [
      { text: "a real quote", source: "Annual Report", sourceUrl: "https://example.com/ar.pdf" },
      { text: JSON.stringify({ v: 1, chunks: 3, docBreakdown }), source: "retrieval-diagnostic", sourceUrl: "diag://retrieval-v1" },
    ],
  };
}

// ── normalizeDocUrl ──────────────────────────────────────────────────────────
test("normalizeDocUrl strips scheme, leading www, and trailing slash; keeps query", () => {
  assert.equal(normalizeDocUrl("https://www.Example.com/Reports/ar.pdf/"), "example.com/Reports/ar.pdf");
  assert.equal(normalizeDocUrl("http://example.com/x?a=1"), "example.com/x?a=1");
  assert.equal(normalizeDocUrl("example.com"), "example.com");
  assert.equal(normalizeDocUrl(""), "");
  assert.equal(normalizeDocUrl(null), "");
});

// ── isOwnDomainUrl ───────────────────────────────────────────────────────────
test("isOwnDomainUrl matches exact host and subdomains, not third parties", () => {
  assert.equal(isOwnDomainUrl("https://example.com/ar.pdf", "example.com"), true);
  assert.equal(isOwnDomainUrl("https://www.example.com/ar.pdf", "example.com"), true);
  assert.equal(isOwnDomainUrl("https://ir.example.com/ar.pdf", "example.com"), true);
  assert.equal(isOwnDomainUrl("https://reuters.com/x", "example.com"), false);
  assert.equal(isOwnDomainUrl("https://notexample.com/x", "example.com"), false); // not a subdomain
  assert.equal(isOwnDomainUrl("https://example.com/x", ""), false); // no domain → never own
});

// ── parseFedChunkCounts ──────────────────────────────────────────────────────
test("parseFedChunkCounts sums chunkCount across measures by normalised URL", () => {
  const measures = [
    diagMeasure([{ docUrl: "https://example.com/ar.pdf", chunkCount: 2 }, { docUrl: "https://reuters.com/x", chunkCount: 1 }]),
    diagMeasure([{ docUrl: "https://www.example.com/ar.pdf/", chunkCount: 3 }]),
  ];
  const { fedChunksByUrl, hasDiagData } = parseFedChunkCounts(measures);
  assert.equal(hasDiagData, true);
  assert.equal(fedChunksByUrl.get("example.com/ar.pdf"), 5); // 2 + 3, normalised to same key
  assert.equal(fedChunksByUrl.get("reuters.com/x"), 1);
});

test("parseFedChunkCounts reports no diag data when none present", () => {
  const { hasDiagData } = parseFedChunkCounts([{ quotes: [{ text: "real", source: "AR", sourceUrl: "https://example.com/a" }] }]);
  assert.equal(hasDiagData, false);
});

// ── Flag 1: noOwnDocumentFound ───────────────────────────────────────────────
test("flag1 fires: fed docs exist but none on own domain", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [diagMeasure([{ docUrl: "https://reuters.com/x", chunkCount: 4 }])],
  });
  assert.equal(flags.computable, true);
  assert.equal(flags.noOwnDocumentFound, true);
  assert.equal(flags.fedOwnDocCount, 0);
});

test("flag1 does NOT fire when an own-domain doc fed chunks", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [diagMeasure([
      { docUrl: "https://example.com/ar.pdf", chunkCount: 3 },
      { docUrl: "https://reuters.com/x", chunkCount: 4 },
    ])],
  });
  assert.equal(flags.noOwnDocumentFound, false);
  assert.equal(flags.fedOwnDocCount, 1);
});

// ── Flag 2: largestOwnDocumentNotUsed ────────────────────────────────────────
test("flag2 fires: largest own-domain doc fed zero chunks", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [
      { url: "https://example.com/big-ar.pdf", lengthChars: 500000 }, // largest own, NOT fed
      { url: "https://example.com/small.pdf", lengthChars: 10000 },    // smaller own, fed
    ],
    measureScores: [diagMeasure([{ docUrl: "https://example.com/small.pdf", chunkCount: 2 }])],
  });
  assert.equal(flags.largestOwnDocumentNotUsed, true);
  assert.equal(flags.largestOwnDocumentUrl, "https://example.com/big-ar.pdf");
  // an own doc WAS fed, so flag1 is false
  assert.equal(flags.noOwnDocumentFound, false);
});

test("flag2 does NOT fire when the largest own-domain doc was fed", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [
      { url: "https://example.com/big-ar.pdf", lengthChars: 500000 },
      { url: "https://example.com/small.pdf", lengthChars: 10000 },
    ],
    measureScores: [diagMeasure([{ docUrl: "https://example.com/big-ar.pdf", chunkCount: 7 }])],
  });
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

// ── Guards ───────────────────────────────────────────────────────────────────
test("no company domain → not computable, both flags false", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [diagMeasure([{ docUrl: "https://reuters.com/x", chunkCount: 4 }])],
  });
  assert.equal(flags.computable, false);
  assert.equal(flags.noOwnDocumentFound, false);
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

test("no diag data (legacy snapshot) → not computable, both flags false", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [{ quotes: [{ text: "real", source: "AR", sourceUrl: "https://example.com/ar.pdf" }] }],
  });
  assert.equal(flags.computable, false);
  assert.equal(flags.noOwnDocumentFound, false);
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

test("flag2 stays false when no own doc has a known length", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf" }], // no lengthChars
    measureScores: [diagMeasure([{ docUrl: "https://example.com/ar.pdf", chunkCount: 2 }])],
  });
  assert.equal(flags.largestOwnDocumentNotUsed, false);
  assert.equal(flags.ownDocWithLengthCount, 0);
});

// ═══════════════════════════════════════════════════════════════════════════════
// Flag 3: emptyCorpusNoDocuments  +  manifest fallback (no diag sidecar)
// ═══════════════════════════════════════════════════════════════════════════════

// A measure as it appears on an EMPTY-CORPUS result: no diag sidecar, verdict
// "not_assessed", backfilled true (the 565 batch-2270 signature).
function emptyCorpusMeasure(): ConfidenceMeasureInput {
  return { quotes: [], verdict: "not_assessed", backfilled: true };
}

// (a) Regression: the sidecar path is unchanged and flag3 stays false when the
//     corpus is non-empty (something was fed).
test("flag3 sidecar path: emptyCorpusNoDocuments is false when docs were fed (regression)", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [diagMeasure([{ docUrl: "https://example.com/ar.pdf", chunkCount: 3 }])],
  });
  assert.equal(flags.computable, true);
  assert.equal(flags.emptyCorpusNoDocuments, false);
  assert.equal(flags.noOwnDocumentFound, false);
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

// (c) The empty-corpus case: no sidecar, zero corpus docs, corroborated by
//     researchStatus.coverage.retrieved == 0. Flag3 fires and the other two are
//     consistent (noOwn = true because nothing was fed; largestNotUsed = false
//     because there is no own document at all).
test("flag3 manifest fallback: empty corpus via coverage.retrieved==0 → flag3 true, others consistent", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [], // empty corpus
    sourceDocuments: [],
    publicationRecords: [],
    measureScores: [emptyCorpusMeasure(), emptyCorpusMeasure()],
    researchStatus: { coverage: { retrieved: 0 } },
  });
  assert.equal(flags.computable, true);
  assert.equal(flags.emptyCorpusNoDocuments, true);
  assert.equal(flags.noOwnDocumentFound, true);          // empty corpus ⇒ no own doc fed
  assert.equal(flags.largestOwnDocumentNotUsed, false);  // no own doc exists to be "not used"
  assert.equal(flags.fedDocCount, 0);
});

// (c') The empty-corpus case corroborated ONLY by all-backfilled/not_assessed
//      measures (no coverage field present) — e.g. a snapshot lacking researchStatus.
test("flag3 manifest fallback: empty corpus via all-backfilled not_assessed measures", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [],
    measureScores: [emptyCorpusMeasure(), emptyCorpusMeasure(), emptyCorpusMeasure()],
    // no researchStatus at all
  });
  assert.equal(flags.computable, true);
  assert.equal(flags.emptyCorpusNoDocuments, true);
  assert.equal(flags.noOwnDocumentFound, true);
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

// (b) Manifest fallback corpus-doc list: when `documents` is empty but the manifest
//     carries sourceDocuments, those are used as the corpus — so a NON-empty
//     manifest corpus is NOT flagged as empty even with retrieved==0 absent.
test("flag3 manifest fallback: non-empty manifest corpus (no sidecar) is NOT flagged empty", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [],
    sourceDocuments: [{ url: "https://example.com/ar.pdf", lengthChars: 50000 }],
    measureScores: [{ quotes: [{ text: "real", source: "AR", sourceUrl: "https://example.com/ar.pdf" }] }],
    // no diag sidecar, corpus is non-empty, no empty-corpus corroboration
  });
  // Not a confirmed empty corpus AND no sidecar to assess usage flags → not computable.
  assert.equal(flags.computable, false);
  assert.equal(flags.emptyCorpusNoDocuments, false);
  assert.equal(flags.noOwnDocumentFound, false);
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

// (d) Truly-insufficient input: no sidecar, non-empty corpus, no corroboration →
//     computable:false, every boolean false (no false positive).
test("flag3 no sidecar + no empty-corpus corroboration → not computable, all false", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [{ quotes: [{ text: "real", source: "AR", sourceUrl: "https://example.com/ar.pdf" }] }],
  });
  assert.equal(flags.computable, false);
  assert.equal(flags.emptyCorpusNoDocuments, false);
  assert.equal(flags.noOwnDocumentFound, false);
  assert.equal(flags.largestOwnDocumentNotUsed, false);
});

// Guard: coverage.retrieved==0 but corpus docs ARE present (inconsistent) → the
// zero-corpus-docs requirement prevents a false empty-corpus positive.
test("flag3 does not fire when corpus docs exist even if coverage.retrieved==0", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://example.com/ar.pdf", lengthChars: 100000 }],
    measureScores: [{ quotes: [{ text: "real", source: "AR", sourceUrl: "https://example.com/ar.pdf" }] }],
    researchStatus: { coverage: { retrieved: 0 } },
  });
  // Corpus is non-empty → emptyCorpus false. No sidecar → usage flags not assessable.
  assert.equal(flags.emptyCorpusNoDocuments, false);
  assert.equal(flags.computable, false);
});

// No company domain still wins: empty corpus but no domain → not computable.
test("flag3 requires a company domain (no domain → not computable)", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "",
    documents: [],
    measureScores: [emptyCorpusMeasure()],
    researchStatus: { coverage: { retrieved: 0 } },
  });
  assert.equal(flags.computable, false);
  assert.equal(flags.emptyCorpusNoDocuments, false);
});
