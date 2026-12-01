/**
 * Canonical "is this Results snapshot allowed to be DISPLAYED / EXPORTED?" rule,
 * and the latest-per-framework selection built on top of it.
 *
 * A snapshot row is visible only when BOTH hold:
 *   (a) its own acceptance_state is NOT 'rejected', AND
 *   (b) it belongs to a batch whose batch_runs.status = 'completed'.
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

export interface ResultVisibilityRow {
  /** acceptance_state of the analysis_results row itself. */
  acceptanceState?: string | null;
  /** status of the batch_runs row this snapshot belongs to. */
  batchStatus?: string | null;
}

/** True when a snapshot may be shown/exported (completed batch, not rejected). */
export function isVisibleResult(row: ResultVisibilityRow): boolean {
  return row.acceptanceState !== "rejected" && row.batchStatus === "completed";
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
