/**
 * OpenRouter fallback alerting
 * ──────────────────────────────────────────────────────────────────────────────
 * Scoring normally lands on the deepseek primary and cascades
 * deepseek → GLM → openrouter only on failure. Production should rarely reach
 * openrouter, so heavy openrouter usage, or an openrouter credit/auth failure,
 * signals a provider outage or mis-config that an operator must see.
 *
 * Two alerts, both raised through the SAME persisted-alert channel the credit
 * breaker uses (storage.setSystemAlert → system_alerts table, deduped on `kind`):
 *
 *   (a) RATE alert  — more than OPENROUTER_FALLBACK_RATE_THRESHOLD (default 10%)
 *       of scoring calls in a rolling OPENROUTER_FALLBACK_WINDOW_MINUTES window
 *       (default 60 min) were served by openrouter. Evaluated periodically from
 *       paid_call_events (see checkOpenRouterFallbackRate); wired into the
 *       reconciler tick.
 *   (b) ERROR alert — an openrouter credit-exhaustion (HTTP 402 / insufficient
 *       credits) or authentication failure (HTTP 401/403 / auth) occurred.
 *       Raised immediately at the openrouter call site in ai-providers.ts.
 *
 * Both alerts are rate-limited in-process to at most once per
 * OPENROUTER_ALERT_DEDUP_MS (default 1 hour) PER KIND so a storm of fallbacks or
 * errors cannot spam the channel. (storage.setSystemAlert additionally dedupes on
 * `kind` at the DB layer, refreshing the active row rather than inserting.)
 *
 * The module is written so the core logic is DB/provider-free and unit-testable:
 * the alert sender and the paid-call counts are injected via an optional deps
 * object; production defaults wire them to storage + a paid_call_events query.
 */

import { isCreditExhaustionError } from "./credit-breaker.js";

// ─── Config (env-overridable, sensible defaults) ──────────────────────────────
export const OPENROUTER_FALLBACK_ALERT_ENABLED =
  (process.env.OPENROUTER_FALLBACK_ALERT_ENABLED || "true").toLowerCase() !== "false";
/** Fire the rate alert when openrouter share STRICTLY exceeds this fraction. */
export const OPENROUTER_FALLBACK_RATE_THRESHOLD = (() => {
  const v = parseFloat(process.env.OPENROUTER_FALLBACK_RATE_THRESHOLD || "0.10");
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.10;
})();
/** Rolling window (minutes) over which the share is computed. */
export const OPENROUTER_FALLBACK_WINDOW_MINUTES = (() => {
  const v = parseInt(process.env.OPENROUTER_FALLBACK_WINDOW_MINUTES || "60", 10);
  return Number.isFinite(v) && v > 0 ? v : 60;
})();
/** Minimum scoring-call sample in the window before the rate alert can fire
 *  (guards against a 1-of-2 blip reading as 50%). */
export const OPENROUTER_FALLBACK_MIN_SAMPLE = (() => {
  const v = parseInt(process.env.OPENROUTER_FALLBACK_MIN_SAMPLE || "20", 10);
  return Number.isFinite(v) && v >= 0 ? v : 20;
})();
/** Per-kind in-process dedup interval (ms). Default 1 hour. */
export const OPENROUTER_ALERT_DEDUP_MS = (() => {
  const v = parseInt(process.env.OPENROUTER_ALERT_DEDUP_MS || "3600000", 10);
  return Number.isFinite(v) && v > 0 ? v : 3_600_000;
})();
/** Provider names that count as "served by openrouter". Default just "openrouter"
 *  (the tail of the deepseek→GLM→openrouter chain). Override to include other
 *  openrouter-routed provider names if the chain changes. */
export const OPENROUTER_PROVIDER_NAMES = (process.env.OPENROUTER_PROVIDER_NAMES || "openrouter")
  .split(",").map((s) => s.trim()).filter(Boolean);

export const OPENROUTER_RATE_ALERT_KIND = "openrouter_fallback_rate";
export const OPENROUTER_ERROR_ALERT_KIND = "openrouter_error";

// ─── Direct-provider (DeepSeek / GLM-z.ai) credit/auth alert config ────────────
/** Master switch for the direct-provider credit/auth error alert. */
export const PROVIDER_CREDIT_AUTH_ALERT_ENABLED =
  (process.env.PROVIDER_CREDIT_AUTH_ALERT_ENABLED || "true").toLowerCase() !== "false";
export const PROVIDER_CREDIT_AUTH_ALERT_PREFIX = "provider_credit_auth_error";
/** Alert kind for a direct provider credit/auth failure, namespaced per provider
 *  so setSystemAlert's per-kind dedup gives us per-provider dedup for free. */
