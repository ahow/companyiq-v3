/**
 * Canonical "is this Results snapshot allowed to be DISPLAYED / EXPORTED?" rule,
 * and the latest-per-framework selection built on top of it.
 *
 * A snapshot row is visible only when ALL hold:
 *   (a) its own acceptance_state is NOT 'rejected', AND
 *   (b) its own acceptance_state is NOT 'recovered' (admin-recovered-from-terminal
 *       snapshots are kept distinguishable and must NOT masquerade as completed),
 *       AND
 *   (c) it is NOT tied to a batch (batch_id IS NULL) OR belongs to a batch whose
 *       batch_runs.status = 'completed'.
 *
 * NULL batch_id: a row not tied to any batch cannot be "a snapshot of a
 * non-completed batch" (the thing this filter removes), so it stays visible. In
 * SQL the mirror uses an explicit `batch_id IS NULL` disjunct because
 * `NULL IN (…completed ids…)` evaluates to UNKNOWN and would wrongly drop the row.
 *
 * This is the pure, identity-agnostic source of truth for the rule. The hot path
 * in server/storage.ts (visibleAnalysisResultsWhere) applies the SAME predicate
 * in SQL for efficiency; this module exists so the rule is independently testable
 * and so any caller selecting "the latest result per framework" over an in-memory
 * list applies exactly the same filter.
 *
 * Why it matters: the snapshot INSERT path does not check batch_runs.status, and
 * the admin recover-results endpoint can rebuild a snapshot for a terminal (e.g.
 * CANCELLED) batch. Such a row is NEWER than the last healthy completed snapshot,
 * so without this filter it would be picked as "latest" and shown/exported.
 */

/** acceptance_state values that hide a snapshot from display/export. */
export const HIDDEN_ACCEPTANCE_STATES = ["rejected", "recovered"] as const;

export interface ResultVisibilityRow {
  /** acceptance_state of the analysis_results row itself. */
  acceptanceState?: string | null;
  /** batch_id of the analysis_results row (null when not tied to any batch). */
  batchId?: number | null;
  /** status of the batch_runs row this snapshot belongs to (null when no batch). */
  batchStatus?: string | null;
}

/**
 * True when a snapshot may be shown/exported:
 *   acceptance_state ∉ {rejected, recovered}, AND
 *   (batch_id IS NULL  OR  its batch completed).
 */
export function isVisibleResult(row: ResultVisibilityRow): boolean {
  if (row.acceptanceState != null && (HIDDEN_ACCEPTANCE_STATES as readonly string[]).includes(row.acceptanceState)) {
    return false;
  }
  // Not tied to any batch → cannot be a non-completed-batch snapshot → visible.
  if (row.batchId === null) return true;
  return row.batchStatus === "completed";
}

export interface FrameworkResultRow extends ResultVisibilityRow {
  frameworkId: number;
  createdAt: Date | string;
}

function toTime(v: Date | string): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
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

/** acceptance_state marker written to snapshots rebuilt by the admin
 *  recover-results endpoint for a terminal, non-completed batch. Kept distinct
 *  from 'accepted'/'pending' so these rows never masquerade as genuinely
 *  completed results, and hidden by isVisibleResult above. */
export const RECOVERED_ACCEPTANCE_STATE = "recovered";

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
