/**
 * #83 / #89 — Canonical Results visibility / counting rule, SHARED by both PRs.
 *
 * This module is BYTE-IDENTICAL in both open branches
 * (fix/latest-selection-completed-nonrejected and feat/results-exclude-noncompleted)
 * so whichever PR merges first, the other has no conflict on the rule and there is
 * exactly ONE definition of "a company result counts".
 *
 * ─── THE SINGLE SOURCE OF TRUTH: companyResultCounts(snapshot) ────────────────────
 * A company result COUNTS (is visible / selectable / included in the company count)
 * exactly when ALL of:
 *   (a) its OWN analysis job completed  — companyJobStatus === 'completed'
 *       (NOT 'failed' / 'cancelled'); AND
 *   (b) it produced a NON-EMPTY result — hasNonEmptyResult !== false; AND
 *   (c) it is NOT rejected (acceptance_state !== 'rejected'); AND
 *   (d) it is NOT recovered (acceptance_state !== 'recovered').
 * The parent BATCH status does NOT by itself exclude an otherwise-valid company
 * result: a company whose own job completed with a non-empty result still counts
 * even when the parent batch was CANCELLED. Conversely a company whose own job
 * failed/cancelled never counts, even if the batch overall reads 'completed'.
 *
 * Two legacy accommodations keep pre-analysis_jobs data from silently vanishing:
 *   • a row not tied to any batch (batchId == null — a manual/legacy snapshot)
 *     counts, since there is no batch universe it could be a partial slice of;
 *   • a batch-tied row that carries NO per-company job record
 *     (companyJobStatus == null) falls back to the batch-level genuine-completion
 *     guard (isGenuinelyCompleteBatch).
 *
 * Everything else in this file is built ON TOP of companyResultCounts:
 *   • #89 per-company "latest selectable snapshot" selection
 *     (isSelectableSnapshot → selectLatestSelectablePerCompany), and
 *   • #83 snapshot-list display/export visibility + full-universe completeness
 *     flagging (isVisibleResult / isFullUniverseComplete / isPartialBatch).
 * The SQL hot paths in server/storage.ts mirror these predicates for efficiency;
 * this module is the pure, identity-agnostic source of truth so the rule is
 * independently testable and every caller applies exactly the same logic. It
 * branches only on acceptance / job-completion / batch state — never on any
 * framework / company / topic id.
 */

/** acceptance_state values that hide a snapshot from display/export/counting. */
export const HIDDEN_ACCEPTANCE_STATES = ["rejected", "recovered"] as const;

/** acceptance_state marker written to snapshots rebuilt by the admin
 *  recover-results endpoint for a terminal, non-completed batch. Kept distinct
 *  from 'accepted'/'pending' so these rows never masquerade as genuinely
 *  completed results, and hidden by companyResultCounts / isVisibleResult. */
export const RECOVERED_ACCEPTANCE_STATE = "recovered";

/** per-company analysis_jobs.status that counts as a genuine completion. */
const COMPLETED_JOB_STATUS = "completed";

function toTime(v: Date | string): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

