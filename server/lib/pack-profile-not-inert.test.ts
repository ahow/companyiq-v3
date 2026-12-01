process.env.DATABASE_URL ??= "postgresql://ciq-test:test@127.0.0.1:1/ciq_test_placeholder";
// C5 — the RETRIEVAL_PRIMARY_DISCLOSURE profile is NOT silently inert on packs.
//
// Regression guard for the failure mode this whole diagnostic chased: a paired
// OFF-vs-ON comparison that showed almost no effect because the packs the grader
// sees were IDENTICAL off→on (so the profile could never move a verdict). This
// test asserts the opposite at the pack-construction layer that packs-only /
// score-only mode calls: flipping ONLY the MASTER switch RETRIEVAL_PRIMARY_DISCLOSURE
// (no sub-flags) must produce a DIFFERENT pack — different content fingerprint AND
// a different set of source documents — on a fixture where a buried primary-
// disclosure chunk is crowded out by a keyword-stuffed microsite when OFF.
//
// This is the unit-level analogue of the harness `packDiffers` signal
// (fingerprint change OR top-chunk doc/seq set change). If this test ever fails,
// a "switched-on" profile is inert and any paired comparison built on it is void.
//
// Pure fixtures only — no network, no DB, no LLM, no --test-force-exit.
// Run: node --import tsx --test server/lib/pack-profile-not-inert.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

import type { Chunk } from "./passage-retrieval.js";
// Dynamic import AFTER the DATABASE_URL guard above: passage-retrieval transitively
// loads server/db.ts, which throws at module-eval if DATABASE_URL is unset. Static
// ESM imports hoist above the env assignment, so the runtime functions must be
// imported here (top-level await) to keep the test hermetic in a clean shell.
const { buildEvidencePackForMeasure, buildBM25Index } = await import("./passage-retrieval.js");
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

// Clear EVERY RPD env var so the test starts from a known baseline regardless of
// the ambient shell (no sub-flag may be pre-set, or OFF/ON would not be clean).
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

const URD_URL = "https://michelin.com/sites/default/files/urd-2023.pdf";
const URD_TITLE = "2023 Universal Registration Document";
const MICROSITE_URL = "https://mobilityintelligence.example.com/moving-millions";
const MICROSITE_TITLE = "Moving Millions - our climate story";

// One buried, low-signal primary-disclosure chunk (the URD) + a keyword-stuffed
// marketing microsite spread across three sibling pages (higher BM25). The URD is
// recognised as primary by its URL/title, not its lexical signal, so when the
// profile is ON it is force-included — changing the pack. When OFF it is crowded
// out by the microsite and never reaches the pack.
function buildBuriedPrimaryFixture(): { chunks: Chunk[]; bm25Index: ReturnType<typeof buildBM25Index> } {
  const specs: Array<Partial<Chunk> & { text: string }> = [];
  const SHARED_BOILERPLATE =
    "This governance committee provides oversight of the group strategy and reviews " +
    "the forward outlook toward a greener future for the business.";
  specs.push({ docIndex: 0, docUrl: URD_URL, docTitle: URD_TITLE, seqInDoc: 0, text: SHARED_BOILERPLATE });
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

const docSet = (pack: { passageDiagnostics?: { docBreakdown: Array<{ docUrl: string | null }> } }) =>
  new Set((pack.passageDiagnostics?.docBreakdown ?? []).map((d) => d.docUrl));

function buildPack(profileOn: boolean) {
  clearRpdEnv();
  if (profileOn) process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1"; // MASTER switch only
  const measure = makeMeasure({ measureId: "fw26-A5" });
  const { chunks, bm25Index } = buildBuriedPrimaryFixture();
  const pack = buildEvidencePackForMeasure({
    measure, chunks, bm25Index, topicTerms: TOPIC,
    topK: 8, maxChars: 8000, companyId: "michelin", frameworkId: 26,
  });
  clearRpdEnv();
  return pack;
}

// ─── C5 ─────────────────────────────────────────────────────────────────────

test("C5: master RETRIEVAL_PRIMARY_DISCLOSURE switch changes the pack (fingerprint + doc set differ)", () => {
  const off = buildPack(false);
  const on = buildPack(true);

  // Sanity: both arms produced a real, non-empty pack.
  assert.ok(off.chunkCount > 0, "OFF: pack must be non-empty");
  assert.ok(on.chunkCount > 0, "ON: pack must be non-empty");

  // OFF reproduces the bug: the buried URD is crowded out by the microsite.
  assert.ok(!docSet(off).has(URD_URL), "OFF: buried primary-disclosure URD is NOT in the pack (crowded out)");
  // ON: the master switch force-includes the primary-disclosure URD.
  assert.ok(docSet(on).has(URD_URL), "ON: master switch must force-include the primary-disclosure URD");

  // The harness `packDiffers` signal must fire BOTH ways for this fixture:
  //   (1) content fingerprint changes off→on, and
  //   (2) the set of source documents in the pack changes off→on.
  assert.notEqual(on.fingerprint, off.fingerprint, "ON pack fingerprint must differ from OFF (profile not inert)");
  const offDocs = docSet(off), onDocs = docSet(on);
  const setsEqual = offDocs.size === onDocs.size && [...onDocs].every((u) => offDocs.has(u));
  assert.ok(!setsEqual, "ON pack source-document set must differ from OFF (profile not inert)");
});

test("C5: same profile state is deterministic (no spurious pack diff off↔off)", () => {
  // Guards against the inverse false positive: if OFF were nondeterministic the
  // packDiffers signal would be meaningless. Two OFF builds must be byte-identical.
  const a = buildPack(false);
  const b = buildPack(false);
  assert.equal(a.fingerprint, b.fingerprint, "two OFF builds must share one fingerprint (deterministic)");
});
