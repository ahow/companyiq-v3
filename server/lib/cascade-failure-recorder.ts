/**
 * Cascade failure recording + alerting (BRANCH A)
 * ──────────────────────────────────────────────────────────────────────────────
 * Production scoring runs a fail-loud cascade: DeepSeek + glm-4.6-zai as primary
 * graders, and gpt5-arbiter (openai/gpt-5-mini via OpenRouter) as the tie-breaker
 * arbiter on disagreement. Each stage self-heals onto its SAME-model fallback
 * route (I81), but when a stage genuinely fails loud — no fallback configured, or
 * the fallback attempt ALSO failed — runCascadeStage re-throws and the cell is
 * NOT scored (no silent single-grader fallback, no default score).
 *
 * Until now those loud failures were not persisted as first-class per-cell
 * records and raised no alert, so a GLM primary or gpt5-arbiter outage was
 * invisible after the fact. This module closes that gap. It does TWO things for a
 * loud cascade-stage failure, both best-effort and NEVER able to change a verdict
 * or break the fail-loud propagation:
 *
 *   (1) RECORD — insert a first-class row into the existing provider_failure_events
 *       table (extended additively with company_id / framework_id / stage /
 *       run_tag), capturing company, framework, measure/cell id, the stage
 *       (primary | secondary | arbiter), the provider/model that failed, the
 *       classified failure, HTTP status, error message, run tag, and batch/job id
 *       when available.
 *   (2) ALERT — raise a system alert through the SAME persisted-alert channel the
 *       openrouter/credit alerts use (storage.setSystemAlert → system_alerts,
 *       deduped on `kind`). The alert kind is namespaced per stage+provider
 *       (cascade_stage_failure:<stage>:<provider>) so setSystemAlert's per-kind
 *       dedup gives per-(stage,provider) dedup for free, and an in-process
 *       per-kind rate-limit stops a storm of cell failures from spamming the
 *       channel.
 *
 * Like openrouter-alert.ts, the core logic is DB/provider-free and unit-testable:
 * the row insert and the alert sender are injected via an optional deps object;
 * production defaults wire them to the DB and storage.setSystemAlert. Nothing here
 * throws — a failing insert or sender is swallowed and logged, because recording
 * and alerting must never break scoring.
 */

import {
  buildFailureRecord,
  type ProviderFailureClass,
} from "./provider-resilience.js";
import { isLifecycleCancelledError } from "./lifecycle-fence.js";

// ─── Config (env-overridable, sensible defaults) ──────────────────────────────

/** Master switch for cascade failure recording + alerting. */
export const CASCADE_FAILURE_ALERT_ENABLED =
  (process.env.CASCADE_FAILURE_ALERT_ENABLED || "true").toLowerCase() !== "false";

/** Per-kind in-process dedup interval (ms). Default 1 hour, matching the other
 *  provider alerts. A kind is cascade_stage_failure:<stage>:<provider>. */
export const CASCADE_FAILURE_ALERT_DEDUP_MS = (() => {
  const v = parseInt(process.env.CASCADE_FAILURE_ALERT_DEDUP_MS || "3600000", 10);
  return Number.isFinite(v) && v > 0 ? v : 3_600_000;
})();

export const CASCADE_FAILURE_ALERT_PREFIX = "cascade_stage_failure";

/** Alert kind for a cascade-stage failure, namespaced per stage + provider so
 *  setSystemAlert's per-kind dedup becomes per-(stage,provider) dedup. */
export function cascadeFailureAlertKind(stage: string, provider: string): string {
  return `${CASCADE_FAILURE_ALERT_PREFIX}:${(stage || "unknown").toLowerCase()}:${(provider || "unknown").toLowerCase()}`;
}

// ─── Injectable deps ──────────────────────────────────────────────────────────

/** The row persisted into provider_failure_events. All attribution fields are
 *  nullable so a failure without full context still records cleanly. */
export type CascadeFailureEventRow = {
  provider: string;
  model: string;
  failureClass: ProviderFailureClass;
  httpStatus: number | null;
  errorMessage: string;
  companyId: number | null;
  frameworkId: number | null;
  stage: string;
  measureId: string | null;
  runTag: string | null;
  jobId: number | null;
  batchId: number | null;
};