export function providerCreditAuthAlertKind(provider: string): string {
  return `${PROVIDER_CREDIT_AUTH_ALERT_PREFIX}:${provider.toLowerCase()}`;
}
/** Providers with NO auto-recharge — a credit failure means scoring silently
 *  degrades until someone tops the account up. Used to enrich the alert message. */
const NO_AUTO_RECHARGE_PROVIDERS = new Set(
  (process.env.PROVIDER_NO_AUTO_RECHARGE || "deepseek,deepseek-pro,deepseek-r1")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);

// ─── DeepSeek low-balance check config ─────────────────────────────────────────
export const DEEPSEEK_BALANCE_CHECK_ENABLED =
  (process.env.DEEPSEEK_BALANCE_CHECK_ENABLED || "true").toLowerCase() !== "false";
/** Raise the low-balance alert when DeepSeek total_balance drops below this (USD). */
export const DEEPSEEK_LOW_BALANCE_USD = (() => {
  const v = parseFloat(process.env.DEEPSEEK_LOW_BALANCE_USD || "10");
  return Number.isFinite(v) && v >= 0 ? v : 10;
})();
/** Minimum spacing between balance checks (ms). Default 24h — "daily". */
export const DEEPSEEK_BALANCE_CHECK_INTERVAL_MS = (() => {
  const v = parseInt(process.env.DEEPSEEK_BALANCE_CHECK_INTERVAL_MS || "86400000", 10);
  return Number.isFinite(v) && v > 0 ? v : 86_400_000;
})();
export const DEEPSEEK_BALANCE_ENDPOINT =
  process.env.DEEPSEEK_BALANCE_ENDPOINT || "https://api.deepseek.com/user/balance";
export const DEEPSEEK_LOW_BALANCE_ALERT_KIND = "deepseek_low_balance";

// ─── Error classification ─────────────────────────────────────────────────────

const AUTH_MESSAGE_SIGNATURES = [
  "unauthorized",
  "unauthenticated",
  "invalid api key",
  "invalid_api_key",
  "no auth credentials",
  "authentication",
  "auth error",
  "forbidden",
];

/** HTTP status extracted from an axios-style / SDK / plain error, as a number. */
function statusOf(error: any): number | null {
  const s =
    error?.status ??
    error?.response?.status ??
    error?.statusCode ??
    error?.response?.data?.error?.code;
  const n = typeof s === "string" ? parseInt(s, 10) : s;
  return Number.isFinite(n) ? (n as number) : null;
}

/** True for an authentication/authorization failure (HTTP 401/403 or an auth
 *  message signature). A 403 that is purely a content/policy block without an
 *  auth signature still counts as auth here (openrouter returns 401/403 for key
 *  problems); callers scope this to openrouter so the blast radius is small. */
export function isAuthError(error: any): boolean {
  if (!error) return false;
  const status = statusOf(error);
  if (status === 401 || status === 403) return true;
  const haystacks: string[] = [];
  if (typeof error.message === "string") haystacks.push(error.message);
  const data = error.response?.data;
  if (data) {
    if (typeof data === "string") haystacks.push(data);
    else {
      try { haystacks.push(JSON.stringify(data)); } catch { /* ignore */ }
      if (typeof data.error?.message === "string") haystacks.push(data.error.message);
      if (typeof data.error?.type === "string") haystacks.push(data.error.type);
    }
  }
  const blob = haystacks.join(" \u0001 ").toLowerCase();
  if (!blob) return false;
  return AUTH_MESSAGE_SIGNATURES.some((sig) => blob.includes(sig));
}

/** True for an openrouter credit-exhaustion (402/insufficient credits — reusing
 *  the credit-breaker classifier) OR an auth failure (401/403/auth). */
export function isCreditOrAuthError(error: any): boolean {
  return isCreditExhaustionError(error) || isAuthError(error);
}

// ─── In-process per-kind dedup ────────────────────────────────────────────────
const lastSentAt = new Map<string, number>();

/** Reset dedup state (tests only). */
export function __resetOpenRouterAlertDedupForTests(): void {
  lastSentAt.clear();
}

// ─── Alert sender ─────────────────────────────────────────────────────────────

export type AlertSender = (opts: { kind: string; provider?: string; message: string }) => Promise<void> | void;

export type RaiseDeps = {
  /** Persist/raise the alert. Defaults to storage.setSystemAlert. */
  setAlert?: AlertSender;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
  /** Dedup interval override (ms). Defaults to OPENROUTER_ALERT_DEDUP_MS. */
  dedupMs?: number;
};

