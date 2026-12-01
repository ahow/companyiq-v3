// R4 (empty-corpus signal) — non-BM25 "backfill" path unit tests.
//
// The BM25 path (buildEvidencePacksForCategory) already emits sentinel packs with
// passageDiagnostics.emptyCorpus=true on a zero-chunk corpus — covered by
// passage-retrieval-empty-corpus.test.ts. But when BM25 retrieval is disabled
// (settings.useBm25Retrieval === false) the analyzer builds one pack per measure
// directly from a slice of the combined corpus, OUTSIDE buildEvidencePacksForCategory.
// That backfill path historically carried NO passageDiagnostics, so an effectively
// empty corpus reaching scoring through it left the run-level R4 accumulator at zero
// empty packs and analysis.emptyCorpus.isEmpty wrongly false — the loud signal and the
// zero-corpus auto-rerun never fired.
//
// buildNonBm25EvidencePacks now mirrors the sentinel contract. These tests exercise it
// directly and also replay the analyzer's run-level tally (analyzer.ts ~L3245-3254 +
// ~L4856-4860) to prove analysis.emptyCorpus.isEmpty flips to true.
//
// Run (DATABASE_URL must be set — passage-retrieval.ts transitively imports the db
// client at module load, same as passage-retrieval.test.ts):
//   DATABASE_URL=postgres://x:x@localhost:5432/x \
//     npx tsx --test server/lib/r4-backfill-empty-corpus.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNonBm25EvidencePacks } from "./passage-retrieval.js";

// The backfill path reads only `measureId` off each measure.
const MEASURES = [{ measureId: "m1" }, { measureId: "m2" }, { measureId: "m3" }];

// Replays the analyzer's run-level accumulator + final signal build so the tests prove
// the end-to-end effect, not just the pack-level marker. Mirrors analyzer.ts tally
// (L3245-3254) and analysis.emptyCorpus construction (L4856-4860).
function runLevelSignal(
  packs: Array<{ passageDiagnostics?: { emptyCorpus?: boolean; emptyCorpusReason?: string } }>,
  loudEmptyCorpusEnabled: boolean,
): { isEmpty: boolean; reason: string } | undefined {
  if (!loudEmptyCorpusEnabled) return undefined;
  let r4TotalPacks = 0;
  let r4EmptyCorpusPacks = 0;
  let r4EmptyCorpusReason = "";
  for (const ep of packs) {
    r4TotalPacks++;
    const pd: any = (ep as any).passageDiagnostics;
    if (pd?.emptyCorpus === true) {
      r4EmptyCorpusPacks++;
      if (!r4EmptyCorpusReason) r4EmptyCorpusReason = pd.emptyCorpusReason || "empty_corpus";
    }
  }
  if (r4TotalPacks === 0) return undefined;
  const isEmpty = r4EmptyCorpusPacks === r4TotalPacks;
  return { isEmpty, reason: isEmpty ? r4EmptyCorpusReason || "empty_corpus" : "corpus_non_empty" };
}

test("R4 backfill: empty corpus via non-BM25 path flags every pack + run-level isEmpty", () => {
  const prev = process.env.LOUD_EMPTY_CORPUS;
  delete process.env.LOUD_EMPTY_CORPUS; // default-on
  try {
    const loud = process.env.LOUD_EMPTY_CORPUS !== "false";
    const packs = buildNonBm25EvidencePacks(MEASURES, "", ["governance", "risk"], loud);
    assert.equal(packs.length, 3);
    for (const p of packs) {
      assert.ok(p.passageDiagnostics, "passageDiagnostics present on backfill sentinel");
      assert.equal(p.passageDiagnostics!.emptyCorpus, true);
      assert.equal(p.passageDiagnostics!.emptyCorpusReason, "no_corpus_text");
      assert.equal(p.text, ""); // empty slice
    }
    const sig = runLevelSignal(packs, loud);
    assert.ok(sig, "run-level signal built");
    assert.equal(sig!.isEmpty, true, "analysis.emptyCorpus.isEmpty is true");
    assert.equal(sig!.reason, "no_corpus_text");
  } finally {
    if (prev === undefined) delete process.env.LOUD_EMPTY_CORPUS;
    else process.env.LOUD_EMPTY_CORPUS = prev;
  }
});

test("R4 backfill: whitespace-only corpus is still flagged empty (no_corpus_text)", () => {
  const prev = process.env.LOUD_EMPTY_CORPUS;
  delete process.env.LOUD_EMPTY_CORPUS;
  try {
    const loud = process.env.LOUD_EMPTY_CORPUS !== "false";
    const packs = buildNonBm25EvidencePacks(MEASURES, "   \n\t  ", ["risk"], loud);
    for (const p of packs) {
      assert.ok(p.passageDiagnostics);
      assert.equal(p.passageDiagnostics!.emptyCorpus, true);
      assert.equal(p.passageDiagnostics!.emptyCorpusReason, "no_corpus_text");
    }
    assert.equal(runLevelSignal(packs, loud)!.isEmpty, true);
  } finally {
    if (prev === undefined) delete process.env.LOUD_EMPTY_CORPUS;
    else process.env.LOUD_EMPTY_CORPUS = prev;
  }
});

test("R4 backfill: non-empty corpus through the same path does NOT set the signal", () => {
  const prev = process.env.LOUD_EMPTY_CORPUS;
  delete process.env.LOUD_EMPTY_CORPUS; // default-on, but corpus is real
  try {
    const loud = process.env.LOUD_EMPTY_CORPUS !== "false";
    const text =
      "The board governance committee oversees enterprise risk management across the group. " +
      "Our risk appetite and governance policies are reviewed annually by the audit committee.";
    const packs = buildNonBm25EvidencePacks(MEASURES, text, ["governance", "risk"], loud);
    assert.equal(packs.length, 3);
    for (const p of packs) {
      assert.equal(p.passageDiagnostics, undefined, "no emptyCorpus marker on a real corpus");
      assert.ok(p.text.length > 0, "pack carries the full-text slice");
    }
    const sig = runLevelSignal(packs, loud);
    assert.ok(sig, "run-level signal built (packs were tallied)");
    assert.equal(sig!.isEmpty, false, "isEmpty false for a non-empty corpus");
    assert.equal(sig!.reason, "corpus_non_empty");
  } finally {
    if (prev === undefined) delete process.env.LOUD_EMPTY_CORPUS;
    else process.env.LOUD_EMPTY_CORPUS = prev;
  }
});

test("R4 backfill: clean no-op when LOUD_EMPTY_CORPUS=false (no passageDiagnostics)", () => {
  const prev = process.env.LOUD_EMPTY_CORPUS;
  process.env.LOUD_EMPTY_CORPUS = "false";
  try {
    const loud = process.env.LOUD_EMPTY_CORPUS !== "false";
    assert.equal(loud, false);
    const packs = buildNonBm25EvidencePacks(MEASURES, "", ["risk"], loud);
    assert.equal(packs.length, 3);
    for (const p of packs) {
      assert.equal(p.passageDiagnostics, undefined, "flag off: packs built exactly as before");
    }
    // Flag off → no run-level signal at all (matches analyzer gating).
    assert.equal(runLevelSignal(packs, loud), undefined);
  } finally {
    if (prev === undefined) delete process.env.LOUD_EMPTY_CORPUS;
    else process.env.LOUD_EMPTY_CORPUS = prev;
  }
});
