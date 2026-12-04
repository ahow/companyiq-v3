import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseUsage,
  computeCost,
  lookupPrice,
  normalizeModelName,
  loadPriceTable,
  resetPriceTableCache,
  type PriceTable,
} from "./llm-usage.js";

// A fixed, self-contained price table so tests don't depend on env or defaults.
const TABLE: PriceTable = {
  "deepseek": { inputPerMillion: 0.28, outputPerMillion: 0.42 },
  "glm-4.6": { inputPerMillion: 0.6, outputPerMillion: 2.2 },
  "claude-sonnet": { inputPerMillion: 3.0, outputPerMillion: 15.0 },
};

// ─── parseUsage: both provider shapes ────────────────────────────────────────

test("parseUsage parses OpenAI-compatible shape (prompt/completion/total)", () => {
  const u = parseUsage({ prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 });
  assert.equal(u.promptTokens, 1000);
  assert.equal(u.completionTokens, 200);
  assert.equal(u.totalTokens, 1200);
});

test("parseUsage parses Anthropic shape (input/output tokens, derives total)", () => {
  const u = parseUsage({ input_tokens: 500, output_tokens: 50 });
  assert.equal(u.promptTokens, 500);
  assert.equal(u.completionTokens, 50);
  assert.equal(u.totalTokens, 550); // derived when total absent
});

test("parseUsage parses Gemini shape (usageMetadata counts)", () => {
  const u = parseUsage({ promptTokenCount: 300, candidatesTokenCount: 40, totalTokenCount: 340 });
  assert.equal(u.promptTokens, 300);
  assert.equal(u.completionTokens, 40);
  assert.equal(u.totalTokens, 340);
});

test("parseUsage returns nulls for missing/invalid usage (never throws)", () => {
  for (const bad of [null, undefined, {}, 42, "x", { prompt_tokens: "nope" }]) {
    const u = parseUsage(bad as any);
    assert.equal(u.promptTokens, null);
    assert.equal(u.completionTokens, null);
    assert.equal(u.totalTokens, null);
  }
});

// ─── lookupPrice: substring / longest-match ──────────────────────────────────

test("lookupPrice matches dated/versioned model names via longest substring key", () => {
  // "claude-sonnet-4-5-20250929" should match "claude-sonnet", not a shorter key
  const p = lookupPrice("claude-sonnet-4-5-20250929", TABLE);
  assert.ok(p);
  assert.equal(p!.inputPerMillion, 3.0);
});

test("lookupPrice is case-insensitive and exact-first", () => {
  const p = lookupPrice("DeepSeek", TABLE);
  assert.ok(p);
  assert.equal(p!.inputPerMillion, 0.28);
});

test("lookupPrice returns null for an unknown model", () => {
  assert.equal(lookupPrice("mystery-model-x", TABLE), null);
});

// ─── computeCost: USD math + unknown model ───────────────────────────────────

test("computeCost computes USD from tokens + price table", () => {
  const usage = parseUsage({ prompt_tokens: 1_000_000, completion_tokens: 1_000_000 });
  const cost = computeCost(usage, "deepseek", TABLE);
  assert.ok(Math.abs((cost.inputCostUsd ?? -1) - 0.28) < 1e-9);
  assert.ok(Math.abs((cost.outputCostUsd ?? -1) - 0.42) < 1e-9);
  assert.ok(Math.abs((cost.totalCostUsd ?? -1) - 0.7) < 1e-9);
});

test("computeCost scales linearly with partial-million token counts", () => {
  const usage = parseUsage({ prompt_tokens: 500_000, completion_tokens: 250_000 });
  const cost = computeCost(usage, "glm-4.6", TABLE);
  // 0.5M * 0.6 = 0.30 ; 0.25M * 2.2 = 0.55 ; total 0.85
  assert.ok(Math.abs((cost.inputCostUsd ?? -1) - 0.3) < 1e-9);
  assert.ok(Math.abs((cost.outputCostUsd ?? -1) - 0.55) < 1e-9);
  assert.ok(Math.abs((cost.totalCostUsd ?? -1) - 0.85) < 1e-9);
});

test("computeCost returns null cost for unknown model (tokens still parsed)", () => {
  const usage = parseUsage({ prompt_tokens: 1000, completion_tokens: 100 });
  const cost = computeCost(usage, "unknown-model", TABLE);
  assert.equal(cost.inputCostUsd, null);
  assert.equal(cost.outputCostUsd, null);
  assert.equal(cost.totalCostUsd, null);
});

test("computeCost treats missing token counts as 0 when price is known", () => {
  const usage = parseUsage(null);
  const cost = computeCost(usage, "deepseek", TABLE);
  assert.equal(cost.inputCostUsd, 0);
  assert.equal(cost.outputCostUsd, 0);
  assert.equal(cost.totalCostUsd, 0);
});