async function defaultSetAlert(opts: { kind: string; provider?: string; message: string }): Promise<void> {
  const storage = await import("../storage.js");
  if (typeof (storage as any).setSystemAlert === "function") {
    await (storage as any).setSystemAlert({ kind: opts.kind, provider: opts.provider, message: opts.message, active: true });
  }
}

/**
 * Raise an openrouter alert of `kind`, rate-limited per kind. Returns true if the
 * alert was actually sent (i.e. not suppressed by the dedup window). Never throws
 * — a failing sender is swallowed (alerting must never break scoring).
 */
export async function raiseOpenRouterAlert(
  kind: string,
  message: string,
  provider: string | undefined,
  deps: RaiseDeps = {},
): Promise<boolean> {
  return raiseDedupedAlert(kind, message, provider, OPENROUTER_FALLBACK_ALERT_ENABLED, deps);
}

/**
 * Core deduped-alert raiser shared by every alert in this module. Rate-limited per
 * `kind`; returns true iff the alert was actually sent (not suppressed by dedup or
 * the `enabled` gate). Never throws — a failing sender is swallowed so alerting can
 * never break scoring or the reconciler.
 */
async function raiseDedupedAlert(
  kind: string,
  message: string,
  provider: string | undefined,
  enabled: boolean,
  deps: RaiseDeps = {},
): Promise<boolean> {
  if (!enabled) return false;
  const now = (deps.now || Date.now)();
  const dedupMs = deps.dedupMs ?? OPENROUTER_ALERT_DEDUP_MS;
  const last = lastSentAt.get(kind);
  if (last != null && now - last < dedupMs) return false; // suppressed
  lastSentAt.set(kind, now);
  try {
    await (deps.setAlert || defaultSetAlert)({ kind, provider, message });
    return true;
  } catch (e: any) {
    console.warn(`[openrouter-alert] failed to raise ${kind}: ${e?.message || e}`);
    return false;
  }
}

/**
 * Fire the direct-provider credit/auth alert for a DeepSeek or GLM (z.ai) call
 * that returned HTTP 402 (credit) or 401/403 (auth). No-op unless the error is a
 * credit/auth failure. Namespaced + deduped per provider. Safe to call
 * fire-and-forget from the scoring hot path.
 */
export async function alertOnProviderCreditAuthError(
  error: any,
  provider: string,
  deps: RaiseDeps = {},
): Promise<boolean> {
  if (!isCreditOrAuthError(error)) return false;
  const credit = isCreditExhaustionError(error);
  const status = credit ? "credit/insufficient-funds (HTTP 402)" : "authentication (HTTP 401/403)";
  const noRecharge = NO_AUTO_RECHARGE_PROVIDERS.has(provider.toLowerCase())
    ? ` NOTE: ${provider} has NO auto-recharge — scoring will silently degrade until the account is topped up.`
    : "";
  const detail = String(error?.message || error?.response?.data?.error?.message || "unknown").slice(0, 300);
  const message =
    `${provider} returned a ${status} error on a direct scoring call.${noRecharge} Detail: ${detail}`;
  return raiseDedupedAlert(
    providerCreditAuthAlertKind(provider),
    message,
    provider,
    PROVIDER_CREDIT_AUTH_ALERT_ENABLED,
    deps,
  );
}

// ─── DeepSeek low-balance check ─────────────────────────────────────────────────

export type DeepSeekBalanceInfo = { currency?: string; total_balance?: string | number };
export type DeepSeekBalanceResponse = { is_available?: boolean; balance_infos?: DeepSeekBalanceInfo[] };

export type BalanceCheckDeps = {
  /** Fetch the raw DeepSeek balance payload. Defaults to an HTTP GET of the
   *  balance endpoint with the configured key. Returns null if unconfigured /
   *  unreachable (the check then skips gracefully). */
  fetchBalance?: () => Promise<DeepSeekBalanceResponse | null>;
  setAlert?: AlertSender;
  now?: () => number;
  dedupMs?: number;
  threshold?: number;
  /** Minimum spacing between actual checks (ms). Defaults to 24h. */
  intervalMs?: number;
  /** Force the check to run even if the daily interval has not elapsed (tests). */
  force?: boolean;
};

export type BalanceCheckResult = {
  ran: boolean;            // false if skipped (disabled / interval not elapsed / unconfigured)
  skippedReason?: string;
  usdBalance: number | null;
  isAvailable: boolean | null;
  belowThreshold: boolean;
  fired: boolean;
};

let lastBalanceCheckAt: number | null = null;

