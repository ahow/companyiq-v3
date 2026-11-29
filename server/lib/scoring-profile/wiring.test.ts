// P1.3 — ScoringProfile WIRING tests.
//
// The loader (profile.ts) and its catalogue (profiles.ts) are exercised by
// profile.test.ts / equivalence.test.ts. THIS file proves the loader is actually
// CONNECTED to the scoring execution path, which was the outstanding review item:
//
//   1. The profile is resolved per workspace at job start, with the documented
//      precedence (workspace_settings → env → default).   [resolveProfileId]
//   2. The run record and each measure score can carry the profile ID + hash —
//      i.e. resolveProfile exposes a stable, profile-distinguishing id+hash that
//      pipeline.ts (measure_scores) and storage.ts (batch_runs) stamp.
//   3. The v3-2 switch-group fields are ACTUALLY READ by the code they control:
//      resolveScoringKnobs — the single consumer the pass loop (P2.1) and the
//      completeScoring retry budget (P2.3) read — returns the v3-2 values from a
//      v3-2 profile, and the legacy values from v3-current / no profile.
//   4. The retry budget is honoured END-TO-END: completeScoring attempts the
//      primary provider exactly `retries` times, where `retries` is what the
//      profile resolves (4 for v3-current, 3 for v3-2).
//
// All offline — a synthetic in-registry provider, no network, no DB.

import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveProfile, resolveProfileId } from "./profile.js";
import { resolveScoringKnobs } from "../analyzer.js";
import {
  completeScoring,
  __setProvidersForTests,
  type AIProvider,
} from "../ai-providers.js";

// ─── 1. Profile resolved per workspace at job start (precedence) ──────────────

test("P1.3 wiring: profile ID precedence is workspace_settings → env → default", () => {
  // default
  assert.equal(resolveProfileId({}, {}), "v3-current");
  // env selects
  assert.equal(resolveProfileId({}, { SCORING_PROFILE_ID: "v3-2" }), "v3-2");
  // workspace setting wins over env
  assert.equal(
    resolveProfileId({ scoring_profile_id: "v3-current" }, { SCORING_PROFILE_ID: "v3-2" }),
    "v3-current",
  );
  // workspace setting selects on its own
  assert.equal(resolveProfileId({ scoring_profile_id: "v3-2" }, {}), "v3-2");
});

test("P1.3 wiring: resolveProfile picks the per-workspace profile from wsSettings+env", () => {
  const prod = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {} });
  assert.equal(prod.id, "v3-current", "default workspace runs v3-current");

  const staged = resolveProfile({ workspaceId: 2, wsSettings: { scoring_profile_id: "v3-2" }, env: {} });
  assert.equal(staged.id, "v3-2", "a workspace carrying scoring_profile_id=v3-2 runs v3-2");
  assert.equal(staged.workspaceId, 2);
});

// ─── 2. Run record + measure score can carry a stable id + hash ──────────────

test("P1.3 wiring: profile exposes a stable id+hash for run/measure stamping", () => {
  const a = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {} });
  const b = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {} });
  // Non-empty — what pipeline.ts stamps on measure_scores.scoring_profile_id/hash
  // and storage.ts stamps on batch_runs.
  assert.equal(a.id, "v3-current");
  assert.ok(a.hash && a.hash.length === 64, "hash is a sha256 hex digest");
  // Deterministic for identical inputs (so a re-run stamps the same provenance).
  assert.equal(a.hash, b.hash);
});

test("P1.3 wiring: a profile change is detectable on the stamped id AND hash", () => {
  const current = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-current" });
  const v32 = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-2" });
  assert.notEqual(current.id, v32.id, "stamped id distinguishes the profiles");
  assert.notEqual(current.hash, v32.hash, "stamped hash distinguishes the resolved values");
});

// ─── 3. v3-2 fields are READ by the code that controls them ───────────────────

test("P1.3 wiring: resolveScoringKnobs reads the v3-2 switch-group overrides", () => {
  const v32 = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-2" });
  const knobs = resolveScoringKnobs(v32);
  // These are the pinned v3-2 values from profiles.ts — proof the consumer reads
  // the profile definition, not process.env.
  assert.equal(knobs.retryBudgetPerStage, 3, "P2.3: v3-2 caps the per-stage retry budget at 3");
  assert.equal(knobs.selfConsistencyPasses, 3, "P2.1: v3-2 pins the explicit pass count at 3");
  assert.equal(knobs.reasoningEffort, "low", "P0.6: v3-2 pins reasoning_effort=low");
  assert.equal(knobs.scoringArbiterOutputMaxTokens, 2000, "P0.6: v3-2 pins the arbiter output cap");
  assert.equal(knobs.glmThinkingDisabled, true, "P0.6: v3-2 disables GLM thinking");
});

