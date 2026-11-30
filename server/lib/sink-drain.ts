// Shared shutdown-drain helper for the buffered cost/telemetry sinks
// (llm-usage, paid-call-attribution, stage-profile-sink). Follow-up to #68.
//
// WHY THIS EXISTS
// Each sink buffers rows in memory and flushes them as one multi-row INSERT. On
// close we must DRAIN the buffer (write the rows out) BEFORE ending the pool so a
// buffered-but-unflushed cost-ledger row is never dropped (the #68 contract).
//
// But the drain must be WALL-CLOCK bounded. If the DB is unreachable, a single
// flush blocks for connectionTimeoutMillis (default 10s via PG_CONNECTION_TIMEOUT_MS)
// and pool.end() then waits on the in-flight connect — so a naive "flush until the
// buffer empties" loop can hang shutdown for tens of seconds. A bounded shutdown
// that may drop the rows it could not write within the deadline is the accepted
// tradeoff (reviewer-agreed): we log the count of rows left behind and proceed.
//
// The three close sites are near-identical, so this subtle Promise-race-with-an-
// unref'd-timer logic lives in ONE place that is unit-tested directly, rather than
// being copy-pasted (and silently diverging) across three modules.

/** Default drain budget — "about 5 seconds" per the reviewer. */
export const DEFAULT_DRAIN_DEADLINE_MS = parseInt(
  process.env.SINK_DRAIN_DEADLINE_MS || "5000",
  10,
);

/** Cap for pool.end() so an in-flight connect to a down DB cannot re-hang close. */
export const DEFAULT_END_CAP_MS = parseInt(
  process.env.SINK_POOL_END_CAP_MS || "1000",
  10,
);

/**
 * Resolve when `p` settles OR after `ms`, whichever is first — never rejects, and
 * the timer is unref()'d so it can never by itself keep the process alive. A `p`
 * that outlives the timer is simply abandoned (its own error handling swallows the
 * eventual rejection).
 */
function raceDeadline(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(done, Math.max(0, ms));
    if (timer && typeof timer.unref === "function") timer.unref();
    p.then(done, done);
  });
}

export interface DrainResult {
  /** Rows still buffered (never attempted) when the drain returned. */
  remaining: number;
  /** True if the drain stopped because the deadline elapsed (shutdown was bounded). */
  timedOut: boolean;
}

/**
 * Drain a sink's buffer by repeatedly calling `flushOnce`, bounded by a wall-clock
 * deadline. Each flush is itself raced against the remaining budget, so a single
 * flush blocked on a dead DB connection cannot overrun the deadline. When the
 * deadline is hit, a warning records the count of rows that could not be persisted.
 *
 * `flushOnce` is expected to splice rows out of the buffer before awaiting its
 * write (the sinks do) and to swallow its own errors; this helper never throws.
 */
export async function drainBufferWithDeadline(opts: {
  label: string;
  bufferLength: () => number;
  flushing: () => boolean;
  flushOnce: () => Promise<void>;
  deadlineMs?: number;
}): Promise<DrainResult> {
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DRAIN_DEADLINE_MS;
  const deadline = Date.now() + deadlineMs;
  let guard = 0;
  while (opts.bufferLength() > 0 && Date.now() < deadline && guard++ < 10000) {
    if (opts.flushing()) {
      // Another flush is in flight (e.g. the periodic timer's): yield, then
      // re-check the clock — never block past the deadline waiting on it.
      await raceDeadline(new Promise((r) => setImmediate(r)), deadline - Date.now());
      continue;
    }
    const budget = deadline - Date.now();
    if (budget <= 0) break;
    await raceDeadline(opts.flushOnce(), budget);
  }
  const remaining = opts.bufferLength();
  const timedOut = Date.now() >= deadline;
  if (timedOut) {
    console.warn(
      `[${opts.label}] close: drain deadline (${deadlineMs}ms) reached — ` +
        `${remaining} buffered row(s) could not be persisted (plus any in-flight batch); ` +
        `proceeding to end() so shutdown stays bounded`,
    );
  }
  return { remaining, timedOut };
}

/**
 * End a pg Pool but never let a hung end() (in-flight connect to a down DB) re-hang
 * shutdown. In the healthy case pool.end() resolves in milliseconds and this returns
 * immediately; only when the DB is unreachable does the cap abandon the wait.
 */
export async function endPoolWithCap(
  end: () => Promise<void>,
  capMs: number = DEFAULT_END_CAP_MS,
): Promise<void> {
  await raceDeadline(Promise.resolve().then(end), capMs);
}
