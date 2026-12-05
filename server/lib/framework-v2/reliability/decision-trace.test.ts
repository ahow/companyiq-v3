// decision-trace tests (pure, DB-free) — WS-B (P1) per-decision traceability.
// Run: DATABASE_URL=dummy npx tsx --test server/lib/framework-v2/reliability/decision-trace.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDecisionTrace,
  computeFrameworkContentHash,
  derivePassageId,
  computeEvidencePackHash,
} from "./decision-trace.js";
import type { CanonicalRuleTrace } from "./canonical-rule.js";

// A representative, fully-bound canonical rule trace (substantive provenance).
function substantiveTrace(overrides: Partial<CanonicalRuleTrace> = {}): CanonicalRuleTrace {
  return {
    ruleId: "rule:1.1",
    ruleVersion: 1,
    sourceField: "substantiveDefinition",
    provenance: "substantive",
    flaggedForReview: false,
    clausesUsed: ["A named strategy is disclosed", "with substantive content"],
    finalDecisionBasis: "Yes-bar governed by substantiveDefinition (provenance: substantive).",
    frameworkHash: "abc123measurehash",
    ...overrides,
  };
}

// ── computeFrameworkContentHash ────────────────────────────────────────────────

test("computeFrameworkContentHash is deterministic for identical inputs", () => {
  const fw = { id: 13, version: 2, topicTerm: "AI governance", topicSynonyms: ["artificial intelligence"] };
  const measures = [
    { measureId: "1.1", substantiveDefinition: "x", scoringGuidance: "y" },
    { measureId: "1.2", substantiveDefinition: "z" },
  ];
  const a = computeFrameworkContentHash(fw, measures);
  const b = computeFrameworkContentHash(fw, measures);
  assert.equal(a, b, "same framework + measures ⇒ same hash");
  assert.equal(a.length, 32, "hash is 32 hex chars");
});

test("computeFrameworkContentHash is order-sensitive (a reordered set is a different executed framework)", () => {
  const fw = { id: 13, version: 2, topicTerm: "AI governance", topicSynonyms: [] };
  const m1 = { measureId: "1.1", substantiveDefinition: "x" };
  const m2 = { measureId: "1.2", substantiveDefinition: "z" };
  const forward = computeFrameworkContentHash(fw, [m1, m2]);
  const reversed = computeFrameworkContentHash(fw, [m2, m1]);
  assert.notEqual(forward, reversed, "measure order changes the framework hash");
});

test("computeFrameworkContentHash changes when a measure's decision-relevant content changes", () => {
  const fw = { id: 13, version: 1, topicTerm: "t", topicSynonyms: [] };
  const before = computeFrameworkContentHash(fw, [{ measureId: "1.1", substantiveDefinition: "old" }]);
  const after = computeFrameworkContentHash(fw, [{ measureId: "1.1", substantiveDefinition: "new" }]);
  assert.notEqual(before, after, "editing substantiveDefinition moves the hash");
});

// ── buildDecisionTrace: happy path ─────────────────────────────────────────────

