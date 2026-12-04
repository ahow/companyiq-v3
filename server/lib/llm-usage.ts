// ─── LLM Token + Cost Usage Logging ──────────────────────────────────────────
// Generic, provider-agnostic capture of token usage and USD cost for EVERY LLM
// call, so a full run can self-report exactly how much it cost. Everything here
// is:
//   • GENERIC — no framework/company/topic knowledge; only model-name → price
//     mapping (which is config, overridable via env).
//   • TOLERANT — missing usage or missing attribution never throws; we log what
//     we have (nulls/zeros) and continue.
//   • LOW-OVERHEAD — the DB write is fire-and-forget and fully swallowed, so
//     usage logging can NEVER break or slow scoring. Kill-switch:
//     LLM_USAGE_LOGGING_ENABLED (default "true").
//
// Attribution (workspaceId/batchId/companyId/frameworkId/callType) is propagated
// implicitly via AsyncLocalStorage. The worker wraps each job in
// runWithLlmContext(...), so any LLM call made anywhere down the pipeline picks
// up the right attribution without threading params through every function.

import { AsyncLocalStorage } from "node:async_hooks";
import { isIsolatedChild, sendToParent } from "./isolation-ipc.js";
import { drainBufferWithDeadline, endPoolWithCap } from "./sink-drain.js";

// ─── Attribution context (propagated via AsyncLocalStorage) ──────────────────

export interface LlmUsageContext {
  workspaceId?: number | null;
  batchId?: number | null;
  companyId?: number | null;
  frameworkId?: number | null;
  callType?: string | null; // e.g. 'scoring' | 'arbiter' | 'chat' | 'discovery'
}

const usageContextStore = new AsyncLocalStorage<LlmUsageContext>();

/** Run `fn` with the given attribution context available to all nested LLM calls. */
export function runWithLlmContext<T>(ctx: LlmUsageContext, fn: () => T): T {
  return usageContextStore.run(ctx, fn);
}

/** Read the current attribution context (empty object if none is set). */
export function getLlmContext(): LlmUsageContext {
  return usageContextStore.getStore() || {};
}

// ─── Usage parsing (provider-shape agnostic) ─────────────────────────────────

export interface ParsedUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

/**
 * Parse a raw provider usage object into a normalised shape. Handles BOTH:
 *   • OpenAI-compatible: { prompt_tokens, completion_tokens, total_tokens }
 *   • Anthropic-style:   { input_tokens, output_tokens }  (no total)
 *   • Gemini-style:      { promptTokenCount, candidatesTokenCount, totalTokenCount }
 * Anything missing → null. Never throws.
 */
export function parseUsage(raw: any): ParsedUsage {
  if (!raw || typeof raw !== "object") {
    return { promptTokens: null, completionTokens: null, totalTokens: null };
  }
  const num = (v: any): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;

  const prompt =
    num(raw.prompt_tokens) ?? num(raw.input_tokens) ?? num(raw.promptTokenCount);
  const completion =
    num(raw.completion_tokens) ?? num(raw.output_tokens) ?? num(raw.candidatesTokenCount);
  let total = num(raw.total_tokens) ?? num(raw.totalTokenCount);
  if (total == null && (prompt != null || completion != null)) {
    total = (prompt ?? 0) + (completion ?? 0);
  }
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total };
}

// ─── Price table (config-driven, env-overridable) ────────────────────────────

export interface ModelPrice {
  inputPerMillion: number; // USD per 1,000,000 input/prompt tokens
  outputPerMillion: number; // USD per 1,000,000 output/completion tokens
}
export type PriceTable = Record<string, ModelPrice>;

