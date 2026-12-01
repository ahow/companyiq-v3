/**
 * retrieval_paired_compare.ts — RETRIEVAL_PRIMARY_DISCLOSURE paired comparison.
 *
 * SCORE-ONLY, FROZEN-DOCUMENT re-run of framework 26's 55-company batch, scoring
 * each company's measures TWICE — once with the RETRIEVAL_PRIMARY_DISCLOSURE
 * profile OFF, once ON — and reporting what changed. It NEVER re-discovers or
 * re-fetches: it loads the already-stored/accepted documents (the frozen corpus)
 * from the DB and feeds them to the real scoring entry point
 * (analyzeCompanyMeasures), exactly the pack the grader sees in production.
 *
 * ── HARD SAFETY CONTRACT ──────────────────────────────────────────────────────
 *   • SHADOW OUTPUTS ONLY. Writes JSON + CSV + a markdown report under OUT_DIR
 *     (default /home/ubuntu/ciq_rerun/). It performs ONLY SELECT reads against the
 *     DB and NEVER issues UPDATE/INSERT/DELETE on live result/verdict/company rows.
 *     analyzeCompanyMeasures is called in a read-only manner (no batchId/workspace
 *     persistence of scores); results are captured in-process and written to files.
 *   • HARD USD CAP (default $25). Before each company the projected incremental
 *     cost (OFF+ON passes) is priced with the scoring model token prices
 *     (DeepSeek / GLM-4.6 / Mistral via OpenRouter) using the project's own
 *     loadPriceTable(); if cumulative+next would exceed the cap the run STOPS
 *     cleanly and reports how far it got.
 *   • IDEMPOTENT + RESUMABLE. Per-company results are appended to a JSONL
 *     checkpoint; a re-run skips companies already present. Delete the checkpoint
 *     to start over.
 *
 * ── WHAT IT EMITS (under OUT_DIR) ─────────────────────────────────────────────
 *   paired_compare.jsonl    per-company checkpoint (resume state)
 *   paired_compare.json     machine-readable full result + aggregates
 *   paired_compare.csv      per-(company,measure) off/on verdict + changed flag
 *   paired_compare.md       human report:
 *       (i)   verdicts changed by measure (off vs on)
 *       (ii)  C1 recall — did the labelled URD get retrieved for G1/A5/L3, plus
 *             overall recall on the label set (RECALL_LABELS_JSON)
 *       (iii) cost per company (projected, with the model/prices used)
 *       (iv)  a sample of 20 changed verdicts WITH the passages that drove them
 *
 * ── EXACT INVOCATION (run in a scoring runtime with DB + LLM creds) ───────────
 *   DATABASE_URL=postgres://…               # the scoring DB (frozen corpus lives here)
 *   AI_PROVIDER_MODE=live                    # real scoring; omit/mock → no paid calls
 *   RPC_FRAMEWORK_ID=26                       # framework to compare (default 26)
 *   RPC_WORKSPACE_ID=<wsId>                   # workspace that owns the fw26 batch
 *   RPC_BATCH_ID=<batchId>                    # OPTIONAL — restrict to one batch's companies
 *   RPC_BUDGET_USD=25                         # hard cap (default 25)
 *   RPC_SCORING_PROVIDERS=deepseek,glm-4.6,mistral   # providers to score with
 *   RPC_PRICING_MODEL=deepseek-chat           # model name used for cost pricing
 *   RPC_OUT_DIR=/home/ubuntu/ciq_rerun        # shadow output dir (default)
 *   RPC_RECALL_LABELS_JSON=/home/ubuntu/ciq_rerun/recall_labels.json  # C1 labels
 *     npx tsx server/scripts/retrieval_paired_compare.ts
 *
 *   recall_labels.json shape (the MICHELIN URD seed labels drive C1 recall):
 *     [{ "companyId": 2783, "measureIds": ["fw26-G1","fw26-A5","fw26-L3"],
 *        "docUrlSubstring": "urd" }]
 *
 * NOTE: this script is intentionally NOT run in the PR environment (no Postgres /
 * no LLM there). It is the ready-to-run harness the team executes post-merge in a
 * scoring runtime.
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";

// ─── config from env ────────────────────────────────────────────────────────────
const FRAMEWORK_ID = parseInt(process.env.RPC_FRAMEWORK_ID || "26", 10);
const WORKSPACE_ID = parseInt(process.env.RPC_WORKSPACE_ID || "0", 10);
const BATCH_ID = process.env.RPC_BATCH_ID ? parseInt(process.env.RPC_BATCH_ID, 10) : null;
const BUDGET_USD = parseFloat(process.env.RPC_BUDGET_USD || "25");
const SCORING_PROVIDERS = (process.env.RPC_SCORING_PROVIDERS || "deepseek,glm-4.6,mistral")
  .split(",").map((s) => s.trim()).filter(Boolean);
const PRICING_MODEL = process.env.RPC_PRICING_MODEL || "deepseek-chat";
const OUT_DIR = process.env.RPC_OUT_DIR || "/home/ubuntu/ciq_rerun";
const RECALL_LABELS_JSON = process.env.RPC_RECALL_LABELS_JSON || join(OUT_DIR, "recall_labels.json");
const DOC_CAP_CHARS = parseInt(process.env.RPC_DOC_CAP_CHARS || "500000", 10);
// Output token budget per scoring call (upper bound; matches the scoring max-tokens
// default used in production). Used only for the CONSERVATIVE cost projection.
const OUTPUT_TOKENS_PER_CALL = parseInt(process.env.RPC_OUTPUT_TOKENS_PER_CALL || "1200", 10);

type RecallLabel = { companyId: number; measureIds: string[]; docUrlSubstring?: string };

type MeasureVerdict = { measureId: string; verdict: string; score: number };
type CompanyResult = {
  companyId: number;
  companyName: string;
  off: MeasureVerdict[];
  on: MeasureVerdict[];
  changed: Array<{ measureId: string; offVerdict: string; onVerdict: string; onPassage?: string }>;
  recall?: { labelled: string[]; retrievedOff: string[]; retrievedOn: string[] };
  projectedCostUsd: number;
};

function log(...a: unknown[]) { console.log("[paired-compare]", ...a); }

function estTokensFromChars(chars: number): number { return Math.ceil(chars / 4); }

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL required"); process.exit(1); }
  if (!WORKSPACE_ID) { console.error("RPC_WORKSPACE_ID required"); process.exit(1); }
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  const { db } = await import("../db.js");
  const { sql } = await import("drizzle-orm");
  const { analyzeCompanyMeasures } = await import("../lib/analyzer.js");
  const storage = await import("../storage.js");
  const { loadPriceTable, lookupPrice, normalizeModelName } = await import("../lib/llm-usage.js");

  // Price the scoring model (reuse the project's own price table — ONE source of truth).
  const priceTable = loadPriceTable();
  const price = lookupPrice(PRICING_MODEL, priceTable);
  if (!price) log(`WARN: no price for model ${normalizeModelName(PRICING_MODEL)} — cost projection will be 0; set LLM_PRICE_TABLE_JSON.`);
  const inPerM = price?.inputPerMillion ?? 0;
  const outPerM = price?.outputPerMillion ?? 0;

  // Framework + measures.
  const framework = await storage.getFrameworkById(FRAMEWORK_ID, WORKSPACE_ID);
  if (!framework) { console.error(`framework ${FRAMEWORK_ID} not found`); process.exit(1); }
  const measures = await storage.getFrameworkMeasures(FRAMEWORK_ID);
  if (!measures.length) { console.error(`framework ${FRAMEWORK_ID} has no measures`); process.exit(1); }

  // Companies: the fw26 batch (restrict to a batch if given, else all workspace
  // companies that have a frozen corpus for this framework).
  let companyRows: Array<{ id: number; name: string }>;
  if (BATCH_ID) {
    const r = await db.execute(sql`
      SELECT DISTINCT c.id AS id, c.name AS name
      FROM analysis_jobs j JOIN companies c ON c.id = j.company_id
      WHERE j.batch_id = ${BATCH_ID} ORDER BY c.id ASC`);
    companyRows = (r.rows as any[]).map((x) => ({ id: Number(x.id), name: String(x.name) }));
  } else {
    const r = await db.execute(sql`
      SELECT c.id AS id, c.name AS name FROM companies c
      WHERE c.workspace_id = ${WORKSPACE_ID}
        AND EXISTS (SELECT 1 FROM frozen_corpus_snapshot f
                    WHERE f.company_id = c.id AND f.framework_id = ${FRAMEWORK_ID})
      ORDER BY c.id ASC`);
    companyRows = (r.rows as any[]).map((x) => ({ id: Number(x.id), name: String(x.name) }));
  }
  log(`framework=${FRAMEWORK_ID} companies=${companyRows.length} measures=${measures.length} providers=${SCORING_PROVIDERS.join("/")} budget=$${BUDGET_USD}`);

  // Recall labels (C1).
  let recallLabels: RecallLabel[] = [];
  if (existsSync(RECALL_LABELS_JSON)) {
    try { recallLabels = JSON.parse(readFileSync(RECALL_LABELS_JSON, "utf8")); } catch { /* optional */ }
  }
  const labelsByCompany = new Map<number, RecallLabel>();
  for (const l of recallLabels) labelsByCompany.set(l.companyId, l);

  // Resume state.
  const checkpointPath = join(OUT_DIR, "paired_compare.jsonl");
  const done = new Set<number>();
  const results: CompanyResult[] = [];
  if (existsSync(checkpointPath)) {
    for (const line of readFileSync(checkpointPath, "utf8").split("\n")) {
      const s = line.trim(); if (!s) continue;
      try { const r = JSON.parse(s) as CompanyResult; done.add(r.companyId); results.push(r); } catch { /* skip */ }
    }
    log(`resuming: ${done.size} companies already done`);
  }

  // Load the FROZEN corpus for a company (document ids + bodies), never re-fetch.
  async function loadFrozenDocs(companyId: number) {
    const frozen = await storage.getFrozenCorpus(companyId, FRAMEWORK_ID);
    const contentMap = await storage.getAcceptedDocContentMap(companyId, DOC_CAP_CHARS);
    const ids = frozen.length ? frozen.map((f) => f.documentId) : [...contentMap.keys()];
    const texts: string[] = [], urls: string[] = [], titles: string[] = [], docIds: number[] = [];
    // url/title metadata for the frozen ids.
    const meta = await db.execute(sql`
      SELECT id, url, title FROM documents WHERE id = ANY(${ids as any}::int[])`);
    const metaById = new Map<number, { url: string; title: string }>();
    for (const m of meta.rows as any[]) metaById.set(Number(m.id), { url: m.url || "", title: m.title || "" });
    for (const id of ids) {
      const body = contentMap.get(id);
      if (!body) continue;
      texts.push(body);
      urls.push(metaById.get(id)?.url || "");
      titles.push(metaById.get(id)?.title || "");
      docIds.push(id);
    }
    return { texts, urls, titles, docIds };
  }

  function flattenVerdicts(res: Awaited<ReturnType<typeof analyzeCompanyMeasures>>): MeasureVerdict[] {
    const out: MeasureVerdict[] = [];
    for (const cat of res.categories || []) {
      for (const m of cat.measures || []) {
        out.push({ measureId: m.measureId, verdict: String(m.verdict), score: Number(m.score) });
      }
    }
    return out;
  }
  function firstPassage(res: Awaited<ReturnType<typeof analyzeCompanyMeasures>>, measureId: string): string | undefined {
    for (const cat of res.categories || []) {
      for (const m of cat.measures || []) {
        if (m.measureId === measureId && m.quotes && m.quotes.length) {
          return `${m.quotes[0].text} — ${m.quotes[0].sourceUrl || m.quotes[0].source || ""}`.slice(0, 400);
        }
      }
    }
    return undefined;
  }

  // One scoring pass for a profile state. Returns verdicts; retrieval labels on which
  // docs reached the pack are derived from quotes' sourceUrl.
  async function scorePass(companyId: number, companyName: string, profileOn: boolean, docs: Awaited<ReturnType<typeof loadFrozenDocs>>) {
    if (profileOn) process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1";
    else delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    const res = await analyzeCompanyMeasures({
      workspaceId: WORKSPACE_ID,
      companyName,
      companyId,
      documentTexts: docs.texts,
      documentUrls: docs.urls,
      documentTitles: docs.titles,
      documentIds: docs.docIds,
      framework: framework as any,
      measures: measures as any,
      freshScoring: true, // bypass verdict cache so OFF and ON are both recomputed
      skipFetch: true, // frozen corpus — never re-retrieve
    });
    return res;
  }

  // Conservative per-company cost projection: measures × providers × (inputTok+outputTok).
  function projectCompanyCostUsd(totalCorpusChars: number): number {
    // input ≈ evidence pack budget per measure (bounded by EVIDENCE_MAX_CHARS≈45k);
    // use the lesser of the corpus and the pack budget as an upper bound per measure.
    const perMeasureInputChars = Math.min(totalCorpusChars, 45000);
    const inTok = estTokensFromChars(perMeasureInputChars);
    const perCall = (inTok / 1_000_000) * inPerM + (OUTPUT_TOKENS_PER_CALL / 1_000_000) * outPerM;
    // OFF + ON, each: measures × providers scoring calls.
    return perCall * measures.length * SCORING_PROVIDERS.length * 2;
  }

  let cumulativeCost = results.reduce((s, r) => s + r.projectedCostUsd, 0);
  let stoppedForBudget = false;
  let processed = 0;

  for (const co of companyRows) {
    if (done.has(co.id)) continue;
    const docs = await loadFrozenDocs(co.id);
    if (!docs.texts.length) { log(`company ${co.id} ${co.name}: no frozen docs — skipping`); continue; }
    const corpusChars = docs.texts.reduce((s, t) => s + t.length, 0);
    const projected = projectCompanyCostUsd(corpusChars);
    if (cumulativeCost + projected > BUDGET_USD) {
      log(`BUDGET STOP: cumulative=$${cumulativeCost.toFixed(2)} + next=$${projected.toFixed(2)} > cap=$${BUDGET_USD}. Stopping cleanly.`);
      stoppedForBudget = true;
      break;
    }

    const offRes = await scorePass(co.id, co.name, false, docs);
    const onRes = await scorePass(co.id, co.name, true, docs);
    delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;

    const off = flattenVerdicts(offRes);
    const on = flattenVerdicts(onRes);
    const onById = new Map(on.map((m) => [m.measureId, m]));
    const changed: CompanyResult["changed"] = [];
    for (const o of off) {
      const n = onById.get(o.measureId);
      if (n && n.verdict !== o.verdict) {
        changed.push({ measureId: o.measureId, offVerdict: o.verdict, onVerdict: n.verdict, onPassage: firstPassage(onRes, o.measureId) });
      }
    }

    // C1 recall: of the labelled measures for this company, which retrieved the
    // labelled primary-disclosure doc (by quote sourceUrl substring) off vs on.
    let recall: CompanyResult["recall"] | undefined;
    const label = labelsByCompany.get(co.id);
    if (label) {
      const sub = (label.docUrlSubstring || "").toLowerCase();
      const retrievedIn = (res: Awaited<ReturnType<typeof analyzeCompanyMeasures>>) => {
        const hit: string[] = [];
        for (const cat of res.categories || []) for (const m of cat.measures || []) {
          if (!label.measureIds.includes(m.measureId)) continue;
          const got = (m.quotes || []).some((q) => (q.sourceUrl || q.source || "").toLowerCase().includes(sub));
          if (got) hit.push(m.measureId);
        }
        return hit;
      };
      recall = { labelled: label.measureIds, retrievedOff: retrievedIn(offRes), retrievedOn: retrievedIn(onRes) };
    }

    const result: CompanyResult = {
      companyId: co.id, companyName: co.name, off, on, changed, recall, projectedCostUsd: projected,
    };
    appendFileSync(checkpointPath, JSON.stringify(result) + "\n");
    results.push(result);
    cumulativeCost += projected;
    processed++;
    log(`done ${co.id} ${co.name}: ${changed.length} verdicts changed, projected $${projected.toFixed(3)} (cum $${cumulativeCost.toFixed(2)})`);
  }

  // ─── write reports ─────────────────────────────────────────────────────────
  // Aggregate: verdicts changed by measure.
  const changedByMeasure = new Map<string, number>();
  for (const r of results) for (const c of r.changed) changedByMeasure.set(c.measureId, (changedByMeasure.get(c.measureId) || 0) + 1);

  // C1 recall aggregate over the label set.
  let labelledTotal = 0, retrievedOffTotal = 0, retrievedOnTotal = 0;
  for (const r of results) if (r.recall) {
    labelledTotal += r.recall.labelled.length;
    retrievedOffTotal += r.recall.retrievedOff.length;
    retrievedOnTotal += r.recall.retrievedOn.length;
  }

  writeFileSync(join(OUT_DIR, "paired_compare.json"), JSON.stringify({
    framework: FRAMEWORK_ID, companies: results.length, stoppedForBudget,
    cumulativeCostUsd: cumulativeCost, budgetUsd: BUDGET_USD, pricingModel: PRICING_MODEL,
    changedByMeasure: Object.fromEntries(changedByMeasure),
    recall: { labelledTotal, retrievedOffTotal, retrievedOnTotal },
    results,
  }, null, 2));

  // CSV
  const csv = ["companyId,companyName,measureId,offVerdict,onVerdict,changed"];
  for (const r of results) {
    const onById = new Map(r.on.map((m) => [m.measureId, m]));
    for (const o of r.off) {
      const n = onById.get(o.measureId);
      const changed = n && n.verdict !== o.verdict ? "1" : "0";
      csv.push(`${r.companyId},${JSON.stringify(r.companyName)},${o.measureId},${o.verdict},${n?.verdict ?? ""},${changed}`);
    }
  }
  writeFileSync(join(OUT_DIR, "paired_compare.csv"), csv.join("\n"));

  // Markdown report.
  const allChanged = results.flatMap((r) => r.changed.map((c) => ({ ...c, companyId: r.companyId, companyName: r.companyName })));
  const md: string[] = [];
  md.push(`# RETRIEVAL_PRIMARY_DISCLOSURE paired comparison — framework ${FRAMEWORK_ID}`);
  md.push("");
  md.push(`- companies scored: **${results.length}**${stoppedForBudget ? " (stopped early for budget)" : ""}`);
  md.push(`- projected cost: **$${cumulativeCost.toFixed(2)}** of $${BUDGET_USD} cap (model ${PRICING_MODEL}, providers ${SCORING_PROVIDERS.join("/")})`);
  md.push(`- total verdicts changed: **${allChanged.length}**`);
  md.push("");
  md.push("## (i) Verdicts changed by measure (off → on)");
  md.push("");
  md.push("| measureId | companies changed |");
  md.push("|---|---|");
  for (const [m, n] of [...changedByMeasure.entries()].sort((a, b) => b[1] - a[1])) md.push(`| ${m} | ${n} |`);
  md.push("");
  md.push("## (ii) C1 recall on the label set");
  md.push("");
  md.push(`- labelled (company,measure) pairs: **${labelledTotal}**`);
  md.push(`- URD retrieved OFF: **${retrievedOffTotal}/${labelledTotal}**`);
  md.push(`- URD retrieved ON:  **${retrievedOnTotal}/${labelledTotal}**`);
  md.push("");
  md.push("## (iii) Cost per company (projected)");
  md.push("");
  md.push("| companyId | company | projected $ |");
  md.push("|---|---|---|");
  for (const r of results) md.push(`| ${r.companyId} | ${r.companyName} | ${r.projectedCostUsd.toFixed(3)} |`);
  md.push("");
  md.push("## (iv) Sample of up to 20 changed verdicts with driving passages");
  md.push("");
  for (const c of allChanged.slice(0, 20)) {
    md.push(`- **${c.companyName}** / \`${c.measureId}\`: ${c.offVerdict} → ${c.onVerdict}`);
    if (c.onPassage) md.push(`  - passage (ON): ${c.onPassage.replace(/\n/g, " ")}`);
  }
  writeFileSync(join(OUT_DIR, "paired_compare.md"), md.join("\n"));

  log(`WROTE reports to ${OUT_DIR} (json/csv/md). processed ${processed} new, ${results.length} total, cum $${cumulativeCost.toFixed(2)}${stoppedForBudget ? " — STOPPED for budget" : ""}.`);
  // Never leaves the profile flag set.
  delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
}

main().then(
  () => { setTimeout(() => process.exit(0), 50).unref(); },
  (e) => { console.error("FATAL", e); process.exit(1); },
);
