/**
 * ai-providers.no-fallback.test.ts — EXPERIMENT_NO_FALLBACK unit tests (fix #3).
 *
 * Verifies that, with EXPERIMENT_NO_FALLBACK set, completeScoring retries ONLY the
 * designated primary provider (bounded by SCORING_PROVIDER_RETRIES) and then throws
 * — it NEVER falls back to a different provider — so a paired-comparison arm aborts
 * the company instead of being graded by a substitute provider/model. The control
 * test (flag off) proves the normal production fallback behaviour is UNAFFECTED.
 *
 * Fully in-process: the provider registry is swapped for failing/succeeding mocks
 * via __setProvidersForTests. No DB, no network, no real provider keys.
 *   node --import tsx --test server/lib/ai-providers.no-fallback.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  completeScoring,
  experimentNoFallbackEnabled,
  __setProvidersForTests,
  type AIProvider,
} from "./ai-providers.js";
import { ProviderScoringError } from "./credit-breaker.js";

// A mock provider whose complete() either always throws or always succeeds, while
// counting how many times it was dispatched.
function mockProvider(
  name: string,
  family: string,
  behaviour: "fail" | "ok",
): AIProvider & { calls: number } {
  const p: any = {
    name,
    model: `${name}-model`,
    family,
    calls: 0,
    isAvailable: () => true,
    async complete() {
      p.calls += 1;
      if (behaviour === "fail") throw new Error(`mock ${name} forced application failure`);
      return `graded-by-${name}`;
    },
  };
  return p;
}

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k] as string;
  }
  return (async () => {
    try { await fn(); }
    finally {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k] as string;
      }
    }
  })();
}

test("experimentNoFallbackEnabled: honours 1/true, off by default", async () => {
  await withEnv({ EXPERIMENT_NO_FALLBACK: undefined }, async () => {
    assert.equal(experimentNoFallbackEnabled(), false, "unset → off (production default)");
  });
  await withEnv({ EXPERIMENT_NO_FALLBACK: "1" }, async () => assert.equal(experimentNoFallbackEnabled(), true));
  await withEnv({ EXPERIMENT_NO_FALLBACK: "true" }, async () => assert.equal(experimentNoFallbackEnabled(), true));
  await withEnv({ EXPERIMENT_NO_FALLBACK: "0" }, async () => assert.equal(experimentNoFallbackEnabled(), false));
});

test("EXPERIMENT_NO_FALLBACK=1: primary failure ABORTS (throws) without switching provider", async () => {
  const primary = mockProvider("mockprimary", "famA", "fail");
  const fallback = mockProvider("mockfallback", "famB", "ok");
  const restore = __setProvidersForTests([primary, fallback]);
  await withEnv(
    {
      EXPERIMENT_NO_FALLBACK: "1",
      SCORING_PROVIDER_RETRIES: "2",
      SCORING_STRICT_PROVIDER: "true",
      PROVIDER_FALLBACK_ORDER: "mockprimary,mockfallback",
    },
    async () => {
      await assert.rejects(
        () => completeScoring("mockprimary", { system: "s", prompt: "p", callType: "scoring" }),
        (err: unknown) => {
          assert.ok(err instanceof ProviderScoringError, "must throw typed ProviderScoringError");
          assert.match((err as Error).message, /\[EXPERIMENT_NO_FALLBACK\]/, "message flags the no-fallback abort");
          return true;
        },
      );
      // Primary was retried exactly SCORING_PROVIDER_RETRIES times...
      assert.equal(primary.calls, 2, "primary retried the bounded number of times");
      // ...and the fallback provider was NEVER dispatched (no provider switch).
      assert.equal(fallback.calls, 0, "fallback must NOT be used when EXPERIMENT_NO_FALLBACK=1");
    },
  );
  restore();
});

test("control (flag off): primary failure falls back to another provider (production unaffected)", async () => {
  const primary = mockProvider("mockprimary", "famA", "fail");
  const fallback = mockProvider("mockfallback", "famB", "ok");
  const restore = __setProvidersForTests([primary, fallback]);
  await withEnv(
    {
      EXPERIMENT_NO_FALLBACK: undefined, // default off
      SCORING_PROVIDER_RETRIES: "1",
      SCORING_STRICT_PROVIDER: "true",
      PROVIDER_FALLBACK_ORDER: "mockprimary,mockfallback",
    },
    async () => {
      const res = await completeScoring("mockprimary", { system: "s", prompt: "p", callType: "scoring" });
      // With fallback enabled the call succeeds via the fallback provider.
      assert.equal(res.provider, "mockfallback", "falls back to the next provider");
      assert.equal(res.text, "graded-by-mockfallback");
      assert.ok(primary.calls >= 1, "primary attempted first");
      assert.ok(fallback.calls >= 1, "fallback was used (normal behaviour)");
    },
  );
  restore();
});
