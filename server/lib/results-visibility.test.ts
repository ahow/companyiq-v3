/**
 * Tests for the Results display/export visibility filter + latest-per-framework
 * selection (server/lib/results-visibility.ts), which mirrors the SQL predicate in
 * storage.ts visibleAnalysisResultsWhere.
 *
 * Core guarantee (the incident this fixes — cancelled batch 2270 wrote snapshots
 * 864/869 NEWER than the healthy completed snapshot): when a company/framework has
 * a NEWER result from a non-completed (or rejected) batch and an OLDER result from
 * a completed, non-rejected batch, selection returns the OLDER completed one.
 *
 * Run with:  npx tsx --test server/lib/results-visibility.test.ts
 * (No DB, no --test-force-exit.)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { isVisibleResult, selectLatestVisiblePerFramework, isTerminalNonCompletedStatus, RECOVERED_ACCEPTANCE_STATE, isFullUniverseComplete, isPartialBatch, companyResultCounts } from "./results-visibility.js";

const FW = 21;

// Identity-agnostic fixture mirroring the real shape: an OLD snapshot from a
// completed, non-rejected batch, and a NEWER snapshot from a cancelled batch.
const olderCompleted = { id: 862, frameworkId: FW, createdAt: "2026-11-14T04:39:06Z", acceptanceState: "pending", batchStatus: "completed" };
const newerCancelled = { id: 869, frameworkId: FW, createdAt: "2026-11-16T01:31:06Z", acceptanceState: "rejected", batchStatus: "cancelled" };

test("newer result from a non-completed batch is excluded; older completed one is selected", () => {
  const selected = selectLatestVisiblePerFramework([newerCancelled, olderCompleted]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 862, "must pick the OLDER completed snapshot, not the newer cancelled one");
});

test("newer result that is rejected (even if its batch completed) is excluded", () => {
  const newerRejectedButCompletedBatch = { id: 999, frameworkId: FW, createdAt: "2026-11-20T00:00:00Z", acceptanceState: "rejected", batchStatus: "completed" };
  const selected = selectLatestVisiblePerFramework([newerRejectedButCompletedBatch, olderCompleted]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 862, "a rejected row is never selected, even from a completed batch");
});

test("when ALL candidates are hidden, the framework yields no visible result", () => {
  const selected = selectLatestVisiblePerFramework([newerCancelled]);
  assert.equal(selected.length, 0, "a cancelled+rejected-only framework shows nothing rather than a bad snapshot");
});

test("among multiple completed non-rejected snapshots, the newest wins (unchanged behaviour)", () => {
  const older = { id: 100, frameworkId: FW, createdAt: "2026-11-10T00:00:00Z", acceptanceState: "pending", batchStatus: "completed" };
  const newer = { id: 101, frameworkId: FW, createdAt: "2026-11-12T00:00:00Z", acceptanceState: "accepted", batchStatus: "completed" };
  const selected = selectLatestVisiblePerFramework([older, newer]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 101);
});

test("isVisibleResult predicate: only completed batch AND non-rejected row passes", () => {
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchStatus: "completed" }), true);
  assert.equal(isVisibleResult({ acceptanceState: "accepted", batchStatus: "completed" }), true);
  assert.equal(isVisibleResult({ acceptanceState: "rejected", batchStatus: "completed" }), false);
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchStatus: "cancelled" }), false);
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchStatus: "failed" }), false);
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchStatus: null }), false);
});

// ── NULL batch_id semantics ────────────────────────────────────────────────────
// A row NOT tied to any batch (batch_id IS NULL) cannot be a snapshot of a
// non-completed batch, so it stays VISIBLE. This guards the SQL mirror, where a
// bare `batch_id IN (…)` would drop NULL rows because `NULL IN (…)` is UNKNOWN.
test("NULL batch_id row is VISIBLE (not tied to any batch), regardless of batchStatus", () => {
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchId: null, batchStatus: null }), true);
  assert.equal(isVisibleResult({ acceptanceState: "accepted", batchId: null, batchStatus: null }), true);
  // but a NULL-batch row that is itself rejected/recovered is still hidden
  assert.equal(isVisibleResult({ acceptanceState: "rejected", batchId: null, batchStatus: null }), false);
  assert.equal(isVisibleResult({ acceptanceState: RECOVERED_ACCEPTANCE_STATE, batchId: null, batchStatus: null }), false);
});

test("NULL-batch snapshot is selected as latest-visible when newest for its framework", () => {
  const nullBatchNewest = { id: 1001, frameworkId: FW, createdAt: "2026-11-30T00:00:00Z", acceptanceState: "pending", batchId: null, batchStatus: null };
  const selected = selectLatestVisiblePerFramework([olderCompleted, nullBatchNewest]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 1001, "a NULL-batch row must be eligible for selection, not silently dropped");
});

// ── 'recovered' acceptance_state (admin recover-results on a terminal batch) ─────
test("a 'recovered' snapshot is HIDDEN even if its batch shows completed", () => {
  assert.equal(isVisibleResult({ acceptanceState: RECOVERED_ACCEPTANCE_STATE, batchStatus: "completed" }), false);
  assert.equal(isVisibleResult({ acceptanceState: RECOVERED_ACCEPTANCE_STATE, batchStatus: "cancelled" }), false);
});

test("a newer 'recovered' snapshot never masquerades as the latest completed result", () => {
  const newerRecovered = { id: 880, frameworkId: FW, createdAt: "2026-11-25T00:00:00Z", acceptanceState: RECOVERED_ACCEPTANCE_STATE, batchStatus: "cancelled" };
  const selected = selectLatestVisiblePerFramework([newerRecovered, olderCompleted]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].id, 862, "recovered-from-terminal snapshot is excluded; older completed one wins");
});

// ── terminal-status classifier used by recover-results to decide marking ─────────
test("isTerminalNonCompletedStatus: completed=false; cancelled/failed/null=true", () => {
  assert.equal(isTerminalNonCompletedStatus("completed"), false);
  assert.equal(isTerminalNonCompletedStatus("cancelled"), true);
  assert.equal(isTerminalNonCompletedStatus("failed"), true);
  assert.equal(isTerminalNonCompletedStatus(null), true);
  assert.equal(isTerminalNonCompletedStatus(undefined), true);
});

// ── #83 full-universe completeness predicate ─────────────────────────────────────
// A VISIBLE snapshot (completed batch, not rejected) can still be PARTIAL: it must
// not pass as the authoritative full-universe result when its batch had failed jobs
// or did not cover every intended company.

test("failed-job>0 → partial, even when the batch_runs.status was completed", () => {
  const row = { batchId: 2779, failedJobCount: 3, completedCompanyCount: 33, totalCompanyCount: 36 };
  assert.equal(isFullUniverseComplete(row), false);
  assert.equal(isPartialBatch(row), true);
});

test("incomplete coverage (completed < intended total) → partial, even with zero failures", () => {
  const row = { batchId: 2537, failedJobCount: 0, completedCompanyCount: 9, totalCompanyCount: 13 };
  assert.equal(isFullUniverseComplete(row), false);
  assert.equal(isPartialBatch(row), true);
});

test("clean completed batch (0 failed, completed == total) → full universe, not partial", () => {
  const row = { batchId: 2785, failedJobCount: 0, completedCompanyCount: 36, totalCompanyCount: 36 };
  assert.equal(isFullUniverseComplete(row), true);
  assert.equal(isPartialBatch(row), false);
});

test("completed can exceed total (retries/reconcile) → still full, not partial", () => {
  const row = { batchId: 2790, failedJobCount: 0, completedCompanyCount: 37, totalCompanyCount: 36 };
  assert.equal(isFullUniverseComplete(row), true);
});

test("NULL-batch row → treated as complete (not a partial batch), handled without throwing", () => {
  assert.equal(isFullUniverseComplete({ batchId: null, failedJobCount: 0 }), true);
  assert.equal(isPartialBatch({ batchId: null, failedJobCount: 0 }), false);
  // undefined batchId behaves like null
  assert.equal(isFullUniverseComplete({ failedJobCount: 0 }), true);
});

test("unknown total (0/undefined) alone is NOT a shortfall; only failures flag it", () => {
  assert.equal(isFullUniverseComplete({ batchId: 5, failedJobCount: 0, completedCompanyCount: 10, totalCompanyCount: 0 }), true);
  assert.equal(isFullUniverseComplete({ batchId: 5, failedJobCount: 0 }), true);
  assert.equal(isFullUniverseComplete({ batchId: 5, failedJobCount: 2 }), false);
});

// ─── #83/#89 unification — canonical companyResultCounts + counting-aware visibility ──
// These prove the snapshot list routes its visibility/partial flagging through the
// SAME predicate #89 uses for selection, so a CANCELLED batch that produced valid
// company results stays VISIBLE (flagged), while rejected/recovered stay hidden.

test("companyResultCounts: cancelled batch, own job completed, non-empty → COUNTS", () => {
  assert.equal(
    companyResultCounts({ acceptanceState: "pending", batchId: 2760, companyJobStatus: "completed", hasNonEmptyResult: true, batchStatus: "cancelled" }),
    true,
    "a company whose own job completed counts even when the parent batch was cancelled",
  );
});

test("companyResultCounts: cancelled batch, own job failed → does NOT count", () => {
  assert.equal(
    companyResultCounts({ acceptanceState: "pending", batchId: 2760, companyJobStatus: "failed", hasNonEmptyResult: true, batchStatus: "cancelled" }),
    false,
  );
});

test("companyResultCounts: completed batch but own job failed → does NOT count", () => {
  assert.equal(
    companyResultCounts({ acceptanceState: "pending", batchId: 2800, companyJobStatus: "failed", hasNonEmptyResult: true, batchStatus: "completed" }),
    false,
    "the parent batch completing does not rescue a company whose own job failed",
  );
});

test("companyResultCounts: rejected / recovered never count even with a completed own job", () => {
  assert.equal(companyResultCounts({ acceptanceState: "rejected", batchId: 2760, companyJobStatus: "completed", hasNonEmptyResult: true }), false);
  assert.equal(companyResultCounts({ acceptanceState: "recovered", batchId: 2760, companyJobStatus: "completed", hasNonEmptyResult: true }), false);
});

test("companyResultCounts: explicitly empty result never counts", () => {
  assert.equal(companyResultCounts({ acceptanceState: "pending", batchId: 2760, companyJobStatus: "completed", hasNonEmptyResult: false }), false);
});

test("companyResultCounts: NULL-batch (manual/legacy) snapshot counts", () => {
  assert.equal(companyResultCounts({ acceptanceState: "pending", batchId: null, hasNonEmptyResult: true }), true);
});

test("isVisibleResult: cancelled batch WITH a counting company → VISIBLE (then flagged)", () => {
  assert.equal(
    isVisibleResult({ acceptanceState: "pending", batchId: 2760, batchStatus: "cancelled", hasCountingCompany: true }),
    true,
    "cancelled batch with valid company results stays in the list",
  );
});

test("isVisibleResult: cancelled batch with NO counting company → hidden", () => {
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchId: 2760, batchStatus: "cancelled", hasCountingCompany: false }), false);
  // null/undefined hasCountingCompany preserves the prior batch-completed-only behaviour
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchId: 2760, batchStatus: "cancelled" }), false);
});

test("isVisibleResult: rejected/recovered hidden regardless of counting company", () => {
  assert.equal(isVisibleResult({ acceptanceState: "rejected", batchId: 2760, batchStatus: "cancelled", hasCountingCompany: true }), false);
  assert.equal(isVisibleResult({ acceptanceState: "recovered", batchId: 2760, batchStatus: "cancelled", hasCountingCompany: true }), false);
});

test("cancelled batch with valid results is VISIBLE but NOT full-universe-complete (flagged PARTIAL)", () => {
  // visible via the counting company…
  assert.equal(isVisibleResult({ acceptanceState: "pending", batchId: 2760, batchStatus: "cancelled", hasCountingCompany: true }), true);
  // …but excluded from the authoritative full-universe selection, so it is flagged PARTIAL.
  assert.equal(isFullUniverseComplete({ batchId: 2760, batchStatus: "cancelled", failedJobCount: 0, completedCompanyCount: 49, totalCompanyCount: 49 }), false);
  assert.equal(isPartialBatch({ batchId: 2760, batchStatus: "cancelled", failedJobCount: 0, completedCompanyCount: 49, totalCompanyCount: 49 }), true);
});
