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

test("isSelectableSnapshot: partial-batch snapshot is not selectable", () => {
  assert.equal(
    isSelectableSnapshot({ resultId: 863, batchId: 2537, acceptanceState: "pending", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 13, completedJobs: 9, failedJobs: 4 }),
    false,
  );
});

test("isSelectableSnapshot: null-batch (legacy/manual) snapshot stays selectable", () => {
  assert.equal(
    isSelectableSnapshot({ resultId: 5, batchId: null, acceptanceState: "pending", createdAt: "2026-01-01" }),
    true,
  );
});

test("selectLatestSelectablePerCompany: fw21 shape — partial 2537 never shadows full 2538", () => {
  // Snapshot 862 (batch 2538, complete, 2026-11-14) contains companies 1..3.
  // Snapshot 863 (batch 2537, PARTIAL, newer 2026-11-15) contains companies 1,2.
  const full = { resultId: 862, batchId: 2538, acceptanceState: "pending", createdAt: "2026-11-14", batchStatus: "completed", totalJobs: 2339, completedJobs: 2339, failedJobs: 0 };
  const partial = { resultId: 863, batchId: 2537, acceptanceState: "pending", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 13, completedJobs: 9, failedJobs: 4 };
  const rows: SnapshotMembership[] = [
    { companyId: 1, ...full }, { companyId: 2, ...full }, { companyId: 3, ...full },
    { companyId: 1, ...partial }, { companyId: 2, ...partial },
  ];
  const sel = selectLatestSelectablePerCompany(rows);
  // Even though the partial snapshot is newer, every company resolves to the full one.
  assert.equal(sel.get(1)!.resultId, 862);
  assert.equal(sel.get(2)!.resultId, 862);
  assert.equal(sel.get(3)!.resultId, 862);
  assert.equal(sel.size, 3);
});

test("selectLatestSelectablePerCompany: newest ELIGIBLE wins among complete snapshots", () => {
  const older = { resultId: 10, batchId: 100, acceptanceState: "pending", createdAt: "2026-01-01", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0 };
  const newer = { resultId: 11, batchId: 101, acceptanceState: "pending", createdAt: "2026-02-01", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0 };
  const rows: SnapshotMembership[] = [{ companyId: 7, ...older }, { companyId: 7, ...newer }];
  assert.equal(selectLatestSelectablePerCompany(rows).get(7)!.resultId, 11);
});
