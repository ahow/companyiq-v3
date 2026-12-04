import Anthropic from "@anthropic-ai/sdk";
import axios from "axios";
import {
  isCreditExhaustionError,
  recordCreditExhaustion,
  resetProvider,
  isProviderTripped,
  shouldProbe,
  raiseCreditAlert,
  clearCreditAlert,
  CreditExhaustedError,
  ProviderScoringError,
} from "./credit-breaker.js";
import {
  classifyProviderError,
  shouldPauseScoring,
  pauseProvider,
  isProviderPaused,
  isRetryDue,
  resumeProvider,
  getConfiguredFallbackOrder,
  type ProviderFailureClass,
} from "./provider-resilience.js";
import { noteRateLimited, noteProviderSuccess } from "./adaptive-concurrency.js";
import { recordLlmUsage } from "./llm-usage.js";
import { recordPaidCall } from "./paid-call-attribution.js";
import { getDiagContext, type DiagContext } from "./diag-context.js";
import {
  LifecycleCancelledError,
  isLifecycleCancelledError,
  assertDispatchAllowed,
  requestAbortSignal,
} from "./lifecycle-fence.js";
import { isIsolatedChild, remoteAcquire, remoteRelease } from "./isolation-ipc.js";
import { alertOnOpenRouterError, alertOnProviderCreditAuthError } from "./openrouter-alert.js";

/** Families whose DIRECT calls we alert on for 402/401/403 credit/auth failures.
 *  openrouter has its own dedicated alert (alertOnOpenRouterError). */
const DIRECT_CREDIT_AUTH_ALERT_FAMILIES = new Set(["deepseek", "zai"]);

// ─── Key Collection Helper ───────────────────────────────────────────────────

// Collects all keys for a provider from env vars, supporting BOTH:
//   1. Numbered variants: KEY, KEY2, KEY3, ... (e.g., DEEPSEEK_API_KEY, DEEPSEEK_API_KEY2)
//   2. Comma-separated values within a single var: KEY="k1,k2,k3"
// Returns a deduplicated list of non-empty keys for round-robin rotation.
export function collectApiKeys(baseEnvName: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const addFrom = (raw: string | undefined) => {
    if (!raw) return;
    for (const part of raw.split(",").map((k) => k.trim()).filter((k) => k.length > 0)) {
      if (!seen.has(part)) {
        seen.add(part);
        keys.push(part);
      }
    }
  };
  // Base var (e.g., DEEPSEEK_API_KEY)
  addFrom(process.env[baseEnvName]);
  // Numbered variants (e.g., DEEPSEEK_API_KEY2 ... DEEPSEEK_API_KEY10)
  for (let i = 2; i <= 10; i++) {
    addFrom(process.env[`${baseEnvName}${i}`]);
  }
  return keys;
}

// ─── Global LLM Concurrency Limiter ──────────────────────────────────────────
// A single semaphore gates ALL outbound LLM calls in this process. No matter how
// many companies/documents are processed concurrently (worker concurrency ×
// in-company fetch parallelism), at most LLM_MAX_CONCURRENCY requests are in
// flight at once. This keeps the primary provider (DeepSeek) within its rate
// limit and prevents 429-storm-induced dropped scoring — protecting analysis
// quality at scale. When running multiple worker replicas, size this so that
// (LLM_MAX_CONCURRENCY × replica_count) stays within the provider's account
// limit.
const LLM_MAX_CONCURRENCY = parseInt(process.env.LLM_MAX_CONCURRENCY || "8", 10);
let llmActive = 0;
const llmWaiters: Array<() => void> = [];

// `signal` (scoring path only) makes a QUEUED wait cancellable: on abort the
// waiter is removed from the queue, its listener detached, and it rejects with
// LifecycleCancelledError without ever taking a permit. Without a signal (or
// when it never aborts) behaviour is identical to the original semaphore.
async function acquireLlmSlot(signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) throw cancellationFromSignal(signal, "llm-slot-wait");
  // Worker isolation: in a job child the per-replica permit pool lives in the
  // parent (LLM_MAX_CONCURRENCY stays a per-replica limit, not per-child).
  if (isIsolatedChild()) return remoteAcquire("llm", signal, () => cancellationFromSignal(signal, "llm-slot-wait"));
  if (llmActive < LLM_MAX_CONCURRENCY) {
    llmActive++;
    return;
  }
  if (!signal) {
    await new Promise<void>((resolve) => llmWaiters.push(resolve));
    llmActive++;
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => {
        const i = llmWaiters.indexOf(resolve);
        if (i >= 0) llmWaiters.splice(i, 1);
        reject(cancellationFromSignal(signal, "llm-slot-wait"));
      };
      llmWaiters.push(resolve);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  if (signal.aborted) {
    // Woken by a release, but aborted before this continuation ran: do not
    // take the permit; pass the wake-up on to the next queued waiter instead.
    const next = llmWaiters.shift();
    if (next) next();
    throw cancellationFromSignal(signal, "llm-slot-wait");
  }
  llmActive++;
}

/** Test-only: semaphore internals for leak / FIFO assertions. */
export const __llmSlotForTests = {
  acquire: (signal?: AbortSignal | null) => acquireLlmSlot(signal),
  release: () => releaseLlmSlot(),
  state: () => ({ active: llmActive, waiting: llmWaiters.length, max: LLM_MAX_CONCURRENCY }),
};

/**
 * Worker isolation (parent side): job-isolation.ts grants LLM permits to job
 * children from THIS process's semaphore. Same object shape as the test hook.
 */
export const llmSlotBroker = __llmSlotForTests;

function releaseLlmSlot(): void {
  if (isIsolatedChild()) { remoteRelease("llm"); return; }
  llmActive = Math.max(0, llmActive - 1);
  const next = llmWaiters.shift();
  if (next) next();
}

// ─── Attempt-scoped cancellation helpers (scoring path) ──────────────────────
// Cancellation (admin cancel, supersession, pipeline/job/discovery timeout,
// ownership loss) is NOT a provider failure: it must never be retried, never
// fail over to another provider, and never become an error/abstain score.

/** The LifecycleCancelledError carried by an aborted signal (or a fresh one). */
export function cancellationFromSignal(signal: AbortSignal | null | undefined, where: string): LifecycleCancelledError {
  const r: unknown = signal?.reason;
  if (isLifecycleCancelledError(r)) return r;
  return new LifecycleCancelledError(typeof r === "string" && r ? r : "aborted", where);
}

/** True when `error` (or the signal state) means "cancelled", not "failed". */
export function isScoringCancellation(error: unknown, signal?: AbortSignal | null): boolean {
  return isLifecycleCancelledError(error) || !!signal?.aborted;
}

/**
 * setTimeout-based sleep that rejects with LifecycleCancelledError as soon as
 * `signal` aborts. The timer is cleared and the abort listener removed in
 * `finally` on every path (resolve, abort, or already-aborted), so no timer or
 * listener outlives the call. Without a signal it is a plain sleep.
 */
export async function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) {
    await new Promise<void>((r) => setTimeout(r, ms));
    return;
  }
  if (signal.aborted) throw cancellationFromSignal(signal, "backoff");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(cancellationFromSignal(signal, "backoff"));
      timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

// [SCORING-REQ] token-attributed dispatch/settle logs. Only emitted inside a
// worker attempt (diag context with a lifecycle) so scripts stay quiet.
// SCORING_REQ_LOG = "all" (default: start + settle) | "settle" | "off".
type ScoringReqLogMeta = { measureId?: string | null };
function scoringReqLog(
  ctx: DiagContext | undefined,
  phase: "start" | "settle",
  f: { provider: string; role: string; tryN?: number; callType: string; measureId?: string | null; outcome?: string; ms?: number; reason?: string },
): void {
  if (!ctx?.lifecycle) return;
  const mode = (process.env.SCORING_REQ_LOG || "all").toLowerCase();
  if (mode === "off" || (mode === "settle" && phase === "start")) return;
  const lc = ctx.lifecycle;
  const parts = [
    `[SCORING-REQ] ${phase}`,
    `token=${lc.attemptToken ?? "-"}`,
    `job=${ctx.jobId ?? lc.jobId ?? "-"}`,
    `attempt=${ctx.attemptNumber ?? lc.attemptNumber ?? "-"}`,
    `batch=${ctx.batchId ?? lc.batchId ?? "-"}`,
    `company=${ctx.companyId ?? "-"}`,
    `measure=${f.measureId ?? "-"}`,
    `provider=${f.provider}`,
    `role=${f.role}${f.tryN != null ? `#${f.tryN}` : ""}`,
    `call=${f.callType}`,
  ];
  if (phase === "settle") {
    parts.push(`outcome=${f.outcome}`, `ms=${f.ms ?? "-"}`);
    if (f.reason) parts.push(`reason=${JSON.stringify(f.reason.slice(0, 160))}`);
  }
  const line = parts.join(" ");
  if (phase === "settle" && f.outcome !== "success") console.warn(line);
  else console.log(line);
}

