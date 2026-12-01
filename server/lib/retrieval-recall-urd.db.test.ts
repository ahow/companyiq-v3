// C1 — RETRIEVAL_PRIMARY_DISCLOSURE end-to-end recall (DB-backed).
//
// Seeds the MICHELIN failure shape — a ~1.5 MB Universal Registration Document
// (URD) whose TCFD / climate-transition chapter sits at ~42% depth (past the old
// topic-primary 160 000-char cap), competing against a keyword-stuffed marketing
// microsite — and measures RECALL of the labelled URD climate disclosure for the
// three measures it was labelled decisive for (G1, A5, L3):
//
//   Profile OFF (today): the analyzer's per-class truncation keeps only the URD's
//     first 160 000 chars, so the climate chapter is deleted BEFORE chunking and
//     contributes zero chunks → the URD is NOT retrieved for any of G1/A5/L3
//     (recall 0/3) — this is the production bug.
//
//   Profile ON: Option 1 (remove truncation for the primary-disclosure tier) keeps
//     the URD's full body, and B2(b) (per-measure primary-doc force-include) rescues
//     the authoritative chunk against the microsite → the URD climate disclosure is
//     retrieved for all of G1/A5/L3 (recall 3/3).
//
// WHY THIS IS A .db.test.ts: it exercises the REAL analyzer corpus-assembly path
// (summarizeDocuments), where the Option-1 truncation lives. summarizeDocuments
// consults the summary_cache table (storage.getCachedSummary), so it needs a
// reachable Postgres. With no reachable loopback Postgres the whole file SKIPs
// cleanly (the expected local outcome); in CI the gate provides one. No paid LLM
// call is made (the corpus stays under the 600k raw-pass threshold, so the
// deterministic BM25 path runs — never the LLM summarizer), no prod DB is touched
// (summary_cache read only; a throwaway/loopback DB is correct), and there is no
// --test-force-exit.
//
// Run locally against a loopback test DB:
//   DATABASE_URL=postgres://postgres@localhost:5433/ciqtest AI_PROVIDER_MODE=mock \
//     node --import tsx --test server/lib/retrieval-recall-urd.db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

// ─── clean-SKIP guard ───────────────────────────────────────────────────────────
// SKIP unless a REACHABLE loopback Postgres is configured. This covers: no
// DATABASE_URL at all, the dummy "postgres://x:x@localhost:5432/x" used by the
// non-DB server tests (loopback but unreachable), and any non-loopback URL
// (refused for safety — never point this at a shared/prod DB).
const DB = process.env.DATABASE_URL;

function isLoopback(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return ["127.0.0.1", "localhost", "::1"].includes(h);
  } catch {
    return false;
  }
}

