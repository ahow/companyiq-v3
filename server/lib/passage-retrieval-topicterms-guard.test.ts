import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveTopicTerms } from "./passage-retrieval.js";

// In-situ guard for the "dataPatterns.flatMap/.map is not a function" family:
// deriveTopicTerms() consumes the raw dataPatterns field shape. A non-array
// value (e.g. the keyed-object lexicon shape) must be ignored, never thrown on.

test("deriveTopicTerms: non-array dataPatterns (keyed object) does not throw", () => {
  assert.doesNotThrow(() => {
    deriveTopicTerms(
      "climate transition risk disclosure",
      "Climate Framework",
      undefined,
      { physicalClimateLexicon: ["flood"] } as unknown as string[],
    );
  });
});

test("deriveTopicTerms: null/undefined/scalar dataPatterns do not throw", () => {
  for (const bad of [null, undefined, 42, "a string", true]) {
    assert.doesNotThrow(() => {
      deriveTopicTerms("nature and biodiversity", "Nature Framework", undefined, bad as unknown as string[]);
    }, `input ${String(bad)}`);
  }
});

test("deriveTopicTerms: valid string[] dataPatterns still contribute tokens", () => {
  const terms = deriveTopicTerms(undefined, undefined, undefined, ["biodiversity offsets", "deforestation"]);
  // tokens are lowercased, length>=4, de-duped; "biodiversity"/"deforestation" survive
  assert.ok(terms.includes("biodiversity"), "biodiversity token present");
  assert.ok(terms.includes("deforestation"), "deforestation token present");
});
