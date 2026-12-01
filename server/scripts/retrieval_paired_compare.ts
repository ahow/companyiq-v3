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
 * ── THREE ARMS + SAFETY HARDENING (owner-requested, pre-paid-run) ─────────────
 *   1. NOISE ARM. Besides OFF and ON on all fw26 companies, the profile is run OFF
 *      a SECOND time on the first RPC_NOISE_ARM_SIZE companies by id (default 10).
 *      This measures scorer nondeterminism (off-vs-off-again disagreement), so the
 *      ON-vs-OFF change rate is reported BOTH raw and NET of the noise floor.
 *   2. VERDICT CACHE DISABLED in every arm. The analyzer honours
 *      VERDICT_CACHE_ENABLED (env, default "1"); the harness forces it to "0" at
 *      startup so no arm READS a cached verdict or WRITES one. Each pass also uses
 *      freshScoring:true. (workspace_settings.verdict_cache_enabled can still
 *      override per-workspace; the write-guard in #4 is the hard backstop.)
 *   3. COST-LEDGER EXPERIMENT TAG. LLM_USAGE_TAG is set to
 *      "experiment:retrieval_paired_compare" so every cost-ledger row this run
 *      causes (llm_usage_events / paid_call_events) is tagged experiment, NOT
 *      production scoring. The ledger writers are byte-stable no-ops when the env
 *      is unset. Ledger writes are the ONE allowed write category (accounting).
 *   4. WRITE-GUARD (hard fail). installWriteGuard(pool) wraps the main pool and
 *      THROWS — aborting the run with a non-zero exit, naming the table+statement —
 *      if any INSERT/UPDATE/DELETE/UPSERT targets measure_scores, verdict_cache,
 *      analysis_results, analysis_result_companies, or batch_runs. SELECTs on those
 *      tables are fine; the two ledgers use separate pools and are unaffected.
 *   5. C1 RECALL SEED. RPC_RECALL_LABELS_JSON points at recall_labels.json, the
 *      MICHELIN URD seed labels for the fw26 Governance/Asset/continuity measures.
 *
 * ── WHAT IT EMITS (under OUT_DIR) ─────────────────────────────────────────────
 *   paired_compare.jsonl    per-company checkpoint (resume state)
 *   paired_compare.json     machine-readable full result + aggregates (incl. noise)
 *   paired_compare.csv      per-(company,measure) off/on verdict + changed flag
 *   paired_compare.md       human report:
 *       (i)   verdicts changed by measure (off vs on)
 *       (ii)  C1 recall — did the labelled URD get retrieved for G1/A5/L3, plus
 *             overall recall on the label set (RECALL_LABELS_JSON)
 *       (iii) cost per company (projected, with the model/prices used)
 *       (iv)  a sample of 20 changed verdicts WITH the passages that drove them
 *       (v)   noise arm & net-of-noise change rate (raw / noise / net, per measure)
 *
 * ── EXACT INVOCATION — $48 CAP, VERDICT CACHE OFF (scoring runtime, DB+LLM creds) ─
 *   DATABASE_URL=postgres://…               # the scoring DB (frozen corpus lives here)
 *   AI_PROVIDER_MODE=live                    # real scoring; omit/mock → no paid calls
 *   RPC_FRAMEWORK_ID=26                       # framework to compare (default 26)
 *   RPC_WORKSPACE_ID=3                        # workspace that owns the fw26 batch
 *   RPC_BUDGET_USD=48                         # hard cap for THIS run ($48)
 *   RPC_NOISE_ARM_SIZE=10                     # OFF-again on first 10 companies by id
 *   RPC_SCORING_PROVIDERS=deepseek,glm-4.6,mistral   # deepseek primary + cascade (prod-faithful)
 *   RPC_PRICING_MODEL=deepseek-chat           # model name used for cost pricing
 *   RPC_OUT_DIR=/home/ubuntu/ciq_rerun        # shadow output dir (default)
 *   RPC_RECALL_LABELS_JSON=/home/ubuntu/ciq_rerun/recall_labels.json  # C1 labels
 *     npx tsx server/scripts/retrieval_paired_compare.ts
 *   (VERDICT_CACHE_ENABLED=0 and LLM_USAGE_TAG=experiment:retrieval_paired_compare
 *    are set INTERNALLY by the harness at startup — no need to pass them.)
 *
 *   recall_labels.json shape — REAL confirmed fw26 values (drive C1 recall).
 *   MICHELIN = company id 145 (workspace 3); fw26 measure ids are BARE (G1/A5/L3,
 *   not "fw26-G1"); the labelled URD (doc 3581746) url contains "michelin-deu-2019-en":
 *     [{ "companyId": 145, "measureIds": ["G1","A5","L3"],
 *        "docUrlSubstring": "michelin-deu-2019-en" }]
 *
 * NOTE: this script is intentionally NOT run in the PR environment (no Postgres /
 * no LLM there). It is the ready-to-run harness the team executes post-merge in a
 * scoring runtime.
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";

// ─── config from env ────────────────────────────────────────────────────────────
const FRAMEWORK_ID = parseInt(process.env.RPC_FRAMEWORK_ID || "26", 10);
const WORKSPACE_ID = parseInt(process.env.RPC_WORKSPACE_ID || "0", 10);
const BATCH_ID = process.env.RPC_BATCH_ID ? parseInt(process.env.RPC_BATCH_ID, 10) : null;
const BUDGET_USD = parseFloat(process.env.RPC_BUDGET_USD || "48");
const SCORING_PROVIDERS = (process.env.RPC_SCORING_PROVIDERS || "deepseek,glm-4.6,mistral")
  .split(",").map((s) => s.trim()).filter(Boolean);
const PRICING_MODEL = process.env.RPC_PRICING_MODEL || "deepseek-chat";
const OUT_DIR = process.env.RPC_OUT_DIR || "/home/ubuntu/ciq_rerun";
const RECALL_LABELS_JSON = process.env.RPC_RECALL_LABELS_JSON || join(OUT_DIR, "recall_labels.json");
const DOC_CAP_CHARS = parseInt(process.env.RPC_DOC_CAP_CHARS || "500000", 10);
// Output token budget per scoring call (upper bound; matches the scoring max-tokens
// default used in production). Used only for the CONSERVATIVE cost projection.
const OUTPUT_TOKENS_PER_CALL = parseInt(process.env.RPC_OUTPUT_TOKENS_PER_CALL || "1200", 10);
// NOISE ARM: re-run the profile OFF a SECOND time on the first N companies (by id)
// to measure scorer nondeterminism, so the ON-vs-OFF change rate can be reported
// NET of the off-vs-off-again noise floor. Default 10; set 0 to disable.
const NOISE_ARM_SIZE = Math.max(0, parseInt(process.env.RPC_NOISE_ARM_SIZE || "10", 10));
// Experiment tag applied to every cost-ledger row this harness causes (byte-stable
// no-op in the ledger writers when empty). Honours a pre-set LLM_USAGE_TAG.
const LLM_USAGE_TAG = process.env.LLM_USAGE_TAG || "experiment:retrieval_paired_compare";
// READ-ONLY VALIDATION MODE (spends NO LLM budget). When RPC_VALIDATE_ONLY=1 the
// harness resolves the company universe + each company's frozen corpus and PRINTS
// the corpus source + doc count, then exits WITHOUT scoring. If RPC_VALIDATE_COMPANY_ID
// is set it validates just that one company; otherwise it logs the universe shape.
const VALIDATE_ONLY = process.env.RPC_VALIDATE_ONLY === "1";
const VALIDATE_COMPANY_ID = process.env.RPC_VALIDATE_COMPANY_ID
  ? parseInt(process.env.RPC_VALIDATE_COMPANY_ID, 10)
  : null;
// Completed-batch recency window for the default (no RPC_BATCH_ID) universe.
const COMPLETED_WINDOW_DAYS = parseInt(process.env.RPC_COMPLETED_WINDOW_DAYS || "30", 10);
// ── PACK-ONLY DIAGNOSTIC MODE (spends NO LLM budget; writes NO verdicts) ───────
// When RPC_PACK_ONLY=1 the harness builds the OFF and ON evidence packs for each
// eligible company (analyzeCompanyMeasures with packsOnly:true) and reports, per
// measure, whether the pack DIFFERS off→on and the primary-disclosure share of the
// pack passages. It writes ONE JSON array (RPC_PACK_ONLY_OUT, default
// <OUT_DIR>/pack_diag.json) with a top-level summary. No scoring, no budget, no
// verdict writes; the write-guard stays armed (read-only vs prod).
const PACK_ONLY = process.env.RPC_PACK_ONLY === "1";
const PACK_ONLY_OUT = process.env.RPC_PACK_ONLY_OUT || join(OUT_DIR, "pack_diag.json");
// Known-skipped company ids (provider errors in the paid run) — excluded from the
// pack-only universe and from ALL shares/denominators. Overridable via env CSV.
const PACK_ONLY_SKIP_IDS = new Set(
  (process.env.RPC_PACK_ONLY_SKIP_IDS || "131,132,135,139,140,141,142,144")
    .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n)),
);
// Company ids that MUST be covered by the pack-only run even if not in the resumable
// checkpoint set (Michelin 145 URD, HANMI 129 DART). Overridable via env CSV.
const PACK_ONLY_FORCE_IDS = new Set(
  (process.env.RPC_PACK_ONLY_FORCE_IDS || "145,129")
    .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n)),
);