// Built-in default prices (USD per 1M tokens). These are ESTIMATES and are meant
// to be overridden per-deployment via the LLM_PRICE_TABLE_JSON env var. Keys are
// matched case-insensitively; the longest key that is a substring of the model
// name wins (so "claude-sonnet-4-5-20250929" matches "claude-sonnet"). This is
// config, not framework logic — the mapping is model-name → price only.
const DEFAULT_PRICE_TABLE: PriceTable = {
  // DeepSeek
  "deepseek-reasoner": { inputPerMillion: 0.56, outputPerMillion: 1.68 },
  "deepseek-chat": { inputPerMillion: 0.28, outputPerMillion: 0.42 },
  "deepseek": { inputPerMillion: 0.28, outputPerMillion: 0.42 },
  // OpenRouter-routed DeepSeek V3.1 ("deepseek/deepseek-chat-v3.1"). normalizeModelName
  // strips the provider namespace to "deepseek-chat-v3.1"; without this entry it would
  // resolve via longest-substring to "deepseek-chat" and be charged at the DIRECT
  // DeepSeek rate ($0.28/$0.42), which is wrong for the OpenRouter route. This more
  // specific key wins by longest-substring. OpenRouter published list price (Dec 2026):
  // $0.25/1M input, $0.95/1M output. Source: https://openrouter.ai/deepseek/deepseek-chat-v3.1
  "deepseek-chat-v3.1": { inputPerMillion: 0.25, outputPerMillion: 0.95 },
  // Zhipu / GLM
  "glm-4.6": { inputPerMillion: 0.6, outputPerMillion: 2.2 },
  "glm-4": { inputPerMillion: 0.6, outputPerMillion: 2.2 },
  "zhipu": { inputPerMillion: 0.6, outputPerMillion: 2.2 },
  // Anthropic / Claude
  "claude-haiku": { inputPerMillion: 1.0, outputPerMillion: 5.0 },
  "claude-sonnet": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
  "claude-opus": { inputPerMillion: 15.0, outputPerMillion: 75.0 },
  "claude": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
  "anthropic": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
  // Mistral — public list price estimate (mistral-large ~ $2.00 in / $6.00 out
  // per 1M tokens). Override via LLM_PRICE_TABLE_JSON for negotiated rates.
  "mistral-large": { inputPerMillion: 2.0, outputPerMillion: 6.0 },
  // mistral-medium (e.g. mistralai/mistral-medium-3.1) ~ $0.40 in / $2.00 out
  // per 1M tokens. Key is longer/more-specific than the generic "mistral" key,
  // so lookupPrice's longest-substring-wins rule resolves "mistral-medium-3.1"
  // to this entry rather than the generic "mistral" fallback.
  "mistral-medium": { inputPerMillion: 0.4, outputPerMillion: 2.0 },
  "mistral": { inputPerMillion: 2.0, outputPerMillion: 6.0 },
  // OpenAI GPT-5 — public list price estimate ($1.25 in / $10.00 out per 1M
  // tokens). Override via LLM_PRICE_TABLE_JSON for negotiated rates.
  "gpt-5": { inputPerMillion: 1.25, outputPerMillion: 10.0 },
  // OpenAI GPT-5-mini — BUGFIX: without this entry "gpt-5-mini" (and the routed
  // "openai/gpt-5-mini" used by the arbiter) resolved via longest-substring to the
  // "gpt-5" key above and was charged at FULL gpt-5 rates ($1.25/$10.00) — ~5x too
  // high. This more-specific key wins by longest-substring. OpenAI published list
  // price: $0.25/1M input, $2.00/1M output.
  // Source: https://developers.openai.com/api/docs/models/gpt-5-mini
  "gpt-5-mini": { inputPerMillion: 0.25, outputPerMillion: 2.0 },
  // OpenAI GPT-4o — had NO entry, so every provider=openai call (model "gpt-4o")
  // recorded $0 (unknown model → null cost). OpenAI published list price:
  // $2.50/1M input, $10.00/1M output. Source: https://openai.com/api/pricing
  "gpt-4o": { inputPerMillion: 2.5, outputPerMillion: 10.0 },
  // OpenAI GPT-4o-mini — had NO entry, so "gpt-4o-mini" calls recorded $0. This
  // key is longer/more-specific than "gpt-4o", so longest-substring resolves
  // "gpt-4o-mini" here, not to the "gpt-4o" entry above. Published list price:
  // $0.15/1M input, $0.60/1M output. Source: https://openai.com/api/pricing
  "gpt-4o-mini": { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  // MiniMax — had NO entry, so "MiniMax-Text-01" (normalised "minimax-text-01")
  // recorded $0. This key matches it by substring. OpenRouter list price for
  // minimax/minimax-01: $0.20/1M input, $1.10/1M output.
  // Source: https://openrouter.ai/minimax/minimax-01
  "minimax": { inputPerMillion: 0.2, outputPerMillion: 1.1 },
};

let cachedTable: PriceTable | null = null;

/**
 * Build the effective price table: built-in defaults, with any entries from the
 * LLM_PRICE_TABLE_JSON env var merged on top (env wins). Env value must be a JSON
 * object of { "<model-key>": { "inputPerMillion": <n>, "outputPerMillion": <n> } }.
 * Malformed env is ignored (warn + fall back to defaults). Cached after first call.
 */
export function loadPriceTable(): PriceTable {
  if (cachedTable) return cachedTable;
  const merged: PriceTable = {};
  for (const [k, v] of Object.entries(DEFAULT_PRICE_TABLE)) merged[k.toLowerCase()] = v;

  const rawEnv = process.env.LLM_PRICE_TABLE_JSON;
  if (rawEnv && rawEnv.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawEnv);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed as Record<string, any>)) {
          if (
            v &&
            typeof v === "object" &&
            typeof v.inputPerMillion === "number" &&
            typeof v.outputPerMillion === "number"
          ) {
            merged[k.toLowerCase()] = {
              inputPerMillion: v.inputPerMillion,
              outputPerMillion: v.outputPerMillion,
            };
          }
        }
      }
    } catch (e: any) {
      console.warn(`[llm-usage] Failed to parse LLM_PRICE_TABLE_JSON: ${e?.message || e}`);
    }
  }
  cachedTable = merged;
  return merged;
}

