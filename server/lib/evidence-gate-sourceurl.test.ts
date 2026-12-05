// Source-URL-drop fix (2026-12) — the evidence gate must persist a quote's
// authoritative document URL whenever it is available in the pack, instead of
// keeping only the `source` label. Covers: pack-segment URL parsing, rescue
// (corpus re-search) passages, and attribution relabelling.
//
// Run: DATABASE_URL="postgres://localhost:5432/postgres" \
//        node --import tsx --test server/lib/evidence-gate-sourceurl.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parsePackSegments,
  researchCandidatePassages,
  researchBestPassage,
  gateEvidence,
  gateEvidenceWithRepair,
} from "./evidence-gate.js";

const DOC_A_URL = "https://announcements.asx.com.au/asxpdf/doc-a.pdf";
const DOC_B_URL = "https://woolworthsgroup.com.au/annual-report-2025.pdf";
const SENT_A = "The group maintains a tested business continuity plan covering flood and bushfire physical climate hazards.";
const SENT_B = "A dedicated resilience committee oversees climate adaptation investment across all distribution centres.";
const PACK = `--- DOCUMENT: ASX Announcement [${DOC_A_URL}] ---\n\n${SENT_A}\n\n--- DOCUMENT: 2025 Annual Report [${DOC_B_URL}] ---\n\n${SENT_B}`;

test("parsePackSegments carries each segment's document URL", () => {
  const segs = parsePackSegments(PACK);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].url, DOC_A_URL);
  assert.equal(segs[1].url, DOC_B_URL);
});

test("researchCandidatePassages carries the segment URL as sourceUrl", () => {
  const segs = parsePackSegments(PACK);
  const cands = researchCandidatePassages(segs, PACK);
  const hitA = cands.find((c) => c.text.includes("business continuity plan"));
  assert.ok(hitA, "candidate from doc A should exist");
  assert.equal(hitA!.sourceUrl, DOC_A_URL);
});

test("researchBestPassage returns the rescue passage's sourceUrl", () => {
  const segs = parsePackSegments(PACK);
  const best = researchBestPassage("v2", ["business continuity plan", "physical climate hazards"], segs, PACK);
  assert.ok(best, "a best rescue passage should be found");
  assert.equal(best!.sourceUrl, DOC_A_URL);
});

test("gate relabelling (repair path): a mis-sourced quote keeps the corrected segment's URL", () => {
  const segs = parsePackSegments(PACK);
  // Quote text is verbatim from DOC B, but the model mislabelled it as DOC A
  // and attached DOC A's URL. The repair gate must relabel to DOC B AND fix the
  // URL to DOC B's — not leave the stale DOC A URL on the corrected label.
  const r = gateEvidenceWithRepair({
    originalScore: 1,
    quotes: [{ text: SENT_B, source: "ASX Announcement", sourceUrl: DOC_A_URL }],
    packText: PACK,
    documentSegments: segs,
    researchCriteria: [],
    strictStrip: true,
    sourceAttribution: true,
  });
  const kept = r.keptQuotes.filter((q: any) => q.text === SENT_B);
  assert.equal(kept.length, 1, "the relabelled quote is kept");
  const q: any = kept[0];
  assert.equal(q.source, "2025 Annual Report", "source relabelled to the containing doc");
  assert.equal(q.sourceUrl, DOC_B_URL, "sourceUrl corrected to the containing doc's URL");
});

test("gate: a correctly-sourced quote retains its own sourceUrl", () => {
  const segs = parsePackSegments(PACK);
  const r = gateEvidence({
    originalScore: 1,
    quotes: [{ text: SENT_A, source: "ASX Announcement", sourceUrl: DOC_A_URL }],
    packText: PACK,
    documentSegments: segs,
    sourceAttribution: true,
  });
  assert.equal(r.keptQuotes.length, 1);
  assert.equal((r.keptQuotes[0] as any).sourceUrl, DOC_A_URL);
});

test("rescue path: a corpus-re-searched replacement quote carries a sourceUrl (not just a label)", () => {
  const segs = parsePackSegments(PACK);
  // The model's only quote is a fabrication absent from the pack → it is stripped
  // and the gate re-searches the corpus for a supporting passage. The rescued
  // quote must carry the authoritative sourceUrl of the segment it came from.
  const r = gateEvidenceWithRepair({
    originalScore: 1,
    quotes: [{ text: "This fabricated sentence appears nowhere in the evidence pack at all.", source: "Woolworths Group Limited" }],
    packText: PACK,
    documentSegments: segs,
    researchCriteria: ["business continuity plan", "physical climate hazards"],
    strictStrip: true,
    sourceAttribution: true,
  });
  const rescued = (r.keptQuotes as any[]).filter((q) => (q.sourceUrl || "").startsWith("http"));
  assert.ok(rescued.length >= 1, "a rescued quote with an http sourceUrl should be kept");
  assert.ok(
    rescued.every((q) => q.sourceUrl === DOC_A_URL || q.sourceUrl === DOC_B_URL),
    "rescued sourceUrl must be one of the pack's document URLs",
  );
});