// WP13-A — mirror every recordLlmUsage(...) at a paid LLM call site with a
// per-call cost-attribution row (joinable by the call's own identifiers/timestamp,
// not log order). Fully swallowed inside recordPaidCall; additive — no control-flow
// change, so pipeline outputs stay byte-identical.
function recordLlmPaidCall(f: {
  raw: any;
  model: string;
  provider: string;
  callType?: string;
  role: "primary" | "fallback";
  measureId?: string | null;
  retryCount?: number;
}): void {
  // Stage tagging fix: record the TRUE pipeline stage, not a hardcoded value.
  // callType defaults to "scoring" for every scoring call, so passing it as the
  // stage stamped stage='scoring' on essentially every LLM row regardless of
  // where in the pipeline the call actually happened (discovery / fetch / analyze
  // / score-write, set via setDiagStage). Prefer the live diag-context stage; fall
  // back to callType only for LLM calls made OUTSIDE a pipeline diag scope (e.g.
  // framework-builder calls) so those keep a meaningful label. role
  // (primary/fallback) is recorded separately and is unaffected.
  const pipelineStage = getDiagContext()?.stage ?? null;
  recordPaidCall({
    callKind: "llm",
    provider: f.provider,
    model: f.model,
    role: f.role,
    stage: pipelineStage ?? f.callType,
    measureId: f.measureId ?? null,
    rawUsage: f.raw,
    retryCount: f.retryCount ?? 0,
  });
}

// ─── Mock-provider mode (CI / offline — P0.1) ────────────────────────────────
// When enabled, EVERY provider in the registry is replaced by a MockProvider that
// returns a deterministic canned response and NEVER touches the network, so no
// test (unit or integration) can make a paid LLM/search call. Env-selected and
// OFF by default — production and local dev are entirely unaffected.
export function providerMockModeEnabled(): boolean {
  const v = (name: string) => (process.env[name] || "").trim().toLowerCase();
  return (
    v("AI_PROVIDER_MODE") === "mock" ||
    v("LLM_MOCK") === "1" || v("LLM_MOCK") === "true" ||
    v("MOCK_PROVIDERS") === "1" || v("MOCK_PROVIDERS") === "true"
  );
}

// ─── Experiment: disable provider fallback ───────────────────────────────────
// When EXPERIMENT_NO_FALLBACK is set, completeScoring retries ONLY the designated
// primary provider (bounded by SCORING_PROVIDER_RETRIES) and then throws a typed
// ProviderScoringError instead of silently falling back to another provider. This
// keeps paired-comparison arms comparable (an "off" vs "on" pair must be graded by
// the SAME provider/model). OFF by default — production and normal runs are entirely
// unaffected and keep the existing fallback behaviour.
export function experimentNoFallbackEnabled(): boolean {
  const v = (process.env.EXPERIMENT_NO_FALLBACK || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

// ─── ItemB part 1: refuse mock mode in a production / Railway runtime ─────────
// Mock mode NEVER makes real scoring calls; if it ever activated in production it
// would persist non-scores over real data. We refuse to start in that case.
//
// Detection is deliberately CONSERVATIVE: the presence of ANY Railway runtime
// marker (project/service/environment ids, deploy id, replica id, the private
// domain, …) — regardless of which environment it names — is treated as a
// production-grade runtime where mock mode must never run. NODE_ENV=production is
// also treated as production. Kept as a small, exported, side-effect-free helper
// so it is unit-testable.
export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const present = (name: string) => typeof env[name] === "string" && env[name]!.trim() !== "";
  // Any Railway runtime marker ⇒ a real Railway runtime (prod OR preview): block.
  const RAILWAY_MARKERS = [
    "RAILWAY_ENVIRONMENT",
    "RAILWAY_ENVIRONMENT_NAME",
    "RAILWAY_ENVIRONMENT_ID",
    "RAILWAY_PROJECT_ID",
    "RAILWAY_PROJECT_NAME",
    "RAILWAY_SERVICE_ID",
    "RAILWAY_SERVICE_NAME",
    "RAILWAY_DEPLOYMENT_ID",
    "RAILWAY_REPLICA_ID",
    "RAILWAY_PRIVATE_DOMAIN",
    "RAILWAY_PUBLIC_DOMAIN",
    "RAILWAY_STATIC_URL",
  ];
  if (RAILWAY_MARKERS.some(present)) return true;
  if ((env.NODE_ENV || "").trim().toLowerCase() === "production") return true;
  return false;
}

// Throws a hard startup error when mock mode is enabled inside a production/Railway
// runtime. Called at provider init (startup). Exported for unit testing.
export function assertMockModeSafe(env: NodeJS.ProcessEnv = process.env): void {
  const mockEnabled =
    ((env.AI_PROVIDER_MODE || "").trim().toLowerCase() === "mock") ||
    ["1", "true"].includes((env.LLM_MOCK || "").trim().toLowerCase()) ||
    ["1", "true"].includes((env.MOCK_PROVIDERS || "").trim().toLowerCase());
  if (mockEnabled && isProductionRuntime(env)) {
    throw new Error(
      "[ai-providers] FATAL: mock provider mode (AI_PROVIDER_MODE=mock / MOCK_PROVIDERS / LLM_MOCK) " +
      "is enabled in a production/Railway runtime. Mock mode never makes real scoring calls and would " +
      "persist non-scores over production data — refusing to start. Unset the mock flag(s) in this environment.",
    );
  }
}

// ─── Prod guard: refuse EXPERIMENT_NO_FALLBACK in a production / Railway runtime ─
// EXPERIMENT_NO_FALLBACK is a paired-experiment control: it turns OFF provider
// fallback so a stage failure aborts the company (fail-loud) instead of being
// graded by a substitute provider. That is correct for an offline experiment but
// catastrophic in production — a transient provider blip would abort real scoring
// jobs. So, exactly like the mock-mode guard above, we refuse to start the worker
// if EXPERIMENT_NO_FALLBACK is set inside a production/Railway runtime. Small,
// exported, side-effect-free so it is unit-testable.
export function assertNoFallbackSafe(env: NodeJS.ProcessEnv = process.env): void {
  const noFallbackEnabled = ["1", "true"].includes(
    (env.EXPERIMENT_NO_FALLBACK || "").trim().toLowerCase(),
  );
  if (noFallbackEnabled && isProductionRuntime(env)) {
    throw new Error(
      "[ai-providers] FATAL: EXPERIMENT_NO_FALLBACK is enabled in a production/Railway runtime. " +
      "It disables provider fallback (a stage failure aborts the company instead of being graded by " +
      "a substitute), which is an offline-experiment control only and would abort real scoring jobs on " +
      "any transient provider blip — refusing to start. Unset EXPERIMENT_NO_FALLBACK in this environment.",
    );
  }
}

// ─── ItemB part 2: unambiguous non-scoring sentinel for mock/stub responses ──
// A mock/stub provider response must NEVER be coerceable to a real score. The
// mock returns this explicit JSON sentinel for every `json:true` completion; the
// scorer (server/lib/analyzer.ts) recognises it via `isUnscoredSentinel` and
// resolves the measure to an ABSTAINED "Insufficient evidence" cell (excluded
// from the answered-measures denominator) rather than a score-0 "No".
export const UNSCORED_SENTINEL = "__CIQ_UNSCORED__";

// True when a parsed model response is the explicit non-scoring sentinel (mock /
// stub mode). Shared so analyzer and tests use one definition.
export function isUnscoredSentinel(parsed: any): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  return (
    parsed.unscored === true ||
    parsed.ciq_unscored === true ||
    parsed.verdict === UNSCORED_SENTINEL
  );
}

// ─── Provider Interface ──────────────────────────────────────────────────────

export interface AIProvider {
  name: string;
  model: string;
  family: string;
  isAvailable(): boolean;
  complete(opts: {
    system: string;
    prompt: string;
    maxTokens?: number;
    json?: boolean;
    temperature?: number;
    // When true, a truncation (hit token cap / abnormal stop) does NOT throw —
    // the provider returns whatever partial text it produced. Use ONLY for
    // conversational/prose calls (intake chat, improvement chat) where a partial
    // reply is acceptable. Leave falsy for structured-JSON calls (drafting/scoring)
    // which must stay fail-loud so truncated JSON never flows downstream.
    allowTruncated?: boolean;
    // Optional usage sink: called synchronously with the raw provider usage
    // object on a successful response (before returning), so callers can log
    // token/cost usage without changing the string return contract. Tolerant —
    // providers that don't expose usage simply never call it.
    onUsage?: (rawUsage: any) => void;
    // Optional completion-meta sink for [fb2-telemetry]: called once on a
    // successful return with the provider's finishReason/stop_reason and whether
    // the text was truncated. Purely additive — never affects the return contract.
    onMeta?: (m: { finishReason?: string | null; truncated?: boolean }) => void;
    // Optional attempt-scoped cancellation (lifecycle-fence.ts requestAbortSignal).
    // Passed straight into the transport (Anthropic SDK RequestOptions.signal /
    // axios config.signal) so an in-flight HTTP request is actually aborted.
    // Absent ⇒ identical behaviour to before.
    signal?: AbortSignal;
  }): Promise<string>;
}