// ─── loadPriceTable: env override merges over defaults ────────────────────────

test("loadPriceTable merges LLM_PRICE_TABLE_JSON over built-in defaults", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  try {
    resetPriceTableCache();
    process.env.LLM_PRICE_TABLE_JSON = JSON.stringify({
      "deepseek": { inputPerMillion: 9.99, outputPerMillion: 8.88 },
      "brand-new-model": { inputPerMillion: 1.11, outputPerMillion: 2.22 },
    });
    const table = loadPriceTable();
    // Overridden default
    assert.equal(table["deepseek"].inputPerMillion, 9.99);
    // New model added
    assert.equal(table["brand-new-model"].outputPerMillion, 2.22);
    // A built-in that wasn't overridden still present
    assert.ok(table["claude"]);
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});

test("loadPriceTable ignores malformed env JSON (falls back to defaults)", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  try {
    resetPriceTableCache();
    process.env.LLM_PRICE_TABLE_JSON = "{not valid json";
    const table = loadPriceTable();
    assert.ok(table["deepseek"]); // defaults intact
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});

// ─── normalizeModelName: generic provider-prefix stripping ───────────────────

test("normalizeModelName strips a single provider namespace segment", () => {
  assert.equal(normalizeModelName("mistralai/mistral-large"), "mistral-large");
  assert.equal(normalizeModelName("openai/gpt-5"), "gpt-5");
  assert.equal(normalizeModelName("anthropic/claude-sonnet-4-5"), "claude-sonnet-4-5");
  assert.equal(normalizeModelName("x-ai/grok-2"), "grok-2");
});

test("normalizeModelName keeps only the last segment for nested namespaces", () => {
  assert.equal(normalizeModelName("a/b/c/deepseek-chat"), "deepseek-chat");
});

test("normalizeModelName leaves bare model names and trims whitespace", () => {
  assert.equal(normalizeModelName("gpt-5"), "gpt-5");
  assert.equal(normalizeModelName("  deepseek-chat  "), "deepseek-chat");
  assert.equal(normalizeModelName(""), "");
  assert.equal(normalizeModelName(null as any), "");
  assert.equal(normalizeModelName(undefined as any), "");
});

// ─── lookupPrice: normalisation resolves provider-prefixed names ─────────────

test("lookupPrice resolves provider-prefixed names via normalisation", () => {
  const table: PriceTable = {
    "mistral-large": { inputPerMillion: 2.0, outputPerMillion: 6.0 },
    "gpt-5": { inputPerMillion: 1.25, outputPerMillion: 10.0 },
  };
  const m = lookupPrice("mistralai/mistral-large", table);
  assert.ok(m);
  assert.equal(m!.outputPerMillion, 6.0);
  const g = lookupPrice("openai/gpt-5", table);
  assert.ok(g);
  assert.equal(g!.inputPerMillion, 1.25);
});

// ─── Default table now prices the previously-unpriced production models ──────