/** Reset the cached price table (test-only). */
export function resetPriceTableCache(): void {
  cachedTable = null;
}

/**
 * Normalise a model name for price lookup. Providers frequently prefix the model
 * id with a namespace segment (e.g. "mistralai/mistral-large", "openai/gpt-5",
 * "anthropic/claude-sonnet-4-5", "x-ai/grok-2"). The price table is keyed on the
 * bare model name, so we strip the provider namespace GENERICALLY: split on "/"
 * and keep the last segment. This is provider-agnostic — no hardcoded provider
 * list — so any "<provider>/<model>" form resolves to "<model>". Leading/trailing
 * whitespace is trimmed. Non-string input → "".
 */
export function normalizeModelName(model: string): string {
  if (!model || typeof model !== "string") return "";
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf("/");
  return (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim();
}

/**
 * Look up the price for a model name. The name is first normalised (provider
 * namespace stripped). Exact (lowercased) match first, otherwise the longest
 * table key that is a substring of the model name. Unknown → null.
 */
export function lookupPrice(model: string, table: PriceTable): ModelPrice | null {
  if (!model || typeof model !== "string") return null;
  const normalized = normalizeModelName(model);
  if (!normalized) return null;
  const m = normalized.toLowerCase();
  if (table[m]) return table[m];
  let best: { keyLen: number; price: ModelPrice } | null = null;
  for (const [key, price] of Object.entries(table)) {
    const k = key.toLowerCase();
    if (k.length > 0 && m.includes(k)) {
      if (!best || k.length > best.keyLen) best = { keyLen: k.length, price };
    }
  }
  return best ? best.price : null;
}

// ─── Cost computation ────────────────────────────────────────────────────────

export interface ComputedCost {
  inputCostUsd: number | null;
  outputCostUsd: number | null;
  totalCostUsd: number | null;
}

/**
 * Compute USD cost from parsed usage + a model name. Unknown model (no price
 * entry) → all-null cost (tokens are still logged separately). Missing token
 * counts are treated as 0 for the cost arithmetic when a price IS known.
 */
export function computeCost(usage: ParsedUsage, model: string, table?: PriceTable): ComputedCost {
  const priceTable = table ?? loadPriceTable();
  const price = lookupPrice(model, priceTable);
  if (!price) return { inputCostUsd: null, outputCostUsd: null, totalCostUsd: null };
  const inTok = usage.promptTokens ?? 0;
  const outTok = usage.completionTokens ?? 0;
  const inputCostUsd = (inTok / 1_000_000) * price.inputPerMillion;
  const outputCostUsd = (outTok / 1_000_000) * price.outputPerMillion;
  return { inputCostUsd, outputCostUsd, totalCostUsd: inputCostUsd + outputCostUsd };
}

// ─── Runtime recorder (fire-and-forget, fully swallowed) ─────────────────────

function loggingEnabled(): boolean {
  return (process.env.LLM_USAGE_LOGGING_ENABLED || "true").toLowerCase() !== "false";
}

export interface RecordUsageArgs {
  raw: any; // raw provider usage object (any shape); may be null/undefined
  model: string;
  provider: string;
  callType?: string | null;
  context?: LlmUsageContext; // explicit overrides; otherwise AsyncLocalStorage context is used
}

/**
 * Record a single LLM usage event. Fire-and-forget: never throws, never blocks
 * the caller, honours the LLM_USAGE_LOGGING_ENABLED kill-switch, and swallows
 * every failure (warn + continue) so scoring is never impacted.
 */
export function recordLlmUsage(args: RecordUsageArgs): void {
  if (!loggingEnabled()) return;
  try {
    const usage = parseUsage(args.raw);
    const cost = computeCost(usage, args.model);
    const ctx: LlmUsageContext = { ...(getLlmContext() || {}), ...(args.context || {}) };
    const callType = args.callType ?? ctx.callType ?? null;
    enqueueUsageEvent([
      ctx.workspaceId ?? null,
      ctx.batchId ?? null,
      ctx.companyId ?? null,
      ctx.frameworkId ?? null,
      args.model || null,
      args.provider || null,
      callType ?? null,
      usage.promptTokens ?? 0,
      usage.completionTokens ?? 0,
      usage.totalTokens ?? 0,
      cost.inputCostUsd,
      cost.outputCostUsd,
      cost.totalCostUsd,
    ]);
  } catch (e: any) {
    console.warn(`[llm-usage] recordLlmUsage failed (swallowed): ${e?.message || e}`);
  }
}

// ─── Batched, pool-isolated persistence ──────────────────────────────────────
// REGRESSION FIX (root cause of scoring-phase pool exhaustion): scoring makes
// ~100 LLM calls per company (36 measures × primary/fallback/arbiter). The old
// path did one fire-and-forget `pool.query` INSERT per call on the SHARED job
// pool (server/db.ts). Under concurrent scoring that flooded the pool and starved
// the ESSENTIAL connections — heartbeat, lock-renewal, status writes, the stale-
// claim reaper — so they timed out together ("Connection terminated due to
// connection timeout"). The pool (db.ts) was explicitly sized for ~1 connection
// per concurrent job; usage logging was never in that budget.
//
// This keeps full usage logging but removes the contention two ways:
//   (1) a DEDICATED small pool (max PG_USAGE_POOL_MAX, default 2), fully isolated
//       from the job pool, so usage inserts can never consume job-pool slots; and
//   (2) in-memory BUFFERING flushed as ONE multi-row INSERT on a timer / size
//       threshold, so N LLM calls cost O(1) round-trips instead of O(N)
//       concurrent checkouts.
// Telemetry stays best-effort: overflow drops oldest, flush failures are swallowed
// (never requeued → no hot-loop), and nothing here can throw into scoring.

type UsageRow = [
  number | null, number | null, number | null, number | null, // workspace, batch, company, framework
  string | null, string | null, string | null,                // model, provider, callType
  number, number, number,                                      // prompt, completion, total tokens
  number | null, number | null, number | null,                // input, output, total cost usd
];

const USAGE_COLS = 13;
const FLUSH_INTERVAL_MS = parseInt(process.env.LLM_USAGE_FLUSH_MS || "5000", 10);
const FLUSH_MAX_ROWS = parseInt(process.env.LLM_USAGE_FLUSH_ROWS || "200", 10);
const BUFFER_MAX_ROWS = parseInt(process.env.LLM_USAGE_BUFFER_MAX || "5000", 10);
const USAGE_POOL_MAX = parseInt(process.env.PG_USAGE_POOL_MAX || "2", 10);

const usageBuffer: UsageRow[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let flushing = false;
let usagePool: import("pg").Pool | null = null;
let shutdownHooked = false;
let closed = false;
// Hold the exact listener reference so closeUsagePool() can detach it. A fired
// beforeExit after close would otherwise re-open the pool via flushUsage().
let onExitHook: (() => void) | null = null;

// LEDGER INTEGRITY: a failed flush must never be silent. This module-level counter
// increments on every flush failure and is exposed via getUsageFlushFailureCount()
// so monitoring / tests can observe dropped usage-ledger writes instead of them
// vanishing into a swallowed catch.
let flushFailureCount = 0;
/** Observable count of llm-usage flush failures since process start (ledger integrity). */
export function getUsageFlushFailureCount(): number {
  return flushFailureCount;
}

// Test-only seams (ledger integrity): inject a failing pool and drive one flush so a
// write failure can be exercised deterministically without a live DB.
let usagePoolOverrideForTests: import("pg").Pool | null = null;
export function __setUsagePoolForTests(p: import("pg").Pool | null): void { usagePoolOverrideForTests = p; }
export function __flushUsageForTests(): Promise<void> { return flushUsage(); }
export function __resetUsageFlushFailureCountForTests(): void { flushFailureCount = 0; }

async function getUsagePool(): Promise<import("pg").Pool> {
  if (usagePoolOverrideForTests) return usagePoolOverrideForTests; // ledger-integrity test seam
  if (usagePool) return usagePool;
  // Lazy import so the pure functions above stay importable (e.g. in unit tests)
  // without requiring DATABASE_URL / a live pool.
  const pg = (await import("pg")).default;
  usagePool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: USAGE_POOL_MAX,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: parseInt(process.env.PG_CONNECTION_TIMEOUT_MS || "10000", 10),
  });
  // DIAGNOSTIC-ONLY (batch-1255 §6.1): tag this SEPARATE pool distinctly ("usage").
  const diag = await import("./pg-diag.js");
  diag.registerPoolForDiagnostics("usage", usagePool, USAGE_POOL_MAX);
  return usagePool;
}

