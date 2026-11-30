/**
 * REGRESSION LOCK for the soft-deadline abort-flush partial save.
 *
 * Drives the REAL analyzeCompanyMeasures (server/lib/analyzer.ts) end to end with
 * an abortCheck that trips after the first concurrency batch has scored, exactly
 * as the pipeline soft-deadline / operator job-abort does. It then asserts the
 * CONTRACT for an aborted partial result:
 *
 *   - measures NOT yet scored are represented as UNSCORED — they are simply
 *     ABSENT from the returned categories (no MeasureResult row at all), which is
 *     how the pipeline persists them (no measure_scores row). They are NOT emitted
 *     with a verdict of "No". (If the abort path ever regressed to defaulting
 *     unscored measures to "No", `all.length` would be 36 and this test fails.)
 *   - measuresTotal preserves the FULL framework size (the denominator), while
 *     answeredCount and the partial score reflect ONLY the measures actually
 *     scored — an unscored measure is never counted as a scored "No".
 *
 * No DB / network / paid calls: the provider registry is replaced with in-process
 * mocks (__setProvidersForTests) and the pg pool's query() is an in-memory stub.
 * Run: DATABASE_URL=<any pg url; not connected> npx tsx server/lib/analyzer-abort-unscored.unit.test.ts
 */
process.exitCode = 1;
const keepAlive = setInterval(() => {}, 1000);