test("a fully-bound positive decision produces a pass record with bound evidence + clauses", () => {
  const trace = buildDecisionTrace({
    companyId: 42,
    measureId: "1.1",
    verdict: "Yes",
    quotes: [
      { text: "The Board approved the AI strategy in 2024.", source: "Annual Report", sourceUrl: "https://x/ar.pdf", page: 12 },
    ],
    canonicalRuleTrace: substantiveTrace(),
    runId: 777,
    frameworkId: 13,
    frameworkVersion: 2,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.schemaVersion, 1);
  assert.equal(trace.runId, 777);
  assert.equal(trace.validation.status, "pass");
  assert.equal(trace.validation.flaggedForReview, false);
  assert.equal(trace.diagnostics.length, 0, "fully-bound decision has no diagnostics");
  assert.equal(trace.evidencePassages.length, 1);
  assert.equal(trace.evidencePassages[0].page, 12);
  assert.deepEqual(trace.evidenceBoundToClauses, substantiveTrace().clausesUsed);
  assert.equal(trace.canonicalRule?.ruleId, "rule:1.1");
  assert.equal(trace.fallbackActivated, false);
});

// ── buildDecisionTrace: fail-loud paths ────────────────────────────────────────

test("FAIL-LOUD: a decision with no canonical rule is surfaced (status fail), never silently blank", () => {
  const trace = buildDecisionTrace({
    companyId: 1,
    measureId: "9.9",
    verdict: "Yes",
    quotes: [{ text: "some evidence", source: "Doc" }],
    canonicalRuleTrace: null,
    frameworkId: 13,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.canonicalRule, null);
  assert.equal(trace.validation.status, "fail");
  assert.ok(trace.diagnostics.length >= 1, "diagnostics record the missing rule");
  assert.ok(/no canonical rule/i.test(trace.diagnostics.join(" ")));
});

test("FAIL-LOUD: a positive verdict with no bound evidence is surfaced (status fail)", () => {
  const trace = buildDecisionTrace({
    companyId: 1,
    measureId: "1.1",
    verdict: "Yes",
    quotes: [], // no evidence
    canonicalRuleTrace: substantiveTrace(),
    frameworkId: 13,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.validation.status, "fail");
  assert.ok(/no bound evidence/i.test(trace.diagnostics.join(" ")));
});

test("diagnostic sidecar quotes (diag://) are NOT counted as bound evidence", () => {
  const trace = buildDecisionTrace({
    companyId: 1,
    measureId: "1.1",
    verdict: "Yes",
    quotes: [
      { text: "retrieval diagnostic payload", source: "retrieval", sourceUrl: "diag://retrieval-v1" },
      { text: "evidence gate payload", source: "evidence-gate", sourceUrl: "diag://evidence-gate-v1" },
    ],
    canonicalRuleTrace: substantiveTrace(),
    frameworkId: 13,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.evidencePassages.length, 0, "diag:// quotes are excluded");
  // Positive verdict + only diagnostic quotes ⇒ still fail-loud (no real evidence).
  assert.equal(trace.validation.status, "fail");
});

// ── buildDecisionTrace: three-valued status ────────────────────────────────────

test("a flagged-for-review rule yields status 'unknown' (not pass, not fail)", () => {
  const trace = buildDecisionTrace({
    companyId: 1,
    measureId: "1.1",
    verdict: "Yes",
    quotes: [{ text: "evidence", source: "Doc" }],
    canonicalRuleTrace: substantiveTrace({ flaggedForReview: true, provenance: "fallback-derived", sourceField: "fallbackYesCriterion" }),
    frameworkId: 13,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.validation.status, "unknown");
  assert.equal(trace.validation.flaggedForReview, true);
  assert.equal(trace.fallbackActivated, true, "fallback-derived provenance activates the fallback flag");
  assert.ok(trace.fallbackReason && trace.fallbackReason.length > 0, "fallback reason is populated");
});

test("an indeterminate verdict with a bound rule yields status 'unknown'", () => {
  const trace = buildDecisionTrace({
    companyId: 1,
    measureId: "1.1",
    verdict: "Insufficient evidence",
    quotes: [], // negative/indeterminate verdicts do not require bound evidence
    canonicalRuleTrace: substantiveTrace(),
    frameworkId: 13,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.validation.status, "unknown");
  assert.equal(trace.diagnostics.length, 0, "an indeterminate verdict without evidence is not a fail");
});

test("a negative (No) verdict without evidence is a clean pass (no positive-evidence requirement)", () => {
  const trace = buildDecisionTrace({
    companyId: 1,
    measureId: "1.1",
    verdict: "No",
    quotes: [],
    canonicalRuleTrace: substantiveTrace(),
    frameworkId: 13,
    frameworkHash: "fwhash",
  });
  assert.equal(trace.validation.status, "pass");
  assert.equal(trace.diagnostics.length, 0);
});

// ── withCascadeInTrace: persist cascade voting detail (additive) ────────────────
// Proves that a cascade-scored measure's _cascade + _gradedBy land in the saved
// decision_trace, and that evidencePassages / other fields are preserved intact.

import { withCascadeInTrace } from "./decision-trace.js";

// A representative arbiter-majority _cascade as built by scoreWithCascade.
function arbiterCascade() {
  return {
    stage: "arbiter-majority",
    providers: ["deepseek", "glm-4.6-zai", "gpt5-arbiter"],
    votes: [
      { provider: "deepseek", verdict: "Yes" },
      { provider: "glm-4.6-zai", verdict: "No" },
      { provider: "gpt5-arbiter", verdict: "Yes" },
    ],
    arbiterSidedWith: "deepseek",
  };
}

test("withCascadeInTrace persists cascade votes + providers + arbiterSidedWith + gradedBy", () => {
  const dt = buildDecisionTrace({
    companyId: 42,
    measureId: "1.1",
    verdict: "Yes",
    quotes: [{ text: "The Board approved the AI strategy in 2024.", source: "Annual Report", page: 12 }],
    canonicalRuleTrace: substantiveTrace(),
    runId: 777,
    frameworkId: 13,
    frameworkVersion: 2,
    frameworkHash: "fwhash",
  });
  const gradedBy = "deepseek+glm-4.6-zai+gpt5-arbiter(arbiter->deepseek)";
  const out = withCascadeInTrace(dt, arbiterCascade(), gradedBy) as any;

  // cascade detail persisted
  assert.ok(out.cascade, "cascade block is present");
  assert.equal(out.cascade.stage, "arbiter-majority");
  assert.deepEqual(out.cascade.providers, ["deepseek", "glm-4.6-zai", "gpt5-arbiter"]);
  assert.equal(out.cascade.votes.length, 3);
  assert.equal(out.cascade.votes[0].provider, "deepseek");
  assert.equal(out.cascade.votes[1].verdict, "No");
  assert.equal(out.cascade.arbiterSidedWith, "deepseek");
  // gradedBy persisted
  assert.equal(out.gradedBy, gradedBy);

  // existing fields preserved intact (purely additive)
  assert.equal(out.schemaVersion, 1);
  assert.equal(out.runId, 777);
  assert.equal(out.verdict, "Yes");
  assert.equal(out.validation.status, "pass");
  assert.equal(out.evidencePassages.length, 1, "evidencePassages preserved");
  assert.equal(out.evidencePassages[0].page, 12);
  assert.deepEqual(out.evidenceBoundToClauses, substantiveTrace().clausesUsed);
  assert.equal(out.canonicalRule?.ruleId, "rule:1.1");
});

test("withCascadeInTrace: agreed (two-provider) cascade persists stage + providers + votes", () => {
  const dt = buildDecisionTrace({
    companyId: 1, measureId: "2.3", verdict: "No",
    quotes: [{ text: "ev", source: "Doc" }],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  const cascade = { stage: "agreed", providers: ["deepseek", "glm-4.6-zai"], votes: ["No", "No"] };
  const out = withCascadeInTrace(dt, cascade, "deepseek+glm-4.6-zai") as any;
  assert.equal(out.cascade.stage, "agreed");
  assert.deepEqual(out.cascade.providers, ["deepseek", "glm-4.6-zai"]);
  assert.equal(out.cascade.arbiterSidedWith, undefined, "no arbiter on an agreed cell");
  assert.equal(out.gradedBy, "deepseek+glm-4.6-zai");
  assert.equal(out.evidencePassages.length, 1);
});

test("withCascadeInTrace preserves additive analyzer telemetry on _cascade (e.g. downgradeSuppressed)", () => {
  const dt = buildDecisionTrace({
    companyId: 1, measureId: "3.1", verdict: "Yes",
    quotes: [{ text: "ev", source: "Doc" }],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  const cascade = { ...arbiterCascade(), downgradeSuppressed: true };
  const out = withCascadeInTrace(dt, cascade, "x+y") as any;
  assert.equal(out.cascade.downgradeSuppressed, true);
});

test("withCascadeInTrace is a no-op when neither cascade nor gradedBy is usable", () => {
  const dt = buildDecisionTrace({
    companyId: 1, measureId: "4.1", verdict: "No",
    quotes: [{ text: "ev", source: "Doc" }],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  // non-cascade measure: _cascade undefined, _gradedBy undefined
  const out = withCascadeInTrace(dt, undefined, undefined) as any;
  assert.equal(out.cascade, undefined, "no cascade field added");
  assert.equal(out.gradedBy, undefined, "no gradedBy field added");
  assert.equal(out.evidencePassages.length, 1, "trace otherwise intact");
  // empty-string / non-object inputs are also ignored
  const out2 = withCascadeInTrace(dt, "not-an-object", "   ") as any;
  assert.equal(out2.cascade, undefined);
  assert.equal(out2.gradedBy, undefined);
});

test("withCascadeInTrace does not overwrite an existing selfConsistencyVote already in the trace", () => {
  const base: any = { schemaVersion: 1, evidencePassages: [{ text: "ev" }], selfConsistencyVote: "3/3 Yes" };
  const out = withCascadeInTrace(base, arbiterCascade(), "a+b") as any;
  assert.equal(out.selfConsistencyVote, "3/3 Yes", "existing self-consistency vote preserved");
  assert.ok(out.cascade, "cascade added alongside it");
  assert.equal(out.gradedBy, "a+b");
  assert.equal(out.evidencePassages.length, 1);
});

test("withCascadeInTrace tolerates a null/non-object trace by starting a fresh object", () => {
  const out = withCascadeInTrace(null, arbiterCascade(), "a+b") as any;
  assert.ok(out && typeof out === "object");
  assert.equal(out.cascade.stage, "arbiter-majority");
  assert.equal(out.gradedBy, "a+b");
});

// ── cited passage IDs round-trip through withCascadeInTrace (cascade-votes PR p5) ──
// The votes field is typed unknown[], so enriched object votes carrying
// citedPassageIds persist verbatim, while legacy bare-number votes still parse.
import type { CascadeVote } from "./decision-trace.js";

test("withCascadeInTrace persists enriched votes incl. citedPassageIds verbatim", () => {
  const dt = buildDecisionTrace({
    companyId: 7, measureId: "5.2", verdict: "Yes",
    quotes: [{ text: "ev", source: "Doc" }],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  const votes: CascadeVote[] = [
    { provider: "deepseek", verdict: "Yes", score: 1, citedPassageIds: ["d0:Annual Report 2024"], unmatchedQuoteCount: 0 },
    { provider: "glm-4.6-zai", verdict: "Yes", score: 1, citedPassageIds: ["d0:Annual Report 2024", "d1:ESG Report"], unmatchedQuoteCount: 1 },
  ];
  const cascade = { stage: "agreed", providers: ["deepseek", "glm-4.6-zai"], votes };
  const out = withCascadeInTrace(dt, cascade, "deepseek+glm-4.6-zai") as any;
  assert.equal(out.cascade.votes.length, 2);
  assert.deepEqual(out.cascade.votes[0].citedPassageIds, ["d0:Annual Report 2024"]);
  assert.equal(out.cascade.votes[0].score, 1);
  assert.equal(out.cascade.votes[1].unmatchedQuoteCount, 1);
  assert.deepEqual(out.cascade.votes[1].citedPassageIds, ["d0:Annual Report 2024", "d1:ESG Report"]);
});

test("withCascadeInTrace still parses legacy bare-number votes (backward compat)", () => {
  const dt = buildDecisionTrace({
    companyId: 7, measureId: "5.3", verdict: "No",
    quotes: [{ text: "ev", source: "Doc" }],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  // A trace written before the cited-passage change: votes are bare numbers.
  const legacyCascade = { stage: "agreed", providers: ["deepseek", "glm-4.6-zai"], votes: [0, 0] };
  const out = withCascadeInTrace(dt, legacyCascade, "deepseek+glm-4.6-zai") as any;
  assert.deepEqual(out.cascade.votes, [0, 0], "legacy numeric votes preserved as-is");
  assert.equal(out.cascade.votes[0].citedPassageIds, undefined, "no cited passages on legacy entries");
});

// ── BRANCH B: stable passage IDs + deterministic evidence-pack hash ─────────────
// Proves: (a) passage IDs are stable/deterministic for identical passage content;
// (b) the pack hash is deterministic for the same ordered pack and changes when the
// pack changes; (c) a decision_trace produced by the scoring/persistence path
// (buildDecisionTrace, called verbatim from pipeline.ts) carries ids + a non-empty
// evidencePackHash after scoring. No DB, no real API calls (graders are mocked as
// the quotes they would return).

test("(a) derivePassageId is stable/deterministic for identical passage content", () => {
  const p = { quote: "We maintain a board-level risk committee.", source: "Annual Report 2024", sourceUrl: "https://ex.com/ar.pdf" };
  const id1 = derivePassageId(p);
  // A freshly-rebuilt pack: same content but cosmetic whitespace differences.
  const id2 = derivePassageId({ quote: "  We maintain a   board-level\nrisk committee.  ", source: "Annual Report 2024", sourceUrl: "HTTPS://EX.COM/ar.pdf" });
  assert.equal(id1, id2, "same normalized quote+source ⇒ same id across rebuilds");
  assert.match(id1, /^p:[0-9a-f]{16}$/, "id is the documented p:<16 hex> shape");
  // Different quote content ⇒ different id.
  assert.notEqual(id1, derivePassageId({ ...p, quote: "A different passage entirely." }), "quote change ⇒ new id");
  // Different source ⇒ different id (same quote).
  assert.notEqual(id1, derivePassageId({ ...p, sourceUrl: "https://ex.com/other.pdf" }), "source change ⇒ new id");
});

test("(a') derivePassageId accepts the {text} shape used on the scoring path", () => {
  const viaText = derivePassageId({ text: "same content", source: "Doc", sourceUrl: "u" });
  const viaQuote = derivePassageId({ quote: "same content", source: "Doc", sourceUrl: "u" });
  assert.equal(viaText, viaQuote, "text and quote fields are interchangeable inputs");
});

test("(b) computeEvidencePackHash is deterministic for the same ORDERED pack and order-sensitive", () => {
  const ids = ["p:aaaaaaaaaaaaaaaa", "p:bbbbbbbbbbbbbbbb", "p:cccccccccccccccc"];
  const h = computeEvidencePackHash(ids);
  assert.equal(h, computeEvidencePackHash([...ids]), "same ordered ids ⇒ same hash");
  assert.match(h, /^[0-9a-f]{32}$/, "pack hash is 32 hex chars");
  // Reordering the SAME passages changes the hash (order is part of pack identity).
  assert.notEqual(h, computeEvidencePackHash([ids[1], ids[0], ids[2]]), "reordered pack ⇒ different hash");
  // Adding/removing a passage changes the hash.
  assert.notEqual(h, computeEvidencePackHash(ids.slice(0, 2)), "removed passage ⇒ different hash");
  assert.notEqual(h, computeEvidencePackHash([...ids, "p:dddddddddddddddd"]), "added passage ⇒ different hash");
  // Empty pack ⇒ deterministic empty-string sentinel.
  assert.equal(computeEvidencePackHash([]), "", "empty pack ⇒ empty-string hash");
});

test("(c) buildDecisionTrace carries passage ids + a deterministic evidencePackHash after scoring", () => {
  // Mock graders returned these two quotes for a Yes verdict.
  const quotes = [
    { text: "We maintain a board-level risk committee.", source: "Annual Report 2024", sourceUrl: "https://ex.com/ar.pdf" },
    { text: "The committee met four times in 2024.", source: "Annual Report 2024", sourceUrl: "https://ex.com/ar.pdf", page: 42 },
  ];
  const trace = buildDecisionTrace({
    companyId: 7, measureId: "2.3", verdict: "Yes",
    quotes, canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "fwhash",
  });

  // Every bound passage carries a stable content-derived id, keeping quote/source.
  assert.equal(trace.evidencePassages.length, 2);
  for (let i = 0; i < quotes.length; i++) {
    const p = trace.evidencePassages[i];
    assert.match(p.id, /^p:[0-9a-f]{16}$/, "each passage has a p:<16 hex> id");
    assert.equal(p.id, derivePassageId(quotes[i]), "id matches the pure derivation of its content");
    assert.equal(p.quote, quotes[i].text, "existing quote field preserved");
    assert.equal(p.source, quotes[i].source, "existing source field preserved");
    assert.equal(p.sourceUrl, quotes[i].sourceUrl, "existing sourceUrl field preserved");
  }
  assert.equal(trace.evidencePassages[1].page, 42, "existing page field preserved");

  // The trace carries a non-empty pack hash equal to the hash of its ordered ids.
  assert.match(trace.evidencePackHash, /^[0-9a-f]{32}$/, "evidencePackHash present (32 hex)");
  assert.equal(
    trace.evidencePackHash,
    computeEvidencePackHash(trace.evidencePassages.map((p) => p.id)),
    "pack hash is the deterministic hash of the ordered passage ids",
  );

  // Determinism end-to-end: re-scoring the identical pack reproduces the hash.
  const trace2 = buildDecisionTrace({
    companyId: 7, measureId: "2.3", verdict: "Yes",
    quotes, canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "fwhash",
  });
  assert.equal(trace2.evidencePackHash, trace.evidencePackHash, "identical pack ⇒ identical pack hash");

  // A changed pack (extra passage) changes the cell's pack hash.
  const traceChanged = buildDecisionTrace({
    companyId: 7, measureId: "2.3", verdict: "Yes",
    quotes: [...quotes, { text: "An additional disclosure.", source: "ESG Report", sourceUrl: "https://ex.com/esg.pdf" }],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "fwhash",
  });
  assert.notEqual(traceChanged.evidencePackHash, trace.evidencePackHash, "changed pack ⇒ changed pack hash");
});

test("(c') backward compatible: a No verdict with no passages yields empty pack hash and no throw", () => {
  const trace = buildDecisionTrace({
    companyId: 1, measureId: "9.9", verdict: "No",
    quotes: [], canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  assert.deepEqual(trace.evidencePassages, [], "no bound passages");
  assert.equal(trace.evidencePackHash, "", "empty pack ⇒ empty-string hash (reader-safe)");
});

test("(c'') diagnostic sidecar quotes are excluded from ids and the pack hash", () => {
  const trace = buildDecisionTrace({
    companyId: 1, measureId: "9.9", verdict: "Yes",
    quotes: [
      { text: "real evidence", source: "Doc", sourceUrl: "https://ex.com/d.pdf" },
      { text: "diagnostic note", source: "diag", sourceUrl: "diag://notes" },
    ],
    canonicalRuleTrace: substantiveTrace(), frameworkId: 13, frameworkHash: "h",
  });
  assert.equal(trace.evidencePassages.length, 1, "diagnostic quote excluded");
  assert.equal(trace.evidencePackHash, computeEvidencePackHash([trace.evidencePassages[0].id]));
});
