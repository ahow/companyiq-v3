// ─── P0.3 · Timeout-deadline single source of truth ─────────────────────────
//
// WHY THIS MODULE EXISTS (the "timeout inversion").
// Two independent timeouts guard a company analysis job:
//   1. the PIPELINE deadline (server/lib/pipeline.ts) — when it fires, the
//      pipeline is supposed to STOP gracefully, flush whatever measure scores
//      it has computed so far (F3 abort-flush → analysisStatus='partial'), and
//      return a terminal-but-saved result.
//   2. the per-job WATCHDOG (server/worker.ts raceWithWatchdog / the isolated
//      parent-kill timer) — a last-resort backstop that HARD-KILLS the job and
//      discards everything.
//
// In production (batch 2780) these were configured as two unrelated env vars:
//   PIPELINE_TIMEOUT_MS = 4500000 (75 min)   JOB_TIMEOUT_MS = 3300000 (55 min)
// so the watchdog (55 min) fired BEFORE the pipeline deadline (75 min). 11 of 21
// heavy jobs were killed at "Job watchdog timeout after 3300000ms" and the
// pipeline's partial-save path NEVER ran — all partial work was lost. That is the
// inversion this module removes.
//
// THE FIX: derive the watchdog FROM the pipeline deadline (+ a safety margin) so
// the ordering can never silently invert, and expose an assertion that fails fast
// if it ever does. The ordering this guarantees is, strictly increasing:
//
//   pipelineDeadlineMs  (SOFT — flush partial scores, return success/partial)
//     <  pipelineHardTimeoutMs  (= soft + flush grace; HARD backstop that marks
//                                the job 'failed' if the flush itself wedges)
//     <  jobWatchdogMs  (= hard + watchdog margin; last-resort kill)
//
// NAMED, CONFIGURABLE SETTINGS (all optional; sensible prod-sized defaults):
//   PIPELINE_DEADLINE_MS    soft deadline (primary knob). Default 4_200_000 (70m).
//   PIPELINE_FLUSH_GRACE_MS time allowed for the partial-save flush to complete
//                           after the soft deadline. Default 180_000 (3m).
//   JOB_WATCHDOG_MARGIN_MS  margin between the hard backstop and the watchdog.
//                           Default 300_000 (5m).
//   PIPELINE_TIMEOUT_MS     LEGACY/back-compat: historically the single hard
//                           pipeline ceiling. If set (and PIPELINE_DEADLINE_MS is
//                           not), it is treated as the HARD backstop and the soft
//                           deadline is derived as hard - flush grace. Kept so the
//                           existing isolation tests and prod env keep working.
//   JOB_TIMEOUT_MS          LEGACY/back-compat: explicit watchdog override. Only
//                           honoured when it is > the hard backstop; otherwise it
//                           is CLAMPED UP to the derived safe value (with a loud
//                           warning) so a stale prod value can never re-introduce
//                           the inversion on deploy.
//
// DEFAULT SIZING JUSTIFICATION (production concurrency, NOT a solo run):
//   batch 2780 ran at worker concurrency ~20; heavy jobs took 30–55 min and MANY
//   hit the old 55-min wall (true completion > 55 min). A solo GERDAU run was
//   ~29 min and is deliberately NOT used. A 70-min soft deadline gives heavy jobs
//   realistic headroom to FINISH at production concurrency; jobs that exceed it
//   time out gracefully and save partial work. Hard backstop 73 min, watchdog
//   78 min follow by derivation.

export const DEFAULT_PIPELINE_DEADLINE_MS = 4_200_000; // 70 min — prod-concurrency sized
export const DEFAULT_PIPELINE_FLUSH_GRACE_MS = 180_000; // 3 min — partial-save headroom
export const DEFAULT_JOB_WATCHDOG_MARGIN_MS = 300_000; // 5 min — backstop → watchdog gap

export interface ResolvedDeadlines {
  /** SOFT deadline: flush partial scores and return a terminal-but-saved result. */
  pipelineDeadlineMs: number;
  /** HARD backstop = soft + flush grace: marks the job 'failed' if the flush wedges. */
  pipelineHardTimeoutMs: number;
  /** Effective grace between the soft deadline and the hard backstop (hard - soft). */
  pipelineFlushGraceMs: number;
  /** Per-job watchdog (last-resort kill) = hard + margin, unless a larger explicit value is set. */
  jobWatchdogMs: number;
  /** Configured margin between the hard backstop and the watchdog. */
  jobWatchdogMarginMs: number;
  /** True when the watchdog was derived (no valid explicit JOB_TIMEOUT_MS override). */
  derivedWatchdog: boolean;
  /** True when an explicit JOB_TIMEOUT_MS was too low and had to be clamped up. */
  clampedWatchdog: boolean;
  /** Human-readable warnings (e.g. a clamped stale watchdog) for the caller to log. */
  warnings: string[];
}

function intEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Resolve the full deadline hierarchy from env (defaults to process.env). Pure:
 * no side effects, no logging — the caller decides what to do with `warnings`.
 */