/**
 * Close the dedicated usage pool and stop its flush timer (graceful shutdown /
 * integration-test teardown). The flush timer is unref()'d so it never blocks exit
 * on its own, but the pool's idle sockets do — this ends them. Safe to call when no
 * pool was ever opened (lazy), and safe to call repeatedly.
 */
export async function closeUsagePool(): Promise<void> {
  // Stop the periodic flusher and detach the exit listeners FIRST, so nothing
  // re-arms the timer or races the final drain below. (A re-opened pool was the
  // source of the lingering idle sockets that kept `node --test` alive ~30s.)
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
  if (onExitHook) {
    process.removeListener("SIGTERM", onExitHook);
    process.removeListener("SIGINT", onExitHook);
    process.removeListener("beforeExit", onExitHook);
    onExitHook = null;
  }
  shutdownHooked = false;
  // FINAL DRAIN: persist every buffered row BEFORE the pool is ended, so no
  // cost-ledger row is ever dropped on shutdown. flushUsage() no-ops while
  // `closed` is true, so the drain must run with `closed` STILL false; it is set
  // true only afterwards to block any re-open. The drain is WALL-CLOCK bounded
  // (≈5s): if the DB is unreachable it stops at the deadline, logs the count of
  // rows it could not persist, and proceeds so shutdown stays bounded.
  try {
    await drainBufferWithDeadline({
      label: "llm-usage",
      bufferLength: () => usageBuffer.length,
      flushing: () => flushing,
      flushOnce: flushUsage,
    });
  } catch { /* best-effort: teardown must never throw */ }
  // Now block any future re-open and release the pool.
  closed = true;
  const p = usagePool;
  usagePool = null;
  if (!p) return;
  try { const diag = await import("./pg-diag.js"); diag.unregisterPoolForDiagnostics("usage"); } catch { /* diagnostics optional */ }
  // Cap end() too, so an in-flight connect to a down DB cannot re-hang close.
  try { await endPoolWithCap(() => p.end()); } catch { /* already ended */ }
}

