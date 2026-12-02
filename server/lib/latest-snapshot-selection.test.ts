import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isGenuinelyCompleteBatch,
  isSelectableSnapshot,
  selectLatestSelectablePerCompany,
  type SnapshotMembership,
} from "./latest-snapshot-selection.js";

test("isGenuinelyCompleteBatch: full completion passes", () => {
  assert.equal(
    isGenuinelyCompleteBatch({ batchStatus: "completed", totalJobs: 2339, completedJobs: 2339, failedJobs: 0 }),
    true,
  );
});

test("isGenuinelyCompleteBatch: partial re-run (batch 2537 shape) fails even with status=completed", () => {
  // batch 2537: status='completed' but 9/13 with 4 failed.
  assert.equal(
    isGenuinelyCompleteBatch({ batchStatus: "completed", totalJobs: 13, completedJobs: 9, failedJobs: 4 }),
    false,
  );
});

test("isGenuinelyCompleteBatch: non-completed status fails", () => {
  assert.equal(
    isGenuinelyCompleteBatch({ batchStatus: "cancelled", totalJobs: 2343, completedJobs: 564, failedJobs: 466 }),
    false,
  );
  assert.equal(isGenuinelyCompleteBatch({ batchStatus: "running", totalJobs: 5, completedJobs: 5, failedJobs: 0 }), false);
});

test("isGenuinelyCompleteBatch: zero-job batch is not complete", () => {
  assert.equal(isGenuinelyCompleteBatch({ batchStatus: "completed", totalJobs: 0, completedJobs: 0, failedJobs: 0 }), false);
});

test("isSelectableSnapshot: rejected/recovered are never selectable", () => {
  const base = { resultId: 1, batchId: 2538, createdAt: "2026-11-14", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0 };
  assert.equal(isSelectableSnapshot({ ...base, acceptanceState: "rejected" }), false);
  assert.equal(isSelectableSnapshot({ ...base, acceptanceState: "recovered" }), false);
  assert.equal(isSelectableSnapshot({ ...base, acceptanceState: "pending" }), true);
});

test("isSelectableSnapshot: #89 per-company — company's own completed job IS selectable even when sibling jobs failed", () => {
  // Batch 2537: status='completed' but 9/13 with 4 failed. A company whose OWN
  // job completed must be selectable regardless of the sibling failures.
  assert.equal(
    isSelectableSnapshot({ resultId: 863, batchId: 2537, acceptanceState: "pending", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 13, completedJobs: 9, failedJobs: 4, companyJobStatus: "completed" }),
    true,
  );
});

test("isSelectableSnapshot: #89 per-company — company's own failed/cancelled job is never selectable (even if the batch overall completed)", () => {
  const base = { resultId: 900, batchId: 2600, acceptanceState: "pending", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 2339, completedJobs: 2339, failedJobs: 0 };
  assert.equal(isSelectableSnapshot({ ...base, companyJobStatus: "failed" }), false);
  assert.equal(isSelectableSnapshot({ ...base, companyJobStatus: "cancelled" }), false);
  assert.equal(isSelectableSnapshot({ ...base, companyJobStatus: "completed" }), true);
});

test("isSelectableSnapshot: #89 per-company — rejected/recovered still override a completed job", () => {
  const base = { resultId: 901, batchId: 2601, createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0, companyJobStatus: "completed" };
  assert.equal(isSelectableSnapshot({ ...base, acceptanceState: "rejected" }), false);
  assert.equal(isSelectableSnapshot({ ...base, acceptanceState: "recovered" }), false);
});

test("isSelectableSnapshot: legacy fallback — batch-tied row with NO per-company job record falls back to batch-level genuine completion", () => {
  // No companyJobStatus → fall back to isGenuinelyCompleteBatch.
  // Partial batch (2537 shape) → not selectable.
  assert.equal(
    isSelectableSnapshot({ resultId: 863, batchId: 2537, acceptanceState: "pending", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 13, completedJobs: 9, failedJobs: 4 }),
    false,
  );
  // Genuinely-complete batch → selectable.
  assert.equal(
    isSelectableSnapshot({ resultId: 862, batchId: 2538, acceptanceState: "pending", createdAt: "2026-11-14", batchStatus: "completed", totalJobs: 2339, completedJobs: 2339, failedJobs: 0 }),
    true,
  );
});

test("isSelectableSnapshot: null-batch (legacy/manual) snapshot stays selectable", () => {
  assert.equal(
    isSelectableSnapshot({ resultId: 5, batchId: null, acceptanceState: "pending", createdAt: "2026-01-01" }),
    true,
  );
});

test("selectLatestSelectablePerCompany: fw21 shape — #89 per-company — 2537's completed companies surface; its failed company keeps 2538; invariant holds", () => {
  // Snapshot 862 (batch 2538, complete, 2026-11-14) contains companies 1..3.
  // Snapshot 863 (batch 2537, PARTIAL, newer 2026-11-15) contains companies 1,2,3
  // where 1 & 2 completed and 3 FAILED in the 2537 re-run.
  const full = { resultId: 862, batchId: 2538, acceptanceState: "pending", createdAt: "2026-11-14", batchStatus: "completed", totalJobs: 2339, completedJobs: 2339, failedJobs: 0, companyJobStatus: "completed" };
  const partialBatch = { resultId: 863, batchId: 2537, acceptanceState: "pending", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 13, completedJobs: 9, failedJobs: 4 };
  const rows: SnapshotMembership[] = [
    { companyId: 1, ...full }, { companyId: 2, ...full }, { companyId: 3, ...full },
    // In 2537, companies 1 & 2 completed, company 3 failed.
    { companyId: 1, ...partialBatch, companyJobStatus: "completed" },
    { companyId: 2, ...partialBatch, companyJobStatus: "completed" },
    { companyId: 3, ...partialBatch, companyJobStatus: "failed" },
  ];
  const sel = selectLatestSelectablePerCompany(rows);
  // Companies 1 & 2 completed in the NEWER 2537 → they now surface 863.
  assert.equal(sel.get(1)!.resultId, 863);
  assert.equal(sel.get(2)!.resultId, 863);
  // Company 3's 2537 job FAILED → its newer membership is ignored; keeps clean 2538.
  assert.equal(sel.get(3)!.resultId, 862);
  assert.equal(sel.size, 3);
});

test("selectLatestSelectablePerCompany: per-company — a company whose only (newest) membership failed falls back to its older completed one", () => {
  const older = { resultId: 20, batchId: 200, acceptanceState: "pending", createdAt: "2026-01-01", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0, companyJobStatus: "completed" };
  const newerFailed = { resultId: 21, batchId: 201, acceptanceState: "pending", createdAt: "2026-02-01", batchStatus: "completed", totalJobs: 5, completedJobs: 3, failedJobs: 2, companyJobStatus: "failed" };
  const rows: SnapshotMembership[] = [{ companyId: 9, ...older }, { companyId: 9, ...newerFailed }];
  assert.equal(selectLatestSelectablePerCompany(rows).get(9)!.resultId, 20);
});

test("selectLatestSelectablePerCompany: newest ELIGIBLE wins among complete snapshots", () => {
  const older = { resultId: 10, batchId: 100, acceptanceState: "pending", createdAt: "2026-01-01", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0 };
  const newer = { resultId: 11, batchId: 101, acceptanceState: "pending", createdAt: "2026-02-01", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0 };
  const rows: SnapshotMembership[] = [{ companyId: 7, ...older }, { companyId: 7, ...newer }];
  assert.equal(selectLatestSelectablePerCompany(rows).get(7)!.resultId, 11);
});