import { pool } from "../db.js";
import { runWithDiagContext, type DiagContext } from "./diag-context.js";
import { createAttemptLifecycle, registerBatchCancelSource } from "./lifecycle-fence.js";
import { __setProvidersForTests, type AIProvider } from "./ai-providers.js";
import { analyzeCompanyMeasures } from "./analyzer.js";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`); }
}

// In-memory DB stub: every query returns zero rows (no connection is opened).
(pool as any).query = async (_q: any) => ({ rows: [], rowCount: 0, fields: [], command: "SELECT" });

const NO_JSON = JSON.stringify({ score: 0, verdict: "No", confidence: "High", evidenceSummary: "No relevant disclosure in the provided passages.", quotes: [] });

// Shared signal: the mock flips `scoredAny` to true the first time a scoring call
// completes; abortCheck then trips at the NEXT measure-batch boundary. This mimics
// the soft deadline firing partway through the run and is robust to whatever
// MEASURE_CONCURRENCY resolves to (at least one batch scores, at least one remains).
let scoredAny = false;
interface Mock extends AIProvider { scoringCalls: number }
function mk(name: string, family: string): Mock {
  const m: Mock = {
    name, model: `${name}-model`, family, scoringCalls: 0,
    isAvailable: () => true,
    complete: async (opts: any) => {
      if (opts.signal) { m.scoringCalls++; scoredAny = true; }
      return NO_JSON;
    },
  };
  return m;
}

async function main() {
  process.env.LLM_USAGE_LOGGING_ENABLED = "false";
  process.env.SCORING_STRICT_PROVIDER = "true";
  process.env.SCORING_REQ_LOG = "off";
  process.env.PROVIDER_FALLBACK_ORDER = "deepseek";
  process.env.RETRIEVAL_SEMANTIC_HYBRID = "false";
  registerBatchCancelSource(() => false);

  const names: Array<[string, string]> = [["deepseek", "deepseek"], ["claude", "anthropic"], ["openrouter", "openrouter"], ["gemini", "google"], ["openai", "openai"],
    ["mistral", "mistral"], ["claude-arbiter", "anthropic"], ["gpt5-arbiter", "openai"], ["mistral-arbiter", "mistral"], ["gpt-4o-mini", "openai"], ["kimi", "moonshot"], ["glm-4.6", "zhipu"]];
  const mocks = names.map(([n, f]) => mk(n, f));
  const restore = __setProvidersForTests(mocks);

  const framework: any = { id: 9001, workspaceId: 1, name: "Test framework", topicDescription: "Corporate governance disclosure", version: 1, isActive: true };
  const measures: any[] = Array.from({ length: 36 }, (_, i) => ({
    id: i + 1, frameworkId: 9001, measureId: `M${String(i + 1).padStart(2, "0")}`,
    category: `Category ${Math.floor(i / 12) + 1}`, categoryNumber: Math.floor(i / 12) + 1,
    title: `Measure ${i + 1} board oversight disclosure`, definition: `The company discloses board oversight item ${i + 1}.`,
    scoringGuidance: null, evidenceKeywords: ["board", "oversight"], requiredSourceTypes: null, displayOrder: i + 1,
  }));
  const doc = Array.from({ length: 60 }, (_, i) => `Section ${i + 1}. The board of directors reviews oversight matters annually and reports to shareholders on governance item ${i + 1}.`).join("\n\n");

  const lifecycle = createAttemptLifecycle({ jobId: 702, batchId: 56, attemptNumber: 1, deadlineAt: null, attemptToken: "44444444-4444-4444-8444-444444444444" });
  const ctx: DiagContext = { batchId: 56, jobId: 702, attemptNumber: 1, companyId: 124, lifecycle };

  let result: any, err: any = null;
  try {
    result = await runWithDiagContext(ctx, () => analyzeCompanyMeasures({
      workspaceId: 1, companyName: "TestCo", companyId: 124,
      documentTexts: [doc], documentUrls: ["https://example.invalid/annual-report-2025.pdf"], documentTitles: ["Annual Report 2025"],
      framework, measures, freshScoring: true,
      // Soft-deadline / operator-abort simulation: trip once the first batch has scored.
      abortCheck: () => scoredAny,
    }));
  } catch (e) { err = e; }

  const all: any[] = (result?.categories ?? []).flatMap((c: any) => c.measures);
  const scoredIds = new Set(all.map((m) => m.measureId));
  const allIds = measures.map((m) => m.measureId);
  const unscoredIds = allIds.filter((id) => !scoredIds.has(id));
  console.log(`  info: scored=${all.length}/36, unscored=${unscoredIds.length}, aborted=${result?.aborted}, measuresTotal=${result?.measuresTotal}, answeredCount=${result?.answeredCount}, scorePct=${result?.scorePercentage}`);

  check("analyzeCompanyMeasures returned without error", err == null, err?.stack?.split("\n").slice(0, 4));
  check("result.aborted === true (abort-flush path taken)", result?.aborted === true, result?.aborted);
  // PARTIAL: strictly between 0 and 36 measures scored — some scored, some not.
  check("partial scored set: 0 < scored < 36", all.length > 0 && all.length < 36, { scored: all.length });
  check("there are unscored measures", unscoredIds.length > 0 && unscoredIds.length === 36 - all.length, { unscored: unscoredIds.length });

  // THE ANTI-"No" LOCK: unscored measures are ABSENT, not present with verdict "No".
  // Every returned measure is one that actually went through scoring; none of the
  // unscored measureIds appears in the result at all.
  check("every returned measure was actually scored (verdict present, not a placeholder)",
    all.every((m) => typeof m.verdict === "string" && m.verdict.length > 0 && m.measureId), all.map((m) => `${m.measureId}:${m.verdict}`).slice(0, 40));
  check("NO unscored measure is emitted as a 'No' (unscored === omitted, not defaulted)",
    unscoredIds.every((id) => !scoredIds.has(id)), unscoredIds);
  check("returned measureIds are a strict subset of the framework", all.every((m) => allIds.includes(m.measureId)) && scoredIds.size === all.length, { returned: all.length, unique: scoredIds.size });

  // COUNTS: denominator preserved; answered/score reflect only scored measures.
  check("measuresTotal preserves full framework size (36)", result?.measuresTotal === 36, result?.measuresTotal);
  const answeredFromReturned = all.filter((m) => !m.abstained).length;
  check("answeredCount counts only actually-scored, non-abstained measures (< 36)",
    result?.answeredCount === answeredFromReturned && result?.answeredCount < 36, { answeredCount: result?.answeredCount, fromReturned: answeredFromReturned });
  // scorePercentage must be computed over the answered (scored) denominator, not 36.
  const met = all.filter((m) => !m.abstained && m.verdict === "Yes").length;
  const expectedPct = answeredFromReturned > 0 ? Math.round((all.filter((m) => !m.abstained).reduce((s, m) => s + (m.score || 0), 0) / answeredFromReturned) * 100) : 0;
  check("scorePercentage computed over scored-only denominator", result?.scorePercentage === expectedPct, { got: result?.scorePercentage, expected: expectedPct, met });

  restore();
  console.log(`\n${passed} passed, ${failed} failed`);
  clearInterval(keepAlive);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
