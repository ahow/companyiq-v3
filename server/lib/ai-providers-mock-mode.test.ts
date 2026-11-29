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

  // A JSON scoring call returns an empty object, never touching the network.
  const p = mod.getProvider("deepseek");
  assert.ok(p, "deepseek provider should exist in mock mode");
  const out = await p.complete({ system: "s", prompt: "p", json: true });
  assert.equal(out, "{}");

  const prose = await p.complete({ system: "s", prompt: "p" });
  assert.match(prose, /^\[mock:deepseek\]/);
});
