// P1.3 — worked characterisation tests (item 1 example + the Fix 3 migration).
//
// Each test runs the ORIGINAL pre-profile expression VERBATIM (as copied from the
// call site) and asserts the v3-current ScoringProfile field reproduces it exactly,
// on value and type, across representative environments. These enforce the rule
// "not migrated until the characterisation test passes" (ci/check-characterisation.py
// cross-checks each id against ci/migrated-settings.txt).
//
// These run OFFLINE — characterise() imports only resolveProfile (registry +
// profiles), never analyzer/db — so they need no credentials and make no calls.

import { characterise } from "./characterisation.js";

// ── Fix 3 — SCORING_SELF_CONSISTENCY diagnostics → profile `selfConsistencyPasses`.
// ORIGINAL call-site expression (server/lib/analyzer.ts, scoring diagnostics),
// copied verbatim:
//     Math.max(1, parseInt(process.env.SCORING_SELF_CONSISTENCY || "3", 10))
// Representative env only (production sets a valid integer or leaves it unset).
characterise<number>({
  settingId: "selfConsistencyPasses",
  oldExpr: (env) => Math.max(1, parseInt(env.SCORING_SELF_CONSISTENCY || "3", 10)),
  scenarios: [
    { env: {}, label: "unset → 3 (default)" },
    { env: { SCORING_SELF_CONSISTENCY: "5" }, label: "set 5" },
    { env: { SCORING_SELF_CONSISTENCY: "1" }, label: "set 1 (floor)" },
    { env: { SCORING_SELF_CONSISTENCY: "7" }, label: "set 7" },
  ],
});

// ── retryBudgetPerStage — ORIGINAL (resolveScoringKnobs legacy branch), verbatim:
//     parseInt(process.env.SCORING_PROVIDER_RETRIES || "4", 10) || 4
characterise<number>({
  settingId: "retryBudgetPerStage",
  oldExpr: (env) => parseInt(env.SCORING_PROVIDER_RETRIES || "4", 10) || 4,
  scenarios: [
    { env: {}, label: "unset → 4 (default)" },
    { env: { SCORING_PROVIDER_RETRIES: "6" }, label: "set 6" },
    { env: { SCORING_PROVIDER_RETRIES: "2" }, label: "set 2" },
  ],
});

// ── glmThinkingDisabled — ORIGINAL (resolveScoringKnobs legacy branch), verbatim:
//     (process.env.GLM_THINKING || "") === "disabled"
characterise<boolean>({
  settingId: "glmThinkingDisabled",
  oldExpr: (env) => (env.GLM_THINKING || "") === "disabled",
  scenarios: [
    { env: {}, label: "unset → false" },
    { env: { GLM_THINKING: "disabled" }, label: "disabled → true" },
    { env: { GLM_THINKING: "enabled" }, label: "other → false" },
  ],
});
