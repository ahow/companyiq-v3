import { test } from "node:test";
import assert from "node:assert/strict";
import { coerceDataPatterns, coerceRegistries } from "./framework-data-patterns.js";

// These two coercers are the canonical production guards for two of the three
// deterministic runtime crashes:
//   - coerceDataPatterns  -> "framework.dataPatterns.flatMap is not a function"
//   - coerceRegistries    -> "registry.trim is not a function"
// The tests prove that object-shaped / non-array / non-string inputs no longer
// throw and are normalised into a flat string[].

// ── coerceDataPatterns (dataPatterns.flatMap crash) ──────────────────────────

test("coerceDataPatterns: flat string[] passes through (trimmed, non-empty)", () => {
  assert.deepEqual(coerceDataPatterns(["scope 1", " scope 2 ", "", "  "]), ["scope 1", " scope 2 "]);
});

test("coerceDataPatterns: keyed object of arrays is flattened (the crash shape)", () => {
  const raw = {
    physicalClimateLexicon: ["flood", "wildfire"],
    operationalResilienceLexicon: ["downtime", ""],
  };
  // Must NOT throw (object has no .flatMap) and must flatten to strings.
  assert.deepEqual(coerceDataPatterns(raw), ["flood", "wildfire", "downtime"]);
});

test("coerceDataPatterns: non-array / non-object / null inputs default to []", () => {
  for (const bad of [null, undefined, 42, "a string", true]) {
    assert.deepEqual(coerceDataPatterns(bad as unknown), [], `input ${String(bad)}`);
  }
});

test("coerceDataPatterns: array with mixed non-string entries drops non-strings", () => {
  assert.deepEqual(coerceDataPatterns(["ok", 5, null, { a: 1 }, "two"] as unknown), ["ok", "two"]);
});

// ── coerceRegistries (registry.trim crash) ───────────────────────────────────

test("coerceRegistries: flat string[] passes through", () => {
  assert.deepEqual(coerceRegistries(["oecd.ai", "nist.gov"]), ["oecd.ai", "nist.gov"]);
});

test("coerceRegistries: array of objects is coerced via source/url/name (the crash shape)", () => {
  const raw = [
    { name: "CDP Climate Change", source: "https://www.cdp.net/" },
    { domain: "sciencebasedtargets.org" },
    { title: "Fallback Only" },
  ];
  // Must NOT throw ({}.trim is undefined) and must extract a string per entry.
  assert.deepEqual(coerceRegistries(raw), [
    "https://www.cdp.net/",
    "sciencebasedtargets.org",
    "Fallback Only",
  ]);
});

test("coerceRegistries: non-array / null / scalar inputs default to []", () => {
  for (const bad of [null, undefined, 42, true]) {
    assert.deepEqual(coerceRegistries(bad as unknown), [], `input ${String(bad)}`);
  }
});

test("coerceRegistries: keyed object of arrays is flattened and coerced", () => {
  const raw = { statutory: ["gov.au"], voluntary: [{ url: "cdp.net" }] };
  assert.deepEqual(coerceRegistries(raw), ["gov.au", "cdp.net"]);
});
