// C3 — RETRIEVAL_PRIMARY_DISCLOSURE truncation / primary-doc force-include.
//
// Proves the two mechanisms behind the MICHELIN URD failure (a 1.5 MB Universal
// Registration Document whose TCFD/climate chapter sits at ~42% depth, past the
// old per-class truncation cap, and which lost every measure to a keyword-dense
// marketing microsite):
//
//   Part A (Option 1 / B2(a) — remove pre-chunking truncation):
//     With evidence sitting PAST the old topic-primary 160 000-char cap, the old
//     "slice(0, cap)" path drops it entirely, whereas chunking the FULL document
//     (what Option 1 does for the primary-disclosure tier) still yields a chunk
//     that contains the evidence. Pure-function proof of the truncation mechanism.
//
//   Part B (B2(b) — per-measure primary-disclosure force-include reserve):
//     A buried, low-BM25 chunk from a primary-disclosure doc is CROWDED OUT of the
//     pack by a keyword-stuffed marketing microsite when the profile is OFF, but is
//     force-included when the profile is ON — so the authoritative disclosure
//     reaches the grader regardless of BM25 rank against marketing copy.
//
// Pure fixtures only — no network, no DB, no LLM, no --test-force-exit.
// Run: node --import tsx --test server/lib/retrieval-truncation-primary-doc.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildEvidencePackForMeasure,
  buildBM25Index,
  chunkText,
  type Chunk,
} from "./passage-retrieval.js";
import type { FrameworkMeasure } from "../../shared/schema.js";

// ─── helpers ──────────────────────────────────────────────────────────────────

function makeMeasure(over: Partial<FrameworkMeasure> & { measureId: string }): FrameworkMeasure {
  return {
    id: 1,
    frameworkId: 26,
    category: "Strategy",
    categoryNumber: 1,
    title: "climate transition plan disclosure",
    definition: "The company discloses a climate transition plan with TCFD-aligned targets.",
    scoringGuidance: null,
    evidenceKeywords: ["climate", "transition", "tcfd", "resilience"],
    requiredSourceTypes: null,
    displayOrder: 0,
    ...over,
  } as unknown as FrameworkMeasure;
}

function setFlag(name: string, on: boolean) {
  if (on) process.env[name] = "1";
  else delete process.env[name];
}

// Clear every RPD env var so each test starts from a known baseline.
function clearRpdEnv() {
  for (const k of [
    "RETRIEVAL_PRIMARY_DISCLOSURE",
    "RETRIEVAL_PRIMARY_DISCLOSURE_NO_TRUNCATE",
    "RETRIEVAL_PRIMARY_DISCLOSURE_JUNK_FILTER",
    "RETRIEVAL_PRIMARY_DISCLOSURE_FORCE_INCLUDE",
    "RETRIEVAL_PRIMARY_DISCLOSURE_RESERVE_CAP",
    "RETRIEVAL_PRIMARY_DISCLOSURE_RESERVE_PER_DOC",
    "RETRIEVAL_PRIMARY_DISCLOSURE_RECENCY",
    "RETRIEVAL_PRIMARY_DISCLOSURE_CHAR_CEILING",
  ]) {
    delete process.env[k];
  }
}

const TOPIC = ["climate", "transition", "tcfd", "resilience"];

// ─── Part A — Option 1 removes pre-chunking truncation ──────────────────────────
// The topic-primary class cap was 160 000 chars. Build a primary-disclosure body
// where the decisive TCFD passage begins at ~210 000 chars (≈ the URD's ~42% depth
// on a 1.5 MB document). The OLD path truncates to the cap and loses it; Option 1
// chunks the full document and keeps it.

const OLD_TOPIC_PRIMARY_CAP = 160_000;

function buildLongPrimaryDocText(): { text: string; evidenceSentence: string } {
  const evidenceSentence =
    "Our TCFD-aligned climate transition plan sets out the resilience of our strategy " +
    "under a 2\u00B0C scenario, including adaptation measures and net-zero targets.";
  // Front filler (governance / ethics boilerplate) with NONE of the topic terms,
  // sized to push the evidence well past the old cap.
  const filler =
    "The board of directors oversees corporate governance and the code of business " +
    "conduct across all operating subsidiaries. ";
  let head = "";
  while (head.length < 210_000) head += filler;
  const text = head + evidenceSentence + " " + filler.repeat(50);
  return { text, evidenceSentence };
}

test("C3.A truncation: old cap drops deep primary-disclosure evidence", () => {
  const { text, evidenceSentence } = buildLongPrimaryDocText();
  const truncated = text.slice(0, OLD_TOPIC_PRIMARY_CAP);
  assert.ok(
    !truncated.includes(evidenceSentence),
    "old slice(0,160000) must NOT contain the deep TCFD evidence (this is the bug)",
  );
});