test("loadPriceTable prices mistral-large and gpt-5 by default (incl. provider prefix)", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  try {
    if (prev !== undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    resetPriceTableCache();
    const table = loadPriceTable();
    // Real production model ids carried a provider prefix and were NULL-costed.
    const mistral = lookupPrice("mistralai/mistral-large", table);
    assert.ok(mistral, "mistralai/mistral-large should now be priced");
    const gpt = lookupPrice("openai/gpt-5", table);
    assert.ok(gpt, "openai/gpt-5 should now be priced");
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});

// ─── Read-time recompute: cost derived from tokens × current default table ───

test("computeCost prices provider-prefixed production models from stored tokens", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  try {
    if (prev !== undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    resetPriceTableCache();
    const table = loadPriceTable();
    // 1M in / 1M out against mistral-large defaults (2.0 in, 6.0 out) = 8.0
    const usage = parseUsage({ prompt_tokens: 1_000_000, completion_tokens: 1_000_000 });
    const cost = computeCost(usage, "mistralai/mistral-large", table);
    assert.ok(Math.abs((cost.inputCostUsd ?? -1) - 2.0) < 1e-9);
    assert.ok(Math.abs((cost.outputCostUsd ?? -1) - 6.0) < 1e-9);
    assert.ok(Math.abs((cost.totalCostUsd ?? -1) - 8.0) < 1e-9);
    // gpt-5 defaults (1.25 in, 10.0 out) → 11.25 for 1M/1M
    const gptCost = computeCost(usage, "openai/gpt-5", table);
    assert.ok(Math.abs((gptCost.totalCostUsd ?? -1) - 11.25) < 1e-9);
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});

test("lookupPrice resolves mistral-medium to its own price, not the generic mistral fallback", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  try {
    if (prev !== undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    resetPriceTableCache();
    const table = loadPriceTable();
    // mistralai/mistral-medium-3.1 normalises to "mistral-medium-3.1". Both the
    // "mistral" (len 7) and "mistral-medium" (len 14) keys are substrings; the
    // longest-substring-wins rule must pick "mistral-medium" (0.40 / 2.00), NOT
    // the generic "mistral" fallback (2.00 / 6.00).
    const p = lookupPrice("mistralai/mistral-medium-3.1", table);
    assert.ok(p, "mistralai/mistral-medium-3.1 should be priced");
    assert.ok(Math.abs((p?.inputPerMillion ?? -1) - 0.4) < 1e-9);
    assert.ok(Math.abs((p?.outputPerMillion ?? -1) - 2.0) < 1e-9);
    // The generic mistral key still resolves to the large-tier fallback.
    const generic = lookupPrice("mistralai/mistral-large", table);
    assert.ok(Math.abs((generic?.inputPerMillion ?? -1) - 2.0) < 1e-9);
    assert.ok(Math.abs((generic?.outputPerMillion ?? -1) - 6.0) < 1e-9);
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});

// ─── Cost-ledger pricing fix: gpt-5-mini / gpt-4o / gpt-4o-mini / minimax ─────
// Regression guards for the default-table pricing fix. These exercise the REAL
// default table (no env override), so they lock the shipped built-in prices.

test("default table: gpt-5-mini is NOT charged at full gpt-5 rates (5x bug fix)", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  delete process.env.LLM_PRICE_TABLE_JSON;
  try {
    resetPriceTableCache();
    const table = loadPriceTable();
    // Both the direct "gpt-5-mini" and the arbiter's routed "openai/gpt-5-mini"
    // must resolve to the mini rates ($0.25/$2.00), NOT the gpt-5 rates
    // ($1.25/$10.00) they fell through to before this fix.
    for (const m of ["gpt-5-mini", "openai/gpt-5-mini"]) {
      const p = lookupPrice(m, table);
      assert.ok(p, `${m} should be priced`);
      assert.ok(Math.abs((p?.inputPerMillion ?? -1) - 0.25) < 1e-9, `${m} input`);
      assert.ok(Math.abs((p?.outputPerMillion ?? -1) - 2.0) < 1e-9, `${m} output`);
    }
    // Full gpt-5 itself is unchanged.
    const full = lookupPrice("gpt-5", table);
    assert.ok(Math.abs((full?.inputPerMillion ?? -1) - 1.25) < 1e-9);
    assert.ok(Math.abs((full?.outputPerMillion ?? -1) - 10.0) < 1e-9);
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});

test("default table: gpt-4o, gpt-4o-mini and minimax are priced (were $0)", () => {
  const prev = process.env.LLM_PRICE_TABLE_JSON;
  delete process.env.LLM_PRICE_TABLE_JSON;
  try {
    resetPriceTableCache();
    const table = loadPriceTable();
    const gpt4o = lookupPrice("gpt-4o", table);
    assert.ok(Math.abs((gpt4o?.inputPerMillion ?? -1) - 2.5) < 1e-9);
    assert.ok(Math.abs((gpt4o?.outputPerMillion ?? -1) - 10.0) < 1e-9);
    // Longest-substring must resolve gpt-4o-mini to its own (cheaper) entry,
    // never to the gpt-4o entry above.
    const mini = lookupPrice("gpt-4o-mini", table);
    assert.ok(Math.abs((mini?.inputPerMillion ?? -1) - 0.15) < 1e-9);
    assert.ok(Math.abs((mini?.outputPerMillion ?? -1) - 0.6) < 1e-9);
    // MiniMax-Text-01 normalises to "minimax-text-01" and matches "minimax".
    const mm = lookupPrice("MiniMax-Text-01", table);
    assert.ok(mm, "MiniMax-Text-01 should be priced");
    assert.ok(Math.abs((mm?.inputPerMillion ?? -1) - 0.2) < 1e-9);
    assert.ok(Math.abs((mm?.outputPerMillion ?? -1) - 1.1) < 1e-9);
    // A known-cost computation sanity check (cost is no longer null).
    const c = computeCost({ promptTokens: 1_000_000, completionTokens: 1_000_000, totalTokens: 2_000_000 }, "gpt-4o-mini", table);
    assert.ok(Math.abs((c.totalCostUsd ?? -1) - 0.75) < 1e-9);
  } finally {
    if (prev === undefined) delete process.env.LLM_PRICE_TABLE_JSON;
    else process.env.LLM_PRICE_TABLE_JSON = prev;
    resetPriceTableCache();
  }
});