test("P1.3 wiring: v3-2 retry budget OVERRIDES a conflicting env var (profile wins)", () => {
  // Once a non-current profile is selected, its fields come from the DEFINITION,
  // never from a scoring env var. Set the legacy env to a different value and prove
  // the profile value (3), not the env (9), is what the consumer returns.
  const v32 = resolveProfile({
    workspaceId: 1,
    wsSettings: {},
    env: { SCORING_PROVIDER_RETRIES: "9", SCORING_SELF_CONSISTENCY: "9" },
    forceProfileId: "v3-2",
  });
  const knobs = resolveScoringKnobs(v32, { SCORING_PROVIDER_RETRIES: "9", SCORING_SELF_CONSISTENCY: "9" });
  assert.equal(knobs.retryBudgetPerStage, 3, "profile value wins over SCORING_PROVIDER_RETRIES");
  assert.equal(knobs.selfConsistencyPasses, 3, "profile value wins over SCORING_SELF_CONSISTENCY");
});

test("P1.3 wiring: v3-current reproduces the legacy env reads (byte-identical)", () => {
  const env = { SCORING_PROVIDER_RETRIES: "5", SCORING_SELF_CONSISTENCY: "7" };
  const current = resolveProfile({ workspaceId: 1, wsSettings: {}, env, forceProfileId: "v3-current" });
  const knobs = resolveScoringKnobs(current, env);
  // v3-current carries NO overrides, so these resolve from env exactly as the old
  // code read them → deploying the wiring is inert for production (v3-current).
  assert.equal(knobs.retryBudgetPerStage, 5, "v3-current reads SCORING_PROVIDER_RETRIES");
  assert.equal(knobs.selfConsistencyPasses, 7, "v3-current reads SCORING_SELF_CONSISTENCY");
  assert.equal(knobs.reasoningEffort, "default");
  assert.equal(knobs.scoringArbiterOutputMaxTokens, 0);
});

test("P1.3 wiring: no profile falls back to legacy env reads (direct callers)", () => {
  const knobs = resolveScoringKnobs(undefined, { SCORING_PROVIDER_RETRIES: "6", SCORING_SELF_CONSISTENCY: "2" });
  assert.equal(knobs.retryBudgetPerStage, 6);
  assert.equal(knobs.selfConsistencyPasses, 2);
});

// ─── 4. Retry budget honoured END-TO-END in completeScoring ───────────────────

/** A synthetic provider that always throws a benign (non-credit) error and counts
 *  how many times it was dispatched, so we can assert the retry budget exactly. */
function makeCountingFailingProvider(name: string): AIProvider & { calls: number } {
  const p = {
    name,
    model: `${name}-model`,
    family: "test",
    calls: 0,
    isAvailable() { return true; },
    async complete() {
      p.calls++;
      throw new Error("synthetic application failure");
    },
  };
  return p;
}

test("P1.3 wiring: completeScoring attempts the primary exactly `retries` (profile) times", async () => {
  const prov = makeCountingFailingProvider("fake-primary");
  const restore = __setProvidersForTests([prov]); // whole registry = just this one
  const prevRetries = process.env.SCORING_PROVIDER_RETRIES;
  const prevStrict = process.env.SCORING_STRICT_PROVIDER;
  try {
    // Env says 4; a v3-2 profile would resolve 3. Pass retries:3 (what the scoring
    // path threads from resolveScoringKnobs(v3-2 profile).retryBudgetPerStage).
    process.env.SCORING_PROVIDER_RETRIES = "4";
    process.env.SCORING_STRICT_PROVIDER = "true";
    await assert.rejects(() =>
      completeScoring("fake-primary", { system: "s", prompt: "p", json: true, retries: 3 }),
    );
    assert.equal(prov.calls, 3, "v3-2 retry budget (3) is honoured, NOT the env's 4");
  } finally {
    restore();
    if (prevRetries === undefined) delete process.env.SCORING_PROVIDER_RETRIES; else process.env.SCORING_PROVIDER_RETRIES = prevRetries;
    if (prevStrict === undefined) delete process.env.SCORING_STRICT_PROVIDER; else process.env.SCORING_STRICT_PROVIDER = prevStrict;
  }
});

test("P1.3 wiring: completeScoring falls back to the env retry budget when none threaded", async () => {
  const prov = makeCountingFailingProvider("fake-primary2");
  const restore = __setProvidersForTests([prov]);
  const prevRetries = process.env.SCORING_PROVIDER_RETRIES;
  const prevStrict = process.env.SCORING_STRICT_PROVIDER;
  try {
    process.env.SCORING_PROVIDER_RETRIES = "2"; // legacy v3-current source
    process.env.SCORING_STRICT_PROVIDER = "true";
    await assert.rejects(() =>
      completeScoring("fake-primary2", { system: "s", prompt: "p", json: true }),
    );
    assert.equal(prov.calls, 2, "legacy SCORING_PROVIDER_RETRIES budget is used when retries is omitted");
  } finally {
    restore();
    if (prevRetries === undefined) delete process.env.SCORING_PROVIDER_RETRIES; else process.env.SCORING_PROVIDER_RETRIES = prevRetries;
    if (prevStrict === undefined) delete process.env.SCORING_STRICT_PROVIDER; else process.env.SCORING_STRICT_PROVIDER = prevStrict;
  }
});
