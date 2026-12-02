/**
 * #83 / #89 — Canonical "latest VISIBLE snapshot per company" selection.
 *
 * PROBLEM (observed on framework 21):
 *   The per-company "latest" snapshot selection ordered snapshots by created_at
 *   and excluded only acceptance_state ∈ {rejected, recovered}. That is NOT
 *   enough: a batch can carry batch_runs.status = 'completed' while only a
 *   SUBSET of its jobs actually completed (a partial re-run). Batch 2537 is the
 *   canonical example — status='completed' but completed_jobs=9 / total_jobs=13
 *   with failed_jobs=4. Its snapshot (analysis_results id 863) holds only 9
 *   companies yet is NEWER than the last healthy full snapshot (id 862, batch
 *   2538, 2339/2339 complete).
 *
 * FIX — OPTION (b), PER-COMPANY completion (Andy's decision):
 *   Selectability is decided PER COMPANY, not per whole batch. An individual
 *   company's snapshot may be selected as that company's visible "latest" only
 *   when ALL of:
 *     (a) acceptance_state ∉ {rejected, recovered}; AND
 *     (b) that company's OWN analysis job completed — companyJobStatus ===
 *         'completed' (NOT 'failed'/'cancelled') — regardless of whether sibling
 *         jobs in the same batch failed; OR the row is not tied to any batch
 *         (batchId == null — legacy/manual snapshots are kept visible).
 *     Fallback: for a legacy batch-tied row that carries no per-company job
 *     record (companyJobStatus == null/undefined), fall back to the batch-level
 *     genuine-completion check (isGenuinelyCompleteBatch) so pre-analysis_jobs
 *     data is not silently hidden.
 *
 *   Among the eligible snapshots that contain a company, the newest created_at
 *   wins. Ineligible memberships can never be selected even when newer.
 *
 *   INVARIANT preserved: a partial batch never wins a framework WHOLESALE —
 *   because selection is per company, a partial re-run's snapshot is selectable
 *   only for the companies whose own job completed and that it actually contains;
 *   companies not in it (or whose job failed/cancelled) are unaffected. So e.g.
 *   batch 2537's 9 genuinely-completed companies become selectable (and, being
 *   newer, win over 2538 for those 9), while its 4 failed company jobs stay
 *   excluded and every other fw21 company keeps its clean 2538 result.
 *
 * This module is the pure, identity-agnostic source of truth so the rule is
 * independently testable and every caller that selects "the latest snapshot per
 * company" applies exactly the same predicate. It branches only on
 * acceptance/job-completion state — never on any framework/company/topic id.
 */

/** acceptance_state values that hide a snapshot from display/export. */
export const HIDDEN_ACCEPTANCE_STATES = ["rejected", "recovered"] as const;

/** A snapshot (analysis_results) row joined to its batch's completion counters. */
export interface SnapshotBatchRow {
  /** analysis_results.id */
  resultId: number;
  /** analysis_results.batch_id (null when not tied to any batch) */
  batchId: number | null;
  /** analysis_results.acceptance_state */
  acceptanceState?: string | null;
  /** analysis_results.created_at */
  createdAt: Date | string;
  /** batch_runs.status (null when no batch) */
  batchStatus?: string | null;
  /** batch_runs.total_jobs (null when no batch) */
  totalJobs?: number | null;
  /** batch_runs.completed_jobs (null when no batch) */
  completedJobs?: number | null;
  /** batch_runs.failed_jobs (null when no batch) */
  failedJobs?: number | null;
  /**
   * #89 — this company's OWN per-company job status for this batch
   * (analysis_jobs.status ∈ {completed, failed, cancelled}). null/undefined when
   * the row is not tied to a batch, or for legacy batches that predate the
   * per-company analysis_jobs ledger. Drives OPTION (b) per-company selection.
   */
  companyJobStatus?: string | null;
}

/**
 * True when a batch genuinely finished every job it was supposed to run —
 * NOT merely that batch_runs.status says 'completed'. A partial re-run
 * (completed_jobs < total_jobs, or failed_jobs > 0) returns false here even
 * though its status column reads 'completed'.
 */
export function isGenuinelyCompleteBatch(row: {
  batchStatus?: string | null;
  totalJobs?: number | null;
  completedJobs?: number | null;
  failedJobs?: number | null;
}): boolean {
  if (row.batchStatus !== "completed") return false;
  if ((row.failedJobs ?? 0) > 0) return false;
  const total = row.totalJobs ?? 0;
  const completed = row.completedJobs ?? 0;
  // A zero-job batch is degenerate; require at least one completed job that
  // equals the total.
  if (total <= 0) return false;
  return completed === total;
}

/** per-company analysis_jobs.status that counts as a genuine completion. */
const COMPLETED_JOB_STATUS = "completed";

/**
 * #89 — OPTION (b) PER-COMPANY selectability. True when THIS company's snapshot
 * membership may be surfaced as its visible "latest":
 *   acceptance_state ∉ {rejected, recovered}, AND
 *   (not tied to any batch) OR
 *   (this company's OWN job completed — companyJobStatus === 'completed'), OR
 *   (legacy batch-tied row with no per-company job record → fall back to the
 *    batch-level genuine-completion check).
 *
 * A company whose own job failed/cancelled is never selectable, even if sibling
 * jobs in the same batch completed; conversely a company whose own job completed
 * IS selectable even if sibling jobs in the same batch failed (that is the whole
 * point of per-company selection vs the earlier batch-wholesale rule).
 */
export function isSelectableSnapshot(row: SnapshotBatchRow): boolean {
  if (
    row.acceptanceState != null &&
    (HIDDEN_ACCEPTANCE_STATES as readonly string[]).includes(row.acceptanceState)
  ) {
    return false;
  }
  // Not tied to any batch → cannot be a partial-batch snapshot → selectable.
  if (row.batchId == null) return true;
  // Primary rule: decide on THIS company's own job outcome when we have it.
  if (row.companyJobStatus != null) {
    return row.companyJobStatus === COMPLETED_JOB_STATUS;
  }
  // Fallback for legacy batch-tied rows with no per-company job record: keep the
  // batch-level genuine-completion guard so pre-analysis_jobs data is not hidden.
  return isGenuinelyCompleteBatch(row);
}

function toTime(v: Date | string): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

/** A per-company membership of a snapshot (one row per company in the snapshot). */
export interface SnapshotMembership extends SnapshotBatchRow {
  companyId: number;
}

/**
 * Given all (company × snapshot) memberships for a framework, return the latest
 * SELECTABLE snapshot per company (newest created_at wins; ties broken by the
 * larger resultId). Memberships whose snapshot fails isSelectableSnapshot are
 * ignored entirely, so a partial or rejected snapshot can never become a
 * company's visible latest even if it is the newest one containing that company.
 */
export function selectLatestSelectablePerCompany<T extends SnapshotMembership>(
  rows: T[],
): Map<number, T> {
  const latest = new Map<number, T>();
  for (const row of rows) {
    if (!isSelectableSnapshot(row)) continue;
    const current = latest.get(row.companyId);
    if (
      !current ||
      toTime(row.createdAt) > toTime(current.createdAt) ||
      (toTime(row.createdAt) === toTime(current.createdAt) && row.resultId > current.resultId)
    ) {
      latest.set(row.companyId, row);
    }
  }
  return latest;
}
