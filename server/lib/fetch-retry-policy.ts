// ─── Fetch retry policy (Item 11e, fix #1) ──────────────────────────────────
// General, topic-agnostic classification of whether a fetch error is worth
// retrying, plus a capped exponential-backoff-with-jitter delay computation.
//
// Motivation (from the item11e read-only analysis): the existing fetchWithRetry
// loop retried on EVERY thrown error, so a hard 404 burned the full attempt
// budget (and, for slow timeouts, minutes of per-document time budget) even
// though it can never succeed. This module isolates the "should I retry?"
// decision so transient failures (timeouts, 429, 5xx, connection resets) are
// retried with backoff + jitter + a cap, while hard client errors
// (400/401/403/404/410) short-circuit immediately.
//
// Pure and network-free so it is unit-testable in isolation. It reads status /
// error codes off a shape compatible with an Axios error but does not depend on
// axios, so any fetch client can reuse it.

export type FetchErrorClass =
  | "timeout"
  | "connection"
  | "rate-limited" // HTTP 429
  | "server-error" // HTTP 5xx
  | "client-error" // HTTP 4xx (not 429) — hard, do NOT retry
  | "unknown";

export interface ClassifiedFetchError {
  retryable: boolean;
  klass: FetchErrorClass;
  status: number | null;
}

// HTTP status codes that are hard client errors — retrying cannot help.
// 408 (Request Timeout) and 429 (Too Many Requests) are deliberately NOT here:
// those ARE worth retrying.
const HARD_CLIENT_STATUSES = new Set([400, 401, 403, 404, 405, 410, 451]);

// Node / network-layer error codes that indicate a transient condition.
const TRANSIENT_CODES = new Set([
  "ECONNABORTED", // axios timeout
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN", // transient DNS
  "ENETUNREACH",
  "EPIPE",
  "ERR_NETWORK",
  "ERR_BAD_RESPONSE", // malformed/short response from an overloaded origin
]);

/**
 * Extract an HTTP status code from an Axios-style error, if any.
 */
export function statusOf(error: any): number | null {
  const s = error?.response?.status ?? error?.status;
  return typeof s === "number" ? s : null;
}

/**
 * Decide whether a fetch error should be retried.
 *
 * Rules (general, host-agnostic):
 *  - HTTP 429 (rate limited)          → retry (transient).
 *  - HTTP 5xx (server error)          → retry (transient).
 *  - HTTP 4xx other than 429/408      → DO NOT retry (hard client error).
 *  - Timeout (ECONNABORTED/ETIMEDOUT) → retry.
 *  - Connection errors (reset/refused/DNS) → retry.
 *  - No response + no recognised code  → retry once-style "unknown" (treated as
 *    retryable, because a bare network blip is usually transient); callers still
 *    bound this by maxAttempts.
 */
export function classifyFetchError(error: any): ClassifiedFetchError {
  const status = statusOf(error);

  if (status != null) {
    if (status === 429) return { retryable: true, klass: "rate-limited", status };
    if (status === 408) return { retryable: true, klass: "timeout", status };
    if (status >= 500) return { retryable: true, klass: "server-error", status };
    if (HARD_CLIENT_STATUSES.has(status) || (status >= 400 && status < 500)) {
      return { retryable: false, klass: "client-error", status };
    }
  }

  const code = String(error?.code || "").toUpperCase();
  if (code === "ECONNABORTED" || code === "ETIMEDOUT") {
    return { retryable: true, klass: "timeout", status };
  }
  if (TRANSIENT_CODES.has(code)) {
    return { retryable: true, klass: "connection", status };
  }

  // Axios marks timeouts via message when code is absent on some versions.
  const msg = String(error?.message || "").toLowerCase();
  if (msg.includes("timeout") || msg.includes("timed out")) {
    return { retryable: true, klass: "timeout", status };
  }

  return { retryable: true, klass: "unknown", status };
}

/**
 * Capped exponential backoff with full jitter.
 *
 *   base * 2^attempt, clamped to `cap`, plus uniform jitter in [0, jitterMax].
 *
 * `rng` is injectable so the computation is deterministic under test.
 */
export function computeBackoffDelay(
  attempt: number,
  opts: { baseMs?: number; capMs?: number; jitterMaxMs?: number; rng?: () => number } = {},
): number {
  const base = opts.baseMs ?? 2000;
  const cap = opts.capMs ?? 30000;
  const jitterMax = opts.jitterMaxMs ?? 1500;
  const rng = opts.rng ?? Math.random;
  const exp = base * Math.pow(2, Math.max(0, attempt));
  const capped = Math.min(exp, cap);
  const jitter = Math.floor(rng() * jitterMax);
  return capped + jitter;
}
