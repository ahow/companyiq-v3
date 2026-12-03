/**
 * Grader provider-integrity pre-fixes (grader comparison test, §2 Gaps 1 & 2 + ItemB).
 *
 *  A1 — runCascadeStage honours EXPERIMENT_NO_FALLBACK / SCORING_PROVIDER_PINNED
 *       DIRECTLY: a stage never silently swaps to its fallback route (e.g.
 *       primary→openrouter) when either flag is set. It fails loud instead.
 *  A2 — runCascadeStage reports the provider that ACTUALLY answered via onProvider
 *       (primary on first-try success, fallback when it fell back). scoreWithCascade
 *       feeds that into _gradedBy / _cascade.providers; here we reproduce that exact
 *       label-building (no live calls) and assert the fallback name appears.
 *  B  — assertNoFallbackSafe refuses to start when EXPERIMENT_NO_FALLBACK is set in
 *       a production/Railway runtime (mirrors the mock-mode guard).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCascadeStage } from "./analyzer.js";
import { assertNoFallbackSafe } from "./ai-providers.js";

const noCancel = () => false;

/** A run fn that throws for `failOn` providers and resolves to `tag:<provider>`
 *  otherwise, recording every provider it was invoked with. */
function makeRun(failOn: string[]) {
  const calls: string[] = [];
  const run = async (provider: string) => {
    calls.push(provider);
    if (failOn.includes(provider)) throw new Error(`forced failure on ${provider}`);
    return `tag:${provider}`;
  };
  return { run, calls };
}

// ─── A1: fail-loud when no-fallback flags are set ──────────────────────────────

test("A1: runCascadeStage does NOT fall back when EXPERIMENT_NO_FALLBACK=1", async () => {
  const prev = process.env.EXPERIMENT_NO_FALLBACK;
  process.env.EXPERIMENT_NO_FALLBACK = "1";
  try {
    const { run, calls } = makeRun(["deepseek"]); // primary fails, fallback would succeed
    const providersSeen: string[] = [];
    await assert.rejects(
      runCascadeStage({
        provider: "deepseek", fallback: "openrouter", role: "primary",
        stageTimeoutMs: 0, run, isLifecycleCancelled: noCancel,
        onProvider: (p) => providersSeen.push(p),
      }),
      /forced failure on deepseek/,
    );
    // Fallback must NEVER have been attempted.
    assert.deepEqual(calls, ["deepseek"]);
    assert.ok(!calls.includes("openrouter"), "openrouter fallback must not be called");
    assert.deepEqual(providersSeen, []); // no successful provider
  } finally {
    if (prev === undefined) delete process.env.EXPERIMENT_NO_FALLBACK;
    else process.env.EXPERIMENT_NO_FALLBACK = prev;
  }
});

test("A1: runCascadeStage does NOT fall back when SCORING_PROVIDER_PINNED=1", async () => {
  const prev = process.env.SCORING_PROVIDER_PINNED;
  process.env.SCORING_PROVIDER_PINNED = "1";
  try {
    const { run, calls } = makeRun(["deepseek"]);
    await assert.rejects(
      runCascadeStage({
        provider: "deepseek", fallback: "openrouter", role: "primary",
        stageTimeoutMs: 0, run, isLifecycleCancelled: noCancel,
      }),
      /forced failure on deepseek/,
    );
    assert.deepEqual(calls, ["deepseek"]);
  } finally {
    if (prev === undefined) delete process.env.SCORING_PROVIDER_PINNED;
    else process.env.SCORING_PROVIDER_PINNED = prev;
  }
});

test("A1: explicit noFallback:true suppresses fallback even with flags unset", async () => {
  const { run, calls } = makeRun(["deepseek"]);
  await assert.rejects(
    runCascadeStage({
      provider: "deepseek", fallback: "openrouter", role: "primary",
      stageTimeoutMs: 0, run, isLifecycleCancelled: noCancel, noFallback: true,
    }),
    /forced failure on deepseek/,
  );
  assert.deepEqual(calls, ["deepseek"]);
});

// ─── A2: actual-provider reporting + label building ────────────────────────────

