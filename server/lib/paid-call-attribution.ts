// ─── WP13-A — Per-call PAID-CALL cost attribution ────────────────────────────
// Plan: docs/quality-and-efficiency-improvement-plan.md "B0 (WP10+WP13-A)"
//       (line ~88) and "B0 — Measure first" (line ~217, ~252).
//
// Goal: for EVERY paid call the pipeline issues — each LLM completion AND each
// web-search / provider / browser fetch that costs money — record one row that a
// later analyst can JOIN to (job, company, measure, provider) BY THE CALL'S OWN
// IDENTIFIERS AND EMIT TIMESTAMP, never by the order lines happen to arrive in a
// log. That is the whole point of WP13-A: attribution that is immune to
// buffering / flush order / interleaving across concurrent jobs.
//
// Design (deliberately mirrors the proven llm-usage.ts telemetry sink):
//   • ADDITIVE / READ-ONLY — records what a call already did; never changes any
//     control flow, result, retry decision, or pipeline output.
//   • TOLERANT — missing attribution never throws; we log what we have.
//   • LOW-OVERHEAD — writes are fire-and-forget, buffered, and flushed as ONE
//     multi-row INSERT on a dedicated, size-capped pool isolated from the job
//     pool. N paid calls cost O(1) round-trips, never O(N) checkouts.
//   • WORKER-ISOLATION AWARE — a forked job child opens no DB pool; its rows are
//     forwarded to the worker parent (same mechanism llm-usage uses).
//   • KILL-SWITCH — PAID_CALL_ATTRIBUTION_ENABLED (default "true").
//
// This REUSES llm-usage.ts for token parsing + USD cost (no parallel price
// table) and the diag-context + llm-usage AsyncLocalStorage contexts for
// attribution (no new context plumbing threaded through the pipeline).

import { randomUUID } from "node:crypto";
import { isIsolatedChild, sendToParent } from "./isolation-ipc.js";
import { getLlmContext, parseUsage, computeCost } from "./llm-usage.js";
import { getDiagContext } from "./diag-context.js";
import { drainBufferWithDeadline, endPoolWithCap } from "./sink-drain.js";

// ─── Public types ─────────────────────────────────────────────────────────────

export type PaidCallKind = "llm" | "search" | "browser";

export interface RecordPaidCallArgs {
  /** 'llm' | 'search' | 'browser'. */
  callKind: PaidCallKind;
  /** Provider that was actually billed (e.g. 'deepseek', 'serper', 'browser'). */
  provider: string;
  /** Model name (LLM) — doubles as the endpoint label for search/browser. */
  model?: string | null;
  /** Concrete endpoint/host/url the call hit (optional, best-effort). */
  endpoint?: string | null;
  /** Which role issued it within a stage: 'primary' | 'fallback' | 'arbiter' | ... */
  role?: string | null;
  /** Pipeline stage override; falls back to the live diag-context stage. */
  stage?: string | null;
  /** Measure this call served (scoring calls); null for discovery/fetch. */
  measureId?: string | null;
  /** Raw provider usage object (LLM only) — any shape; parsed tolerantly. */
  rawUsage?: any;
  /** Retry attempt index for THIS call (0 = first try). */
  retryCount?: number | null;
  /**
   * Explicit emission instant. Defaults to "now" at the moment record is called,
   * i.e. when the paid call actually settled — NOT when the row is flushed to
   * the DB. This is the timestamp analysts key on. ISO-8601 string or Date.
   */
  emittedAt?: Date | string | null;
  /** Explicit attribution overrides (otherwise taken from the live contexts). */
  context?: {
    workspaceId?: number | null;
    batchId?: number | null;
    jobId?: number | null;
    companyId?: number | null;
    frameworkId?: number | null;
  };
}

// ─── Row shape (fixed column order; shared parent<-child over IPC) ────────────

