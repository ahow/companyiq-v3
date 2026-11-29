// ai-providers-key-handling.test.ts — P0.2 acceptance.
//
// Proves that the Mistral and MiniMax providers no longer carry a baked-in
// fallback API key: with the relevant env var unset, the provider must report
// unavailable (collectApiKeys → [] → isAvailable() === false). With the env var
// set, it must report available. No network calls are made.

import { test } from "node:test";
import assert from "node:assert/strict";
import { collectApiKeys, __providerClassesForTests } from "./ai-providers.js";

const { OpenAICompatibleProvider } = __providerClassesForTests;

function withEnv(name: string, value: string | undefined, fn: () => void) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

for (const name of ["MISTRAL_API_KEY", "MINIMAX_API_KEY"]) {
  test(`P0.2: ${name} unset → collectApiKeys returns no keys`, () => {
    withEnv(name, undefined, () => {
      // Also clear numbered variants that collectApiKeys consults.
      const saved: Record<string, string | undefined> = {};
      for (let i = 2; i <= 10; i++) {
        const k = `${name}${i}`;
        saved[k] = process.env[k];
        delete process.env[k];
      }
      try {
        assert.deepEqual(collectApiKeys(name), []);
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  });
}

test("P0.2: Mistral provider reports unavailable when MISTRAL_API_KEY is unset", () => {
  withEnv("MISTRAL_API_KEY", undefined, () => {
    const p = new OpenAICompatibleProvider({
      name: "mistral",
      model: "mistral-large-latest",
      family: "mistral",
      apiKeyEnv: "MISTRAL_API_KEY",
      baseUrl: "https://api.mistral.ai/v1",
    });
    assert.equal(p.isAvailable(), false);
  });
});

test("P0.2: Mistral provider reports available when MISTRAL_API_KEY is set", () => {
  withEnv("MISTRAL_API_KEY", "env-supplied-test-key", () => {
    const p = new OpenAICompatibleProvider({
      name: "mistral",
      model: "mistral-large-latest",
      family: "mistral",
      apiKeyEnv: "MISTRAL_API_KEY",
      baseUrl: "https://api.mistral.ai/v1",
    });
    assert.equal(p.isAvailable(), true);
  });
});

test("P0.2: MiniMax provider reports unavailable when MINIMAX_API_KEY is unset", () => {
  withEnv("MINIMAX_API_KEY", undefined, () => {
    const p = new OpenAICompatibleProvider({
      name: "minimax",
      model: "MiniMax-Text-01",
      family: "minimax",
      apiKeyEnv: "MINIMAX_API_KEY",
      baseUrl: "https://api.minimax.io/v1",
      supportsJsonMode: false,
    });
    assert.equal(p.isAvailable(), false);
  });
});