function ensureFlusher(): void {
  if (closed) return; // after teardown, never re-arm the timer or re-hook exit
  if (!flushTimer) {
    flushTimer = setInterval(() => { void flushUsage(); }, FLUSH_INTERVAL_MS);
    // Telemetry must never keep the process alive on its own.
    if (typeof flushTimer.unref === "function") flushTimer.unref();
  }
  if (!shutdownHooked) {
    shutdownHooked = true;
    onExitHook = () => { void flushUsage(); };
    process.once("SIGTERM", onExitHook);
    process.once("SIGINT", onExitHook);
    process.once("beforeExit", onExitHook);
  }
}

function enqueueUsageEvent(row: UsageRow): void {
  // Worker isolation (DESIGN.md §4): a job child opens NO usage pool; rows go to
  // the worker parent, whose buffer + pool (max PG_USAGE_POOL_MAX) persist them,
  // so the replica-wide usage connection budget is unchanged.
  if (isIsolatedChild()) { sendToParent({ t: "usage", row }); return; }
  usageBuffer.push(row);
  if (usageBuffer.length > BUFFER_MAX_ROWS) {
    const dropped = usageBuffer.length - BUFFER_MAX_ROWS;
    usageBuffer.splice(0, dropped); // drop oldest; telemetry is best-effort
    console.warn(`[llm-usage] buffer overflow; dropped ${dropped} oldest usage event(s)`);
  }
  ensureFlusher();
  if (usageBuffer.length >= FLUSH_MAX_ROWS) void flushUsage();
}