export type InsertEventFn = (row: CascadeFailureEventRow) => Promise<void> | void;
export type AlertSender = (opts: { kind: string; provider?: string; message: string }) => Promise<void> | void;

export type RecordCascadeFailureDeps = {
  /** Persist the failure row. Defaults to a provider_failure_events INSERT. */
  insertEvent?: InsertEventFn;
  /** Raise/persist the alert. Defaults to storage.setSystemAlert. */
  setAlert?: AlertSender;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
  /** Dedup interval override (ms). Defaults to CASCADE_FAILURE_ALERT_DEDUP_MS. */
  dedupMs?: number;
};

export type RecordCascadeFailureOpts = {
  /** The provider/model id that actually failed (e.g. "glm-4.6-zai", "gpt5-arbiter"). */
  provider: string;
  /** Model id if known separately; defaults to `provider` (the configured id is the model). */
  model?: string;
  /** The error that was about to propagate out of the cascade stage. */
  error: any;
  /** Cascade stage role: "primary" | "secondary" | "arbiter". */
  stage: string;
  companyId?: number | null;
  frameworkId?: number | null;
  measureId?: string | null;
  runTag?: string | null;
  jobId?: number | null;
  batchId?: number | null;
  deps?: RecordCascadeFailureDeps;
};

export type RecordCascadeFailureResult = {
  recorded: boolean;   // the failure row was inserted
  alerted: boolean;    // an alert was actually raised (false if suppressed by dedup / disabled)
  skippedReason?: string;
};

// ─── In-process per-kind dedup ────────────────────────────────────────────────
const lastAlertAt = new Map<string, number>();

/** Reset dedup state (tests only). */
export function __resetCascadeFailureDedupForTests(): void {
  lastAlertAt.clear();
}

// ─── Default deps (DB + storage), imported lazily so the module stays testable ──

async function defaultInsertEvent(row: CascadeFailureEventRow): Promise<void> {
  const { db } = await import("../db.js");
  const { sql } = await import("drizzle-orm");
  await db.execute(sql`
    INSERT INTO provider_failure_events
      (provider, model, failure_class, http_status, error_message,
       company_id, framework_id, stage, measure_id, run_tag, job_id, batch_id)
    VALUES
      (${row.provider}, ${row.model}, ${row.failureClass}, ${row.httpStatus}, ${row.errorMessage},
       ${row.companyId}, ${row.frameworkId}, ${row.stage}, ${row.measureId}, ${row.runTag}, ${row.jobId}, ${row.batchId})
  `);
}

async function defaultSetAlert(opts: { kind: string; provider?: string; message: string }): Promise<void> {
  const storage = await import("../storage.js");
  if (typeof (storage as any).setSystemAlert === "function") {
    await (storage as any).setSystemAlert({ kind: opts.kind, provider: opts.provider, message: opts.message, active: true });
  }
}

// ─── Core ─────────────────────────────────────────────────────────────────────

/**
 * Record a loud cascade-stage failure for a cell and raise an alert. Safe to call
 * fire-and-forget from the scoring hot path:
 *   - NEVER throws (every step is wrapped; failures are logged and swallowed).
 *   - NEVER changes scoring behaviour — it only persists a record + raises an alert.
 *   - A lifecycle cancellation is NOT a provider failure and is ignored (the stage
 *     already re-throws cancellations before this is ever invoked, but we guard
 *     here too so a direct caller can't mis-record one).
 *
 * The failure is classified via the shared classifyProviderError (through
 * buildFailureRecord), persisted into provider_failure_events, and alerted through
 * the per-(stage,provider) deduped system-alert channel.
 */
