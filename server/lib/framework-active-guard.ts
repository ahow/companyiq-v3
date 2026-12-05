// BRANCH D — framework selection guard.
//
// Problem this fixes: scoring selects a framework purely BY ID and ignores
// `frameworks.is_active`. So marking a framework inactive protects nothing — an
// inactive framework id can still be scored by a normal production run. (Verified:
// production scores "AI Management" against id 21 even though lineage 21 has no
// active version at all.)
//
// This module adds a reversible guard: when enabled, a NORMAL scoring run that
// targets an inactive framework is REFUSED with a loud, structured error that
// names the inactive id and says how to proceed. An EXPERIMENT run bypasses the
// guard, so dual-version small-batch tests still work.
//
// Nothing here changes the arbiter prompt or any scoring configuration — it only
// decides whether a run is allowed to start against a given framework id.
//
// Flag: FRAMEWORK_ACTIVE_GUARD — DEFAULT OFF.
//   Rationale: merging this code must NOT disrupt production on its own. With the
//   flag off (the default) behaviour is byte-for-byte unchanged — inactive
//   frameworks still score exactly as before. The owner opts in by setting
//   FRAMEWORK_ACTIVE_GUARD=1 (or true/on/yes), and ONLY after activating the
//   intended framework version (e.g. id 27) so the next normal AI-Management run
//   has an active id to score. Reading it here (not scattered through the worker)
//   keeps the switch discoverable and reversible.

/**
 * FRAMEWORK_ACTIVE_GUARD — default OFF (envOnDefaultFalse convention). Returns
 * true only when explicitly enabled via 1/true/on/yes.
 */
export function frameworkActiveGuardEnabled(): boolean {
  const v = (process.env.FRAMEWORK_ACTIVE_GUARD || "").toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

/**
 * Established experiment run-tag convention: experiment harnesses set
 * `LLM_USAGE_TAG` to a value beginning with `experiment:` (e.g.
 * `experiment:grader_paired_compare`, `experiment:retrieval_paired_compare`),
 * which is what stamps `run_tag` on every cost-ledger / paid_call row for that
 * run. We reuse THAT mechanism to recognise an experiment rather than inventing
 * a new one. A bare `experiment` (no colon) is also accepted.
 *
 * @param runTag the run tag for this run; defaults to process.env.LLM_USAGE_TAG.
 */
export function isExperimentRunTag(runTag?: string | null): boolean {
  const tag = (runTag ?? process.env.LLM_USAGE_TAG ?? "").trim().toLowerCase();
  if (!tag) return false;
  return tag === "experiment" || tag.startsWith("experiment:");
}

export interface ExperimentSignals {
  /** The run tag (defaults to process.env.LLM_USAGE_TAG when omitted). */
  runTag?: string | null;
  /**
   * Explicit opt-out threaded through the job/run config. An experiment enqueue
   * can set this to deliberately allow scoring an inactive framework even when
   * no run tag is present. Inert (false) when absent, so normal runs are
   * unaffected.
   */
  allowInactiveFramework?: boolean | null;
}

/** True when this run counts as an experiment (run-tag OR explicit opt-out). */
export function isExperimentRun(signals: ExperimentSignals = {}): boolean {
  if (signals.allowInactiveFramework === true) return true;
  return isExperimentRunTag(signals.runTag);
}

/** Minimal shape the guard needs from a framework row. */
export interface GuardFrameworkRow {
  id?: number | null;
  name?: string | null;
  isActive?: boolean | null;
}

export interface FrameworkGuardDecision {
  /** Whether the run is allowed to proceed. */
  allowed: boolean;
  /**
   * Why it was refused (null when allowed). One of:
   *  - "guard-disabled" / "experiment" / "active" / "unknown-active-state" → allowed
   *  - "inactive-framework" → refused
   */
  reason:
    | "guard-disabled"
    | "experiment"
    | "active"
    | "unknown-active-state"
    | "inactive-framework";
  /** Human-readable refusal message (null when allowed). */
  message: string | null;
}

/**
 * Build the loud, structured refusal message naming the inactive framework id
 * and exactly how to proceed.
 */
export function buildInactiveFrameworkMessage(frameworkId: number, frameworkName?: string | null): string {
  const named = frameworkName ? ` ("${frameworkName}")` : "";
  return (
    `Refusing to score framework id ${frameworkId}${named}: it is marked inactive (is_active=false) ` +
    `and FRAMEWORK_ACTIVE_GUARD is enabled. To proceed, either activate the intended framework ` +
    `version (set is_active=true on the id you mean to score), or run this as an experiment ` +
    `(set LLM_USAGE_TAG="experiment:<name>" or enqueue with allowInactiveFramework=true).`
  );
}

/**
 * THE guard decision (pure). Refuses a run that targets an inactive framework
 * UNLESS the guard is disabled or the run is an experiment.
 *
 * Decision order:
 *   1. guard disabled                      → allowed ("guard-disabled")
 *   2. run is an experiment                → allowed ("experiment")
 *   3. framework.isActive === true         → allowed ("active")
 *   4. framework.isActive is null/undefined→ allowed ("unknown-active-state")
 *        (fail-open: never block a run on a MISSING active flag — only an
 *         explicit is_active=false is treated as inactive, so legacy/partial
 *         rows that omit the column are never wrongly refused.)
 *   5. framework.isActive === false        → REFUSED ("inactive-framework")
 */
export function evaluateFrameworkActiveGuard(params: {
  framework: GuardFrameworkRow | null | undefined;
  frameworkId: number;
  guardEnabled?: boolean;
  experiment?: boolean | ExperimentSignals;
}): FrameworkGuardDecision {
  const guardEnabled = params.guardEnabled ?? frameworkActiveGuardEnabled();
  if (!guardEnabled) {
    return { allowed: true, reason: "guard-disabled", message: null };
  }

  const experiment =
    typeof params.experiment === "boolean"
      ? params.experiment
      : isExperimentRun(params.experiment ?? {});
  if (experiment) {
    return { allowed: true, reason: "experiment", message: null };
  }

  const isActive = params.framework?.isActive;
  if (isActive === true) {
    return { allowed: true, reason: "active", message: null };
  }
  // Only an EXPLICIT false blocks the run; null/undefined fails open.
  if (isActive === false) {
    return {
      allowed: false,
      reason: "inactive-framework",
      message: buildInactiveFrameworkMessage(params.frameworkId, params.framework?.name),
    };
  }
  return { allowed: true, reason: "unknown-active-state", message: null };
}

/** Error thrown by assertFrameworkScorable on refusal. */
export class InactiveFrameworkError extends Error {
  readonly frameworkId: number;
  readonly reason = "inactive-framework" as const;
  constructor(frameworkId: number, message: string) {
    super(message);
    this.name = "InactiveFrameworkError";
    this.frameworkId = frameworkId;
  }
}

/**
 * Throwing wrapper for call sites that prefer a hard failure. Throws
 * InactiveFrameworkError when the guard refuses the run; returns the (allowing)
 * decision otherwise.
 */
export function assertFrameworkScorable(params: {
  framework: GuardFrameworkRow | null | undefined;
  frameworkId: number;
  guardEnabled?: boolean;
  experiment?: boolean | ExperimentSignals;
}): FrameworkGuardDecision {
  const decision = evaluateFrameworkActiveGuard(params);
  if (!decision.allowed) {
    throw new InactiveFrameworkError(params.frameworkId, decision.message ?? buildInactiveFrameworkMessage(params.frameworkId));
  }
  return decision;
}
