/**
 * Graceful worker-drain-with-timeout for shutdown (SIGTERM / deploy restart).
 *
 * WHY: the previous shutdown path force-closed the BullMQ worker
 * (`worker.close(true)`), which ABANDONS every in-flight job on every deploy.
 * A read-only analysis of 3,806 failed jobs over 30 days found that 2,673
 * (70.2%) were "Server restarted — job was orphaned" — the direct symptom of
 * that unconditional force-close. On shutdown we instead want in-flight jobs to
 * FINISH gracefully (`worker.close(false)`, which waits for active jobs), but
 * TIME-BOXED so a single stuck job can never block shutdown forever. If the
 * time-box elapses we stop waiting and proceed; the periodic reconciler reaps
 * any still-orphaned `claimed` jobs back to `pending` as the safety net.
 *
 * NOTE on BullMQ semantics (bullmq@5): `Worker.close()` memoises a single
 * closing promise (`if (this.closing) return this.closing`). Once `close(false)`
 * is in flight, a later `close(true)` just returns that same pending promise —
 * it cannot escalate to a hard force. The TIME-BOX is therefore the hard
 * guarantee that shutdown never blocks forever (identical in spirit to the
 * pre-existing 10s `Promise.race` around the force-close in teardownWorker).
 *
 * Reading `WORKER_DRAIN_TIMEOUT_MS` (with a default) is a NEW tunable; it does
 * not change any existing configuration value.
 */

/** Default drain time-box: wait up to this long for in-flight jobs to finish. */
export const DEFAULT_WORKER_DRAIN_TIMEOUT_MS = 90_000;

/**
 * Resolve the drain time-box from the environment, falling back to a sane
 * default for any missing / non-numeric / non-positive value.
 */
export function resolveDrainTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.WORKER_DRAIN_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WORKER_DRAIN_TIMEOUT_MS;
}

/** Minimal shape we need from a BullMQ Worker (kept narrow for unit testing). */
export interface ClosableWorker {
  close(force?: boolean): Promise<void>;
}

export type DrainOutcome = "drained" | "timeout";

/**
 * Attempt a graceful (non-force) close, time-boxed by `drainMs`.
 *   - resolves "drained" if in-flight jobs finish and the worker closes in time;
 *   - resolves "timeout" if the time-box elapses first (caller then proceeds and
 *     lets the reconciler reap any remaining orphaned jobs).
 * Never throws for the timeout case; a genuine close() rejection propagates.
 */
export async function drainWorkerWithTimeout(
  w: ClosableWorker,
  drainMs: number,
): Promise<DrainOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race<DrainOutcome>([
      w.close(false).then((): DrainOutcome => "drained"),
      new Promise<DrainOutcome>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), drainMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