test("A2: with fallback ALLOWED, a failed primary falls back and onProvider reports the fallback", async () => {
  // Ensure no-fallback flags are off for this case.
  const pA = process.env.EXPERIMENT_NO_FALLBACK, pB = process.env.SCORING_PROVIDER_PINNED;
  delete process.env.EXPERIMENT_NO_FALLBACK;
  delete process.env.SCORING_PROVIDER_PINNED;
  try {
    const { run, calls } = makeRun(["deepseek"]); // primary fails, fallback (openrouter) answers
    let actualPrimary = "deepseek"; // mirrors scoreWithCascade's default
    const value = await runCascadeStage({
      provider: "deepseek", fallback: "openrouter", role: "primary",
      stageTimeoutMs: 0, run, isLifecycleCancelled: noCancel,
      onProvider: (p) => { actualPrimary = p; },
    });
    assert.equal(value, "tag:openrouter");
    assert.deepEqual(calls, ["deepseek", "openrouter"]);
    assert.equal(actualPrimary, "openrouter"); // the provider that ACTUALLY answered
  } finally {
    if (pA === undefined) delete process.env.EXPERIMENT_NO_FALLBACK; else process.env.EXPERIMENT_NO_FALLBACK = pA;
    if (pB === undefined) delete process.env.SCORING_PROVIDER_PINNED; else process.env.SCORING_PROVIDER_PINNED = pB;
  }
});

test("A2: onProvider reports the primary on a first-try success (no fallback)", async () => {
  const { run } = makeRun([]); // nothing fails
  let actual = "";
  const value = await runCascadeStage({
    provider: "deepseek", fallback: "openrouter", role: "primary",
    stageTimeoutMs: 0, run, isLifecycleCancelled: noCancel,
    onProvider: (p) => { actual = p; },
  });
  assert.equal(value, "tag:deepseek");
  assert.equal(actual, "deepseek");
});

test("A2: _gradedBy / _cascade.providers reflect the fallback provider that answered (label-only)", async () => {
  // Reproduce scoreWithCascade's exact label-building from runCascadeStage.onProvider,
  // with the primary stage falling back to openrouter and the secondary succeeding.
  const pA = process.env.EXPERIMENT_NO_FALLBACK, pB = process.env.SCORING_PROVIDER_PINNED;
  delete process.env.EXPERIMENT_NO_FALLBACK;
  delete process.env.SCORING_PROVIDER_PINNED;
  try {
    const primary = "deepseek", secondary = "glm-4.6-zai";
    let actualPrimary = primary, actualSecondary = secondary;
    const runPrimary = makeRun(["deepseek"]).run;   // primary fails → falls back to openrouter
    const runSecondary = makeRun([]).run;           // secondary succeeds as configured
    await Promise.all([
      runCascadeStage({
        provider: primary, fallback: "openrouter", role: "primary",
        stageTimeoutMs: 0, run: runPrimary, isLifecycleCancelled: noCancel,
        onProvider: (p) => { actualPrimary = p; },
      }),
      runCascadeStage({
        provider: secondary, fallback: "glm-4.6", role: "secondary",
        stageTimeoutMs: 0, run: runSecondary, isLifecycleCancelled: noCancel,
        onProvider: (p) => { actualSecondary = p; },
      }),
    ]);
    // Exactly how scoreWithCascade builds the agreed-case labels:
    const gradedBy = `${actualPrimary}+${actualSecondary}`;
    const providers = [actualPrimary, actualSecondary];
    assert.equal(gradedBy, "openrouter+glm-4.6-zai");
    assert.deepEqual(providers, ["openrouter", "glm-4.6-zai"]);
    // The configured primary name must NOT masquerade as the grader.
    assert.ok(!providers.includes("deepseek"), "configured primary must not appear once it fell back");
  } finally {
    if (pA === undefined) delete process.env.EXPERIMENT_NO_FALLBACK; else process.env.EXPERIMENT_NO_FALLBACK = pA;
    if (pB === undefined) delete process.env.SCORING_PROVIDER_PINNED; else process.env.SCORING_PROVIDER_PINNED = pB;
  }
});

// ─── B: production prod-guard ──────────────────────────────────────────────────

test("B: assertNoFallbackSafe THROWS when EXPERIMENT_NO_FALLBACK=1 in a Railway runtime", () => {
  assert.throws(
    () => assertNoFallbackSafe({ EXPERIMENT_NO_FALLBACK: "1", RAILWAY_PROJECT_ID: "c1166ef6" } as any),
    /EXPERIMENT_NO_FALLBACK is enabled in a production\/Railway runtime/,
  );
});

test("B: assertNoFallbackSafe THROWS when EXPERIMENT_NO_FALLBACK=1 and NODE_ENV=production", () => {
  assert.throws(
    () => assertNoFallbackSafe({ EXPERIMENT_NO_FALLBACK: "1", NODE_ENV: "production" } as any),
    /refusing to start/,
  );
});

test("B: assertNoFallbackSafe does NOT throw when the flag is set but runtime is NOT production", () => {
  assert.doesNotThrow(() => assertNoFallbackSafe({ EXPERIMENT_NO_FALLBACK: "1" } as any));
});

test("B: assertNoFallbackSafe does NOT throw in production when the flag is unset", () => {
  assert.doesNotThrow(() => assertNoFallbackSafe({ RAILWAY_PROJECT_ID: "c1166ef6" } as any));
});
