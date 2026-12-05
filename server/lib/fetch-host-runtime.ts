// ─── Fetch host runtime: pacing + time-windowed circuit breaker (item11e) ────
// Two per-host runtime controls used by the fetch path, kept out of the engine
// so they are unit-testable with an injectable clock and reset between tests:
//
//   1. Pacing  — a per-host MINIMUM INTERVAL between successive requests, so a
//      regulator like SEC/EDGAR (Fair Access: up to 10 req/s) is never hammered.
//      Interval comes from policy.rateLimitMsPerHost (DATA, not code); a host
//      with no entry is not paced (interval 0) — FAIL OPEN.
//
//   2. Circuit breaker — a TIME-WINDOWED, AUTO-RESETTING per-host breaker. After
//      `failureThreshold` failures inside `windowMs`, the host circuit OPENS for
//      `cooldownMs`; once the cooldown elapses it goes HALF-OPEN (one probe is
//      allowed); a success closes it, a failure re-opens it. This is deliberately
//      DISTINCT from a permanent per-run lockout: SEC is never locked out for the
//      remainder of a run — the breaker always re-probes after the cooldown.
//
// Both structures are keyed by registrable host and are process-local. Pure
// decision logic (`decideCircuit`) is separated from the mutable registry so it
// can be tested directly.

import { hostOf, hostMatches } from "./source-provenance.js";
import { getFetchHostPolicy, type FetchHostPolicy } from "./fetch-host-policy.js";

// ─── Pacing ──────────────────────────────────────────────────────────────────

const _lastRequestAt = new Map<string, number>();

/** Resolve the minimum request interval (ms) for a host from policy. 0 = unpaced. */
export function minIntervalForHost(
  host: string,
  policy: FetchHostPolicy = getFetchHostPolicy(),
): number {
  let best = 0;
  for (const [entry, ms] of Object.entries(policy.rateLimitMsPerHost)) {
    if (hostMatches(host, entry) && ms > best) best = ms;
  }
  return best;
}

/**
 * Compute how long (ms) a request to `url` must wait to respect the host's
 * minimum interval, and RESERVE the slot (records the scheduled send time so
 * concurrent callers queue behind each other). Returns 0 when unpaced.
 * `now` is injectable for tests.
 */
export function reserveHostSlot(
  url: string,
  policy: FetchHostPolicy = getFetchHostPolicy(),
  now: number = Date.now(),
): number {
  const host = hostOf(url);
  if (!host) return 0;
  const interval = minIntervalForHost(host, policy);
  if (interval <= 0) return 0;
  const last = _lastRequestAt.get(host) ?? 0;
  const earliest = Math.max(now, last + interval);
  _lastRequestAt.set(host, earliest);
  return Math.max(0, earliest - now);
}

/** Await the pacing delay for `url` (no-op when unpaced). */
export async function paceHost(
  url: string,
  policy: FetchHostPolicy = getFetchHostPolicy(),
): Promise<void> {
  const wait = reserveHostSlot(url, policy);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

// ─── Time-windowed circuit breaker ───────────────────────────────────────────

export interface CircuitConfig {
  failureThreshold: number; // failures within the window needed to open
  windowMs: number; // rolling window for counting failures
  cooldownMs: number; // how long the circuit stays open before half-open
}

export const DEFAULT_CIRCUIT_CONFIG: CircuitConfig = {
  failureThreshold: Number(process.env.FETCH_CIRCUIT_THRESHOLD || 5),
  windowMs: Number(process.env.FETCH_CIRCUIT_WINDOW_MS || 60_000),
  cooldownMs: Number(process.env.FETCH_CIRCUIT_COOLDOWN_MS || 30_000),
};

export interface CircuitState {
  failures: number[]; // timestamps of recent failures (within window)
  openedAt: number | null; // when the circuit last opened (null = closed)
}

export type CircuitVerdict = "closed" | "open" | "half-open";

const _circuits = new Map<string, CircuitState>();

function getState(host: string): CircuitState {
  let s = _circuits.get(host);
  if (!s) {
    s = { failures: [], openedAt: null };
    _circuits.set(host, s);
  }
  return s;
}

/**
 * Pure decision: given the current state, config and clock, is the circuit
 * closed (allow), open (block), or half-open (allow a single probe)? Never
 * mutates state. Exposed for unit testing.
 */
export function decideCircuit(
  state: CircuitState,
  config: CircuitConfig,
  now: number,
): CircuitVerdict {
  if (state.openedAt == null) return "closed";
  if (now - state.openedAt >= config.cooldownMs) return "half-open";
  return "open";
}

/**
 * Whether a request to `url` may proceed right now. A side effect: when a
 * half-open probe is allowed, the open timer is cleared so the probe's outcome
 * (recordHostSuccess / recordHostFailure) decides the next state. FAIL OPEN:
 * a threshold of <= 0 disables the breaker entirely.
 */
export function canRequestHost(
  url: string,
  config: CircuitConfig = DEFAULT_CIRCUIT_CONFIG,
  now: number = Date.now(),
): boolean {
  if (config.failureThreshold <= 0) return true;
  const host = hostOf(url);
  if (!host) return true;
  const s = getState(host);
  const verdict = decideCircuit(s, config, now);
  if (verdict === "open") return false;
  if (verdict === "half-open") {
    // Allow exactly one probe: clear the open flag and the stale failure window.
    s.openedAt = null;
    s.failures = [];
  }
  return true;
}

/** Record a failed fetch for the host; opens the circuit once the threshold is hit. */
export function recordHostFailure(
  url: string,
  config: CircuitConfig = DEFAULT_CIRCUIT_CONFIG,
  now: number = Date.now(),
): void {
  if (config.failureThreshold <= 0) return;
  const host = hostOf(url);
  if (!host) return;
  const s = getState(host);
  s.failures = s.failures.filter((t) => now - t < config.windowMs);
  s.failures.push(now);
  if (s.failures.length >= config.failureThreshold) {
    s.openedAt = now;
  }
}

/** Record a successful fetch for the host; closes the circuit. */
export function recordHostSuccess(url: string): void {
  const host = hostOf(url);
  if (!host) return;
  const s = _circuits.get(host);
  if (s) {
    s.failures = [];
    s.openedAt = null;
  }
}

/** Test helper: clear all pacing + circuit state. */
export function resetFetchHostRuntime(): void {
  _lastRequestAt.clear();
  _circuits.clear();
}
