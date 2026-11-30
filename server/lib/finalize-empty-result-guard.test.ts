/**
 * Regression lock for the "completed analysis job with no stored result" bug.
 * ──────────────────────────────────────────────────────────────────────────────
 * Bug (prod seed: MICHELIN / company 145, cancelled batch 2763, framework 26):
 *   a job was recorded `status='completed'` while NO result was stored for it —
 *   no `measure_scores` rows for the (company, framework, batch) and no
 *   per-company snapshot. Several hundred historical production jobs share the
 *   signature.
 *
 * Root cause (server/lib/pipeline.ts, runAnalyzePhase):
 *   the per-measure `scoreRows` set is persisted via the framework-scoped
 *   `storage.replaceMeasureScoresFenced(ownership, company, framework, scoreRows)`,
 *   which DELETEs the company's existing rows for that framework and then inserts
 *   `scoreRows` — but `if (scores.length > 0)` means an EMPTY set deletes and
 *   inserts nothing while still returning `true`. The code then fell through to
 *   mark the company/job `completed`. So a scored run that produced zero rows
 *   both (a) wiped any prior good result and (b) completed the job with nothing
 *   stored. A genuinely scored run NEVER has zero rows — even an evidence-backed
 *   0% company yields a full set of "No"-verdict rows — so an empty set on the
 *   normal completion path is always a defective finalisation.
 *
 * Fix: `shouldRefuseEmptyFinalize(scoreRowCount, aborted)` gates the persist/
 *   finalise step. When it returns true the pipeline writes NOTHING (prior
 *   result preserved) and returns null, which runAnalysisPipeline maps to a
 *   non-success ("Analysis produced no results", failureType 'scoring_error'),
 *   so the worker retries/fails the job instead of completing it with no result.
 *   The operator abort-flush path (analysis.aborted) is exempt — it is a
 *   deliberate partial-finalisation that persists whatever partial scores exist.
 *
 * These tests exercise the REAL exported guard. No hardcoded company names,
 * frameworks, or jurisdictions.
 *
 * Run: DATABASE_URL="postgres://x:x@localhost:5432/x" node --import tsx --test server/lib/finalize-empty-result-guard.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import { shouldRefuseEmptyFinalize } from "./pipeline.js";

test("REFUSES finalisation when a non-aborted scored run produced zero score rows (the bug)", () => {
  // This is exactly the MICHELIN-type case: scoring produced nothing, batch not
  // an operator abort. Must refuse so the job is NOT completed with no result.
  assert.equal(shouldRefuseEmptyFinalize(0, false), true);
});

test("ALLOWS finalisation when a scored run produced at least one row", () => {
  // A full framework (~36 measures) or even a single scored measure is a real
  // result — including an all-"No", evidence-backed 0% company (still ~36 rows).
  assert.equal(shouldRefuseEmptyFinalize(36, false), false);
  assert.equal(shouldRefuseEmptyFinalize(1, false), false);
});

test("EXEMPTS the operator abort-flush path even with zero rows", () => {
  // A deliberate job-abort flushes whatever partial scores exist and marks the
  // company 'partial'; it owns that semantics and must not be hijacked by the
  // empty-result guard. (With >0 rows an aborted run is likewise allowed.)
  assert.equal(shouldRefuseEmptyFinalize(0, true), false);
  assert.equal(shouldRefuseEmptyFinalize(5, true), false);
});

test("decision depends ONLY on (rowCount===0 && !aborted) — full truth table", () => {
  const cases: Array<{ rows: number; aborted: boolean; refuse: boolean }> = [
    { rows: 0, aborted: false, refuse: true },  // bug case → refuse
    { rows: 0, aborted: true, refuse: false },  // abort-flush exempt
    { rows: 1, aborted: false, refuse: false }, // real result
    { rows: 1, aborted: true, refuse: false },  // aborted w/ partial rows
    { rows: 36, aborted: false, refuse: false },
    { rows: 36, aborted: true, refuse: false },
  ];
  for (const c of cases) {
    assert.equal(
      shouldRefuseEmptyFinalize(c.rows, c.aborted),
      c.refuse,
      `rows=${c.rows} aborted=${c.aborted} should ${c.refuse ? "REFUSE" : "ALLOW"}`,
    );
  }
});