// ─── Mock Provider (CI / offline only) ───────────────────────────────────────
// Returns a deterministic, schema-plausible response without any network I/O.
// Used only when providerMockModeEnabled() is true.
class MockProvider implements AIProvider {
  name: string;
  model: string;
  family: string;
  constructor(name: string, model: string, family: string) {
    this.name = name;
    this.model = model;
    this.family = family;
  }
  isAvailable(): boolean {
    return true;
  }
  async complete(opts: {
    system: string;
    prompt: string;
    maxTokens?: number;
    json?: boolean;
    temperature?: number;
    allowTruncated?: boolean;
    onUsage?: (rawUsage: any) => void;
    onMeta?: (m: { finishReason?: string | null; truncated?: boolean }) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    if (opts.signal?.aborted) {
      throw cancellationFromSignal(opts.signal, `mock:${this.name}`);
    }
    opts.onUsage?.({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, mock: true });
    opts.onMeta?.({ finishReason: "stop", truncated: false });
    // ItemB part 2: a mock JSON response must be UNAMBIGUOUSLY NON-SCORING so the
    // scorer can never coerce it to a real verdict. Previously this returned "{}"
    // which the scorer read as score 0 → a valid-looking "No" that could persist.
    // Now it returns an explicit unscored sentinel (recognised by
    // isUnscoredSentinel → abstained "Insufficient evidence", excluded from the
    // answered denominator). Prose callers still get a short no-op string.
    return opts.json
      ? JSON.stringify({
          unscored: true,
          verdict: UNSCORED_SENTINEL,
          evidenceSummary: `[mock:${this.name}] non-scoring stub — measure left unscored`,
        })
      : `[mock:${this.name}] no-op response`;
  }
}

// ─── Claude Provider ─────────────────────────────────────────────────────────

class ClaudeProvider implements AIProvider {
  name = "claude";
  model: string;
  family = "anthropic";
  private apiKeys: string[];
  private currentKeyIndex: number = 0;

  constructor(model: string = "claude-sonnet-4-5-20250929") {
    this.model = model;
    // Collect ANTHROPIC_API_KEY, ANTHROPIC_API_KEY2, ANTHROPIC_API_KEY3, ... for rotation
    this.apiKeys = collectApiKeys("ANTHROPIC_API_KEY");
  }

  private getNextKey(): string {
    if (this.apiKeys.length === 0) throw new Error("Claude not configured");
    const key = this.apiKeys[this.currentKeyIndex % this.apiKeys.length];
    this.currentKeyIndex = (this.currentKeyIndex + 1) % this.apiKeys.length;
    return key;
  }

  isAvailable(): boolean {
    return this.apiKeys.length > 0;
  }

