// Unit tests for the markBatchSnapshotSaved conditional-write guard.
//
// Bug (observed on batch 2272): snapshot_saved was flipped TRUE even when NO
// analysis_results row was written for the batch (saveAnalysisResultsForBatch
// drops jobs with no score, so a batch that finalises with zero scored jobs
// writes no row). The fix makes markBatchSnapshotSaved a conditional UPDATE that
// only flips snapshot_saved=TRUE when an analysis_results row exists for the
// batch, and returns whether it flipped.
//
// This imports storage.ts via the same seam/env pattern as
// attribution-fail-open.test.ts: a dummy DATABASE_URL (no real DB connection is
// ever made — the db.execute is replaced by an injected fake), then a dynamic
// import. The fake executor models Postgres' behaviour: the conditional UPDATE
// affects 1 row when a result row exists, 0 rows otherwise.
//
// Run: node --import tsx --test server/lib/snapshot-saved-guard.test.ts

process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://x";

import { test } from "node:test";
import assert from "node:assert/strict";

const { markBatchSnapshotSaved } = await import("../storage.js");

// A fake executor that models the conditional UPDATE's EXISTS clause: it reports
// how many rows the UPDATE affected, driven by whether the batch has a result
// row. (1 affected row → flipped; 0 → not flipped.)
function fakeExecute(hasResultRow: boolean) {
  let calls = 0;
  const execute = async (_query: any) => {
    calls += 1;
    return { rowCount: hasResultRow ? 1 : 0 };
  };
  return { execute, calls: () => calls };
}

test("markBatchSnapshotSaved: batch with ZERO analysis_results rows → snapshot_saved stays FALSE (returns false)", async () => {
  // Silence the expected warn so test output stays clean.
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const fake = fakeExecute(false); // no result row → UPDATE matches 0 rows
    const flipped = await markBatchSnapshotSaved(2272, { execute: fake.execute });
    assert.equal(flipped, false, "snapshot_saved must NOT flip when no result row exists");
    assert.equal(fake.calls(), 1, "the conditional UPDATE should still be attempted once");
  } finally {
    console.warn = origWarn;
  }
});

test("markBatchSnapshotSaved: batch with at least one analysis_results row → snapshot_saved becomes TRUE (returns true)", async () => {
  const fake = fakeExecute(true); // a result row exists → UPDATE matches 1 row
  const flipped = await markBatchSnapshotSaved(2273, { execute: fake.execute });
  assert.equal(flipped, true, "snapshot_saved must flip when a result row exists");
  assert.equal(fake.calls(), 1, "the conditional UPDATE should run exactly once");
});

test("markBatchSnapshotSaved: tolerates a nullish rowCount → treated as not flipped", async () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const flipped = await markBatchSnapshotSaved(9999, { execute: async () => ({}) });
    assert.equal(flipped, false, "missing rowCount must be treated as 0 (not flipped)");
  } finally {
    console.warn = origWarn;
  }
});
