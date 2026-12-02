// deriveCitedPassageIds tests (pure, DB-free) — cascade-votes PR p5.
// Proves each grader's returned quotes are mapped back to the evidence-pack
// DOCUMENT passages they cited, with diagnostic quotes excluded and unmatched
// quotes recorded rather than dropped.
// Run: DATABASE_URL=dummy npx tsx --test server/lib/evidence-gate.cited-passages.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveCitedPassageIds } from "./evidence-gate.js";

// Build a flat evidence pack in the exact shape graders are shown:
//   --- DOCUMENT: <title> [<url>] ---\n\n<body>\n\n
// Bodies are used verbatim as quote substrings so v2 provenance always passes.
function pack(docs: Array<{ title: string; url: string; body: string }>): string {
  return docs
    .map((d) => `--- DOCUMENT: ${d.title} [${d.url}] ---\n\n${d.body}\n\n`)
    .join("");
}

const BODY_A =
  "The Board approved the AI governance strategy in 2024 with substantive oversight.";
const BODY_B =
  "The company disclosed its net-zero emissions target for the financial year 2030.";

// ── (a) cited IDs captured per matching quote ───────────────────────────────────
test("deriveCitedPassageIds: a matching quote yields its DOCUMENT passage id", () => {
  const p = pack([{ title: "Annual Report 2024", url: "https://x.test/ar", body: BODY_A }]);
  const out = deriveCitedPassageIds(p, [
    { text: "The Board approved the AI governance strategy in 2024", source: "Annual Report 2024" },
  ]);
  assert.deepEqual(out.citedPassageIds, ["d0:Annual Report 2024"]);
  assert.equal(out.unmatchedQuoteCount, 0);
});

// ── (b) de-dup within a doc + distinct id for a second doc ───────────────────────
test("deriveCitedPassageIds: de-dups same-doc quotes and distinguishes a second doc", () => {
  const p = pack([
    { title: "Doc A", url: "https://x.test/a", body: BODY_A },
    { title: "Doc B", url: "https://x.test/b", body: BODY_B },
  ]);
  const out = deriveCitedPassageIds(p, [
    { text: "The Board approved the AI governance strategy", source: "Doc A" },
    { text: "with substantive oversight", source: "Doc A" },
    { text: "net-zero emissions target for the financial year 2030", source: "Doc B" },
  ]);
  // Two quotes from Doc A collapse to one id; Doc B gets its own.
  assert.deepEqual(out.citedPassageIds, ["d0:Doc A", "d1:Doc B"]);
  assert.equal(out.unmatchedQuoteCount, 0);
});

// ── (b2) falls back to content match when the source hint is wrong/absent ────────
test("deriveCitedPassageIds: matches on content when source hint does not resolve", () => {
  const p = pack([{ title: "Doc A", url: "https://x.test/a", body: BODY_A }]);
  const out = deriveCitedPassageIds(p, [
    // No source/sourceUrl at all — must still match via the content fallback.
    { text: "AI governance strategy in 2024 with substantive oversight" },
  ]);
  assert.deepEqual(out.citedPassageIds, ["d0:Doc A"]);
  assert.equal(out.unmatchedQuoteCount, 0);
});

// ── (c) unmatched quote is recorded, not dropped ─────────────────────────────────
test("deriveCitedPassageIds: a quote matching no passage is counted as unmatched", () => {
  const p = pack([{ title: "Doc A", url: "https://x.test/a", body: BODY_A }]);
  const out = deriveCitedPassageIds(p, [
    { text: "This sentence appears in no document whatsoever and is fabricated.", source: "Doc A" },
  ]);
  assert.deepEqual(out.citedPassageIds, []);
  assert.equal(out.unmatchedQuoteCount, 1);
});

// ── (d) diagnostic quotes are excluded entirely (not cited, not counted) ──────────
test("deriveCitedPassageIds: diag:// quotes are excluded and never counted", () => {
  const p = pack([{ title: "Doc A", url: "https://x.test/a", body: BODY_A }]);
  const out = deriveCitedPassageIds(p, [
    // Even though the text is present in the pack, the diag:// sidecar is dropped.
    { text: "The Board approved the AI governance strategy", source: "Doc A", sourceUrl: "diag://self-check" },
    { text: "with substantive oversight", source: "Doc A", sourceUrl: "DIAG://upper" },
  ]);
  assert.deepEqual(out.citedPassageIds, []);
  assert.equal(out.unmatchedQuoteCount, 0);
});

// ── (e) empty / absent / empty-text quotes do not crash ──────────────────────────
test("deriveCitedPassageIds: empty, null and empty-text inputs return an empty result", () => {
  const p = pack([{ title: "Doc A", url: "https://x.test/a", body: BODY_A }]);
  assert.deepEqual(deriveCitedPassageIds(p, []), { citedPassageIds: [], unmatchedQuoteCount: 0 });
  assert.deepEqual(deriveCitedPassageIds(p, null), { citedPassageIds: [], unmatchedQuoteCount: 0 });
  assert.deepEqual(deriveCitedPassageIds(p, undefined), { citedPassageIds: [], unmatchedQuoteCount: 0 });
  assert.deepEqual(
    deriveCitedPassageIds(p, [{ text: "   ", source: "Doc A" }, { text: "", source: "Doc A" }]),
    { citedPassageIds: [], unmatchedQuoteCount: 0 },
  );
});

// ── (f) a pack with no DOCUMENT headers yields no ids, all non-diag unmatched ─────
test("deriveCitedPassageIds: a pack with no DOCUMENT headers matches nothing", () => {
  const out = deriveCitedPassageIds("just some free text with no document headers at all", [
    { text: "just some free text with no document headers", source: "whatever" },
  ]);
  assert.deepEqual(out.citedPassageIds, []);
  assert.equal(out.unmatchedQuoteCount, 1);
});

// ── empty pack text is tolerated ─────────────────────────────────────────────────
test("deriveCitedPassageIds: empty pack text is tolerated", () => {
  assert.deepEqual(
    deriveCitedPassageIds("", [{ text: "anything", source: "x" }]),
    { citedPassageIds: [], unmatchedQuoteCount: 1 },
  );
});
