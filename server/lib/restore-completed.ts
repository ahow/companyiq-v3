/**
 * Restore a company's last COMPLETED analysis state after an in-flight run was
 * CANCELLED or ORPHANED, instead of degrading it to idle/failed with score 0.
 *
 * Bug (traced against prod — MICHELIN, company 145):
 *   1. Batch 2763 COMPLETED (2026-11-28) → company row analysis_status='completed',
 *      total_score=145.
 *   2. Batch 2778 re-enqueued the company. The re-examine reset nulls total_score
 *      and the job start moves analysis_status off 'completed' into an intermediate
 *      state (fetching/analyzing).
 *   3. Batch 2778 was CANCELLED ('cancelled by operator').
 *   4. The cancel/cleanup path forced analysis_status='idle' (and total_score was
 *      already null) — so the completed state from batch 2763 was LOST.
 *
 * Fix: whenever the cancel/orphan path would reset a mid-flight company, first try
 * to RESTORE its last good completed state. "Last completed state" is derived from
 * the most recent analysis_jobs row with status='completed' for the company, and the
 * matching analysis_results.results_data entry (a jsonb array of
 * {companyId, totalScore, measuresMetCount, measuresTotalCount, ...} per batch) for
 * its score + measures counts. Only a company with NO prior completed run falls back
 * to the caller's fallback status (idle on the cancel path; 'failed' only where a
 * genuinely-transient company had no completed history).
 *
 * This keeps the change surgical: the completed-state derivation lives here and is
 * reused by every cancel/orphan reset site (startup-cleanup, the pipeline
 * cancel-check writes, and storage.failJob's batch-terminal company write).
 */
import { sql, type SQL } from "drizzle-orm";
import { db } from "../db.js";

// Intermediate (in-flight) statuses a cancel/orphan can leave a company stuck in.
export const INTERMEDIATE_STATUSES = ["fetching", "fetched", "analyzing", "queued", "processing"] as const;

/**
 * CTE deriving, per company, the last COMPLETED state:
 *   last_completed → most recent completed analysis_job (→ its batch)
 *   restored       → that batch's results_data entry for the company
 *                    (totalScore + measures counts)
 * `jobFilter` narrows the scan (e.g. to a single company) and MUST start with AND.
 */
function lastCompletedCte(jobFilter: SQL = sql``): SQL {
  return sql`
    last_completed AS (
      SELECT DISTINCT ON (j.company_id) j.company_id, j.batch_id
      FROM analysis_jobs j
      WHERE j.status = 'completed' ${jobFilter}
      ORDER BY j.company_id, j.completed_at DESC NULLS LAST, j.id DESC
    ),
    restored AS (
      SELECT DISTINCT ON (lc.company_id)
        lc.company_id,
        (elem->>'totalScore')::real        AS total_score,
        (elem->>'measuresMetCount')::int   AS measures_met,
        (elem->>'measuresTotalCount')::int AS measures_total
      FROM last_completed lc
      JOIN analysis_results ar ON ar.batch_id = lc.batch_id
      CROSS JOIN LATERAL jsonb_array_elements(ar.results_data) AS elem
      WHERE (elem->>'companyId')::int = lc.company_id
      ORDER BY lc.company_id, ar.id DESC
    )`;
}

function statusGuard(column: SQL, statuses?: readonly string[]): SQL {
  if (!statuses || statuses.length === 0) return sql``;
  return sql`AND ${column} IN (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})`;
}

export type RestoreOutcome = "completed" | "fallback" | "noop";

/**
 * Per-company restore (cancel/orphan path).
 *
 * - Restores analysis_status='completed' + total_score (+ measures counts) when a
 *   prior completed run exists → returns "completed".
 * - Otherwise, if `fallbackStatus` is provided, sets that status → returns "fallback".
 * - If `onlyIfStatusIn` is given, BOTH the restore and the fallback only touch the
 *   company when its current status is in that set (so an already-settled company —
 *   e.g. one already 'idle' or 'completed' — is never overwritten).
 */
export async function restoreCompanyToLastCompleted(
  companyId: number,
  opts: { onlyIfStatusIn?: readonly string[]; fallbackStatus?: string | null } = {},
): Promise<RestoreOutcome> {
  const guard = statusGuard(sql`c.analysis_status`, opts.onlyIfStatusIn);
  const restored = await db.execute(sql`
    WITH ${lastCompletedCte(sql`AND j.company_id = ${companyId}`)}
    UPDATE companies c
    SET analysis_status = 'completed',
        total_score = r.total_score,
        measures_met_count = COALESCE(r.measures_met, c.measures_met_count),
        measures_total_count = COALESCE(r.measures_total, c.measures_total_count),
        updated_at = NOW()
    FROM restored r
    WHERE c.id = r.company_id AND c.id = ${companyId} ${guard}
    RETURNING c.id
  `);
  if (restored.rows.length > 0) return "completed";

  if (opts.fallbackStatus != null) {
    const guard2 = statusGuard(sql`analysis_status`, opts.onlyIfStatusIn);
    const fb = await db.execute(sql`
      UPDATE companies
      SET analysis_status = ${opts.fallbackStatus}, updated_at = NOW()
      WHERE id = ${companyId} ${guard2}
      RETURNING id
    `);
    return fb.rows.length > 0 ? "fallback" : "noop";
  }
  return "noop";
}

/**
 * Bulk restore for startup cleanup: every company stuck in an intermediate state
 * (fetching/analyzing) after orphaned batches were cancelled is restored to its
 * last completed state if one exists, otherwise reset to 'idle'.
 *
 * Returns the counts so the caller can log them.
 */
export async function restoreIntermediateCompaniesToLastCompleted(): Promise<{ restored: number; idled: number }> {
  // 1. Restore those with a prior completed run (only touches fetching/analyzing).
  const restored = await db.execute(sql`
    WITH ${lastCompletedCte()}
    UPDATE companies c
    SET analysis_status = 'completed',
        total_score = r.total_score,
        measures_met_count = COALESCE(r.measures_met, c.measures_met_count),
        measures_total_count = COALESCE(r.measures_total, c.measures_total_count),
        updated_at = NOW()
    FROM restored r
    WHERE c.id = r.company_id AND c.analysis_status IN ('fetching', 'analyzing')
    RETURNING c.id
  `);
  // 2. Any remaining intermediate company has NO completed history → idle.
  const idled = await db.execute(sql`
    UPDATE companies
    SET analysis_status = 'idle', updated_at = NOW()
    WHERE analysis_status IN ('fetching', 'analyzing')
    RETURNING id
  `);
  return { restored: restored.rows.length, idled: idled.rows.length };
}