/** Worker isolation (parent side): buffer a usage row forwarded by a job child. */
export function ingestUsageRowFromChild(row: unknown): void {
  if (Array.isArray(row) && row.length === USAGE_COLS) enqueueUsageEvent(row as UsageRow);
}

/** Test-only: whether this process has instantiated its dedicated usage pool. */
export function __usagePoolCreatedForTests(): boolean {
  return usagePool !== null;
}

/** Test-only: number of rows currently buffered (not yet flushed). */
export function __usageBufferLengthForTests(): number {
  return usageBuffer.length;
}

async function flushUsage(): Promise<void> {
  if (closed) return; // never re-open the pool once teardown has started
  if (flushing || usageBuffer.length === 0) return;
  flushing = true;
  const batch = usageBuffer.splice(0, FLUSH_MAX_ROWS); // bound one INSERT's size
  try {
    // Optional experiment tag (byte-stable when unset): when LLM_USAGE_TAG is set,
    // every row this process writes carries it in run_tag so experiment spend is
    // distinguishable from production. Unset → the INSERT is byte-identical to
    // before (no run_tag column, same placeholder stride).
    const runTag = (process.env.LLM_USAGE_TAG || "").trim() || null;
    const cols = USAGE_COLS + (runTag ? 1 : 0);
    const values: any[] = [];
    const tuples: string[] = [];
    batch.forEach((r, i) => {
      const base = i * cols;
      const ph = Array.from({ length: USAGE_COLS }, (_, k) => `$${base + k + 1}`);
      if (runTag) ph.push(`$${base + USAGE_COLS + 1}`);
      tuples.push(`(${ph.join(",")})`);
      values.push(...r);
      if (runTag) values.push(runTag);
    });
    const p = await getUsagePool();
    const diag = await import("./pg-diag.js");
    const runQuery = (...args: any[]): Promise<any> =>
      diag.isPoolInstrumented("usage") ? diag.instrumentedQuery("usage", args) : (p.query as any)(...args);
    const colList = runTag
      ? `(workspace_id, batch_id, company_id, framework_id, model, provider, call_type,
          prompt_tokens, completion_tokens, total_tokens,
          input_cost_usd, output_cost_usd, total_cost_usd, run_tag)`
      : `(workspace_id, batch_id, company_id, framework_id, model, provider, call_type,
          prompt_tokens, completion_tokens, total_tokens,
          input_cost_usd, output_cost_usd, total_cost_usd)`;
    await runQuery(
      `INSERT INTO llm_usage_events
         ${colList}
       VALUES ${tuples.join(",")}`,
      values
    );
  } catch (e: any) {
    // LEDGER INTEGRITY: never fail silently. Log an ERROR with detail AND increment
    // the observable failure counter so a dropped usage-ledger write is visible to
    // monitoring. We still do NOT requeue the batch (avoids unbounded growth / hot-
    // looping when the DB is unhappy) — the rows in `batch` are intentionally dropped,
    // but the fact that a flush of `batch.length` rows failed is now recorded, not
    // swallowed. Usage logging still never breaks or slows scoring.
    flushFailureCount++;
    console.error(`[llm-usage] flush FAILED (dropped ${batch.length} row(s); failureCount=${flushFailureCount}): ${e?.message || e}`);
  } finally {
    flushing = false;
  }
}