test("C3.A truncation: chunking the FULL primary doc (Option 1) yields a chunk with the evidence", () => {
  const { text, evidenceSentence } = buildLongPrimaryDocText();
  const chunks = chunkText(text);
  const hit = chunks.find((c) => c.includes(evidenceSentence.slice(0, 60)));
  assert.ok(hit, "Option 1 (no truncation) must produce a chunk containing the deep evidence");
});

// ─── Part B — B2(b) force-include reserve rescues the buried primary chunk ───────

const URD_URL = "https://michelin.com/sites/default/files/urd-2023.pdf";
const URD_TITLE = "2023 Universal Registration Document";
const MICROSITE_URL = "https://mobilityintelligence.example.com/moving-millions";
const MICROSITE_TITLE = "Moving Millions - our climate story";

// One buried, low-signal primary chunk + many keyword-stuffed marketing chunks
// (higher BM25). isPrimaryDisclosureTier keys on the doc URL/title (not chunk
// text), so the URD is recognised as primary regardless of its low lexical signal.
function buildBuriedPrimaryFixture(): { chunks: Chunk[]; bm25Index: ReturnType<typeof buildBM25Index> } {
  const specs: Array<Partial<Chunk> & { text: string }> = [];
  // A low-signal "boilerplate" sentence shared verbatim by EVERY document in the
  // corpus. Because every token below also appears in each microsite chunk, no word
  // is rare to the primary chunk — so BM25 gives it no idf windfall and it genuinely
  // ranks last on lexical signal (the realistic "buried deep in a long filing" case).
  const SHARED_BOILERPLATE =
    "This governance committee provides oversight of the group strategy and reviews " +
    "the forward outlook toward a greener future for the business.";
  specs.push({
    docIndex: 0,
    docUrl: URD_URL,
    docTitle: URD_TITLE,
    seqInDoc: 0,
    text: SHARED_BOILERPLATE,
  });
  // Marketing microsite spread across THREE sibling pages (docIndex 1..3, 4 chunks
  // each), every chunk keyword-stuffed with EVERY query term (climate/transition/
  // plan/disclosure/tcfd/aligned/targets/resilience) PLUS the shared boilerplate.
  // Spreading across docs means the per-document chunk cap does not bottleneck the
  // microsite, so it genuinely fills the whole top-k budget and the buried primary
  // chunk never reaches the pack on lexical signal alone — reproducing the MICHELIN
  // microsite dominance that starved the URD of every retrieval slot.
  for (let d = 1; d <= 3; d++) {
    for (let i = 0; i < 4; i++) {
      specs.push({
        docIndex: d,
        docUrl: `${MICROSITE_URL}/page-${d}`,
        docTitle: `${MICROSITE_TITLE} ${d}`,
        seqInDoc: i,
        text:
          "Climate transition plan disclosure with tcfd-aligned targets and resilience. " +
          "Our climate transition plan discloses tcfd targets aligned to resilience. " +
          SHARED_BOILERPLATE +
          ` Moving millions toward a greener climate transition future (page ${d} chapter ${i}).`,
      });
    }
  }
  const chunks: Chunk[] = specs.map((s) => ({
    docIndex: s.docIndex!,
    docUrl: s.docUrl,
    docTitle: s.docTitle,
    seqInDoc: s.seqInDoc ?? 0,
    text: s.text,
  }));
  const bm25Index = buildBM25Index(chunks.map((c) => c.text));
  return { chunks, bm25Index };
}

const urlsInPack = (pack: { passageDiagnostics?: { docBreakdown: Array<{ docUrl: string | null }> } }) =>
  new Set((pack.passageDiagnostics?.docBreakdown ?? []).map((d) => d.docUrl));

test("C3.B force-include: profile OFF leaves the buried primary chunk crowded out", () => {
  clearRpdEnv();
  // Tight top-k budget → the keyword-stuffed microsite wins the topic floor and
  // score fill, crowding the buried (low-topic-hit) primary chunk out of the pack.
  const measure = makeMeasure({ measureId: "fw26-A5" });
  const { chunks, bm25Index } = buildBuriedPrimaryFixture();
  const off = buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC,
    topK: 8, maxChars: 8000, companyId: "michelin", frameworkId: 26,
  });
  assert.ok(off.chunkCount > 0, "OFF: pack is non-empty");
  assert.ok(
    !urlsInPack(off).has(URD_URL),
    "OFF: the buried primary-disclosure chunk is crowded out by the microsite (reproduces the bug)",
  );
});

test("C3.B force-include: profile ON force-includes the buried primary-disclosure chunk", () => {
  clearRpdEnv();
  setFlag("RETRIEVAL_PRIMARY_DISCLOSURE_FORCE_INCLUDE", true);
  const measure = makeMeasure({ measureId: "fw26-A5" });
  const { chunks, bm25Index } = buildBuriedPrimaryFixture();
  const on = buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC,
    topK: 8, maxChars: 8000, companyId: "michelin", frameworkId: 26,
  });
  assert.ok(
    urlsInPack(on).has(URD_URL),
    "ON: the primary-disclosure URD chunk must be force-included into the pack",
  );
  clearRpdEnv();
});
