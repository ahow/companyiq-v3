/**
 * grader_paired_compare.ts — GRADER (secondary-provider) paired comparison.
 *
 * SCORE-ONLY, FROZEN-DOCUMENT re-run that scores each company's measures TWICE —
 * once with the production grader cascade (arm A: secondary = glm-4.6-zai) and once
 * with a DeepSeek-only secondary (arm B: secondary = deepseek). Primary (deepseek)
 * and arbiter (gpt5-arbiter) are IDENTICAL across both arms, so the ONLY difference
 * is the cascade secondary grader. It NEVER re-discovers or re-fetches: it loads the
 * frozen fed corpus from the DB and feeds it to the real scoring entry point
 * (analyzeCompanyMeasures), exactly the pack the grader sees in production.
 *
 * Modeled on retrieval_paired_compare.ts (#82). Reuses the same hard-safety contract:
 *   • SHADOW OUTPUTS ONLY — SELECT reads + file writes under OUT_DIR; the hard
 *     write-guard (installWriteGuard) aborts on any verdict/result table write.
 *   • VERDICT CACHE OFF for every arm (VERDICT_CACHE_ENABLED=0 + freshScoring:true).
 *   • EXPERIMENT_NO_FALLBACK=1 + SCORING_PROVIDER_PINNED=1 — each arm is graded ONLY
 *     by its designated providers; a stage that cannot be graded by its pinned
 *     provider THROWS (no silent openrouter fallback), and the company is dropped for
 *     that arm rather than contaminated by an off-list provider.
 *   • RETRIEVAL AT PRODUCTION DEFAULTS — RETRIEVAL_PRIMARY_DISCLOSURE is left UNSET
 *     so both arms retrieve the identical production pack; the grader is the only var.
 *   • OFF-LIST DROP — if any measure's _cascade.providers contains a provider not on
 *     the arm's allow-list, the whole company is dropped (integrity control §4.2).
 *   • PACK REUSE — the frozen corpus is loaded ONCE per company and the identical
 *     docs object is fed to both arms; a packsOnly fingerprint is recorded so the two
 *     arms are provably scoring the same evidence pack.
 *   • PER-ARM run_tag — "<base>:armA"/":armB" (and ":armA2"/":armB2" for the noise
 *     arm) so paid_call_events spend/call-counts are reconcilable per arm.
 *   • ALTERNATING arm order — A-first on even company index, B-first on odd, so
 *     ordering effects cannot bias one arm.
 *
 * ── ARMS (grader doc §3) ──────────────────────────────────────────────────────
 *   arm A: primary=deepseek  secondary=glm-4.6-zai  arbiter=gpt5-arbiter  (= prod)
 *   arm B: primary=deepseek  secondary=deepseek     arbiter=gpt5-arbiter
 *   Only `secondary` differs; set per-arm via CASCADE_SECONDARY in scorePass. The
 *   primary + arbiter defaults already resolve to deepseek / gpt5-arbiter (cascade v2
 *   default), so no override is needed for them.
 *
 * ── MODES ─────────────────────────────────────────────────────────────────────
 *   GRADER_VALIDATE_ONLY=1   resolve universe + corpus, print, exit (NO budget).
 *   GRADER_CONFIG_CHECK=1    run BOTH arms on GRADER_LIMIT companies (default 1) and
 *                            print the raw _cascade.providers / _gradedBy per arm —
 *                            the 1-company configuration check (negligible cost).
 *   full run (default)       REFUSES to start unless GRADER_RUN_CONFIRM=1, because the
 *                            paid Step 1 batch is gated on owner approval. This guard
 *                            is deliberate — the harness never launches the full paid
 *                            run by accident.
 *
 * ── INVOCATION (config check — the only permitted paid activity) ──────────────
 *   DATABASE_URL=postgres://…            # the scoring DB (frozen corpus lives here)
 *   AI_PROVIDER_MODE=live                 # real scoring
 *   GRADER_WORKSPACE_ID=3                  # workspace that owns the batch
 *   GRADER_FRAMEWORK_ID=26                 # framework (21 or 26)
 *   GRADER_CONFIG_CHECK=1 GRADER_LIMIT=1   # one company per arm
 *     npx tsx server/scripts/grader_paired_compare.ts
 *
 * NOTE: not run in the PR environment (no Postgres / no LLM there). This is the
 * ready-to-run harness the team executes in a scoring runtime.
 */

import { writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { createHash } from "crypto";
import { pathToFileURL } from "url";

// ─── config from env ──────────────────────────────────────────────────────────
const FRAMEWORK_ID = parseInt(process.env.GRADER_FRAMEWORK_ID || "26", 10);
const WORKSPACE_ID = parseInt(process.env.GRADER_WORKSPACE_ID || "0", 10);
const BATCH_ID = process.env.GRADER_BATCH_ID ? parseInt(process.env.GRADER_BATCH_ID, 10) : null;
const OUT_DIR = process.env.GRADER_OUT_DIR || "/home/ubuntu/ciq_rerun";
const DOC_CAP_CHARS = parseInt(process.env.GRADER_DOC_CAP_CHARS || "500000", 10);
const COMPLETED_WINDOW_DAYS = parseInt(process.env.GRADER_COMPLETED_WINDOW_DAYS || "30", 10);
// Noise arm: re-run the SAME arm config a second time on the first N companies to
// measure scorer nondeterminism (tags ":armA2"/":armB2"). Default 10; 0 disables.
const NOISE_ARM_SIZE = Math.max(0, parseInt(process.env.GRADER_NOISE_ARM_SIZE || "10", 10));
const LLM_USAGE_TAG = process.env.LLM_USAGE_TAG || "experiment:grader_paired_compare";

const VALIDATE_ONLY = process.env.GRADER_VALIDATE_ONLY === "1";
const CONFIG_CHECK = process.env.GRADER_CONFIG_CHECK === "1";
// How many companies to run in config-check mode (default 1 — the owner-requested
// 1-company configuration check). Ignored outside config-check mode.
const LIMIT = Math.max(1, parseInt(process.env.GRADER_LIMIT || "1", 10));
// Hard launch-guard for the FULL paid run — must be explicitly confirmed.
const RUN_CONFIRM = process.env.GRADER_RUN_CONFIRM === "1";
const OUT_JSON = process.env.GRADER_OUT_JSON || join(OUT_DIR, "grader_paired_compare.json");

// ─── per-arm grader configuration ─────────────────────────────────────────────
// Only `secondary` differs between arms; primary + arbiter are identical (= prod
// cascade-v2 defaults). `allow` is the off-list drop allow-set for the arm.
type ArmSpec = { label: string; primary: string; secondary: string; arbiter: string; allow: Set<string> };
const ARM_A: ArmSpec = {
  label: "armA",
  primary: process.env.GRADER_A_PRIMARY || "deepseek",
  secondary: process.env.GRADER_A_SECONDARY || "glm-4.6-zai",
  arbiter: process.env.GRADER_A_ARBITER || "gpt5-arbiter",
  allow: new Set(["deepseek", "glm-4.6-zai", "gpt5-arbiter"]),
};
const ARM_B: ArmSpec = {
  label: "armB",
  primary: process.env.GRADER_B_PRIMARY || "deepseek",
  secondary: process.env.GRADER_B_SECONDARY || "deepseek",
  arbiter: process.env.GRADER_B_ARBITER || "gpt5-arbiter",
  allow: new Set(["deepseek", "gpt5-arbiter"]),
};

type CorpusSource = "batch_corpus" | "corpusHash" | "sourceDocuments" | "accepted_fallback";

// Per-measure verdict for one arm, carrying the ACTUAL answering provider(s).
type MeasureVerdict = {
  measureId: string;
  verdict: string;
  score: number;
  gradedBy?: string;
  cascadeStage?: string;
  cascadeProviders?: string[];
};

function log(...a: unknown[]) { console.log("[grader-compare]", ...a); }

// ─── pure helpers (exported for testing) ──────────────────────────────────────

// Normalise a provider tag: blank/undefined → "unknown". Mirrors the retrieval
// harness' normProvider so checkpoints and off-list checks never crash.
export function normProvider(v: string | undefined | null): string {
  const s = (v ?? "").trim();
  return s ? s : "unknown";
}

// Per-arm cost-ledger run_tag ("<base>:armA" / ":armB" / ":armA2" / ":armB2").
// Pure + exported for testing.
export function armRunTag(base: string, armLabel: string): string {
  return `${base}:${armLabel}`;
}

// Fail fast on a bad company id so no paid call is emitted with company_id=NULL/0.
export function assertValidCompanyId(id: number | null | undefined): number {
  if (id === null || id === undefined || !Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
    throw new Error(
      `[grader-compare] refusing to score with invalid company_id=${id === null ? "null" : id === undefined ? "undefined" : id}; ` +
      `paid_call_events.company_id would be NULL/0. Fix company selection before running.`,
    );
  }
  return id;
}

// Expand a _cascade.providers entry into its atomic provider names: a compound tag
// such as "deepseek+glm-4.6-zai(3-way)" or "gpt5-arbiter(arbiter→deepseek)" splits on
// "+" and any role annotation in parentheses is stripped. Blank → [].
export function expandProviderTag(tag: string | undefined | null): string[] {
  const s = normProvider(tag);
  if (s === "unknown") return [];
  return s
    .split("+")
    .map((p) => p.replace(/\(.*?\)/g, "").trim())
    .filter(Boolean)
    .map((p) => normProvider(p));
}

// Collect every atomic provider that actually answered across a company's measures.
export function collectProviders(measures: MeasureVerdict[]): string[] {
  const out = new Set<string>();
  for (const m of measures) {
    for (const p of (m.cascadeProviders || [])) for (const a of expandProviderTag(p)) out.add(a);
    for (const a of expandProviderTag(m.gradedBy)) out.add(a);
  }
  return [...out].sort();
}

// Off-list providers = atomic answering providers for this company NOT on the arm's
// allow-set. A non-empty result means the company must be dropped for that arm.
export function offListProviders(measures: MeasureVerdict[], allow: Set<string>): string[] {
  return collectProviders(measures).filter((p) => p !== "unknown" && !allow.has(p));
}

// Stable fingerprint of a frozen corpus (doc ids + per-doc body length), so the two
// arms can be proven to have scored the identical evidence pack.
export function corpusFingerprint(docIds: number[], texts: string[]): string {
  const h = createHash("sha256");
  for (let i = 0; i < docIds.length; i++) h.update(`${docIds[i]}:${(texts[i] || "").length}|`);
  return h.digest("hex").slice(0, 16);
}

// Shape of an "aborted" company report entry: a per-company scoring error
// (CascadeStageTimeoutError or any other throw) is recorded as an aborted entry so
// the company is visible in the report and the run continues to the next company.
export type AbortedEntry = {
  companyId: number;
  companyName: string;
  anchorBatchId: number;
  aborted: true;
  abortReason: string;
  abortKind: string;
};

// Build an aborted report entry from a company + the thrown error. Pure + exported
// for testing. abortReason is the error message (falling back to String(err));
// abortKind is the error's `name` (e.g. "StageTimeoutError" for a cascade stage
// timeout), falling back to "Error".
export function buildAbortedEntry(
  co: { id: number; name: string; batchId: number },
  e: unknown,
): AbortedEntry {
  const err = e as { message?: unknown; name?: unknown } | null | undefined;
  return {
    companyId: co.id,
    companyName: co.name,
    anchorBatchId: co.batchId,
    aborted: true,
    abortReason: String(err?.message ?? e),
    abortKind: (typeof err?.name === "string" && err.name) ? err.name : "Error",
  };
}

// ──────────────────────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.DATABASE_URL) { console.error("DATABASE_URL required"); process.exit(1); }
  if (!WORKSPACE_ID) { console.error("GRADER_WORKSPACE_ID required"); process.exit(1); }
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  // ── FAIL-FAST: refuse to score under mock-provider mode (would record garbage). ─
  if (!VALIDATE_ONLY) {
    const { providerMockModeEnabled } = await import("../lib/ai-providers.js");
    if (providerMockModeEnabled()) {
      console.error(
        "[grader-compare] FATAL: mock-provider mode is ACTIVE " +
        `(AI_PROVIDER_MODE=${JSON.stringify(process.env.AI_PROVIDER_MODE)} ` +
        `LLM_MOCK=${JSON.stringify(process.env.LLM_MOCK)} ` +
        `MOCK_PROVIDERS=${JSON.stringify(process.env.MOCK_PROVIDERS)}). ` +
        "Every provider would be a non-scoring mock — refusing to run. " +
        "Relaunch with LLM_MOCK=0 MOCK_PROVIDERS=0 AI_PROVIDER_MODE=live.",
      );
      process.exit(3);
    }
  }

  // ── HARD LAUNCH-GUARD: the full paid run is gated on owner approval. ───────────
  if (!VALIDATE_ONLY && !CONFIG_CHECK && !RUN_CONFIRM) {
    console.error(
      "[grader-compare] FATAL: the full paid grader comparison is gated on owner approval. " +
      "Run the free Step 0 analysis + the 1-company config check (GRADER_CONFIG_CHECK=1) FIRST, " +
      "report the config-check result, and only then relaunch with GRADER_RUN_CONFIRM=1.",
    );
    process.exit(4);
  }

  // ── SAFETY ENV for every arm ──────────────────────────────────────────────────
  // Verdict cache off (reads AND writes); experiment ledger tag; grader fallback OFF
  // + provider pinned so each arm is graded ONLY by its designated providers.
  process.env.VERDICT_CACHE_ENABLED = "0";
  process.env.LLM_USAGE_TAG = LLM_USAGE_TAG;
  process.env.EXPERIMENT_NO_FALLBACK = "1";
  process.env.SCORING_PROVIDER_PINNED = "1";
  if (!process.env.SCORING_PROVIDER_RETRIES) process.env.SCORING_PROVIDER_RETRIES = "3";
  // Retrieval at PRODUCTION defaults — the grader is the only variable between arms.
  delete process.env.RETRIEVAL_PRIMARY_DISCLOSURE;

  const { db, pool } = await import("../db.js");
  const { sql } = await import("drizzle-orm");

  // Hard write-guard: abort on any INSERT/UPDATE/DELETE to a protected result table.
  const { installWriteGuard } = await import("../lib/paired-compare-write-guard.js");
  installWriteGuard(pool);
  log(`verdict cache DISABLED; EXPERIMENT_NO_FALLBACK=1 SCORING_PROVIDER_PINNED=1; write-guard ARMED; ledger tag="${LLM_USAGE_TAG}"`);

  const { analyzeCompanyMeasures, CascadeStageTimeoutError } = await import("../lib/analyzer.js");
  const storage = await import("../storage.js");
  const { runWithLlmContext } = await import("../lib/llm-usage.js");
  const { runWithDiagContext } = await import("../lib/diag-context.js");

  // Framework + measures.
  const framework = await storage.getFrameworkById(FRAMEWORK_ID, WORKSPACE_ID);
  if (!framework) { console.error(`framework ${FRAMEWORK_ID} not found`); process.exit(1); }
  const measures = await storage.getFrameworkMeasures(FRAMEWORK_ID);
  if (!measures.length) { console.error(`framework ${FRAMEWORK_ID} has no measures`); process.exit(1); }

  // ── COMPANY UNIVERSE (identical logic to retrieval_paired_compare.ts) ──────────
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
        SELECT br.id AS batch_id, br.completed_at
        FROM batch_runs br
        WHERE br.framework_id = ${FRAMEWORK_ID}
          AND br.completed_at IS NOT NULL
          AND br.completed_at > now() - (${COMPLETED_WINDOW_DAYS} || ' days')::interval
      ),
      anchor AS (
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
  log(`framework=${FRAMEWORK_ID} companies=${companyRows.length} anchorBatches=${distinctAnchorBatches.size} measures=${measures.length} armA.secondary=${ARM_A.secondary} armB.secondary=${ARM_B.secondary}`);

  // ── loadFrozenDocs (identical resolution order to retrieval_paired_compare.ts) ──
  async function loadFrozenDocs(
    companyId: number,
    batchId: number,
  ): Promise<{ texts: string[]; urls: string[]; titles: string[]; docIds: number[]; corpusSource: CorpusSource; corpusDocCount: number }> {
    let ids: number[] = [];
    let corpusSource: CorpusSource = "batch_corpus";

    const bc = await db.execute(sql`
      SELECT document_id FROM batch_corpus
      WHERE batch_id = ${batchId} AND company_id = ${companyId}
      ORDER BY document_id ASC`);
    ids = (bc.rows as any[]).map((r) => Number(r.document_id)).filter((n) => Number.isFinite(n));
    if (ids.length) {
      corpusSource = "batch_corpus";
    } else {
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
          const hashIds = ch.split(",").map((s: string) => parseInt(s.trim(), 10)).filter((n: number) => Number.isFinite(n));
          if (hashIds.length) {
            ids = hashIds;
            corpusSource = "corpusHash";
          } else if (Array.isArray(detail?.sourceDocuments) && detail.sourceDocuments.length) {
            const srcUrls = detail.sourceDocuments.map((d: any) => String(d?.url || "")).filter(Boolean);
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

    if (!ids.length) {
      const contentMap = await storage.getAcceptedDocContentMap(companyId, DOC_CAP_CHARS);
      ids = [...contentMap.keys()];
      corpusSource = "accepted_fallback";
      log(`WARNING: company ${companyId} on FIRST-PARTY-ONLY accepted docs (DEGRADED fidelity) — no batch_corpus / corpusHash / sourceDocuments for anchor batch ${batchId}.`);
    }

    const texts: string[] = [], urls: string[] = [], titles: string[] = [], docIds: number[] = [];
    if (!ids.length) return { texts, urls, titles, docIds, corpusSource, corpusDocCount: 0 };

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
      if (!body || body.length <= 50) continue;
      texts.push(body);
      urls.push(r?.url || "");
      titles.push(r?.title || "");
      docIds.push(id);
    }
    return { texts, urls, titles, docIds, corpusSource, corpusDocCount: docIds.length };
  }

  // ── VALIDATE-ONLY (NO budget): print universe + corpus shapes, then exit. ──────
  if (VALIDATE_ONLY) {
    log(`VALIDATE-ONLY: universe companies=${companyRows.length}, distinct anchor batches=${distinctAnchorBatches.size}`);
    for (const co of companyRows.slice(0, 20)) {
      const docs = await loadFrozenDocs(co.id, co.batchId);
      log(`  company id=${co.id} name="${co.name}" anchorBatch=${co.batchId} corpusSource=${docs.corpusSource} docCount=${docs.docIds.length} fp=${corpusFingerprint(docs.docIds, docs.texts)}`);
    }
    return;
  }

  // Flatten the analyzer result into per-measure verdicts carrying the ACTUAL
  // answering provider(s) (_gradedBy + _cascade.{stage,providers}).
  const flatten = (res: Awaited<ReturnType<typeof analyzeCompanyMeasures>>): MeasureVerdict[] => {
    const out: MeasureVerdict[] = [];
    for (const cat of res.categories || []) {
      for (const m of cat.measures || []) {
        const mm = m as any;
        const cascade = mm._cascade || {};
        out.push({
          measureId: String(mm.measureId ?? mm.id ?? ""),
          verdict: String(mm.verdict ?? ""),
          score: Number(mm.score ?? 0),
          gradedBy: mm._gradedBy ? String(mm._gradedBy) : undefined,
          cascadeStage: cascade.stage ? String(cascade.stage) : undefined,
          cascadeProviders: Array.isArray(cascade.providers) ? cascade.providers.map((p: any) => String(p)) : undefined,
        });
      }
    }
    return out;
  };

  // Score ONE company with ONE arm over the (already-loaded) frozen docs. Sets the
  // arm's CASCADE_SECONDARY + per-arm run_tag, wraps the call in the attribution
  // contexts, and restores env in finally so arms never cross-contaminate.
  async function scorePass(
    companyId: number,
    companyName: string,
    docs: Awaited<ReturnType<typeof loadFrozenDocs>>,
    arm: ArmSpec,
    tagLabel: string,
    batchId: number,
  ): Promise<MeasureVerdict[]> {
    assertValidCompanyId(companyId);
    const prevSecondary = process.env.CASCADE_SECONDARY;
    const prevTag = process.env.LLM_USAGE_TAG;
    // Per-arm grader: only `secondary` differs; primary/arbiter resolve to the
    // deepseek / gpt5-arbiter defaults, identical across arms.
    process.env.CASCADE_SECONDARY = arm.secondary;
    process.env.LLM_USAGE_TAG = armRunTag(LLM_USAGE_TAG, tagLabel);
    try {
      const res = await runWithLlmContext(
        { workspaceId: WORKSPACE_ID, companyId, frameworkId: FRAMEWORK_ID, batchId, callType: "scoring" },
        () => runWithDiagContext(
          { companyId, frameworkId: FRAMEWORK_ID, batchId, stage: `grader-compare:${tagLabel}` },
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
            freshScoring: true, // bypass verdict cache
            skipFetch: true,    // frozen corpus — never re-retrieve
          }),
        ),
      );
      return flatten(res);
    } finally {
      if (prevSecondary === undefined) delete process.env.CASCADE_SECONDARY;
      else process.env.CASCADE_SECONDARY = prevSecondary;
      if (prevTag === undefined) delete process.env.LLM_USAGE_TAG;
      else process.env.LLM_USAGE_TAG = prevTag;
    }
  }

  // ── CONFIG CHECK (GRADER_LIMIT companies; the 1-company config check) ─────────
  // Runs BOTH arms on each company and records the raw _cascade.providers /
  // _gradedBy, verifying the per-arm settings override actually takes effect and no
  // off-list provider appears. Also records the frozen-pack fingerprint fed to both
  // arms (pack-reuse proof). The FULL run (default) uses the same per-company loop
  // with alternating order + drop; it is reached only with GRADER_RUN_CONFIRM=1.
  const targets = companyRows.slice(0, CONFIG_CHECK ? LIMIT : companyRows.length);
  const report: any[] = [];

  for (let i = 0; i < targets.length; i++) {
    const co = targets[i];
    // loadFrozenDocs + the no-docs skip stay OUTSIDE the try: a frozen-docs skip is a
    // "skipped" company (no report entry), NOT an "aborted" one.
    const docs = await loadFrozenDocs(co.id, co.batchId);
    if (!docs.texts.length) { log(`company ${co.id} ${co.name}: no frozen docs (anchor batch ${co.batchId}) — skipping`); continue; }
    const fp = corpusFingerprint(docs.docIds, docs.texts);
    log(`company ${co.id} ${co.name}: corpusSource=${docs.corpusSource} docs=${docs.docIds.length} fp=${fp} (anchor batch ${co.batchId})`);

    // Per-company scoring is wrapped so a CascadeStageTimeoutError (or ANY other
    // per-company scoring error) is recorded as an aborted entry and the run
    // continues to the next company — a single stuck company never kills the whole
    // run (which previously fell through to main().catch → process.exit(1), writing
    // no JSON and leaving every later company unscored).
    try {
      // Alternating order: A-first on even index, B-first on odd — so ordering cannot
      // bias one arm. The SAME frozen docs object is fed to both arms (pack reuse).
      const aFirst = (i % 2) === 0;
      const firstArm = aFirst ? ARM_A : ARM_B;
      const secondArm = aFirst ? ARM_B : ARM_A;
      // Noise arm for the first NOISE_ARM_SIZE companies (full run only): a 2nd pass of
      // each arm under ":armA2"/":armB2" tags to quantify scorer nondeterminism.
      const inNoiseArm = !CONFIG_CHECK && i < NOISE_ARM_SIZE;

      const firstTag = firstArm.label;
      const secondTag = secondArm.label;
      const firstVerdicts = await scorePass(co.id, co.name, docs, firstArm, firstTag, co.batchId);
      const secondVerdicts = await scorePass(co.id, co.name, docs, secondArm, secondTag, co.batchId);

      const armA = aFirst ? firstVerdicts : secondVerdicts;
      const armB = aFirst ? secondVerdicts : firstVerdicts;

      const offA = offListProviders(armA, ARM_A.allow);
      const offB = offListProviders(armB, ARM_B.allow);
      const dropped = offA.length > 0 || offB.length > 0;

      let noiseA2: MeasureVerdict[] | undefined, noiseB2: MeasureVerdict[] | undefined;
      if (inNoiseArm) {
        noiseA2 = await scorePass(co.id, co.name, docs, ARM_A, "armA2", co.batchId);
        noiseB2 = await scorePass(co.id, co.name, docs, ARM_B, "armB2", co.batchId);
      }

      const entry = {
        companyId: co.id,
        companyName: co.name,
        anchorBatchId: co.batchId,
        corpusSource: docs.corpusSource,
        corpusDocCount: docs.docIds.length,
        corpusFingerprint: fp,
        aFirst,
        armA: { providersSeen: collectProviders(armA), offList: offA, measures: armA },
        armB: { providersSeen: collectProviders(armB), offList: offB, measures: armB },
        dropped,
        ...(inNoiseArm ? { noiseA2, noiseB2 } : {}),
      };
      report.push(entry);

      log(`company ${co.id}: armA providers=${entry.armA.providersSeen.join(",")} (off-list ${offA.join(",") || "none"}); armB providers=${entry.armB.providersSeen.join(",")} (off-list ${offB.join(",") || "none"})${dropped ? " — DROPPED (off-list provider)" : ""}`);
    } catch (e: any) {
      // Per-company scoring error — record as aborted and continue. Handles the
      // CascadeStageTimeoutError (stage timeout) specifically, and any other throw
      // generically, so one company never aborts the whole run. This is NOT a fatal
      // setup error (those still exit via main().catch).
      const stageTimeout = e instanceof CascadeStageTimeoutError;
      const kind = e?.name || "Error";
      log(`company ${co.id} ${co.name}: ABORTED — ${kind}: ${e?.message}${stageTimeout ? " (cascade stage timeout)" : ""}`);
      report.push(buildAbortedEntry(co, e));
      continue;
    }
  }

  const abortedCount = report.filter((r) => r && r.aborted === true).length;
  writeFileSync(OUT_JSON, JSON.stringify({
    framework: FRAMEWORK_ID,
    workspace: WORKSPACE_ID,
    mode: CONFIG_CHECK ? "config-check" : "full",
    armA: { primary: ARM_A.primary, secondary: ARM_A.secondary, arbiter: ARM_A.arbiter },
    armB: { primary: ARM_B.primary, secondary: ARM_B.secondary, arbiter: ARM_B.arbiter },
    abortedCount,
    companies: report,
  }, null, 2));
  log(`wrote ${OUT_JSON} (${report.length} companies, ${abortedCount} aborted)`);
}

// Only run main() when executed directly (so the pure helpers can be imported by
// the unit test without triggering a DB/scoring run).
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
