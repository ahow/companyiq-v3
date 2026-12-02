/**
 * grader_paired_compare.helpers.test.ts — pure-helper unit tests for the grader
 * comparison harness. No DB, no LLM, no live calls (helpers are side-effect-free).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normProvider,
  armRunTag,
  assertValidCompanyId,
  expandProviderTag,
  collectProviders,
  offListProviders,
  corpusFingerprint,
  buildAbortedEntry,
} from "./grader_paired_compare.js";

test("normProvider: blank/undefined → unknown", () => {
  assert.equal(normProvider(undefined), "unknown");
  assert.equal(normProvider(""), "unknown");
  assert.equal(normProvider("  "), "unknown");
  assert.equal(normProvider("deepseek"), "deepseek");
});

test("armRunTag composes <base>:<label>", () => {
  assert.equal(armRunTag("experiment:grader_paired_compare", "armA"), "experiment:grader_paired_compare:armA");
  assert.equal(armRunTag("x", "armB2"), "x:armB2");
});

test("assertValidCompanyId rejects bad ids", () => {
  assert.equal(assertValidCompanyId(145), 145);
  for (const bad of [null, undefined, 0, -1, 1.5, NaN]) {
    assert.throws(() => assertValidCompanyId(bad as any), /invalid company_id/);
  }
});

test("expandProviderTag splits compounds and strips role annotations", () => {
  assert.deepEqual(expandProviderTag("deepseek"), ["deepseek"]);
  assert.deepEqual(expandProviderTag("deepseek+glm-4.6-zai(3-way)"), ["deepseek", "glm-4.6-zai"]);
  assert.deepEqual(expandProviderTag("gpt5-arbiter(arbiter→deepseek)"), ["gpt5-arbiter"]);
  assert.deepEqual(expandProviderTag(""), []);
});

test("collectProviders unions cascadeProviders + gradedBy atomics", () => {
  const measures = [
    { measureId: "G1", verdict: "Yes", score: 1, gradedBy: "deepseek", cascadeProviders: ["deepseek", "glm-4.6-zai"] },
    { measureId: "A5", verdict: "No", score: 0, gradedBy: "gpt5-arbiter(arbiter→deepseek)", cascadeProviders: ["deepseek+glm-4.6-zai(3-way)", "gpt5-arbiter"] },
  ];
  assert.deepEqual(collectProviders(measures), ["deepseek", "glm-4.6-zai", "gpt5-arbiter"]);
});

test("offListProviders: arm A (deepseek/glm/gpt5) clean; arm B (deepseek/gpt5) flags glm", () => {
  const armAMeasures = [
    { measureId: "G1", verdict: "Yes", score: 1, cascadeProviders: ["deepseek", "glm-4.6-zai"] },
    { measureId: "A5", verdict: "No", score: 0, cascadeProviders: ["deepseek", "glm-4.6-zai"], gradedBy: "gpt5-arbiter" },
  ];
  const armBMeasures = [
    { measureId: "G1", verdict: "Yes", score: 1, cascadeProviders: ["deepseek", "deepseek"] },
  ];
  const allowA = new Set(["deepseek", "glm-4.6-zai", "gpt5-arbiter"]);
  const allowB = new Set(["deepseek", "gpt5-arbiter"]);
  assert.deepEqual(offListProviders(armAMeasures, allowA), []);
  assert.deepEqual(offListProviders(armBMeasures, allowB), []);
  // A GLM provider leaking into arm B is off-list → flagged (would drop the company).
  const leaked = [{ measureId: "G1", verdict: "Yes", score: 1, cascadeProviders: ["deepseek", "glm-4.6-zai"] }];
  assert.deepEqual(offListProviders(leaked, allowB), ["glm-4.6-zai"]);
  // An unexpected openrouter fallback is off-list in BOTH arms.
  const fallback = [{ measureId: "G1", verdict: "Yes", score: 1, cascadeProviders: ["deepseek", "openrouter"] }];
  assert.deepEqual(offListProviders(fallback, allowA), ["openrouter"]);
});

test("corpusFingerprint is stable and order-sensitive to doc ids", () => {
  const a = corpusFingerprint([1, 2, 3], ["aaa", "bb", "c"]);
  const b = corpusFingerprint([1, 2, 3], ["aaa", "bb", "c"]);
  const c = corpusFingerprint([3, 2, 1], ["aaa", "bb", "c"]);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("buildAbortedEntry records a cascade stage timeout as aborted", () => {
  const co = { id: 145, name: "Acme PLC", batchId: 26 };
  // Mirror analyzer.ts's CascadeStageTimeoutError: name="StageTimeoutError", with a
  // message — without importing analyzer.ts (which would pull DB/LLM deps).
  const err = new Error("cascade stage 'deepseek' exceeded 120000ms (treated as failed)");
  err.name = "StageTimeoutError";
  assert.deepEqual(buildAbortedEntry(co, err), {
    companyId: 145,
    companyName: "Acme PLC",
    anchorBatchId: 26,
    aborted: true,
    abortReason: "cascade stage 'deepseek' exceeded 120000ms (treated as failed)",
    abortKind: "StageTimeoutError",
  });
});

test("buildAbortedEntry records a generic error as aborted (abortKind falls back to Error)", () => {
  const co = { id: 7, name: "Beta Corp", batchId: 21 };
  const err = new Error("some other scoring failure");
  // A plain Error has name "Error".
  const out = buildAbortedEntry(co, err);
  assert.equal(out.aborted, true);
  assert.equal(out.companyId, 7);
  assert.equal(out.companyName, "Beta Corp");
  assert.equal(out.anchorBatchId, 21);
  assert.equal(out.abortReason, "some other scoring failure");
  assert.equal(out.abortKind, "Error");
});

test("buildAbortedEntry tolerates a non-Error throw", () => {
  const co = { id: 9, name: "Gamma Ltd", batchId: 21 };
  const out = buildAbortedEntry(co, "boom");
  assert.equal(out.aborted, true);
  assert.equal(out.abortReason, "boom");
  assert.equal(out.abortKind, "Error");
});
