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

// ─── Fallback-used events (review #93, Andy) ──────────────────────────────────
//
// A cascade stage that SUCCEEDS on its same-model fallback route is NOT a failure
// — the cell is scored normally — but production quietly running on the fallback
// route is something we must be able to SEE after the fact. recordCascadeFallbackUsed
// persists a first-class, separate event type into the SAME provider_failure_events
// table, marked with failure_class = CASCADE_FALLBACK_EVENT_CLASS ("fallback_used")
// so it is trivially distinguishable from real loud failures:
//   failures:       SELECT ... WHERE failure_class <> 'fallback_used'
//   fallback-used:  SELECT ... WHERE failure_class  = 'fallback_used'
// It writes NO system alert (a successful fallback is informational, not an
// incident) and is best-effort: it NEVER throws and NEVER changes scoring.
//
// (failure_class is a free-text column, so this needs no migration. If a dedicated
//  event_type column is preferred later, this value is the single place to change.)

/** Sentinel failure_class value marking a "fallback used (stage succeeded on its
 *  same-model fallback)" event, so it is queryable as a separate event type and
 *  excluded from failure queries. */
export const CASCADE_FALLBACK_EVENT_CLASS = "fallback_used";

export type RecordCascadeFallbackUsedOpts = {
  /** Cascade stage role: "primary" | "secondary" | "arbiter". */
  stage: string;
  /** The configured provider that was down / timed out. */
  from: string;
  /** The same-model fallback provider that actually answered. */
  to: string;
  /** Why the primary route was abandoned (timeout / error message, already truncated). */
  reason?: string;
  companyId?: number | null;
  frameworkId?: number | null;
  measureId?: string | null;
  runTag?: string | null;
  jobId?: number | null;
  batchId?: number | null;
  deps?: { insertEvent?: InsertEventFn };
};

export type RecordCascadeFallbackUsedResult = {
  recorded: boolean;
  skippedReason?: string;
};

/**
 * Record a "fallback used" event for a cell (a cascade stage that succeeded on its
 * same-model fallback). Separate event type, NOT a failure. Safe to call
 * fire-and-forget from the scoring hot path: NEVER throws, NEVER alerts, NEVER
 * changes scoring. Gated by the same CASCADE_FAILURE_ALERT_ENABLED master switch
 * as recording (it governs whether we persist cascade telemetry at all).
 */
export async function recordCascadeFallbackUsed(
  opts: RecordCascadeFallbackUsedOpts,
): Promise<RecordCascadeFallbackUsedResult> {
  const result: RecordCascadeFallbackUsedResult = { recorded: false };
  try {
    if (!CASCADE_FAILURE_ALERT_ENABLED) {
      result.skippedReason = "disabled";
      return result;
    }
    const deps = opts.deps || {};
    const stage = opts.stage || "unknown";
    const from = opts.from || "unknown";
    const to = opts.to || "unknown";
    const detail = `fallback used: ${from} -> ${to}` + (opts.reason ? ` (${String(opts.reason).slice(0, 200)})` : "");
    const row: CascadeFailureEventRow = {
      // The event is attributed to the fallback provider that actually answered.
      provider: to,
      model: to,
      failureClass: CASCADE_FALLBACK_EVENT_CLASS as any,
      httpStatus: null,
      errorMessage: detail,
      companyId: opts.companyId ?? null,
      frameworkId: opts.frameworkId ?? null,
      stage,
      measureId: opts.measureId ?? null,
      runTag: opts.runTag ?? null,
      jobId: opts.jobId ?? null,
      batchId: opts.batchId ?? null,
    };
    try {
      await (deps.insertEvent || defaultInsertEvent)(row);
      result.recorded = true;
    } catch (e: any) {
      console.error(
        `[cascade-failure-recorder] failed to persist fallback-used row ` +
        `(stage=${stage} ${from}->${to} measure=${row.measureId ?? "-"}): ${e?.message || e}`,
      );
    }
    // Informational log (not an error — the cell WAS scored, on the fallback route).
    console.warn(
      `[CASCADE-FALLBACK-USED] stage=${stage} from=${from} to=${to} ` +
      `company=${row.companyId ?? "-"} framework=${row.frameworkId ?? "-"} ` +
      `measure=${row.measureId ?? "-"} run_tag=${row.runTag ?? "-"}`,
    );
    return result;
  } catch (e: any) {
    try { console.error(`[cascade-failure-recorder] unexpected error in recordCascadeFallbackUsed (swallowed): ${e?.message || e}`); } catch { /* ignore */ }
    result.skippedReason = result.skippedReason || "unexpected-error";
    return result;
  }
}