export const PAID_CALL_COLS = 21;
export type PaidCallRow = [
  string,               // request_id
  string,               // call_kind
  number | null,        // workspace_id
  number | null,        // batch_id
  number | null,        // job_id
  number | null,        // company_id
  number | null,        // framework_id
  string | null,        // measure_id
  string | null,        // role
  string | null,        // stage
  string | null,        // provider
  string | null,        // model
  string | null,        // endpoint
  number | null,        // input_tokens
  number | null,        // output_tokens
  number | null,        // total_tokens
  number,               // retry_count
  number | null,        // input_cost_usd
  number | null,        // output_cost_usd
  number | null,        // total_cost_usd
  string,               // emit_ts (ISO-8601)
];

// ─── Config / kill-switch ─────────────────────────────────────────────────────

function enabled(): boolean {
  return (process.env.PAID_CALL_ATTRIBUTION_ENABLED || "true").toLowerCase() !== "false";
}

const FLUSH_INTERVAL_MS = parseInt(process.env.PAID_CALL_FLUSH_MS || "5000", 10);
const FLUSH_MAX_ROWS = parseInt(process.env.PAID_CALL_FLUSH_ROWS || "200", 10);
const BUFFER_MAX_ROWS = parseInt(process.env.PAID_CALL_BUFFER_MAX || "5000", 10);
const POOL_MAX = parseInt(process.env.PG_PAID_CALL_POOL_MAX || "2", 10);

// ─── Pure helpers (importable without a DB) ───────────────────────────────────

function toIso(v: Date | string | null | undefined): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && v.length > 0) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Build the fully-attributed row for a paid call WITHOUT touching the DB. Pure
 * and deterministic given its inputs + the ambient contexts; unit-testable.
 * A stable request_id is minted here if the caller did not supply one.
 */
export function buildPaidCallRow(args: RecordPaidCallArgs, requestId?: string): PaidCallRow {
  const llm = getLlmContext() || {};
  const diag = getDiagContext() || {};
  const ctx = args.context || {};

  // Attribution precedence: explicit override → diag-context → llm-context.
  const workspaceId = ctx.workspaceId ?? llm.workspaceId ?? null;
  const batchId = ctx.batchId ?? diag.batchId ?? llm.batchId ?? null;
  const jobId = ctx.jobId ?? diag.jobId ?? null;
  const companyId = ctx.companyId ?? diag.companyId ?? llm.companyId ?? null;
  const frameworkId = ctx.frameworkId ?? diag.frameworkId ?? llm.frameworkId ?? null;
  const stage = args.stage ?? diag.stage ?? null;

  const usage = args.callKind === "llm" ? parseUsage(args.rawUsage) : { promptTokens: null, completionTokens: null, totalTokens: null };
  const cost = args.callKind === "llm" && args.model
    ? computeCost(usage, args.model)
    : { inputCostUsd: null, outputCostUsd: null, totalCostUsd: null };

  return [
    requestId ?? randomUUID(),
    args.callKind,
    workspaceId,
    batchId,
    jobId,
    companyId,
    frameworkId,
    args.measureId ?? null,
    args.role ?? null,
    stage,
    args.provider || null,
    args.model ?? null,
    args.endpoint ?? null,
    usage.promptTokens,
    usage.completionTokens,
    usage.totalTokens,
    Math.max(0, Math.trunc(args.retryCount ?? 0)),
    cost.inputCostUsd,
    cost.outputCostUsd,
    cost.totalCostUsd,
    toIso(args.emittedAt),
  ];
}

// ─── Runtime recorder (fire-and-forget, fully swallowed) ─────────────────────

/**
 * Record one paid call. Never throws, never blocks, honours the kill-switch,
 * and swallows every failure so the pipeline is never impacted. Returns the
 * request_id used (useful for correlating logs), or null when disabled.
 */
export function recordPaidCall(args: RecordPaidCallArgs): string | null {
  if (!enabled()) return null;
  try {
    const requestId = randomUUID();
    const row = buildPaidCallRow(args, requestId);
    enqueuePaidCallRow(row);
    return requestId;
  } catch (e: any) {
    console.warn(`[paid-call] recordPaidCall failed (swallowed): ${e?.message || e}`);
    return null;
  }
}

// ─── Buffered, pool-isolated persistence (mirrors llm-usage.ts) ───────────────