// ── GRADED-PACKS DIAGNOSTIC MODE (RUNS re-ranking; writes NO verdicts) ──────────
// When RPC_GRADED_PACKS=1 the harness runs the FULL pack build + LLM rescore
// (re-ranking) pass with the profile ON (RETRIEVAL_PRIMARY_DISCLOSURE=1) for each
// checkpoint company (analyzeCompanyMeasures with gradedPacksOnly:true), then STOPS
// before any per-measure verdict scoring. Unlike RPC_PACK_ONLY this DOES spend LLM
// budget on the rescore pass (so the fail-fast mock-guard stays armed), but it spends
// ZERO verdict-scoring budget and is read-only w.r.t. analysis_results. It reports,
// per company/measure, the graded (re-ranked) pack and whether the Michelin URD
// (doc 3581746 / url substring "michelin-deu-2019-en") reached the graded G1/A5/L3
// packs. Honours run_tag (LLM_USAGE_TAG), verdict-cache OFF, and the #76 write-guard.
const GRADED_PACKS = process.env.RPC_GRADED_PACKS === "1";
const GRADED_PACKS_OUT = process.env.RPC_GRADED_PACKS_OUT || join(OUT_DIR, "graded_packs_diag.json");
// Same skip/force universe controls as PACK_ONLY (default: cover the 15 checkpoint
// companies ∪ force ids, minus the known-skipped provider-error ids).
const GRADED_PACKS_SKIP_IDS = new Set(
  (process.env.RPC_GRADED_PACKS_SKIP_IDS || "131,132,135,139,140,141,142,144")
    .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n)),
);
const GRADED_PACKS_FORCE_IDS = new Set(
  (process.env.RPC_GRADED_PACKS_FORCE_IDS || "145,129")
    .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isFinite(n)),
);

type RecallLabel = { companyId: number; measureIds: string[]; docUrlSubstring?: string };

// Which data path produced a company's frozen corpus (recorded per company for the
// fidelity section of the report). 'accepted_fallback' = DEGRADED (first-party only).
type CorpusSource = "batch_corpus" | "corpusHash" | "sourceDocuments" | "accepted_fallback";

// Per-measure verdict for one arm. `provider` / `model` record the ACTUAL
// post-fallback provider + model that graded this measure (comparison-integrity,
// s9). Older checkpoints predate these fields; readers MUST treat missing as
// "unknown" (never crash). See `normProvider` / `partitionArmMatchedPairs`.
type MeasureVerdict = { measureId: string; verdict: string; score: number; provider?: string; model?: string };

// ─── COMPARISON INTEGRITY (s9): arm-provider/model match ──────────────────────
// Normalise a provider/model tag: blank/undefined → "unknown" (backward-compat
// with old jsonl checkpoints that carry no provider/model).
export function normProvider(v: string | undefined | null): string {
  const s = (v ?? "").trim();
  return s ? s : "unknown";
}

// ─── Fix #1 helper: per-arm cost-ledger run_tag ───────────────────────────────
// Compose the per-arm run_tag emitted into paid_call_events.run_tag. Keeping arms
// under DISTINCT tags ("<base>:armOff" / ":armOn" / ":armOffAgain") lets per-arm
// spend and call counts be reconciled unambiguously. Pure + exported for testing.
export function armRunTag(base: string, armLabel: string): string {
  return `${base}:${armLabel}`;
}

// ─── Fix #2 guard: fail fast on a bad company id ──────────────────────────────
// paid_call_events.company_id MUST be the real company for every experiment call.
// The killed resume run emitted 4694 calls with company_id=NULL/0 because the
// harness called the analyzer with no attribution context. We now wrap every
// scoring pass in runWithLlmContext/runWithDiagContext, but a null/0/NaN company
// id threaded in would silently re-introduce the defect — so assert it up front
// (per company, before any paid call) and abort rather than emit unattributable
// spend. Throws on null/undefined/0/negative/non-integer ids.
export function assertValidCompanyId(id: number | null | undefined): number {
  if (id === null || id === undefined || !Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
    throw new Error(
      `[paired-compare] refusing to score with invalid company_id=${id === null ? "null" : id === undefined ? "undefined" : id}; ` +
      `paid_call_events.company_id would be NULL/0. Fix company selection before running.`,
    );
  }
  return id;
}

export type MismatchedPair = {
  companyId: number;
  companyName?: string;
  measureId: string;
  offProvider: string;
  offModel: string;
  onProvider: string;
  onModel: string;
};

export type ArmMatchPartition = {
  // Arm-matched (company,measure) pairs — the ONLY pairs that feed the verdict-
  // change tallies and headline effect numbers.
  matchedPairs: Array<{ companyId: number; measureId: string; offVerdict: string; onVerdict: string; changed: boolean }>;
  // Arm-MISMATCHED pairs (off vs on provider OR model differ) — excluded.
  mismatchedPairs: MismatchedPair[];
  matchedDenominator: number; // = matchedPairs.length (arm-matched (company,measure) cells)
  droppedCount: number;       // = mismatchedPairs.length
  changedCount: number;       // verdict changes over matched pairs only
};

// Pure, DB/provider-free partition used by both the harness aggregation and the
// unit test. For each (company, measure) present in BOTH arms, compare the OFF-arm
// provider+model against the ON-arm provider+model; if either differs the pair is
// DROPPED (excluded from change tallies) and listed as mismatched. Measures that
// appear in only one arm are not pairs and are ignored here.
export function partitionArmMatchedPairs(
  results: Array<{ companyId: number; companyName?: string; off: MeasureVerdict[]; on: MeasureVerdict[] }>,
): ArmMatchPartition {
  const matchedPairs: ArmMatchPartition["matchedPairs"] = [];
  const mismatchedPairs: MismatchedPair[] = [];
  for (const r of results) {
    const onById = new Map(r.on.map((m) => [m.measureId, m]));
    for (const o of r.off) {
      const n = onById.get(o.measureId);
      if (!n) continue; // not a pair — measure missing from the ON arm
      const offProvider = normProvider(o.provider);
      const offModel = normProvider(o.model);
      const onProvider = normProvider(n.provider);
      const onModel = normProvider(n.model);
      if (offProvider !== onProvider || offModel !== onModel) {
        mismatchedPairs.push({
          companyId: r.companyId, companyName: r.companyName, measureId: o.measureId,
          offProvider, offModel, onProvider, onModel,
        });
      } else {
        matchedPairs.push({
          companyId: r.companyId, measureId: o.measureId,
          offVerdict: o.verdict, onVerdict: n.verdict, changed: o.verdict !== n.verdict,
        });
      }
    }
  }
  return {
    matchedPairs,
    mismatchedPairs,
    matchedDenominator: matchedPairs.length,
    droppedCount: mismatchedPairs.length,
    changedCount: matchedPairs.filter((p) => p.changed).length,
  };
}
type CompanyResult = {
  companyId: number;
  companyName: string;
  // Fidelity provenance: which data path produced the frozen corpus, and how many
  // documents it fed to BOTH arms. 'accepted_fallback' marks a DEGRADED company.
  corpusSource?: CorpusSource;
  corpusDocCount?: number;
  anchorBatchId?: number;
  off: MeasureVerdict[];
  on: MeasureVerdict[];
  changed: Array<{ measureId: string; offVerdict: string; onVerdict: string; onPassage?: string }>;
  recall?: { labelled: string[]; retrievedOff: string[]; retrievedOn: string[] };
  projectedCostUsd: number;
  // NOISE ARM (only populated for the first NOISE_ARM_SIZE companies): a SECOND
  // OFF pass, and the off-vs-off-again disagreements that quantify scorer noise.
  inNoiseArm?: boolean;
  offAgain?: MeasureVerdict[];
  noiseChanged?: Array<{ measureId: string; offVerdict: string; offAgainVerdict: string }>;
};

function log(...a: unknown[]) { console.log("[paired-compare]", ...a); }

