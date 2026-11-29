// P1.3 — seeded ScoringProfile catalogue.
//
// `v3-current` is today's EXACT production behaviour. It carries NO overrides, so
// every field resolves from the legacy sources (env + workspace_settings). It is
// the live default and MUST pass the field-by-field equivalence test.
//
// `v3-2` accumulates the first switch group's fixes (Switch 1 in §0):
//   P0.6 — cheap reasoning/output caps
//   P2.1 — explicit pass count (no process.env mutation in concurrent scoring)
//   P2.3 — single retry layer with a call budget
//   P2.4 — abort orphaned calls on timeout
//   P2.5 — resumable retry
// The FIELDS and their intended values are defined here now, but `v3-2` is NOT made
// live: nothing selects it in production (DEFAULT_PROFILE_ID stays "v3-current" and
// no prod workspace carries `scoring_profile_id=v3-2`).

import type { ResolutionSources } from "./registry.js";

export const DEFAULT_PROFILE_ID = "v3-current";

export interface ProfileDefinition {
  readonly id: string;
  /** Parent profile whose overrides are inherited (child wins). Accumulation. */
  readonly base?: string;
  readonly description: string;
  /** Field id → pinned value. A pinned value REPLACES the legacy-resolved value,
   *  so a non-current profile stops reading the corresponding scoring env var. */
  readonly overrides: Readonly<Record<string, unknown>>;
}

/**
 * Virtual switch-group fields — NEW ScoringProfile-only fields introduced by the
 * first switch group. They are not plain env mirrors, so they live outside the
 * scanned registry. For `v3-current` each takes its legacy / pre-fix value (so
 * behaviour is unchanged on deploy); a profile override pins the fixed value.
 */
export interface VirtualField {
  readonly id: string;
  readonly description: string;
  /** The v3-current value when there is no live env input (pre-fix behaviour). */
  readonly current: unknown;
  /** When present, computes the v3-current value from the live legacy sources,
   *  reproducing exactly what today's code does. */
  readonly resolveLegacy?: (sources: ResolutionSources) => unknown;
}

export const VIRTUAL_FIELDS: readonly VirtualField[] = [
  {
    // P2.1 — pass count passed explicitly; today: Math.max(1, SCORING_SELF_CONSISTENCY||3).
    id: "selfConsistencyPasses",
    description: "P2.1 explicit scoring pass count (no process.env mutation).",
    current: 3,
    resolveLegacy: (s) =>
      Math.max(1, parseInt(s.env.SCORING_SELF_CONSISTENCY || "3", 10) || 3),
  },
  {
    // P2.3 — per-stage retry budget; today: SCORING_PROVIDER_RETRIES||4 (no cap).
    id: "retryBudgetPerStage",
    description: "P2.3 single retry layer, per-stage call budget.",
    current: 4,
    resolveLegacy: (s) => parseInt(s.env.SCORING_PROVIDER_RETRIES || "4", 10) || 4,
  },
  {
    // P0.6 — GPT-5-mini reasoning_effort. Today: unset (provider default).
    id: "reasoningEffort",
    description: "P0.6 GPT-5-mini reasoning_effort cap.",
    current: "default",
  },
  {
    // P0.6 — explicit arbiter output cap. Today: 0 = no distinct cap (uses scoringMaxTokens).
    id: "scoringArbiterOutputMaxTokens",
    description: "P0.6 arbiter output token cap (0 = no distinct cap).",
    current: 0,
  },
  {
    // P0.6 — keep GLM thinking disabled. Today: resolved from GLM_THINKING env.
    id: "glmThinkingDisabled",
    description: "P0.6 GLM thinking disabled flag.",
    current: false,
    resolveLegacy: (s) => (s.env.GLM_THINKING || "") === "disabled",
  },
  {
    // P2.4 — abort orphaned calls on timeout. Today: false (Promise.race leak).
    id: "abortOnTimeout",
    description: "P2.4 abort orphaned provider/search calls on stage timeout.",
    current: false,
  },
  {
    // P2.5 — resumable retry from the measure cache. Today: false.
    id: "resumableRetry",
    description: "P2.5 resumable retry (checkpoint = measure cache).",
    current: false,
  },
] as const;

export const PROFILE_DEFINITIONS: Record<string, ProfileDefinition> = {
  "v3-current": {
    id: "v3-current",
    description:
      "Today's exact production behaviour. No overrides — every field resolves " +
      "from env + workspace_settings exactly as the legacy code reads them.",
    overrides: {},
  },
  "v3-2": {
    id: "v3-2",
    base: "v3-current",
    description:
      "Switch 1 — cache, retry & reasoning caps (P0.6, P2.1, P2.3, P2.4, P2.5). " +
      "Defined, NOT live: nothing selects it in production.",
    overrides: {
      // P0.6 — cheap reasoning/output caps
      reasoningEffort: "low",
      scoringArbiterOutputMaxTokens: 2000,
      glmThinkingDisabled: true,
      // P2.1 — explicit pass count (unchanged value, passed explicitly)
      selfConsistencyPasses: 3,
      // P2.3 — single retry layer with a bounded budget (≤3 paid calls/stage)
      retryBudgetPerStage: 3,
      // P2.4 — abort orphaned calls on timeout
      abortOnTimeout: true,
      // P2.5 — resumable retry
      resumableRetry: true,
    },
  },
};