  async complete(opts: {
    system: string;
    prompt: string;
    maxTokens?: number;
    json?: boolean;
    temperature?: number;
    allowTruncated?: boolean;
    onUsage?: (rawUsage: any) => void;
    onMeta?: (m: { finishReason?: string | null; truncated?: boolean }) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    if (this.apiKeys.length === 0) throw new Error("Claude not configured");
    // Try each available key once; rotate on rate-limit (429) or auth (401) errors
    let lastError: any;
    const attempts = Math.max(1, this.apiKeys.length);
    for (let i = 0; i < attempts; i++) {
      // FIX B: generous transport timeout + SDK-level retries. Large drafting
      // calls legitimately take 165–270s; the SDK default timeout can drop a
      // slow/throttled connection mid-stream, so we allow 600s and let the SDK
      // retry dropped/throttled requests at the transport layer before we fail.
      const client = new Anthropic({ apiKey: this.getNextKey(), timeout: 600000, maxRetries: 3 });
      try {
        // claude-sonnet-4-5 supports up to 64K output tokens.
        // Cap at 32K so we don't blow through the credit budget on runaway prompts,
        // but allow the framework drafter to request the whole 16K+ envelope it needs.
        const effectiveMaxTokens = Math.min(opts.maxTokens ?? 4096, 32000);
        const params = {
          model: this.model,
          max_tokens: effectiveMaxTokens,
          temperature: opts.temperature ?? 0,
          // NOTE: claude-sonnet-4-5 and newer models reject requests that
          // include BOTH temperature and top_p. We rely on temperature for
          // determinism and omit top_p (default is 1 anyway).
          system: opts.system,
          messages: [{ role: "user" as const, content: opts.prompt }],
        };

        // The Anthropic SDK enforces a client-side guard that THROWS
        // "Streaming is required for operations that may take longer than 10
        // minutes" for non-streaming requests whenever max_tokens exceeds
        // ~21,333 ((3600*max_tokens)/128000 > 600). Large framework-drafting
        // calls request up to 24-32K tokens, so we MUST stream those. Small
        // calls keep the existing non-streaming path to minimise change/risk.
        // Both branches return the same contract: the response's text, and a
        // single onUsage(usage) callback with the provider usage object.
        if (effectiveMaxTokens > 20000) {
          const stream = client.messages.stream(params, opts.signal ? { signal: opts.signal } : undefined);
          const response = await stream.finalMessage();
          try { opts.onUsage?.(response.usage); } catch { /* usage sink must never break scoring */ }
          // FAIL-LOUD: if the model stopped because it hit the output cap the text
          // is truncated (typically mid-string). Throw instead of returning it so
          // completeWithFallback moves to the next provider rather than passing
          // truncated JSON downstream to an opaque "Unterminated string" parse error.
          const streamBlock = response.content[0];
          const streamText = streamBlock && streamBlock.type === "text" ? streamBlock.text : "";
          if (response.stop_reason === "max_tokens") {
            // GRACEFUL DEGRADATION: conversational callers pass allowTruncated so a
            // capped reply returns its partial text instead of cascading through
            // every fallback provider (each also capped/slow) until the client aborts.
            if (opts.allowTruncated && streamText) {
              try { opts.onMeta?.({ finishReason: response.stop_reason, truncated: true }); } catch { /* telemetry must never break */ }
              return streamText;
            }
            throw new Error(`claude output truncated: hit max_tokens cap (${effectiveMaxTokens})`);
          }
          // FIX A: stream-completeness guard. A cleanly finished stream stops
          // with one of end_turn / stop_sequence / tool_use. Any other value
          // (including null/undefined) means the stream was cut mid-generation,
          // so the text is truncated — throw so completeWithFallback retries or
          // falls back rather than returning partial JSON downstream.
          const CLEAN_STOP_REASONS = ["end_turn", "stop_sequence", "tool_use"];
          if (!response.stop_reason || !CLEAN_STOP_REASONS.includes(response.stop_reason)) {
            if (opts.allowTruncated && streamText) {
              try { opts.onMeta?.({ finishReason: response.stop_reason ?? null, truncated: true }); } catch { /* telemetry must never break */ }
              return streamText;
            }
            throw new Error(`Claude streaming response ended abnormally (stop_reason=${response.stop_reason}) — likely a truncated/cut stream`);
          }
          if (streamBlock && streamBlock.type === "text") {
            try { opts.onMeta?.({ finishReason: response.stop_reason, truncated: false }); } catch { /* telemetry must never break */ }
            return streamBlock.text;
          }
          throw new Error("Unexpected response type from Claude");
        }

        const response = await client.messages.create(params, opts.signal ? { signal: opts.signal } : undefined);
        try { opts.onUsage?.(response.usage); } catch { /* usage sink must never break scoring */ }
        // FAIL-LOUD: see streaming branch above — never return cap-truncated text.
        const block = response.content[0];
        if (response.stop_reason === "max_tokens") {
          const partial = block && block.type === "text" ? block.text : "";
          if (opts.allowTruncated && partial) {
            try { opts.onMeta?.({ finishReason: response.stop_reason, truncated: true }); } catch { /* telemetry must never break */ }
            return partial;
          }
          throw new Error(`claude output truncated: hit max_tokens cap (${effectiveMaxTokens})`);
        }
        if (block.type === "text") {
          try { opts.onMeta?.({ finishReason: response.stop_reason ?? null, truncated: false }); } catch { /* telemetry must never break */ }
          return block.text;
        }
        throw new Error("Unexpected response type from Claude");
      } catch (error: any) {
        lastError = error;
        // Cancellation: never rotate keys / retry an aborted request.
        if (opts.signal?.aborted) throw error;
        const status = error.status || error.response?.status;
        if ((status === 429 || status === 401) && i < attempts - 1) {
          await abortableSleep(500, opts.signal);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }
}

class ClaudeHaikuProvider extends ClaudeProvider {
  constructor() {
    super("claude-haiku-4-5-20251001");
    this.name = "claude-haiku";
  }
}

// ─── OpenAI-Compatible Provider (DeepSeek, Mistral, Kimi, OpenAI, MiniMax) ──

class OpenAICompatibleProvider implements AIProvider {
  name: string;
  model: string;
  family: string;
  private apiKeys: string[];
  private currentKeyIndex: number = 0;
  private baseUrl: string;
  private seed: number | undefined;
  private maxOutputTokens: number;

  private extraHeaders: Record<string, string>;
  private extraBody: Record<string, any>;
  private supportsJsonMode: boolean;
  private supportsSeed: boolean;

  constructor(config: {
    name: string;
    model: string;
    family: string;
    apiKeyEnv: string;
    baseUrl: string;
    seed?: number;
    maxOutputTokens?: number;
    extraHeaders?: Record<string, string>;
    extraBody?: Record<string, any>;
    supportsJsonMode?: boolean;
    supportsSeed?: boolean;
  }) {
    this.name = config.name;
    this.model = config.model;
    this.family = config.family;
    // Collect keys for rotation, supporting both numbered variants (KEY, KEY2, KEY3)
    // and comma-separated values within a single var.
    this.apiKeys = collectApiKeys(config.apiKeyEnv);
    this.baseUrl = config.baseUrl;
    this.seed = config.seed;
    this.maxOutputTokens = config.maxOutputTokens ?? 8192;
    this.extraHeaders = config.extraHeaders ?? {};
    this.extraBody = config.extraBody ?? {};
    // JSON mode (response_format) is supported by most OpenAI-compatible APIs, but
    // not universally (e.g., MiniMax rejects response_format type json_object);
    // allow opt-out.
    this.supportsJsonMode = config.supportsJsonMode ?? true;
    // Mistral's API rejects the `seed` parameter (422 extra_forbidden); allow opt-out.
    this.supportsSeed = config.supportsSeed ?? true;
  }

  private getNextKey(): string {
    if (this.apiKeys.length === 0) throw new Error(`${this.name} not configured`);
    const key = this.apiKeys[this.currentKeyIndex % this.apiKeys.length];
    this.currentKeyIndex = (this.currentKeyIndex + 1) % this.apiKeys.length;
    return key;
  }

  isAvailable(): boolean {
    return this.apiKeys.length > 0;
  }

  async complete(opts: {
    system: string;
    prompt: string;
    maxTokens?: number;
    json?: boolean;
    temperature?: number;
    seed?: number;
    allowTruncated?: boolean;
    onUsage?: (rawUsage: any) => void;
    onMeta?: (m: { finishReason?: string | null; truncated?: boolean }) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    const body: any = {
      model: this.model,
      messages: [
        { role: "system", content: opts.system },
        { role: "user", content: opts.prompt },
      ],
      max_tokens: Math.min(opts.maxTokens ?? 4096, this.maxOutputTokens),
      temperature: opts.temperature ?? 0,
      // Note: top_p omitted intentionally. See Claude provider above — modern
      // Anthropic models reject having both temperature and top_p specified.
      // Other providers (OpenAI, DeepSeek) accept either; we standardise on
      // temperature for determinism.
    };

    // I45: Always pass seed when provider supports it — caller-provided seed takes
    // precedence, then instance default, ensuring every scoring call is seeded.
    if (this.supportsSeed) {
      const effectiveSeed = opts.seed ?? this.seed ?? 42;
      // z.ai native API (api.z.ai) deserialises `seed` as a Java signed int32
      // (max 2,147,483,647). deterministicSeed() returns an unsigned uint32
      // (readUInt32BE), so ~50% of company/measure pairs produce seed > 2^31-1
      // and z.ai rejects the whole request with HTTP 400 (Jackson "Numeric value
      // out of range of int"). Mask to the low 31 bits for the z.ai family only,
      // keeping it deterministic while staying inside the signed-int32 range.
      // DeepSeek / OpenRouter accept full uint32 seeds, so leave them untouched
      // to preserve reproducibility of their prior runs.
      body.seed = this.family === "zai" ? (effectiveSeed & 0x7fffffff) : effectiveSeed;
    }
    if (opts.json && this.supportsJsonMode) body.response_format = { type: "json_object" };
    // Additive per-provider body params (e.g. z.ai glm-4.6 `thinking` toggle).
    // Empty {} for all existing providers, so this is a no-op for them.
    Object.assign(body, this.extraBody);

    // Try each available key once; rotate on rate-limit (429) or auth (401) errors
    let lastError: any;
    const attempts = Math.max(1, this.apiKeys.length);
    for (let i = 0; i < attempts; i++) {
      const apiKey = this.getNextKey();
      try {
        const response = await axios.post(
          `${this.baseUrl}/chat/completions`,
          body,
          {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
              ...this.extraHeaders,
            },
            timeout: 120000,
            ...(opts.signal ? { signal: opts.signal } : {}),
          }
        );
        try { opts.onUsage?.(response.data?.usage); } catch { /* usage sink must never break scoring */ }
        // FAIL-LOUD: finish_reason=length means the model hit the token cap and the
        // content is truncated. Throw instead of returning it so completeWithFallback
        // moves on rather than passing truncated JSON downstream.
        const choice = response.data.choices?.[0];
        if (choice?.finish_reason === "length") {
          // GRACEFUL DEGRADATION: conversational callers accept the partial content.
          if (opts.allowTruncated && choice?.message?.content) {
            try { opts.onMeta?.({ finishReason: choice.finish_reason, truncated: true }); } catch { /* telemetry must never break */ }
            return choice.message.content;
          }
          throw new Error(`${this.name} output truncated: finish_reason=length`);
        }
        try { opts.onMeta?.({ finishReason: choice?.finish_reason ?? null, truncated: false }); } catch { /* telemetry must never break */ }
        return choice.message.content;
      } catch (error: any) {
        lastError = error;
        // Cancellation: never rotate keys / retry an aborted request.
        if (opts.signal?.aborted) throw error;
        const status = error.response?.status;
        // Only rotate to another key for rate-limit or auth errors; otherwise fail fast
        if (status === 429 || status === 401) {
          if (i < attempts - 1) {
            await abortableSleep(500, opts.signal);
            continue;
          }
        }
        throw error;
      }
    }
    throw lastError;
  }
}

// ─── Gemini Provider ─────────────────────────────────────────────────────────

class GeminiProvider implements AIProvider {
  name = "gemini";
  model = "gemini-2.5-flash";
  family = "google";
  private apiKey: string | undefined;

  constructor() {
    this.apiKey = process.env.GEMINI_API_KEY;
  }

  isAvailable(): boolean {
    return !!this.apiKey;
  }

  async complete(opts: {
    system: string;
    prompt: string;
    maxTokens?: number;
    json?: boolean;
    temperature?: number;
    allowTruncated?: boolean;
    onUsage?: (rawUsage: any) => void;
    onMeta?: (m: { finishReason?: string | null; truncated?: boolean }) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    if (!this.apiKey) throw new Error("Gemini not configured");

    const body: any = {
      contents: [{ parts: [{ text: opts.prompt }] }],
      systemInstruction: { parts: [{ text: opts.system }] },
      generationConfig: {
        temperature: opts.temperature ?? 0,
        topK: 1, // 36-B.1: deterministic sampling
        topP: 1, // I45: deterministic sampling parity with other providers
        maxOutputTokens: opts.maxTokens ?? 4096,
      },
    };

    if (opts.json) {
      body.generationConfig.responseMimeType = "application/json";
    }

    const response = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${this.apiKey}`,
      body,
      { timeout: 180000, ...(opts.signal ? { signal: opts.signal } : {}) }
    );

    try { opts.onUsage?.(response.data?.usageMetadata); } catch { /* usage sink must never break scoring */ }
    // FAIL-LOUD: finishReason=MAX_TOKENS means the model hit the output cap and the
    // text is truncated. Throw instead of returning it so completeWithFallback moves
    // on rather than passing truncated JSON downstream.
    const cand = response.data.candidates?.[0];
    if (cand?.finishReason === "MAX_TOKENS") {
      // GRACEFUL DEGRADATION: conversational callers accept the partial text.
      const partial = cand?.content?.parts?.[0]?.text;
      if (opts.allowTruncated && partial) {
        try { opts.onMeta?.({ finishReason: cand.finishReason, truncated: true }); } catch { /* telemetry must never break */ }
        return partial;
      }
      throw new Error("gemini output truncated: finishReason=MAX_TOKENS");
    }
    try { opts.onMeta?.({ finishReason: cand?.finishReason ?? null, truncated: false }); } catch { /* telemetry must never break */ }
    return cand.content.parts[0].text;
  }
}

// ─── Provider Registry ───────────────────────────────────────────────────────

const providers: Map<string, AIProvider> = new Map();

function initProviders() {
  // Claude
  const claude = new ClaudeProvider();
  providers.set("claude", claude);

  // Claude Haiku (cheap gate model)
  const haiku = new ClaudeHaikuProvider();
  providers.set("claude-haiku", haiku);

  // GPT-4o-mini (cheap, fast gate model — fallback when Claude is unavailable)
  const gpt4oMini = new OpenAICompatibleProvider({
    name: "gpt-4o-mini",
    model: "gpt-4o-mini",
    family: "openai",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: process.env.OPENAI_API_BASE || "https://api.openai.com/v1",
    seed: 42,
    maxOutputTokens: 16384,
  });
  providers.set("gpt-4o-mini", gpt4oMini);

  // DeepSeek (supports up to 8K output tokens)
  const deepseek = new OpenAICompatibleProvider({
    name: "deepseek",
    model: "deepseek-chat",
    family: "deepseek",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseUrl: "https://api.deepseek.com/v1",
    seed: 42,
    maxOutputTokens: 8192,
  });
  providers.set("deepseek", deepseek);

  // DeepSeek V4-Pro (flagship-tier; direct API). Supports JSON mode cleanly and
  // returns pure JSON with no reasoning preamble (verified), so no special
  // handling needed. Higher quality than V4-Flash at ~3x the cost.
  const deepseekPro = new OpenAICompatibleProvider({
    name: "deepseek-pro",
    model: "deepseek-v4-pro",
    family: "deepseek",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseUrl: "https://api.deepseek.com/v1",
    seed: 42,
    maxOutputTokens: 8192,
  });
  providers.set("deepseek-pro", deepseekPro);

  // OpenAI (gpt-4o supports up to 16K output tokens)
  const openai = new OpenAICompatibleProvider({
    name: "openai",
    model: "gpt-4o",
    family: "openai",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: process.env.OPENAI_API_BASE || "https://api.openai.com/v1",
    seed: 42,
    maxOutputTokens: 16384,
  });
  providers.set("openai", openai);

  // Mistral (supports up to 8K output tokens by default)
  // No baked-in fallback key: MISTRAL_API_KEY must come from the environment.
  // When it is unset, collectApiKeys() returns [] and the provider reports unavailable (P0.2).
  const mistral = new OpenAICompatibleProvider({
    name: "mistral",
    model: "mistral-large-latest",
    family: "mistral",
    apiKeyEnv: "MISTRAL_API_KEY",
    baseUrl: "https://api.mistral.ai/v1",
    maxOutputTokens: 8192,
    supportsSeed: false, // Mistral API rejects the seed parameter (422)
  });
  providers.set("mistral", mistral);

  // Gemini
  const gemini = new GeminiProvider();
  providers.set("gemini", gemini);

  // MiniMax (supports up to 16K output tokens)
  // No baked-in fallback key: MINIMAX_API_KEY must come from the environment.
  // When it is unset, collectApiKeys() returns [] and the provider reports unavailable (P0.2).
  const minimax = new OpenAICompatibleProvider({
    name: "minimax",
    model: "MiniMax-Text-01",
    family: "minimax",
    apiKeyEnv: "MINIMAX_API_KEY",
    baseUrl: "https://api.minimax.io/v1",
    maxOutputTokens: 16384,
    supportsJsonMode: false, // MiniMax rejects response_format type json_object
  });
  providers.set("minimax", minimax);

  // ─── OpenRouter (gateway to many models, incl. high-tier DeepSeek R1) ──────
  // Provides access to reasoning models (deepseek/deepseek-r1) and acts as an
  // additional redundant route for Claude/GPT/Gemini families.
  const openrouterHeaders = {
    "HTTP-Referer": "https://app-production-9929.up.railway.app",
    "X-Title": "CompanyIQ",
  };

  // Default OpenRouter route: DeepSeek V3.1 chat (fast, cheap, JSON-friendly).
  const openrouter = new OpenAICompatibleProvider({
    name: "openrouter",
    model: "deepseek/deepseek-chat-v3.1",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    maxOutputTokens: 16384,
    extraHeaders: openrouterHeaders,
  });
  providers.set("openrouter", openrouter);

  // High-tier DeepSeek reasoning model via OpenRouter (R1). Reasoning models can
  // emit non-JSON preamble, so JSON mode is disabled; the analyzer extracts JSON
  // from the response defensively.
  const deepseekR1 = new OpenAICompatibleProvider({
    name: "deepseek-r1",
    model: "deepseek/deepseek-r1-0528",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    maxOutputTokens: 16384,
    extraHeaders: openrouterHeaders,
    supportsJsonMode: false,
  });
  providers.set("deepseek-r1", deepseekR1);

  // ─── GLM-4.6 via OpenRouter ─────────────────────────────────────────────
  // Cascade stage 2: second opinion from a different architecture family
  // (Zhipu, Chinese-hosted, distinct from DeepSeek). $0.60/M in, $2.20/M out
  // on OpenRouter — near-Claude quality at ~1/7 the price. 200K context.
  const glm46 = new OpenAICompatibleProvider({
    name: "glm-4.6",
    model: "z-ai/glm-4.6",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    maxOutputTokens: 16384,
    extraHeaders: openrouterHeaders,
  });
  providers.set("glm-4.6", glm46);

  // ─── Claude Sonnet 4.5 via OpenRouter — cascade arbiter ────────────────
  // Stage 3 tiebreaker only. Fires ~15-20% of measures when DeepSeek + GLM
  // disagree. Routed via OpenRouter so we don't need a separate Anthropic key.
  // $3/M in, $15/M out — kept off the bulk path.
  const claudeArbiter = new OpenAICompatibleProvider({
    name: "claude-arbiter",
    model: "anthropic/claude-sonnet-4.5",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    maxOutputTokens: 16384,
    extraHeaders: openrouterHeaders,
  });
  providers.set("claude-arbiter", claudeArbiter);

  // ─── GPT-5 via OpenRouter — cascade_v2 arbiter (variability experiment) ────
  // Stage-3 tiebreaker for the NEW cascade (primaries deepseek + mistral-or).
  // Fires only when the two primaries disagree. Routed via OpenRouter reusing the
  // SAME OPENROUTER_API_KEY/auth as the other OpenRouter providers — no separate
  // OpenAI key, no hardcoded secret. Model id `openai/gpt-5-mini` was verified
  // present in the live OpenRouter /models listing before wiring — it is not
  // invented. Switched from `openai/gpt-5` to the mini variant to cut arbiter
  // cost (mini is substantially cheaper per token); same maxOutputTokens and
  // extraBody pass-through. Requests JSON output like the other providers.
  const gpt5Arbiter = new OpenAICompatibleProvider({
    name: "gpt5-arbiter",
    model: "openai/gpt-5-mini",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    // GPT-5 is a reasoning model on OpenRouter: give the answer headroom so the
    // reasoning trace does not starve the JSON answer (same rationale as claude).
    maxOutputTokens: 32000,
    extraHeaders: openrouterHeaders,
  });
  providers.set("gpt5-arbiter", gpt5Arbiter);

  // ─── Mistral Large 3 — cascade arbiter (PR 2) ───────────────────────────
  // Alternative to claude-arbiter. Introduced after iteration 8 audit showed
  // Claude deferred 92% of the time to DeepSeek on DeepSeek/GLM disagreements,
  // producing no independent tiebreaking value. Mistral Large 3 (mistral-large-
  // latest on Mistral's own API) is European-hosted, structurally independent
  // from both DeepSeek and GLM (Chinese) and Claude (US), and has distinct
  // training data + methodology. Same underlying model as the existing
  // "mistral" provider but registered under a dedicated name so the cascade
  // stage-3 role is clearly attributable in telemetry (`_gradedBy` strings).
  //
  // Note: MISTRAL_API_KEY is already set by the "mistral" provider block above;
  // this arbiter reuses the same env var without a fallback default here.
  const mistralArbiter = new OpenAICompatibleProvider({
    name: "mistral-arbiter",
    model: "mistral-large-latest",
    family: "mistral",
    apiKeyEnv: "MISTRAL_API_KEY",
    baseUrl: "https://api.mistral.ai/v1",
    maxOutputTokens: 8192,
    supportsSeed: false,
  });
  providers.set("mistral-arbiter", mistralArbiter);

  // ─── glm-4.6 via z.ai NATIVE API (variability experiment) ────────────────
  // Additive, opt-in provider used only when referenced by name. The default
  // "glm-4.6" provider routes through OpenRouter (which currently lands on the
  // Venice upstream, emitting a large `reasoning` block that starves the answer
  // at maxTokens<=2000 and returns content=null). z.ai's own API returns the
  // answer in `content` with reasoning kept in a separate `reasoning_content`
  // field, so content is always populated. Supports seed + json_object (tested).
  // Nothing in the production scoring path references this name, so registering
  // it does not change existing behaviour.
  const glm46Zai = new OpenAICompatibleProvider({
    name: "glm-4.6-zai",
    model: "glm-4.6",
    family: "zai",
    apiKeyEnv: "ZAI_API_KEY",
    baseUrl: "https://api.z.ai/api/paas/v4",
    seed: 42,
    // glm-4.6 is a reasoning model: it emits a large reasoning_content block
    // before the answer. At small budgets the reasoning occasionally overruns
    // max_tokens (finish_reason=length, content empty). The cap only limits —
    // actual token cost tracks the reasoning glm generates (~8k tokens), so a
    // generous cap is free insurance that the answer is always emitted.
    maxOutputTokens: 32000,
    // z.ai `thinking` toggle. Reasoning ON is faithful to glm-4.6 but slow
    // (~67s/call, occasional >120s timeouts); OFF is ~6s/call with clean JSON.
    // Default ON (faithful); set GLM_THINKING=disabled for large batch runs.
    extraBody: {
      thinking: { type: process.env.GLM_THINKING === "disabled" ? "disabled" : "enabled" },
    },
  });
  providers.set("glm-4.6-zai", glm46Zai);

  // ─── Mistral Large via OpenRouter (variability experiment) ───────────────
  // Additive, opt-in provider. The direct Mistral API keys available cannot
  // reach mistral-large-latest (tier_not_allowed / rate-limited to zero
  // throughput), but OpenRouter serves mistralai/mistral-large reliably on the
  // existing OPENROUTER_API_KEY (tested: HTTP 200, seed + json_object accepted).
  // Used to record the intended (currently prod-broken) arbiter's independent
  // verdict. Not referenced by the production cascade.
  const mistralOr = new OpenAICompatibleProvider({
    name: "mistral-or",
    model: "mistralai/mistral-large",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    maxOutputTokens: 8192,
    extraHeaders: openrouterHeaders,
  });
  providers.set("mistral-or", mistralOr);

  // ─── Mistral Medium via OpenRouter (cheaper cascade secondary) ───────────
  // Cheaper secondary intended to replace mistral-or/mistral-large in the
  // cascade: Mistral Medium lists ~ $0.40 in / $2.00 out per 1M tokens on
  // OpenRouter vs mistral-large's ~ $2.00 / $6.00. Same OpenRouter route/key as
  // the other openrouter providers (direct Railway → OpenRouter, never via
  // Abacus). The model id `mistralai/mistral-medium-3.1` was chosen from
  // OpenRouter's live catalogue. Wired into scoring by setting the
  // workspace_settings cascade_secondary value to "mistral-medium".
  const mistralMedium = new OpenAICompatibleProvider({
    name: "mistral-medium",
    model: "mistralai/mistral-medium-3.1",
    family: "openrouter",
    apiKeyEnv: "OPENROUTER_API_KEY",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    maxOutputTokens: 8192,
    extraHeaders: openrouterHeaders,
  });
  providers.set("mistral-medium", mistralMedium);

  // Kimi (moonshot supports up to 4K output tokens)
  // KIMI_API_KEY must be set via environment variable
  const kimi = new OpenAICompatibleProvider({
    name: "kimi",
    model: "moonshot-v1-32k",
    family: "kimi",
    apiKeyEnv: "KIMI_API_KEY",
    baseUrl: "https://api.moonshot.cn/v1",
    seed: 42,
    maxOutputTokens: 4096,
  });
  providers.set("kimi", kimi);

  // ItemB part 1: refuse to activate mock mode in a production/Railway runtime.
  // Throws a hard startup error BEFORE any provider is replaced.
  assertMockModeSafe();

  // CI / offline: replace every real provider with a network-free mock so no
  // test can make a paid call. OFF by default (see providerMockModeEnabled).
  if (providerMockModeEnabled()) {
    const names = Array.from(providers.keys());
    for (const name of names) {
      const real = providers.get(name)!;
      providers.set(name, new MockProvider(real.name, real.model, real.family));
    }
    console.warn(`[ai-providers] MOCK MODE active — ${names.length} providers replaced with network-free mocks (no paid calls).`);
  }
}

initProviders();

// ─── Public API ──────────────────────────────────────────────────────────────

export function getProvider(name: string): AIProvider | undefined {
  return providers.get(name);
}

/**
 * TEST-ONLY: replace the whole provider registry with `list` (mocks) and return
 * a restore function. Never called by production code. Replacing the whole
 * registry guarantees no real provider (several have default keys) can be
 * reached by the fallback chain during a unit test.
 */
export function __setProvidersForTests(list: AIProvider[]): () => void {
  const saved = new Map(providers);
  providers.clear();
  for (const p of list) providers.set(p.name, p);
  return () => {
    providers.clear();
    for (const [k, v] of saved) providers.set(k, v);
  };
}

/** TEST-ONLY: the real transport classes, for adapter-level abort tests. */
export const __providerClassesForTests = { ClaudeProvider, OpenAICompatibleProvider, GeminiProvider, MockProvider };

export function getAvailableProviders(): AIProvider[] {
  return Array.from(providers.values()).filter((p) => p.isAvailable());
}

/**
 * Returns the names of every registered provider (the keys of the provider
 * registry), sorted alphabetically. Generic — no framework/company knowledge;
 * this is just the wired provider registry, used to populate model dropdowns so
 * they always reflect what is actually available for scoring.
 */
export function listProviderNames(): string[] {
  return Array.from(providers.keys()).sort();
}

/**
 * Returns true if at least one scoring provider is available AND has not been
 * tripped (credit-exhausted) or paused. Used by the worker credit-pause gate
 * to distinguish "one provider is out of credit" (keep working, fall through)
 * from "the whole fallback chain is exhausted" (real pause).
 *
 * This is why the worker should NEVER pause on any single provider's alert:
 * OpenRouter (and other independent-billing routes) can carry the load until
 * the primary is topped up.
 */
export function hasAnyLiveScoringProvider(): boolean {
  for (const [name, p] of providers) {
    if (!p.isAvailable()) continue;
    if (isProviderTripped(name)) continue;
    if (isProviderPaused(name)) continue;
    return true;
  }
  return false;
}

export function getProviderStatus(): Record<string, { available: boolean; model: string; family: string }> {
  const status: Record<string, { available: boolean; model: string; family: string }> = {};
  for (const [name, provider] of providers) {
    status[name] = {
      available: provider.isAvailable(),
      model: provider.model,
      family: provider.family,
    };
  }
  return status;
}

export function getFallbackProviders(primaryName: string): AIProvider[] {
  const primary = providers.get(primaryName);
  if (!primary) return getAvailableProviders();
  const available = getAvailableProviders().filter(
    (p) => p.name !== primaryName && p.family !== primary.family
  );
  // Fallback ordering reflects the benchmarked quality/cost/reliability tiering
  // (see MODEL_COMPARISON.md). With DeepSeek V4-Flash as primary, prefer the
  // independent, high-grounding, reliable routes first and avoid Gemini early
  // in the chain (it rate-limits under batch load):
  //   1. openrouter  (DeepSeek V3.1 — 97% grounding, independent network path, ultra-cheap)
  //   2. openai      (GPT-4o — fast, 100% completion, independent vendor)
  //   3. claude      (premium, highest-tier reasoning)
  //   4. everything else (gpt-4o-mini, minimax, mistral, deepseek-pro, gemini, r1)
  const rank = (name: string): number => {
    if (name === "openrouter") return 0;
    if (name === "openai") return 1;
    if (name === "claude") return 2;
    if (name === "gpt-4o-mini") return 3;
    if (name === "minimax") return 4;
    if (name === "mistral") return 5;
    if (name === "deepseek-pro") return 6;
    if (name === "gemini") return 7; // de-prioritized: rate-limits under batch load
    return 8;
  };
  available.sort((a, b) => rank(a.name) - rank(b.name));
  return available;
}

export function getIndependentTieBreakerProvider(primaryName: string): AIProvider | undefined {
  const primary = providers.get(primaryName);
  if (!primary) return undefined;
  const candidates = getAvailableProviders().filter(
    (p) => p.family !== primary.family && p.name !== "claude-haiku"
  );
  if (candidates.length === 0) return undefined;
  // High-tier arbiter preference for the false-negative tie-break (see MODEL_COMPARISON.md):
  // Claude Sonnet 4.5 is the strongest independent premium reviewer (95% grounding,
  // 100% completion, balanced strictness) and is a different family from the DeepSeek
  // primary, so it is the ideal arbiter. GPT-4o is the next independent choice.
  // (DeepSeek V4-Pro is excluded here because it shares the primary's family.)
  const preferred = ["claude", "openai"];
  for (const name of preferred) {
    const match = candidates.find((p) => p.name === name);
    if (match) return match;
  }
  return candidates[0];
}

// [fb2-telemetry] Non-breaking meta surfaced alongside the text/provider result.
// Existing callers destructure { text, provider } and are unaffected; the drafting
// telemetry sidecar reads `meta` when present. Every field is optional/defensive.
export interface CompletionMeta {
  inputTokens: number | null;
  outputTokens: number | null;
  finishReason: string | null;
  truncated: boolean;
  semaphoreWaitMs: number;
}

// Defensively normalise token counts from any provider's raw usage shape.
// Anthropic: {input_tokens, output_tokens}; OpenAI-style: {prompt_tokens,
// completion_tokens}; Gemini: {promptTokenCount, candidatesTokenCount}. Never throws.
function normaliseUsageTokens(raw: any): { inputTokens: number | null; outputTokens: number | null } {
  try {
    if (!raw || typeof raw !== "object") return { inputTokens: null, outputTokens: null };
    const inputTokens =
      raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount ?? null;
    const outputTokens =
      raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount ?? null;
    return {
      inputTokens: typeof inputTokens === "number" ? inputTokens : null,
      outputTokens: typeof outputTokens === "number" ? outputTokens : null,
    };
  } catch {
    return { inputTokens: null, outputTokens: null };
  }
}

export async function completeWithFallback(
  providerName: string,
  opts: { system: string; prompt: string; maxTokens?: number; json?: boolean; temperature?: number; seed?: number; callType?: string; allowTruncated?: boolean }
): Promise<{ text: string; provider: string; meta?: CompletionMeta }> {
  // Gate every LLM call (primary + fallbacks) through the global semaphore so
  // total in-flight requests never exceed LLM_MAX_CONCURRENCY for this process.
  // [fb2-telemetry] time spent waiting for a concurrency slot (queueing pressure).
  const semStart = Date.now();
  await acquireLlmSlot();
  const semaphoreWaitMs = Date.now() - semStart;
  try {
    const result = await completeWithFallbackInner(providerName, opts);
    if (result.meta) result.meta.semaphoreWaitMs = semaphoreWaitMs;
    return result;
  } finally {
    releaseLlmSlot();
  }
}

// ─── Scoring-Specific Completion (determinism-preserving) ───────────────────
// During *scoring* LLM calls we must NOT silently jump to a different model
// family on a single transient error — that is the dominant source of cross-run
// score volatility (a one-off DeepSeek timeout flips a measure to Claude/OpenAI,
// which grades differently). Instead we retry the SAME provider with key rotation
// and exponential backoff. Only after the primary is exhausted do we optionally
// allow a single controlled cross-family fallback (so the run still completes),
// and we always return `provider` so the grader is auditable.
//
// Toggle: SCORING_STRICT_PROVIDER (default "true"). Set to "false" to restore the
// old silent-fallback behaviour. SCORING_PROVIDER_RETRIES (default 4) controls how
// many times the same provider is retried before any fallback.
export async function completeScoring(
  providerName: string,
  opts: {
    system: string; prompt: string; maxTokens?: number; json?: boolean; temperature?: number; seed?: number; callType?: string;
    // Explicit cancellation signal (tests / non-worker callers). When omitted
    // and a worker attempt lifecycle is active (diag context), an
    // attempt-scoped signal is derived via requestAbortSignal(ctx).
    signal?: AbortSignal;
    // Log attribution only ([SCORING-REQ]); never sent to the provider.
    logMeta?: ScoringReqLogMeta;
  }
): Promise<{ text: string; provider: string; model: string }> {
  const { signal: explicitSignal, logMeta, ...reqOpts } = opts;
  // Attempt-scoped cancellation. Inert (no signal, no gates, no logs) outside a
  // worker attempt, so scripts/routes keep the exact previous behaviour.
  const ctx = getDiagContext();
  const lifecycleActive = !!ctx?.lifecycle;
  const attemptSignal = !explicitSignal && lifecycleActive ? requestAbortSignal(ctx) : null;
  const signal: AbortSignal | undefined = explicitSignal ?? attemptSignal?.signal;
  const callType = reqOpts.callType ?? "scoring";
  const measureId = logMeta?.measureId ?? null;
  // Refuse dispatch when revoked (lifecycle gate) or the signal already fired.
  const gate = (where: string) => {
    if (lifecycleActive) assertDispatchAllowed(where, ctx);
    if (signal?.aborted) throw cancellationFromSignal(signal, where);
  };
  // The slot wait is cancellable via the same signal; a waiter cancelled while
  // queued never holds a permit, so it must not release one.
  let slotAcquired = false;
  try {
    await acquireLlmSlot(signal);
    slotAcquired = true;
    gate(`scoring:dispatch ${providerName}`);
    const strict = (process.env.SCORING_STRICT_PROVIDER || "true").toLowerCase() !== "false";
    if (!strict) {
      const result = await completeWithFallbackInner(providerName, { ...reqOpts, signal });
      const p = getProvider(result.provider);
      return { ...result, model: p?.model || result.provider };
    }
    const primary = getProvider(providerName);
    const retries = parseInt(process.env.SCORING_PROVIDER_RETRIES || "4", 10);
    const errors: string[] = [];
    let lastFailureClass: ProviderFailureClass = "application_error";
    if (primary?.isAvailable()) {
      // CREDIT BREAKER: if the primary is already tripped for credit exhaustion,
      // do not hammer it with full retries. Allow a single throttled probe per
      // cooldown so a top-up is auto-detected; otherwise skip straight to the
      // fallback so the run still completes (and the breaker remains raised).
      const trippedNow = isProviderTripped(primary.name);
      const allowPrimary = !trippedNow || shouldProbe(primary.name);
      const effectiveRetries = trippedNow ? 1 : retries; // probe once when tripped
      if (allowPrimary) {
        for (let attempt = 0; attempt < effectiveRetries; attempt++) {
          // Gate EVERY primary dispatch, including retries.
          gate(`scoring:primary ${primary.name} try ${attempt + 1}`);
          const t0 = Date.now();
          scoringReqLog(ctx, "start", { provider: primary.name, role: "primary", tryN: attempt + 1, callType, measureId });
          let capturedUsage: any = null;
          try {
            const text = await primary.complete({ ...reqOpts, signal, onUsage: (u) => { capturedUsage = u; } });
            if (signal?.aborted) {
              // LATE RESPONSE: the attempt was revoked while this request was in
              // flight and the transport resolved anyway. The tokens were billed,
              // so usage is still recorded (cost truth), but the text is DISCARDED.
              recordLlmUsage({ raw: capturedUsage, model: primary.model, provider: primary.name, callType });
              recordLlmPaidCall({ raw: capturedUsage, model: primary.model, provider: primary.name, callType, role: "primary", measureId, retryCount: attempt });
              throw cancellationFromSignal(signal, `scoring:primary ${primary.name} late-response`);
            }
            // Success: clear any credit breaker/alert for this provider (recovery).
            if (isProviderTripped(primary.name)) {
              resetProvider(primary.name);
              void clearCreditAlert(primary.name);
              resumeProvider(primary.name, "auto");
              console.warn(`[AI:scoring] Credit breaker CLEARED for ${primary.name} — primary call succeeded`);
            }
            noteProviderSuccess();
            recordLlmUsage({ raw: capturedUsage, model: primary.model, provider: primary.name, callType });
            recordLlmPaidCall({ raw: capturedUsage, model: primary.model, provider: primary.name, callType, role: "primary", measureId, retryCount: attempt });
            scoringReqLog(ctx, "settle", { provider: primary.name, role: "primary", tryN: attempt + 1, callType, measureId, outcome: "success", ms: Date.now() - t0 });
            return { text, provider: primary.name, model: primary.model };
          } catch (error: any) {
            // CANCELLATION bypasses ALL normal error handling: no classification,
            // no credit breaker, no backoff, no retry, no fallback.
            if (isScoringCancellation(error, signal)) {
              const c = isLifecycleCancelledError(error) ? error : cancellationFromSignal(signal, `scoring:primary ${primary.name}`);
              scoringReqLog(ctx, "settle", { provider: primary.name, role: "primary", tryN: attempt + 1, callType, measureId, outcome: "aborted", ms: Date.now() - t0, reason: c.reason });
              throw c;
            }
            scoringReqLog(ctx, "settle", { provider: primary.name, role: "primary", tryN: attempt + 1, callType, measureId, outcome: "error", ms: Date.now() - t0, reason: String(error?.message || error) });
            const failureClass = classifyProviderError(error);
            // Fire-and-forget direct-provider credit/auth alert (402/401/403) for
            // DeepSeek / GLM-z.ai primary calls. Auth failures are NOT caught by the
            // credit breaker below, so without this they would surface no alert.
            if (DIRECT_CREDIT_AUTH_ALERT_FAMILIES.has(primary.family)) void alertOnProviderCreditAuthError(error, primary.name);
            lastFailureClass = failureClass;
            if (failureClass === "rate_limited") noteRateLimited();
            const isCredit = failureClass === "quota_exhausted";
            const msg = `${primary.name}(try ${attempt + 1}/${effectiveRetries})[${failureClass}]: ${error.message || error.response?.data?.error?.message || 'unknown error'}`;
            errors.push(msg);
            console.warn(`[AI:scoring] ${msg}`);
            if (isCredit) {
              // Credit exhaustion cannot be fixed by retrying. Record it; if this
              // trips the breaker, raise the shared alert and stop retrying the
              // primary immediately.
              const newlyTripped = recordCreditExhaustion(primary.name);
              if (newlyTripped) {
                pauseProvider(primary.name, "quota_exhausted");
                void raiseCreditAlert(
                  primary.name,
                  `${primary.name} API credit/quota exhausted (HTTP 402). Scoring paused to avoid wasted calls. Top up the ${primary.name} account to resume.`
                );
                console.error(`[AI:scoring] CREDIT BREAKER TRIPPED for ${primary.name} — raising alert and pausing primary scoring`);
              }
              break; // do not keep retrying a 402
            }
            // Non-credit transient error: exponential backoff before retry.
            // I45: Remove random jitter from scoring backoff — deterministic retry timing
            // Interruptible: resolves early (rejects with LifecycleCancelledError)
            // the moment the attempt is revoked; identical delay otherwise.
            const backoff = Math.min(8000, 500 * Math.pow(2, attempt));
            await abortableSleep(backoff, signal);
          }
        }
      } else {
        errors.push(`${primary.name}: credit breaker tripped (probe throttled)`);
        lastFailureClass = "quota_exhausted";
      }
    } else {
      errors.push(`${providerName}: not available`);
    }

    // EXPERIMENT_NO_FALLBACK: for paired-comparison runs the arm must be graded
    // ONLY by its designated primary provider. The primary has already exhausted
    // its bounded retries above; rather than contaminating the arm by falling back
    // to a different provider/model, abort this call with a typed error so the
    // caller can exclude (abort) the company for this arm. Default off → the
    // fallback chain below runs exactly as before in production / normal runs.
    if (experimentNoFallbackEnabled()) {
      throw new ProviderScoringError(
        providerName,
        lastFailureClass,
        `[EXPERIMENT_NO_FALLBACK] primary ${providerName} exhausted after retries; fallback disabled: ${errors.join(' | ')}`,
      );
    }

    // Configuration-driven fallback: use PROVIDER_FALLBACK_ORDER to determine
    // which providers to try, in deterministic order.
    const configuredOrder = getConfiguredFallbackOrder();
    const trippedSet = new Set<string>();
    for (const [name] of providers) {
      if (isProviderTripped(name) || isProviderPaused(name)) trippedSet.add(name);
    }
    // Build fallback chain: configured order, excluding primary and tripped
    const fallbackChain: AIProvider[] = [];
    for (const name of configuredOrder) {
      if (name === providerName) continue;
      if (trippedSet.has(name)) continue;
      const p = getProvider(name);
      if (p?.isAvailable()) fallbackChain.push(p);
    }
    // Also include any available providers not in configured order (safety net)
    const fallbacksLegacy = getFallbackProviders(providerName);
    for (const fb of fallbacksLegacy) {
      if (!fallbackChain.some(p => p.name === fb.name) && !trippedSet.has(fb.name)) {
        fallbackChain.push(fb);
      }
    }

    for (const fallback of fallbackChain) {
      // Gate EVERY fallback dispatch.
      gate(`scoring:fallback ${fallback.name}`);
      const t0 = Date.now();
      scoringReqLog(ctx, "start", { provider: fallback.name, role: "fallback", callType, measureId });
      let capturedUsage: any = null;
      try {
        const text = await fallback.complete({ ...reqOpts, signal, onUsage: (u) => { capturedUsage = u; } });
        if (signal?.aborted) {
          recordLlmUsage({ raw: capturedUsage, model: fallback.model, provider: fallback.name, callType });
          recordLlmPaidCall({ raw: capturedUsage, model: fallback.model, provider: fallback.name, callType, role: "fallback", measureId, retryCount: 0 });
          throw cancellationFromSignal(signal, `scoring:fallback ${fallback.name} late-response`);
        }
        console.warn(`[AI:scoring] PRIMARY ${providerName} EXHAUSTED — graded by fallback ${fallback.name} (auditable variance source)`);
        noteProviderSuccess();
        recordLlmUsage({ raw: capturedUsage, model: fallback.model, provider: fallback.name, callType });
        recordLlmPaidCall({ raw: capturedUsage, model: fallback.model, provider: fallback.name, callType, role: "fallback", measureId, retryCount: 0 });
        scoringReqLog(ctx, "settle", { provider: fallback.name, role: "fallback", callType, measureId, outcome: "success", ms: Date.now() - t0 });
        return { text, provider: fallback.name, model: fallback.model };
      } catch (error: any) {
        if (isScoringCancellation(error, signal)) {
          const c = isLifecycleCancelledError(error) ? error : cancellationFromSignal(signal, `scoring:fallback ${fallback.name}`);
          scoringReqLog(ctx, "settle", { provider: fallback.name, role: "fallback", callType, measureId, outcome: "aborted", ms: Date.now() - t0, reason: c.reason });
          throw c;
        }
        scoringReqLog(ctx, "settle", { provider: fallback.name, role: "fallback", callType, measureId, outcome: "error", ms: Date.now() - t0, reason: String(error?.message || error) });
        const fbClass = classifyProviderError(error);
        // Fire-and-forget openrouter credit/auth-error alert (never awaited, never
        // throws into the scoring path). No-op unless this is an openrouter
        // provider AND the error is a 402/credit or 401/403/auth failure.
        if (fallback.family === "openrouter") void alertOnOpenRouterError(error);
        else if (DIRECT_CREDIT_AUTH_ALERT_FAMILIES.has(fallback.family)) void alertOnProviderCreditAuthError(error, fallback.name);
        if (fbClass === "rate_limited") noteRateLimited();
        errors.push(`${fallback.name}[${fbClass}]: ${error.message || 'unknown error'}`);
        lastFailureClass = fbClass;
        if (fbClass === "quota_exhausted") {
          recordCreditExhaustion(fallback.name);
          pauseProvider(fallback.name, "quota_exhausted");
        }
      }
    }

    // ALL providers failed. If the dominant failure is quota, throw a typed error
    // so the caller can distinguish provider failure from application error and
    // NEVER convert it to a zero score.
    if (lastFailureClass === "quota_exhausted") {
      throw new ProviderScoringError(providerName, "quota_exhausted", `All scoring providers quota-exhausted: ${errors.join(' | ')}`);
    }
    throw new ProviderScoringError(providerName, lastFailureClass, `All scoring providers failed: ${errors.join(' | ')}`);
  } finally {
    attemptSignal?.dispose();
    if (slotAcquired) releaseLlmSlot();
  }
}

async function completeWithFallbackInner(
  providerName: string,
  opts: { system: string; prompt: string; maxTokens?: number; json?: boolean; temperature?: number; seed?: number; callType?: string; allowTruncated?: boolean; signal?: AbortSignal }
): Promise<{ text: string; provider: string; meta?: CompletionMeta }> {
  // `signal` is only ever set by completeScoring's non-strict path; for
  // completeWithFallback callers it is undefined and every check below is inert.
  const signal = opts.signal;
  const errors: string[] = [];
  const primary = getProvider(providerName);
  if (primary?.isAvailable()) {
    try {
      // [fb2-telemetry] capture usage + finishReason/truncation without changing
      // the return contract. All defensive: any missing value becomes null/false.
      let capturedUsage: any = null;
      let capturedMeta: { finishReason?: string | null; truncated?: boolean } = {};
      const text = await primary.complete({
        ...opts,
        onUsage: (u) => { capturedUsage = u; },
        onMeta: (m) => { capturedMeta = m; },
      });
      recordLlmUsage({ raw: capturedUsage, model: primary.model, provider: primary.name, callType: opts.callType });
      recordLlmPaidCall({ raw: capturedUsage, model: primary.model, provider: primary.name, callType: opts.callType, role: "primary", retryCount: 0 });
      const toks = normaliseUsageTokens(capturedUsage);
      return {
        text,
        provider: primary.name,
        meta: { ...toks, finishReason: capturedMeta.finishReason ?? null, truncated: Boolean(capturedMeta.truncated), semaphoreWaitMs: 0 },
      };
    } catch (error: any) {
      if (signal && isScoringCancellation(error, signal)) throw isLifecycleCancelledError(error) ? error : cancellationFromSignal(signal, `fallback-inner:${primary.name}`);
      const msg = `${primary.name}: ${error.message || error.response?.data?.error?.message || 'unknown error'}`;
      errors.push(msg);
      console.warn(`[AI] ${msg}, trying fallbacks`);
    }
  } else {
    errors.push(`${providerName}: not available`);
  }

  const fallbacks = getFallbackProviders(providerName);
  for (const fallback of fallbacks) {
    if (signal?.aborted) throw cancellationFromSignal(signal, `fallback-inner:${fallback.name}`);
    try {
      let capturedUsage: any = null;
      let capturedMeta: { finishReason?: string | null; truncated?: boolean } = {};
      const text = await fallback.complete({
        ...opts,
        onUsage: (u) => { capturedUsage = u; },
        onMeta: (m) => { capturedMeta = m; },
      });
      recordLlmUsage({ raw: capturedUsage, model: fallback.model, provider: fallback.name, callType: opts.callType });
      recordLlmPaidCall({ raw: capturedUsage, model: fallback.model, provider: fallback.name, callType: opts.callType, role: "fallback", retryCount: 0 });
      const toks = normaliseUsageTokens(capturedUsage);
      return {
        text,
        provider: fallback.name,
        meta: { ...toks, finishReason: capturedMeta.finishReason ?? null, truncated: Boolean(capturedMeta.truncated), semaphoreWaitMs: 0 },
      };
    } catch (error: any) {
      if (signal && isScoringCancellation(error, signal)) throw isLifecycleCancelledError(error) ? error : cancellationFromSignal(signal, `fallback-inner:${fallback.name}`);
      if (fallback.family === "openrouter") void alertOnOpenRouterError(error);
      else if (DIRECT_CREDIT_AUTH_ALERT_FAMILIES.has(fallback.family)) void alertOnProviderCreditAuthError(error, fallback.name);
      const msg = `${fallback.name}: ${error.message || error.response?.data?.error?.message || 'unknown error'}`;
      errors.push(msg);
      console.warn(`[AI] Fallback ${msg}`);
    }
  }

  throw new Error(`All AI providers failed: ${errors.join(' | ')}`);
}
