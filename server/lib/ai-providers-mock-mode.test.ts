// ai-providers-mock-mode.test.ts — P0.1 acceptance.
//
// Proves the env-selected mock-provider mode: with AI_PROVIDER_MODE=mock set
// BEFORE the module initialises, every registered provider is a network-free
// mock whose complete() returns a canned response (no paid call possible).

import { test } from "node:test";
import assert from "node:assert/strict";

test("P0.1: mock mode replaces providers with network-free mocks", async () => {
  process.env.AI_PROVIDER_MODE = "mock";
  // Fresh module graph so initProviders() reads the env we just set.
  const mod = await import(`./ai-providers.js?mock=${Date.now()}`);
  assert.equal(mod.providerMockModeEnabled(), true);

  const providers = mod.getAvailableProviders();
  assert.ok(providers.length > 0, "expected mock providers to be registered");

  // A JSON scoring call returns the explicit UNSCORED sentinel object, never
  // touching the network. ItemB: the mock stub used to return "{}", which the
  // scorer read as a valid score-0 "No" that could silently persist. It now
  // returns {unscored:true, verdict:"__CIQ_UNSCORED__", evidenceSummary:<str>}
  // so a mock run marks every measure UNSCORED (abstained), never a real "No".
  // Assert on STRUCTURE (unscored===true, verdict===sentinel) — not on the exact
  // evidenceSummary wording — so the test stays robust to copy changes while
  // still proving the risk-fix.
  const p = mod.getProvider("deepseek");
  assert.ok(p, "deepseek provider should exist in mock mode");
  const out = await p.complete({ system: "s", prompt: "p", json: true });
  const parsed = JSON.parse(out);
  assert.equal(parsed.unscored, true, "mock JSON must be marked unscored");
  assert.equal(
    parsed.verdict,
    mod.UNSCORED_SENTINEL,
    "mock JSON verdict must be the UNSCORED sentinel, never a scorable value",
  );
  assert.ok(
    mod.isUnscoredSentinel(parsed),
    "mock JSON must be recognised as the non-scoring sentinel by the scorer",
  );
  assert.equal(typeof parsed.evidenceSummary, "string");

  const prose = await p.complete({ system: "s", prompt: "p" });
  assert.match(prose, /^\[mock:deepseek\]/);
});