const buffer: PaidCallRow[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let flushing = false;
let pool: import("pg").Pool | null = null;
let shutdownHooked = false;
let closed = false;

// LEDGER INTEGRITY: a failed flush must never be silent. This module-level counter
// increments on every flush failure and is exposed via getPaidCallFlushFailureCount()
// so monitoring / tests can observe dropped cost-ledger writes instead of them
// vanishing into a swallowed catch.
let flushFailureCount = 0;
/** Observable count of paid-call flush failures since process start (ledger integrity). */
export function getPaidCallFlushFailureCount(): number {
  return flushFailureCount;
}

// Test-only seams (ledger integrity): inject a failing pool and drive one flush so a
// write failure can be exercised deterministically without a live DB.
let poolOverrideForTests: import("pg").Pool | null = null;
export function __setPaidCallPoolForTests(p: import("pg").Pool | null): void { poolOverrideForTests = p; }
export function __flushPaidCallsForTests(): Promise<void> { return flushPaidCalls(); }
export function __resetPaidCallFlushFailureCountForTests(): void { flushFailureCount = 0; }
// Held so closePaidCallPool() can detach the exit listener; a late beforeExit
// would otherwise re-open the pool via flushPaidCalls().
let onExitHook: (() => void) | null = null;

async function getPool(): Promise<import("pg").Pool> {
  if (poolOverrideForTests) return poolOverrideForTests; // ledger-integrity test seam
  if (pool) return pool;
  const pg = (await import("pg")).default;
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: POOL_MAX,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: parseInt(process.env.PG_CONNECTION_TIMEOUT_MS || "10000", 10),
  });
  try {
    const diag = await import("./pg-diag.js");
    diag.registerPoolForDiagnostics("paid_call", pool, POOL_MAX);
  } catch { /* diagnostics optional */ }
  return pool;
}

/**
 * Close the dedicated paid-call pool and stop its flush timer (graceful shutdown /
 * integration-test teardown). The flush timer is unref()'d so it never blocks exit,
 * but the pool's idle sockets do — this ends them. Safe when no pool was opened
 * (lazy) and safe to call repeatedly.
 */
export async function closePaidCallPool(): Promise<void> {
  // Stop the periodic flusher and detach the exit listeners FIRST, so nothing
  // re-arms the timer or races the final drain below (the re-open kept idle
  // sockets alive ~30s past the suite).
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
  if (onExitHook) {
    process.removeListener("SIGTERM", onExitHook);
    process.removeListener("SIGINT", onExitHook);
    process.removeListener("beforeExit", onExitHook);
    onExitHook = null;
  }
  shutdownHooked = false;
  // FINAL DRAIN: persist every buffered paid-call row BEFORE the pool is ended, so
  // no cost-ledger row is dropped on shutdown. flushPaidCalls() no-ops while
  // `closed` is true, so the drain must run with `closed` STILL false; set it true
  // only afterwards. flushPaidCalls() splices before it writes and never requeues,
  // so the buffer shrinks every pass and the loop always terminates.
  // WALL-CLOCK bounded (≈5s): if the DB is unreachable the drain stops at the
  // deadline, logs the count of rows it could not persist, and proceeds.
  try {
    await drainBufferWithDeadline({
      label: "paid-call",
      bufferLength: () => buffer.length,
      flushing: () => flushing,
      flushOnce: flushPaidCalls,
    });
  } catch { /* best-effort: teardown must never throw */ }
  closed = true;
  const p = pool;
  pool = null;
  if (!p) return;
  try { const diag = await import("./pg-diag.js"); diag.unregisterPoolForDiagnostics("paid_call"); } catch { /* diagnostics optional */ }
  // Cap end() too, so an in-flight connect to a down DB cannot re-hang close.
  try { await endPoolWithCap(() => p.end()); } catch { /* already ended */ }
}

