/**
 * retrieval_paired_compare.integrity.test.ts — comparison-integrity (s9) unit tests.
 *
 * Covers the pure drop-arm-mismatched logic (partitionArmMatchedPairs) with
 * synthetic per-measure entries. No live providers, no DB. Run:
 *   node --import tsx --test server/scripts/retrieval_paired_compare.integrity.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { partitionArmMatchedPairs, normProvider, armRunTag, assertValidCompanyId } from "./retrieval_paired_compare.js";

// ─── Fix #1: per-arm run_tag produces DISTINCT tags ───────────────────────────
test("armRunTag: each arm gets a distinct <base>:<arm> tag", () => {
  const base = "experiment:retrieval_paired_compare";
  const off = armRunTag(base, "armOff");
  const on = armRunTag(base, "armOn");
  const offAgain = armRunTag(base, "armOffAgain");
  // Composed correctly off the base tag.
  assert.equal(off, "experiment:retrieval_paired_compare:armOff");
  assert.equal(on, "experiment:retrieval_paired_compare:armOn");
  assert.equal(offAgain, "experiment:retrieval_paired_compare:armOffAgain");
  // All three are DISTINCT so per-arm spend/call-counts are reconcilable.
  assert.equal(new Set([off, on, offAgain]).size, 3, "all arm tags must be distinct");
  // Each still carries the shared base prefix so the run is groupable.
  for (const t of [off, on, offAgain]) assert.ok(t.startsWith(base + ":"));
});

// ─── Fix #2: company_id guard fails fast on 0 / NULL / bad ids ─────────────────
test("assertValidCompanyId: throws on null/undefined/0/negative/non-integer", () => {
  assert.throws(() => assertValidCompanyId(null), /invalid company_id=null/);
  assert.throws(() => assertValidCompanyId(undefined), /invalid company_id=undefined/);
  assert.throws(() => assertValidCompanyId(0), /invalid company_id=0/);
  assert.throws(() => assertValidCompanyId(-5), /invalid company_id=-5/);
  assert.throws(() => assertValidCompanyId(1.5), /invalid company_id=1\.5/);
  assert.throws(() => assertValidCompanyId(NaN), /invalid company_id=NaN/);
  // The guard message explains WHY (paid_call_events.company_id would be NULL/0).
  assert.throws(() => assertValidCompanyId(0), /paid_call_events\.company_id would be NULL\/0/);
});

test("assertValidCompanyId: returns the id unchanged for a valid positive integer", () => {
  assert.equal(assertValidCompanyId(145), 145);
  assert.equal(assertValidCompanyId(1), 1);
});

test("normProvider: blank / undefined → unknown", () => {
  assert.equal(normProvider(undefined), "unknown");
  assert.equal(normProvider(null), "unknown");
  assert.equal(normProvider(""), "unknown");
  assert.equal(normProvider("  "), "unknown");
  assert.equal(normProvider("deepseek"), "deepseek");
});

test("matched pairs are kept; mismatched excluded + listed; denominator correct", () => {
  const results = [
    {
      companyId: 1,
      companyName: "Acme",
      off: [
        { measureId: "G1", verdict: "Yes", score: 1, provider: "deepseek", model: "deepseek-chat" }, // matched, changed
        { measureId: "A5", verdict: "No", score: 0, provider: "deepseek", model: "deepseek-chat" },  // matched, unchanged
        { measureId: "L3", verdict: "Yes", score: 1, provider: "deepseek", model: "deepseek-chat" }, // provider mismatch → dropped
        { measureId: "G2", verdict: "No", score: 0, provider: "glm-4.6", model: "glm-4.6" },         // model mismatch → dropped
      ],
      on: [
        { measureId: "G1", verdict: "No", score: 0, provider: "deepseek", model: "deepseek-chat" },  // changed
        { measureId: "A5", verdict: "No", score: 0, provider: "deepseek", model: "deepseek-chat" },  // unchanged
        { measureId: "L3", verdict: "No", score: 0, provider: "openrouter", model: "deepseek-chat" },// fallback provider differs
        { measureId: "G2", verdict: "Yes", score: 1, provider: "glm-4.6", model: "glm-4.6-fallback" },// model differs
      ],
    },
    {
      companyId: 2,
      companyName: "Globex",
      off: [
        { measureId: "G1", verdict: "Yes", score: 1, provider: "deepseek", model: "deepseek-chat" }, // matched, changed
        { measureId: "A5", verdict: "Yes", score: 1 }, // no provider/model on EITHER arm (old checkpoint) → unknown==unknown, matched
      ],
      on: [
        { measureId: "G1", verdict: "Partial", score: 0, provider: "deepseek", model: "deepseek-chat" },
        { measureId: "A5", verdict: "Yes", score: 1 }, // unknown vs unknown → matched, unchanged
      ],
    },
  ];

  const p = partitionArmMatchedPairs(results);

  // 4 matched pairs total: (1,G1),(1,A5),(2,G1),(2,A5).
  assert.equal(p.matchedDenominator, 4, "arm-matched denominator");
  // 2 dropped: (1,L3) provider mismatch, (1,G2) model mismatch.
  assert.equal(p.droppedCount, 2, "dropped count");
  // changed over matched only: (1,G1) and (2,G1) = 2.
  assert.equal(p.changedCount, 2, "verdict changes over matched pairs");

  // mismatched list has exactly L3 and G2, with correct provider/model recorded.
  const mm = [...p.mismatchedPairs].sort((a, b) => a.measureId.localeCompare(b.measureId));
  assert.equal(mm.length, 2);
  assert.deepEqual(mm.map((x) => x.measureId), ["G2", "L3"]);
  const l3 = mm.find((x) => x.measureId === "L3")!;
  assert.equal(l3.offProvider, "deepseek");
  assert.equal(l3.onProvider, "openrouter");
  const g2 = mm.find((x) => x.measureId === "G2")!;
  assert.equal(g2.offModel, "glm-4.6");
  assert.equal(g2.onModel, "glm-4.6-fallback");

  // mismatched pairs must NOT appear among matched pairs.
  const matchedKeys = new Set(p.matchedPairs.map((x) => `${x.companyId}|${x.measureId}`));
  assert.ok(!matchedKeys.has("1|L3"));
  assert.ok(!matchedKeys.has("1|G2"));
  assert.ok(matchedKeys.has("1|G1"));
  assert.ok(matchedKeys.has("2|A5"));
});

test("old checkpoint with NO provider/model on either arm is treated as unknown==unknown (kept, never crashes)", () => {
  const results = [
    {
      companyId: 9,
      companyName: "Legacy",
      off: [{ measureId: "G1", verdict: "Yes", score: 1 }],
      on: [{ measureId: "G1", verdict: "No", score: 0 }],
    },
  ];
  const p = partitionArmMatchedPairs(results);
  assert.equal(p.matchedDenominator, 1);
  assert.equal(p.droppedCount, 0);
  assert.equal(p.changedCount, 1);
});

test("measure present in only one arm is not a pair (ignored)", () => {
  const results = [
    {
      companyId: 3,
      off: [{ measureId: "G1", verdict: "Yes", score: 1, provider: "deepseek", model: "deepseek-chat" }],
      on: [], // ON arm missing G1 entirely
    },
  ];
  const p = partitionArmMatchedPairs(results);
  assert.equal(p.matchedDenominator, 0);
  assert.equal(p.droppedCount, 0);
  assert.equal(p.changedCount, 0);
});