export async function recordCascadeFailure(opts: RecordCascadeFailureOpts): Promise<RecordCascadeFailureResult> {
  const result: RecordCascadeFailureResult = { recorded: false, alerted: false };
  try {
    if (!CASCADE_FAILURE_ALERT_ENABLED) {
      result.skippedReason = "disabled";
      return result;
    }
    if (isLifecycleCancelledError(opts.error)) {
      result.skippedReason = "lifecycle-cancellation";
      return result;
    }

    const deps = opts.deps || {};
    const provider = opts.provider || "unknown";
    const model = opts.model || provider;
    const stage = opts.stage || "unknown";

    // Classify + shape via the shared builder (single source of truth).
    const base = buildFailureRecord({
      provider,
      model,
      error: opts.error,
      jobId: opts.jobId ?? undefined,
      batchId: opts.batchId ?? undefined,
      measureId: opts.measureId ?? undefined,
    });
    const row: CascadeFailureEventRow = {
      provider: base.provider,
      model: base.model,
      failureClass: base.failureClass,
      httpStatus: base.httpStatus,
      errorMessage: base.errorMessage,
      companyId: opts.companyId ?? null,
      frameworkId: opts.frameworkId ?? null,
      stage,
      measureId: base.measureId,
      runTag: opts.runTag ?? null,
      jobId: base.jobId,
      batchId: base.batchId,
    };

    // (1) RECORD — persist the first-class per-cell failure row.
    try {
      await (deps.insertEvent || defaultInsertEvent)(row);
      result.recorded = true;
    } catch (e: any) {
      console.error(
        `[cascade-failure-recorder] failed to persist failure row ` +
        `(stage=${stage} provider=${provider} measure=${row.measureId ?? "-"}): ${e?.message || e}`,
      );
    }

    // Always log the loud failure at error level, whether or not the alert dedups.
    console.error(
      `[CASCADE-FAILURE] stage=${stage} provider=${provider} class=${row.failureClass} ` +
      `http=${row.httpStatus ?? "-"} company=${row.companyId ?? "-"} framework=${row.frameworkId ?? "-"} ` +
      `measure=${row.measureId ?? "-"} run_tag=${row.runTag ?? "-"} msg=${JSON.stringify(row.errorMessage)}`,
    );

    // (2) ALERT — raise a per-(stage,provider) deduped system alert.
    result.alerted = await raiseCascadeFailureAlert(stage, provider, row, deps);
    return result;
  } catch (e: any) {
    // Absolute backstop: recording/alerting must never break scoring.
    try {
      console.error(`[cascade-failure-recorder] unexpected error (swallowed): ${e?.message || e}`);
    } catch { /* ignore */ }
    result.skippedReason = result.skippedReason || "unexpected-error";
    return result;
  }
}

/** Raise the per-(stage,provider) deduped alert. Returns true iff actually sent
 *  (not suppressed by dedup). Never throws. */
async function raiseCascadeFailureAlert(
  stage: string,
  provider: string,
  row: CascadeFailureEventRow,
  deps: RecordCascadeFailureDeps,
): Promise<boolean> {
  const kind = cascadeFailureAlertKind(stage, provider);
  const now = (deps.now || Date.now)();
  const dedupMs = deps.dedupMs ?? CASCADE_FAILURE_ALERT_DEDUP_MS;
  const last = lastAlertAt.get(kind);
  if (last != null && now - last < dedupMs) return false; // suppressed
  lastAlertAt.set(kind, now);

  const roleLabel = stage === "arbiter" ? "tie-breaker arbiter" : `${stage} grader`;
  const detail = String(row.errorMessage || "unknown").slice(0, 300);
  const message =
    `Cascade ${roleLabel} "${provider}" FAILED for a scoring cell ` +
    `(class=${row.failureClass}${row.httpStatus != null ? `, HTTP ${row.httpStatus}` : ""}). ` +
    `The cell was NOT scored — there is no silent single-grader fallback; it is marked failed and recorded in ` +
    `provider_failure_events. company=${row.companyId ?? "-"} framework=${row.frameworkId ?? "-"} ` +
    `measure=${row.measureId ?? "-"}. Detail: ${detail}`;
  try {
    await (deps.setAlert || defaultSetAlert)({ kind, provider, message });
    return true;
  } catch (e: any) {
    console.error(`[cascade-failure-recorder] failed to raise alert ${kind}: ${e?.message || e}`);
    return false;
  }
}
