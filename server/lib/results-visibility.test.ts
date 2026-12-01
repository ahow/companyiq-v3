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
import { isVisibleResult, selectLatestVisiblePerFramework } from "./results-visibility.js";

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