export function resolveDeadlines(env: NodeJS.ProcessEnv = process.env): ResolvedDeadlines {
  const flushGrace = intEnv(env.PIPELINE_FLUSH_GRACE_MS, DEFAULT_PIPELINE_FLUSH_GRACE_MS);
  const margin = intEnv(env.JOB_WATCHDOG_MARGIN_MS, DEFAULT_JOB_WATCHDOG_MARGIN_MS);

  let softMs: number;
  let hardMs: number;
  if (env.PIPELINE_DEADLINE_MS !== undefined && env.PIPELINE_DEADLINE_MS !== "") {
    // Preferred knob: the soft deadline is configured directly.
    softMs = intEnv(env.PIPELINE_DEADLINE_MS, DEFAULT_PIPELINE_DEADLINE_MS);
    hardMs = softMs + flushGrace;
  } else if (env.PIPELINE_TIMEOUT_MS !== undefined && env.PIPELINE_TIMEOUT_MS !== "") {
    // Back-compat: PIPELINE_TIMEOUT_MS was historically the single hard ceiling
    // (and several isolation tests pin pipelineTimeoutMs() to echo it exactly), so
    // treat it as the HARD backstop and derive the soft deadline below it.
    hardMs = intEnv(env.PIPELINE_TIMEOUT_MS, DEFAULT_PIPELINE_DEADLINE_MS + flushGrace);
    softMs = hardMs > flushGrace ? hardMs - flushGrace : Math.max(1, Math.floor(hardMs / 2));
  } else {
    softMs = DEFAULT_PIPELINE_DEADLINE_MS;
    hardMs = softMs + flushGrace;
  }
  const effectiveGrace = hardMs - softMs;

  const derivedWatchdogMs = hardMs + margin;
  let jobWatchdogMs = derivedWatchdogMs;
  let derivedWatchdog = true;
  let clampedWatchdog = false;
  const warnings: string[] = [];

  if (env.JOB_TIMEOUT_MS !== undefined && env.JOB_TIMEOUT_MS !== "") {
    const explicit = intEnv(env.JOB_TIMEOUT_MS, derivedWatchdogMs);
    if (explicit > hardMs) {
      jobWatchdogMs = explicit;
      derivedWatchdog = false;
    } else {
      jobWatchdogMs = derivedWatchdogMs;
      clampedWatchdog = true;
      warnings.push(
        `JOB_TIMEOUT_MS=${explicit}ms is <= the pipeline hard backstop (${hardMs}ms); ` +
          `clamped UP to the derived safe watchdog ${derivedWatchdogMs}ms so the pipeline can ` +
          `save partial work before the watchdog fires (P0.3 timeout-inversion guard). ` +
          `Set JOB_TIMEOUT_MS > ${hardMs}ms or unset it to derive from PIPELINE_DEADLINE_MS.`,
      );
    }
  }

  return {
    pipelineDeadlineMs: softMs,
    pipelineHardTimeoutMs: hardMs,
    pipelineFlushGraceMs: effectiveGrace,
    jobWatchdogMs,
    jobWatchdogMarginMs: margin,
    derivedWatchdog,
    clampedWatchdog,
    warnings,
  };
}

/**
 * Fail-fast invariant guard. THROWS if the resolved deadlines are not strictly
 * ordered soft < hard < watchdog. Called at worker startup (and in the unit test)
 * so a mis-derived or hand-constructed inversion can never run silently in prod.
 */
export function assertDeadlineOrdering(d: ResolvedDeadlines): void {
  if (!(d.pipelineDeadlineMs > 0)) {
    throw new Error(`[deadlines] pipelineDeadlineMs must be > 0 (got ${d.pipelineDeadlineMs})`);
  }
  if (!(d.pipelineHardTimeoutMs > d.pipelineDeadlineMs)) {
    throw new Error(
      `[deadlines] timeout inversion: pipeline hard backstop (${d.pipelineHardTimeoutMs}ms) must be ` +
        `> the soft pipeline deadline (${d.pipelineDeadlineMs}ms). Increase PIPELINE_FLUSH_GRACE_MS.`,
    );
  }
  if (!(d.jobWatchdogMs > d.pipelineHardTimeoutMs)) {
    throw new Error(
      `[deadlines] timeout inversion: job watchdog (${d.jobWatchdogMs}ms) must be > the pipeline hard ` +
        `backstop (${d.pipelineHardTimeoutMs}ms) so the pipeline saves partial work before the watchdog ` +
        `hard-kills the job. Raise JOB_TIMEOUT_MS/JOB_WATCHDOG_MARGIN_MS or lower PIPELINE_DEADLINE_MS.`,
    );
  }
}

/**
 * Convenience: one-line human summary for startup logs. Renders each deadline in
 * MINUTES (with the exact ms in parentheses) so a production boot line unambiguously
 * shows e.g. "pipeline soft=72m (4320000ms) → hard=75m (4500000ms) → watchdog=80m
 * (4800000ms) (grace 3m; margin 5m; derived, CLAMPED)". Minutes are rounded to one
 * decimal only when not whole, so clean prod values read as whole minutes.
 */
export function describeDeadlines(d: ResolvedDeadlines): string {
  const fmt = (ms: number) => {
    const mins = ms / 60000;
    const minStr = Number.isInteger(mins) ? `${mins}m` : `${mins.toFixed(1)}m`;
    return `${minStr} (${ms}ms)`;
  };
  const minsOnly = (ms: number) => {
    const mins = ms / 60000;
    return Number.isInteger(mins) ? `${mins}m` : `${mins.toFixed(1)}m`;
  };
  return (
    `pipeline soft=${fmt(d.pipelineDeadlineMs)} → hard=${fmt(d.pipelineHardTimeoutMs)} → ` +
    `watchdog=${fmt(d.jobWatchdogMs)} ` +
    `(grace ${minsOnly(d.pipelineFlushGraceMs)}; margin ${minsOnly(d.jobWatchdogMarginMs)}; ` +
    `${d.derivedWatchdog ? "derived" : "explicit"}` +
    `${d.clampedWatchdog ? ", CLAMPED" : ""})`
  );
}