async function dbReachable(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

const reachable = !!DB && isLoopback(DB) && (await dbReachable(DB!));

if (!reachable) {
  test(
    "C1 recall (MICHELIN URD · G1/A5/L3) — SKIPPED: no reachable loopback Postgres",
    { skip: "set DATABASE_URL to a reachable loopback Postgres to run C1" },
    () => {},
  );
} else {
  await registerC1();
}

// ─── the recall test (only registered when a DB is reachable) ────────────────────
async function registerC1() {
  // Defensive: ensure the summary_cache table summarizeDocuments reads exists. In
  // CI the full schema (with its FK to companies) is already present, so this
  // CREATE ... IF NOT EXISTS is a no-op; on a bare throwaway loopback DB it makes a
  // usable (FK-less) table so the raw-pass getCachedSummary SELECT succeeds. We only
  // ever READ this table on the raw-pass path, so the absent FK is immaterial.
  {
    const setup = new pg.Client({ connectionString: DB!, connectionTimeoutMillis: 1500 });
    await setup.connect();
    await setup.query(`
      CREATE TABLE IF NOT EXISTS summary_cache (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL,
        document_hash TEXT NOT NULL,
        summary TEXT NOT NULL,
        summarizer_model TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        UNIQUE(company_id, document_hash)
      )`);
    await setup.end().catch(() => {});
  }

  const { summarizeDocuments } = await import("./analyzer.js");
  const { chunkDocuments, buildBM25Index, buildEvidencePackForMeasure } = await import("./passage-retrieval.js");

  // C1 SEED LABELS — the MICHELIN URD is the decisive primary disclosure for
  // framework-26 measures G1 (governance), A5 (strategy/transition) and L3
  // (metrics & targets). These three ids are the C1 label set; recall is measured
  // against them.
  const LABELLED_MEASURES = ["fw26-G1", "fw26-A5", "fw26-L3"] as const;

  const URD_URL = "https://www.michelin.com/documents/urd-2023.pdf";
  const URD_TITLE = "2023 Universal Registration Document";
  const MICROSITE_BASE = "https://movingmillions.example.com";

  // Framework: topic = climate transition / TCFD disclosure. requiredDocTypes lets
  // classifyDoc recognise the URD as the topic-primary tier (title match ≥2 words);
  // dataPatterns give the analyzer topic signal. retrievalQueryTerms kept empty
  // (production parity for a framework without curated vocab).
  const framework = {
    id: 26,
    name: "Climate Transition & TCFD Disclosure",
    topicDescription: "climate transition plan, TCFD-aligned governance, strategy, metrics and targets",
    requiredDocTypes: ["universal registration document"],
    dataPatterns: ["tcfd", "climate transition", "net[\\s-]?zero", "2\\s*°?\\s*c scenario", "scope [123]"],
    retrievalQueryTerms: [],
    topicTerm: "climate",
    topicSynonyms: ["tcfd", "transition", "net zero"],
  } as any;

  const TOPIC_TERMS = ["climate", "transition", "tcfd", "resilience", "net", "zero", "scope", "targets"];

  function makeMeasure(measureId: string, title: string, definition: string, kw: string[]) {
    return {
      id: 1,
      frameworkId: 26,
      measureId,
      category: "Climate",
      categoryNumber: 1,
      title,
      definition,
      scoringGuidance: null,
      evidenceKeywords: kw,
      requiredSourceTypes: null,
      displayOrder: 0,
    } as any;
  }

  const MEASURES = {
    "fw26-G1": makeMeasure(
      "fw26-G1",
      "board oversight of climate transition",
      "The board discloses its governance and oversight of the climate transition plan.",
      ["board", "governance", "oversight", "climate", "tcfd"],
    ),
    "fw26-A5": makeMeasure(
      "fw26-A5",
      "climate transition plan and scenario resilience",
      "The company discloses a TCFD-aligned climate transition plan and 2°C scenario resilience.",
      ["climate", "transition", "tcfd", "resilience", "scenario"],
    ),
    "fw26-L3": makeMeasure(
      "fw26-L3",
      "net-zero metrics and targets",
      "The company discloses net-zero metrics and Scope 1/2/3 reduction targets.",
      ["net", "zero", "scope", "targets", "metrics"],
    ),
  } as const;

  // The decisive URD sentences — one per labelled measure — placed DEEP in the URD
  // (past the old 160k cap), each carrying its measure's signal verbatim.
  const URD_EVIDENCE: Record<(typeof LABELLED_MEASURES)[number], string> = {
    "fw26-G1":
      "The Board of Directors exercises direct oversight of the group climate transition plan, " +
      "with TCFD-aligned governance reviewed quarterly by the dedicated sustainability committee.",
    "fw26-A5":
      "Our TCFD-aligned climate transition plan sets out the resilience of our strategy under a " +
      "2°C scenario, including physical and transition risk adaptation across all regions.",
    "fw26-L3":
      "We commit to net-zero by 2050 with Scope 1, Scope 2 and Scope 3 reduction targets and " +
      "disclose the underlying climate metrics against a 2018 baseline.",
  };

  // Build the URD body: a long governance/ethics preamble carrying NONE of the
  // topic terms (sized to push the evidence past the old 160k topic-primary cap),
  // then the three decisive climate passages at ~210k depth.
  function buildUrdText(): string {
    const filler =
      "The group maintains a code of business conduct and ethics across all operating " +
      "subsidiaries, with internal control procedures and audit oversight described herein. ";
    let head = "";
    while (head.length < 205_000) head += filler;
    const deepEvidence = LABELLED_MEASURES.map((m) => URD_EVIDENCE[m]).join("\n\n");
    // A little trailing filler so the evidence is genuinely interior to the doc.
    return head + "\n\n" + deepEvidence + "\n\n" + filler.repeat(40);
  }

  // Keyword-stuffed marketing microsite, spread across 3 sibling pages so the
  // per-document chunk cap does not bottleneck it — it genuinely competes for every
  // retrieval slot, reproducing the "Moving Millions" dominance that starved the URD.
  function buildMicrositeDocs(): Array<{ url: string; title: string; text: string }> {
    const page = (n: number) =>
      "Climate transition plan! Our tcfd-aligned climate transition targets build resilience and net zero. " +
      "Moving millions toward a greener climate future with transition, resilience, net zero and scope targets. ".repeat(60) +
      ` (campaign page ${n})`;
    return [1, 2, 3].map((n) => ({
      url: `${MICROSITE_BASE}/moving-millions-${n}`,
      title: `Moving Millions — our climate story ${n}`,
      text: page(n),
    }));
  }

  // Run the REAL analyzer corpus-assembly + per-measure pack build for one profile
  // state, returning, per labelled measure, whether the URD climate evidence was
  // retrieved into the pack.
  async function recallRun(companyId: number, profileOn: boolean): Promise<Record<string, boolean>> {
    if (profileOn) process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1";
    else delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    // Bust any content-hash summary cache collision between the two runs by using a
    // distinct companyId (the summary-cache key is scoped by companyId).
    const microsite = buildMicrositeDocs();
    const documentTexts = [buildUrdText(), ...microsite.map((d) => d.text)];
    const documentUrls = [URD_URL, ...microsite.map((d) => d.url)];
    const documentTitles = [URD_TITLE, ...microsite.map((d) => d.title)];

    const summary = await summarizeDocuments({
      companyName: "MICHELIN (C1 fixture)",
      companyId,
      documentTexts,
      documentUrls,
      documentTitles,
      topicDescription: framework.topicDescription,
      framework,
    });
    const combined = summary.text;
    const chunks = chunkDocuments(combined);
    const bm25Index = buildBM25Index(chunks.map((c) => c.text));

    const out: Record<string, boolean> = {};
    for (const mId of LABELLED_MEASURES) {
      const pack = buildEvidencePackForMeasure({
        measure: MEASURES[mId],
        chunks,
        bm25Index,
        topicTerms: TOPIC_TERMS,
        topK: 8,
        maxChars: 8000,
        companyId: String(companyId),
        frameworkId: 26,
      });
      // "Retrieved" = the URD's decisive sentence for this measure is present in the
      // pack text the grader would see (the strongest recall signal).
      const needle = URD_EVIDENCE[mId].slice(0, 48);
      out[mId] = pack.text.includes(needle);
    }
    return out;
  }

  const CO_OFF = 990_101;
  const CO_ON = 990_102;

  test("C1 recall: profile OFF — the deep URD climate disclosure is truncated away (recall 0/3)", async () => {
    const off = await recallRun(CO_OFF, false);
    const hits = LABELLED_MEASURES.filter((m) => off[m]).length;
    assert.equal(
      hits,
      0,
      `OFF: no labelled measure should retrieve the URD climate evidence (the truncation bug). got ${JSON.stringify(off)}`,
    );
  });

  test("C1 recall: profile ON — Option 1 + force-include retrieve the URD for G1/A5/L3 (recall 3/3)", async () => {
    const on = await recallRun(CO_ON, true);
    const hits = LABELLED_MEASURES.filter((m) => on[m]).length;
    for (const m of LABELLED_MEASURES) {
      assert.ok(on[m], `ON: measure ${m} must retrieve the labelled URD climate disclosure`);
    }
    assert.equal(hits, LABELLED_MEASURES.length, `ON: recall must be ${LABELLED_MEASURES.length}/${LABELLED_MEASURES.length}`);
  });

  test("C1 recall: ON strictly improves recall over OFF on the label set", async () => {
    const off = await recallRun(CO_OFF, false);
    const on = await recallRun(CO_ON, true);
    const offHits = LABELLED_MEASURES.filter((m) => off[m]).length;
    const onHits = LABELLED_MEASURES.filter((m) => on[m]).length;
    assert.ok(onHits > offHits, `ON recall (${onHits}) must exceed OFF recall (${offHits})`);
  });

  // Best-effort cleanup of any summary_cache rows these fixture companyIds might
  // have written (none are expected on the raw-pass path, but keep the DB tidy).
  test("C1 cleanup: remove fixture summary_cache rows", async () => {
    delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    try {
      const client = new pg.Client({ connectionString: DB!, connectionTimeoutMillis: 1500 });
      await client.connect();
      await client
        .query("DELETE FROM summary_cache WHERE company_id = ANY($1::int[])", [[CO_OFF, CO_ON]])
        .catch(() => {});
      await client.end().catch(() => {});
    } catch {
      /* table may not exist on a bare throwaway DB — nothing to clean */
    }
    assert.ok(true);
  });
}
