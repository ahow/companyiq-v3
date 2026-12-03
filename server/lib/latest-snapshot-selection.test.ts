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

// ─── #89 OPTION (a) — framework-scoped per-company-latest selection ──────────────
// Models the exact membership set the new GET /frameworks/:id/results endpoint
// feeds through selectLatestSelectablePerCompany (via storage
// .getLatestSelectableSnapshotPerCompany): one framework, several companies spread
// across completed / rejected / non-completed / partial-batch snapshots. Asserts
// exactly one latest-VALID row per company and that every ineligible membership is
// excluded.
test("framework-scoped #89(a): picks latest valid per company; excludes rejected / non-completed / partial-batch", () => {
  // Clean full batch (older) — baseline good result for companies 1..4.
  const full = { batchId: 3000, acceptanceState: "pending", createdAt: "2026-11-10", batchStatus: "completed", totalJobs: 4, completedJobs: 4, failedJobs: 0, companyJobStatus: "completed" };
  // A NEWER rejected snapshot for company 1 — must NOT win (rejected overrides).
  const rejectedNewer = { resultId: 4101, batchId: 3001, acceptanceState: "rejected", createdAt: "2026-11-20", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0, companyJobStatus: "completed" };
  // A NEWER running (non-completed) snapshot for company 2 with NO per-company job
  // record → falls back to the batch-level genuine-completion guard, which a
  // 'running' batch fails → must NOT win.
  const runningNewer = { resultId: 4102, batchId: 3002, acceptanceState: "pending", createdAt: "2026-11-21", batchStatus: "running", totalJobs: 10, completedJobs: 6, failedJobs: 0 };
  // A NEWER PARTIAL batch (status=completed, 2/5) touching companies 3 & 4:
  //   company 3's own job completed → it SHOULD win the partial (newer);
  //   company 4's own job failed    → it must keep its clean full result.
  const partialNewer = { batchId: 3003, acceptanceState: "pending", createdAt: "2026-11-22", batchStatus: "completed", totalJobs: 5, completedJobs: 2, failedJobs: 3 };

  const rows: SnapshotMembership[] = [
    { companyId: 1, resultId: 4000, ...full },
    { companyId: 2, resultId: 4000, ...full },
    { companyId: 3, resultId: 4000, ...full },
    { companyId: 4, resultId: 4000, ...full },
    { companyId: 1, ...rejectedNewer },
    { companyId: 2, ...runningNewer },
    { companyId: 3, resultId: 4103, ...partialNewer, companyJobStatus: "completed" },
    { companyId: 4, resultId: 4103, ...partialNewer, companyJobStatus: "failed" },
  ];

  const sel = selectLatestSelectablePerCompany(rows);
  assert.equal(sel.size, 4, "one row per company");
  assert.equal(sel.get(1)!.resultId, 4000, "company 1 keeps clean full result (newer one was rejected)");
  assert.equal(sel.get(2)!.resultId, 4000, "company 2 keeps clean full result (newer one was still running)");
  assert.equal(sel.get(3)!.resultId, 4103, "company 3 surfaces the newer partial (its own job completed)");
  assert.equal(sel.get(4)!.resultId, 4000, "company 4 keeps clean full result (its partial job failed)");
});

test("framework-scoped #89(a): a company with ONLY rejected/non-completed memberships is excluded entirely", () => {
  const rows: SnapshotMembership[] = [
    // company 5: only a rejected snapshot — no valid latest at all.
    { companyId: 5, resultId: 4200, batchId: 3100, acceptanceState: "rejected", createdAt: "2026-11-15", batchStatus: "completed", totalJobs: 1, completedJobs: 1, failedJobs: 0, companyJobStatus: "completed" },
    // company 6: only a partial-batch membership whose own job failed — excluded.
    { companyId: 6, resultId: 4201, batchId: 3101, acceptanceState: "pending", createdAt: "2026-11-16", batchStatus: "completed", totalJobs: 5, completedJobs: 2, failedJobs: 3, companyJobStatus: "failed" },
    // company 7: a clean, completed, null-batch (manual) snapshot — selectable.
    { companyId: 7, resultId: 4202, batchId: null, acceptanceState: "pending", createdAt: "2026-11-17" },
  ];
  const sel = selectLatestSelectablePerCompany(rows);
  assert.equal(sel.has(5), false, "company 5 excluded (only rejected)");
  assert.equal(sel.has(6), false, "company 6 excluded (own job failed in partial batch)");
  assert.equal(sel.get(7)!.resultId, 4202, "company 7 included (clean manual snapshot)");
  assert.equal(sel.size, 1);
});