function ensureFlusher(): void {
  if (closed) return; // after teardown, never re-arm the timer or re-hook exit
  if (!flushTimer) {
    flushTimer = setInterval(() => { void flushPaidCalls(); }, FLUSH_INTERVAL_MS);
    if (typeof flushTimer.unref === "function") flushTimer.unref();
  }
  if (!shutdownHooked) {
    shutdownHooked = true;
    onExitHook = () => { void flushPaidCalls(); };
    process.once("SIGTERM", onExitHook);
    process.once("SIGINT", onExitHook);
    process.once("beforeExit", onExitHook);
  }
}

function enqueuePaidCallRow(row: PaidCallRow): void {
  // Worker isolation: a job child opens NO pool; forward to the worker parent
  // whose buffer + pool persist it — identical to llm-usage's child path.
  if (isIsolatedChild()) { sendToParent({ t: "paid", row }); return; }
  buffer.push(row);
  if (buffer.length > BUFFER_MAX_ROWS) {
    const dropped = buffer.length - BUFFER_MAX_ROWS;
    buffer.splice(0, dropped); // drop oldest; telemetry is best-effort
    console.warn(`[paid-call] buffer overflow; dropped ${dropped} oldest event(s)`);
  }
  ensureFlusher();
  if (buffer.length >= FLUSH_MAX_ROWS) void flushPaidCalls();
}

/** Worker-isolation parent side: buffer a row forwarded by a job child. */
export function ingestPaidCallRowFromChild(row: unknown): void {
  if (Array.isArray(row) && row.length === PAID_CALL_COLS) enqueuePaidCallRow(row as PaidCallRow);
}

async function flushPaidCalls(): Promise<void> {
  if (closed) return; // never re-open the pool once teardown has started
  if (flushing || buffer.length === 0) return;
  flushing = true;
  const batch = buffer.splice(0, FLUSH_MAX_ROWS);
  try {
    // Optional experiment tag (byte-stable when unset): see llm-usage flushUsage.
    const runTag = (process.env.LLM_USAGE_TAG || "").trim() || null;
    const cols = PAID_CALL_COLS + (runTag ? 1 : 0);
    const values: any[] = [];
    const tuples: string[] = [];
    batch.forEach((r, i) => {
      const base = i * cols;
      const ph = Array.from({ length: PAID_CALL_COLS }, (_, k) => `$${base + k + 1}`);
      if (runTag) ph.push(`$${base + PAID_CALL_COLS + 1}`);
      tuples.push(`(${ph.join(",")})`);
      values.push(...r);
      if (runTag) values.push(runTag);
    });
    const p = await getPool();
    const colList = runTag
      ? `(request_id, call_kind, workspace_id, batch_id, job_id, company_id, framework_id,
          measure_id, role, stage, provider, model, endpoint,
          input_tokens, output_tokens, total_tokens, retry_count,
          input_cost_usd, output_cost_usd, total_cost_usd, emit_ts, run_tag)`
      : `(request_id, call_kind, workspace_id, batch_id, job_id, company_id, framework_id,
          measure_id, role, stage, provider, model, endpoint,
          input_tokens, output_tokens, total_tokens, retry_count,
          input_cost_usd, output_cost_usd, total_cost_usd, emit_ts)`;
    await p.query(
      `INSERT INTO paid_call_events
         ${colList}
       VALUES ${tuples.join(",")}`,
      values
    );
  } catch (e: any) {
    // LEDGER INTEGRITY: never fail silently. Log an ERROR with detail AND increment
    // the observable failure counter so a dropped cost-ledger write is visible to
    // monitoring. We still do NOT requeue the batch (no hot-loop when the DB is
    // unhappy) — the rows in `batch` are intentionally dropped, but the fact that a
    // flush of `batch.length` rows failed is now recorded, not swallowed.
    flushFailureCount++;
    console.error(`[paid-call] flush FAILED (dropped ${batch.length} row(s); failureCount=${flushFailureCount}): ${e?.message || e}`);
  } finally {
    flushing = false;
  }
}

// ─── Test-only introspection ──────────────────────────────────────────────────

export function __paidCallBufferLengthForTests(): number {
  return buffer.length;
}
export function __drainPaidCallBufferForTests(): PaidCallRow[] {
  return buffer.splice(0, buffer.length);
}