function estTokensFromChars(chars: number): number { return Math.ceil(chars / 4); }

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL required"); process.exit(1); }
  if (!WORKSPACE_ID) { console.error("RPC_WORKSPACE_ID required"); process.exit(1); }
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  // ── FAIL-FAST: refuse to score under mock-provider mode ──────────────────────
  // If AI_PROVIDER_MODE=mock / LLM_MOCK / MOCK_PROVIDERS is set (e.g. inherited
  // from a CI/triage shell), every provider is a network-free MockProvider that
  // returns the non-scoring sentinel — the run would "complete" in minutes, spend
  // $0, and record all-"Insufficient evidence" verdicts (garbage). Abort BEFORE
  // scoring rather than produce an invalid paired comparison. Skipped for
  // RPC_VALIDATE_ONLY and RPC_PACK_ONLY (neither scores, so mock mode is moot).
  if (!VALIDATE_ONLY && !PACK_ONLY) {
    const { providerMockModeEnabled } = await import("../lib/ai-providers.js");
    if (providerMockModeEnabled()) {
      console.error(
        "[paired-compare] FATAL: mock-provider mode is ACTIVE " +
        `(AI_PROVIDER_MODE=${JSON.stringify(process.env.AI_PROVIDER_MODE)} ` +
        `LLM_MOCK=${JSON.stringify(process.env.LLM_MOCK)} ` +
        `MOCK_PROVIDERS=${JSON.stringify(process.env.MOCK_PROVIDERS)}). ` +
        "Every provider would be a non-scoring mock — refusing to run. " +
        "Relaunch with LLM_MOCK=0 MOCK_PROVIDERS=0 AI_PROVIDER_MODE=live.",
      );
      process.exit(3);
    }
  }

  // ── SAFETY: disable the verdict cache for EVERY arm (reads AND writes) ───────
  // The analyzer honours VERDICT_CACHE_ENABLED (env, default "1"); forcing it off
  // here means no arm reads a cached verdict or writes one, so OFF / ON / OFF-again
  // are each recomputed from scratch. (workspace_settings.verdict_cache_enabled can
  // still override this at the workspace level; the write-guard below is the hard
  // backstop that aborts the run if any verdict-cache WRITE is attempted anyway.)
  process.env.VERDICT_CACHE_ENABLED = "0";
  // Tag every cost-ledger row this harness causes as experiment spend.
  // NOTE: this is the BASE tag; scorePass() overrides LLM_USAGE_TAG per arm
  // (":armOff" / ":armOn" / ":armOffAgain") so each arm's spend/call-counts are
  // reconcilable from paid_call_events without ambiguity (fix #1).
  process.env.LLM_USAGE_TAG = LLM_USAGE_TAG;
  // EXPERIMENT FALLBACK OFF (fix #3): each arm must be graded ONLY by its
  // designated provider/model so OFF and ON pairs stay comparable. completeScoring
  // honours EXPERIMENT_NO_FALLBACK: it retries the primary a bounded number of
  // times (SCORING_PROVIDER_RETRIES) then throws instead of switching provider.
  // We abort the company for that arm on failure rather than contaminating it.
  process.env.EXPERIMENT_NO_FALLBACK = "1";
  if (!process.env.SCORING_PROVIDER_RETRIES) process.env.SCORING_PROVIDER_RETRIES = "3";

  const { db, pool } = await import("../db.js");
  const { sql } = await import("drizzle-orm");

  // ── HARD WRITE-GUARD: abort the run if any INSERT/UPDATE/DELETE/UPSERT hits a
  // protected result/verdict table (ledger writes use separate pools and are
  // allowed). Installed on the MAIN pool through which all drizzle queries flow. ──
  const { installWriteGuard } = await import("../lib/paired-compare-write-guard.js");
  installWriteGuard(pool);
  log(`verdict cache DISABLED (VERDICT_CACHE_ENABLED=0); write-guard ARMED; ledger tag="${LLM_USAGE_TAG}"`);
  const { analyzeCompanyMeasures } = await import("../lib/analyzer.js");
  // getProvider resolves a provider NAME → its registered model (the single source
  // of truth completeScoring itself uses). The analyzer records the ACTUAL post-
  // fallback provider on each measure as `_gradedBy`; we map that to its model here
  // so every graded cell carries BOTH provider and model. A compound grader
  // (e.g. "deepseek+glm-4.6" from self-consistency/cascade) is mapped segment-wise.
  const { getProvider } = await import("../lib/ai-providers.js");
  const resolveModelForProvider = (providerTag: string): string => {
    const tag = normProvider(providerTag);
    if (tag === "unknown") return "unknown";
    // Strip any role annotation like "(3-way)" / "(arbiter→deepseek)" before "+".
    const parts = tag.split("+").map((p) => p.replace(/\(.*?\)/g, "").trim()).filter(Boolean);
    if (!parts.length) return "unknown";
    const models = parts.map((name) => getProvider(name)?.model || "unknown");
    return models.join("+");
  };
  const storage = await import("../storage.js");
  const { loadPriceTable, lookupPrice, normalizeModelName, runWithLlmContext } = await import("../lib/llm-usage.js");
  // Context wrappers (fix #2): paid_call_events.company_id is read by
  // buildPaidCallRow from the ambient llm/diag contexts. Production wraps each
  // company's scoring in runWithLlmContext + runWithDiagContext; the harness must
  // do the same or every emitted call gets company_id=NULL (as the killed resume
  // run did). scorePass() wraps analyzeCompanyMeasures in both.
  const { runWithDiagContext } = await import("../lib/diag-context.js");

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

  // ── COMPANY UNIVERSE ─────────────────────────────────────────────────────────
  // Each company is anchored to ONE framework-26 batch; that batch's frozen fed
  // corpus (batch_corpus) is what BOTH arms re-score over, so OFF reproduces the
  // production run exactly. Every company carries its anchor batchId so
  // loadFrozenDocs reads the RIGHT per-(batch,company) frozen set.
  //
  //   • RPC_BATCH_ID set  → every selected company is anchored to that one batch
  //     (the legacy single-batch path, preserved).
  //   • RPC_BATCH_ID unset → select the universe of fw26 companies COMPLETED in the
  //     last COMPLETED_WINDOW_DAYS days. Only status='completed' batch_runs are
  //     considered (cancelled batches are EXCLUDED — a cancelled 50-job batch with
  //     partial completions must not pollute the universe). Each company is anchored
  //     to its LATEST completed batch (greatest completed_at, tie-break greatest id).
  let companyRows: Array<{ id: number; name: string; batchId: number }>;
  if (BATCH_ID) {
    const r = await db.execute(sql`
      SELECT DISTINCT c.id AS id, c.name AS name
      FROM analysis_jobs j JOIN companies c ON c.id = j.company_id
      WHERE j.batch_id = ${BATCH_ID} ORDER BY c.id ASC`);
    companyRows = (r.rows as any[]).map((x) => ({ id: Number(x.id), name: String(x.name), batchId: BATCH_ID }));
  } else {
    const r = await db.execute(sql`
      WITH completed_batches AS (
        -- fw26 batches whose run fell in the window. Batch-level status is NOT
        -- filtered: a batch can be marked 'cancelled' while individual company
        -- jobs inside it completed and produced a frozen fed corpus (batch_corpus).
        -- Those completed jobs are legitimate production scorings and belong in the
        -- universe; the job-level status filter below is what guarantees fidelity.
        SELECT br.id AS batch_id, br.completed_at
        FROM batch_runs br
        WHERE br.framework_id = ${FRAMEWORK_ID}
          AND br.completed_at IS NOT NULL
          AND br.completed_at > now() - (${COMPLETED_WINDOW_DAYS} || ' days')::interval
      ),
      anchor AS (
        -- Anchor each company to the LATEST batch in which ITS OWN job completed
        -- (greatest completed_at, tie-break greatest id). j.status='completed'
        -- excludes that company's cancelled/failed jobs from anchoring.
        SELECT j.company_id AS company_id,
               (ARRAY_AGG(cb.batch_id ORDER BY cb.completed_at DESC, cb.batch_id DESC))[1] AS batch_id
        FROM completed_batches cb
        JOIN analysis_jobs j ON j.batch_id = cb.batch_id AND j.status = 'completed'
        GROUP BY j.company_id
      )
      SELECT c.id AS id, c.name AS name, a.batch_id AS batch_id
      FROM anchor a JOIN companies c ON c.id = a.company_id
      ORDER BY c.id ASC`);
    companyRows = (r.rows as any[]).map((x) => ({ id: Number(x.id), name: String(x.name), batchId: Number(x.batch_id) }));
  }
  const distinctAnchorBatches = new Set(companyRows.map((c) => c.batchId));
  log(`framework=${FRAMEWORK_ID} companies=${companyRows.length} anchorBatches=${distinctAnchorBatches.size} measures=${measures.length} providers=${SCORING_PROVIDERS.join("/")} budget=$${BUDGET_USD}`);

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

  // Load the FROZEN FED corpus for a company anchored to a SPECIFIC batch, never
  // re-fetch. This is the exact document set production fed the grader for that run,
  // so BOTH arms (OFF and ON) retrieve over the real corpus and OFF reproduces the
  // production verdict. Read-only. Resolution order (first non-empty wins):
  //   (a) batch_corpus(batch_id, company_id) — the authoritative frozen fed set.
  //   (b) detail_gz for (ar.batch_id=batchId, arc.company_id=companyId): decompress,
  //       read corpusHash (CSV of doc ids); if absent/empty, match sourceDocuments[].url
  //       → documents.url for this company to resolve ids.
  //   (c) LAST RESORT: getAcceptedDocContentMap (first-party-only accepted docs) —
  //       DEGRADED fidelity; logged loudly so it is visible in the run log.
  // Bodies are always loaded lazily BY ID from document_content (OOM-safe), capped
  // at DOC_CAP_CHARS; ids with no body (>50 chars) are skipped.
  async function loadFrozenDocs(
    companyId: number,
    batchId: number,
  ): Promise<{ texts: string[]; urls: string[]; titles: string[]; docIds: number[]; corpusSource: CorpusSource; corpusDocCount: number }> {
    let ids: number[] = [];
    let corpusSource: CorpusSource = "batch_corpus";

    // (a) Primary: the batch's frozen fed document set.
    const bc = await db.execute(sql`
      SELECT document_id FROM batch_corpus
      WHERE batch_id = ${batchId} AND company_id = ${companyId}
      ORDER BY document_id ASC`);
    ids = (bc.rows as any[]).map((r) => Number(r.document_id)).filter((n) => Number.isFinite(n));
    if (ids.length) {
      corpusSource = "batch_corpus";
    } else {
      // (b) Fallback: reconstruct from the per-company detail JSON (how the
      // prevalence run rebuilt corpora when batch_corpus was empty).
      const det = await db.execute(sql`
        SELECT arc.detail_gz AS detail_gz
        FROM analysis_result_companies arc
        JOIN analysis_results ar ON ar.id = arc.result_id
        WHERE ar.batch_id = ${batchId} AND arc.company_id = ${companyId}
        LIMIT 1`);
      if ((det.rows as any[]).length) {
        try {
          const { gunzipSync } = await import("node:zlib");
          const buf = (det.rows[0] as any).detail_gz as Buffer;
          const detail = JSON.parse(gunzipSync(buf).toString("utf8"));
          const ch = typeof detail?.corpusHash === "string" ? detail.corpusHash : "";
          const hashIds = ch
            .split(",")
            .map((s: string) => parseInt(s.trim(), 10))
            .filter((n: number) => Number.isFinite(n));
          if (hashIds.length) {
            ids = hashIds;
            corpusSource = "corpusHash";
          } else if (Array.isArray(detail?.sourceDocuments) && detail.sourceDocuments.length) {
            const srcUrls = detail.sourceDocuments
              .map((d: any) => String(d?.url || ""))
              .filter(Boolean);
            if (srcUrls.length) {
              const urlArr = sql`ARRAY[${sql.join(srcUrls.map((u: string) => sql`${u}`), sql`, `)}]::text[]`;
              const um = await db.execute(sql`
                SELECT id FROM documents
                WHERE company_id = ${companyId} AND url = ANY(${urlArr})`);
              ids = (um.rows as any[]).map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
              if (ids.length) corpusSource = "sourceDocuments";
            }
          }
        } catch (e) {
          log(`WARN company ${companyId} batch ${batchId}: detail_gz decode failed (${(e as Error).message})`);
        }
      }
    }

    // (c) Last resort: first-party-only accepted docs — DEGRADED fidelity.
    if (!ids.length) {
      const contentMap = await storage.getAcceptedDocContentMap(companyId, DOC_CAP_CHARS);
      ids = [...contentMap.keys()];
      corpusSource = "accepted_fallback";
      log(`WARNING: company ${companyId} running on FIRST-PARTY-ONLY accepted docs (DEGRADED fidelity) — no batch_corpus / corpusHash / sourceDocuments resolved for anchor batch ${batchId}. OFF will NOT reproduce the production fed pack for this company.`);
    }

    const texts: string[] = [], urls: string[] = [], titles: string[] = [], docIds: number[] = [];
    if (!ids.length) return { texts, urls, titles, docIds, corpusSource, corpusDocCount: 0 };

    // Load url/title + body BY ID (OOM-safe; body capped), exactly as before. The
    // body source is the same COALESCE(dc.content, d.content) the pipeline uses.
    const idArr = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}`), sql`, `)}]::int[]`;
    const rows = await db.execute(sql`
      SELECT d.id AS id, d.url AS url, d.title AS title,
             LEFT(COALESCE(dc.content, d.content), ${DOC_CAP_CHARS}) AS content
      FROM documents d
      LEFT JOIN document_content dc ON dc.id = d.content_id
      WHERE d.id = ANY(${idArr})`);
    const byId = new Map<number, { url: string; title: string; content: string | null }>();
    for (const r of rows.rows as any[]) {
      byId.set(Number(r.id), { url: r.url || "", title: r.title || "", content: typeof r.content === "string" ? r.content : null });
    }
    for (const id of ids) {
      const r = byId.get(id);
      const body = r?.content;
      if (!body || body.length <= 50) continue; // skip ids with no usable body (>50 chars)
      texts.push(body);
      urls.push(r?.url || "");
      titles.push(r?.title || "");
      docIds.push(id);
    }
    return { texts, urls, titles, docIds, corpusSource, corpusDocCount: docIds.length };
  }

  // ── READ-ONLY VALIDATION (spends NO LLM budget) ──────────────────────────────
  // Resolves the universe and/or a single company's frozen corpus and prints the
  // corpus source + doc count, then EXITS WITHOUT scoring. This is the pre-paid-run
  // fidelity check (e.g. MICHELIN must load 68 docs from 'batch_corpus', not 36).
  if (VALIDATE_ONLY) {
    log(`VALIDATE-ONLY: universe companies=${companyRows.length}, distinct anchor batches=${distinctAnchorBatches.size}`);
    for (const co of companyRows.slice(0, 60)) {
      log(`  universe company id=${co.id} name="${co.name}" anchorBatch=${co.batchId}`);
    }
    if (VALIDATE_COMPANY_ID != null) {
      const co = companyRows.find((c) => c.id === VALIDATE_COMPANY_ID);
      const batchId = co ? co.batchId : BATCH_ID;
      if (batchId == null) {
        log(`VALIDATE company ${VALIDATE_COMPANY_ID}: NOT in universe and no RPC_BATCH_ID set — cannot resolve an anchor batch.`);
      } else {
        const docs = await loadFrozenDocs(VALIDATE_COMPANY_ID, batchId);
        log(`VALIDATE company ${VALIDATE_COMPANY_ID}: anchorBatch=${batchId} corpusSource=${docs.corpusSource} docCount=${docs.docIds.length}`);
      }
    }
    delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    return; // exit before any scoring — zero LLM spend
  }

  function flattenVerdicts(res: Awaited<ReturnType<typeof analyzeCompanyMeasures>>): MeasureVerdict[] {
    const out: MeasureVerdict[] = [];
    for (const cat of res.categories || []) {
      for (const m of cat.measures || []) {
        // `_gradedBy` is the ACTUAL post-fallback provider the analyzer recorded for
        // this measure (set from completeScoring's returned provider). Map it to its
        // model via the provider registry. Missing → "unknown" (never crash).
        const provider = normProvider((m as any)._gradedBy);
        const model = resolveModelForProvider(provider);
        out.push({ measureId: m.measureId, verdict: String(m.verdict), score: Number(m.score), provider, model });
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
  // armLabel identifies the arm for per-arm cost-ledger tagging (fix #1) and diag
  // stage. Passes run sequentially (awaited), so mutating process.env per call and
  // restoring it in finally cannot interleave across arms.
  async function scorePass(
    companyId: number,
    companyName: string,
    profileOn: boolean,
    docs: Awaited<ReturnType<typeof loadFrozenDocs>>,
    armLabel: string,
    batchId: number,
  ) {
    // Fix #2: fail fast before emitting any paid call with a bad company id.
    assertValidCompanyId(companyId);
    if (profileOn) process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1";
    else delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    // Fix #1: distinct run_tag per arm so paid_call_events spend/call-counts are
    // reconcilable per arm. Restored in finally so arms never cross-contaminate.
    const prevTag = process.env.LLM_USAGE_TAG;
    process.env.LLM_USAGE_TAG = armRunTag(LLM_USAGE_TAG, armLabel);
    try {
      // Fix #2: thread the real company id (+ workspace/framework/batch) through the
      // ambient contexts buildPaidCallRow reads, exactly as a production run does, so
      // every emitted paid_call_events row carries the real company_id.
      return await runWithLlmContext(
        { workspaceId: WORKSPACE_ID, companyId, frameworkId: FRAMEWORK_ID, batchId, callType: "scoring" },
        () => runWithDiagContext(
          { companyId, frameworkId: FRAMEWORK_ID, batchId, stage: `paired-compare:${armLabel}` },
          () => analyzeCompanyMeasures({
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
          }),
        ),
      );
    } finally {
      if (prevTag === undefined) delete process.env.LLM_USAGE_TAG;
      else process.env.LLM_USAGE_TAG = prevTag;
    }
  }

  // ── PACK-ONLY DIAGNOSTIC (spends NO LLM budget; writes NO verdicts) ──────────
  // Builds the OFF and ON evidence packs for every eligible company (packsOnly:true
  // → BM25 packs, NO rescore, NO per-measure LLM scoring) and reports, per measure,
  // whether the pack differs off→on and each arm's primary-disclosure passage share.
  // Mirrors VALIDATE_ONLY: returns BEFORE the scoring loop, so zero budget is spent.
  if (PACK_ONLY) {
    const { isPrimaryDisclosureTier } = await import("../../shared/retrieval-primary-disclosure.js");

    // topChunks passage shape carried on every built pack.
    type Passage = { docUrl: string; docTitle: string; seqInDoc: number; score: number; textPreview: string; forced: boolean };
    type PackDiag = { measureId: string; category?: string; fingerprint?: string; textLen?: number; passageDiagnostics?: { topChunks?: Passage[] } };

    // A measure's passage list (topChunks) for one arm.
    const chunksOf = (p?: PackDiag): Passage[] =>
      (p?.passageDiagnostics?.topChunks || []).map((c) => ({
        docUrl: String(c.docUrl || ""), docTitle: String(c.docTitle || ""),
        seqInDoc: Number(c.seqInDoc), score: Number(c.score),
        textPreview: String(c.textPreview || ""), forced: Boolean(c.forced),
      }));
    // Identity set of a pack's passages (docUrl + seqInDoc), order-independent.
    const chunkKeySet = (ch: Passage[]): Set<string> => new Set(ch.map((c) => `${c.docUrl}|${c.seqInDoc}`));
    const setsEqual = (a: Set<string>, b: Set<string>): boolean => {
      if (a.size !== b.size) return false;
      for (const x of a) if (!b.has(x)) return false;
      return true;
    };
    const primaryShare = (ch: Passage[]): number => {
      if (!ch.length) return 0;
      const n = ch.filter((c) => isPrimaryDisclosureTier(c.docUrl, c.docTitle)).length;
      return n / ch.length;
    };
    // Michelin URD match: the labelled URD (doc 3581746) has url substring
    // "michelin-deu-2019-en"; also treat any registration-document title/url as URD.
    const isUrdPassage = (c: Passage): boolean => {
      const u = c.docUrl.toLowerCase(), t = c.docTitle.toLowerCase();
      return u.includes("michelin-deu-2019-en") || /registration[\s_-]*document/i.test(t) || /registration[\s_-]*document/i.test(u);
    };
    const isDartPassage = (c: Passage): boolean => {
      const u = c.docUrl.toLowerCase();
      return u.includes("englishdart.fss.or.kr") || u.includes("opendart");
    };

    // Universe for the pack-only run: companies in (checkpoint done ∪ FORCE_IDS),
    // minus SKIP_IDS, resolved against companyRows for name + anchor batch.
    const wantIds = new Set<number>([...done, ...PACK_ONLY_FORCE_IDS].filter((id) => !PACK_ONLY_SKIP_IDS.has(id)));
    const targets = companyRows.filter((c) => wantIds.has(c.id));
    const foundIds = new Set(targets.map((c) => c.id));
    const missingWanted = [...wantIds].filter((id) => !foundIds.has(id));
    if (missingWanted.length) log(`PACK-ONLY WARN: wanted ids not in universe (no anchor batch) — skipping: ${missingWanted.join(",")}`);
    log(`PACK-ONLY: cap=${DOC_CAP_CHARS} companies=${targets.length} (skip ${[...PACK_ONLY_SKIP_IDS].join(",")}; force ${[...PACK_ONLY_FORCE_IDS].join(",")})`);

    const MICHELIN_ID = 145, HANMI_ID = 129;
    const URD_MEASURES = ["G1", "A5", "L3"];
    const perCompany: any[] = [];
    let peakRssMb = 0;

    const buildPacks = async (companyId: number, companyName: string, profileOn: boolean, docs: Awaited<ReturnType<typeof loadFrozenDocs>>): Promise<Map<string, PackDiag>> => {
      if (profileOn) process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1";
      else delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
      const res = (await analyzeCompanyMeasures({
        workspaceId: WORKSPACE_ID, companyName, companyId,
        documentTexts: docs.texts, documentUrls: docs.urls, documentTitles: docs.titles, documentIds: docs.docIds,
        framework: framework as any, measures: measures as any,
        packsOnly: true, freshScoring: true, skipFetch: true,
      } as any)) as any;
      const m = new Map<string, PackDiag>();
      for (const p of (res?.packs || []) as PackDiag[]) m.set(p.measureId, p);
      return m;
    };

    for (const co of targets) {
      try {
        const docs = await loadFrozenDocs(co.id, co.batchId);
        if (!docs.texts.length) { log(`PACK-ONLY company ${co.id} ${co.name}: no frozen docs (anchor batch ${co.batchId}) — skipping`); continue; }
        log(`PACK-ONLY company ${co.id} ${co.name}: corpusSource=${docs.corpusSource} docs=${docs.docIds.length} (anchor batch ${co.batchId})`);

        const offPacks = await buildPacks(co.id, co.name, false, docs);
        const onPacks = await buildPacks(co.id, co.name, true, docs);
        delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;

        const rss = process.memoryUsage().rss / (1024 * 1024);
        if (rss > peakRssMb) peakRssMb = rss;

        // Every measure that appears in either arm.
        const measureIdsSeen = new Set<string>([...offPacks.keys(), ...onPacks.keys()]);
        let packsDiffered = 0;
        let offPrimNum = 0, offPrimDen = 0, onPrimNum = 0, onPrimDen = 0;
        const perMeasure: any[] = [];
        const michelinUrdByMeasureOn: Record<string, boolean> = {};
        let hanmiDartPresentOn = false;

        for (const mid of [...measureIdsSeen].sort()) {
          const offP = offPacks.get(mid), onP = onPacks.get(mid);
          const offCh = chunksOf(offP), onCh = chunksOf(onP);
          const fpDiffers = (offP?.fingerprint ?? null) !== (onP?.fingerprint ?? null);
          const setDiffers = !setsEqual(chunkKeySet(offCh), chunkKeySet(onCh));
          const packDiffers = fpDiffers || setDiffers;
          if (packDiffers) packsDiffered++;

          const offShare = primaryShare(offCh), onShare = primaryShare(onCh);
          offPrimNum += offCh.filter((c) => isPrimaryDisclosureTier(c.docUrl, c.docTitle)).length; offPrimDen += offCh.length;
          onPrimNum += onCh.filter((c) => isPrimaryDisclosureTier(c.docUrl, c.docTitle)).length; onPrimDen += onCh.length;

          if (co.id === MICHELIN_ID && URD_MEASURES.includes(mid)) {
            michelinUrdByMeasureOn[mid] = onCh.some(isUrdPassage);
          }
          if (co.id === HANMI_ID && onCh.some(isDartPassage)) hanmiDartPresentOn = true;

          perMeasure.push({
            measureId: mid, category: onP?.category ?? offP?.category,
            packDiffers, fpDiffers, setDiffers,
            offPrimaryShare: offShare, onPrimaryShare: onShare,
            offPassages: offCh.length, onPassages: onCh.length,
            offPassageList: offCh.map((c) => ({ docUrl: c.docUrl, docTitle: c.docTitle, primaryDisclosure: isPrimaryDisclosureTier(c.docUrl, c.docTitle), forced: c.forced })),
            onPassageList: onCh.map((c) => ({ docUrl: c.docUrl, docTitle: c.docTitle, primaryDisclosure: isPrimaryDisclosureTier(c.docUrl, c.docTitle), forced: c.forced })),
          });
        }

        const measuresTotal = measureIdsSeen.size;
        perCompany.push({
          companyId: co.id, companyName: co.name,
          corpusSource: docs.corpusSource, corpusDocCount: docs.docIds.length, anchorBatchId: co.batchId,
          measuresTotal,
          packsDifferedCount: packsDiffered,
          packDiffShare: measuresTotal ? packsDiffered / measuresTotal : 0,
          offPrimaryDisclosureShare: offPrimDen ? offPrimNum / offPrimDen : 0,
          onPrimaryDisclosureShare: onPrimDen ? onPrimNum / onPrimDen : 0,
          ...(co.id === MICHELIN_ID ? { michelinUrdByMeasureOn } : {}),
          ...(co.id === HANMI_ID ? { hanmiDartPresentOn } : {}),
          perMeasure,
        });
        log(`PACK-ONLY done ${co.id} ${co.name}: ${packsDiffered}/${measuresTotal} packs differ; offPrim=${(offPrimDen ? offPrimNum / offPrimDen : 0).toFixed(3)} onPrim=${(onPrimDen ? onPrimNum / onPrimDen : 0).toFixed(3)}`);
      } catch (e) {
        log(`PACK-ONLY company ${co.id} ${co.name}: FAILED — ${(e as Error)?.message ?? e} — skipping`);
        delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
        continue;
      }
    }

    // ── top-level summary (excludes skipped ids; they are never in perCompany) ──
    const totDiffered = perCompany.reduce((s, c) => s + c.packsDifferedCount, 0);
    const totMeasures = perCompany.reduce((s, c) => s + c.measuresTotal, 0);
    const meanOffPrimary = perCompany.length ? perCompany.reduce((s, c) => s + c.offPrimaryDisclosureShare, 0) / perCompany.length : 0;
    const meanOnPrimary = perCompany.length ? perCompany.reduce((s, c) => s + c.onPrimaryDisclosureShare, 0) / perCompany.length : 0;
    const michelin = perCompany.find((c) => c.companyId === MICHELIN_ID);
    const hanmi = perCompany.find((c) => c.companyId === HANMI_ID);
    const summary = {
      mode: "pack-only",
      docCapChars: DOC_CAP_CHARS,
      companies: perCompany.length,
      skippedIds: [...PACK_ONLY_SKIP_IDS],
      forcedIds: [...PACK_ONLY_FORCE_IDS],
      overallPackDiffShare: totMeasures ? totDiffered / totMeasures : 0,
      meanOffPrimaryDisclosureShare: meanOffPrimary,
      meanOnPrimaryDisclosureShare: meanOnPrimary,
      michelinUrdByMeasureOn: michelin ? (michelin.michelinUrdByMeasureOn || {}) : null,
      hanmiDartPresentOn: hanmi ? Boolean(hanmi.hanmiDartPresentOn) : null,
      peakRssMb: Math.round(peakRssMb),
    };

    writeFileSync(PACK_ONLY_OUT, JSON.stringify({ summary, companies: perCompany }, null, 2));
    log(`PACK-ONLY: wrote ${PACK_ONLY_OUT}`);
    log(`PACK-ONLY SUMMARY: ${JSON.stringify(summary)}`);
    delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    return; // exit before any scoring — zero LLM spend
  }

  // ── GRADED-PACKS DIAGNOSTIC (RUNS re-ranking; writes NO verdicts) ─────────────
  // Runs the FULL pack build + LLM rescore (re-ranking) pass with the profile ON for
  // each checkpoint company (analyzeCompanyMeasures with gradedPacksOnly:true), then
  // STOPS before any per-measure verdict scoring. Reports, per company/measure, the
  // graded (re-ranked) pack and whether the Michelin URD reached the graded G1/A5/L3
  // packs. Mirrors VALIDATE_ONLY / PACK_ONLY: returns BEFORE the verdict-scoring loop,
  // so zero verdict-scoring budget is spent. Read-only w.r.t. analysis_results.
  if (GRADED_PACKS) {
    // A graded pack entry as returned by analyzer gradedPacksOnly mode.
    type GradedPack = {
      measureId: string; category?: string; fingerprint?: string;
      textLen?: number; chunkCount?: number; includedDocUrls?: string[];
    };
    // Michelin URD match on an INCLUDED doc url (doc 3581746 / substring
    // "michelin-deu-2019-en"; also any registration-document url).
    const isUrdUrl = (u: string): boolean => {
      const s = (u || "").toLowerCase();
      return s.includes("michelin-deu-2019-en") || /registration[\s_-]*document/i.test(s);
    };

    // Universe: checkpoint done ∪ FORCE_IDS, minus SKIP_IDS, resolved to anchor batch.
    const wantIds = new Set<number>([...done, ...GRADED_PACKS_FORCE_IDS].filter((id) => !GRADED_PACKS_SKIP_IDS.has(id)));
    const targets = companyRows.filter((c) => wantIds.has(c.id));
    const foundIds = new Set(targets.map((c) => c.id));
    const missingWanted = [...wantIds].filter((id) => !foundIds.has(id));
    if (missingWanted.length) log(`GRADED-PACKS WARN: wanted ids not in universe (no anchor batch) — skipping: ${missingWanted.join(",")}`);
    log(`GRADED-PACKS: cap=${DOC_CAP_CHARS} companies=${targets.length} (skip ${[...GRADED_PACKS_SKIP_IDS].join(",")}; force ${[...GRADED_PACKS_FORCE_IDS].join(",")})`);

    const MICHELIN_ID = 145;
    const URD_MEASURES = ["G1", "A5", "L3"];
    const perCompany: any[] = [];
    let peakRssMb = 0;

    // Run gradedPacksOnly (build + re-rank, NO verdict scoring) with profile ON so the
    // re-ranking fix is active and gradedIncludedDocUrls is populated.
    const buildGradedPacks = async (companyId: number, companyName: string, docs: Awaited<ReturnType<typeof loadFrozenDocs>>): Promise<Map<string, GradedPack>> => {
      process.env.RETRIEVAL_PRIMARY_DISCLOSURE = "1"; // re-ranking requires the profile ON
      const res = (await analyzeCompanyMeasures({
        workspaceId: WORKSPACE_ID, companyName, companyId,
        documentTexts: docs.texts, documentUrls: docs.urls, documentTitles: docs.titles, documentIds: docs.docIds,
        framework: framework as any, measures: measures as any,
        gradedPacksOnly: true, freshScoring: true, skipFetch: true,
      } as any)) as any;
      const m = new Map<string, GradedPack>();
      for (const p of (res?.packs || []) as GradedPack[]) m.set(p.measureId, p);
      return m;
    };

    for (const co of targets) {
      try {
        const docs = await loadFrozenDocs(co.id, co.batchId);
        if (!docs.texts.length) { log(`GRADED-PACKS company ${co.id} ${co.name}: no frozen docs (anchor batch ${co.batchId}) — skipping`); continue; }
        log(`GRADED-PACKS company ${co.id} ${co.name}: corpusSource=${docs.corpusSource} docs=${docs.docIds.length} (anchor batch ${co.batchId})`);

        const gradedPacks = await buildGradedPacks(co.id, co.name, docs);
        delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;

        const rss = process.memoryUsage().rss / (1024 * 1024);
        if (rss > peakRssMb) peakRssMb = rss;

        const perMeasure: any[] = [];
        const michelinUrdByMeasure: Record<string, boolean> = {};
        for (const mid of [...gradedPacks.keys()].sort()) {
          const gp = gradedPacks.get(mid)!;
          const included = Array.isArray(gp.includedDocUrls) ? gp.includedDocUrls : [];
          const urdPresent = included.some(isUrdUrl);
          if (co.id === MICHELIN_ID && URD_MEASURES.includes(mid)) {
            michelinUrdByMeasure[mid] = urdPresent;
          }
          perMeasure.push({
            measureId: mid, category: gp.category,
            fingerprint: gp.fingerprint ?? null,
            textLen: gp.textLen ?? 0, chunkCount: gp.chunkCount ?? 0,
            includedDocCount: included.length,
            urdPresent,
            includedDocUrls: included,
          });
        }

        perCompany.push({
          companyId: co.id, companyName: co.name,
          corpusSource: docs.corpusSource, corpusDocCount: docs.docIds.length, anchorBatchId: co.batchId,
          measuresTotal: perMeasure.length,
          ...(co.id === MICHELIN_ID ? { michelinUrdByMeasure } : {}),
          perMeasure,
        });
        log(`GRADED-PACKS done ${co.id} ${co.name}: ${perMeasure.length} graded packs${co.id === MICHELIN_ID ? ` michelinUrd=${JSON.stringify(michelinUrdByMeasure)}` : ""}`);
      } catch (e) {
        log(`GRADED-PACKS company ${co.id} ${co.name}: FAILED — ${(e as Error)?.message ?? e} — skipping`);
        delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
        continue;
      }
    }

    const michelin = perCompany.find((c) => c.companyId === MICHELIN_ID);
    const summary = {
      mode: "graded-packs",
      docCapChars: DOC_CAP_CHARS,
      companies: perCompany.length,
      skippedIds: [...GRADED_PACKS_SKIP_IDS],
      forcedIds: [...GRADED_PACKS_FORCE_IDS],
      runTag: LLM_USAGE_TAG,
      michelinUrdByMeasure: michelin ? (michelin.michelinUrdByMeasure || {}) : null,
      peakRssMb: Math.round(peakRssMb),
    };

    writeFileSync(GRADED_PACKS_OUT, JSON.stringify({ summary, companies: perCompany }, null, 2));
    log(`GRADED-PACKS: wrote ${GRADED_PACKS_OUT}`);
    log(`GRADED-PACKS SUMMARY: ${JSON.stringify(summary)}`);
    delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
    return; // exit before any VERDICT scoring — zero verdict-scoring budget
  }

  // Conservative per-company cost projection: measures × providers × (inputTok+outputTok).
  // `passes` = number of scoring passes for this company (2 = OFF+ON, 3 = +noise arm).
  function projectCompanyCostUsd(totalCorpusChars: number, passes: number): number {
    // input ≈ evidence pack budget per measure (bounded by EVIDENCE_MAX_CHARS≈45k);
    // use the lesser of the corpus and the pack budget as an upper bound per measure.
    const perMeasureInputChars = Math.min(totalCorpusChars, 45000);
    const inTok = estTokensFromChars(perMeasureInputChars);
    const perCall = (inTok / 1_000_000) * inPerM + (OUTPUT_TOKENS_PER_CALL / 1_000_000) * outPerM;
    // each pass: measures × providers scoring calls.
    return perCall * measures.length * SCORING_PROVIDERS.length * passes;
  }

  // Deterministic noise-arm subset: the first NOISE_ARM_SIZE companies by id.
  const noiseIds = new Set(companyRows.slice(0, NOISE_ARM_SIZE).map((c) => c.id));
  log(`noise arm: OFF-again on ${noiseIds.size} companies (ids ${[...noiseIds].join(",") || "none"})`);

  let cumulativeCost = results.reduce((s, r) => s + r.projectedCostUsd, 0);
  let stoppedForBudget = false;
  let processed = 0;
  // Fix #3: companies aborted for an arm because its designated provider failed
  // (after bounded retries) and fallback is disabled. Recorded & excluded rather
  // than graded by a different provider, which would break arm comparability.
  const abortedArms: Array<{ companyId: number; companyName: string; arm: string; reason: string }> = [];

  for (const co of companyRows) {
    if (done.has(co.id)) continue;
    try {
      const docs = await loadFrozenDocs(co.id, co.batchId);
      if (!docs.texts.length) { log(`company ${co.id} ${co.name}: no frozen docs (anchor batch ${co.batchId}) — skipping`); continue; }
      log(`company ${co.id} ${co.name}: corpusSource=${docs.corpusSource} docs=${docs.docIds.length} (anchor batch ${co.batchId})`);
      const corpusChars = docs.texts.reduce((s, t) => s + t.length, 0);
      const inNoiseArm = noiseIds.has(co.id);
      const passes = inNoiseArm ? 3 : 2; // OFF + ON (+ OFF-again for the noise arm)
      const projected = projectCompanyCostUsd(corpusChars, passes);
      if (cumulativeCost + projected > BUDGET_USD) {
        log(`BUDGET STOP: cumulative=$${cumulativeCost.toFixed(2)} + next=$${projected.toFixed(2)} > cap=$${BUDGET_USD}. Stopping cleanly.`);
        stoppedForBudget = true;
        break;
      }

      // Fix #3: each arm uses ONLY its designated provider (fallback disabled). If
      // the provider fails after bounded retries, scorePass throws; we record the
      // abort and skip the WHOLE company for the required (OFF/ON) arms, because a
      // pair needs both arms graded by the same provider. The noise OFF-again arm is
      // optional, so an abort there just omits the noise check for this company.
      let offRes, onRes;
      try {
        offRes = await scorePass(co.id, co.name, false, docs, "armOff", co.batchId);
      } catch (e) {
        delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
        abortedArms.push({ companyId: co.id, companyName: co.name, arm: "off", reason: (e as Error)?.message ?? String(e) });
        log(`company ${co.id} ${co.name}: ABORTED arm=off (no fallback) — ${(e as Error)?.message ?? e} — excluding company`);
        continue;
      }
      try {
        onRes = await scorePass(co.id, co.name, true, docs, "armOn", co.batchId);
      } catch (e) {
        delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
        abortedArms.push({ companyId: co.id, companyName: co.name, arm: "on", reason: (e as Error)?.message ?? String(e) });
        log(`company ${co.id} ${co.name}: ABORTED arm=on (no fallback) — ${(e as Error)?.message ?? e} — excluding company`);
        continue;
      }
      // NOISE ARM: a SECOND independent OFF pass (profile identical to the first OFF).
      let offAgainRes = null;
      if (inNoiseArm) {
        try {
          offAgainRes = await scorePass(co.id, co.name, false, docs, "armOffAgain", co.batchId);
        } catch (e) {
          abortedArms.push({ companyId: co.id, companyName: co.name, arm: "offAgain", reason: (e as Error)?.message ?? String(e) });
          log(`company ${co.id} ${co.name}: ABORTED arm=offAgain (no fallback) — ${(e as Error)?.message ?? e} — omitting noise check`);
        }
      }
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

      // NOISE: off vs off-again disagreements (scorer nondeterminism floor).
      let offAgain: MeasureVerdict[] | undefined;
      let noiseChanged: CompanyResult["noiseChanged"] | undefined;
      if (offAgainRes) {
        offAgain = flattenVerdicts(offAgainRes);
        const againById = new Map(offAgain.map((m) => [m.measureId, m]));
        noiseChanged = [];
        for (const o of off) {
          const a = againById.get(o.measureId);
          if (a && a.verdict !== o.verdict) {
            noiseChanged.push({ measureId: o.measureId, offVerdict: o.verdict, offAgainVerdict: a.verdict });
          }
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
        companyId: co.id, companyName: co.name,
        corpusSource: docs.corpusSource, corpusDocCount: docs.docIds.length, anchorBatchId: co.batchId,
        off, on, changed, recall, projectedCostUsd: projected,
        inNoiseArm, offAgain, noiseChanged,
      };
      appendFileSync(checkpointPath, JSON.stringify(result) + "\n");
      results.push(result);
      cumulativeCost += projected;
      processed++;
      log(`done ${co.id} ${co.name}: ${changed.length} verdicts changed${inNoiseArm ? `, noise ${noiseChanged?.length ?? 0}` : ""}, projected $${projected.toFixed(3)} (cum $${cumulativeCost.toFixed(2)})`);
    } catch (e) {
      log(`company ${co.id} ${co.name}: FAILED — ${(e as Error)?.message ?? e} — skipping to next company`);
      delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
      continue;
    }
  }

  // ─── write reports ─────────────────────────────────────────────────────────
  // COMPARISON INTEGRITY (s9): drop (company,measure) pairs whose OFF-arm and
  // ON-arm provider/model differ. ALL verdict-change tallies and headline effect
  // numbers below are computed ONLY over arm-matched pairs; mismatched pairs are
  // excluded and listed separately (report section + paired_compare_mismatched_pairs.csv).
  const integrity = partitionArmMatchedPairs(results);
  const matchedChanged = integrity.matchedPairs.filter((p) => p.changed);
  log(`comparison integrity: arm-matched pairs=${integrity.matchedDenominator}, dropped (arm-mismatched) pairs=${integrity.droppedCount}`);

  // Aggregate: verdicts changed by measure — ARM-MATCHED PAIRS ONLY.
  const changedByMeasure = new Map<string, number>();
  for (const p of matchedChanged) changedByMeasure.set(p.measureId, (changedByMeasure.get(p.measureId) || 0) + 1);
  // Arm-matched denominator per measure (pairs kept for that measure).
  const matchedByMeasure = new Map<string, number>();
  for (const p of integrity.matchedPairs) matchedByMeasure.set(p.measureId, (matchedByMeasure.get(p.measureId) || 0) + 1);

  // NOISE ARM aggregate: per-measure off-vs-off-again disagreement (scorer noise).
  const noiseResults = results.filter((r) => r.inNoiseArm && r.offAgain);
  const noiseCompanies = noiseResults.length;
  const noiseByMeasure = new Map<string, number>();
  for (const r of noiseResults) for (const c of r.noiseChanged || []) noiseByMeasure.set(c.measureId, (noiseByMeasure.get(c.measureId) || 0) + 1);

  // Per-measure rates: raw ON-vs-OFF change rate (over arm-matched pairs for that
  // measure), noise (off-vs-off-again) rate, and the NET (raw − noise) change rate.
  const measureIds = measures.map((m: any) => m.measureId as string);
  const perMeasure = measureIds.map((mid) => {
    const rawCount = changedByMeasure.get(mid) || 0;
    const matchedDen = matchedByMeasure.get(mid) || 0;
    const noiseCount = noiseByMeasure.get(mid) || 0;
    const rawRate = matchedDen ? rawCount / matchedDen : 0;
    const noiseRate = noiseCompanies ? noiseCount / noiseCompanies : 0;
    return { measureId: mid, rawCount, matchedDenominator: matchedDen, rawRate, noiseCount, noiseRate, netRate: rawRate - noiseRate };
  });
  // Overall rates over ARM-MATCHED (company,measure) cells only.
  const rawTotalChanged = integrity.changedCount;
  const noiseTotalChanged = noiseResults.reduce((s, r) => s + (r.noiseChanged?.length || 0), 0);
  const rawOverallRate = integrity.matchedDenominator ? rawTotalChanged / integrity.matchedDenominator : 0;
  const noiseOverallRate = noiseCompanies ? noiseTotalChanged / (noiseCompanies * (measureIds.length || 1)) : 0;
  const netOverallRate = rawOverallRate - noiseOverallRate;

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
    verdictCacheDisabled: true, ledgerTag: LLM_USAGE_TAG,
    // Fix #3: companies excluded because a designated provider failed and fallback
    // was disabled (EXPERIMENT_NO_FALLBACK=1). NOT graded by a substitute provider.
    noFallback: true,
    abortedArms,
    abortedArmCount: abortedArms.length,
    changedByMeasure: Object.fromEntries(changedByMeasure),
    // COMPARISON INTEGRITY (s9): headline numbers are over arm-matched pairs only.
    integrity: {
      armMatchedPairs: integrity.matchedDenominator,
      droppedMismatchedPairs: integrity.droppedCount,
      verdictsChangedMatched: integrity.changedCount,
      mismatchedPairs: integrity.mismatchedPairs,
    },
    noise: {
      noiseArmSize: NOISE_ARM_SIZE, noiseCompanies,
      noiseByMeasure: Object.fromEntries(noiseByMeasure),
      rawOverallRate, noiseOverallRate, netOverallRate,
      perMeasure,
    },
    recall: { labelledTotal, retrievedOffTotal, retrievedOnTotal },
    results,
  }, null, 2));

  // CSV — now carries each arm's provider+model and an armMatched flag. `changed`
  // is only meaningful when armMatched=1 (mismatched pairs are excluded from tallies).
  const csv = ["companyId,companyName,anchorBatchId,corpusSource,corpusDocCount,measureId,offVerdict,onVerdict,changed,offProvider,offModel,onProvider,onModel,armMatched"];
  for (const r of results) {
    const onById = new Map(r.on.map((m) => [m.measureId, m]));
    for (const o of r.off) {
      const n = onById.get(o.measureId);
      const offProvider = normProvider(o.provider), offModel = normProvider(o.model);
      const onProvider = normProvider(n?.provider), onModel = normProvider(n?.model);
      const armMatched = n && offProvider === onProvider && offModel === onModel ? "1" : "0";
      const changed = n && armMatched === "1" && n.verdict !== o.verdict ? "1" : "0";
      csv.push(`${r.companyId},${JSON.stringify(r.companyName)},${r.anchorBatchId ?? ""},${r.corpusSource ?? ""},${r.corpusDocCount ?? ""},${o.measureId},${o.verdict},${n?.verdict ?? ""},${changed},${offProvider},${offModel},${onProvider},${onModel},${armMatched}`);
    }
  }
  writeFileSync(join(OUT_DIR, "paired_compare.csv"), csv.join("\n"));

  // Machine-readable list of DROPPED (arm-mismatched) pairs (s9 comparison integrity).
  const mmCsv = ["companyId,companyName,measureId,offProvider,offModel,onProvider,onModel"];
  for (const p of integrity.mismatchedPairs) {
    mmCsv.push(`${p.companyId},${JSON.stringify(p.companyName ?? "")},${p.measureId},${p.offProvider},${p.offModel},${p.onProvider},${p.onModel}`);
  }
  writeFileSync(join(OUT_DIR, "paired_compare_mismatched_pairs.csv"), mmCsv.join("\n"));
  log(`WROTE paired_compare_mismatched_pairs.csv (${integrity.mismatchedPairs.length} dropped pairs)`);

  // Markdown report. The changed-verdicts SAMPLE and tallies use ARM-MATCHED pairs
  // only; mismatched pairs are listed in their own section (i-b).
  const mismatchedKeys = new Set(integrity.mismatchedPairs.map((p) => `${p.companyId}|${p.measureId}`));
  const allChanged = results.flatMap((r) =>
    r.changed
      .filter((c) => !mismatchedKeys.has(`${r.companyId}|${c.measureId}`))
      .map((c) => ({ ...c, companyId: r.companyId, companyName: r.companyName })),
  );
  const md: string[] = [];
  md.push(`# RETRIEVAL_PRIMARY_DISCLOSURE paired comparison — framework ${FRAMEWORK_ID}`);
  md.push("");
  md.push(`- companies scored: **${results.length}**${stoppedForBudget ? " (stopped early for budget)" : ""}`);
  md.push(`- projected cost: **$${cumulativeCost.toFixed(2)}** of $${BUDGET_USD} cap (model ${PRICING_MODEL}, providers ${SCORING_PROVIDERS.join("/")})`);
  md.push(`- **arm-matched (company,measure) pairs (denominator): ${integrity.matchedDenominator}**`);
  md.push(`- **dropped arm-mismatched pairs: ${integrity.droppedCount}**`);
  md.push(`- total verdicts changed (arm-matched only): **${integrity.changedCount}**`);
  md.push("");
  md.push("## (i) Verdicts changed by measure (off → on) — arm-matched pairs only");
  md.push("");
  md.push("| measureId | companies changed | arm-matched denominator |");
  md.push("|---|---|---|");
  for (const [m, n] of [...changedByMeasure.entries()].sort((a, b) => b[1] - a[1])) md.push(`| ${m} | ${n} | ${matchedByMeasure.get(m) || 0} |`);
  md.push("");
  md.push("## (i-b) Dropped pairs — OFF/ON arms used a different provider or model");
  md.push("");
  md.push(`Comparison integrity: a (company,measure) pair is EXCLUDED from every tally above when its OFF-arm provider+model differs from its ON-arm provider+model (e.g. a mid-run fallback graded one arm on a different provider). **${integrity.droppedCount}** pair(s) dropped; full machine-readable list in \`paired_compare_mismatched_pairs.csv\`.`);
  md.push("");
  if (integrity.mismatchedPairs.length) {
    md.push("| companyId | company | measureId | offProvider | offModel | onProvider | onModel |");
    md.push("|---|---|---|---|---|---|---|");
    for (const p of integrity.mismatchedPairs.slice(0, 200)) {
      md.push(`| ${p.companyId} | ${p.companyName ?? ""} | ${p.measureId} | ${p.offProvider} | ${p.offModel} | ${p.onProvider} | ${p.onModel} |`);
    }
    if (integrity.mismatchedPairs.length > 200) md.push(`| … | _${integrity.mismatchedPairs.length - 200} more in CSV_ | | | | | |`);
  } else {
    md.push("_No arm-mismatched pairs — every graded (company,measure) used the same provider+model in both arms._");
  }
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
  md.push("## (iii-b) Corpus fidelity (source of each company's frozen fed set)");
  md.push("");
  const bySource = new Map<string, number>();
  for (const r of results) bySource.set(r.corpusSource || "unknown", (bySource.get(r.corpusSource || "unknown") || 0) + 1);
  md.push("| corpus source | companies |");
  md.push("|---|---|");
  for (const [s, n] of [...bySource.entries()].sort((a, b) => b[1] - a[1])) md.push(`| ${s} | ${n} |`);
  const degraded = results.filter((r) => r.corpusSource === "accepted_fallback");
  if (degraded.length) {
    md.push("");
    md.push(`> ⚠️ **${degraded.length} companies ran on DEGRADED first-party-only corpora** (accepted_fallback): ${degraded.map((r) => `${r.companyName} (${r.companyId})`).join(", ")}`);
  }
  md.push("");
  md.push("| companyId | company | anchor batch | corpus source | docs |");
  md.push("|---|---|---|---|---|");
  for (const r of results) md.push(`| ${r.companyId} | ${r.companyName} | ${r.anchorBatchId ?? ""} | ${r.corpusSource ?? ""} | ${r.corpusDocCount ?? ""} |`);
  md.push("");
  md.push("## (iv) Sample of up to 20 changed verdicts with driving passages");
  md.push("");
  for (const c of allChanged.slice(0, 20)) {
    md.push(`- **${c.companyName}** / \`${c.measureId}\`: ${c.offVerdict} → ${c.onVerdict}`);
    if (c.onPassage) md.push(`  - passage (ON): ${c.onPassage.replace(/\n/g, " ")}`);
  }
  md.push("");
  md.push("## (v) Noise arm & net-of-noise change rate");
  md.push("");
  md.push(`- verdict cache: **DISABLED** in every arm (VERDICT_CACHE_ENABLED=0); cost-ledger base tag: \`${LLM_USAGE_TAG}\` (per-arm tags: \`${LLM_USAGE_TAG}:armOff\` / \`:armOn\` / \`:armOffAgain\`)`);
  md.push(`- provider fallback: **DISABLED** (EXPERIMENT_NO_FALLBACK=1); each arm graded only by its designated provider. Companies aborted on provider failure (excluded, not graded by a substitute): **${abortedArms.length}**${abortedArms.length ? ` — ${abortedArms.map((a) => `${a.companyId}/${a.arm}`).join(", ")}` : ""}`);
  md.push(`- noise arm: profile OFF run a SECOND time on **${noiseCompanies}** companies (first ${NOISE_ARM_SIZE} by id) to measure scorer nondeterminism.`);
  md.push("");
  md.push(`- **raw** ON-vs-OFF change rate (per cell): **${(rawOverallRate * 100).toFixed(2)}%**`);
  md.push(`- **noise** OFF-vs-OFF-again change rate (per cell): **${(noiseOverallRate * 100).toFixed(2)}%**`);
  md.push(`- **net** change rate (raw − noise): **${(netOverallRate * 100).toFixed(2)}%**`);
  md.push("");
  md.push("| measureId | raw changed | raw rate | noise rate | **net rate** |");
  md.push("|---|---|---|---|---|");
  for (const pm of perMeasure) {
    md.push(`| ${pm.measureId} | ${pm.rawCount} | ${(pm.rawRate * 100).toFixed(1)}% | ${(pm.noiseRate * 100).toFixed(1)}% | **${(pm.netRate * 100).toFixed(1)}%** |`);
  }
  writeFileSync(join(OUT_DIR, "paired_compare.md"), md.join("\n"));

  log(`WROTE reports to ${OUT_DIR} (json/csv/md). processed ${processed} new, ${results.length} total, cum $${cumulativeCost.toFixed(2)}${stoppedForBudget ? " — STOPPED for budget" : ""}.`);
  // Never leaves the profile flag set.
  delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;
}

// Only run the harness when invoked directly (not when imported by a unit test,
// which imports the pure helpers e.g. partitionArmMatchedPairs). Standard ESM
// main-detection: compare this module's URL to the entrypoint.
const isDirectRun = (() => {
  try { return import.meta.url === pathToFileURL(process.argv[1] || "").href; }
  catch { return false; }
})();
if (isDirectRun) {
  main().then(
    () => { setTimeout(() => process.exit(0), 50).unref(); },
    (e) => { console.error("FATAL", e); process.exit(1); },
  );
}
