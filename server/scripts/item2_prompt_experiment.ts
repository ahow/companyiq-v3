/**
 * item2_prompt_experiment.ts — OFFLINE grading-prompt A/B regression experiment.
 *
 * Runs TWO arms over a fixed 50-cell set (25 regression + 25 held-out), OFFLINE,
 * through the real grader code path, using each cell's STORED evidence pack (no
 * re-retrieval):
 *   • arm A ("production")  — buildBinaryScoringPrompt()        (current production prompt)
 *   • arm B ("revised")     — buildBinaryScoringPromptRevised()  (prod prompt + approved principles)
 *
 * Both arms reproduce the production binary verdict exactly: the real prompt
 * builder → completeScoring (deepseek / deepseek-chat, binary, strict same-provider,
 * deterministic per-(measure,company,pass) seed, maxTokens 6000) → extractAndParseJSON
 * → binary coerce → N-pass self-consistency MAJORITY vote (SCORING_SELF_CONSISTENCY,
 * default 3, as in production). The ONLY difference between arms is which prompt
 * builder is called.
 *
 * Every LLM call is recorded in paid_call_events (the real ledger, via
 * completeScoring → recordLlmPaidCall) tagged with LLM_USAGE_TAG. A hard $3.00
 * cumulative spend cap is enforced: after every call the ledger is flushed and the
 * cumulative cost for this run tag is read back; the run aborts cleanly before the
 * cap can be exceeded.
 *
 * NOT part of the production path. Read-only against prod data (reads frameworks/
 * measures/companies; writes only paid_call_events ledger rows, as production does).
 *
 * Usage:
 *   DATABASE_URL=<prod> DEEPSEEK_API_KEY=<key> \
 *   RUN_TAG=experiment:item2_grading_prompt:<ts> \
 *   node --import tsx server/scripts/item2_prompt_experiment.ts
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as storage from "../storage.js";
import { db } from "../db.js";
import { sql } from "drizzle-orm";
import {
  buildBinaryScoringPrompt,
  buildBinaryScoringPromptRevised,
  extractAndParseJSON,
} from "../lib/analyzer.js";
import { completeScoring, providerMockModeEnabled } from "../lib/ai-providers.js";
import { __flushPaidCallsForTests, closePaidCallPool } from "../lib/paid-call-attribution.js";

// ── Config ───────────────────────────────────────────────────────────────────
const WORKSPACE_ID = 3;                       // grader workspace
const PROVIDER = "deepseek";                   // production scoring provider
const PASSES = Math.max(1, parseInt(process.env.SCORING_SELF_CONSISTENCY || "3", 10));
const MAX_TOKENS = 6000;                        // production scoring default
const CAP_USD = 3.00;                           // hard spend cap
const CAP_STOP_USD = 2.80;                       // stop before launching a call once cumulative >= this (headroom for in-flight call)
const RUN_TAG = (process.env.RUN_TAG || `experiment:item2_grading_prompt:${Date.now()}`).trim();
const CELLS_PATH = "/home/ubuntu/ciq_rerun/item2_cells.json";
const COMPANY_IDS_PATH = "/home/ubuntu/ciq_rerun/item2_company_ids.json";
const OUT_PATH = "/home/ubuntu/ciq_rerun/item2_results.json";

// deterministicSeed — byte-identical to analyzer.ts deterministicSeed()
function deterministicSeed(measureId: string, companyId: number, providerIndex: number): number {
  const h = createHash("sha256").update(`${measureId}:${companyId}:${providerIndex}`).digest();
  return h.readUInt32BE(0);
}

type Cell = {
  set: "regression" | "heldout";
  row_id?: string; cell_id?: string; kind?: string;
  company: string; framework_id: number; measure_id: string;
  label: "Yes" | "No"; evidence: string;
  prev_correct?: boolean; prev_deepseek_vote?: string;
};

async function cumulativeCostForTag(): Promise<number> {
  await __flushPaidCallsForTests();
  const rows = await db.execute(sql`
    SELECT COALESCE(SUM(total_cost_usd), 0)::float8 AS c
    FROM paid_call_events
    WHERE run_tag LIKE ${RUN_TAG + "%"}
  `);
  return Number((rows.rows as any[])[0]?.c ?? 0);
}

async function main() {
  // FAIL-LOUD: a mock provider would silently produce fake score-0 verdicts and
  // zero-token ledger rows. Refuse to run the experiment under mock mode.
  if (providerMockModeEnabled()) {
    throw new Error("[item2] ABORT: provider MOCK mode is enabled (AI_PROVIDER_MODE/LLM_MOCK/MOCK_PROVIDERS). This experiment MUST hit the real deepseek provider. Unset those vars and re-run.");
  }
  console.log(`[item2] RUN_TAG=${RUN_TAG}  passes=${PASSES}  cap=$${CAP_USD.toFixed(2)}  mockMode=${providerMockModeEnabled()}`);
  const data = JSON.parse(fs.readFileSync(CELLS_PATH, "utf8"));
  const companyIds: Record<string, number> = JSON.parse(fs.readFileSync(COMPANY_IDS_PATH, "utf8"));
  let cells: Cell[] = [...data.regression, ...data.heldout];
  const MAX_CELLS = parseInt(process.env.MAX_CELLS || "0", 10);
  if (MAX_CELLS > 0) cells = cells.slice(0, MAX_CELLS);
  console.log(`[item2] cells: ${data.regression.length} regression + ${data.heldout.length} held-out = ${cells.length}${MAX_CELLS > 0 ? ` (LIMITED to ${cells.length})` : ""}`);

  // Preload frameworks + measures (production objects via the real storage loaders).
  const fwIds = Array.from(new Set(cells.map(c => c.framework_id)));
  const frameworks: Record<number, any> = {};
  const measuresByFw: Record<number, Map<string, any>> = {};
  for (const fwId of fwIds) {
    const fw = await storage.getFrameworkById(fwId, WORKSPACE_ID);
    if (!fw) throw new Error(`framework ${fwId} not found`);
    frameworks[fwId] = fw;
    const ms = await storage.getFrameworkMeasures(fwId);
    const m = new Map<string, any>();
    for (const mm of ms) m.set(String((mm as any).measureId), mm);
    measuresByFw[fwId] = m;
    console.log(`[item2] loaded fw ${fwId} "${(fw as any).name}" + ${ms.length} measures`);
  }

  const arms: Array<{ name: "A" | "B"; label: string; build: typeof buildBinaryScoringPrompt }> = [
    { name: "A", label: "production", build: buildBinaryScoringPrompt },
    { name: "B", label: "revised", build: buildBinaryScoringPromptRevised },
  ];

  const results: any[] = [];
  let stoppedEarly = false;
  let cumCost = await cumulativeCostForTag();
  console.log(`[item2] starting cumulative cost for tag: $${cumCost.toFixed(4)}`);

  outer:
  for (const arm of arms) {
    // Stable per-arm tag so the periodic auto-flush never mistags a buffered row.
    process.env.LLM_USAGE_TAG = `${RUN_TAG}:arm${arm.name}`;
    console.log(`\n[item2] ===== ARM ${arm.name} (${arm.label}) tag=${process.env.LLM_USAGE_TAG} =====`);
    for (const cell of cells) {
      const fw = frameworks[cell.framework_id];
      const measure = measuresByFw[cell.framework_id].get(cell.measure_id);
      if (!measure) throw new Error(`measure ${cell.framework_id}/${cell.measure_id} not loaded`);
      const companyId = companyIds[cell.company];
      if (companyId == null) throw new Error(`no companyId for ${cell.company}`);
      const topicDescription = (fw as any).topicDescription || (fw as any).name;

      const votes: number[] = [];
      let failures = 0;
      for (let pi = 0; pi < PASSES; pi++) {
        if (cumCost >= CAP_STOP_USD) {
          console.warn(`[item2] CAP GUARD: cumulative $${cumCost.toFixed(4)} >= $${CAP_STOP_USD} — aborting before next call`);
          stoppedEarly = true;
          break outer;
        }
        const { system, prompt } = arm.build({
          companyName: cell.company,
          measure,
          evidenceText: cell.evidence,
          topicDescription,
          temporalWarning: null,
          framework: fw,
        });
        const seed = deterministicSeed(cell.measure_id, companyId, pi);
        try {
          const { text } = await completeScoring(PROVIDER, {
            system, prompt, json: true, maxTokens: MAX_TOKENS, seed,
            logMeta: { measureId: cell.measure_id },
          });
          const parsed = extractAndParseJSON(text);
          const score = parsed && parsed.score === 1 ? 1 : 0;
          votes.push(score);
        } catch (e: any) {
          failures++;
          console.warn(`[item2] arm ${arm.name} ${cell.company}/${cell.measure_id} pass ${pi} FAILED: ${e?.message || e}`);
        }
        cumCost = await cumulativeCostForTag();
      }

      // Majority verdict (binary): ties resolve toward higher bucket (Yes), per production.
      let verdict: "Yes" | "No" | "ABSTAIN";
      if (votes.length === 0) verdict = "ABSTAIN";
      else {
        const ones = votes.filter(v => v === 1).length;
        const zeros = votes.length - ones;
        verdict = ones >= zeros ? "Yes" : "No";
      }
      const key = cell.row_id || cell.cell_id;
      results.push({
        arm: arm.name, armLabel: arm.label, set: cell.set, id: key, kind: cell.kind,
        company: cell.company, framework_id: cell.framework_id, measure_id: cell.measure_id,
        label: cell.label, votes, failures, verdict,
        correct: verdict === cell.label,
        prev_correct: cell.prev_correct ?? null,
      });
      console.log(`[item2] arm ${arm.name} ${cell.set} ${key} ${cell.company}/${cell.measure_id} votes=[${votes.join(",")}] -> ${verdict} (label ${cell.label}) cum=$${cumCost.toFixed(4)}`);
    }
  }

  // Final flush so every ledger row is persisted before we read totals.
  const finalCost = await cumulativeCostForTag();
  const out = { run_tag: RUN_TAG, passes: PASSES, cap_usd: CAP_USD, stopped_early: stoppedEarly, total_cost_usd: finalCost, results };
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`\n[item2] DONE. total_cost=$${finalCost.toFixed(4)}  stopped_early=${stoppedEarly}  results=${results.length}  -> ${OUT_PATH}`);

  await closePaidCallPool();
  try { await (db as any).$client?.end?.(); } catch {}
  process.exit(0);
}

main().catch(async (e) => {
  console.error("[item2] FATAL:", e?.stack || e);
  try { await closePaidCallPool(); } catch {}
  process.exit(1);
});