function isHiddenAcceptance(acceptanceState?: string | null): boolean {
  return (
    acceptanceState != null &&
    (HIDDEN_ACCEPTANCE_STATES as readonly string[]).includes(acceptanceState)
  );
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

/**
 * The per-company snapshot membership the canonical rule operates on. Every field
 * is optional except as implied by the rule; callers pass whatever columns they
 * have and the rule degrades safely (see the legacy accommodations above).
 */
export interface CompanyResultSnapshot {
  /** analysis_results.acceptance_state. */
  acceptanceState?: string | null;
  /**
   * Whether this company produced a non-empty stored result. Only an EXPLICIT
   * `false` excludes the row; null/undefined means "not asserted" and does not
   * block (the snapshot-save path only stores membership for companies that
   * completed with a result, so membership presence already implies non-empty).
   */
  hasNonEmptyResult?: boolean | null;
  /** analysis_results.batch_id (null when not tied to any batch). */
  batchId?: number | null;
  /**
   * this company's OWN per-company job status for this batch
   * (analysis_jobs.status ∈ {completed, failed, cancelled, ...}). null/undefined
   * when the row is not tied to a batch, or for legacy batches that predate the
   * per-company analysis_jobs ledger.
   */
  companyJobStatus?: string | null;
  /** batch_runs.status (null when no batch) — used only for the legacy fallback. */
  batchStatus?: string | null;
  /** batch_runs.total_jobs (null when no batch) — legacy fallback only. */
  totalJobs?: number | null;
  /** batch_runs.completed_jobs (null when no batch) — legacy fallback only. */
  completedJobs?: number | null;
  /** batch_runs.failed_jobs (null when no batch) — legacy fallback only. */
  failedJobs?: number | null;
}

/**
 * THE canonical rule. True when a company result COUNTS — i.e. it is visible,
 * selectable as that company's latest, and included in a snapshot's company
 * count. See the module header for the exact statement of the rule.
 */
export function companyResultCounts(snapshot: CompanyResultSnapshot): boolean {
  // (c)+(d) rejected / recovered are never counted.
  if (isHiddenAcceptance(snapshot.acceptanceState)) return false;
  // (b) an explicitly empty result never counts.
  if (snapshot.hasNonEmptyResult === false) return false;
  // Not tied to any batch → manual/legacy snapshot → counts.
  if (snapshot.batchId == null) return true;
  // (a) decide on THIS company's own job outcome when we have it — this is what
  // lets a company's result count even when the parent batch was cancelled, and
  // excludes a company whose own job failed even when the batch overall completed.
  if (snapshot.companyJobStatus != null) {
    return snapshot.companyJobStatus === COMPLETED_JOB_STATUS;
  }
  // Legacy fallback: a batch-tied row with no per-company job record falls back
  // to the batch-level genuine-completion guard so pre-analysis_jobs data is not
  // silently hidden.
  return isGenuinelyCompleteBatch(snapshot);
}

// ─── #89 — per-company "latest selectable snapshot" selection ─────────────────────
// Built directly on companyResultCounts: a membership is selectable iff it counts.

/** A snapshot (analysis_results) row joined to its batch's completion counters. */
export interface SnapshotBatchRow extends CompanyResultSnapshot {
  /** analysis_results.id */
  resultId: number;
  /** analysis_results.created_at */
  createdAt: Date | string;
}

/**
 * #89 — per-company selectability. A thin alias over companyResultCounts: THIS
 * company's snapshot membership may be surfaced as its visible "latest" exactly
 * when it counts. (Kept as a named export for the existing call sites/tests.)
 */
export function isSelectableSnapshot(row: SnapshotBatchRow): boolean {
  return companyResultCounts(row);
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

// ─── #83 — snapshot-list DISPLAY/EXPORT visibility ────────────────────────────────
//
// isVisibleResult answers a DIFFERENT question from companyResultCounts: "should
// this snapshot ROW appear in the Results list at all?" (as opposed to "does an
// individual company's result count?"). A snapshot is shown when it is not
// rejected/recovered AND either its batch completed OR — the #83/#89 unification —
// it carries at least one COUNTING company result (hasCountingCompany), i.e. a
// cancelled batch that still produced valid company results stays VISIBLE (and is
// then flagged PARTIAL + labelled cancelled by the caller). hasCountingCompany is
// computed by the caller via companyResultCounts, so "counts" has one definition.

export interface ResultVisibilityRow {
  /** acceptance_state of the analysis_results row itself. */
  acceptanceState?: string | null;
  /** batch_id of the analysis_results row (null when not tied to any batch). */
  batchId?: number | null;
  /** status of the batch_runs row this snapshot belongs to (null when no batch). */
  batchStatus?: string | null;
  /**
   * #83/#89 — whether this snapshot contains at least one company result that
   * COUNTS per companyResultCounts. When true, the row is shown even if its batch
   * did not complete (e.g. a cancelled batch with valid company results). Only an
   * explicit `true` admits a non-completed batch; null/undefined keeps the prior
   * batch-completed-only behaviour.
   */
  hasCountingCompany?: boolean | null;
}

/**
 * True when a snapshot may be shown/exported in the Results list:
 *   acceptance_state ∉ {rejected, recovered}, AND
 *   (batch_id IS NULL  OR  its batch completed  OR  it carries ≥1 counting company).
 */
export function isVisibleResult(row: ResultVisibilityRow): boolean {
  if (isHiddenAcceptance(row.acceptanceState)) return false;
  // Not tied to any batch → cannot be a non-completed-batch snapshot → visible.
  if (row.batchId === null) return true;
  if (row.batchStatus === "completed") return true;
  // #83/#89: a non-completed (e.g. cancelled) batch is still visible when it holds
  // at least one counting company result — it is kept, then flagged PARTIAL.
  if (row.hasCountingCompany === true) return true;
  return false;
}

export interface FrameworkResultRow extends ResultVisibilityRow {
  frameworkId: number;
  createdAt: Date | string;
}

/**
 * Given all snapshot rows for a workspace, return the latest VISIBLE snapshot per
 * framework (newest created_at wins), after excluding rejected rows and rows from
 * non-completed batches. Rows hidden by the filter can never be selected, even if
 * they are newer than the chosen one.
 */
export function selectLatestVisiblePerFramework<T extends FrameworkResultRow>(rows: T[]): T[] {
  const latest = new Map<number, T>();
  for (const row of rows) {
    if (!isVisibleResult(row)) continue;
    const current = latest.get(row.frameworkId);
    if (!current || toTime(row.createdAt) > toTime(current.createdAt)) {
      latest.set(row.frameworkId, row);
    }
  }
  return [...latest.values()];
}

// ─── #83 — Full-universe completeness ─────────────────────────────────────────────
//
// A snapshot can be VISIBLE yet still NOT be a trustworthy result for the whole
// universe, because:
//   • its batch finished with FAILED jobs (some companies never scored), or
//   • fewer companies actually completed than the batch intended to score, or
//   • its batch did not genuinely complete at all (e.g. cancelled).
// batch_runs.status='completed' only means the run loop terminated — it does NOT
// guarantee every company succeeded. So "visible" and "full-universe complete"
// are two different questions; this predicate answers the second one.
//
// The counts come from analysis_jobs aggregated by batch_id, using the SAME
// job-status definitions as computeProgressSnapshot (completed / failed), so the
// completeness view here matches the live batch-progress view exactly.

export interface CompletenessRow {
  /** batch_id of the analysis_results row (null when not tied to any batch). */
  batchId?: number | null;
  /** count of analysis_jobs with status='failed' for this batch (0 when no batch). */
  failedJobCount?: number | null;
  /** count of analysis_jobs with status='completed' for this batch. */
  completedCompanyCount?: number | null;
  /** total analysis_jobs enqueued for this batch (the intended universe size). */
  totalCompanyCount?: number | null;
  /** batch_runs.status (optional) — a non-'completed' batch is never full-universe. */
  batchStatus?: string | null;
}

/**
 * True when a snapshot genuinely covers its full intended universe:
 *   • it has a batch, AND
 *   • that batch's status is 'completed' (when known — a cancelled/running batch
 *     is never full-universe), AND
 *   • that batch had ZERO failed jobs, AND
 *   • the number of companies that COMPLETED is not less than the batch's
 *     intended total (no coverage shortfall).
 *
 * NULL-batch rows: a snapshot not tied to any batch is an ad-hoc/standalone
 * result, not a "partial batch" — there is no batch universe to fall short of, so
 * it is treated as complete (never flagged partial). It remains visible via
 * isVisibleResult.
 *
 * A total of 0/unknown (e.g. aggregates unavailable) is not treated as a
 * shortfall on its own — only a KNOWN total greater than the completed count is.
 * Combined with the failed-jobs check, a clean completed batch returns true and
 * any batch that lost companies to failure or never finished returns false.
 */
export function isFullUniverseComplete(row: CompletenessRow): boolean {
  if (row.batchId == null) return true; // not a batch-universe result
  // A batch whose status is known and not 'completed' (e.g. cancelled/running) is
  // never the authoritative full-universe result.
  if (row.batchStatus != null && row.batchStatus !== "completed") return false;
  if ((row.failedJobCount ?? 0) > 0) return false; // failed jobs → partial
  const total = row.totalCompanyCount ?? 0;
  const completed = row.completedCompanyCount ?? 0;
  if (total > 0 && completed < total) return false; // coverage shortfall → partial
  return true;
}

/** Convenience inverse of isFullUniverseComplete: true when the snapshot must NOT
 *  pass as the authoritative full-universe result (still visible, just flagged). */
export function isPartialBatch(row: CompletenessRow): boolean {
  return !isFullUniverseComplete(row);
}

/**
 * True when a batch_runs.status is terminal but NOT a legitimate completion —
 * i.e. a snapshot rebuilt by admin recover-results for such a batch should be
 * marked RECOVERED_ACCEPTANCE_STATE rather than left looking completed.
 * 'completed' → false (a normal finalisation, leave acceptance_state as-is).
 */
export function isTerminalNonCompletedStatus(status?: string | null): boolean {
  if (!status) return true; // unknown/missing status is treated as not-completed
  return status !== "completed";
}