/** Reset the daily-interval gate (tests only). */
export function __resetDeepSeekBalanceGateForTests(): void {
  lastBalanceCheckAt = null;
}

/** Default HTTP fetch of the DeepSeek balance endpoint. Reads the key from the
 *  same env vars ai-providers.ts uses (DEEPSEEK_API_KEY / numbered variants).
 *  Returns null (skip) when no key is configured. Never prints the key. */
async function defaultFetchBalance(): Promise<DeepSeekBalanceResponse | null> {
  const key =
    process.env.DEEPSEEK_API_KEY ||
    process.env.DEEPSEEK_API_KEY2 ||
    process.env.DEEPSEEK_API_KEY3 ||
    "";
  if (!key) return null;
  const resp = await fetch(DEEPSEEK_BALANCE_ENDPOINT, {
    method: "GET",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (!resp.ok) throw new Error(`deepseek balance HTTP ${resp.status}`);
  return (await resp.json()) as DeepSeekBalanceResponse;
}

/** Pick the USD total_balance from a DeepSeek balance payload (falls back to the
 *  first balance_info if no USD row exists). Returns null if unparseable. */
export function parseDeepSeekUsdBalance(payload: DeepSeekBalanceResponse | null): number | null {
  if (!payload || !Array.isArray(payload.balance_infos) || payload.balance_infos.length === 0) return null;
  const usd =
    payload.balance_infos.find((b) => (b.currency || "").toUpperCase() === "USD") ||
    payload.balance_infos[0];
  const n = typeof usd.total_balance === "string" ? parseFloat(usd.total_balance) : usd.total_balance;
  return Number.isFinite(n as number) ? (n as number) : null;
}

/**
 * Daily DeepSeek low-balance check. Runs at most once per `intervalMs` (default
 * 24h); on each actual run it fetches the balance and raises the
 * `deepseek_low_balance` alert when the account is unavailable or the USD balance
 * is below the threshold. Skips gracefully (ran:false) when disabled, throttled,
 * or when no balance can be read (e.g. no key configured). Never throws.
 */
export async function checkDeepSeekBalanceDaily(deps: BalanceCheckDeps = {}): Promise<BalanceCheckResult> {
  const empty = (reason: string): BalanceCheckResult => ({
    ran: false, skippedReason: reason, usdBalance: null, isAvailable: null, belowThreshold: false, fired: false,
  });
  if (!DEEPSEEK_BALANCE_CHECK_ENABLED) return empty("disabled");
  const now = (deps.now || Date.now)();
  const intervalMs = deps.intervalMs ?? DEEPSEEK_BALANCE_CHECK_INTERVAL_MS;
  if (!deps.force && lastBalanceCheckAt != null && now - lastBalanceCheckAt < intervalMs) {
    return empty("interval-not-elapsed");
  }
  lastBalanceCheckAt = now;

  let payload: DeepSeekBalanceResponse | null;
  try {
    payload = await (deps.fetchBalance || defaultFetchBalance)();
  } catch (e: any) {
    console.warn(`[openrouter-alert] deepseek balance fetch failed (non-fatal): ${e?.message || e}`);
    return empty("fetch-error");
  }
  if (payload == null) return empty("unconfigured");

  const threshold = deps.threshold ?? DEEPSEEK_LOW_BALANCE_USD;
  const usdBalance = parseDeepSeekUsdBalance(payload);
  const isAvailable = typeof payload.is_available === "boolean" ? payload.is_available : null;
  const belowThreshold = usdBalance != null && usdBalance < threshold;
  const shouldAlert = isAvailable === false || belowThreshold;

  let fired = false;
  if (shouldAlert) {
    const balStr = usdBalance != null ? `$${usdBalance.toFixed(2)}` : "unknown";
    const availStr = isAvailable === false ? " DeepSeek reports the account is NOT available for API calls." : "";
    const message =
      `DeepSeek balance low: ${balStr} USD (threshold $${threshold.toFixed(2)}).${availStr} ` +
      `DeepSeek has NO auto-recharge — top up before the balance reaches zero or scoring will silently degrade.`;
    fired = await raiseDedupedAlert(DEEPSEEK_LOW_BALANCE_ALERT_KIND, message, "deepseek", DEEPSEEK_BALANCE_CHECK_ENABLED, {
      setAlert: deps.setAlert, now: deps.now, dedupMs: deps.dedupMs,
    });
  }
  return { ran: true, usdBalance, isAvailable, belowThreshold, fired };
}

/**
 * Fire the ERROR alert for an openrouter credit/auth failure. No-op unless the
 * error is a credit-exhaustion or auth failure. Rate-limited per kind. Safe to
 * call fire-and-forget from the scoring hot path.
 */
export async function alertOnOpenRouterError(error: any, deps: RaiseDeps = {}): Promise<boolean> {
  if (!isCreditOrAuthError(error)) return false;
  const credit = isCreditExhaustionError(error);
  const kindLabel = credit ? "credit/insufficient-funds (HTTP 402)" : "authentication (HTTP 401/403)";
  const detail = String(error?.message || error?.response?.data?.error?.message || "unknown").slice(0, 300);
  const message =
    `OpenRouter ${kindLabel} error during scoring fallback — openrouter is the last provider in the ` +
    `deepseek→GLM→openrouter chain, so this can stall scoring. Detail: ${detail}`;
  return raiseOpenRouterAlert(OPENROUTER_ERROR_ALERT_KIND, message, "openrouter", deps);
}

// ─── Rolling-window rate check ────────────────────────────────────────────────

export type ScoringCallCounts = { total: number; openrouter: number };

export type RateCheckDeps = {
  /** Return scoring-call counts over the last `windowMinutes`. Defaults to a
   *  paid_call_events query. */
  getCounts?: (windowMinutes: number, openrouterProviders: string[]) => Promise<ScoringCallCounts>;
  setAlert?: AlertSender;
  now?: () => number;
  dedupMs?: number;
  threshold?: number;
  windowMinutes?: number;
  minSample?: number;
};

export type RateCheckResult = {
  total: number;
  openrouter: number;
  share: number;
  threshold: number;
  windowMinutes: number;
  exceeded: boolean;
  fired: boolean;       // alert actually sent (false if suppressed by dedup or below min sample)
  belowMinSample: boolean;
};

/** Default paid_call_events-backed counts: scoring LLM calls in the window, and
 *  how many were served by an openrouter provider. */
async function defaultGetCounts(windowMinutes: number, openrouterProviders: string[]): Promise<ScoringCallCounts> {
  const { db } = await import("../db.js");
  const { sql } = await import("drizzle-orm");
  const providersLower = openrouterProviders.map((p) => p.toLowerCase());
  const r = await db.execute(sql`
    SELECT
      COUNT(*)::bigint AS total,
      COUNT(*) FILTER (WHERE lower(provider) = ANY(${providersLower}::text[]))::bigint AS openrouter
    FROM paid_call_events
    WHERE call_kind = 'llm'
      AND stage = 'scoring'
      AND emit_ts > now() - (${windowMinutes} || ' minutes')::interval
  `);
  const row = (r.rows as any[])[0] || {};
  return { total: Number(row.total || 0), openrouter: Number(row.openrouter || 0) };
}

/**
 * Evaluate the rolling-window openrouter fallback share and raise the RATE alert
 * when it STRICTLY exceeds the threshold (and the sample is large enough).
 * Returns the computed result regardless of whether an alert fired.
 */
export async function checkOpenRouterFallbackRate(deps: RateCheckDeps = {}): Promise<RateCheckResult> {
  const threshold = deps.threshold ?? OPENROUTER_FALLBACK_RATE_THRESHOLD;
  const windowMinutes = deps.windowMinutes ?? OPENROUTER_FALLBACK_WINDOW_MINUTES;
  const minSample = deps.minSample ?? OPENROUTER_FALLBACK_MIN_SAMPLE;
  const getCounts = deps.getCounts || defaultGetCounts;

  const { total, openrouter } = await getCounts(windowMinutes, OPENROUTER_PROVIDER_NAMES);
  const share = total > 0 ? openrouter / total : 0;
  const belowMinSample = total < minSample;
  const exceeded = share > threshold;

  let fired = false;
  if (OPENROUTER_FALLBACK_ALERT_ENABLED && exceeded && !belowMinSample) {
    const pct = (share * 100).toFixed(1);
    const thr = (threshold * 100).toFixed(1);
    const message =
      `OpenRouter served ${openrouter}/${total} (${pct}%) of scoring calls in the last ` +
      `${windowMinutes} min, exceeding the ${thr}% fallback threshold. Production should rarely ` +
      `reach openrouter (deepseek→GLM→openrouter) — check deepseek/GLM health and credits.`;
    fired = await raiseOpenRouterAlert(OPENROUTER_RATE_ALERT_KIND, message, "openrouter", {
      setAlert: deps.setAlert, now: deps.now, dedupMs: deps.dedupMs,
    });
  }
  return { total, openrouter, share, threshold, windowMinutes, exceeded, fired, belowMinSample };
}
