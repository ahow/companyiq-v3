import assert from "node:assert/strict";
import test from "node:test";
import { runWithDiagContext } from "./diag-context.js";
import { resolveFailureEventIds } from "./analyzer.js";

/**
 * #93 follow-up — provider_failure_events job_id / batch_id attribution.
 * ──────────────────────────────────────────────────────────────────────────────
 * Wave-1 PR #93 added job_id / batch_id columns to provider_failure_events but the
 * analyzer path left them NULL. This follow-up threads both ids into the failure /
 * fallback event rows written from scoreWithCascade by reading the per-job
 * diagnostic context (AsyncLocalStorage), which the worker (worker.ts) and the
 * child-job runner (job-child.ts) populate once per job claim.
 *
 * resolveFailureEventIds is the single seam that reads that context. These tests
 * exercise it directly (no live LLM, no DB) to lock in two contracts:
 *   1. INSIDE a job context, the originating job_id / batch_id are returned, so a
 *      failure event on the worker path is attributed to its job + batch.
 *   2. OUTSIDE any context (direct callers, harnesses, unit tests) — and when a
 *      context is active but declares no ids — it FAILS OPEN to null, so the row
 *      is written with NULL ids rather than throwing.
 *
 * No hardcoded company names, topics, jurisdictions, or framework ids.
 */

test("resolveFailureEventIds returns null/null outside any diagnostic context", () => {
  const ids = resolveFailureEventIds();
  assert.deepEqual(ids, { jobId: null, batchId: null });
});

test("resolveFailureEventIds reads job_id and batch_id from the active job context", () => {
  const ids = runWithDiagContext(
    { jobId: 4242, batchId: 1307, companyId: 99, frameworkId: 21, stage: "analyze" },
    () => resolveFailureEventIds(),
  );
  assert.deepEqual(ids, { jobId: 4242, batchId: 1307 });
});

test("resolveFailureEventIds fails open to null when the context declares no ids", () => {
  const ids = runWithDiagContext(
    { companyId: 7, stage: "analyze" },
    () => resolveFailureEventIds(),
  );
  assert.deepEqual(ids, { jobId: null, batchId: null });
});

test("resolveFailureEventIds does not leak ids after the context exits", () => {
  runWithDiagContext({ jobId: 1, batchId: 2 }, () => resolveFailureEventIds());
  // Back outside the AsyncLocalStorage scope → no attribution.
  assert.deepEqual(resolveFailureEventIds(), { jobId: null, batchId: null });
});
