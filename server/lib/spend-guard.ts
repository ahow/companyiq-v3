// ─── Spend guard (pre-flight approval gate at batch-create) ───────────────────
//
// Implements the design in ciq_rerun/item4_spend_guard_proposal.md: before a
// batch is admitted to the queue, estimate its size (company count) and projected
// cost; if either crosses a configured threshold, the batch is held in a new
// `awaiting_approval` state and does not run until an authorised user approves it.
//
// This is a LAUNCH-TIME gate only. It does NOT change scoring, the arbiter,
// prompts, concurrency, or any model call. The projected-cost estimate reuses the
// existing LLM cost ledger (paid_call_events) so it self-calibrates per framework
// and as model prices change — no new data source, no hardcoded company/framework
// names. All thresholds and the fallback are env-configurable config/data.

import { db } from "../db.js";
import { sql } from "drizzle-orm";

/** Default company-count threshold. Runs over this need approval. */
const DEFAULT_MAX_COMPANIES = 100;
/** Default projected-cost threshold in USD. Runs over this need approval. */
const DEFAULT_MAX_USD = 50;
/**
 * Conservative fallback per-cell cost (USD) used only when the ledger has NO
 * 30-day history for the framework. Deliberately on the high side so a brand-new
 * or rarely-run framework over-estimates rather than slips an expensive pass
 * through the gate unseen.
 */
const DEFAULT_FALLBACK_COST_PER_CELL = 1.0;

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Company-count threshold (env `SPEND_GUARD_MAX_COMPANIES`, default 100). */
export function spendGuardMaxCompanies(): number {
  return envNumber("SPEND_GUARD_MAX_COMPANIES", DEFAULT_MAX_COMPANIES);
}

/** Projected-cost threshold in USD (env `SPEND_GUARD_MAX_USD`, default 50). */
export function spendGuardMaxUsd(): number {
  return envNumber("SPEND_GUARD_MAX_USD", DEFAULT_MAX_USD);
}

/** Fallback per-cell cost in USD (env `SPEND_GUARD_FALLBACK_COST_PER_CELL`, default 1.0). */
export function spendGuardFallbackCostPerCell(): number {
  return envNumber("SPEND_GUARD_FALLBACK_COST_PER_CELL", DEFAULT_FALLBACK_COST_PER_CELL);
}

/**
 * Rolling 30-day median cost of a single scored "cell" (one company × one
 * measure) for the given framework, taken from the paid_call_events LLM ledger.
 * A cell may involve several LLM calls (primary + fallback + arbiter); those are
 * summed per (company_id, measure_id) before the median is taken, so the estimate
 * reflects the true all-in per-cell spend. Returns the conservative fallback
 * constant when the framework has no usable history.
 *
 * NOTE on ledger choice: the proposal names `llm_usage_events`, but that table
 * has no measure_id, so a per-cell (company × measure) median cannot be computed
 * from it. paid_call_events carries framework_id, company_id, measure_id and
 * total_cost_usd, so it is the correct ledger for per-cell granularity. The
 * proposal's intent — a self-calibrating per-framework estimate from the usage
 * ledger — is preserved.
 */
export async function estimateAvgCostPerCell(frameworkId: number): Promise<number> {
  try {
    const res = await db.execute(sql`
      WITH cell_costs AS (
        SELECT company_id, measure_id, SUM(COALESCE(total_cost_usd, 0)) AS cell_cost
        FROM paid_call_events
        WHERE call_kind = 'llm'
          AND framework_id = ${frameworkId}
          AND emit_ts >= now() - interval '30 days'
          AND company_id IS NOT NULL
          AND measure_id IS NOT NULL
        GROUP BY company_id, measure_id
      )
      SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY cell_cost) AS median_cell_cost,
             COUNT(*) AS n_cells
      FROM cell_costs
    `);
    const row = (res.rows?.[0] as any) ?? {};
    const nCells = Number(row.n_cells ?? 0);
    const median = row.median_cell_cost != null ? Number(row.median_cell_cost) : NaN;
    if (nCells > 0 && Number.isFinite(median) && median > 0) return median;
  } catch (e: any) {
    console.warn(`[spend-guard] cost-per-cell estimate failed for framework ${frameworkId}, using fallback: ${e?.message || e}`);
  }
  return spendGuardFallbackCostPerCell();
}

export interface SpendGuardDecision {
  /** True iff either threshold is exceeded and the batch must be held. */
  tripped: boolean;
  /** Human-readable reason(s) the gate tripped (empty when not tripped). */
  reason: string;
  estimatedCompanies: number;
  estimatedCostUsd: number;
  avgCostPerCell: number;
  measureCount: number;
  maxCompanies: number;
  maxUsd: number;
}

/**
 * Evaluate the spend guard for a resolved batch. Called once at the batch-create
 * choke point AFTER the company list and framework measures are known and BEFORE
 * any job is enqueued. Pure read: it never writes or enqueues — the caller acts
 * on `tripped`.
 *
 * projected_cost = company_count × measures_in_framework × avg_cost_per_cell.
 * Either threshold tripping holds the batch (count alone misses an expensive
 * small framework; cost alone misses a cheap-but-huge pass).
 */
export async function evaluateSpendGuard(args: {
  frameworkId: number;
  companyCount: number;
  measureCount: number;
}): Promise<SpendGuardDecision> {
  const maxCompanies = spendGuardMaxCompanies();
  const maxUsd = spendGuardMaxUsd();
  const avgCostPerCell = await estimateAvgCostPerCell(args.frameworkId);
  const estimatedCostUsd = args.companyCount * args.measureCount * avgCostPerCell;

  const reasons: string[] = [];
  if (args.companyCount > maxCompanies) {
    reasons.push(`company count ${args.companyCount} exceeds SPEND_GUARD_MAX_COMPANIES (${maxCompanies})`);
  }
  if (estimatedCostUsd > maxUsd) {
    reasons.push(`projected cost $${estimatedCostUsd.toFixed(2)} exceeds SPEND_GUARD_MAX_USD ($${maxUsd})`);
  }

  return {
    tripped: reasons.length > 0,
    reason: reasons.join("; "),
    estimatedCompanies: args.companyCount,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
    avgCostPerCell,
    measureCount: args.measureCount,
    maxCompanies,
    maxUsd,
  };
}
