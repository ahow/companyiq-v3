// P1.3 — ScoringProfile property tests.
//
//   • same profile ID + same inputs  → identical hash (stable, order-independent)
//   • changing any field             → different hash
//   • profile selection is PER WORKSPACE (a test workspace can run a different
//     profile from production), and env may ONLY select a profile ID.

import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveProfile, resolveProfileId } from "./profile.js";
import { PROFILE_DEFINITIONS, DEFAULT_PROFILE_ID, type ProfileDefinition } from "./profiles.js";

test("same profile ID + inputs → identical hash (deterministic)", () => {
  const a = resolveProfile({ workspaceId: 1, wsSettings: { scoring_max_tokens: "6000" }, env: { SCORING_MAX_TOKENS: "9000" } });
  const b = resolveProfile({ workspaceId: 1, wsSettings: { scoring_max_tokens: "6000" }, env: { SCORING_MAX_TOKENS: "9000" } });
  assert.equal(a.id, "v3-current");
  assert.equal(a.hash, b.hash, "identical inputs must hash identically");
});

test("hash is independent of key insertion order in wsSettings", () => {
  const a = resolveProfile({ workspaceId: 1, wsSettings: { a_k: "1", scoring_mode: "graded" }, env: {} });
  const b = resolveProfile({ workspaceId: 1, wsSettings: { scoring_mode: "graded", a_k: "1" }, env: {} });
  assert.equal(a.hash, b.hash);
});

test("changing a resolved field → different hash", () => {
  const base = resolveProfile({ workspaceId: 1, wsSettings: {}, env: { SCORING_MAX_TOKENS: "6000" } });
  const changed = resolveProfile({ workspaceId: 1, wsSettings: {}, env: { SCORING_MAX_TOKENS: "6001" } });
  assert.notEqual(base.hash, changed.hash, "a changed field value must change the hash");
});

test("changing the profile ID → different hash (even with same resolved values)", () => {
  // v3-2 differs from v3-current only by the switch-group override fields.
  const current = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-current" });
  const v32 = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-2" });
  assert.notEqual(current.hash, v32.hash);
  assert.equal(current.id, "v3-current");
  assert.equal(v32.id, "v3-2");
});

test("a pinned profile override changes the field AND the hash", () => {
  const current = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-current" });
  const v32 = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {}, forceProfileId: "v3-2" });
  // v3-2 pins the switch-group fields to their fixed values.
  assert.equal(current.get("retryBudgetPerStage"), 4);
  assert.equal(v32.get("retryBudgetPerStage"), 3);
  assert.equal(current.get("abortOnTimeout"), false);
  assert.equal(v32.get("abortOnTimeout"), true);
  assert.equal(current.get("reasoningEffort"), "default");
  assert.equal(v32.get("reasoningEffort"), "low");
});

test("profile selection is per-workspace: a test ws runs v3-2 while prod runs v3-current", () => {
  const env = {}; // no SCORING_PROFILE_ID in the environment
  const prod = resolveProfile({ workspaceId: 1, wsSettings: {}, env });
  const testWs = resolveProfile({ workspaceId: 42, wsSettings: { scoring_profile_id: "v3-2" }, env });
  assert.equal(prod.id, "v3-current", "prod workspace defaults to v3-current");
  assert.equal(testWs.id, "v3-2", "test workspace's own setting selects v3-2");
  assert.notEqual(prod.hash, testWs.hash);
});

test("resolveProfileId precedence: ws setting → env → default", () => {
  assert.equal(resolveProfileId({ scoring_profile_id: "v3-2" }, { SCORING_PROFILE_ID: "v3-current" }), "v3-2");
  assert.equal(resolveProfileId({}, { SCORING_PROFILE_ID: "v3-2" }), "v3-2");
  assert.equal(resolveProfileId({}, {}), DEFAULT_PROFILE_ID);
});

test("env may ONLY select a profile ID, never carry a scoring value into a non-current profile", () => {
  // With v3-2 selected, a scoring env var must NOT leak into a field v3-2 pins.
  const v32 = resolveProfile({
    workspaceId: 1,
    wsSettings: { scoring_profile_id: "v3-2" },
    env: { SCORING_PROVIDER_RETRIES: "99" },
  });
  assert.equal(v32.get("retryBudgetPerStage"), 3, "pinned field must ignore the scoring env var");
});

test("v3-2 accumulates on v3-current (base chain): inherits unpinned fields", () => {
  const v32 = resolveProfile({ workspaceId: 1, wsSettings: {}, env: { SCORING_MAX_TOKENS: "6000" }, forceProfileId: "v3-2" });
  // scoring_max_tokens is NOT in v3-2's overrides → inherited from legacy resolution.
  assert.equal(v32.get("scoringMaxTokens"), 6000);
});

test("resolved profile is deeply immutable", () => {
  const p = resolveProfile({ workspaceId: 1, wsSettings: {}, env: {} });
  assert.throws(() => {
    (p.values as Record<string, unknown>).scoringMaxTokens = 1;
  }, /Cannot assign|read only|not extensible/i);
  assert.throws(() => p.get("no_such_setting"), /unknown setting id/);
});

test("profile catalogue integrity: v3-current has no overrides; v3-2 bases on it", () => {
  const defs: Record<string, ProfileDefinition> = PROFILE_DEFINITIONS;
  assert.deepEqual(defs["v3-current"].overrides, {});
  assert.equal(defs["v3-2"].base, "v3-current");
  assert.equal(DEFAULT_PROFILE_ID, "v3-current");
});
