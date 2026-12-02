/**
 * Pipeline Architecture (v3):
 * 
 * The pipeline is split into TWO DISTINCT PHASES:
 * 
 * Phase 1: FETCH (company-level, framework-agnostic for document storage)
 *   - Clear stale discovery cache
 *   - Discover documents via web search
 *   - Run relevance gate
 *   - Fetch ALL accepted documents (download content)
 *   - Store fetched content at the company level
 *   - Status: idle -> fetching -> fetched
 * 
 * Phase 2: ANALYZE (framework-specific)
 *   - Load all fetched documents for the company
 *   - Run LLM scoring against the active framework measures
 *   - Store scores
 *   - Status: fetched -> analyzing -> completed
 * 
 * Key benefit: Once documents are fetched for a company, they can be
 * reused across multiple framework evaluations without re-fetching.
 * 
 * TIMEOUT ARCHITECTURE:
 * - Per-document fetch: 45 seconds (prevents a single URL from blocking)
 * - Fetch phase budget: 5 minutes (stops fetching and proceeds with what we have)
 * - Per-company pipeline: 8 minutes (hard cap — ensures batch always completes)
 */

import * as storage from "../storage.js";
import { restoreCompanyToLastCompleted } from "./restore-completed.js";
import { coerceDataPatterns } from "./framework-data-patterns.js";
import { getDiagContext, setDiagStage, diagTags, startStageTimer, runWithChildTimer } from "./diag-context.js";
import { faultTimeoutMs, maybeFireCancel } from "./fault-inject.js";
import { resolveDeadlines } from "./deadlines.js";
import { LifecycleCancelledError, isLifecycleCancelledError, requireOwnershipForBatchWrite, revokeAttempt, createOperationScope, OperationAbortedError, isOperationAbortedError, type OperationScope } from "./lifecycle-fence.js";
import { searchCompanyDocuments, runTargetedDisclosureQuery, resolveCikForCompany, type DiscoveryResult } from "./discovery.js";
import { persistDiscoveryDiagnostics, persistDiscoveryDiagnosticsEnabled } from "./discovery-diagnostics.js";
import {
  getRequirementsForJurisdiction,
  verifyLatestPrimaryDisclosure,
} from "./primary-disclosure-check.js";
import { processDocument, inferDocumentType, PermanentFetchError, TransientFetchError, getExtractionCompleteness, type ExtractionCompleteness } from "./processor.js";
import { cacheDocumentFetch } from "./pipeline-cache.js";
import type { PdfRecoveryOutcome } from "./processor.js";
import { analyzeCompanyMeasures, getPromptHash, getPipelineVersion, computeSourcingCoverage, type AnalysisResult } from "./analyzer.js";
import { rc2CoverageSuspectMinSourcedRatio, r2SuspectExpectedSourcingEnabled, p2CompetitorDominanceAdmissionEnabled, p2CompetitorDominanceMinRatio, p1FrameworkScopedCorpusEnabled, rc6CorpusReadinessRetryConcurrency, rc6CorpusReadinessRetryEnabled, eDeepSecondPassEnabled, eDeepSecondPassConcurrency, gMandatoryCompletenessResearchEnabled, gMandatoryCompletenessResearchConcurrency, frozenCorpusContentHashReuse, retrievalFunnelInstrumentation, scoreOnlyReplayEnabled, scoreOnlyReplayColdStartDiscoversEnabled, decideScoreOnlyReplay, frameworkLineageFreezeEnabled, freezeFrameworkKey, withSelfConsistencyVoteInTrace, scoringVoteExportEnabled,
 corpusOverlapInstrumentEnabled, canonicalDocKey,
 corpusCoverageBarFreezeEnabled, corpusCoverageBarMaxRetries, corpusCoverageRequiredCategories, decideCoverageBarFreeze,
 fetchFloorRequiredRetryEnabled, fetchFloorMaxRetries, decideFetchFloorRetry,
 frameworkPerCompanyDocCap, mergeAutoPins, getFrameworkAutoPins, buildPinnedUrlsForRun,
 frameworkRelatedEntities, frameworkOwnEntities, corpusDedupEnabled, nearDuplicateKey,
 recencyCorpusPolicyEnabled, recencySoftDowngradeWeight, corpusPerCompanyCapEnabled,
 decideRecencyCorpusCutoff, frameworkRecencyWindowYears, extractCitedSourceYear,
 autoSnapshotFreshRunsEnabled } from "./scoring-fix-flags.js";
import { shouldAutoSnapshot, persistAutoSnapshot } from "./auto-snapshot.js";
import { resolveFrozenCorpus, RetrievalFunnel } from "./retrieval-funnel.js";
import { runBoundedPool } from "./bounded-pool.js";
import { computeMissingRequiredDocTypes, planCompletenessResearch, buildDocTypeResearchQuery } from "./completeness-research.js";
import { extractGuidanceObject } from "./framework-guidance-audit.js"; // B4: parse structured guidance for qualifyingInstance aggregation
import { buildDecisionTrace, computeFrameworkContentHash } from "./framework-v2/reliability/decision-trace.js"; // WS-B: per-decision traceability
import { parseRegistrableDomain } from "./domain.js"; // PSL-aware registrable-domain extraction for own-site anchoring
import { runTemporalValidation, type TemporalContext } from "./temporal-validation.js";
import { shouldVerifyDocument, verifyDocumentCompany } from "./company-verification.js";
import { classifyProvenance, classifyEntityAttribution, isEntityAttributionExclusionEnabled, provenanceToSourceType, isProvenanceRobustnessEnabled, type IrTenantBinding } from "./provenance.js";
import { deriveFmpAnchors } from "./fmp-resolver.js";
import { traceKeep, traceDrop, traceInfo, traceMatches, TRACE_ENABLED } from "./discovery-tracer.js";
import { deriveAliases } from "./issuer-resolver.js";
import { ABOUTNESS_ENABLED, ABOUTNESS_DEPRIORITIZE_WEIGHT, scoreAboutness, setAboutnessDocWeights, isCompetitorDominated, type AboutnessResult } from "./aboutness.js";
import type { Company, Framework, FrameworkMeasure } from "../../shared/schema.js";

// DOMAIN_PSL_ANCHORING (default OFF). Gates ONLY the live pipeline's own-site /
// own-domain ANCHOR resolution (how `company.domain` is turned into the anchor
// used for discovery own-site fetching and own-document corpus filtering). When
// the flag is NOT exactly "true", the pipeline reproduces the pre-#79 naive
// behaviour EXACTLY (lowercase + strip a leading "www."), so no verdict/behaviour
// changes. When set to "true", the anchor is resolved to the registrable domain
// (eTLD+1) via the Public Suffix List, fixing mis-anchoring under multi-label
// public suffixes (co.uk, com.qa, com.hk, com.mx, ...).
//
// This flag does NOT gate the additive retrieval-confidence flag that marks
// invalid / bare-public-suffix domains (computed in shared/retrieval-confidence.ts
// and wired in server/routes/api.ts) — that diagnostic stays live unconditionally.
function domainPslAnchoringEnabled(): boolean {
  return process.env.DOMAIN_PSL_ANCHORING === "true";
}

/**
 * FIX 2 — build the issuerProfileSummary sidecar. Pure/deterministic and
 * exported so it can be unit-tested in isolation.
 *
 * When `fromDiagnostics` is true (ISSUER_SUMMARY_FROM_DIAGNOSTICS on) and a
 * retrievalDiagnostics.issuerProfile object is present, verifiedDomainCount and
 * resolutionPath are read from the ProfileDiagnostics object (the CORRECT,
 * already-computed values). Otherwise it reproduces the prior read off the raw
 * IssuerProfile object exactly — which is buggy (domainCandidates never carry
 * status "verified"; IssuerProfile has no resolutionPath), so callers should
 * keep the flag on. Telemetry-only; never affects scoring.
 */
export function buildIssuerProfileSummary(
  profile: any,
  retrievalDiagnostics: any,
  fromDiagnostics: boolean,
): { legalName: any; figiName: any; aliasCount: number; verifiedDomainCount: number; resolutionPath: string[] } {
  const p: any = profile || {};
  const rdProfile: any = fromDiagnostics ? retrievalDiagnostics?.issuerProfile : null;
  if (rdProfile) {
    return {
      legalName: rdProfile.legalName ?? p.legalName,
      figiName: rdProfile.figiName ?? (p.figiName || null),
      aliasCount: typeof rdProfile.aliasCount === "number" ? rdProfile.aliasCount : (p.aliases || []).length,
      verifiedDomainCount: typeof rdProfile.verifiedDomainCount === "number" ? rdProfile.verifiedDomainCount : 0,
      resolutionPath: Array.isArray(rdProfile.resolutionPath) ? rdProfile.resolutionPath.slice(-6) : [],
    };
  }
  return {
    legalName: p.legalName,
    figiName: p.figiName || null,
    aliasCount: (p.aliases || []).length,
    verifiedDomainCount: (p.domainCandidates || []).filter((d: any) => d.status === "verified").length,
    resolutionPath: (p.resolutionPath || []).slice(-6),
  };
}

/** FIX 2 — flag helper: ISSUER_SUMMARY_FROM_DIAGNOSTICS (default-on). */
export function isIssuerSummaryFromDiagnosticsEnabled(): boolean {
  const v = (process.env.ISSUER_SUMMARY_FROM_DIAGNOSTICS || "").toLowerCase();
  return v !== "0" && v !== "false";
}

// ─── Timeout Constants ──────────────────────────────────────────────────────
// NOTE: these must all stay below the BullMQ queue/worker lockDuration (10 min)
// so a single long-running company never exceeds its lock. Large annual-report
// PDFs can take 60–90s to download, so the per-document timeout must exceed the
// processor's binary fetch timeout (FETCH_TIMEOUT_BINARY, default 90s) to let a
// legitimately slow download finish instead of being cut off and marked dead.
// P0.3 (timeout inversion): both pipeline deadlines come from the single source of
// truth in deadlines.ts. PIPELINE_TIMEOUT_MS is the HARD backstop (= soft + flush
// grace) enforced by the withTimeout guillotine below; PIPELINE_SOFT_DEADLINE_MS is
// the SOFT deadline that fires FIRST, flipping an abort flag so the pipeline flushes
// its partial scores (F3 abort-flush → analysisStatus='partial') and returns a
// terminal-but-saved result BEFORE the hard backstop — which in turn is below the
// job watchdog. See deadlines.ts for the ordering guarantee and prod-sizing rationale.
const _DEADLINES = resolveDeadlines();
const PIPELINE_TIMEOUT_MS = _DEADLINES.pipelineHardTimeoutMs; // HARD backstop
const PIPELINE_SOFT_DEADLINE_MS = _DEADLINES.pipelineDeadlineMs; // SOFT: flush partial first
const FETCH_PHASE_BUDGET_MS = parseInt(process.env.FETCH_PHASE_BUDGET_MS || "360000", 10); // 6 min default; prod=1200000 (20 min)
// Longer fetch-phase budget used ONLY for re-examine / re-run (recheck) jobs.
// First-pass batch jobs keep FETCH_PHASE_BUDGET_MS; recheck jobs run alone with
// far less worker contention and only re-fetch the handful of previously-dead
// docs (fetch-cache preserves `ok` docs), so the extra clock is spent precisely
// where slow own-host primaries (e.g. NVR's IR PDFs) need it. Keep under
// JOB_TIMEOUT_MS (55 min) so the job watchdog never fires first.
const FETCH_PHASE_BUDGET_RECHECK_MS = parseInt(process.env.FETCH_PHASE_BUDGET_RECHECK_MS || "2700000", 10); // 45 min
const PER_DOCUMENT_TIMEOUT_MS = parseInt(process.env.PER_DOCUMENT_TIMEOUT_MS || "100000", 10); // 100 sec
// Max documents fetched concurrently WITHIN a single company. Kept small so it
// composes safely with worker concurrency and the shared browser-slot pool
// (MAX_CONCURRENT_BROWSER): worst-case browser demand ~= WORKER_CONCURRENCY but
// the per-process browser pool caps actual Chromium use regardless. Quality is
// unaffected — the same fetch+verify runs per doc, just overlapped.
const INCOMPANY_FETCH_CONCURRENCY = parseInt(process.env.INCOMPANY_FETCH_CONCURRENCY || "4", 10);

// Usable-corpus threshold (chars) below which a (near-)zero result may be a
// fetch-coverage artifact. Declared at module top because it is referenced both
// by the fetch-coverage lowEvidence computation (Phase 1) and the auto-reexam
// gate (post-analysis) — keeping a single source of truth and avoiding a TDZ
// reference from the earlier fetch-coverage block.
const AUTO_REEXAM_MAX_CHARS = parseInt(process.env.AUTO_REEXAM_MAX_CHARS || "100000", 10);

// ─── R1 / R4 / auto-rerun flags (all generic, default-ON) ───────────────────
// Each new behaviour is behind its own env flag using the same `!== "false"`
// default-on idiom as CORPUS_HYGIENE. Setting the flag to "false" restores the
// pre-change behaviour exactly (clean no-op).
//
// R1 — corpus-readiness barrier: before snapshot/scoring, require the PRIMARY
// tier of gate-accepted docs to be fetched (or bounded-refetched); if still
// absent, refuse to score the remnant.
function isCorpusReadinessBarrierEnabled(): boolean {
  return process.env.CORPUS_READINESS_BARRIER !== "false";
}
// Bound on the extra direct re-fetch attempts the barrier makes on dead primaries.
const CORPUS_READINESS_REFETCH_MAX = parseInt(process.env.CORPUS_READINESS_REFETCH_MAX || "3", 10);
// Minimum number of genuine own-issuer documents that must have been fetched OK
// for the corpus to be considered READY to score. Readiness is defined on
// having real own-issuer evidence (docs hosted on the issuer's own/related
// domains), NOT on whether a title-regex "primary" was recognised. Default 1:
// at least one genuine own-issuer fetched document means there is real evidence
// to score on.
const CORPUS_READINESS_MIN_OWN_ISSUER_DOCS = parseInt(process.env.CORPUS_READINESS_MIN_OWN_ISSUER_DOCS || "1", 10);

// Auto-rerun — bounded zero-corpus re-run (replaces any static R5 floor).
function isZeroCorpusRerunEnabled(): boolean {
  return process.env.ZERO_CORPUS_RERUN !== "false";
}
// DEDICATED counter, SEPARATE from the worker's general MAX_RETRY_ATTEMPTS, so a
// genuinely-empty company can never burn the whole retry budget.
const MAX_ZERO_CORPUS_RERUNS = parseInt(process.env.MAX_ZERO_CORPUS_RERUNS || "2", 10);

// PRIMARY-tier detection (framework-agnostic): the highest-value disclosure
// document classes. Used ONLY to decide fetch completeness of gate-accepted
// docs (R1) — never a score signal. Mirrors the deadTier1 regex already used by
// the fetch-coverage block so the two stay consistent.
const PRIMARY_DOC_RE = /10-?k|20-?f|annual.?report|integrated.?report|def.?14a|proxy.?statement/i;

export interface PipelineOptions {
  company: Company;
  framework: Framework;
  measures: FrameworkMeasure[];
  workspaceId: number;
  batchId?: number; // For corpus snapshot (batch_corpus table)
  cancelCheck?: () => boolean;
  skipFetch?: boolean; // If true, skip fetch phase (reuse existing documents)
  skipDiscovery?: boolean; // Resume-not-restart retry: skip discovery search, still run fetch on persisted corpus
  sourceBatchId?: number; // Corpus replay: read corpus from this source batch instead of current
  recheck?: boolean; // Re-examine / re-run job: use the longer fetch-phase budget
  batchFetchState?: BatchFetchState; // 42-F: batch-scoped circuit-breaker
  attemptId?: string; // DIAGNOSTIC-ONLY: worker-minted per-claim UUID (log correlation / score provenance)
  // Job-lifecycle F1: failed-company re-run boost. Threaded from the job flag
  // rerunBoost down to analyzeCompanyMeasures, where it swaps the scoring
  // max-output-token budget to the boosted value for this company only. The
  // paired longer job watchdog is applied separately in the worker.
  boostScoringTokens?: boolean;
  // Job-lifecycle F3 (abort-flush): synchronous, non-blocking per-job operator
  // abort check. Threaded from the worker (Redis-backed isJobAbortedCached).
  // DISTINCT from cancelCheck: a batch cancel discards the in-flight company's
  // partial work, whereas a job abort flushes whatever partial scores exist and
  // marks the company analysis 'partial'. Passed into analyzeCompanyMeasures so
  // scoring stops at the next checkpoint; on `analysis.aborted` the pipeline
  // persists the partial scores instead of discarding. Inert when absent.
  abortCheck?: () => boolean;
}

export interface PipelineResult {
  success: boolean;
  analysis?: AnalysisResult;
  error?: string;
  documentsProcessed: number;
  documentsFresh: number;
  documentsCached: number;
  // I45: Structured failure classification for Gate Report diagnostics
  failureType?: "timeout" | "scoring_error" | "no_documents" | "cancelled" | "error";
  // Job-abort flush (option a): set when analysis was aborted mid-scoring and
  // partial scores were flushed + company marked analysisStatus='partial'.
  aborted?: boolean;
}

// ─── Timeout Helper ─────────────────────────────────────────────────────────

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      // onTimeout runs synchronously at the timer instant, before the
      // rejection is delivered to any awaiter (used by the pipeline timeout to
      // revoke the lifecycle attempt before anything else can react).
      try { onTimeout?.(); } catch { /* never let the hook mask the timeout */ }
      reject(new TimeoutError(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

// ─── Phase 1: Fetch Documents (Company-Level) ───────────────────────────────

// 42-F: Batch-scoped circuit-breaker state.
export interface BatchFetchState {
  hostSlowFetches: Map<string, number>;
  hostCircuitBroken: Set<string>;
}

export function newBatchFetchState(): BatchFetchState {
  return {
    hostSlowFetches: new Map(),
    hostCircuitBroken: new Set(),
  };
}

// batch-1277 (B1) — injectable signature of the browser recovery boundary. The
// production default is the REAL fetchIssuerPdfsWithPrimedSession (resolved lazily
// to avoid a load-time pipeline<->processor import cycle); tests pass a fake to
// observe exactly which scope/urls reach the boundary.
export type IssuerPdfFetchFn = (
  origin: string,
  urls: string[],
  opts: { outcomes?: PdfRecoveryOutcome[]; scope?: OperationScope }
) => Promise<Map<string, string>>;

export interface CompanyPdfRecoveryParams {
  // Ordered candidate PDF URLs grouped by issuer origin.
  candidatesByOrigin: Map<string, string[]>;
  // Total number of per-URL attempts allowed ACROSS all origins (CHANGE 3).
  attemptBudget: number;
  // Per-URL diagnostics are appended here by the fetch boundary (callee).
  outcomes: PdfRecoveryOutcome[];
  // Remaining company budget, if a caller has one. The recovery scope budget is
  // capped at min(PDF_RECOVERY_MAX_BUDGET_MS, remainingMs ?? Infinity). Production
  // runFetchPhase has NO in-process company deadline, so it omits this and the cap
  // degenerates to the constant; tests pass a small value to prove the cap is
  // honoured (the only way to exercise capping deterministically today).
  remainingMs?: number;
  ctx?: ReturnType<typeof getDiagContext>;
  label?: string;
  // Injectable fetch boundary; defaults to the REAL processor implementation.
  fetchFn?: IssuerPdfFetchFn;
}

export interface CompanyPdfRecoveryResult {
  // URL->text pairs returned by the fetch boundary (UNFILTERED; the caller applies
  // its own min-length threshold and persists via storage.recordFetchSuccess).
  recovered: Array<{ url: string; text: string }>;
  // Per-URL attempts actually dispatched across origins.
  attemptsUsed: number;
  // True iff the company-wide recovery scope aborted before all origins were tried.
  aborted: boolean;
}

/**
 * batch-1277 (B1) — THE confirmed production gap, extracted from an inline block in
 * runFetchPhase into this testable helper.
 *
 * Before this fix the recovery call omitted `scope`, so
 * fetchIssuerPdfsWithPrimedSession's operation-scoped cancellation was DEAD CODE on
 * the production recovery path: a company whose recovery ran long could hold the
 * single browser permit indefinitely while a later origin was queued behind an
 * earlier one at the replica browser broker, with NO company-wide deadline bounding
 * the loop across origins.
 *
 * This helper arms ONE operation scope for the WHOLE recovery (all origins), created
 * ONCE and reused across the per-origin loop. It is therefore an ABSOLUTE
 * company-wide recovery deadline that is NOT reset per origin and KEEPS COUNTING
 * while a later origin is queued behind an earlier one.
 *
 * SEMANTIC CHANGE (value unchanged): the scope budget reuses the EXISTING
 * PDF_RECOVERY_MAX_BUDGET_MS value (default 600000ms / 10 min), which previously was
 * only a PER-ORIGIN "never run away" hard cap inside fetchIssuerPdfsWithPrimedSession.
 * Here the SAME value is applied as a COMPANY-WIDE TOTAL cap across all origins. No
 * budget VALUE changes; the value is now additionally honoured across origins by
 * cancellation rather than only per origin. When the scope elapses, every
 * not-yet-attempted URL is marked deadline_elapsed/admission_timeout (retryable /
 * incomplete — never falsely dead or researched) by the callee, and the deferred
 * sweep re-attempts them.
 */
export async function runCompanyPdfRecovery(
  params: CompanyPdfRecoveryParams
): Promise<CompanyPdfRecoveryResult> {
  const { candidatesByOrigin, outcomes, remainingMs, ctx, label } = params;
  let attemptBudget = params.attemptBudget;

  // Default to the REAL boundary, resolved lazily to avoid a module load-time cycle.
  const fetchFn: IssuerPdfFetchFn =
    params.fetchFn ??
    (async (origin, urls, opts) => {
      const { fetchIssuerPdfsWithPrimedSession } = (await import("./processor.js")) as any;
      if (typeof fetchIssuerPdfsWithPrimedSession !== "function") return new Map<string, string>();
      return fetchIssuerPdfsWithPrimedSession(origin, urls, opts);
    });

  const maxBudgetMs = parseInt(process.env.PDF_RECOVERY_MAX_BUDGET_MS || "600000", 10);
  const budgetMs = Math.min(maxBudgetMs, remainingMs ?? Infinity);

  const recovered: Array<{ url: string; text: string }> = [];
  let attemptsUsed = 0;
  let aborted = false;

  const scope = createOperationScope({
    budgetMs,
    ctx: ctx ?? getDiagContext(),
    label: label ?? "pdf-recovery",
  });
  try {
    for (const [origin, urls] of candidatesByOrigin) {
      if (attemptBudget <= 0) break;
      // Company-wide recovery deadline elapsed (counts while queued) — stop
      // dispatching new origins; the callee marks remaining URLs retryable.
      if (scope.aborted()) {
        aborted = true;
        break;
      }
      const slice = urls.slice(0, attemptBudget);
      attemptBudget -= slice.length;
      attemptsUsed += slice.length;
      const recoveredMap = await fetchFn(origin, slice, { outcomes, scope });
      for (const [pdfUrl, pdfText] of recoveredMap) {
        recovered.push({ url: pdfUrl, text: pdfText });
      }
    }
    if (!aborted && scope.aborted()) aborted = true;
  } finally {
    scope.dispose();
  }
  return { recovered, attemptsUsed, aborted };
}

/**
 * batch-1277 (B1 follow-up) — the ACTUAL remaining company/operation execution
 * budget for PDF recovery.
 *
 * The reviewer flagged that the production recovery window "degenerates to a
 * constant": the call site omitted `remainingMs`, so the recovery scope budget
 * collapsed to the standalone PDF_RECOVERY_MAX_BUDGET_MS constant (10 min) no
 * matter how much of the company's execution budget was already spent on
 * discovery and document fetching.
 *
 * There IS an operation deadline already threaded through runFetchPhase:
 * `fetchPhaseStart + FETCH_PHASE_BUDGET_MS` — the SAME deadline the fetch loop
 * enforces at every document (see the `Date.now() - fetchPhaseStart >
 * FETCH_PHASE_BUDGET_MS` guards). The remaining budget is therefore simply
 * (deadline - now). This introduces NO new configured budget and does NOT alter
 * FETCH_PHASE_BUDGET_MS or PDF_RECOVERY_MAX_BUDGET_MS; it only computes the time
 * left against the existing deadline and CLAMPS it:
 *   - floor at RECOVERY_WINDOW_FLOOR_MS so a nearly-elapsed budget still yields a
 *     tiny-but-nonzero window (never <= 0, which would abort recovery instantly);
 *   - ceiling at the phase budget itself (remaining can never exceed the budget).
 * The PDF_RECOVERY_MAX_BUDGET_MS cap is still applied downstream inside
 * runCompanyPdfRecovery via min(cap, remainingMs).
 */
export const RECOVERY_WINDOW_FLOOR_MS = 1000;
export function remainingFetchBudgetMs(
  fetchPhaseStart: number,
  budgetMs: number = FETCH_PHASE_BUDGET_MS,
  now: number = Date.now(),
): number {
  const remaining = budgetMs - (now - fetchPhaseStart);
  return Math.max(RECOVERY_WINDOW_FLOOR_MS, Math.min(budgetMs, remaining));
}

/** The explicit terminal failure_reason recorded for a URL that the fetch phase
 *  was cancelled before it could attempt. Distinct from 'budget_exceeded' (ran
 *  out of time) so an audit can tell "we were cancelled before trying" apart from
 *  "we tried until the clock ran out". */
export const NOT_ATTEMPTED_CANCELLED_REASON = "not_attempted_cancelled";

/**
 * Operation-scoped cancellation — item 5 (explicit unattempted-URL outcomes).
 *
 * When the fetch loop exits because the operation was cancelled (cancelCheck
 * flipped true), every still-'pending' accepted document is a URL we never got to
 * attempt. Leaving it 'pending' is a silent drop: downstream a pending doc reads
 * as "still in progress" and feeds thin-corpus / readiness heuristics as though
 * work were ongoing. This records an EXPLICIT, auditable terminal outcome
 * (fetch_status='dead', failure_reason='not_attempted_cancelled') for each such
 * URL — mirroring the budget-exceeded force-mark, but with a reason that names
 * cancellation rather than time exhaustion. Already-resolved docs (ok/dead/
 * inaccessible) are untouched. Returns the number of URLs marked.
 */
export async function markUnattemptedCancelled(companyId: number, companyName: string): Promise<number> {
  const unattempted = (await storage.getAcceptedDocuments(companyId)).filter((d) => d.fetchStatus === "pending");
  for (const doc of unattempted) {
    await storage.recordFetchDead(companyId, doc.url, NOT_ATTEMPTED_CANCELLED_REASON);
  }
  if (unattempted.length > 0) {
    console.warn(`[${companyName}] Operation cancelled — marked ${unattempted.length} unattempted doc(s) as ${NOT_ATTEMPTED_CANCELLED_REASON}`);
  }
  return unattempted.length;
}

async function runFetchPhase(opts: {
  company: Company;
  framework: Framework;
  workspaceId: number;
  batchId?: number;
  cancelCheck?: () => boolean;
  batchFetchState?: BatchFetchState; // 42-F
  skipDiscovery?: boolean; // Resume-not-restart retry: reuse persisted accepted docs, no fresh search
  recheck?: boolean; // Re-examine / re-run job: use the longer FETCH_PHASE_BUDGET_RECHECK_MS
}): Promise<{ fetchedCount: number; totalAccepted: number; issuerProfile?: import("./issuer-profile.js").IssuerProfile; corpusReadiness?: { ready: boolean; reason?: string; primariesDiscovered: number; primariesFetched: number; ownIssuerFetched: number; refetchAttempts: number } }> {
  const { company, framework, workspaceId, batchId, cancelCheck, skipDiscovery, recheck } = opts;
  const companyId = company.id;
  const companyName = company.name;
  const fetchPhaseStart = Date.now();
  // Recheck (re-examine / re-run) jobs get the longer fetch budget; first-pass
  // batch jobs keep the standard one. Used for EVERY budget check below.
  const effectiveFetchBudgetMs = recheck ? FETCH_PHASE_BUDGET_RECHECK_MS : FETCH_PHASE_BUDGET_MS;
  if (recheck) {
    console.log(`[${companyName}] recheck job — fetch-phase budget ${Math.round(effectiveFetchBudgetMs / 1000)}s (vs standard ${Math.round(FETCH_PHASE_BUDGET_MS / 1000)}s)`);
  }

  console.log(`[${companyName}] === PHASE 1: FETCH ===`);

  // Update status to fetching
  await storage.updateCompany(companyId, workspaceId, { analysisStatus: "fetching" });

  // Step 1: Clear only PENDING (never-fetched) documents from previous runs.
  // Previously fetched documents (fetchStatus: "ok") are KEPT for reuse.
  // Resume-not-restart: on a retry with a persisted corpus, KEEP pending docs so
  // the fetch loop below finishes them instead of re-discovering from scratch.
  if (!skipDiscovery) {
    await storage.clearDiscoveredDocuments(companyId);
    console.log(`[${companyName}] Cleared stale pending documents (cached docs preserved)`);
  }

  // Count cached documents that already have content
  const cachedDocs = await storage.getFetchedDocuments(companyId);
  console.log(`[${companyName}] ${cachedDocs.length} cached documents available from previous runs`);

  if (cancelCheck?.()) {
    // Cancelled mid-fetch: do NOT blindly force 'idle' — if the company already has
    // a COMPLETED result from an earlier run, restore that (status + score) instead
    // of degrading it. Only a company with no prior completed run falls back to
    // 'idle'. See server/lib/restore-completed.ts (MICHELIN company 145 regression).
    // Scope the restore to THIS framework so a completed run under a different
    // framework can never leak its score onto the cancelled run.
    await restoreCompanyToLastCompleted(companyId, { frameworkId: framework.id, fallbackStatus: "idle" });
    return { fetchedCount: 0, totalAccepted: 0 };
  }

  // Step 2: Run discovery (web search + relevance gate)
  const trustedSources = await storage.getTrustedSources(workspaceId);
  // Global platform sources (shared multi-tenant hosts). Documents on these
  // hosts are ALWAYS issuer-verified, overriding the own-domain fast-path.
  const platformHosts = await storage.getActivePlatformHosts();
  const settings = await storage.getSettings(workspaceId);
  const searchDepth = parseInt(settings.search_depth || "10");
  const queryVariants = parseInt(settings.discovery_query_variants || "3");
  console.log(`[${companyName}] Using search depth: ${searchDepth}, query variants: ${queryVariants}`);

  // Fix C: Derive peer company names from the workspace for anti-contamination filtering
  const workspaceCompanies = await storage.getCompanies(workspaceId);
  const peerCompanyNames = workspaceCompanies
    .filter((c: any) => c.id !== companyId)
    .map((c: any) => (c.name || "").toLowerCase())
    .filter((n: string) => n && n.length >= 4);

  // Instruction 46: Aggregate evidenceKeywords from framework measures for query expansion
  // B4: also aggregate each measure's authored qualifyingInstance (from structured
  // scoring guidance) so retrieval can target the specific evidence a Yes requires.
  // Both are GENERIC: purely framework-authored content read from the DB.
  let aggregatedEvidenceKeywords: string[] = [];
  let aggregatedQualifyingInstances: string[] = [];
  try {
    const fwMeasures = await storage.getFrameworkMeasures(framework.id);
    const kwSet = new Set<string>();
    const qiSet = new Set<string>();
    for (const m of fwMeasures) {
      for (const kw of ((m as any).evidenceKeywords || [])) {
        if (typeof kw === "string" && kw.trim().length >= 3) kwSet.add(kw.trim().toLowerCase());
      }
      // B4: parse structured guidance (tolerant of prose-only guidance → null).
      const g = extractGuidanceObject((m as any).scoringGuidance);
      const qi = g && typeof g.qualifyingInstance === "string" ? g.qualifyingInstance.trim() : "";
      if (qi.length >= 4) qiSet.add(qi);
    }
    aggregatedEvidenceKeywords = Array.from(kwSet).slice(0, 40);
    aggregatedQualifyingInstances = Array.from(qiSet).slice(0, 40);
  } catch (ekErr: any) {
    console.warn(`[${companyName}] Failed to aggregate evidenceKeywords/qualifyingInstances: ${ekErr?.message}`);
  }

  let discoveryResult: DiscoveryResult;
  if (skipDiscovery) {
    // Resume-not-restart: no fresh network search. Operate on the accepted docs
    // persisted by the previous attempt; the fetch loop reads them from the DB.
    let accepted = await storage.getAcceptedDocuments(companyId);
    // P1.1/P1.2 — when a framework-scoped frozen snapshot exists for THIS
    // (company, framework), restrict reuse to EXACTLY the document IDs that were
    // locked on the first successful assessment, rather than the drifting GLOBAL
    // per-company accepted set (which other frameworks' runs mutate). OOM-safe:
    // this only filters the already-loaded id list, it does not load body text.
    // If the snapshot references ids no longer present in the accepted set we fall
    // back to the full accepted set so the job can still score (defensive).
    if (p1FrameworkScopedCorpusEnabled()) {
      try {
        const snap = await storage.getFrozenCorpus(companyId, freezeFrameworkKey({ flagOn: frameworkLineageFreezeEnabled(), frameworkId: framework.id, frameworkLineageId: (framework as any).frameworkLineageId }));
        if (snap.length > 0) {
          // 3.1 — when FROZEN_CORPUS_CONTENT_HASH_REUSE is ON, allow snapshot rows
          // whose document_id is gone (ids reset) to re-resolve to the live accepted
          // doc carrying the same content_hash/url, so the locked corpus survives a
          // reset. Off → the allow-set is exactly the snapshot document_ids (prior).
          const useContentReuse = frozenCorpusContentHashReuse();
          const acceptedIds = new Set<number>(accepted.map((d: any) => Number(d.id)));
          const byUrl = new Map<string, number>();
          for (const d of accepted as any[]) {
            const k = (d.url ?? "").toString().trim().replace(/\/+$/, "").toLowerCase();
            if (k && !byUrl.has(k)) byUrl.set(k, Number(d.id));
          }
          const byContentHash = useContentReuse
            ? await storage.getAcceptedContentHashMap(companyId)
            : null;
          const resolution = resolveFrozenCorpus(
            snap.map((s) => ({ documentId: s.documentId, url: s.url, contentHash: s.contentHash })),
            { acceptedIds, byUrl, byContentHash },
            useContentReuse,
          );
          const allow = new Set<number>(resolution.resolvedIds);
          const filtered = accepted.filter((d: any) => allow.has(Number(d.id)));
          if (filtered.length > 0) {
            const via = useContentReuse && resolution.resolvedByContent > 0
              ? ` (${resolution.resolvedByContent} re-resolved by content_hash/url)` : "";
            console.log(`[${companyName}] P1 frozen snapshot (fw=${framework.id}): reusing exactly ${filtered.length}/${accepted.length} locked accepted documents${via}`);
            accepted = filtered;
          } else {
            console.warn(`[${companyName}] P1 frozen snapshot (fw=${framework.id}) referenced ${snap.length} docs but none are in the current accepted set — falling back to full accepted set`);
          }
        }
      } catch (snapErr: any) {
        console.warn(`[${companyName}] P1 frozen-snapshot reuse-load failed (non-fatal), using full accepted set: ${snapErr?.message}`);
      }
    }
    console.log(`[${companyName}] Skipping discovery (RESUME): operating on ${accepted.length} persisted accepted documents`);
    discoveryResult = { documents: accepted, diagnostics: {}, issuerProfile: undefined } as any;
  } else discoveryResult = await searchCompanyDocuments({
    companyName,
    companyId,
    companyDomain: company.domain,
    isin: company.isin,
    ticker: company.ticker,
    sector: company.sector,
    country: company.country,
    // FW25 FIX 2: manual pins (company.pinnedDocuments) are ALWAYS preserved and lead;
    // this framework's own auto-pins are appended, deduped, and the combined list is
    // capped to perCompanyDocCap so another framework's / stale pins never bloat THIS
    // run's corpus. undefined when empty, preserving the prior "no pins" behaviour.
    pinnedUrls: (() => {
      const combined = buildPinnedUrlsForRun({
        manualPins: (company.pinnedDocuments as string[]) || [],
        frameworkAutoPins: getFrameworkAutoPins((company as any).autoPinnedByFramework, (framework as any).id),
        cap: frameworkPerCompanyDocCap(framework as any),
      });
      return combined.length > 0 ? combined : undefined;
    })(),
    framework,
    trustedSources,
    searchDepth,
    queryVariants,
    peerCompanyNames,
    companyRow: company, // 40-G: pass full row for cached domain family + FIGI fields
    evidenceKeywords: aggregatedEvidenceKeywords, // Instruction 46
    qualifyingInstances: aggregatedQualifyingInstances, // B4: qualifyingInstance-derived queries (UNIONed with generic set)
    // PR 1 · Change 1b: forward the retrieval_v2 workspace flag so the
    // ranker can apply subsidiary/vintage/press-page penalties. Same read
    // pattern used by the 1a latest-primary-disclosure verification below.
    retrievalV2: settings.retrieval_v2 === "true",
  });

  console.log(`[${companyName}] Discovery found ${discoveryResult.documents.length} accepted documents`);

  // ─── PR 1 · Change 1a: verify latest primary disclosure ──────────────────
  // Gated behind the `retrieval_v2` workspace flag. When enabled, we check
  // whether the discovered corpus contains the LATEST primary regulatory
  // disclosure for this issuer's jurisdiction; for anything missing we fire
  // ONE targeted follow-up search and merge the results back into the corpus
  // so the downstream ranker/gate can score them alongside the original set.
  if (!skipDiscovery && settings.retrieval_v2 === "true") {
    const currentYear = new Date().getUTCFullYear();
    // company.exchange is not a stored column today; pass null. Country
    // handles the audit-driven cases (Unilever GB, Kering FR) directly.
    const requirements = getRequirementsForJurisdiction(
      (company.country || null),
      null,
      currentYear,
    );
    // Issuer's own verified domains — lets the verifier trust first-party
    // foreign-language / generic-labelled statutory filings (e.g. a Korean
    // issuer's "Business Report" on its own host) and bypass the English-centric
    // tier gate for own-host documents.
    const issuerDomains = [
      company.domain,
      discoveryResult.effectiveDomain,
      ...((company as any).relatedDomains || (company as any).related_domains || []),
    ]
      .filter(Boolean)
      .map((d: string) => d.replace(/^www\./, "").toLowerCase());
    const check = verifyLatestPrimaryDisclosure(
      discoveryResult.documents,
      requirements,
      companyName,
      issuerDomains,
    );

    if (check.missing.length > 0) {
      console.log(
        `[${companyName}] Missing primary disclosures: ${check.missing.map(r => r.label).join(", ")}`
      );

      let queriesFired = 0;
      for (const query of check.targetedQueries) {
        try {
          const extra = await runTargetedDisclosureQuery(query, companyName);
          queriesFired++;
          if (extra.length > 0) {
            // Merge into corpus WITHOUT recomputing ranking — new docs slot in
            // via the same tier/priority path used by the rest of discovery.
            discoveryResult.documents.push(...extra);
            console.log(
              `[${companyName}] Targeted query yielded ${extra.length} candidates for repair`
            );
          }
        } catch (e: any) {
          console.warn(
            `[${companyName}] Targeted Sonar query failed: ${e?.message}`
          );
        }
      }

      // Record which requirements were missing for telemetry.
      discoveryResult.diagnostics = {
        ...discoveryResult.diagnostics,
        primaryDisclosureRepair: {
          missing: check.missing.map(r => r.id),
          queriesFired,
        },
      };
    }
  }

  // ─── E / G: completeness-driven re-search of framework-required doc types ──
  // Both are OPT-IN (default OFF) and default-preserving: when neither flag is
  // set, no extra searches run and behaviour is byte-for-byte unchanged. The
  // required doc types come EXCLUSIVELY from the framework definition
  // (framework.requiredDocTypes) — never hardcoded. Candidates are merged into
  // discoveryResult.documents so they flow through the SAME gate + fetch
  // machinery as the rest of discovery. Each lane runs through a BOUNDED worker
  // pool (never unbounded Promise.all) so peak concurrent load stays capped.
  //
  // Coordination (E → G → D): a single per-run `researchedDocTypes` set tracks
  // every doc type already searched this turn. G subtracts it (so it never
  // repeats a type E already researched). D (RC6 readiness retry) re-fetches
  // already-discovered DEAD primaries, whereas E/G research types with NO
  // candidate at all — disjoint by construction; when RC6 is enabled the
  // readiness-retry lane is additionally recorded as covering those gaps so G
  // will not double-fetch them.
  if (!skipDiscovery && (eDeepSecondPassEnabled() || gMandatoryCompletenessResearchEnabled())) {
    const requiredDocTypes = ((framework as any).requiredDocTypes as string[] | null) || [];
    const researchedDocTypes = new Set<string>();
    // When RC6 readiness retry is on, it will cover its own (dead-primary) gaps;
    // record nothing extra here beyond the shared set, but the flag makes the
    // coordination explicit and keeps G from re-searching what D handles.
    const rc6Active = rc6CorpusReadinessRetryEnabled();

    // Runs one completeness-research lane: compute still-missing required types,
    // subtract what was already researched this turn, then fire bounded targeted
    // searches and merge the hits back into the corpus.
    const runResearchLane = async (lane: "E" | "G", concurrency: number): Promise<number> => {
      const missing = computeMissingRequiredDocTypes(requiredDocTypes, discoveryResult.documents);
      const toResearch = planCompletenessResearch({ missing, alreadyResearched: researchedDocTypes });
      if (toResearch.length === 0) return 0;
      console.log(`[${companyName}] ${lane} completeness re-search: ${toResearch.length} missing required doc type(s)${lane === "G" && rc6Active ? " (RC6 active — dead-primary gaps handled by readiness retry)" : ""}`);
      let merged = 0;
      await runBoundedPool(toResearch, concurrency, async (docType) => {
        researchedDocTypes.add(docType.trim().toLowerCase());
        try {
          const q = buildDocTypeResearchQuery(companyName, docType);
          const extra = await runTargetedDisclosureQuery(q, companyName);
          if (extra.length > 0) {
            discoveryResult.documents.push(...extra);
            merged += extra.length;
          }
        } catch (e: any) {
          console.warn(`[${companyName}] ${lane} completeness re-search failed for "${docType}": ${e?.message}`);
        }
      });
      return merged;
    };

    try {
      let eMerged = 0;
      let gMerged = 0;
      // E first — deep second pass aimed at gaps still visible after the first
      // pass. G second — mandatory sweep over whatever is STILL missing.
      if (eDeepSecondPassEnabled()) {
        eMerged = await runResearchLane("E", eDeepSecondPassConcurrency());
      }
      if (gMandatoryCompletenessResearchEnabled()) {
        gMerged = await runResearchLane("G", gMandatoryCompletenessResearchConcurrency());
      }
      discoveryResult.diagnostics = {
        ...discoveryResult.diagnostics,
        completenessResearch: {
          requiredDocTypeCount: requiredDocTypes.length,
          researchedDocTypes: Array.from(researchedDocTypes),
          eMergedCandidates: eMerged,
          gMergedCandidates: gMerged,
        },
      } as any;
    } catch (e: any) {
      console.warn(`[${companyName}] completeness re-search lane error (non-fatal): ${e?.message}`);
    }
  }

  // Persist an auto-detected domain back to the company record so future runs
  // (and the Domains dashboard) have it, and so contamination heuristics can
  // rely on a stored domain. Only write when the company had no domain set and
  // discovery confidently auto-detected one.
  if (
    discoveryResult.domainAutoDetected &&
    discoveryResult.effectiveDomain &&
    !company.domain
  ) {
    try {
      await storage.updateCompany(companyId, workspaceId, {
        domain: discoveryResult.effectiveDomain,
      });
      // Keep the in-memory company object in sync for the rest of this run
      (company as any).domain = discoveryResult.effectiveDomain;
      console.log(`[${companyName}] Persisted auto-detected domain: ${discoveryResult.effectiveDomain}`);
    } catch (e: any) {
      console.warn(`[${companyName}] Failed to persist auto-detected domain: ${e.message}`);
    }
  }

  // Step 3: Store discovered documents in DB (company-level, no frameworkId in uniqueness)
  // U17: Provenance classifier replaces the earlier hostname-only rule. This
  // classifies regulator-hosted issuer filings (SEC EDGAR / SEDAR+ / MSA
  // Register / etc.) as issuer content when the target company's ticker or
  // distinctive name tokens appear in the title/content, and rejects
  // third-party PDFs that merely mention the company (e.g. Proteus training
  // material) as third_party. The pre-U17 hostname-only rule mis-tagged the
  // former as third_party (under-scoring) and accepted the latter (crowd-out).
  // Own-site anchor. Gated by DOMAIN_PSL_ANCHORING (default OFF):
  //  - ON  : resolve the stored domain to its registrable domain (eTLD+1) via the
  //          PSL. A bare public suffix ("com.qa"), malformed, or empty value
  //          yields "" and is flagged — so own-site anchoring falls back to the
  //          un-anchored path instead of silently matching an entire TLD.
  //  - OFF : pre-#79 naive behaviour EXACTLY (lowercase + strip a leading www.).
  let companyDomainLower: string;
  if (domainPslAnchoringEnabled()) {
    const parsedCompanyDomain = parseRegistrableDomain(company.domain);
    companyDomainLower = parsedCompanyDomain.registrable ?? "";
    if (company.domain && !parsedCompanyDomain.valid) {
      console.warn(
        `[domain] company ${(company as any).id ?? "?"} has an invalid stored domain ${JSON.stringify(company.domain)} ` +
          `(${parsedCompanyDomain.reason}); own-site anchoring disabled for this run.`,
      );
    }
  } else {
    companyDomainLower = (company.domain || "").replace(/^www\./, "").toLowerCase();
  }
  const relatedDomainsLower = ((company as any).relatedDomains || (company as any).related_domains || [])
    .map((d: string) => (d || "").replace(/^www\./, "").toLowerCase())
    .filter(Boolean);
  const companyAliases = deriveAliases((company as any).name || "", (company as any).ticker || null);
  // §4.1 DEFENSIVE FALLBACK: even if the durable anchor-wiring in discovery.ts has
  // not yet persisted (older companies, resume paths, or a discovery error), derive
  // the provenance anchors from the already-resolved FMP identity so Rule 1's
  // deterministic host match can still fire. Pure + non-destructive: fills BLANK
  // native values only, never overrides a resolved native domain/ticker, and only
  // unions the FMP registrable host into related_domains.
  const fmpAnchorsForClassify = deriveFmpAnchors({
    nativeDomain: companyDomainLower || null,
    nativeTicker: (company as any).ticker || null,
    relatedDomains: relatedDomainsLower,
    fmpWebsite: (company as any).fmpWebsite ?? (company as any).fmp_website ?? null,
    fmpSymbol: (company as any).fmpSymbol ?? (company as any).fmp_symbol ?? null,
  });
  const classifyCompanyDomain = companyDomainLower || fmpAnchorsForClassify.domain || "";
  const classifyCompanyTicker = ((company as any).ticker || fmpAnchorsForClassify.ticker || null) as string | null;
  // Union the FMP registrable host into relatedDomainsLower so the concentration
  // heuristic and BOTH classifier passes below see it (array is mutated downstream).
  if (fmpAnchorsForClassify.relatedDomains) {
    for (const d of fmpAnchorsForClassify.relatedDomains) {
      const norm = (d || "").replace(/^www\./, "").toLowerCase().trim();
      if (norm && !relatedDomainsLower.includes(norm)) relatedDomainsLower.push(norm);
    }
  }
  if (fmpAnchorsForClassify.changed) {
    console.log(
      `[${companyName}] §4.1 defensive FMP anchors for classify ->` +
      `${fmpAnchorsForClassify.domain !== undefined ? ` domain=${fmpAnchorsForClassify.domain}` : ""}` +
      `${fmpAnchorsForClassify.ticker !== undefined ? ` ticker=${fmpAnchorsForClassify.ticker}` : ""}` +
      `${fmpAnchorsForClassify.relatedDomains !== undefined ? ` related_domains+=fmp-host` : ""}`
    );
  }
  // R2 (2026-09-04): resolve SEC CIK once per company so the provenance
  // classifier can perform CIK-path matches on Q4 Inc CDN URLs. Country/ISIN
  // gate inside resolveCikForCompany prevents non-US issuers from resolving
  // to a US-listed namesake (FM-4).
  const companySecCik = await resolveCikForCompany({
    companyName: (company as any).name || "",
    ticker: (company as any).ticker || null,
    country: (company as any).country || null,
    isin: (company as any).isin || null,
  });
  if (companySecCik) {
    console.log(`[${companyName}] SEC CIK resolved: ${companySecCik}`);
  }
  // R5c (2026-09-04): per-company IR-platform tenant propagation cache.
  // Shared between the discovery-time and after-fetch classifier calls
  // below so that a title-identity match on ONE Q4/MZiQ URL propagates the
  // (platform, tenant) binding to sibling URLs seen later in the same run.
  //
  // Two-pass sweep to make tenant propagation order-independent:
  //   Pass 1 classifies every URL; a title match on an IR-platform URL adds
  //   the tenant to the cache. Pass 2 reclassifies only URLs that landed as
  //   third_party on IR-platform hosts, giving them a chance to hit the cache
  //   now that all sibling tenants are known. This closes the specific gap
  //   observed in iter-14 where the pipeline's discovery-order surfaced a
  //   non-titled URL before the titled one, so the first-pass tenant match
  //   hadn't fired yet.
  //
  // See provenance.ts::classifyProvenance R5c comment for the full rationale.
  // Fix 1b: Domain-concentration heuristic.
  // If discovery returned >=5 documents with >=60% on a single host, promote that
  // host to an issuer-domain candidate for this run and raise a proposal for admin
  // review. This fires in two structurally-distinct cases:
  //   (a) No primary domain is set (!companyDomainLower) — the original case: the
  //       concentrated host is likely the issuer's own site (acronym domains,
  //       ccTLD variants) that the brand-token fallback missed.
  //   (b) A primary domain IS set, but the concentrated host is an unregistered
  //       SUBDOMAIN of it (host.endsWith('.' + companyDomainLower)) that is not yet
  //       in relatedDomainsLower — e.g. esg.<domain> or reports.<domain>. The
  //       provenance classifier can't tag such URLs as issuer content until the
  //       subdomain is promoted, so we promote it here for the run and propose it.
  // Neither case hardcodes any company/topic names.
  if (!skipDiscovery) {
    const allDocs = discoveryResult.documents;
    if (allDocs.length >= 5) {
      const hostBuckets = new Map<string, number>();
      for (const doc of allDocs) {
        try {
          const h = new URL(doc.url).hostname.replace(/^www\./, "");
          hostBuckets.set(h, (hostBuckets.get(h) || 0) + 1);
        } catch {}
      }
      for (const [host, count] of hostBuckets) {
        const ratio = count / allDocs.length;
        if (ratio < 0.60 || count < 5) continue;
        // Determine which triggering case (a) or (b) applies to this host.
        const isSubdomainOfCompany =
          !!companyDomainLower &&
          host !== companyDomainLower &&
          host.endsWith("." + companyDomainLower);
        const qualifies =
          !companyDomainLower || (isSubdomainOfCompany && !relatedDomainsLower.includes(host));
        if (qualifies) {
          // Candidate: promote to relatedDomains for this run
          if (!relatedDomainsLower.includes(host)) {
            relatedDomainsLower.push(host);
            console.log(
              `[${companyName}] Fix 1b: domain-concentration heuristic promoted "${host}" ` +
              `(${count}/${allDocs.length} docs, ${Math.round(ratio * 100)}%) to issuer-domain candidate` +
              `${isSubdomainOfCompany ? ` (subdomain of ${companyDomainLower})` : ""}.`
            );
            // Raise a domain proposal for admin review
            try {
              const { db: dbConc } = await import("../db.js");
              const { sql: sqlConc } = await import("drizzle-orm");
              await dbConc.execute(sqlConc`
                INSERT INTO company_domain_proposals
                  (company_id, proposal_type, current_value, proposed_value, sources, confidence, u17_impact_docs_flipped, status)
                VALUES (
                  ${companyId},
                  'domain_concentration',
                  ${JSON.stringify({ domain: companyDomainLower || null })},
                  ${JSON.stringify({ domain: host })},
                  ${JSON.stringify({ trigger: 'concentration_heuristic', ratio: Math.round(ratio * 100), docCount: count, totalDocs: allDocs.length })},
                  'high',
                  ${count},
                  'pending'
                )
                ON CONFLICT DO NOTHING
              `);
            } catch (propErr: any) {
              console.warn(`[${companyName}] Fix 1b: failed to raise domain proposal: ${propErr.message}`);
            }
          }
          break; // only promote the single most concentrated host
        }
      }
    }
  }

  const irTenantCache = new Map<string, IrTenantBinding>();
  // Domain-policy overrides (2026-11): loaded once per run, threaded into every
  // classifyProvenance call the SAME way as knownIrTenants. An empty map is
  // inert (classifier reproduces pre-feature behaviour).
  const domainPolicyMap = await storage.getDomainPolicyMap(workspaceId);
  type FirstPassEntry = {
    doc: typeof discoveryResult.documents[number];
    firstProv: ReturnType<typeof classifyProvenance>;
  };
  const firstPass: FirstPassEntry[] = [];
  // Resume: docs are already persisted — do not re-upsert them.
  for (const doc of (skipDiscovery ? [] : discoveryResult.documents)) {
    const firstProv = classifyProvenance({
      url: doc.url,
      title: doc.title,
      content: null,
      companyDomain: classifyCompanyDomain,
      relatedDomains: relatedDomainsLower,
      companyName: (company as any).name || null,
      companyTicker: classifyCompanyTicker,
      companyAliases,
      companyIsin: (company as any).isin || null,
      companySecCik,
      knownIrTenants: irTenantCache,
      domainPolicies: domainPolicyMap,
    });
    if (firstProv.boundIrTenant) {
      console.log(`[${companyName}] R5c: bound IR tenant ${firstProv.boundIrTenant.platform}:${firstProv.boundIrTenant.tenantId} via ${firstProv.boundIrTenant.confirmedBy}`);
    }
    firstPass.push({ doc, firstProv });
  }

  let r5cPass2Upgrades = 0;
  for (const entry of firstPass) {
    const { doc, firstProv } = entry;
    let prov = firstProv;
    // R5c pass-2 reclassification. Only reclassify third_party URLs that live
    // on an IR-platform host — no other class is affected by the tenant cache.
    if (
      firstProv.provenance === "third_party" &&
      firstProv.irPlatformHost &&
      irTenantCache.size > 0
    ) {
      const second = classifyProvenance({
        url: doc.url,
        title: doc.title,
        content: null,
        companyDomain: classifyCompanyDomain,
        relatedDomains: relatedDomainsLower,
        companyName: (company as any).name || null,
        companyTicker: classifyCompanyTicker,
        companyAliases,
        companyIsin: (company as any).isin || null,
        companySecCik,
        knownIrTenants: irTenantCache,
        domainPolicies: domainPolicyMap,
      });
      if (second.provenance === "issuer") {
        r5cPass2Upgrades++;
        prov = second;
      }
    }
    const type = inferDocumentType(doc.url);
    const sourceType = provenanceToSourceType(prov.provenance);
    await storage.upsertDocument({
      companyId,
      url: doc.url,
      title: doc.title,
      type,
      gateVerdict: "accept",
      gateReason: `Priority: ${doc.priority}, Lane: ${doc.lane}; provenance=${prov.provenance} (${prov.reason})`,
      sourceType,
    });
  }
  if (r5cPass2Upgrades > 0) {
    console.log(`[${companyName}] R5c: pass-2 tenant-cache reclassification upgraded ${r5cPass2Upgrades} URLs from third_party to issuer`);
  }

  // Step 3b: Cross-workspace document reuse — if content already exists in
  // document_content (from another workspace's fetch), link it immediately
  // so we don't re-fetch the same URL.
  const reusedCount = await storage.linkExistingContent(companyId);
  if (reusedCount > 0) {
    console.log(`[${companyName}] Reused ${reusedCount} documents from global content cache (cross-workspace)`);

    // CONTAMINATION FIX: cache-linked documents are marked 'needs_verify' (not
    // 'ok') because the global content cache is shared by URL across ALL
    // companies — a shared-CDN URL fetched for another issuer (e.g. a Pfizer
    // 10-K on s206.q4cdn.com) must NOT be silently trusted for this company.
    // Run the SAME issuer verification used in the fetch loop, but on the
    // already-cached content (no network re-fetch). Own-domain docs fast-path
    // to 'ok' with no LLM cost, exactly like the fetch loop.
    const toVerify = await storage.getDocumentsNeedingVerification(companyId);
    let reuseKept = 0, reuseRejected = 0;
    for (const d of toVerify) {
      const content = d.content || "";
      if (content.length <= 50) {
        // No usable cached content — drop back to normal fetch path.
        await storage.recordFetchFailure(companyId, d.url, "empty_cached_content");
        continue;
      }
      // Proposal A: post-fetch aboutness (lenient hard-reject floor only).
      const reuseAbout: AboutnessResult | null = ABOUTNESS_ENABLED
        ? scoreAboutness(content, companyName, companyAliases, peerCompanyNames) : null;
      if (reuseAbout?.decision === "reject") {
        console.warn(`[${companyName}] REUSE ABOUTNESS reject (top=${reuseAbout.topOther}×${reuseAbout.topOtherHits}, target×${reuseAbout.targetHits}): ${d.url.slice(0, 80)}`);
        await storage.recordVerificationReject(companyId, d.url, `aboutness_reject — about ${reuseAbout.topOther}`, batchId);
        reuseRejected++;
        continue;
      }
      // P2.3 (competitor-dominance admission hard reject): a cache-linked document
      // whose body is dominated by a KNOWN LISTED workspace peer (peer mentions ≫
      // target, target not anchored in the opening) is almost certainly the peer's
      // own disclosure shared on a common CDN — it must never be silently linked to
      // this issuer (the Vodafone-in-Iberdrola bug). Stricter than the lenient
      // aboutness floor above, but conservative: it fires only when the dominator is
      // a listed peer, so it cannot reject a target-owned doc that merely name-drops
      // competitors. Behind ADMISSION_COMPETITOR_DOMINANCE (default ON).
      if (
        reuseAbout &&
        p2CompetitorDominanceAdmissionEnabled() &&
        isCompetitorDominated(reuseAbout, peerCompanyNames, p2CompetitorDominanceMinRatio())
      ) {
        console.warn(`[${companyName}] REUSE COMPETITOR-DOMINANCE reject (peer=${reuseAbout.topOther}×${reuseAbout.topOtherHits}, target×${reuseAbout.targetHits}): ${d.url.slice(0, 80)}`);
        await storage.recordVerificationReject(companyId, d.url, `competitor_dominance_reject — about ${reuseAbout.topOther}`, batchId);
        reuseRejected++;
        continue;
      }
      if (!shouldVerifyDocument({ url: d.url, verifiedDomain: company.domain, platformHosts })) {
        await storage.markLinkedDocumentVerified(companyId, d.url);
        reuseKept++;
        continue;
      }
      try {
        const vr = await verifyDocumentCompany(
          {
            name: companyName,
            isin: company.isin,
            sector: company.sector,
            country: company.country,
            ticker: company.ticker,
            verifiedDomain: company.domain,
          },
          { url: d.url, title: d.title, content }
        );
        if (vr.verdict === "match") {
          await storage.markLinkedDocumentVerified(companyId, d.url);
          reuseKept++;
        } else if (vr.verdict === "error") {
          // Fail-safe: same cheap name-mention heuristic as the fetch loop.
          const contentLower = content.toLowerCase();
          const companyNameLower = companyName.toLowerCase();
          const nameWords = companyNameLower
            .split(/[\s,\.\-&]+/)
            .filter(w => w.length >= 4 && !['inc', 'ltd', 'plc', 'corp', 'group', 'the', 'and', 'company', 'limited', 'corporation', 'holdings', 'international'].includes(w));
          // Proposal A: generalised fallback — aboutness (when enabled) subsumes
          // the raw name-mention test: keep iff the target is mentioned and the
          // doc is not clearly about another entity.
          const fallbackMentions = reuseAbout
            ? reuseAbout.targetHits > 0
            : ((companyNameLower.length >= 4 && contentLower.includes(companyNameLower))
              || nameWords.some(w => contentLower.includes(w)));
          if (fallbackMentions) {
            console.warn(`[${companyName}] REUSE VERIFY ERROR (${vr.reason}); kept via name-mention fallback: ${d.url.slice(0, 80)}`);
            await storage.markLinkedDocumentVerified(companyId, d.url);
            reuseKept++;
          } else {
            console.warn(`[${companyName}] REUSE VERIFY ERROR (${vr.reason}); no name mention — rejected: ${d.url.slice(0, 80)}`);
            await storage.recordVerificationReject(companyId, d.url, `error — ${vr.reason}`, batchId);
            reuseRejected++;
          }
        } else {
          const issuer = vr.detectedIssuer ? `: ${vr.detectedIssuer}` : '';
          console.warn(`[${companyName}] REUSE POST-FETCH REJECT (${vr.verdict}${issuer}): ${d.url.slice(0, 80)} — ${vr.reason}`);
          await storage.recordVerificationReject(companyId, d.url, `${vr.verdict}${issuer} — ${vr.reason}`, batchId);
          reuseRejected++;
        }
      } catch (e: any) {
        // On unexpected error, reject conservatively to avoid contamination.
        console.warn(`[${companyName}] REUSE VERIFY EXCEPTION; rejected: ${d.url.slice(0, 80)} — ${e?.message?.slice(0, 120)}`);
        await storage.recordVerificationReject(companyId, d.url, `error — verify exception`, batchId);
        reuseRejected++;
      }
    }
    if (toVerify.length > 0) {
      console.log(`[${companyName}] Reuse verification: ${reuseKept} kept, ${reuseRejected} rejected (of ${toVerify.length})`);
    }
  }

  // Save discovery diagnostics (includes coverage metric).
  // IMPORTANT: preserve the bounded-retry counter (autoReexam) that lives in the
  // SAME jsonb column. A re-examination run re-enters the fetch phase, and if we
  // blindly overwrote discoveryDiagnostics here we would wipe autoReexam.count
  // back to 0 every pass — defeating the bound and risking an infinite retry
  // loop. Read-merge so the counter survives across re-fetches.
  // Resume: no fresh discovery diagnostics — keep the persisted ones untouched.
  if (!skipDiscovery) {
    const priorDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
    const merged: any = { ...discoveryResult.diagnostics };
    if (priorDiag.autoReexam) merged.autoReexam = priorDiag.autoReexam;
    // Instruction 50 — Persist retrieval diagnostics into the same jsonb
    // column so the gate report / snapshot can inspect per-company retrieval
    // decisions (query counts, domains searched, registry hits, entity
    // verification, filtering pipeline) without a new schema column. The
    // RetrievalDiagnostics module has existed since Instruction 46 but its
    // output was never persisted, so gate-time diagnosis of zero-scoring
    // companies (Barclays fw8, Mizuho fw3, MUFG fw3) had no data to work
    // from. This makes future gate reports self-describing.
    if ((discoveryResult as any).retrievalDiagnostics) {
      merged.retrievalDiagnostics = (discoveryResult as any).retrievalDiagnostics;
      // R6a: also copy IR-platform tenants to top level of discoveryDiagnostics
      // so buildIRPlatformSeedQueries can read `companyRow.discoveryDiagnostics.irPlatformTenants`
      // without having to descend into retrievalDiagnostics.
      const rd = (discoveryResult as any).retrievalDiagnostics;
      if (rd?.irPlatformTenants && Array.isArray(rd.irPlatformTenants)) {
        // Union with any previously-persisted tenants so we accumulate across runs.
        const prior: any[] = Array.isArray(priorDiag.irPlatformTenants) ? priorDiag.irPlatformTenants : [];
        const merged_tenants = new Map<string, any>();
        for (const t of prior) if (t?.platform && t?.tenant) merged_tenants.set(`${t.platform}:${t.tenant}`, t);
        for (const t of rd.irPlatformTenants) if (t?.platform && t?.tenant) merged_tenants.set(`${t.platform}:${t.tenant}`, t);
        merged.irPlatformTenants = Array.from(merged_tenants.values());
      }
    }
    if ((discoveryResult as any).issuerProfile) {
      // Only summary fields — do not persist the full profile (large).
      const p: any = (discoveryResult as any).issuerProfile;
      // FIX 2 — ISSUER_SUMMARY_FROM_DIAGNOSTICS (default-on, telemetry-only).
      // The previous code built this summary from the IssuerProfile object,
      // which has neither a `status:"verified"` domain state (the type only
      // has "accepted"/"rejected", so the filter ALWAYS returned 0) nor a
      // `resolutionPath` field (it lives on ProfileDiagnostics, so it was
      // ALWAYS []). The correct, already-computed values are on the
      // ProfileDiagnostics object, which was persisted verbatim onto
      // merged.retrievalDiagnostics.issuerProfile a few lines above. Read
      // from there so the sidecar summary matches retrievalDiagnostics.
      // Falls back to the old (buggy) read when the diagnostics object is
      // absent or the flag is off, so behaviour is otherwise unchanged.
      // ZERO scoring impact — telemetry only.
      merged.issuerProfileSummary = buildIssuerProfileSummary(
        p,
        merged?.retrievalDiagnostics,
        isIssuerSummaryFromDiagnosticsEnabled(),
      );
    }
    await storage.updateCompany(companyId, workspaceId, {
      discoveryDiagnostics: merged,
    });
  }

  // Log coverage level for monitoring
  const coverage = discoveryResult.diagnostics.coverage;
  if (coverage) {
    console.log(`[${companyName}] Document coverage: ${coverage.coverageLevel} | Tier1: ${coverage.tier1Count}, Tier2: ${coverage.tier2Count}, Tier3: ${coverage.tier3Count}`);
    if (coverage.coverageLevel === "minimal" || coverage.coverageLevel === "low") {
      console.warn(`[${companyName}] LOW COVERAGE WARNING: Missing ${coverage.missingTier1Types.join(", ") || "key filings"}. Results may be unreliable.`);
    }
  }

  // ─── Corpus Validity Check (framework-aware) ─────────────────────────────
  // Detect when the corpus is composed entirely of the wrong document types for
  // the framework. A high fetch ratio alone is insufficient when the framework's
  // declared document/data requirements are absent. This keeps corpus validity
  // framework-driven and recall-first.
  let corpusValidityWarning: string | null = null;
  {
    // TOPIC-AGNOSTIC CORPUS VALIDITY CHECK
    // The expected document types and data patterns are defined at framework-definition
    // time (by the builder) and stored on the framework record. The code here simply
    // REFERENCES those fields. No topic knowledge lives in this code path.
    const frameworkDocTypes = (framework as any).requiredDocTypes as string[] | null;
    const frameworkDataPatterns = coerceDataPatterns((framework as any).dataPatterns);

    // Build the expected-type label from the framework's declared doc types
    const expectedLabel = frameworkDocTypes && frameworkDocTypes.length > 0
      ? frameworkDocTypes.join(" / ")
      : (framework.topicDescription || framework.name || "topic-relevant document");

    // Build the content-test regex from the framework's declared data patterns
    // Precision fix: require ≥2 distinct dataPatterns to hit the corpus text before
    // declaring hasRequiredDataDoc = True. A single stray keyword no longer passes.
    let contentPattern: RegExp | null = null;
    let useDistinctHitsPath = false;
    if (frameworkDataPatterns && frameworkDataPatterns.length > 0) {
      useDistinctHitsPath = true;
      // contentPattern kept as fallback for the per-doc check below
      contentPattern = new RegExp(`(?:${frameworkDataPatterns.join("|")})`, "i");
    } else {
      // Instruction 21c: No legacy fallback. If a framework has no dataPatterns,
      // derive a generic content check from its topic description words.
      // This is topic-agnostic — no hardcoded climate/AI/slavery branches.
      const topic = (framework.topicDescription || framework.name || "").toLowerCase();
      const topicWords = topic.split(/\s+/).filter(w => w.length > 4).slice(0, 8);
      if (topicWords.length > 0) {
        contentPattern = new RegExp(topicWords.join("|"), "i");
      }
    }

    // Load real content from DB (the same JOIN the analyze phase uses)
    const docsWithContent = await storage.getFetchedDocuments(companyId);

    // Fail-safe: if we genuinely couldn't load any readable content, do NOT flag suspect.
    const anyContentReadable = docsWithContent.some(d => (d.content || "").length >= 200);

    // A document "counts" only if its actual fetched content contains framework data.
    // A matching title alone is NOT sufficient.
    if (contentPattern && anyContentReadable && docsWithContent.length >= 5) {
      let hasDataDoc = false;

      if (useDistinctHitsPath && frameworkDataPatterns) {
        // Precision: require ≥2 distinct dataPatterns to match across the corpus.
        // This prevents a single stray keyword from passing the check.
        hasDataDoc = docsWithContent.some(d => {
          const content = d.content || "";
          if (content.length < 200) return false;
          const distinctHits = frameworkDataPatterns.filter(p => {
            try { return new RegExp(p, "i").test(content); } catch { return false; }
          }).length;
          return distinctHits >= 2;
        });
      } else {
        // Legacy path: single alternation regex
        hasDataDoc = docsWithContent.some(d => {
          const content = d.content || "";
          if (content.length < 200) return false;
          return contentPattern!.test(content);
        });
      }

      if (!hasDataDoc) {
        corpusValidityWarning =
          `Corpus lacks framework-relevant DATA for "${expectedLabel}": ${docsWithContent.length} documents fetched, ` +
          `none contain the expected figures/targets in their text (titles may match, content does not). ` +
          `Likely discovery-composition failure — score should be treated as low-coverage.`;
        console.warn(`[${companyName}] CORPUS VALIDITY WARNING: ${corpusValidityWarning}`);
      }
    }

    // Persist the validity warning in diagnostics (or clear stale warning if check passed)
    const priorDiag2 = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
    if (corpusValidityWarning) {
      // P4a: Write coverageLevel directly into the coverage sub-object that the API reads
      // (api.ts reads discoveryDiagnostics.coverage.coverageLevel). The old coverageLevelOverride
      // field was never consumed. Now we set both for backward compat.
      const existingCoverage = priorDiag2.coverage || {};
      await storage.updateCompany(companyId, workspaceId, {
        discoveryDiagnostics: {
          ...priorDiag2,
          corpusValidityWarning,
          coverageLevelOverride: "suspect",
          // R2: always carry a reason on the coverage object so a suspect company
          // never shows a blank gaps field in the dashboard. The corpus-validity
          // warning IS the reason here; preserve any pre-existing sourcing reason.
          coverage: {
            ...existingCoverage,
            coverageLevel: "suspect",
            sourcingSuspectReason: corpusValidityWarning || existingCoverage.sourcingSuspectReason,
          },
        } as any,
      });
    } else if (priorDiag2.corpusValidityWarning) {
      // Clear stale warning from a previous run (company now has valid content)
      const { corpusValidityWarning: _removed, coverageLevelOverride: _cov, ...rest } = priorDiag2;
      await storage.updateCompany(companyId, workspaceId, {
        discoveryDiagnostics: rest as any,
      });
    }
  }

  if (cancelCheck?.()) {
    // Cancelled mid-fetch (post-discovery): restore last completed state if one
    // exists instead of degrading to 'idle'. See restore-completed.ts / company 145.
    // Scope to THIS framework so a different framework's completed score can't leak.
    await restoreCompanyToLastCompleted(companyId, { frameworkId: framework.id, fallbackStatus: "idle" });
    return { fetchedCount: 0, totalAccepted: discoveryResult.documents.length };
  }

  // Step 4: Fetch ALL accepted documents — loop until EVERY doc is resolved (ok or dead)
  // Analysis will NOT start until zero documents remain in "pending" status.
  // Own-site anchor — gated by DOMAIN_PSL_ANCHORING (default OFF). ON: PSL
  // registrable domain; OFF: pre-#79 naive (lowercase + strip leading www.).
  const companyDomain = domainPslAnchoringEnabled()
    ? parseRegistrableDomain(company.domain).registrable ?? ""
    : company.domain?.replace(/^www\./, "").toLowerCase() || "";

  // Fix 4 (Fetch Stability) + Fix 3 (Content-Drift Closure):
  // Before re-fetching, check if any pending docs already have content in the
  // deduplicated document_content table from a prior successful fetch.
  // This makes the accepted set converge AND eliminates content-level drift:
  // a doc that ever fetched successfully is reused with its STORED content
  // (not re-fetched, which could yield slightly different text due to page updates).
  // This is the "discover-once → re-score" principle applied at the document level.
  const contentCache = new Map<string, string>(); // URL → cached content for this run
  try {
    const pendingBefore = (await storage.getAcceptedDocuments(companyId)).filter(d => d.fetchStatus === "pending");
    let cacheHits = 0;
    for (const doc of pendingBefore) {
      const cached = await storage.getContentByUrl(doc.url);
      if (cached && cached.length > 50) {
        await storage.recordFetchSuccess(companyId, doc.url, cached, getExtractionCompleteness(doc.url));
        contentCache.set(doc.url, cached);
        cacheHits++;
      }
    }
    if (cacheHits > 0) {
      console.log(`[${companyName}] FETCH-CACHE: reused ${cacheHits} previously-fetched documents (stability + content-drift fix)`);
    }
  } catch (cacheErr: any) {
    console.warn(`[${companyName}] Fetch-cache reuse failed (non-fatal): ${cacheErr.message}`);
  }

  let newFetchCount = 0;
  let totalFetched = 0;
  let pass = 0;
  const MAX_PASSES = 4; // Each pass gives pending docs another attempt (3 failures = dead)
  let fetchBudgetExceeded = false;

  // Fix 2a: Host-history-aware browser-first routing.
  // Track per-host empty/transient failure counts across all docs for this company.
  // When a host accumulates >= HOST_FAIL_THRESHOLD failures, subsequent docs on
  // that host skip the HTTP-first path and go straight to browser rendering.
  const HOST_FAIL_THRESHOLD = parseInt(process.env.HOST_FAIL_THRESHOLD || "3", 10);
  const hostFailHistory = new Map<string, number>();
  {
    // Seed from already-dead/inaccessible docs for this company (from previous batches / passes)
    const { db: dbImport } = await import("../db.js");
    const { sql: sqlImport } = await import("drizzle-orm");
    try {
      const rows = await dbImport.execute(sqlImport`
        SELECT regexp_replace(url, '^https?://([^/]+)/.*', '\\1') as host, COUNT(*) as cnt
        FROM documents
        WHERE company_id = ${companyId}
          AND failure_reason IN ('fetch_returned_empty', 'transient', 'inaccessible')
          AND fetch_status IN ('dead', 'inaccessible')
        GROUP BY host
      `);
      for (const row of rows.rows as any[]) {
        if (row.host && Number(row.cnt) >= HOST_FAIL_THRESHOLD) {
          hostFailHistory.set(row.host, Number(row.cnt));
        }
      }
    } catch (e: any) {
      console.warn(`[${companyName}] Fix 2a: host-history seeding failed (non-fatal): ${e.message}`);
    }
  }

  while (true) {
    pass++;
    if (cancelCheck?.()) {
      // Operation-scoped cancellation: give every URL we never got to an EXPLICIT
      // terminal outcome instead of silently leaving it 'pending' (see
      // markUnattemptedCancelled). Non-fatal — a marking failure must not mask the
      // cancellation itself.
      try { await markUnattemptedCancelled(companyId, companyName); }
      catch (e: any) { console.warn(`[${companyName}] cancel-path unattempted-doc marking failed (non-fatal): ${e?.message || e}`); }
      break;
    }

    // ─── FETCH PHASE TIME BUDGET CHECK ──────────────────────────────────
    const elapsed = Date.now() - fetchPhaseStart;
    if (elapsed > effectiveFetchBudgetMs) {
      console.warn(`[${companyName}] Fetch phase budget exceeded (${Math.round(elapsed / 1000)}s > ${Math.round(effectiveFetchBudgetMs / 1000)}s) — proceeding with available documents`);
      fetchBudgetExceeded = true;
      // Force-mark remaining pending docs as dead so we can proceed
      const remainingPending = (await storage.getAcceptedDocuments(companyId)).filter(d => d.fetchStatus === "pending");
      for (const doc of remainingPending) {
        await storage.recordFetchDead(companyId, doc.url, "budget_exceeded");
      }
      if (remainingPending.length > 0) {
        console.warn(`[${companyName}] Force-marked ${remainingPending.length} remaining pending docs as dead (budget exceeded)`);
      }
      break;
    }

    // Re-read from DB each pass to get current state
    const allDocs = await storage.getAcceptedDocuments(companyId);
    const pendingDocs = allDocs.filter((d) => d.fetchStatus === "pending");
    const okDocs = allDocs.filter((d) => d.fetchStatus === "ok");
    const deadDocs = allDocs.filter((d) => d.fetchStatus === "dead");

    totalFetched = okDocs.length;

    // EXIT CONDITION: No more pending documents — all are resolved
    if (pendingDocs.length === 0) {
      console.log(`[${companyName}] All documents resolved: ${okDocs.length} ok, ${deadDocs.length} dead`);
      break;
    }

    // Safety: don't loop forever if something is wrong
    if (pass > MAX_PASSES) {
      console.warn(`[${companyName}] Max fetch passes (${MAX_PASSES}) reached. ${pendingDocs.length} docs still pending — marking as dead.`);
      // Force-mark remaining pending docs as dead
      for (const doc of pendingDocs) {
        await storage.recordFetchDead(companyId, doc.url, "max_retries_exceeded");
      }
      break;
    }

    console.log(`[${companyName}] Fetch pass ${pass}: ${pendingDocs.length} pending, ${okDocs.length} ok, ${deadDocs.length} dead (elapsed: ${Math.round(elapsed / 1000)}s)`);

    // Priority-sort so the fetch budget is always spent on the most
    // decision-relevant disclosures first (important for doc-heavy issuers whose
    // WAF PDFs are slow and may exceed the budget):
    //   1. High-value content: primary filings + universal disclosure containers
    //      + framework-specific document types (from requiredDocTypes/evidenceKeywords).
    //   2. Company-domain documents.
    //   3. PDFs over HTML.
    // Low-value periodic filings (old 10-Qs) and generic product/marketing pages
    // therefore sink to the bottom and are the first to be dropped on budget.
    // 41-A: Framework-agnostic fetch prioritisation.
    // Universal filings — apply to any framework, always.
    const FILINGS_BASE = "10-?k|20-?f|40-?f|annual.?report|integrated.?report|def.?14a|proxy";
    // Cross-topic disclosure containers — these host any framework's disclosure.
    // Contains NO topic-specific terms — only document container types.
    const UNIVERSAL_DISCLOSURE = "esg\\b|sustainability.?report|integrated.?report|csr.?report|responsibility.?report";
    // Framework-specific patterns come EXCLUSIVELY from framework.requiredDocTypes
    // and framework.evidenceKeywords — no hardcoded topic literals.
    const frameworkDocTypesForRank = (framework as any).requiredDocTypes as string[] | null;
    const evidenceKeywords = (framework as any).evidenceKeywords as string[] | null;
    const metaTopic = [
      ...(frameworkDocTypesForRank ?? []),
      ...(evidenceKeywords ?? []).slice(0, 20),  // cap to prevent regex overflow
    ]
      .flatMap(dt => dt.toLowerCase().split(/[\/,\s]+/))
      .map(f => f.trim().replace(/\s+/g, ".?"))
      .filter(f => f.length >= 3)
      .join("|");
    const HIGH_VALUE_RE = new RegExp(
      `${FILINGS_BASE}|${UNIVERSAL_DISCLOSURE}${metaTopic ? "|" + metaTopic : ""}`,
      "i"
    );
    const LOW_VALUE_RE = /10-?q|transcript|glossary|job.?listing|careers?/i;
    const rank = (u: string): number => {
      const s = u.toLowerCase();
      if (LOW_VALUE_RE.test(s)) return -1;
      if (HIGH_VALUE_RE.test(s)) return 2;
      return 0;
    };
    // FIX (pin starvation): manual/auto pins and known-authoritative docs ALWAYS
    // lead the fetch order. They carry lane: pinned / lane: known in gateReason and
    // are explicitly curated (priority -100 at discovery), so they must never be
    // out-ranked by the URL-content heuristics below or starved by the fetch budget
    // on doc-heavy issuers. (Observed: Michelin co145's 15MB pinned registration PDF
    // lives on an Azure blob host — not the company domain, filename matches neither
    // HIGH_VALUE_RE nor LOW_VALUE_RE — so it sorted to rank 0 and sank below dozens
    // of company-domain PDFs among 167 docs, never getting fetched: content_id=NULL.)
    // Lane/priority is framework- and company-generic; no hardcoded names.
    const isPinnedLane = (d: typeof pendingDocs[number]): number => {
      const gr = (((d as any).gateReason) || "").toLowerCase();
      return (gr.includes("lane: pinned") || gr.includes("lane: known")) ? 1 : 0;
    };
    const sortedPending = [...pendingDocs].sort((a, b) => {
      const aPin = isPinnedLane(a), bPin = isPinnedLane(b);
      if (aPin !== bPin) return bPin - aPin;
      const aRank = rank(a.url), bRank = rank(b.url);
      if (aRank !== bRank) return bRank - aRank;
      const aIsCompanyDomain = companyDomain && a.url.toLowerCase().includes(companyDomain) ? 1 : 0;
      const bIsCompanyDomain = companyDomain && b.url.toLowerCase().includes(companyDomain) ? 1 : 0;
      if (aIsCompanyDomain !== bIsCompanyDomain) return bIsCompanyDomain - aIsCompanyDomain;
      const aIsPdf = a.url.toLowerCase().endsWith(".pdf") ? 1 : 0;
      const bIsPdf = b.url.toLowerCase().endsWith(".pdf") ? 1 : 0;
      if (aIsPdf !== bIsPdf) return bIsPdf - aIsPdf;
      return 0;
    });

    // Fetch pending documents with BOUNDED PARALLELISM. The per-document logic
    // (fetch -> verify -> record) is identical to the previous sequential
    // version; only the orchestration is concurrent, capped at
    // INCOMPANY_FETCH_CONCURRENCY so we never overwhelm the shared browser-slot
    // pool or the LLM rate limit. Quality is unchanged: every doc is still
    // fetched and verified with the same checks.

    // 42-F: Batch-scoped circuit breaker for slow hosts.
    // State is shared across companies within a batch. If 3 consecutive fetches
    // from the same host exceed SLOW_FETCH_THRESHOLD_MS, circuit-break that host
    // for the remainder of the batch.
    const SLOW_FETCH_THRESHOLD_MS = 15_000;
    const CIRCUIT_BREAK_THRESHOLD = 3;
    const batchState = opts.batchFetchState ?? newBatchFetchState();
    const { hostSlowFetches, hostCircuitBroken } = batchState;

    const processOne = async (doc: typeof sortedPending[number]): Promise<void> => {
      if (cancelCheck?.()) return;

      // Check budget before starting this document
      if (Date.now() - fetchPhaseStart > effectiveFetchBudgetMs) {
        fetchBudgetExceeded = true;
        return;
      }

      // 41-K: Skip if host is circuit-broken
      let docHost = "";
      try { docHost = new URL(doc.url).hostname; } catch {}

      // Fix B / Fix M: identify issuer-domain documents. All content hosted on
      // the issuer's own domain (PDFs AND HTML pages) is expected to be slow
      // and often lives on WAF-defended hosts. Exempting only PDFs (the old
      // isIssuerPdf guard) left HTML sustainability pages on issuer domains
      // (e.g. vale.com/esg/*, suncor.com/sustainability) vulnerable to the
      // slow-host circuit breaker — 3 slow page loads would trip the breaker
      // and mark every remaining issuer-domain URL as circuit_broken.
      // Fix M: widen the exemption to ALL issuer-domain documents so the
      // circuit breaker never fires for hosts the issuer controls.
      const isPdfDoc = /\.pdf(\?.*)?$/i.test(doc.url);
      const isIssuerHost = (() => {
        if (!docHost) return false;
        const h = docHost.replace(/^www\./, "");
        return h === companyDomainLower ||
          (!!companyDomainLower && h.endsWith("." + companyDomainLower)) ||
          relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith("." + rd)));
      })();
      const isIssuerExempt = isIssuerHost; // Fix M: all issuer-domain docs exempt (not just PDFs)

      if (docHost && hostCircuitBroken.has(docHost) && !isIssuerExempt) {
        console.log(`[${companyName}] 41-K: skipping ${doc.url.slice(0, 60)} (host circuit-broken)`);
        await storage.recordFetchFailure(companyId, doc.url, "circuit_broken");
        return;
      }

      // Fix H: Pre-flight company-relevance check for repair-lane documents.
      // Docs ingested via the 'primary-disclosure-repair' lane come from targeted
      // web searches that can return results about entirely different entities (e.g.
      // bncr.fi.cr — Banco Nacional de Costa Rica — returned when searching for
      // Santander). When the title AND URL contain no distinctive token from the
      // target company, the doc is almost certainly about a different entity.
      // Reject it immediately (without fetching) so it:
      //   (a) does not consume fetch budget;
      //   (b) does not sit in the corpus as 'dead' (which falsely implies a
      //       relevant-but-inaccessible document) and is never retried.
      // This uses the same token logic as Fix G in discovery.ts — keep in sync.
      {
        const docGateReason = ((doc as any).gateReason || '');
        const docLane = (docGateReason.match(/Lane:\s*([^;]+)/i)?.[1] || '').trim();
        if (docLane === 'primary-disclosure-repair') {
          const FIX_H_GENERIC = new Set([
            'bank', 'banks', 'grupo', 'group', 'corp', 'corporation', 'company',
            'companies', 'limited', 'holdings', 'international', 'national',
            'industries', 'industry', 'services', 'service', 'financial', 'capital',
            'management', 'partners', 'resources', 'solutions', 'systems', 'global',
            'technology', 'technologies', 'energy', 'mining', 'retail', 'forest',
            'investment', 'insurance',
          ]);
          const distinctiveH = companyName
            .toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .split(/[\s,\.&\-\(\)\/\+]+/)
            .filter(w => w.length >= 6 && !FIX_H_GENERIC.has(w));
          if (distinctiveH.length > 0) {
            const haystack = (`${(doc as any).title || ''} ${doc.url}`)
              .toLowerCase()
              .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const hasCompanySignal = distinctiveH.some(t => haystack.includes(t));
            if (!hasCompanySignal) {
              console.warn(
                `[${companyName}] Fix H: repair-lane doc has no company token in title/URL — ` +
                `rejecting without fetch: ${doc.url.slice(0, 80)} ` +
                `(tokens checked: ${distinctiveH.join(', ')})`
              );
              await storage.recordVerificationReject(
                companyId,
                doc.url,
                `wrong_entity_by_title — no company token in repair-lane title/URL`,
                batchId
              );
              return;
            }
          }
        }
      }

      try {
        const type = inferDocumentType(doc.url);
        // P5: Force headless for pinned/known URLs (they are high-priority and
        // often on defended/JS-rendered sites like smfg.co.jp).
        const gateReason = ((doc as any).gateReason || "").toLowerCase();
        const isPinnedOrKnown = gateReason.includes("lane: pinned") || gateReason.includes("lane: known");
        // Fix 2a: if this host is known to return empty on HTTP, skip straight to browser.
        // Fix C: issuer-domain PDFs always use the browser path — they sit on
        // WAF-defended hosts where plain HTTP returns 403/empty.
        const historyFails = docHost ? (hostFailHistory.get(docHost) || 0) : 0;
        const forceHeadless2a = isPinnedOrKnown || historyFails >= HOST_FAIL_THRESHOLD || isIssuerExempt;
        if (forceHeadless2a && !isPinnedOrKnown) {
          console.log(`[${companyName}] Fix 2a: forcing headless for ${doc.url.slice(0, 80)} (host ${docHost} has ${historyFails} prior empty/transient failures)`);
        }
        // Wrap processDocument with an operation-scoped per-document deadline.
        // CHANGE (operation-scoped cancellation, item 1) — the per-document budget
        // is now ENFORCED BY CANCELLATION rather than by abandoning the await:
        // createOperationScope arms an AbortController + absolute wall-clock deadline
        // (PER_DOCUMENT_TIMEOUT_MS, VALUE UNCHANGED) combined with the attempt's
        // lifecycle/revocation signal. The scope is threaded into processDocument so
        // that, when the deadline elapses, the underlying operation ABORTS: it
        // withdraws any queued browser-permit request from the parent broker, closes
        // and reaps the browser before releasing the permit, and refuses to persist a
        // late result — instead of silently holding the single browser permit past
        // budget and serialising every other company on the replica (batch-1277 RCA).
        const fetchStart = Date.now();
        const scope = createOperationScope({
          budgetMs: PER_DOCUMENT_TIMEOUT_MS,
          ctx: getDiagContext(),
          label: `[${companyName}] fetch ${doc.url.slice(0, 80)}`,
        });
        let content: string;
        try {
          // Promise.race: whichever settles first wins. whenAborted() rejects with an
          // OperationAbortedError at the deadline; processDocument itself also observes
          // the scope and aborts its in-flight work, so the permit is actually freed.
          //
          // B4/WP12 bytes seam: the fetch+extract is wrapped in the content-hash cache
          // layer, STRICTLY GATED by CACHE_LAYER_POLICY and tenant-isolated by
          // workspaceId + source url. Under the shipped default ("off"), cacheDocument-
          // Fetch runs the compute directly, so this is byte-identical to the bare
          // Promise.race it replaces (same inputs, same result, same error/abort
          // propagation, scope.dispose() still runs in finally). Under "on", a hit for
          // the same {workspace, url} returns the already-extracted text and skips the
          // network fetch AND the downstream pdf-parse / pdftotext / OCR extraction.
          content = await cacheDocumentFetch({
            workspaceId,
            sourceUrl: doc.url,
            compute: () =>
              Promise.race([
                processDocument(doc.url, type, { forceHeadless: forceHeadless2a, scope }),
                scope.whenAborted(`[${companyName}] fetch ${doc.url.slice(0, 80)}`),
              ]),
          });
        } finally {
          scope.dispose();
        }
        // 41-K: Track fetch latency for circuit-breaker
        const fetchElapsed = Date.now() - fetchStart;
        // Fix B: issuer-domain PDFs are expected to be large/slow — they must
        // not count toward tripping the slow-host circuit breaker.
        if (docHost && fetchElapsed >= SLOW_FETCH_THRESHOLD_MS && !isIssuerExempt) {
          const n = (hostSlowFetches.get(docHost) || 0) + 1;
          hostSlowFetches.set(docHost, n);
          if (n >= CIRCUIT_BREAK_THRESHOLD) {
            hostCircuitBroken.add(docHost);
            console.warn(`[${companyName}] 41-K: circuit break: ${docHost} (${n} consecutive slow fetches)`);
          }
        } else if (docHost && !isIssuerExempt) {
          hostSlowFetches.set(docHost, 0); // reset streak on fast fetch
        }

        if (content && content.length > 50) {
          // POST-FETCH VALIDATION: Verify the document content actually relates
          // to the target company. This catches cases where the gate accepted a
          // document based on title/URL, but the actual content is about a
          // different company entirely (e.g. a foreign filing pulled in via a
          // shared investor-relations CDN such as q4cdn.com).
          //
          // Layered policy:
          //  - If the doc is hosted on the company's OWN verified domain, trust
          //    it (fast path, no LLM call).
          //  - Otherwise (no verified domain set, OR host != verified domain),
          //    run an LLM check on the actual content to confirm the issuer.
          //    A document is KEPT only if the LLM confirms it is about THIS
          //    company — so relevant off-domain / shared-CDN documents are
          //    retained, while other companies' documents are rejected.
          const needsVerify = shouldVerifyDocument({ url: doc.url, verifiedDomain: company.domain, platformHosts });

          // Proposal A: post-fetch, pre-grade aboutness scorer. Hard-rejects ONLY
          // documents clearly about another entity (no cover anchoring, ≤1 target
          // mention, another entity ≥ ABOUTNESS_DOMINANCE_REJECT× more frequent).
          // Applies to own-domain docs too (issuer-hosted research on others).
          const about: AboutnessResult | null = ABOUTNESS_ENABLED
            ? scoreAboutness(content, companyName, companyAliases, peerCompanyNames) : null;
          if (about?.decision === "reject") {
            console.warn(`[${companyName}] ABOUTNESS reject (top=${about.topOther}×${about.topOtherHits}, target×${about.targetHits}, dom=${about.dominanceRatio.toFixed(2)}): ${doc.url.slice(0, 80)}`);
            await storage.recordFetchFailure(companyId, doc.url, "aboutness_reject");
          } else if (
            about &&
            p2CompetitorDominanceAdmissionEnabled() &&
            isCompetitorDominated(about, peerCompanyNames, p2CompetitorDominanceMinRatio())
          ) {
            // P2.3 (competitor-dominance admission hard reject) — same generic guard
            // as the cache-reuse path: a freshly-fetched doc dominated by a KNOWN
            // LISTED peer (target not anchored) is the peer's disclosure, not this
            // issuer's. Behind ADMISSION_COMPETITOR_DOMINANCE (default ON).
            console.warn(`[${companyName}] COMPETITOR-DOMINANCE reject (peer=${about.topOther}×${about.topOtherHits}, target×${about.targetHits}): ${doc.url.slice(0, 80)}`);
            await storage.recordFetchFailure(companyId, doc.url, "competitor_dominance_reject");
          } else if (!needsVerify) {
            // On the company's own verified domain — accept without LLM cost.
            await storage.recordFetchSuccess(companyId, doc.url, content, getExtractionCompleteness(doc.url));
            newFetchCount++;
          } else {
            const vr = await verifyDocumentCompany(
              {
                name: companyName,
                isin: company.isin,
                sector: company.sector,
                country: company.country,
                ticker: company.ticker,
                verifiedDomain: company.domain,
              },
              { url: doc.url, title: doc.title, content }
            );

            if (vr.verdict === "match") {
              await storage.recordFetchSuccess(companyId, doc.url, content, getExtractionCompleteness(doc.url));
              newFetchCount++;
            } else if (vr.verdict === "error") {
              // Fail-safe: the verifier itself failed (LLM/parse error). Fall back
              // to the cheap substring heuristic so a transient verifier outage
              // does not silently discard a genuinely relevant document.
              const contentLower = content.toLowerCase();
              const companyNameLower = companyName.toLowerCase();
              const nameWords = companyNameLower
                .split(/[\s,\.\-&]+/)
                .filter(w => w.length >= 4 && !['inc', 'ltd', 'plc', 'corp', 'group', 'the', 'and', 'company', 'limited', 'corporation', 'holdings', 'international'].includes(w));
              // Proposal A: generalised by the aboutness scorer when enabled.
              const fallbackMentions = about
                ? about.targetHits > 0
                : (companyNameLower.length >= 4 && contentLower.includes(companyNameLower)
                  || nameWords.some(w => contentLower.includes(w)));
              if (fallbackMentions) {
                console.warn(`[${companyName}] VERIFY ERROR (${vr.reason}); kept via name-mention fallback: ${doc.url.slice(0, 80)}`);
                await storage.recordFetchSuccess(companyId, doc.url, content, getExtractionCompleteness(doc.url));
                newFetchCount++;
              } else {
                console.warn(`[${companyName}] VERIFY ERROR (${vr.reason}); no name mention — rejected: ${doc.url.slice(0, 80)}`);
                await storage.recordFetchFailure(companyId, doc.url, "verification_failed");
              }
            } else if (
              vr.verdict === "generic" &&
              (content.trim().length < 400 || /enable javascript|requires javascript|请启用javascript|开启javascript/i.test(content))
            ) {
              // "generic-because-empty": the verifier could not determine the issuer
              // because the fetched content was a near-empty / JS-required shell
              // (common for Chinese portals & SPA IR sites whose real content is
              // hydrated client-side). This is NOT proof the document is irrelevant
              // — it is a FETCH problem. Mark it a retryable failure so a later pass
              // (with the browser-render escalation) can recover the real text,
              // instead of permanently discarding the issuer's own disclosure. This
              // is a primary driver of the systematic zero-scoring of Chinese-listed
              // issuers.
              console.warn(`[${companyName}] POST-FETCH generic/empty (likely JS shell) — keeping retryable: ${doc.url.slice(0, 80)} — ${vr.reason}`);
              await storage.recordFetchFailure(companyId, doc.url, "empty_after_render");
            } else {
              // different_company, or genuine generic (real multi-company index /
              // industry page with substantive text) -> TERMINAL reject. Mark the
              // row 'rejected' so it is excluded from scoring AND never retried
              // (avoids repeated re-fetch + repeated LLM verifier cost), and is
              // purged on the next re-discovery.
              const issuer = vr.detectedIssuer ? `: ${vr.detectedIssuer}` : '';
              console.warn(`[${companyName}] POST-FETCH REJECT (${vr.verdict}${issuer}): ${doc.url.slice(0, 80)} — ${vr.reason}`);
              await storage.recordVerificationReject(companyId, doc.url, `${vr.verdict}${issuer} — ${vr.reason}`, batchId);
            }
          }
        } else {
          // Fix 2a/2c: on an empty fetch, update in-run host failure history and, for
          // issuer-domain URLs, record 'inaccessible' (a fetch-layer failure distinct
          // from 'dead') so P3b + auto-reexam treat it as a fetch problem, not absent
          // content. Non-issuer-domain URLs keep the ordinary retryable failure.
          if (docHost) hostFailHistory.set(docHost, (hostFailHistory.get(docHost) || 0) + 1);
          const isIssuerDomainDoc = (() => {
            try {
              const h = new URL(doc.url).hostname.replace(/^www\./, "");
              return (companyDomainLower && (h === companyDomainLower || h.endsWith("." + companyDomainLower))) ||
                relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith("." + rd)));
            } catch { return false; }
          })();
          if (isIssuerDomainDoc) {
            await storage.recordFetchInaccessible(companyId, doc.url, "fetch_returned_empty");
          } else {
            await storage.recordFetchFailure(companyId, doc.url, "fetch_returned_empty");
          }
          // EX04: distinguish a FAILED text-extraction (engine rejected the PDF
          // structure / OCR rejected / timed out) from a genuinely empty document.
          // The processor records the completeness label per URL during extraction;
          // persist it ONLY when the read actually failed ('unknown'/'partial') so
          // the analyze phase can fire one bounded targeted re-retrieval. 'complete'
          // /'empty' are never persisted here, keeping the change verdict-invariant.
          try {
            const ex04Completeness = getExtractionCompleteness(doc.url);
            if (ex04Completeness === "unknown" || ex04Completeness === "partial") {
              await storage.recordExtractionState(companyId, doc.url, ex04Completeness);
            }
          } catch (ecErr) {
            console.warn(`[${companyName}] EX04 completeness persist failed (non-fatal): ${ecErr instanceof Error ? ecErr.message : String(ecErr)}`);
          }
        }
      } catch (error: any) {
        if (isOperationAbortedError(error)) {
          // CHANGE (operation-scoped cancellation, item 1/5) — the per-document
          // deadline elapsed and the operation was ABORTED (permit withdrawn/freed,
          // no late persistence). This is a budget condition, NOT a dead document:
          // record a RETRYABLE failure so the URL stays pending for the deferred
          // sweep / a later pass, rather than marking it permanently dead (which the
          // old withTimeout→TimeoutError path did, losing recoverable documents).
          console.warn(`[${companyName}] Document fetch ABORTED at deadline (${PER_DOCUMENT_TIMEOUT_MS / 1000}s) — keeping retryable: ${doc.url.slice(0, 100)} (${error.reason ?? "deadline_elapsed"})`);
          if (docHost) hostFailHistory.set(docHost, (hostFailHistory.get(docHost) || 0) + 1);
          await storage.recordFetchFailure(companyId, doc.url, "deadline_elapsed");
        } else if (error instanceof TimeoutError) {
          console.warn(`[${companyName}] Document fetch TIMEOUT (${PER_DOCUMENT_TIMEOUT_MS / 1000}s) — marking dead: ${doc.url.slice(0, 100)}`);
          await storage.recordFetchDead(companyId, doc.url, "timeout");
        } else if (error instanceof TransientFetchError) {
          console.warn(`[${companyName}] Transient fetch failure — keeping retryable: ${doc.url.slice(0, 100)} (${error.message})`);
          // Fix 2a: update in-run host failure history on transient failures too.
          if (docHost) hostFailHistory.set(docHost, (hostFailHistory.get(docHost) || 0) + 1);
          await storage.recordFetchFailure(companyId, doc.url, "transient");
        } else if (error instanceof PermanentFetchError) {
          // Classify the permanent failure by HTTP status
          const status = (error as any).statusCode;
          const reason = status === 401 ? "paywall_401" : status === 403 ? "blocked_403" : status === 404 ? "not_found_404" : "blocked_403";
          console.warn(`[${companyName}] Permanent fetch failure (${reason}) — marking dead: ${doc.url.slice(0, 100)} (${error.message})`);
          await storage.recordFetchDead(companyId, doc.url, reason);
        } else {
          // Unknown error — classify from message heuristics
          const msg = (error.message || "").toLowerCase();
          const reason = msg.includes("403") ? "blocked_403" : msg.includes("404") ? "not_found_404" : msg.includes("timeout") ? "timeout" : "transient";
          console.warn(`[${companyName}] Fetch failed (${reason}) for ${doc.url}: ${error.message}`);
          await storage.recordFetchFailure(companyId, doc.url, reason);
        }
      }
    };

    // Run processOne over sortedPending with a fixed-size worker pool. Documents
    // are pulled from a shared cursor so faster docs don't wait on slower ones.
    let cursor = 0;
    const poolSize = Math.max(1, Math.min(INCOMPANY_FETCH_CONCURRENCY, sortedPending.length));
    const runWorker = async (): Promise<void> => {
      while (true) {
        if (cancelCheck?.()) return;
        if (Date.now() - fetchPhaseStart > effectiveFetchBudgetMs) {
          fetchBudgetExceeded = true;
          return;
        }
        const idx = cursor++;
        if (idx >= sortedPending.length) return;
        await processOne(sortedPending[idx]);
      }
    };
    await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
    if (fetchBudgetExceeded) {
      console.warn(`[${companyName}] Fetch budget exceeded during parallel pass — stopping`);
    }

    // If budget exceeded mid-pass, force-kill remaining pending docs
    if (fetchBudgetExceeded) {
      const remainingPending = (await storage.getAcceptedDocuments(companyId)).filter(d => d.fetchStatus === "pending");
      for (const doc of remainingPending) {
        await storage.recordFetchDead(companyId, doc.url, "budget_exceeded");
      }
      if (remainingPending.length > 0) {
        console.warn(`[${companyName}] Force-marked ${remainingPending.length} remaining pending docs as dead (budget exceeded)`);
      }
      break;
    }

    // Brief pause between passes to avoid hammering servers
    if (pass < MAX_PASSES) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  // Fix 2b: PDF-fallback discovery.
  // When >=PDF_FALLBACK_THRESHOLD docs on the company's primary domain are
  // inaccessible/dead with empty-fetch failures, attempt a targeted PDF
  // re-discovery using path-pattern inference from the dead URLs.
  // This generalises to any company whose primary IR/ESG site is a JS SPA
  // that blocks all fetchers — without hardcoding any URLs.
  const PDF_FALLBACK_THRESHOLD = parseInt(process.env.PDF_FALLBACK_THRESHOLD || "5", 10);
  {
    const postFetchDocs = await storage.getAcceptedDocuments(companyId);
    const issuerDeadDocs = postFetchDocs.filter(d => {
      const isInaccessibleOrEmpty = d.fetchStatus === 'inaccessible' ||
        (d.fetchStatus === 'dead' && ((d as any).failureReason === 'fetch_returned_empty' || (d as any).failureReason === 'transient'));
      const isIssuerDomain = (() => {
        try {
          const h = new URL(d.url).hostname.replace(/^www\./, "");
          return h === companyDomainLower || (!!companyDomainLower && h.endsWith("." + companyDomainLower)) ||
            relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith("." + rd)));
        } catch { return false; }
      })();
      return isInaccessibleOrEmpty && isIssuerDomain;
    });

    // Fix I / I.2: Also trigger browser recovery for third-party PDFs with
    // bot-blocking signals. fetchIssuerPdfsWithPrimedSession is already generic —
    // it handles any origin.
    //
    // Fix I.2 (widened signal set): the original Fix I only matched 'blocked_403'
    // and 'timeout'. In practice a JS-challenge / proof-of-work WAF (Cloudflare,
    // Datadog, Incapsula) very often does NOT return a 403 to our HTTP fetcher —
    // it returns an empty or challenge body with a 200, which the fetch layer
    // records as 'fetch_returned_empty' (or 'transient' on a reset). That is
    // exactly what happened to Newmont's gambusino/pngx mirrors: they were 'dead /
    // fetch_returned_empty', so the Fix I trigger never fired and the browser
    // recovery pass was skipped entirely. Widen the match to the full set of
    // bot-block-consistent fetch failures so the recovery pass fires whenever a
    // third-party PDF failed for a reason a real browser could plausibly clear.
    // The pdfCandidates SQL below already includes all these reasons, so no
    // candidate is missed once the pass runs; and the overall attempt budget
    // (15 across origins, issuer-priority first) bounds the added browser cost.
    const BOT_BLOCK_FAILURE_REASONS = new Set([
      'blocked_403', 'timeout', 'fetch_returned_empty', 'transient',
    ]);
    const thirdPartyBotBlockedPdfs = postFetchDocs.filter(d => {
      const failureReason = (d as any).failureReason || '';
      const isBotBlocked = d.fetchStatus === 'dead' && BOT_BLOCK_FAILURE_REASONS.has(failureReason);
      const isPdf = (d.url || '').toLowerCase().endsWith('.pdf');
      const isIssuerDomain = (() => {
        try {
          const h = new URL(d.url).hostname.replace(/^www\./, '');
          return h === companyDomainLower ||
            (!!companyDomainLower && h.endsWith('.' + companyDomainLower)) ||
            relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith('.' + rd)));
        } catch { return false; }
      })();
      return isBotBlocked && isPdf && !isIssuerDomain;
    });

    if (issuerDeadDocs.length >= PDF_FALLBACK_THRESHOLD || thirdPartyBotBlockedPdfs.length > 0) {
      console.log(
        `[${companyName}] Fix 2b/I: ${issuerDeadDocs.length} issuer-domain inaccessible, ` +
        `${thirdPartyBotBlockedPdfs.length} third-party bot-blocked PDF(s) — ` +
        `attempting browser-based PDF recovery.`
      );
      // Fix A: prioritise REAL discovered PDF URLs from the DB over guessed
      // .html→.pdf patterns (guessed URLs rarely exist). Critically, the DB
      // query now retries PDFs that previously FAILED with empty/transient/
      // circuit-broken/timeout reasons — these are the genuine report PDFs on
      // WAF-defended issuer hosts that the browser path can recover, not just
      // untried 'pending' URLs.
      const pdfCandidates: string[] = [];
      try {
        const { db: dbImport } = await import("../db.js");
        const { sql: sqlImport } = await import("drizzle-orm");
        // Fix D: deterministic, RELEVANCE-FIRST ordering. Previously there was no
        // ORDER BY, so PostgreSQL returned rows in arbitrary physical order and the
        // bounded attempt budget could be consumed by low-value PDFs (e.g. IR annual
        // reports) before the topic-relevant sustainability/ESG reports were reached.
        // For a nature/biodiversity framework the substantive disclosures live in the
        // ESG/sustainability/CSR reports, so rank those — and recent years — first.
        // This also makes the highest-value origin (e.g. esg.<domain>) the FIRST one
        // processed, i.e. while the shared browser session is freshest.
        //
        // Fix F: framework-level document priority URL patterns. Fix D's general
        // ESG/sustainability tier is too coarse for issuers that host MANY PDFs on a
        // single ESG subdomain (e.g. esg.<domain>): every URL matches the tier-1
        // regex (the word "esg" is in the host), so they all share tier 1 and then
        // sort alphabetically — pushing the highest-value dedicated disclosures
        // (biodiversity statement, water statement, SDG/TNFD report) past the bounded
        // attempt budget. Fix F adds a framework-defined TIER 0 above Fix D's tier so
        // each framework can promote the specific document types that matter most for
        // ITS topic. The patterns are stored per-framework in
        // framework.documentPriorityUrlPatterns (jsonb array of regex substrings), so
        // this logic stays generic — a climate framework would promote tcfd/transition
        // plans, a water framework its water disclosures, etc. Falls back to a
        // guaranteed non-matching pattern (no-op tier 0) when unconfigured.
        const priorityPatterns: string[] = Array.isArray((framework as any).documentPriorityUrlPatterns)
          ? ((framework as any).documentPriorityUrlPatterns as string[])
              .filter((p: string) => typeof p === "string" && p.length > 0)
              .slice(0, 20)
          : [];
        const priorityRegex = priorityPatterns.length > 0
          ? `(${priorityPatterns.join("|")})`
          : "(?!x)x"; // guaranteed non-matching pattern → tier 0 is a no-op
        const pdfRows = await dbImport.execute(sqlImport`
          SELECT url FROM documents
          WHERE company_id = ${companyId}
            AND (url LIKE '%.pdf' OR type = 'pdf')
            AND (
              fetch_status = 'pending'
              OR fetch_status = 'inaccessible'
              OR (fetch_status = 'dead' AND failure_reason IN ('fetch_returned_empty', 'transient', 'circuit_broken', 'timeout', 'blocked_403'))
            )
          -- Ordering tiers:
          --   tier-0: framework-configurable priorityRegex (documentPriorityUrlPatterns).
          --           This is the ONLY topical prioritisation. Each framework declares the
          --           URL substrings that identify its highest-value dedicated disclosures
          --           (e.g. a nature framework promotes biodiversity/water/tnfd; a climate
          --           framework tcfd/transition-plan; a modern-slavery framework its own).
          --   tier-1: recency (recent report years first).
          --   tier-2: alphabetical (stable, deterministic).
          -- NOTE: a hardcoded ESG-topic regex tier previously sat between tier-0 and recency.
          -- It was removed because it silently deprioritised documents for any NON-ESG
          -- framework, making the recovery ordering topic-specific. Topical prioritisation is
          -- now entirely framework-configurable via documentPriorityUrlPatterns (tier-0).
          ORDER BY
            (CASE WHEN url ~* ${priorityRegex} THEN 0 ELSE 1 END),
            (CASE WHEN url ~* '(2026|2025|2024|2023)' THEN 0 ELSE 1 END),
            url
          LIMIT 40
        `);
        for (const row of pdfRows.rows as any[]) {
          if (row.url && !pdfCandidates.includes(row.url)) pdfCandidates.push(row.url);
        }
      } catch {}
      // Then append guessed HTML→PDF patterns from dead HTML URLs (lower priority)
      for (const doc of issuerDeadDocs) {
        const htmlUrl = doc.url;
        const pdfGuess = htmlUrl.replace(/\.html?(\?.*)?$/, ".pdf");
        if (pdfGuess !== htmlUrl && !pdfCandidates.includes(pdfGuess)) {
          pdfCandidates.push(pdfGuess);
        }
      }

      let pdfRecovered = 0;

      // Fix 2b/D (pre-browser recovery): before spending the expensive browser
      // budget, try one cheap, fork-free strategy on each candidate PDF:
      //   Strategy D — a direct Node.js HTTPS GET with a realistic browser header
      //     set + a small random delay. Some WAFs only block Chromium's CDP fetch
      //     fingerprint, not a plain HTTPS client with browser-like headers, so D
      //     recovers those cheaply. (It does NOT defeat a Cloudflare IP/ASN
      //     reputation hard-block — e.g. suncor.com, nestle.com.my — which returns
      //     403 to every server-side client incl. genuine-TLS-fingerprint ones;
      //     those need a residential proxy and fall through to issuer_site_blocked.)
      //   Strategy E (Google webcache) was REMOVED: Google retired the webcache
      //     feature in early 2024, so webcache.googleusercontent.com now returns a
      //     generic "Google Search" stub for every URL — verified 0/N recovery. It
      //     only added a wasted HTTP round-trip per candidate. See processor.ts.
      // Any URL recovered here is recorded immediately and excluded from the
      // browser queue, saving the bounded browser budget for the hard cases.
      // Strategy D never throws and works for any origin — fully generic.
      const preBrowserRecovered = new Set<string>();
      const getOrigin = (u: string) => { try { const p = new URL(u); return p.protocol + "//" + p.host; } catch { return ""; } };
      try {
        const { fetchPdfDirectRetry } = await import("./processor.js") as any;
        for (const pdfUrl of pdfCandidates.slice(0, 40)) {
          try {
            let directText: string | null = null;
            if (typeof fetchPdfDirectRetry === "function") {
              directText = await fetchPdfDirectRetry(pdfUrl, getOrigin(pdfUrl));
            }
            if (directText && directText.length > 200) {
              await storage.recordFetchSuccess(companyId, pdfUrl, directText, getExtractionCompleteness(pdfUrl));
              pdfRecovered++;
              preBrowserRecovered.add(pdfUrl);
              console.log(`[${companyName}] Fix 2b/D: direct-retry recovered ${directText.length} chars from ${pdfUrl.slice(0, 80)}`);
            }
          } catch { /* per-URL non-fatal — fall through to browser recovery */ }
        }
      } catch (preErr: any) {
        console.warn(`[${companyName}] Fix 2b: pre-browser recovery (D) failed to load strategy: ${preErr?.message || preErr}`);
      }

      // Fix 2b (session-primed recovery): group candidates by ORIGIN and recover
      // each origin's PDFs with a SINGLE WAF-primed browser session, reusing the
      // clearance cookie across all direct PDF navigations. This replaces the old
      // per-URL loop that opened a fresh page and re-primed the WAF for every PDF
      // (slow — blew the time budget — and fork-heavy — tripped the launch
      // circuit, so most PDFs were skipped and recorded 'transient'/'dead').
      //
      // The recovery runs OUTSIDE the main fetch-phase budget (it is after the
      // pass loop) and gets its own bounded budget; it also resets the stale
      // browser launch circuit first, so a cooldown left over from the main phase
      // no longer blocks recovery. Generalises to any WAF-defended issuer SPA.
      // URLs already recovered by the pre-browser D/E pass are skipped here.
      const candidatesByOrigin = new Map<string, string[]>();
      for (const pdfUrl of pdfCandidates.slice(0, 40)) {
        if (preBrowserRecovered.has(pdfUrl)) continue; // already recovered by D/E
        let origin: string | null = null;
        try { const u = new URL(pdfUrl); origin = `${u.protocol}//${u.host}`; } catch { origin = null; }
        if (!origin) continue;
        const list = candidatesByOrigin.get(origin) ?? [];
        list.push(pdfUrl);
        candidatesByOrigin.set(origin, list);
      }
      console.log(
        `[${companyName}] Fix 2b: pre-browser recovery (D) recovered ${preBrowserRecovered.size} doc(s); ` +
        `${candidatesByOrigin.size} origin(s) queued for browser recovery.`
      );

      // Fix E: collect a per-URL recovery diagnostic for EVERY candidate and
      // persist it to documents.failure_reason. Railway's log rate-limiter drops
      // the verbose per-document console stream during a scoring burst, so stdout
      // cannot be relied on to explain why an issuer PDF (e.g. esg.tsmc.com) was
      // not recovered. Persisting the reason to the DB makes the next rescore
      // self-diagnosing: query documents.failure_reason to see waf_block /
      // challenge_page / http_404 / budget_exhausted / browser_launch_failure /
      // nav_timeout per URL.
      const recoveryOutcomes: PdfRecoveryOutcome[] = [];
      try {
        // CHANGE 3 — cap total recovery attempts across origins. This was a
        // hard-coded 15, which starved large issuers (e.g. 3i needed ~18 and
        // lost its tail). It is now env-configurable via
        // PDF_RECOVERY_ATTEMPT_BUDGET and defaults higher (40). Highest-priority
        // DB-sourced URLs still come first per the ordering above.
        const attemptBudget = parseInt(process.env.PDF_RECOVERY_ATTEMPT_BUDGET || "40", 10);
        // batch-1277 (B1 follow-up) — the operation-scoped recovery boundary is the
        // extracted, unit-tested runCompanyPdfRecovery helper (see its doc comment
        // for the company-wide-total-vs-per-origin budget semantic change). The
        // recovery window is now the ACTUAL remaining fetch-phase execution budget
        // (deadline - now) derived from the SAME in-process operation deadline this
        // phase already enforces at every document — fetchPhaseStart +
        // FETCH_PHASE_BUDGET_MS — via remainingFetchBudgetMs(). Previously this call
        // omitted `remainingMs`, so the recovery scope degenerated to the
        // PDF_RECOVERY_MAX_BUDGET_MS constant regardless of how much of the
        // company's budget discovery and fetching had already spent. No configured
        // budget is introduced or changed; the PDF_RECOVERY_MAX_BUDGET_MS cap is
        // still applied downstream (min(cap, remainingMs)). The default fetchFn is
        // the REAL fetchIssuerPdfsWithPrimedSession.
        const recoveryRemainingMs = remainingFetchBudgetMs(fetchPhaseStart, effectiveFetchBudgetMs);
        const recoveryResult = await runCompanyPdfRecovery({
          candidatesByOrigin,
          attemptBudget,
          outcomes: recoveryOutcomes,
          remainingMs: recoveryRemainingMs,
          ctx: getDiagContext(),
          label: `[${companyName}] pdf-recovery`,
        });
        if (recoveryResult.aborted) {
          console.warn(`[${companyName}] Fix 2b: company-wide recovery deadline elapsed — remaining origin(s) left retryable`);
        }
        for (const { url: pdfUrl, text: pdfText } of recoveryResult.recovered) {
          if (pdfText && pdfText.length > 200) {
            await storage.recordFetchSuccess(companyId, pdfUrl, pdfText, getExtractionCompleteness(pdfUrl));
            pdfRecovered++;
            console.log(`[${companyName}] Fix 2b: PDF fallback recovered ${pdfText.length} chars from ${pdfUrl.slice(0, 80)}`);
          }
        }
      } catch (pdfErr: any) {
        console.warn(`[${companyName}] Fix 2b: session-primed PDF recovery failed: ${pdfErr?.message || pdfErr}`);
      }
      if (pdfRecovered > 0) {
        console.log(`[${companyName}] Fix 2b: recovered ${pdfRecovered} PDF documents via fallback discovery`);
      }

      // Fix 2b (issuer-site-blocked detection): generalised admin signal.
      // When Fix 2b was triggered, the issuer's own site is majority-blocked, it
      // exposes fewer than 5 successfully-fetched PDFs, AND every recovery strategy
      // (pre-browser D/E + browser session priming) produced nothing, the issuer's
      // primary site is effectively opaque to all fetchers and has no PDF fallback.
      // Raise a proposal so an admin can review that company (any framework) — e.g.
      // to add an alternate mirror or a manual corpus. No company/topic hardcoding.
      try {
        const issuerDomainDocs = postFetchDocs.filter(d => {
          try {
            const h = new URL(d.url).hostname.replace(/^www\./, "");
            return h === companyDomainLower ||
              (!!companyDomainLower && h.endsWith("." + companyDomainLower)) ||
              relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith("." + rd)));
          } catch { return false; }
        });
        const issuerTotalDocs = issuerDomainDocs.length;
        const issuerOkPdfCount = issuerDomainDocs.filter(d =>
          (d as any).type === 'pdf' && d.fetchStatus === 'ok'
        ).length;
        const issuerBlockRate = issuerTotalDocs > 0 ? (issuerDeadDocs.length / issuerTotalDocs) : 0;
        if (
          issuerDeadDocs.length >= PDF_FALLBACK_THRESHOLD &&
          issuerBlockRate >= 0.50 &&
          issuerOkPdfCount < 5 &&
          pdfRecovered === 0
        ) {
          console.log(
            `[${companyName}] Fix 2b: issuer site appears fully blocked and lacks PDF coverage — ` +
            `raised 'issuer_site_blocked' proposal for admin review.`
          );
          const { db: dbBlocked } = await import("../db.js");
          const { sql: sqlBlocked } = await import("drizzle-orm");
          await dbBlocked.execute(sqlBlocked`
            INSERT INTO company_domain_proposals
              (company_id, proposal_type, current_value, proposed_value, sources, confidence, u17_impact_docs_flipped, status)
            VALUES (
              ${companyId},
              'issuer_site_blocked',
              ${JSON.stringify(companyDomainLower || null)},
              ${JSON.stringify({ issuerBlockRate: Math.round(issuerBlockRate * 100) / 100, issuerDeadCount: issuerDeadDocs.length, issuerTotalDocs, issuerOkPdfCount })},
              ${JSON.stringify({ trigger: 'issuer_site_blocked' })},
              'high',
              ${issuerDeadDocs.length},
              'pending'
            )
            ON CONFLICT DO NOTHING
          `);
        }
      } catch (blockedErr: any) {
        console.warn(`[${companyName}] Fix 2b: failed to raise issuer_site_blocked proposal: ${blockedErr?.message || blockedErr}`);
      }

      // Fix E: persist the per-URL recovery diagnostics. One low-volume UPDATE per
      // NON-recovered candidate so we never overwrite a successful fetch's status.
      if (recoveryOutcomes.length > 0) {
        try {
          const { db: diagDb } = await import("../db.js");
          const { sql: diagSql } = await import("drizzle-orm");
          let persisted = 0;
          for (const o of recoveryOutcomes) {
            if (o.ok) continue; // recorded as success via recordFetchSuccess above
            const detail =
              `recovery:${o.reason}` +
              (o.httpStatus ? ` status=${o.httpStatus}` : "") +
              (o.bytes != null ? ` bytes=${o.bytes}` : "");
            await diagDb.execute(diagSql`
              UPDATE documents
                 SET failure_reason = ${detail.slice(0, 200)}
               WHERE company_id = ${companyId}
                 AND url = ${o.url}
            `);
            persisted++;
          }
          const summary = recoveryOutcomes.reduce((acc: Record<string, number>, o) => {
            acc[o.reason] = (acc[o.reason] || 0) + 1; return acc;
          }, {});
          console.log(`[${companyName}] Fix E: persisted ${persisted} recovery diagnostics — ${JSON.stringify(summary)}`);
        } catch (diagErr: any) {
          console.warn(`[${companyName}] Fix E: failed to persist recovery diagnostics: ${diagErr?.message || diagErr}`);
        }
      }
    }
  }

  // ─── CHANGE 5 — Deferred retry sweep ───────────────────────────────────────
  // The main fetch phase and the session-primed recovery phase both mark URLs
  // dead with a budget reason ("budget_exceeded" / "budget_exhausted") when a
  // per-run budget is exhausted BEFORE the URL was ever genuinely attempted. By
  // this point those budgets are freed (recovery has finished). Re-attempt those
  // budget-starved URLs ONCE more, with low concurrency and a hard wall-clock
  // cap, so a large issuer's tail (e.g. 3i's ~74 docs) is not permanently lost
  // to a transient budget cap. Fully bounded: at most DEFERRED_RETRY_MAX_DOCS
  // documents, DEFERRED_RETRY_BUDGET_MS wall-clock, DEFERRED_RETRY_CONCURRENCY in
  // flight — and it retries ONLY budget-reason deaths (never real 401/403/404),
  // so it can neither loop nor re-punish permanently-dead URLs. Successful
  // recoveries flip to 'ok' (so they are not re-selected); failures leave the
  // existing dead status/reason untouched.
  try {
    const DEFERRED_RETRY_MAX_DOCS = parseInt(process.env.DEFERRED_RETRY_MAX_DOCS || "40", 10);
    const DEFERRED_RETRY_BUDGET_MS = parseInt(process.env.DEFERRED_RETRY_BUDGET_MS || "120000", 10);
    const DEFERRED_RETRY_CONCURRENCY = Math.max(1, parseInt(process.env.DEFERRED_RETRY_CONCURRENCY || "2", 10));
    if (DEFERRED_RETRY_MAX_DOCS > 0 && DEFERRED_RETRY_BUDGET_MS > 0) {
      const allDocs = await storage.getAcceptedDocuments(companyId);
      // CHANGE (operation-scoped cancellation, item 6) — treat the new cancellation
      // reasons as budget-starved too: admission_timeout (queued recovery gave up the
      // permit wait at the company deadline) and deadline_elapsed (operation aborted
      // before the URL was genuinely attempted). Like budget_exhausted these are NOT
      // real document failures, so the bounded deferred sweep re-attempts them ONCE.
      const budgetReason = /budget_exhausted|budget_exceeded|admission_timeout|deadline_elapsed/i;
      const deferredCandidates = allDocs
        .filter(d => d.fetchStatus === "dead" && budgetReason.test(String((d as any).failureReason || "")))
        .slice(0, DEFERRED_RETRY_MAX_DOCS);
      if (deferredCandidates.length > 0) {
        console.log(`[${companyName}] CHANGE 5: deferred retry sweep — re-attempting ${deferredCandidates.length} budget-starved doc(s) (cap ${DEFERRED_RETRY_MAX_DOCS}, ${Math.round(DEFERRED_RETRY_BUDGET_MS / 1000)}s, conc ${DEFERRED_RETRY_CONCURRENCY})`);
        const sweepDeadline = Date.now() + DEFERRED_RETRY_BUDGET_MS;
        let deferredRecovered = 0;
        let idx = 0;
        const worker = async () => {
          while (idx < deferredCandidates.length && Date.now() < sweepDeadline) {
            const doc = deferredCandidates[idx++]; // synchronous: no double-processing
            const remaining = sweepDeadline - Date.now();
            if (remaining <= 0) break;
            try {
              const type = inferDocumentType(doc.url);
              // CHANGE (operation-scoped cancellation, item 1/5) — bound the deferred
              // re-attempt by the SMALLER of the per-document budget and the remaining
              // sweep wall-clock, enforced by CANCELLATION (scope) so an expired
              // re-attempt withdraws from the broker / frees the permit rather than
              // hanging the sweep. VALUES unchanged (still Math.min(PER_DOCUMENT…,
              // remaining)); only the enforcement mechanism changed.
              const scope = createOperationScope({
                budgetMs: Math.max(1, Math.min(PER_DOCUMENT_TIMEOUT_MS, remaining)),
                ctx: getDiagContext(),
                label: `[${companyName}] deferred-retry ${doc.url.slice(0, 80)}`,
              });
              let content: string;
              try {
                content = await Promise.race([
                  processDocument(doc.url, type, { scope }),
                  scope.whenAborted(`[${companyName}] deferred-retry ${doc.url.slice(0, 80)}`),
                ]);
              } finally {
                scope.dispose();
              }
              // Item 5 — refuse late-result persistence: if the operation was aborted
              // (deadline passed) we must NOT call recordFetchSuccess, even if a
              // straggling result arrived — the URL stays budget-starved/retryable.
              if (content && content.length > 50 && !scope.aborted()) {
                await storage.recordFetchSuccess(companyId, doc.url, content, getExtractionCompleteness(doc.url));
                deferredRecovered++;
                console.log(`[${companyName}] CHANGE 5: deferred retry recovered ${content.length} chars from ${doc.url.slice(0, 80)}`);
              }
            } catch (retryErr: any) {
              // Best-effort extra attempt — leave the existing dead status/reason
              // untouched. Do not re-mark, escalate, or re-queue (no loop). An
              // OperationAbortedError here is expected when the sweep budget elapses.
              console.log(`[${companyName}] CHANGE 5: deferred retry failed for ${doc.url.slice(0, 80)}: ${String(retryErr?.message || retryErr).slice(0, 100)}`);
            }
          }
        };
        const workers = Array.from(
          { length: Math.min(DEFERRED_RETRY_CONCURRENCY, deferredCandidates.length) },
          () => worker()
        );
        await Promise.all(workers);
        console.log(`[${companyName}] CHANGE 5: deferred retry sweep complete — recovered ${deferredRecovered}/${deferredCandidates.length}`);
      }
    }
  } catch (sweepErr: any) {
    console.warn(`[${companyName}] CHANGE 5: deferred retry sweep error: ${sweepErr?.message || sweepErr}`);
  }

  // ─── Change 3 (2026-11): env-gated DEAD FIRST-PARTY fetch recovery ──────────
  // Complements CHANGE 5 (which retries only BUDGET-reason deaths) and Fix 2b
  // (which recovers only PDFs): this retries dead FIRST-PARTY documents of ANY
  // failure reason (timeout / empty / 403 / 404), with an explicit headless-
  // browser fallback for BOTH PDFs and HTML links that fail a direct re-fetch.
  //
  // Entirely OFF by default — behaviour is byte-identical unless
  // FETCH_DEAD_RETRY_ENABLED is set — so it ships dark and is enabled per deploy.
  // Fully bounded: at most FETCH_DEAD_RETRY_MAX_DOCS documents, FETCH_RETRY_MAX
  // attempts each, within the REMAINING fetch budget and the UNCHANGED
  // PER_DOCUMENT_TIMEOUT_MS per attempt (enforced by the operation scope). The
  // direct re-fetch goes through processDocument, which already honours
  // SERPER_RESOLVE_ENABLED for link resolution. Successful recoveries flip to
  // 'ok'; failures leave the existing dead status/reason untouched — no loop, no
  // re-queue, no scoring impact.
  const deadRetryEnabled = ["true", "1"].includes((process.env.FETCH_DEAD_RETRY_ENABLED || "false").toLowerCase());
  if (deadRetryEnabled) {
    try {
      const FETCH_RETRY_MAX = Math.max(1, parseInt(process.env.FETCH_RETRY_MAX || "1", 10));
      const FETCH_DEAD_RETRY_MAX_DOCS = Math.max(0, parseInt(process.env.FETCH_DEAD_RETRY_MAX_DOCS || "25", 10));
      const browserPdfFallback = ["true", "1"].includes((process.env.BROWSER_PDF_FALLBACK_ENABLED || "false").toLowerCase());
      const deadRetryBudgetMs = Math.max(0, effectiveFetchBudgetMs - (Date.now() - fetchPhaseStart));
      if (FETCH_DEAD_RETRY_MAX_DOCS > 0 && deadRetryBudgetMs > 1000) {
        const isIssuerDomainUrl = (u: string): boolean => {
          try {
            const h = new URL(u).hostname.replace(/^www\./, "");
            return (!!companyDomainLower && (h === companyDomainLower || h.endsWith("." + companyDomainLower))) ||
              relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith("." + rd)));
          } catch { return false; }
        };
        const allDocs = await storage.getAcceptedDocuments(companyId);
        const deadFirstParty = allDocs
          .filter(d => d.fetchStatus === "dead" && isIssuerDomainUrl(d.url))
          .slice(0, FETCH_DEAD_RETRY_MAX_DOCS);
        if (deadFirstParty.length > 0) {
          console.log(`[${companyName}] Change 3: dead-first-party recovery — ${deadFirstParty.length} doc(s), retryMax=${FETCH_RETRY_MAX}, browserPdfFallback=${browserPdfFallback}, budget=${Math.round(deadRetryBudgetMs / 1000)}s`);
          const deadline = Date.now() + deadRetryBudgetMs;
          let recovered = 0;
          // Resolve the browser-fallback primitives lazily, only when enabled.
          let pfFn: ((u: string, s?: any) => Promise<string>) | null = null;
          let bfFn: ((u: string, s?: any) => Promise<string>) | null = null;
          if (browserPdfFallback) {
            try {
              const proc = await import("./processor.js") as any;
              pfFn = typeof proc.fetchPdfViaBrowser === "function" ? proc.fetchPdfViaBrowser : null;
              bfFn = typeof proc.fetchWithBrowser === "function" ? proc.fetchWithBrowser : null;
            } catch { /* fallback unavailable — direct retry only */ }
          }
          for (const doc of deadFirstParty) {
            if (Date.now() >= deadline) break;
            const isPdf = /\.pdf(\?|$)/i.test(doc.url);
            for (let attempt = 1; attempt <= FETCH_RETRY_MAX; attempt++) {
              if (Date.now() >= deadline) break;
              const remaining = deadline - Date.now();
              const scope = createOperationScope({
                budgetMs: Math.max(1, Math.min(PER_DOCUMENT_TIMEOUT_MS, remaining)),
                ctx: getDiagContext(),
                label: `[${companyName}] dead-retry ${doc.url.slice(0, 80)}`,
              });
              let content = "";
              try {
                // 1) direct re-fetch (processDocument has its own browser escalation).
                content = await Promise.race([
                  processDocument(doc.url, inferDocumentType(doc.url), { scope }),
                  scope.whenAborted(`[${companyName}] dead-retry ${doc.url.slice(0, 80)}`),
                ]);
                // 2) explicit headless-browser fallback for PDFs/links still empty.
                if ((!content || content.length <= 50) && !scope.aborted()) {
                  if (isPdf && pfFn) content = await pfFn(doc.url, scope);
                  else if (!isPdf && bfFn) content = await bfFn(doc.url, scope);
                }
              } catch {
                content = "";
              } finally {
                scope.dispose();
              }
              if (content && content.length > 50 && !scope.aborted()) {
                await storage.recordFetchSuccess(companyId, doc.url, content, getExtractionCompleteness(doc.url));
                recovered++;
                console.log(`[${companyName}] Change 3: recovered ${content.length} chars from ${doc.url.slice(0, 80)} (attempt ${attempt})`);
                break; // this doc is recovered — stop retrying it
              }
            }
          }
          console.log(`[${companyName}] Change 3: dead-first-party recovery complete — recovered ${recovered}/${deadFirstParty.length}`);
        }
      }
    } catch (deadRetryErr: any) {
      console.warn(`[${companyName}] Change 3: dead-first-party recovery error: ${deadRetryErr?.message || deadRetryErr}`);
    }
  }

  // ─── One-Hop PDF Harvest (P2a + Fix 3: headless DOM + latest-year bias) ────────
  // When a fetched company-domain page is index-like (many links, little substantive text),
  // extract same-domain/CDN PDF links whose anchor text matches the framework topic.
  // Fix 3: Also try headless-rendered DOM for JS-rendered IR pages (SMFG class).
  // Fix 3: Prefer latest-year reports (2024/2023) over older ones.
  try {
    const fetchedOkDocs = await storage.getFetchedDocuments(companyId);
    const topicPattern = new RegExp(
      (framework.topicDescription || framework.name || "sustainability")
        .toLowerCase().split(/\s+/).filter(w => w.length > 3).slice(0, 5).join("|"),
      "i"
    );
    let harvestedCount = 0;
    const MAX_HARVEST = 5;
    const currentYear = new Date().getFullYear();
    const recentYearPattern = new RegExp(`(${currentYear}|${currentYear - 1}|${currentYear - 2})`);

    for (const doc of fetchedOkDocs) {
      if (harvestedCount >= MAX_HARVEST) break;
      if (!companyDomain || !doc.url.toLowerCase().includes(companyDomain)) continue;
      if (/\.pdf(\?|$)/i.test(doc.url)) continue; // Already a PDF
      let content = doc.content || "";

      // Fix 3: If the fetched content is too short (likely a JS-rendered page where
      // the real links are in the DOM), try fetching the page with the headless browser
      // to get the rendered HTML with actual PDF links. This is the SMFG case.
      const linkMatches = content.match(/href=["'][^"']*\.pdf[^"']*/gi) || [];
      if (linkMatches.length < 2 && content.length < 2000) {
        // Likely a JS-rendered IR page — try headless render for link extraction
        try {
          const rendered = await processDocument(doc.url, "html");
          if (rendered && rendered.length > content.length) {
            // processDocument returns text, not HTML. We need the raw HTML for link extraction.
            // Instead, do a targeted headless fetch just for links.
            content = rendered; // Use whatever we got
          }
        } catch { /* non-fatal */ }
      }

      // Re-check for PDF links in the (possibly headless-rendered) content
      const allLinkMatches = content.match(/href=["'][^"']*\.pdf[^"']*/gi) || [];
      if (allLinkMatches.length < 1) continue;

      // Collect all candidate PDFs with year info for sorting
      const pdfCandidates: Array<{ url: string; year: number; anchor: string }> = [];
      for (const link of allLinkMatches.slice(0, 20)) {
        const hrefMatch = link.match(/href=["']([^"']+)/i);
        if (!hrefMatch) continue;
        let pdfUrl = hrefMatch[1];
        // Resolve relative URLs
        if (pdfUrl.startsWith("/")) {
          try { pdfUrl = new URL(pdfUrl, doc.url).href; } catch { continue; }
        }
        if (!/\.pdf(\?|$)/i.test(pdfUrl)) continue;
        // Must be same domain or common CDN
        const pdfHost = (() => { try { return new URL(pdfUrl).hostname; } catch { return ""; } })();
        const isSameDomain = pdfHost.includes(companyDomain) ||
          /ctfassets\.net|q4cdn\.com|s3\.amazonaws\.com/i.test(pdfHost);
        if (!isSameDomain) continue;
        // Check if anchor text or URL matches framework topic
        const anchorText = link.toLowerCase();
        if (!topicPattern.test(anchorText) && !topicPattern.test(pdfUrl.toLowerCase())) continue;
        // Extract year from URL or anchor for recency sorting
        const yearMatch = (pdfUrl + " " + anchorText).match(/(20[12]\d)/g);
        const year = yearMatch ? Math.max(...yearMatch.map(Number)) : 0;
        pdfCandidates.push({ url: pdfUrl, year, anchor: anchorText });
      }

      // Fix 3: Sort by year descending (prefer latest reports)
      pdfCandidates.sort((a, b) => b.year - a.year);

      for (const candidate of pdfCandidates) {
        if (harvestedCount >= MAX_HARVEST) break;
        const existing = await storage.getDocumentByUrl(companyId, candidate.url);
        if (!existing) {
          const yearLabel = candidate.year > 0 ? ` (${candidate.year})` : "";
          await storage.addDiscoveredDocument(companyId, candidate.url, `PDF harvest${yearLabel}: ${candidate.url.split("/").pop()}`, "first_party");
          harvestedCount++;
        }
      }
    }
    if (harvestedCount > 0) {
      console.log(`[${companyName}] ONE-HOP PDF HARVEST: discovered ${harvestedCount} new PDFs from landing pages (latest-year preferred)`);
    }
  } catch (harvestErr: any) {
    console.warn(`[${companyName}] PDF harvest failed (non-fatal): ${harvestErr.message}`);
  }

  // Final count
  const finalDocs = await storage.getAcceptedDocuments(companyId);
  totalFetched = finalDocs.filter(d => d.fetchStatus === "ok").length;
  const totalDead = finalDocs.filter(d => d.fetchStatus === "dead").length;
  const totalDiscovered = finalDocs.length;

  console.log(`[${companyName}] Fetch phase complete: ${totalFetched} fetched, ${newFetchCount} new this run (${Math.round((Date.now() - fetchPhaseStart) / 1000)}s elapsed${fetchBudgetExceeded ? ', BUDGET EXCEEDED' : ''})`);

  // 3.4a — RETRIEVAL FUNNEL INSTRUMENTATION (default-off
  // RETRIEVAL_FUNNEL_INSTRUMENTATION). ADDITIVE/behaviour-preserving: pure
  // accumulation of discovered → fetched → extracted counts (plus per-vehicle
  // fetch failures) emitted to the run log. Never alters a verdict or the corpus.
  // Flag off → not even computed, so byte-for-byte today's behaviour.
  if (retrievalFunnelInstrumentation()) {
    try {
      const funnel = new RetrievalFunnel();
      funnel.countDiscovered(totalDiscovered);
      funnel.countFetched(totalFetched);
      // "Extracted" = fetched docs that produced usable text (extractionState not
      // a failure); fall back to fetched-ok when extractionState is absent.
      const extractedCount = finalDocs.filter((d) =>
        d.fetchStatus === "ok" &&
        (d as any).extractionState !== "failed" &&
        (d as any).extractionState !== "empty",
      ).length;
      funnel.countExtracted(extractedCount);
      for (const d of finalDocs) {
        if (d.fetchStatus === "dead") funnel.countFailure((d as any).type || "unknown");
      }
      console.log(`[${companyName}] [Funnel][3.4a] ${JSON.stringify(funnel.toJSON())}`);
    } catch (funnelErr: any) {
      console.warn(`[${companyName}] [Funnel][3.4a] instrumentation failed (non-fatal): ${funnelErr?.message}`);
    }
  }

  // ─── Persist a fetch-coverage signal ───────────────────────────────────────
  // A low score backed by thin retrieval (most key docs `dead`) should be
  // visibly distinguishable from a genuine low score. We merge a `fetchCoverage`
  // block into the existing discoveryDiagnostics jsonb (no schema migration) so
  // the UI/export can show "X of Y fetched" and flag low-evidence results.
  try {
    const fetchRatio = totalDiscovered > 0 ? totalFetched / totalDiscovered : 0;
    // Did any Tier-1 (primary filing) document fail to fetch?
    const deadDocs = finalDocs.filter(d => d.fetchStatus === "dead");
    const deadTier1 = deadDocs.some(d => /10-?k|20-?f|annual.?report|integrated.?report|def.?14a|proxy.?statement/i.test((d.url + " " + (d.title || "")).toLowerCase()));
    // Raw fetch-coverage weakness (discovery links that failed). Retained for
    // transparency, but NOT sufficient on its own to declare low evidence.
    const fetchWeakness = totalFetched < 3 || fetchRatio < 0.5 || (deadTier1 && fetchRatio < 0.7);
    // Corpus-aware low-evidence: a result is only genuinely low-evidence if the
    // USABLE corpus we actually retrieved is thin. A large corpus (e.g. a
    // multi-million-char filer) is never low-evidence even when many ancillary
    // discovery links went dead — those dead links don't reduce the evidence we
    // have. This keeps `lowEvidence` consistent with the auto-reexam thin-corpus
    // gate (AUTO_REEXAM_MAX_CHARS) so a company can never be lowEvidence=true yet
    // simultaneously skipped as a "thick corpus" legitimate zero.
    let corpusChars = 0;
    try { corpusChars = await storage.getCorpusCharCount(companyId); } catch { /* non-fatal */ }
    const corpusThin = corpusChars < AUTO_REEXAM_MAX_CHARS;
    const lowEvidence = fetchWeakness && corpusThin;
    // P3b: Surface "found but unretrievable" — identify first-party docs that were
    // discovered (relevant to the topic) but died on fetch. This converts a false "No"
    // into an actionable "exists, unread" diagnostic.
    // P4 fix: (a) use actual failureReason from the document record,
    //         (b) exclude speculatively constructed probe-lane URLs (only include
    //             documents from actual search results or pinned sources).
    const unretrievableFirstParty = deadDocs
      .filter(d => {
        const urlLower = (d.url || "").toLowerCase();
        // First-party: on the company's own domain
        if (!companyDomain || !urlLower.includes(companyDomain)) return false;
        // P4b: Provenance-based probe exclusion. The lane is stored in gateReason
        // as "Priority: X, Lane: <lane_name>". Exclude speculative probe-lane URLs
        // (constructed from topic lexicon, never found by a search engine).
        const gateReason = ((d as any).gateReason || "").toLowerCase();
        if (gateReason.includes("lane: topic-probe-url") || gateReason.includes("lane: probe")) return false;
        return true;
      })
      .map(d => ({
        url: d.url,
        title: d.title || null,
        reason: d.failureReason || "unknown",
        lane: ((d as any).gateReason || "").match(/Lane:\s*([\w-]+)/)?.[1] || "unknown",
      }))
      .slice(0, 10); // Cap at 10 for diagnostics readability

    const existingDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
    await storage.updateCompany(companyId, workspaceId, {
      discoveryDiagnostics: {
        ...existingDiag,
        fetchCoverage: {
          documentsFetched: totalFetched,
          documentsDead: totalDead,
          documentsDiscovered: totalDiscovered,
          fetchRatio: Math.round(fetchRatio * 100) / 100,
          deadPrimaryFiling: deadTier1,
          corpusChars,
          corpusThin,
          fetchWeakness,
          lowEvidence,
          budgetExceeded: fetchBudgetExceeded,
          // P3b: "found but unretrievable" — first-party docs that died on fetch
          unretrievableFirstParty: unretrievableFirstParty.length > 0 ? unretrievableFirstParty : undefined,
        },
      } as any,
    });
    if (unretrievableFirstParty.length > 0) {
      console.warn(`[${companyName}] FOUND-BUT-UNRETRIEVABLE: ${unretrievableFirstParty.length} first-party docs discovered but failed to fetch: ${unretrievableFirstParty.map(d => d.url).join(", ")}`);
    }
    if (lowEvidence) {
      console.warn(`[${companyName}] LOW EVIDENCE: only ${totalFetched}/${totalDiscovered} docs fetched (ratio ${Math.round(fetchRatio * 100)}%${deadTier1 ? ', a primary filing failed to fetch' : ''}), thin corpus (${corpusChars} chars) — score may understate true disclosure`);
    } else if (fetchWeakness && !corpusThin) {
      console.log(`[${companyName}] Fetch-coverage weak (ratio ${Math.round(fetchRatio * 100)}%) but corpus is substantial (${corpusChars} chars) — NOT flagged low-evidence`);
    }
  } catch (covErr: any) {
    console.warn(`[${companyName}] Failed to persist fetch-coverage diagnostics (non-fatal): ${covErr.message}`);
  }

  // ─── Instruction 15: Post-fetch validation for recency backfill ────────────
  // Confirm that any backfill_pending URLs actually fetched to ≥200 chars of body.
  // If not, downgrade status to backfill_failed.
  const recencyStatus = discoveryResult.diagnostics?.recencyStatus as Record<string, any> | undefined;
  if (recencyStatus) {
    for (const [docType, status] of Object.entries(recencyStatus)) {
      if (status.status !== "backfill_pending" || !status.backfilledUrl) continue;
      const doc = finalDocs.find(d => d.url === status.backfilledUrl);
      if (doc && doc.fetchStatus === "ok") {
        // Check if content is substantial (will be validated via content length later)
        recencyStatus[docType] = { ...status, status: "backfilled" };
        console.log(`[${companyName}] RECENCY-CHECK: backfill confirmed for "${docType}": ${status.backfilledUrl}`);
      } else {
        recencyStatus[docType] = { ...status, status: "backfill_failed" };
        console.warn(`[${companyName}] RECENCY-CHECK: backfill for "${docType}" failed to fetch (${doc ? doc.fetchStatus : "not found"})`);
      }
    }
    // Persist the updated recencyStatus
    try {
      const priorDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
      priorDiag.recencyStatus = recencyStatus;
      await storage.updateCompany(companyId, workspaceId, { discoveryDiagnostics: priorDiag } as any);
    } catch (e: any) {
      console.warn(`[${companyName}] Failed to persist recencyStatus: ${e.message}`);
    }
  }

  // ─── R1: Corpus-readiness barrier + bounded primary re-fetch ───────────────
  // Readiness reflects HAVING ENOUGH GENUINE OWN-ISSUER FETCHED EVIDENCE TO
  // SCORE — docs hosted on the issuer's own/related domains that fetched OK —
  // NOT whether a title-regex "primary" (PRIMARY_DOC_RE over url+title) was
  // recognised. The old rule refused companies whose only regex-matched
  // "primary" was a dead false-positive even when dozens of real own-issuer
  // disclosures fetched fine (e.g. a Korean issuer's statutory Business Report
  // from its own domain). The barrier still runs the same bounded re-fetch of
  // dead regex-primaries (cheap, can only help), then recomputes readiness on
  // own-issuer fetched evidence. When no own-issuer evidence is present the
  // company is STILL scored (never refused) but flagged for the dashboard
  // low-document-count table via the persisted corpusReadiness.ready=false.
  // Generic: own-issuer hosts are matched structurally against the issuer's own
  // and related domains, never by company/framework name. Default-ON;
  // CORPUS_READINESS_BARRIER="false" makes this a clean no-op.
  let corpusReadiness: { ready: boolean; reason?: string; primariesDiscovered: number; primariesFetched: number; ownIssuerFetched: number; refetchAttempts: number } | undefined;
  if (isCorpusReadinessBarrierEnabled()) {
    try {
      const isPrimary = (d: any) => PRIMARY_DOC_RE.test(((d.url || "") + " " + (d.title || "")).toLowerCase());
      // Own-issuer host test — identical rule to the isIssuerHost block at the
      // top of the fetch loop (~L1295). Reuses companyDomainLower /
      // relatedDomainsLower derived earlier in this same function scope.
      const isOwnIssuerDoc = (d: any): boolean => {
        let host = "";
        try { host = new URL(d.url || "").host.toLowerCase(); } catch { return false; }
        if (!host) return false;
        const h = host.replace(/^www\./, "");
        return h === companyDomainLower ||
          (!!companyDomainLower && h.endsWith("." + companyDomainLower)) ||
          relatedDomainsLower.some((rd: string) => rd && (h === rd || h.endsWith("." + rd)));
      };
      let primaryDocs = finalDocs.filter(isPrimary);
      let primariesFetched = primaryDocs.filter(d => d.fetchStatus === "ok").length;
      let refetchAttempts = 0;
      // Keep the existing bounded re-fetch of dead regex-primaries. If primaries
      // were gate-accepted but NONE fetched, try a small bounded re-fetch — this
      // can only recover evidence; it never gates scoring on its own anymore.
      if (primaryDocs.length > 0 && primariesFetched === 0) {
        console.warn(`[${companyName}] CORPUS-READINESS: ${primaryDocs.length} primary-tier doc(s) gate-accepted but 0 fetched — attempting bounded re-fetch (max ${CORPUS_READINESS_REFETCH_MAX})`);
        // Bounded, cheap re-fetch of the dead primaries via the fork-free direct
        // HTTPS retry (same primitive the post-loop PDF recovery uses). Reuses
        // existing fetch primitives; small configurable bound.
        try {
          const { fetchPdfDirectRetry } = await import("./processor.js") as any;
          const getOrigin = (u: string) => { try { const p = new URL(u); return p.protocol + "//" + p.host; } catch { return ""; } };
          const deadPrimaries = primaryDocs.filter(d => d.fetchStatus !== "ok");
          const refetchTargets = deadPrimaries.slice(0, CORPUS_READINESS_REFETCH_MAX);
          // D — re-fetch one dead primary. Non-throwing; shared by the serial
          // and the bounded-pool paths so both behave identically per URL.
          const refetchOne = async (doc: any): Promise<void> => {
            try {
              let text: string | null = null;
              if (typeof fetchPdfDirectRetry === "function") {
                text = await fetchPdfDirectRetry(doc.url, getOrigin(doc.url));
              }
              if (text && text.length > 200) {
                await storage.recordFetchSuccess(companyId, doc.url, text, getExtractionCompleteness(doc.url));
                console.log(`[${companyName}] CORPUS-READINESS: re-fetch recovered ${text.length} chars from ${doc.url.slice(0, 80)}`);
              }
            } catch { /* per-URL non-fatal */ }
          };
          // D — concurrency cap. Default 1 ⇒ strictly serial (byte-for-byte as
          // before). When >1, run a BOUNDED worker pool (never Promise.all over
          // the whole set) so peak concurrent load stays capped.
          refetchAttempts += refetchTargets.length;
          await runBoundedPool(refetchTargets, rc6CorpusReadinessRetryConcurrency(), async (doc) => {
            await refetchOne(doc);
          });
        } catch (refErr: any) {
          console.warn(`[${companyName}] CORPUS-READINESS: bounded re-fetch primitive unavailable (${refErr?.message || refErr})`);
        }
        // Recompute primaries after the bounded re-fetch.
        const refreshed = await storage.getAcceptedDocuments(companyId);
        primaryDocs = refreshed.filter(isPrimary);
        primariesFetched = primaryDocs.filter(d => d.fetchStatus === "ok").length;
      }
      // Compute own-issuer fetched evidence over the FINAL accepted-docs set
      // (recomputed after any re-fetch, same as primaries above).
      const finalAccepted = (refetchAttempts > 0)
        ? await storage.getAcceptedDocuments(companyId)
        : finalDocs;
      const ownIssuerFetched = finalAccepted.filter(d => d.fetchStatus === "ok" && isOwnIssuerDoc(d)).length;
      // READY when there is at least the minimum of genuine own-issuer fetched
      // evidence. This REPLACES the old "primaries recognised but none fetched"
      // rule entirely.
      const ready = ownIssuerFetched >= CORPUS_READINESS_MIN_OWN_ISSUER_DOCS;
      corpusReadiness = {
        ready,
        reason: ready ? undefined : "primary_not_identified",
        primariesDiscovered: primaryDocs.length,
        primariesFetched,
        ownIssuerFetched,
        refetchAttempts,
      };
      // Persist the recorded reason/state (feeds auto-rerun + UI/export + the
      // dashboard low-document-count flag table). This record must survive to
      // the end of a successful scored run — the analyze phase merges (never
      // overwrites) discoveryDiagnostics, so no re-assert is needed.
      try {
        const priorDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
        priorDiag.corpusReadiness = corpusReadiness;
        await storage.updateCompany(companyId, workspaceId, { discoveryDiagnostics: priorDiag } as any);
      } catch (persErr: any) {
        console.warn(`[${companyName}] CORPUS-READINESS: failed to persist state (non-fatal): ${persErr.message}`);
      }
      if (!ready) {
        console.warn(`[${companyName}] CORPUS-READINESS: no genuine own-issuer fetched evidence (${ownIssuerFetched}/${CORPUS_READINESS_MIN_OWN_ISSUER_DOCS} required; ${primariesFetched}/${primaryDocs.length} regex-primary docs fetched after ${refetchAttempts} re-fetch attempt(s)) — company will still be SCORED and flagged "primary not identified" for review`);
      }
    } catch (barErr: any) {
      console.warn(`[${companyName}] CORPUS-READINESS: barrier check failed (non-fatal, treated as ready): ${barErr.message}`);
    }
  }

  // ─── CORPUS_COVERAGE_BAR_FREEZE (flag 3) + FETCH_FLOOR_REQUIRED_RETRY (flag 4) ──
  // Both default OFF. When ON, before freezing the snapshot we make a BOUNDED set of
  // extra re-fetch attempts at discovered-but-unfetched REQUIRED documents, using
  // the same fork-free direct-HTTPS retry primitive the readiness barrier uses.
  //  • Flag 3 keys "required" off coverage CATEGORIES (default: an annual report AND
  //    a sustainability/climate report), matched by substring against each doc's
  //    title+url, and freezes anyway once the bounded budget is exhausted so the
  //    pipeline never stalls.
  //  • Flag 4 keys "required" off any discovered doc that matches a required category
  //    but did not fetch, and retries those specifically.
  // No company/framework/measure names are hardcoded (categories are env-tunable and
  // matched against document metadata). When both flags are OFF, nothing runs.
  if (corpusCoverageBarFreezeEnabled() || fetchFloorRequiredRetryEnabled()) {
    try {
      const { fetchPdfDirectRetry } = (await import("./processor.js")) as any;
      const getOrigin = (u: string) => { try { const p = new URL(u); return p.protocol + "//" + p.host; } catch { return ""; } };
      const requiredCats = corpusCoverageRequiredCategories();
      const maxRetries = Math.max(corpusCoverageBarMaxRetries(), fetchFloorMaxRetries());
      const REFETCH_CAP = 10; // bound work per attempt
      const catKey = (d: any) => `${d.title || ""} ${d.url || ""}`.toLowerCase();
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const docs: any[] = await storage.getAcceptedDocuments(companyId);
        const presentCategories = docs.filter((d) => d.fetchStatus === "ok").map(catKey);
        const requiredUnfetched = docs.filter(
          (d) => d.fetchStatus !== "ok" && requiredCats.some((c) => catKey(d).includes(c)),
        );
        const cov = decideCoverageBarFreeze({
          flagOn: corpusCoverageBarFreezeEnabled(),
          presentCategories,
          requiredCategories: requiredCats,
          attempt,
          maxRetries,
        });
        const floor = decideFetchFloorRetry({
          flagOn: fetchFloorRequiredRetryEnabled(),
          requiredUnfetched: requiredUnfetched.map((d) => d.url),
          attempt,
          maxRetries,
        });
        console.log(`[${companyName}] COVERAGE-BAR/FETCH-FLOOR attempt ${attempt}: coverage=${cov.reason}; fetch-floor=${floor.reason}`);
        if (!cov.retry && !floor.retry) break;
        const targets = (requiredUnfetched.length ? requiredUnfetched : docs.filter((d) => d.fetchStatus !== "ok")).slice(0, REFETCH_CAP);
        if (targets.length === 0) break;
        for (const doc of targets) {
          try {
            const text = typeof fetchPdfDirectRetry === "function" ? await fetchPdfDirectRetry(doc.url, getOrigin(doc.url)) : null;
            if (text && text.length > 200) {
              await storage.recordFetchSuccess(companyId, doc.url, text, getExtractionCompleteness(doc.url));
              console.log(`[${companyName}] FETCH-FLOOR: recovered ${text.length} chars from ${(doc.url || "").slice(0, 80)}`);
            }
          } catch { /* per-URL non-fatal */ }
        }
      }
    } catch (floorErr: any) {
      console.warn(`[${companyName}] coverage-bar/fetch-floor: skipped (non-fatal): ${floorErr?.message || floorErr}`);
    }
  }

  // ─── Corpus Snapshot: freeze the evidence set for this batch ──────────────
  // This makes re-scoring byte-identical: the analyze phase reads from batch_corpus
  // instead of the live documents table, so corpus composition is frozen at fetch time.
  // FIX 1 (I44-FU): Only INSERT if no rows exist for this batch+company. This prevents
  // a rerun of the fetch phase from augmenting an already-frozen snapshot with newly
  // discovered documents, which was the root cause of A/B corpus divergence.
  if (batchId) {
    try {
      const { db } = await import("../db.js");
      const { sql } = await import("drizzle-orm");
      const existing = await db.execute(sql`
        SELECT 1 FROM batch_corpus
        WHERE batch_id = ${batchId} AND company_id = ${companyId}
        LIMIT 1
      `);
      if (existing.rows.length > 0) {
        console.log(`[${companyName}] CORPUS SNAPSHOT: already frozen for batch ${batchId} — skipping INSERT (snapshot immutability)`);
      } else {
        await db.execute(sql`
          INSERT INTO batch_corpus (batch_id, company_id, document_id)
          SELECT ${batchId}, ${companyId}, id FROM documents
          WHERE company_id = ${companyId}
            AND (fetch_status = 'ok' OR content_id IS NOT NULL)
          ON CONFLICT DO NOTHING
        `);
        console.log(`[${companyName}] CORPUS SNAPSHOT: frozen for batch ${batchId}`);
      }
    } catch (snapErr: any) {
      console.warn(`[${companyName}] Corpus snapshot failed (non-fatal): ${snapErr.message}`);
    }
  }

  // ─── CORPUS_OVERLAP_INSTRUMENT (flag 1) ──────────────────────────────────
  // Measurement only, default OFF. When ON, log the frozen doc-set for this
  // (batch, company) to a durable sink (corpus_overlap_log) keyed by a stable doc
  // key (content hash preferred, else canonical URL), so run-to-run corpus overlap
  // can be measured offline. The table is created idempotently on first use so OFF
  // means ZERO schema/DB change. Never alters which documents are frozen or scored.
  if (corpusOverlapInstrumentEnabled() && batchId) {
    try {
      const { db } = await import("../db.js");
      const { sql } = await import("drizzle-orm");
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS corpus_overlap_log (
          id serial PRIMARY KEY,
          batch_id integer NOT NULL,
          company_id integer NOT NULL,
          doc_key text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      const frozen: any = await db.execute(sql`
        SELECT content_id, url FROM documents
        WHERE company_id = ${companyId}
          AND (fetch_status = 'ok' OR content_id IS NOT NULL)
      `);
      const rows: any[] = frozen.rows || [];
      let logged = 0;
      for (const r of rows) {
        const key = canonicalDocKey({ contentHash: r.content_id != null ? String(r.content_id) : null, url: r.url });
        if (!key) continue;
        await db.execute(sql`
          INSERT INTO corpus_overlap_log (batch_id, company_id, doc_key)
          VALUES (${batchId}, ${companyId}, ${key})
        `);
        logged++;
      }
      console.log(`[${companyName}] CORPUS-OVERLAP-INSTRUMENT: logged ${logged} frozen doc key(s) for batch ${batchId}`);
    } catch (instErr: any) {
      console.warn(`[${companyName}] corpus-overlap-instrument: skipped (non-fatal): ${instErr?.message || instErr}`);
    }
  }

  // Update status to fetched
  await storage.updateCompany(companyId, workspaceId, { analysisStatus: "fetched" });

  // Discovery diagnostics (default-on; PERSIST_DISCOVERY_DIAGNOSTICS !== "false").
  // Persist, per run and per company, which candidate URLs were discovered and
  // the outcome of each fetch, so a collapsed fetch stage leaves a visible row
  // (many discovered, few fetched_ok, many failed) instead of a silent empty
  // corpus. Strictly best-effort: it must never break or slow the analysis, so
  // the whole block is wrapped and errors are swallowed inside the helper.
  if (persistDiscoveryDiagnosticsEnabled()) {
    try {
      const { db: diagDbRead } = await import("../db.js");
      const { sql: diagSql } = await import("drizzle-orm");
      const diagRows: any = await diagDbRead.execute(diagSql`
        SELECT url, title, type, gate_verdict, fetch_status, failure_reason
        FROM documents
        WHERE company_id = ${companyId}
      `);
      const candidates = (diagRows?.rows ?? []).map((r: any) => ({
        url: r.url,
        title: r.title ?? null,
        type: r.type ?? null,
        gateVerdict: r.gate_verdict ?? null,
        fetchStatus: r.fetch_status ?? null,
        failureReason: r.failure_reason ?? null,
      }));
      await persistDiscoveryDiagnostics({
        companyId,
        batchId: batchId ?? null,
        frameworkId: (framework as any)?.id ?? null,
        candidates,
      });
    } catch (diagErr: any) {
      console.warn(`[${companyName}] discovery-diagnostics: skipped (non-fatal): ${diagErr?.message || diagErr}`);
    }
  }

  // PR 1 · Change 1c: return the resolved issuerProfile so runAnalysisPipeline
  // can thread it into the analyze phase for the pre-BM25 sanity gate. Optional
  // — discoveryResult.issuerProfile is itself optional and may be undefined.
  return { fetchedCount: totalFetched, totalAccepted: totalFetched, issuerProfile: discoveryResult.issuerProfile, corpusReadiness };
}

/**
 * Finalize invariant (completed-analysis-job-with-no-stored-result fix).
 *
 * A genuinely scored run ALWAYS produces at least one per-measure score row —
 * even an evidence-backed 0% company yields a full set of "No"-verdict rows. So
 * an EMPTY score set at the persist/finalize step on the normal completion path
 * means the scoring pass produced nothing to store. Finalising it anyway is the
 * production bug this guards: the framework-scoped `replaceMeasureScoresFenced`
 * deletes any prior result for the (company, framework) and inserts nothing,
 * then the run is marked `completed` and the worker records the job `completed`
 * — a terminal success carrying zero stored scores (and the previous good
 * result wiped). The operator abort-flush path is EXEMPT: it is a deliberate
 * partial-finalisation that persists whatever partial scores exist.
 *
 * @returns true iff finalisation must be REFUSED (scored run with no rows).
 */
export function shouldRefuseEmptyFinalize(scoreRowCount: number, aborted: boolean): boolean {
  return scoreRowCount === 0 && !aborted;
}

// ─── Phase 2: Analyze Documents (Framework-Specific) ────────────────────────

async function runAnalyzePhase(opts: {
  company: Company;
  framework: Framework;
  measures: FrameworkMeasure[];
  workspaceId: number;
  batchId?: number;
  sourceBatchId?: number; // Corpus replay: read from source batch corpus
  cancelCheck?: () => boolean;
  // PR 1 · Change 1c: threaded from runAnalysisPipeline (which captured it from
  // runFetchPhase's discovery step). Optional — absent on replay / skip-fetch
  // runs, in which case the analyzer's pre-BM25 sanity gate is inert.
  issuerProfile?: import("./issuer-profile.js").IssuerProfile;
  // PR 1 · Change 4: per-batch dedupe registry, instantiated once in
  // runAnalysisPipeline and threaded down so re-retrieval fires at most 1x
  // per (company, measure) per batch. Absent ⇒ re-retrieval disabled.
  reviewQueue?: import("./retrieval-review-queue.js").RetrievalReviewQueue;
  // PR 1 · Change 4: signals replay / skipFetch — suppresses network calls
  // even when reviewQueue is present so replay determinism is preserved.
  skipFetch?: boolean;
  // Score-Only Replay harness: when true, the document corpus is loaded EXACTLY
  // from this (company, framework)'s pinned frozen_corpus_snapshot (already
  // extracted content), holding evidence constant across runs. Set only by
  // runAnalysisPipeline after decideScoreOnlyReplay returns "replay".
  scoreOnlyReplay?: boolean;
  // Job-lifecycle F1: failed-company re-run boost, threaded to analyzeCompanyMeasures.
  boostScoringTokens?: boolean;
  // Job-lifecycle F3 (abort-flush): per-job operator abort check, threaded to
  // analyzeCompanyMeasures so the scoring loop can stop and flush partial scores.
  abortCheck?: () => boolean;
}): Promise<AnalysisResult | null> {
  const { company, framework, measures, workspaceId, batchId, sourceBatchId, cancelCheck, issuerProfile, reviewQueue, skipFetch, scoreOnlyReplay, boostScoringTokens, abortCheck } = opts;
  const companyId = company.id;
  const companyName = company.name;
  console.log(`[${companyName}] === PHASE 2: ANALYZE ===`);

  // Read corpus validity warning from diagnostics (set during fetch phase)
  const companyDiag = (company.discoveryDiagnostics as any) || {};
  const corpusValidityWarning: string | null = companyDiag.corpusValidityWarning || null;

  // Load settings for scoring mode (needed for prompt hash stamping)
  const settings = await storage.getSettings(workspaceId);
  // Update status to analyzing
  await storage.updateCompany(companyId, workspaceId, { analysisStatus: "analyzing" });

  // Load documents: prefer batch_corpus snapshot (deterministic) over live documents table.
  // CORPUS REPLAY: When sourceBatchId is present, read ONLY from the source batch's
  // corpus snapshot. Never fall back to live documents — fail deterministically.
  // DOCUMENT POOL (P3a): At analyze time, retrieve from the UNION of:
  //   (i) all fetch_status='ok' documents ever collected for the company, AND
  //   (ii) this run's targeted discovery.
  // This is safe because the tool is recall-limited, precision-robust: per-measure
  // BM25 + topic-term signal self-filter off-topic documents, and no false positives
  // were observed even at 70-80 docs. The batch_corpus snapshot still freezes the
  // exact set used so re-score stays byte-identical.
  //
  // When a batch_corpus snapshot exists for this batch+company, use it with stable ORDER BY d.id
  // so the evidence pack is identical every time. Falls back to the full pool if no snapshot.
  let fetchedDocs: Awaited<ReturnType<typeof storage.getFetchedDocuments>>;
  const replayBatchId = sourceBatchId ?? null;
  if (scoreOnlyReplay) {
    // ── SCORE-ONLY REPLAY: load EXACTLY the (company, framework) pinned corpus ──
    // Read documents straight from the immutable frozen_corpus_snapshot joined to
    // the already-extracted document_content. Discovery/fetch/extraction were
    // bypassed upstream (runAnalysisPipeline set skipFetch=true); this is the
    // evidence set held constant across runs. ORDER BY d.id keeps the pack stable.
    // Mirrors the sourceBatchId batch_corpus replay query shape, but keyed on the
    // per-(company, framework) snapshot instead of a batch.
    const { db: dbImport } = await import("../db.js");
    const { sql: sqlImport } = await import("drizzle-orm");
    // FREEZE KEY: lookup AND the doc-load query must use the SAME key the corpus
    // was written under (writeFrozenCorpus / the decision probe both use
    // freezeFrameworkKey). With FRAMEWORK_LINEAGE_FREEZE on, a re-imported
    // framework writes its snapshot under the stable lineage id, not the
    // per-import framework id — so reading by framework.id here returned 0 rows
    // and scored an empty corpus ("orphaned"). Use the freeze key for both.
    const freezeKey = freezeFrameworkKey({ flagOn: frameworkLineageFreezeEnabled(), frameworkId: framework.id, frameworkLineageId: (framework as any).frameworkLineageId });
    const expected = await storage.getFrozenCorpus(companyId, freezeKey);
    const snapshotRows = await dbImport.execute(sqlImport`
      SELECT d.id, d.company_id, d.url, d.title, d.type, d.gate_verdict,
             d.gate_reason, d.fetch_status, d.fetch_failures, d.fetched_at, d.created_at,
             COALESCE(dc.content, d.content) AS content
      FROM frozen_corpus_snapshot fcs
      JOIN documents d ON d.id = fcs.document_id
      LEFT JOIN document_content dc ON dc.id = d.content_id
      WHERE fcs.company_id = ${companyId} AND fcs.framework_id = ${freezeKey}
      ORDER BY d.id
    `);
    fetchedDocs = snapshotRows.rows as any;
    console.log(`[${companyName}] SCORE_ONLY_REPLAY: loaded ${fetchedDocs.length}/${expected.length} pinned docs from frozen_corpus_snapshot (fw=${framework.id}); discovery/retrieval/extraction skipped`);
    if (fetchedDocs.length === 0) {
      // Pinned rows exist but none resolve to live documents (snapshot orphaned by
      // a documents-table reset). Fail safe: do NOT re-discover — fall through to
      // the empty-corpus handling below, which records a 0 with a clear reason.
      console.warn(`[${companyName}] SCORE_ONLY_REPLAY: all ${expected.length} pinned snapshot rows are orphaned (no live documents); scoring an empty corpus rather than re-discovering.`);
    }
  } else if (replayBatchId) {
    // CORPUS REPLAY MODE: read exactly from the source batch's corpus snapshot.
    // Never fall back to live documents — deterministic failure on missing snapshot.
    const { db: dbImport } = await import("../db.js");
    const { sql: sqlImport } = await import("drizzle-orm");
    const snapshotRows = await dbImport.execute(sqlImport`
      SELECT d.id, d.company_id, d.url, d.title, d.type, d.gate_verdict,
             d.gate_reason, d.fetch_status, d.fetch_failures, d.fetched_at, d.created_at,
             COALESCE(dc.content, d.content) AS content
      FROM batch_corpus bc
      JOIN documents d ON d.id = bc.document_id
      LEFT JOIN document_content dc ON dc.id = d.content_id
      WHERE bc.batch_id = ${replayBatchId} AND bc.company_id = ${companyId}
      ORDER BY d.id
    `);
    if (snapshotRows.rows.length === 0) {
      throw new Error(`Corpus replay failed: no batch_corpus snapshot for source batch ${replayBatchId}, company ${companyId}. Refusing to fall back to live documents.`);
    }
    fetchedDocs = snapshotRows.rows as any;
    console.log(`[${companyName}] CORPUS REPLAY from source batch ${replayBatchId} (${fetchedDocs.length} docs)`);

    // REPLAY CORPUS PINNING: Copy the source batch's corpus entries to the replay
    // batch so the worker's post-batch verification can compare source vs replay
    // batch_corpus hashes. Without this, the replay batch has no batch_corpus rows
    // and verification always reports divergence.
    if (batchId && batchId !== replayBatchId) {
      try {
        const existingReplay = await dbImport.execute(sqlImport`
          SELECT 1 FROM batch_corpus
          WHERE batch_id = ${batchId} AND company_id = ${companyId}
          LIMIT 1
        `);
        if (existingReplay.rows.length === 0) {
          await dbImport.execute(sqlImport`
            INSERT INTO batch_corpus (batch_id, company_id, document_id)
            SELECT ${batchId}, company_id, document_id
            FROM batch_corpus
            WHERE batch_id = ${replayBatchId} AND company_id = ${companyId}
            ON CONFLICT DO NOTHING
          `);
          console.log(`[${companyName}] REPLAY CORPUS PIN: copied ${fetchedDocs.length} doc IDs from source batch ${replayBatchId} to replay batch ${batchId}`);
        }
      } catch (copyErr: any) {
        console.warn(`[${companyName}] Replay corpus copy failed (non-fatal): ${copyErr.message}`);
      }
    }
  } else if (batchId) {
    try {
      const { db: dbImport } = await import("../db.js");
      const { sql: sqlImport } = await import("drizzle-orm");
      const snapshotRows = await dbImport.execute(sqlImport`
        SELECT d.id, d.company_id, d.url, d.title, d.type, d.gate_verdict,
               d.gate_reason, d.fetch_status, d.fetch_failures, d.fetched_at, d.created_at,
               COALESCE(dc.content, d.content) AS content
        FROM batch_corpus bc
        JOIN documents d ON d.id = bc.document_id
        LEFT JOIN document_content dc ON dc.id = d.content_id
        WHERE bc.batch_id = ${batchId} AND bc.company_id = ${companyId}
        ORDER BY d.id
      `);
      if (snapshotRows.rows.length > 0) {
        fetchedDocs = snapshotRows.rows as any;
        console.log(`[${companyName}] Using batch_corpus snapshot (${fetchedDocs.length} docs, batch ${batchId})`);
      } else {
        // No snapshot — use the full document pool (all ever-fetched docs for this company)
        fetchedDocs = await storage.getAllFetchedDocumentsForCompany(companyId);
        console.log(`[${companyName}] Using full document pool (${fetchedDocs.length} docs, no snapshot)`);
      }
    } catch (snapErr: any) {
      console.warn(`[${companyName}] batch_corpus read failed, falling back to pool: ${snapErr.message}`);
      fetchedDocs = await storage.getAllFetchedDocumentsForCompany(companyId);
    }
  } else {
    // No batch context — use the full document pool
    fetchedDocs = await storage.getAllFetchedDocumentsForCompany(companyId);
  }

  // ─── WS6: AUTO-SNAPSHOT on fetch-skipped (fresh) runs ─────────────────────
  // `fetchedDocs` is now the exact evidence set that will be scored for this
  // (batch, company). When the fetch phase was skipped (e.g. SCORE_ONLY_REPLAY
  // loading the corpus from a per-(company, framework) frozen_corpus_snapshot),
  // the batch_corpus INSERT at the end of runFetchPhase never fired, so without
  // this the batch ends up with snapshot_saved=TRUE but ZERO batch_corpus rows.
  // Persist a snapshot of exactly these document IDs so every completed batch is
  // self-auditable for determinism.
  //
  // Behind the AUTO_SNAPSHOT_FRESH_RUNS flag (default OFF). Skipped for replays
  // (sourceBatchId present) — those already pin their corpus via the REPLAY
  // CORPUS PIN path above. Fully fail-safe: purely additive, idempotent
  // (existence guard + ON CONFLICT DO NOTHING), and can never throw into scoring
  // or change which documents are scored.
  {
    const autoSnapDocIds = fetchedDocs.map((d: any) => d.id as number);
    if (
      shouldAutoSnapshot({
        flagEnabled: autoSnapshotFreshRunsEnabled(),
        batchId: batchId ?? null,
        sourceBatchId: replayBatchId,
        documentIds: autoSnapDocIds,
      })
    ) {
      await persistAutoSnapshot({
        batchId: batchId as number,
        companyId,
        documentIds: autoSnapDocIds,
        logLabel: `[${companyName}]`,
        execute: async ({ batchId: bId, companyId: cId, documentIds }) => {
          const { db: dbImport } = await import("../db.js");
          const { sql: sqlImport } = await import("drizzle-orm");
          // Existence guard mirrors the runFetchPhase snapshot block: never
          // augment an already-frozen snapshot (snapshot immutability).
          const existing = await dbImport.execute(sqlImport`
            SELECT 1 FROM batch_corpus
            WHERE batch_id = ${bId} AND company_id = ${cId}
            LIMIT 1
          `);
          if (existing.rows.length > 0) {
            console.log(`[${companyName}] AUTO SNAPSHOT: already frozen for batch ${bId} — skipping INSERT (snapshot immutability)`);
            return;
          }
          // Insert exactly the scored document IDs. ON CONFLICT DO NOTHING keeps
          // it idempotent against concurrent writers.
          const values = sqlImport.join(
            documentIds.map((docId) => sqlImport`(${bId}, ${cId}, ${docId})`),
            sqlImport`, `,
          );
          await dbImport.execute(sqlImport`
            INSERT INTO batch_corpus (batch_id, company_id, document_id)
            VALUES ${values}
            ON CONFLICT DO NOTHING
          `);
          console.log(`[${companyName}] AUTO SNAPSHOT: frozen ${documentIds.length} docs for fetch-skipped batch ${bId}`);
        },
      });
    }
  }

  if (fetchedDocs.length === 0) {
    console.warn(`[${companyName}] No fetched documents available for analysis`);
    await storage.updateCompany(companyId, workspaceId, {
      analysisStatus: "completed",
      totalScore: 0,
      summary: "No documents could be fetched for analysis.",
    });
    // Framework-scoped clearing: only remove scores for this framework,
    // preserving scores from other frameworks.
    // Lifecycle fence: inside a worker attempt the delete runs under the same
    // ownership/batch-running guard as the score insert (empty replace), so a
    // stale/cancelled attempt cannot wipe a newer attempt's scores.
    // Fail-closed: batch work without ownership context throws (no unfenced clear).
    const noDocsOwnership = requireOwnershipForBatchWrite(batchId, "pipeline.no-docs-clear");
    if (noDocsOwnership) await storage.replaceMeasureScoresFenced(noDocsOwnership, companyId, framework.id, []);
    else await storage.clearMeasureScoresForFramework(companyId, framework.id);
    return null;
  }

  console.log(`[${companyName}] Analyzing with ${fetchedDocs.length} fetched documents`);

  if (cancelCheck?.()) {
    await storage.updateCompany(companyId, workspaceId, { analysisStatus: "fetched" });
    return null;
  }

  // Build document texts (from stored content)
  //
  // U17 Fix A part 2: apply the provenance classifier with FULL content to
  // upgrade documents whose title alone was ambiguous, and EXCLUDE third-
  // party documents from the evidence pack entirely. Third-party content
  // otherwise crowds out issuer content under the char budget cap and gets
  // quoted as if it were the issuer's own disclosure (root cause of iter-12
  // Newmont 1.4 and 2.4 mis-attributions).
  //
  // Guarded by U17_PROVENANCE_FILTER env var (default "true"). Off-switch:
  // set to "false" to disable the exclusion and fall back to the old
  // pre-U17 behaviour of loading every accepted document.
  const provenanceFilterEnabled = process.env.U17_PROVENANCE_FILTER !== "false";
  // Own-document corpus anchor — gated by DOMAIN_PSL_ANCHORING (default OFF). ON:
  // PSL registrable domain; OFF: pre-#79 naive (lowercase + strip leading www.).
  const companyDomainForCorpus = domainPslAnchoringEnabled()
    ? parseRegistrableDomain(company?.domain).registrable ?? ""
    : (company?.domain || "").replace(/^www\./, "").toLowerCase();
  const relatedDomainsForCorpus = ((company as any)?.relatedDomains || (company as any)?.related_domains || [])
    .map((d: string) => (d || "").replace(/^www\./, "").toLowerCase())
    .filter(Boolean);
  const companyAliasesForCorpus = deriveAliases((company as any)?.name || companyName, (company as any)?.ticker || null);
  // §4.1 DEFENSIVE FALLBACK (corpus re-classification): derive provenance anchors
  // from the resolved FMP identity so the content-time host match can still fire
  // for issuers whose native domain/ticker are blank but fmp_website/fmp_symbol
  // are resolved. Non-destructive: only fills blanks, only unions the FMP host.
  const fmpAnchorsForCorpus = deriveFmpAnchors({
    nativeDomain: companyDomainForCorpus || null,
    nativeTicker: (company as any)?.ticker || null,
    relatedDomains: relatedDomainsForCorpus,
    fmpWebsite: (company as any)?.fmpWebsite ?? (company as any)?.fmp_website ?? null,
    fmpSymbol: (company as any)?.fmpSymbol ?? (company as any)?.fmp_symbol ?? null,
  });
  const classifyCompanyDomainForCorpus = companyDomainForCorpus || fmpAnchorsForCorpus.domain || "";
  const classifyCompanyTickerForCorpus = ((company as any)?.ticker || fmpAnchorsForCorpus.ticker || null) as string | null;
  if (fmpAnchorsForCorpus.relatedDomains) {
    for (const d of fmpAnchorsForCorpus.relatedDomains) {
      const norm = (d || "").replace(/^www\./, "").toLowerCase().trim();
      if (norm && !relatedDomainsForCorpus.includes(norm)) relatedDomainsForCorpus.push(norm);
    }
  }
  // R2: reuse the cached CIK resolution from the discovery step above so
  // Q4 Inc CDN URLs can be re-classified via CIK path match if the title
  // tier doesn't fire.
  const companySecCikForCorpus = await resolveCikForCompany({
    companyName: (company as any)?.name || companyName,
    ticker: (company as any)?.ticker || null,
    country: (company as any)?.country || null,
    isin: (company as any)?.isin || null,
  });

  // R3 (2026-09): provenance-robustness master flag (default-on).
  const provenanceRobustnessEnabled = isProvenanceRobustnessEnabled();
  // R3.1: when the company has no confirmed domain at scoring time, the U17
  // classifier cannot tell issuer-hosted docs from third_party ones by
  // hostname, so unmatched issuer-site docs default to third_party and get
  // over-excluded (JPX: 46 jpx.co.jp docs dropped, only a SEC filing kept).
  // Fail OPEN for that company's third_party exclusion — keep the docs and
  // log loudly that provenance ran without a confirmed domain. Exclusion
  // stays active whenever a domain IS confirmed.
  const domainConfirmedForCorpus = classifyCompanyDomainForCorpus.length > 0;
  const failOpenProvenance = provenanceRobustnessEnabled && provenanceFilterEnabled && !domainConfirmedForCorpus;
  if (failOpenProvenance) {
    console.warn(
      `[${companyName}] R3.1: provenance running WITHOUT a confirmed company domain — ` +
      `failing OPEN (U17 third_party exclusion skipped for this company to avoid over-excluding issuer-site docs).`
    );
  }
  let failOpenKeptCount = 0;
  // R3.3: chars excluded by the U17 third_party filter, tracked so the
  // empty-pack refill can also fire on a HIGH EXCLUSION RATIO (below).
  let excludedThirdPartyChars = 0;

  const documentTexts: string[] = [];
  const documentUrls: string[] = [];
  const documentTitles: string[] = [];
  // Opt2 corpus hygiene: DB document ids kept positionally aligned with the three
  // arrays above so dropped near-duplicate / stale docs can be logged by id.
  const documentIds: number[] = [];
  let excludedThirdPartyCount = 0;
  let upgradedToIssuerCount = 0;
  // Fix 1a: set true when the U17 provenance filter excludes every document but
  // content-bearing accepted docs exist; threaded into verdictNuance so the
  // fallback (unfiltered corpus) is auditable in every measure's output.
  let provenanceVerificationSkipped = false;
  // R5c: content-time classifier uses a FRESH tenant cache. This is the
  // after-fetch stage; fetched-content identity match on any Q4/MZiQ URL
  // propagates to its siblings within this loop. First-pass writes bindings;
  // second pass would reclassify third_party siblings. For simplicity we
  // rely on the two-pass discovery-time sweep having already picked up most
  // sibling upgrades; here we run a single pass because content-tier match
  // is stronger than title-tier and rarely leaves winnable third_party
  // URLs unbound after the whole fetched-corpus is walked.
  const irTenantCacheContent = new Map<string, IrTenantBinding>();
  // Domain-policy overrides (2026-11): threaded into the content-time
  // reclassification the SAME way as knownIrTenants. Because this path already
  // upgrades third_party->first_party and persists it, an approved+identity-
  // matched doc is auto-corrected on the next analysis of the company.
  const domainPolicyMapContent = await storage.getDomainPolicyMap(workspaceId);
  // Proposal A: aboutness at corpus assembly (pre-grade) covers documents fetched
  // in earlier runs too. "reject" (lenient floor) excludes; "deprioritize" registers
  // a ranking multiplier consumed by passage retrieval. Disabled in corpus replay
  // so replayed packs stay identical to their source batch.
  const aboutnessActive = ABOUTNESS_ENABLED && !replayBatchId;
  const aboutnessWeights = new Map<string, number>();
  let aboutnessRejected = 0;
  let aboutnessPeerNames: string[] = [];
  if (aboutnessActive) {
    try {
      aboutnessPeerNames = (await storage.getCompanies(workspaceId))
        .filter((c: any) => c.id !== companyId)
        .map((c: any) => (c.name || "").toLowerCase())
        .filter((n: string) => n && n.length >= 4);
    } catch { /* peers optional */ }
  }
  // ─── Phase A corpus acceptance gate (WS1 + WS2) — single auditable chokepoint ──
  // Order (per the robustness plan): (a) entity-attribution exclusion, (b) near-
  // duplicate collapse — both applied per-doc INSIDE the loop below; (c) recency
  // policy and (d) per-company cap applied to the assembled arrays AFTER the loop.
  // Every excluded doc is quarantined (logged with a machine-readable reason_code),
  // never silently dropped. All stages fail-open when their config is undeclared.
  const corpusTargetName = (company as any)?.name || companyName;
  // (a) FOREIGN relationship set (peers + parents) — drives entity exclusion.
  const relatedEntitiesForCorpus = frameworkRelatedEntities(framework as any, corpusTargetName);
  // Fold the target's OWN declared subsidiaries into its identity so THEIR
  // disclosures are recognised as first-party (names→aliases, domains→relatedDomains).
  const ownEntitiesForCorpus = frameworkOwnEntities(framework as any, corpusTargetName);
  for (const oe of ownEntitiesForCorpus) {
    for (const d of oe.domains || []) {
      const norm = (d || "").replace(/^www\./, "").toLowerCase().trim();
      if (norm && !relatedDomainsForCorpus.includes(norm)) relatedDomainsForCorpus.push(norm);
    }
    if (oe.name && !companyAliasesForCorpus.includes(oe.name)) companyAliasesForCorpus.push(oe.name);
    for (const a of oe.aliases || []) {
      if (a && !companyAliasesForCorpus.includes(a)) companyAliasesForCorpus.push(a);
    }
  }
  const entityExclusionEnabled = isEntityAttributionExclusionEnabled() && relatedEntitiesForCorpus.length > 0;
  const nearDupEnabled = corpusDedupEnabled();
  const foreignEntityDocIds = new Set<number>();
  const seenContentKeys = new Set<string>();
  let quarantinedForeign = 0;
  let quarantinedNearDup = 0;
  // Machine-readable quarantine record: a single grep-able line per excluded doc.
  const quarantineDoc = (docId: number, url: string, reasonCode: string, detail: string) => {
    console.log(`[${companyName}] QUARANTINE doc=${docId} url=${url} reason_code=${reasonCode} detail=${detail}`);
  };
  for (const doc of fetchedDocs) {
    if (!doc.content) continue;
    // FMP transcript lane (§3.5): earnings_transcript documents carry executive-only
    // content whose provenance is established by the speaker-level gate at ingest, NOT
    // by a host match. They must bypass the host-based classifier (whose pseudo-URL host
    // would otherwise force a third_party downgrade/exclusion here) and be kept as
    // first-party evidence unconditionally. Aboutness is also skipped — the content is
    // already reduced to the issuer's executives' own words.
    if (((doc as any).type) === "earnings_transcript") {
      if (TRACE_ENABLED && traceMatches(doc.url)) traceKeep(companyName, "S14.u17ProvenanceFilter", doc.url, "FMP earnings_transcript: executive-only first-party content, kept by speaker-level gate");
      documentTexts.push(doc.content);
      documentUrls.push(doc.url);
      documentTitles.push(doc.title || doc.url);
      documentIds.push(doc.id);
      continue;
    }
    if (aboutnessActive && doc.content.length > 50) {
      const ab = scoreAboutness(doc.content, (company as any)?.name || companyName, companyAliasesForCorpus, aboutnessPeerNames);
      if (ab.decision === "reject") {
        aboutnessRejected++;
        console.log(`[${companyName}] ABOUTNESS excluded doc ${doc.id}: ${doc.url} (about ${ab.topOther}×${ab.topOtherHits}, target×${ab.targetHits})`);
        continue;
      }
      if (ab.decision === "deprioritize") aboutnessWeights.set(doc.url, ABOUTNESS_DEPRIORITIZE_WEIGHT);
    }
    // WS1 (a): entity-attribution exclusion. A document that resolves to a
    // declared related listed company / parent / peer — but NOT the target —
    // is quarantined here, BEFORE provenance classification, so a shared/parent
    // brand domain can never promote it to the target's own evidence (the Glovis
    // ↛ HMC leak). Gated + fail-open (no relatedEntities ⇒ this block is skipped).
    if (entityExclusionEnabled) {
      const ea = classifyEntityAttribution({
        url: doc.url,
        title: doc.title,
        content: doc.content,
        companyDomain: classifyCompanyDomainForCorpus,
        relatedDomains: relatedDomainsForCorpus,
        companyName: corpusTargetName,
        companyTicker: classifyCompanyTickerForCorpus,
        companyAliases: companyAliasesForCorpus,
        relatedEntities: relatedEntitiesForCorpus,
      });
      if (ea.foreign) {
        foreignEntityDocIds.add(doc.id);
        quarantinedForeign++;
        quarantineDoc(doc.id, doc.url, "foreign_entity", `${ea.reason}${ea.matchedEntity ? ` entity="${ea.matchedEntity}"` : ""}`);
        if (TRACE_ENABLED && traceMatches(doc.url)) traceDrop(companyName, "S14.entityAttribution", doc.url, ea.reason);
        continue;
      }
    }
    // WS2 (b): near-duplicate collapse. Two URLs serving the same document
    // fingerprint to the same content hash; the first is accepted, the rest are
    // quarantined so the per-company cap budget is not spent on duplicates.
    if (nearDupEnabled) {
      const dupKey = nearDuplicateKey(doc.content);
      if (dupKey) {
        if (seenContentKeys.has(dupKey)) {
          quarantinedNearDup++;
          quarantineDoc(doc.id, doc.url, "near_duplicate", `content hash ${dupKey.slice(0, 12)} already accepted`);
          if (TRACE_ENABLED && traceMatches(doc.url)) traceDrop(companyName, "S14.nearDup", doc.url, "near-duplicate content");
          continue;
        }
        seenContentKeys.add(dupKey);
      }
    }
    // Re-classify with full content; a document tagged third_party at
    // discovery time (title-only) may reveal an identity match once fetched.
    const prov = classifyProvenance({
      url: doc.url,
      title: doc.title,
      content: doc.content,
      companyDomain: classifyCompanyDomainForCorpus,
      relatedDomains: relatedDomainsForCorpus,
      companyName: (company as any)?.name || companyName,
      companyTicker: classifyCompanyTickerForCorpus,
      companyAliases: companyAliasesForCorpus,
      companyIsin: (company as any)?.isin || null,
      companySecCik: companySecCikForCorpus,
      knownIrTenants: irTenantCacheContent,
      domainPolicies: domainPolicyMapContent,
      // Defence-in-depth: the classifier applies the SAME entity-attribution
      // exclusion internally (overriding its brand-token rescue), so non-pipeline
      // callers are protected too. Harmless here — foreign docs already skipped.
      relatedEntities: relatedEntitiesForCorpus,
    });
    const priorSourceType = (doc as any).source_type || (doc as any).sourceType || null;
    if (prov.provenance === "issuer" && priorSourceType === "third_party") {
      upgradedToIssuerCount++;
      // Persist the correction so it's visible in downstream telemetry.
      try {
        await storage.updateDocumentSourceType(doc.id, "first_party");
      } catch (e: any) {
        console.warn(`[${companyName}] Failed to persist source_type upgrade for doc ${doc.id}: ${e.message}`);
      }
    }
    if (prov.provenance === "third_party" && provenanceFilterEnabled) {
      // R3.1: fail OPEN when no confirmed domain — keep the doc instead of
      // excluding it (the classifier can't be trusted to separate issuer from
      // third_party without a domain anchor). Fall through to the push below.
      if (failOpenProvenance) {
        failOpenKeptCount++;
        if (TRACE_ENABLED && traceMatches(doc.url)) traceKeep(companyName, "S14.u17ProvenanceFilter", doc.url, `R3.1 fail-open (no confirmed domain): kept despite third_party classification (${prov.reason})`);
      } else {
        excludedThirdPartyCount++;
        // R3.3: accumulate excluded content chars for the high-exclusion-ratio
        // refill trigger below.
        excludedThirdPartyChars += doc.content.length;
        // Persist the classification too, so a subsequent re-classification
        // has consistent state. Silent no-op if column update fails.
        if (priorSourceType !== "third_party") {
          try {
            await storage.updateDocumentSourceType(doc.id, "third_party");
          } catch (e: any) {
            console.warn(`[${companyName}] Failed to persist source_type downgrade for doc ${doc.id}: ${e.message}`);
          }
        }
        // Excluded from the analyzer pack. Log at info level so it's traceable.
        console.log(`[${companyName}] U17 excluded third-party doc ${doc.id}: ${doc.url} (${prov.reason})`);
        if (TRACE_ENABLED && traceMatches(doc.url)) traceDrop(companyName, "S14.u17ProvenanceFilter", doc.url, `content-time classifier flagged third_party: ${prov.reason}`);
        continue;
      }
    }
    if (TRACE_ENABLED && traceMatches(doc.url)) traceKeep(companyName, "S14.u17ProvenanceFilter", doc.url, `provenance=${prov.provenance}, kept for evidence pack`);
    documentTexts.push(doc.content);
    documentUrls.push(doc.url);
    documentTitles.push(doc.title || doc.url);
    documentIds.push(doc.id);
  }
  if (aboutnessActive) {
    setAboutnessDocWeights(companyId, aboutnessWeights);
    console.log(`[${companyName}] ABOUTNESS corpus: rejected=${aboutnessRejected}, deprioritized=${aboutnessWeights.size} (weight ${ABOUTNESS_DEPRIORITIZE_WEIGHT})`);
  } else {
    setAboutnessDocWeights(companyId, new Map());
  }
  if (excludedThirdPartyCount > 0 || upgradedToIssuerCount > 0 || failOpenKeptCount > 0) {
    console.log(
      `[${companyName}] U17 provenance filter: excluded=${excludedThirdPartyCount}, ` +
      `upgraded-to-issuer=${upgradedToIssuerCount}, fail-open-kept=${failOpenKeptCount}, kept=${documentTexts.length}`
    );
  }
  // R3.1: when we failed open (no confirmed domain) and that actually kept
  // docs that would otherwise have been excluded, mark provenance as skipped
  // so the fallback is auditable in each measure's verdictNuance.
  if (failOpenKeptCount > 0) {
    provenanceVerificationSkipped = true;
  }

  // R3.3: refill trigger ratio. The pre-R3 Fix-1a guard only fired when the
  // U17 filter dropped EVERY document (documentTexts.length===0). JPX-class
  // failures excluded 46 issuer docs but kept 1 SEC filing, so the corpus was
  // 99%+ gutted yet the guard never fired. Broaden the refill to also trigger
  // when provenance exclusion drops more than a configurable fraction of the
  // corpus's content chars. Env-tunable via PROVENANCE_EXCLUSION_REFILL_RATIO
  // (default 0.8); only active under the provenance-robustness flag.
  const HIGH_EXCLUSION_RATIO = (() => {
    const raw = parseFloat(process.env.PROVENANCE_EXCLUSION_REFILL_RATIO || "");
    return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.8;
  })();
  const totalContentChars = fetchedDocs.reduce(
    (s, d) => s + (d.content && d.content.length > 50 ? d.content.length : 0),
    0,
  );
  const exclusionRatio = totalContentChars > 0 ? excludedThirdPartyChars / totalContentChars : 0;
  const highExclusionRefill =
    provenanceRobustnessEnabled &&
    documentTexts.length > 0 &&
    exclusionRatio >= HIGH_EXCLUSION_RATIO;

  // Fix 1a / R3.3: Empty-pack (or high-exclusion) guard.
  // If the U17 provenance filter excluded every document — OR dropped a high
  // fraction of corpus content chars — but fetchedDocs contains content-bearing
  // accepted docs, fall back to including them all. This prevents a provenance
  // mis-classification (e.g. company.domain missing or an acronym domain not
  // matched) from silently producing a (near-)zero-evidence scoring run.
  // The flag is threaded into verdictNuance so the output is auditable.
  const emptyPackRefill = documentTexts.length === 0 && fetchedDocs.some(d => d.content && d.content.length > 50);
  if (emptyPackRefill || highExclusionRefill) {
    console.warn(
      `[${companyName}] Fix 1a/R3.3: U17 filter ${emptyPackRefill ? "excluded ALL documents" : `dropped ${(exclusionRatio * 100).toFixed(0)}% of corpus content chars (>= ${(HIGH_EXCLUSION_RATIO * 100).toFixed(0)}% threshold)`} but ${fetchedDocs.length} docs have content. ` +
      `Falling back to unfiltered corpus. Raise domain proposal for review.`
    );
    provenanceVerificationSkipped = true;
    // Reset the aligned arrays before refilling so the high-exclusion path
    // (documentTexts already partially populated) does not create duplicates.
    documentTexts.length = 0;
    documentUrls.length = 0;
    documentTitles.length = 0;
    documentIds.length = 0;
    // The refill is a provenance safety net ONLY — it must still honour the WS1
    // entity-attribution exclusion (never re-admit a foreign parent/peer doc) and
    // WS2 near-duplicate collapse, otherwise a mis-classified-domain refill would
    // silently re-introduce the cross-entity leak the gate just removed.
    const refillSeenKeys = new Set<string>();
    for (const doc of fetchedDocs) {
      if (!doc.content || doc.content.length <= 50) continue;
      if (foreignEntityDocIds.has(doc.id)) continue;
      if (nearDupEnabled) {
        const k = nearDuplicateKey(doc.content);
        if (k) {
          if (refillSeenKeys.has(k)) continue;
          refillSeenKeys.add(k);
        }
      }
      documentTexts.push(doc.content);
      documentUrls.push(doc.url);
      documentTitles.push(doc.title || doc.url);
      documentIds.push(doc.id);
    }
    // Raise a domain proposal so an admin can confirm the correct domain.
    try {
      const { db: dbImport } = await import("../db.js");
      const { sql: sqlImport } = await import("drizzle-orm");
      const hostCounts = new Map<string, number>();
      for (const doc of fetchedDocs) {
        try {
          const h = new URL(doc.url).hostname.replace(/^www\./, "");
          hostCounts.set(h, (hostCounts.get(h) || 0) + 1);
        } catch {}
      }
      const topHost = [...hostCounts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (topHost) {
        await dbImport.execute(sqlImport`
          INSERT INTO company_domain_proposals
            (company_id, proposal_type, current_value, proposed_value, sources, confidence, u17_impact_docs_flipped, status)
          VALUES (
            ${companyId},
            'domain_concentration',
            ${JSON.stringify({ domain: company?.domain || null })},
            ${JSON.stringify({ domain: topHost[0] })},
            ${JSON.stringify({ trigger: 'empty_pack_fallback', topHost: topHost[0], docCount: topHost[1] })},
            'high',
            ${topHost[1]},
            'pending'
          )
          ON CONFLICT DO NOTHING
        `);
      }
    } catch (propErr: any) {
      console.warn(`[${companyName}] Fix 1a: failed to raise domain proposal: ${propErr.message}`);
    }

    // FIX 3 — PROVENANCE_REFILL_TELEMETRY (default-on, telemetry-only).
    // The U17 over-prune safety net (R3.3 high-exclusion + empty-pack refill)
    // already self-corrects the corpus, but until now the ONLY evidence it
    // fired was a transient console.warn, a verdictNuance on measures, and a
    // company_domain_proposal row — none of it persisted to the discovery
    // sidecar, so gate-time diagnosis of an over-prune had no structured data.
    // Persist a minimal, structured record of the refill event into
    // discoveryDiagnostics (read-merge-write so it survives re-fetches). NO
    // behavioural or scoring change — the corpus refill above is unchanged.
    const refillTelemetryEnabled =
      (process.env.PROVENANCE_REFILL_TELEMETRY || "").toLowerCase() !== "0" &&
      (process.env.PROVENANCE_REFILL_TELEMETRY || "").toLowerCase() !== "false";
    if (provenanceRobustnessEnabled && refillTelemetryEnabled) {
      try {
        const priorDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
        priorDiag.provenanceRefill = {
          fired: true,
          trigger: emptyPackRefill ? "empty_pack" : "high_exclusion",
          emptyPackRefill,
          highExclusionRefill,
          exclusionRatio: Number(exclusionRatio.toFixed(4)),
          exclusionRatioThreshold: HIGH_EXCLUSION_RATIO,
          excludedThirdPartyCount,
          excludedThirdPartyChars,
          totalContentChars,
          failOpenKeptCount,
          docsRefilled: documentTexts.length,
          at: new Date().toISOString(),
        };
        await storage.updateCompany(companyId, workspaceId, { discoveryDiagnostics: priorDiag } as any);
      } catch (telErr: any) {
        console.warn(`[${companyName}] FIX3/PROVENANCE_REFILL_TELEMETRY: failed to persist refill telemetry (non-fatal): ${telErr?.message}`);
      }
    }
  }

  // ─── Phase A corpus acceptance gate (WS3 + WS2) — stages (c) recency, (d) cap ──
  // Applied to the ASSEMBLED aligned arrays after (a) entity exclusion and (b) near-
  // dup collapse ran per-doc in the loop above (and after any refill). Order matters:
  // recency prunes aging/superseded evidence first, THEN the per-company cap budget is
  // spent only on clean, in-scope, recent docs. Both stages fail-open and quarantine.
  //
  // (c) RECENCY POLICY (WS3) — data-driven hard cutoff + soft downgrade, fail-open.
  if (recencyCorpusPolicyEnabled() && documentTexts.length > 0) {
    const recencyWindowYears = frameworkRecencyWindowYears(framework as any);
    if (recencyWindowYears != null && recencyWindowYears > 0) {
      const docYears = documentUrls.map((u, i) => extractCitedSourceYear(u, documentTitles[i]));
      const rec = decideRecencyCorpusCutoff({
        docYears,
        windowYears: recencyWindowYears,
        currentYear: new Date().getFullYear(),
      });
      // Hard cutoff: quarantine + remove docs older than the window (only when the
      // cutoff left a non-empty in-window/undated set — fail-open returns zero drops).
      if (rec.droppedIndices.length > 0) {
        for (const i of rec.droppedIndices) {
          quarantineDoc(documentIds[i], documentUrls[i], "recency_cutoff", `cited year ${docYears[i] ?? "unknown"} older than ${recencyWindowYears}y window`);
        }
        const keep = new Set(rec.keepIndices);
        const nextTexts: string[] = [];
        const nextUrls: string[] = [];
        const nextTitles: string[] = [];
        const nextIds: number[] = [];
        for (let i = 0; i < documentTexts.length; i++) {
          if (!keep.has(i)) continue;
          nextTexts.push(documentTexts[i]);
          nextUrls.push(documentUrls[i]);
          nextTitles.push(documentTitles[i]);
          nextIds.push(documentIds[i]);
        }
        documentTexts.length = 0; documentTexts.push(...nextTexts);
        documentUrls.length = 0; documentUrls.push(...nextUrls);
        documentTitles.length = 0; documentTitles.push(...nextTitles);
        documentIds.length = 0; documentIds.push(...nextIds);
        console.log(`[${companyName}] RECENCY cutoff: ${rec.reason}`);
      }
      // Soft downgrade (fail-open branch): nothing in-window — keep everything but
      // register a ranking multiplier on the aging docs so the measure is never
      // starved to zero purely on recency. Merge into the aboutness weight map and
      // re-publish it so the passage retriever consumes the combined weighting.
      if (rec.failOpen && rec.agingIndices.length > 0) {
        const softWeight = recencySoftDowngradeWeight();
        for (const i of rec.agingIndices) {
          const url = documentUrls[i];
          const prev = aboutnessWeights.get(url);
          aboutnessWeights.set(url, Math.min(prev ?? 1, softWeight));
        }
        setAboutnessDocWeights(companyId, aboutnessWeights);
        console.warn(`[${companyName}] RECENCY fail-open: ${rec.reason}; soft-downgraded ${rec.agingIndices.length} aging doc(s) to weight ${softWeight}`);
      }
    }
  }

  // (d) PER-COMPANY CAP (WS2) — applied LAST so the budget covers only clean, in-
  // scope, recent docs. Cap VALUE is framework DATA (null ⇒ no cap, fail-open).
  if (corpusPerCompanyCapEnabled()) {
    const perCompanyCap = frameworkPerCompanyDocCap(framework as any);
    if (perCompanyCap != null && perCompanyCap > 0 && documentTexts.length > perCompanyCap) {
      for (let i = perCompanyCap; i < documentTexts.length; i++) {
        quarantineDoc(documentIds[i], documentUrls[i], "per_company_cap", `exceeds per-company cap ${perCompanyCap} (position ${i + 1})`);
      }
      console.log(`[${companyName}] PER-COMPANY CAP: truncating corpus from ${documentTexts.length} to ${perCompanyCap} doc(s)`);
      documentTexts.length = perCompanyCap;
      documentUrls.length = perCompanyCap;
      documentTitles.length = perCompanyCap;
      documentIds.length = perCompanyCap;
    }
  }

  // Single auditable ACCEPTANCE GATE summary line (grep-able) covering the whole
  // chokepoint: what was quarantined by each stage and the final accepted count.
  if (quarantinedForeign > 0 || quarantinedNearDup > 0) {
    console.log(
      `[${companyName}] ACCEPTANCE GATE: quarantined foreign_entity=${quarantinedForeign}, ` +
      `near_duplicate=${quarantinedNearDup}; entityExclusion=${entityExclusionEnabled ? "on" : "off"}, ` +
      `nearDup=${nearDupEnabled ? "on" : "off"}; accepted=${documentTexts.length}`
    );
  }

  // ─── Temporal Validation Step ──────────────────────────────────────────────
  // Check for policy withdrawals, target rollbacks, or material changes that
  // would affect the currency of the evidence.
  let temporalContext: TemporalContext | undefined;
  try {
    temporalContext = await runTemporalValidation({
      companyName,
      companyId,
      framework,
      documentTexts,
      documentUrls,
    });
    if (temporalContext && temporalContext.withdrawals.length > 0) {
      console.log(`[${companyName}] Temporal validation found ${temporalContext.withdrawals.length} policy withdrawals/changes`);
      for (const w of temporalContext.withdrawals) {
        console.log(`  - ${w.description} (detected: ${w.detectedDate || 'unknown'})`);
      }
    }
  } catch (tvError: any) {
    console.warn(`[${companyName}] Temporal validation failed (non-fatal): ${tvError.message}`);
  }

  // Run the LLM analysis (framework-specific scoring)
  // I59c: force fresh scoring (bypass verdict cache) on corpus-replay runs.
  // Replays are used to A/B test algorithm changes against a pinned corpus,
  // and the verdict cache silently masks retrieval-side changes when chunks
  // happen to hash identically. Env var CIQ_FORCE_FRESH_SCORING also opts in.
  const freshScoring = !!sourceBatchId || process.env.CIQ_FORCE_FRESH_SCORING === "1";
  // PR 1 · Change 4: load workspace-scoped trusted sources so re-retrieval uses
  // the same discovery configuration as the fetch phase. Cheap to load once
  // per company; skipped-when-inert cost is negligible.
  const trustedSourcesForRetrieval = await storage.getTrustedSources(workspaceId);

  // EX04: gather extraction-completeness labels across ALL accepted docs for this
  // company — including failed-read ones, which carry extraction_state
  // 'unknown'/'partial' but no usable content (so they never reach documentTexts).
  // The analyzer uses this to fire ONE bounded, framework-level targeted
  // re-retrieval when a confirmed failed-read means absence of evidence is
  // unproven. Guarded by !skipFetch so replay runs stay byte-identical (frozen
  // corpus, no network) — a replay must behave identically before and after EX04.
  let documentCompleteness: ExtractionCompleteness[] | undefined;
  if (!skipFetch) {
    try {
      const validCompleteness: ExtractionCompleteness[] = ["complete", "partial", "empty", "unknown"];
      const acceptedForCompleteness = await storage.getAcceptedDocuments(companyId);
      documentCompleteness = acceptedForCompleteness
        .map((d) => (d as { extractionState?: string | null }).extractionState)
        .filter((s): s is ExtractionCompleteness => !!s && (validCompleteness as string[]).includes(s));
    } catch (ecErr) {
      console.warn(`[${companyName}] EX04 completeness load failed (non-fatal): ${ecErr instanceof Error ? ecErr.message : String(ecErr)}`);
    }
  }

  // 3.4a — RETRIEVAL FUNNEL (passed-to-scorer leg). ADDITIVE/behaviour-preserving:
  // emits the count of documents whose extracted text actually reaches the scorer,
  // completing the discovered→fetched→extracted→passedToScorer funnel. Pure log;
  // never alters the corpus or a verdict. Flag off → not computed.
  if (retrievalFunnelInstrumentation()) {
    try {
      const funnel = new RetrievalFunnel();
      funnel.countPassedToScorer(Array.isArray(documentTexts) ? documentTexts.length : 0);
      console.log(`[${companyName}] [Funnel][3.4a] passedToScorer=${funnel.passedToScorer}`);
    } catch (funnelErr: any) {
      console.warn(`[${companyName}] [Funnel][3.4a] passed-to-scorer instrumentation failed (non-fatal): ${funnelErr?.message}`);
    }
  }

  const analysis = await analyzeCompanyMeasures({
    workspaceId,
    companyName,
    companyId,
    documentTexts,
    documentUrls,
    documentTitles,
    documentIds,
    framework,
    measures,
    temporalContext,
    freshScoring,
    // PR 1 · Change 1c: threaded through from runAnalysisPipeline (which captured
    // it from runFetchPhase's discovery step). Undefined when discovery had no
    // profile to resolve OR when this is a replay/skip-fetch run; gate is inert
    // in either case.
    issuerProfile,
    // PR 1 · Change 4: threaded so the analyzer's Low-confidence handler can
    // invoke runTargetedReretrieval. When reviewQueue is undefined (worker did
    // not construct one) the analyzer skips re-retrieval entirely.
    reviewQueue,
    company,
    trustedSources: trustedSourcesForRetrieval,
    skipFetch,
    // EX04: completeness labels so the analyzer can fire ONE bounded doc-level
    // targeted re-retrieval on a confirmed failed-read. Undefined on replay.
    documentCompleteness,
    // Job-lifecycle F1: failed-company re-run token boost (swaps scoringMaxTokens
    // → scoringMaxTokensBoost for this company only). Inert when absent.
    boostScoringTokens,
    // Job-lifecycle F3 (abort-flush): consulted at the scoring-loop checkpoints so
    // an operator job-abort stops scoring and returns a partial result to flush.
    abortCheck,
  });

  // ─── I49: PRESERVE PRE-ADJUSTMENT CONFIDENCE ────────────────────────────────
  // Snapshot each measure's original confidence as returned by the LLM scorer,
  // BEFORE any fetch-outcome or coverage-based diagnostic adjustments. This
  // allows the redesigned no-results guard to distinguish a valid evidence-backed
  // zero (measures were evaluated and scored by the LLM) from a genuinely empty
  // or unscored analysis (all measures defaulted to Low due to scoring failures).
  const preAdjustmentConfidence = new Map<string, string>();
  for (const cat of analysis.categories) {
    for (const m of cat.measures) {
      preAdjustmentConfidence.set(m.measureId, m.confidence);
    }
  }

  // Fix 1a: if the empty-pack guard fired, the corpus was assembled without
  // provenance verification (all docs included as fallback). Annotate every
  // measure so downstream consumers can see the evidence is unverified.
  if (provenanceVerificationSkipped) {
    for (const cat of analysis.categories) {
      for (const m of cat.measures) {
        m.verdictNuance = (m.verdictNuance || "") +
          ` [provenance unverified — corpus domain classification failed; all docs included as fallback]`;
      }
    }
  }

  // ─── FETCH-OUTCOME CONFIDENCE ADJUSTMENT ────────────────────────────────
  // If gate-accepted, on-topic documents failed to fetch (dead), any "No" verdict
  // with High/Medium confidence is unreliable — the evidence may have been in
  // those unfetched documents. Downgrade to Low confidence and annotate.
  // This is the reviewer's "single most valuable fix": fetch failures must not
  // produce confident negatives.
  try {
    const allAcceptedDocs = await storage.getAcceptedDocuments(companyId);
    // Fix 2c: 'inaccessible' issuer-domain docs are a fetch-layer failure and must be
    // counted alongside 'dead' for the confidence downgrade — an inaccessible doc's
    // evidence is likely present but unretrievable, exactly like a dead one.
    const inaccessibleAccepted = allAcceptedDocs.filter(d => d.fetchStatus === "inaccessible");
    const deadAccepted = [
      ...allAcceptedDocs.filter(d => d.fetchStatus === "dead"),
      ...inaccessibleAccepted,
    ];
    if (deadAccepted.length > 0) {
      const deadTitles = deadAccepted.map(d => d.title || d.url).slice(0, 5);
      const deadCount = deadAccepted.length;
      const deadFirstParty = deadAccepted.filter(d => d.sourceType === "first_party");
      // Determine if the dead docs are material (first-party or Tier-1 filings)
      const hasMaterialDead = deadFirstParty.length > 0 || deadAccepted.some(d =>
        /10-?k|20-?f|annual.?report|integrated.?report|def.?14a|proxy|sustainability/i.test((d.url + " " + (d.title || "")).toLowerCase())
      );
      // P3b: blocked_403/empty_after_render on a RELEVANT document (company-domain or
      // topic-titled) is a stronger signal than not_found_404. These are documents
      // that exist but couldn't be retrieved — the evidence is likely there.
      const companyDomainLower = (company.domain || "").replace(/^www\./, "").toLowerCase();
      const hasBlockedRelevant = deadAccepted.some(d => {
        const reason = (d as any).failureReason || "";
        const isBlocked = reason === "blocked_403" || reason === "empty_after_render";
        const isOnCompanyDomain = companyDomainLower && d.url.toLowerCase().includes(companyDomainLower);
        return isBlocked && isOnCompanyDomain;
      });
      if (hasMaterialDead || hasBlockedRelevant) {
        let downgraded = 0;
        for (const cat of analysis.categories) {
          for (const m of cat.measures) {
            // Only downgrade "No" verdicts with High/Medium confidence
            if (m.verdict === "No" && (m.confidence === "High" || m.confidence === "Medium")) {
              const originalConf = m.confidence;
              m.confidence = "Low";
              m.verdictNuance = (m.verdictNuance || "") +
                ` [Confidence downgraded from ${originalConf}: ${deadCount} gate-accepted document(s) failed to fetch (${deadFirstParty.length} first-party). Missing: ${deadTitles.join("; ")}]`;
              downgraded++;
            }
          }
        }
        if (downgraded > 0) {
          console.log(`[${companyName}] FETCH-CONFIDENCE: downgraded ${downgraded} measures from High/Medium to Low (${deadCount} dead accepted docs, ${deadFirstParty.length} first-party)`);
        }
      }
    }
  } catch (fcErr: any) {
    console.warn(`[${companyName}] Fetch-confidence adjustment failed (non-fatal): ${fcErr.message}`);
  }
  // ─── Coverage-Based Confidence Cap (P4c) ─────────────────────────────────────
  // A "No" verdict built on a thin, suspect, or minimal corpus should never be
  // reported as High confidence. This folds corpus validity + coverage signals into
  // a hard cap on negative confidence, making the tool honest about what it could not retrieve.
  {
    const freshCompany = await storage.getCompanyById(companyId, workspaceId);
    const diag = (freshCompany?.discoveryDiagnostics as any) || {};
    const coverageLevel = diag.coverage?.coverageLevel || "unknown";
    const isSuspectOrMinimal = coverageLevel === "suspect" || coverageLevel === "minimal";
    const shouldClamp = corpusValidityWarning || isSuspectOrMinimal;

    if (shouldClamp) {
      let cvClamped = 0;
      const reason = corpusValidityWarning
        ? "corpus validity warning — documents lack framework-relevant data"
        : `coverage level is "${coverageLevel}" — insufficient evidence for confident negatives`;
      for (const cat of analysis.categories) {
        for (const m of cat.measures) {
          if (m.verdict === "No" && (m.confidence === "High" || m.confidence === "Medium")) {
            const originalConf = m.confidence;
            m.confidence = "Low";
            m.verdictNuance = (m.verdictNuance || "") +
              ` [Confidence clamped from ${originalConf}: ${reason}]`;
            cvClamped++;
          }
        }
      }
      if (cvClamped > 0) {
        console.log(`[${companyName}] COVERAGE-CONFIDENCE-CLAMP: downgraded ${cvClamped} "No" measures to Low (${reason})`);
      }
    }
  }
  // ─── I49: REDESIGNED NO-RESULTS GUARD ──────────────────────────────────────
  // Distinguishes a genuinely empty/unscored analysis from a valid zero-score
  // analysis whose measures were evaluated and supported by available evidence.
  // A fetch diagnostic adjustment must not erase proof that measures were actually
  // evaluated. The guard rejects ONLY when the analysis is genuinely empty:
  //   (a) All measures have Low confidence AND
  //   (b) All measures ALSO had Low confidence BEFORE any fetch/coverage adjustment
  //       (i.e., the LLM scorer itself never produced a High/Medium verdict)
  //   (c) No measure has meaningful evidence (coverage !== "none" implies evidence was found)
  // If any measure had High/Medium confidence pre-adjustment, the analysis was
  // genuinely evaluated and a zero score is a valid evidence-backed outcome.
  {
    const allMeasuresPostLow = analysis.categories.every(c =>
      c.measures.every(m => m.confidence === "Low")
    );
    const allMeasuresPreLow = analysis.categories.every(c =>
      c.measures.every(m => preAdjustmentConfidence.get(m.measureId) === "Low")
    );
    // Evidence-backed: at least one measure had non-"none" coverage or non-empty quotes
    const hasAnyEvidence = analysis.categories.some(c =>
      c.measures.some(m => (m.coverage && m.coverage !== "none") || (m.quotes && m.quotes.length > 0))
    );
    // Scoring failure detection: check if ALL zero-score measures are scoring failures
    const allScoringFailures = analysis.categories.every(c =>
      c.measures.every(m => m.score === 0 && (m as any)._scoringFailure)
    );

    if (!analysis.aborted && analysis.totalScore === 0 && allMeasuresPostLow && allMeasuresPreLow && !hasAnyEvidence && !allScoringFailures) {
      // Genuinely empty: LLM never produced a confident verdict and no evidence was found
      console.warn(`[${companyName}] 0%-guard triggered: genuinely empty analysis (all measures Low pre- and post-adjustment, no evidence)`);
      await storage.updateCompany(companyId, workspaceId, { analysisStatus: "failed" });
      await storage.logProcessingError({
        workspaceId,
        companyId,
        companyName,
        stage: "score",
        error: "Analysis produced no results: all measures Low-confidence with no evidence (genuinely empty, not a valid zero)",
      });
      return null;
    }

    // Log valid-zero detection for observability
    if (analysis.totalScore === 0 && allMeasuresPostLow && !allMeasuresPreLow) {
      console.log(`[${companyName}] I49: Valid evidence-backed zero detected — pre-adjustment confidence was non-Low for at least one measure; preserving result`);
    } else if (analysis.totalScore === 0 && allMeasuresPostLow && hasAnyEvidence) {
      console.log(`[${companyName}] I49: Valid evidence-backed zero detected — measures have evidence coverage; preserving result`);
    }
  }

  // ─── Persist Results ──────────────────────────────────────────────────────
  // Framework-scoped clearing: only remove scores for this framework,
  // preserving scores from other frameworks.
  // Lifecycle fence: inside a worker attempt the clear is deferred into the same
  // fenced transaction as the insert below (replaceMeasureScoresFenced), so a
  // stale/cancelled attempt can never delete a newer attempt's scores. Outside a
  // worker attempt (scripts / direct calls) behaviour is unchanged.
  // Fail-closed: batch work without ownership context throws instead of
  // falling back to the unfenced clear + createMeasureScores below.
  const scoreOwnership = requireOwnershipForBatchWrite(batchId, "pipeline.score-write");
  if (!scoreOwnership) await storage.clearMeasureScoresForFramework(companyId, framework.id);

  // v3j (Obs 3.2): the deterministic force-include path is otherwise invisible to
  // downstream validators. We surface it WITHOUT a schema migration by tagging the
  // already-persisted quotes JSONB: any quote whose sourceUrl matches the measure's
  // forceIncludedDocUrl is annotated forceInclude=true. The /api/companies/:id
  // payload returns quotes verbatim, so validators can confirm the path fired.
  const normUrl = (u?: string) => (u || "").trim().toLowerCase().replace(/[#?].*$/, "").replace(/\/$/, "");
  // WS-B (P1): compute the IMMUTABLE framework-content hash ONCE for this run, from
  // the framework + the measures AS EXECUTED. Each per-decision trace binds to it so
  // a decision can be tied back to the exact framework content that produced it.
  const runFrameworkHash = computeFrameworkContentHash(framework as any, measures as any[]);
  const scoreRows = analysis.categories.flatMap((cat) =>
    cat.measures.map((m) => {
      const fiUrl = normUrl((m as any).forceIncludedDocUrl);
      const fiCount = (m as any).forceIncludedCount ?? 0;
      const quotes = (m.quotes || []).map((q) => {
        const fromForced = fiCount > 0 && !!fiUrl && normUrl((q as any).sourceUrl) === fiUrl;
        return fromForced ? { ...q, forceInclude: true } : q;
      });

      // I58: Persist a per-measure retrieval-diagnostic sidecar as an extra quote
      // entry so we can trace, offline, which documents' chunks reached the LLM
      // for each measure. Marked with sourceUrl 'diag://retrieval-v1' so the UI
      // ignores it (its quote-rendering filters by http(s) sourceUrl). This is a
      // non-scoring diagnostic and never influences the grade.
      const pd = (m as any).passageDiagnostics as any | undefined;
      const diagQuote = pd ? {
        text: JSON.stringify({
          v: 1,
          chunks: pd.chunkCount,
          chars: pd.totalChars,
          topicHits: pd.topicHits,
          forceIncludedCount: pd.forceIncludedCount,
          requiredDocPresent: pd.requiredDocPresent,
          topChunks: (pd.topChunks || []).slice(0, 5).map((c: any) => ({
            u: c.docUrl, t: (c.docTitle || "").slice(0, 80), s: c.score, f: c.forced,
          })),
          docBreakdown: (pd.docBreakdown || []).slice(0, 12),
          queryTerms: pd.queryTermCount,
        }),
        source: "retrieval-diagnostic",
        sourceUrl: "diag://retrieval-v1",
      } : null;
      // Task A: persist the deterministic evidence-gate outcome for this cell as
      // another diagnostic sidecar quote (sourceUrl 'diag://evidence-gate-v1', so
      // the UI's http(s)-only quote filter ignores it). This embeds the compact
      // gateResult in the EXISTING per-cell quotes JSON — no schema change, no
      // new table. Never influences the grade (the score is already gated upstream).
      const gr = (m as any).gateResult as
        | { quotesTotal: number; quotesValid: number; downgraded: boolean; failures: any[] }
        | undefined;
      const gateQuote = gr ? {
        text: JSON.stringify({
          v: 1,
          quotesTotal: gr.quotesTotal,
          quotesValid: gr.quotesValid,
          downgraded: gr.downgraded,
          failures: (gr.failures || []).map((f: any) => ({
            source: f.source,
            reasons: f.reasons,
            quote: String(f.quoteText || "").slice(0, 160),
          })),
        }),
        source: "evidence-gate",
        sourceUrl: "diag://evidence-gate-v1",
      } : null;
      const finalQuotes = [
        ...quotes,
        ...(diagQuote ? [diagQuote] : []),
        ...(gateQuote ? [gateQuote] : []),
      ];
      return {
        companyId,
        frameworkId: framework.id,
        measureId: m.measureId,
        category: m.category,
        categoryNumber: m.categoryNumber,
        title: m.title,
        definition: m.definition,
        score: m.score,
        coverage: m.coverage,
        confidence: m.confidence,
        evidenceSummary: m.evidenceSummary,
        quotes: finalQuotes,
        verdict: m.verdict,
        verdictNuance: m.verdictNuance,
        displayOrder: m.displayOrder,
        // v3e: persist abstain flag + evidence fingerprint for the answered-measures
        // denominator and cross-run drift detection / verdict caching.
        abstained: (m as any).abstained === true,
        evidenceFingerprint: (m as any).evidenceFingerprint ?? null,

        // Review fix: methodology stamping — enables cross-batch comparability
        modelId: (m as any)._gradedBy || null,
        promptHash: getPromptHash(settings.scoring_mode || "binary"),
        pipelineVersion: getPipelineVersion(),

        // Change C/D: persist rationale↔score consistency flags for design-time
        // re-adjudication (never affects the numeric score/verdict).
        rationaleScoreInconsistent: (m as any).rationaleScoreInconsistent === true,
        inconsistencyReason: (m as any).inconsistencyReason ?? null,
        needsReadjudication: (m as any).needsReadjudication === true,

        // WS-B (P1): immutable per-decision traceability record. Binds this cell to
        // its run/analysis ID, the immutable framework hash, the canonical rule that
        // governed it, the clauses used, the fallback-activation reason, the evidence
        // passage(s), and a three-valued validation status. FAIL-LOUD: an
        // un-attributable decision surfaces its reason in decisionTrace.diagnostics
        // (never a silently blank record).
        decisionTrace: (() => {
          const dt: any = buildDecisionTrace({
            companyId,
            measureId: m.measureId,
            verdict: m.verdict,
            quotes: finalQuotes,
            canonicalRuleTrace: (m as any).canonicalRuleTrace ?? null,
            runId: batchId ?? null,
            frameworkId: framework.id,
            frameworkVersion: (framework as any).version ?? null,
            frameworkHash: runFrameworkHash,
          });
          // CHANGE 5 (SCORING_PHYSICAL_HAZARD_TERM_REQUIRED): when the physical-hazard
          // gate downgraded this measure in the analyzer, surface the reason in the
          // trace diagnostics. The marker is only ever set when that flag is ON.
          if ((m as any).physicalHazardGateFired === true) {
            if (!Array.isArray(dt.diagnostics)) dt.diagnostics = [];
            dt.diagnostics.push(`physical-hazard-gate:${(m as any).physicalHazardGateReason ?? "downgraded"}`);
          }
          // Generic topic-term gate (SCORING_TOPIC_TERM_REQUIRED or per-framework
          // scoringFlags.topicTermRequired): surface the downgrade reason in the
          // trace diagnostics. The marker is only ever set when that gate fired.
          if ((m as any).topicTermGateFired === true) {
            if (!Array.isArray(dt.diagnostics)) dt.diagnostics = [];
            dt.diagnostics.push(`topic-term-gate:${(m as any).topicTermGateReason ?? "downgraded"}`);
          }
          // CHANGE 6 (reuses SCORING_VOTE_EXPORT): persist the self-consistency vote
          // inside the decision_trace jsonb without overwriting other trace data, so
          // the export can read it back. No-op when the flag is off or no vote exists.
          return withSelfConsistencyVoteInTrace(dt, (m as any).selfConsistencyVote, scoringVoteExportEnabled());
        })(),

        // DIAGNOSTIC-ONLY score-write provenance (batch-1255 §6.2): which job
        // attempt / batch wrote this row. Nullable; never read by scoring.
        attemptId: getDiagContext()?.attemptId ?? null,
        batchId: batchId ?? null,
      };
    })
  );

  setDiagStage("score-write");
  console.log(`[DIAG][score-write] company=${companyId} rows=${scoreRows.length} ${diagTags()}`);

  // ─── Finalize invariant: no COMPLETED job without a persisted result ─────────
  // A genuinely scored run ALWAYS yields ≥1 per-measure row: even an
  // evidence-backed 0% company produces a full set of "No"-verdict rows (that is
  // the whole point of the valid-zero handling above). An EMPTY scoreRows set on
  // THIS (normal, non-aborted) completion path therefore means the scoring pass
  // produced nothing to persist — and continuing would silently create the
  // "completed analysis job with no stored result" bug seen in prod (seed:
  // MICHELIN / company 145, cancelled batch 2763, framework 26): the fenced
  // replace below is framework-scoped, so `replaceMeasureScoresFenced(…, [])`
  // DELETEs any prior result for this (company, framework) and inserts nothing
  // yet returns `true`, after which the code falls through to mark the company
  // 'completed' and the worker calls completeJob — a terminal success carrying
  // zero stored scores, which also wipes the previous good result.
  //
  // Refuse to finalize: write NOTHING (no destructive empty replace, prior
  // result preserved) and return null, which runAnalysisPipeline maps to a
  // non-success ("Analysis produced no results", failureType 'scoring_error').
  // The job is then retried/failed by the worker — never recorded 'completed'
  // with no result. The abort-flush path (analysis.aborted) is intentionally
  // excluded: it is a deliberate operator partial-finalisation with its own
  // semantics and persists whatever partial scores exist just below.
  if (shouldRefuseEmptyFinalize(scoreRows.length, analysis.aborted === true)) {
    console.error(`[${companyName}] FINALIZE GUARD: scoring produced 0 measure rows — refusing to persist an empty result or mark completed (company=${companyId}, fw=${framework.id}, batch=${batchId ?? "none"}). Job will fail/retry instead of completing with no stored result.`);
    return null;
  }

  if (scoreOwnership) {
    const persisted = await storage.replaceMeasureScoresFenced(scoreOwnership, companyId, framework.id, scoreRows);
    if (!persisted) {
      // Permission to persist was revoked (cancel / supersession / timeout /
      // ownership loss). Nothing was written; stop before any company update.
      throw new LifecycleCancelledError("score_write_fenced", "pipeline.score-write");
    }
  } else {
    await storage.createMeasureScores(scoreRows);
  }

  // ─── Job-lifecycle F3 (abort-flush): partial finalisation ───────────────────
  // The scoring loop was stopped by an operator job-abort, so analysis.categories
  // holds ONLY the measures scored before the abort checkpoint, and they have just
  // been persisted above. Mark the company 'partial' (NOT 'completed'), record the
  // met/answered counts actually computed, and return early — the remaining
  // diagnostics below (coverage-from-sourcing, passage-retrieval summary, auto
  // re-examine, zero-corpus rerun) are best-effort enrichments that would add
  // latency and further LLM/network work to a run the operator explicitly aborted.
  if (analysis.aborted) {
    const abortMeasuresMet = scoreRows.length > 0
      ? analysis.categories.flatMap((c) => c.measures).filter((m) => m.verdict === "Yes").length
      : 0;
    await storage.updateCompany(companyId, workspaceId, {
      totalScore: analysis.scorePercentage,
      measuresMetCount: abortMeasuresMet,
      measuresTotalCount: (analysis as any).answeredCount ?? 0,
      summary: analysis.summary,
      analysisStatus: "partial",
    });
    console.warn(`[${companyName}] [F3] abort-flush persisted: ${scoreRows.length} partial score row(s), analysisStatus='partial'`);
    return analysis;
  }

  // Update company with results.
  // Populate measuresMetCount/measuresTotalCount (previously left null, which
  // surfaced as blank columns in the CSV/API export). "Met" counts measures with
  // a Yes verdict; partial verdicts contribute fractionally to the score but are
  // not counted as fully met here.
  const allMeasureResults = analysis.categories.flatMap((c) => c.measures);
  const measuresMet = allMeasureResults.filter((m) => m.verdict === "Yes").length;
  // v3e (Section 3): measuresTotalCount now reflects ANSWERED measures (the
  // denominator behind scorePercentage), so "X met of Y" is internally consistent
  // with the displayed percentage. The full framework size and abstained count are
  // also recorded for transparency.
  const answeredCount = (analysis as any).answeredCount ?? measures.length;
  const abstainedCount = (analysis as any).abstainedCount ?? 0;
  await storage.updateCompany(companyId, workspaceId, {
    totalScore: analysis.scorePercentage,
    measuresMetCount: measuresMet,
    measuresTotalCount: answeredCount,
    summary: analysis.summary,
    analysisStatus: "completed",
  });

  console.log(`[${companyName}] Analysis complete: ${analysis.scorePercentage}% (${measuresMet} met / ${answeredCount} answered; ${abstainedCount} abstained of ${measures.length} total)`);

  // ─── RC2: COVERAGE SUSPECT FROM PER-MEASURE SOURCING ───────────────────────────
  // Coverage must reflect the actual scoring outcome, not just document counts. A
  // company with a healthy, keyword-matching corpus can still leave many individual
  // measures with no usable source (the Grupo Aeroportuario "full despite 8
  // unsourced" case). Compute the share of ANSWERED measures that ended with ≥1
  // ELIGIBLE supporting source (a quote that is not disqualified and not a
  // diagnostic sidecar); when it falls below COVERAGE_SUSPECT_MIN_SOURCED_RATIO
  // (default 0.8), downgrade coverage to "suspect" — independent of, and OR-ed with,
  // the keyword-based corpus-validity trigger above. Surfaced in
  // discoveryDiagnostics.coverage so the dashboard shows "N of M measures have no
  // eligible source". Keys only off per-measure sourcing outcome; no company or
  // framework special-casing.
  try {
    const threshold = rc2CoverageSuspectMinSourcedRatio();
    const expectedSourcingOnly = r2SuspectExpectedSourcingEnabled();
    const sc = computeSourcingCoverage(allMeasureResults as any, threshold, { expectedSourcingOnly });
    if (sc.answeredMeasureCount > 0) {
      const priorDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
      const existingCoverage = priorDiag.coverage || {};
      // R2: in expected-sourcing mode the denominator is positive-verdict measures
      // (a source was expected), so word the reason accordingly; otherwise keep the
      // legacy "answered measures" wording.
      const scopeNoun = expectedSourcingOnly ? "assessed-present measures" : "measures";
      const coverageDowngradeNote =
        `${sc.unsourcedMeasureCount} of ${sc.answeredMeasureCount} ${scopeNoun} have no eligible source ` +
        `(sourced ratio ${sc.sourcedMeasureRatio.toFixed(2)} < ${threshold}).`;
      // OR with any pre-existing suspect state — never upgrade away a suspect flag.
      const alreadySuspect = existingCoverage.coverageLevel === "suspect" || priorDiag.coverageLevelOverride === "suspect";
      const nextCoverage: any = {
        ...existingCoverage,
        sourcedMeasureRatio: sc.sourcedMeasureRatio,
        unsourcedMeasureCount: sc.unsourcedMeasureCount,
        answeredMeasureCount: sc.answeredMeasureCount,
      };
      if (sc.suspect || alreadySuspect) {
        nextCoverage.coverageLevel = "suspect";
        nextCoverage.sourcingSuspectReason = sc.suspect ? coverageDowngradeNote : existingCoverage.sourcingSuspectReason;
      }
      await storage.updateCompany(companyId, workspaceId, {
        discoveryDiagnostics: {
          ...priorDiag,
          ...(sc.suspect ? { coverageLevelOverride: "suspect" } : {}),
          coverage: nextCoverage,
        } as any,
      });
      if (sc.suspect) {
        console.warn(`[${companyName}] RC2 coverage suspect: ${coverageDowngradeNote}`);
      }
    }
  } catch (rc2Err: any) {
    console.warn(`[${companyName}] RC2 coverage-from-sourcing check skipped (non-fatal): ${rc2Err?.message}`);
  }

  // ─── I51-B: PERSIST PASSAGE-RETRIEVAL SUMMARY (diagnostic-only) ─────────────
  // Compact per-measure telemetry showing what BM25 selected. Written to the
  // company's discoveryDiagnostics jsonb so it flows into result snapshots via
  // the existing worker manifest path. No scoring impact.
  try {
    const passageSummary = allMeasureResults
      .filter((m: any) => m.passageDiagnostics)
      .map((m: any) => ({
        measureId: m.measureId,
        verdict: m.verdict,
        score: m.score,
        docBreakdown: m.passageDiagnostics.docBreakdown,
        queryTermCount: m.passageDiagnostics.queryTermCount,
        topChunks: m.passageDiagnostics.topChunks.slice(0, 3), // top 3 to keep size down
      }));
    if (passageSummary.length > 0) {
      const priorDiag = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
      await storage.updateCompany(companyId, workspaceId, {
        discoveryDiagnostics: {
          ...priorDiag,
          passageRetrievalSummary: passageSummary,
        } as any,
      });
      console.log(`[${companyName}] Persisted passage-retrieval summary for ${passageSummary.length} measures`);
    }
  } catch (passageErr: any) {
    console.warn(`[${companyName}] Failed to persist passage-retrieval summary (non-fatal): ${passageErr.message}`);
  }

  // ─── I45: PERSIST SCORING DIAGNOSTICS ─────────────────────────────────────────
  // Record scoring diagnostics (timeouts, fallbacks, failures) to processing_errors
  // so Gate Report diagnostics can expose them per company.
  const scoringDiag = (analysis as any).scoringDiagnostics;
  if (scoringDiag && (scoringDiag.scoringFailures > 0 || scoringDiag.fallbackUsed > 0 || scoringDiag.timeouts > 0)) {
    try {
      await storage.logProcessingError({
        workspaceId,
        companyId,
        companyName,
        stage: "scoring_diagnostics",
        error: JSON.stringify(scoringDiag),
      });
    } catch (diagErr: any) {
      console.warn(`[${companyName}] Failed to persist scoring diagnostics: ${diagErr?.message}`);
    }
  }

  // ─── I51-A: MASS SCORING-FAILURE DETECTION ────────────────────────────────
  // Non-negotiable rule from handoff: "Provider failures, timeouts, or fetch
  // failures must not silently become zero scores." When >THRESHOLD of a
  // company's answered measures come back with _scoringFailure set, the whole
  // scoring pass was invalid — mark the company analysisStatus as
  // "scoring_failure" so downstream metrics can exclude it rather than treat
  // the mass-zero as substantive. Framework-agnostic and generic.
  try {
    const MASS_FAILURE_THRESHOLD = parseFloat(process.env.MASS_SCORING_FAILURE_THRESHOLD || "0.5");
    // Scoring failures are now abstained (excluded from totals) after their bounded
    // retries, so this detector must count them REGARDLESS of the abstained flag —
    // otherwise abstaining a crash cell would silently hide it from the mass-failure
    // safety net. Ratio = failures / (genuinely-answered + failures), i.e. the same
    // denominator as before crash cells were abstained.
    const failuresInAnswered = allMeasureResults.filter((r: any) => r._scoringFailure).length;
    const answeredForRatio = allMeasureResults.filter((r: any) => !r.abstained || r._scoringFailure).length;
    const failureRatio = answeredForRatio > 0 ? failuresInAnswered / answeredForRatio : 0;
    if (failureRatio > MASS_FAILURE_THRESHOLD) {
      console.error(`[${companyName}] MASS SCORING FAILURE: ${failuresInAnswered}/${answeredForRatio} measures failed (ratio ${(failureRatio*100).toFixed(0)}%) — marking analysisStatus=scoring_failure`);
      const priorDiagForFail = (await storage.getCompanyById(companyId, workspaceId))?.discoveryDiagnostics as any || {};
      await storage.updateCompany(companyId, workspaceId, {
        analysisStatus: "scoring_failure",
        discoveryDiagnostics: {
          ...priorDiagForFail,
          scoringFailureSummary: {
            failedMeasures: failuresInAnswered,
            answeredMeasures: answeredForRatio,
            failureRatio: Math.round(failureRatio * 100) / 100,
            threshold: MASS_FAILURE_THRESHOLD,
            detectedAt: new Date().toISOString(),
          },
        } as any,
      });
      try {
        await storage.logProcessingError({
          workspaceId, companyId, companyName, stage: "mass_scoring_failure",
          error: `${failuresInAnswered}/${answeredForRatio} measures failed (>${(MASS_FAILURE_THRESHOLD*100).toFixed(0)}% threshold). Score is not substantive.`,
        });
      } catch { /* non-fatal */ }
    }
  } catch (msfErr: any) {
    console.warn(`[${companyName}] Mass scoring-failure detection error (non-fatal): ${msfErr?.message}`);
  }

  // ─── v3j (Bug 2): RECORD FORCE-INCLUDE INVARIANT VIOLATIONS ─────────────────
  // The analyzer asserts that every filing-bound measure whose required document
  // was present in the corpus received at least one genuine forced body chunk.
  // A violation is the exact Bug-2 regression (e.g. Salesforce Risk Q1 saw no
  // real Item 1A body). We persist violations to processing_errors so a portfolio
  // run is auditable and can be gated, without aborting this company's other
  // (valid) scores.
  const fiInvariant = (analysis as any).forceIncludeInvariant as
    | { ok: boolean; checked: number; violations: Array<{ measureId: string; reason: string }> }
    | undefined;
  if (fiInvariant && !fiInvariant.ok) {
    console.error(`[${companyName}][invariant][FAIL] ${fiInvariant.violations.length} force-include violation(s): ${fiInvariant.violations.map((v) => `${v.measureId} (${v.reason})`).join("; ")}`);
    try {
      await storage.logProcessingError({
        workspaceId,
        companyId,
        companyName,
        stage: "score",
        error: `Force-include invariant violated for ${fiInvariant.violations.length} measure(s): ${fiInvariant.violations.map((v) => `${v.measureId} [${v.reason}]`).join("; ")}`,
      });
    } catch (e: any) {
      console.warn(`[${companyName}] Failed to record force-include invariant violation: ${e?.message}`);
    }
  } else if (fiInvariant) {
    console.log(`[${companyName}][invariant][OK] force-include satisfied for ${fiInvariant.checked} filing-bound measure(s)`);
  }

  // ─── Auto-Pin Sources ──────────────────────────────────────────────────────
  // When analysis finds evidence, auto-pin those source URLs so they're always
  // re-checked in future runs (ensures consistency across iterations).
  //
  // FW25 FIX 2: auto-pins are now scoped PER FRAMEWORK in company.autoPinnedByFramework
  // (Record<frameworkId, string[]>), deduped and capped to the framework's
  // perCompanyDocCap. Previously every Yes/Partial source was appended to the flat,
  // framework-shared company.pinnedDocuments with NO cap and NO cross-run dedup, so the
  // corpus doubled run-over-run and other frameworks' / stale / wrong-entity pins bled
  // in. pinnedDocuments is now left untouched (MANUAL pins only — e.g. Michelin's pin).
  try {
    const autoPinSettings = await storage.getSettings(workspaceId);
    if (autoPinSettings.auto_pin_sources === "true") {
      const newPins: string[] = [];
      const seenNew = new Set<string>();
      for (const cat of analysis.categories) {
        for (const m of cat.measures) {
          if (m.verdict === "Yes" || m.verdict === "Partial") {
            for (const quote of m.quotes) {
              if (quote.source && quote.source.startsWith("http") && !seenNew.has(quote.source)) {
                seenNew.add(quote.source);
                newPins.push(quote.source);
              }
            }
          }
        }
      }

      if (newPins.length > 0) {
        const cap = frameworkPerCompanyDocCap(framework as any);
        const existingByFw: Record<string, string[]> =
          ((company as any).autoPinnedByFramework as Record<string, string[]>) || {};
        const existingForFw = getFrameworkAutoPins(existingByFw, (framework as any).id);
        const mergedForFw = mergeAutoPins({ existingFrameworkAutoPins: existingForFw, newPins, cap });
        const nextByFw = { ...existingByFw, [String((framework as any).id)]: mergedForFw };
        await storage.updateCompany(companyId, workspaceId, { autoPinnedByFramework: nextByFw });
        console.log(
          `[${companyName}] Auto-pinned ${newPins.length} evidence source(s) for framework ${(framework as any).id} ` +
          `(fw total: ${mergedForFw.length}${cap != null ? `, cap ${cap}` : ", no cap"}); manual pinnedDocuments untouched`,
        );
      }
    }
  } catch (pinError: any) {
    console.warn(`[${companyName}] Auto-pin failed (non-fatal): ${pinError.message}`);
  }

  return analysis;
}

// ─── Auto-Reexamination Gate (v3k-r15) ──────────────────────────────────────
// A company can "complete" with an EMPTY or thin corpus for two very different
// reasons:
//   (1) FETCH-COVERAGE ARTIFACT — its primary filings were discovered but the
//       fetches failed (timeouts, Chromium fork exhaustion during a degraded
//       window, transient CDN blocks). The score understates true disclosure.
//   (2) LEGITIMATE NO-DISCLOSURE — a substantial corpus was fetched and read,
//       but it genuinely contains no qualifying framework evidence.
// Only (1) warrants a re-examination. The gate below fires ONLY when the
// persisted fetch-coverage diagnostics flag thin/degraded retrieval AND the
// usable corpus is small, and it is strictly bounded so it can never loop.
const AUTO_REEXAM_MAX = parseInt(process.env.AUTO_REEXAM_MAX || "3", 10);
// AUTO_REEXAM_MAX_CHARS declared at module top (shared with fetch-coverage block).

/**
 * Decide whether a just-finalized company should be automatically re-examined
 * because its corpus was degraded by fetch failures (NOT a legitimate zero).
 * Returns true if a re-examination was enqueued (caller should treat the run as
 * superseded), false if the result should stand as-is.
 */
async function maybeAutoReexamine(opts: {
  company: Company;
  framework: Framework;
  workspaceId: number;
  totalScore: number;
}): Promise<boolean> {
  const { company, framework, workspaceId } = opts;
  const companyId = company.id;
  const companyName = company.name;
  try {
    // Re-read the company to get the freshly-persisted diagnostics + score.
    const fresh = await storage.getCompanyById(companyId, workspaceId);
    const diag = (fresh?.discoveryDiagnostics as any) || {};
    const coverage = diag.fetchCoverage || null;
    const reexam = diag.autoReexam || { count: 0 };
    const score = typeof fresh?.totalScore === "number" ? fresh.totalScore : opts.totalScore;

    // GUARD 1 — only ever consider a (near-)zero result. A scored company has
    // demonstrably usable evidence and must never be churned.
    if (score > 0) return false;

    // GUARD 2 — bounded retries: never loop.
    if ((reexam.count || 0) >= AUTO_REEXAM_MAX) {
      console.log(`[${companyName}] Auto-reexam SKIPPED: retry budget exhausted (${reexam.count}/${AUTO_REEXAM_MAX})`);
      return false;
    }

    // GUARD 3 — the result must look like a FETCH-COVERAGE ARTIFACT, not a
    // legitimate no-disclosure zero. Two independent conditions must hold:
    //   (a) the fetch-coverage diagnostics already flagged thin/degraded
    //       retrieval (most docs dead, low fetch ratio, or a dead primary
    //       filing) — this is the same `lowEvidence` signal surfaced in the UI;
    //   (b) the USABLE corpus is small (< AUTO_REEXAM_MAX_CHARS). A large corpus
    //       (e.g. a 3.6M-char filer) is never a fetch failure even if many
    //       ancillary URLs went dead, so it is treated as a legitimate zero.
    const corpusChars = await storage.getCorpusCharCount(companyId);
    const degradedRetrieval = !!coverage && coverage.lowEvidence === true;
    const thinCorpus = corpusChars < AUTO_REEXAM_MAX_CHARS;

    if (!degradedRetrieval || !thinCorpus) {
      // Instruction 17: Even if corpus is thick, check if first-party docs are
      // overwhelmingly dead. If >=50% of first-party docs are dead AND there are
      // >=3 first-party docs, this is NOT a legitimate zero — it's a fetch-layer
      // failure that should be escalated.
      const allDocs = await storage.getAcceptedDocuments(companyId);
      const firstPartyDocs = allDocs.filter((d: any) => d.sourceType === "first_party");
      // Fix 2c: count 'inaccessible' as dead for the auto-reexam escalation trigger —
      // both signal a fetch-layer failure on first-party docs, not absent content.
      const firstPartyDead = firstPartyDocs.filter((d: any) => d.fetchStatus === "dead" || d.fetchStatus === "inaccessible").length;
      const firstPartyDeadRatio = firstPartyDocs.length > 0 ? firstPartyDead / firstPartyDocs.length : 0;

      if (firstPartyDeadRatio >= 0.5 && firstPartyDocs.length >= 3) {
        console.log(
          `[${companyName}] Auto-reexam ESCALATED: firstPartyDead=${firstPartyDead}/${firstPartyDocs.length} ` +
          `(ratio=${Math.round(firstPartyDeadRatio * 100)}%), retrying with fresh browser instance`
        );
        // Don't skip — fall through to the retry logic below
      } else {
        console.log(
          `[${companyName}] Auto-reexam SKIPPED: legitimate zero ` +
            `(corpusChars=${corpusChars}, lowEvidence=${coverage?.lowEvidence ?? "n/a"}, ` +
            `fetchRatio=${coverage?.fetchRatio ?? "n/a"}, dead=${coverage?.documentsDead ?? "n/a"}, ` +
            `firstPartyDead=${firstPartyDead}/${firstPartyDocs.length})`
        );
        return false;
      }
    }

    // All guards passed — this is a fetch-coverage artifact. Record the bounded
    // retry in discoveryDiagnostics (no migration) and enqueue a fresh run that
    // forces re-discovery + re-fetch of the previously-dead documents.
    const nextCount = (reexam.count || 0) + 1;
    await storage.updateCompany(companyId, workspaceId, {
      discoveryDiagnostics: {
        ...diag,
        autoReexam: {
          count: nextCount,
          lastTriggeredAt: new Date().toISOString(),
          reason: `degraded fetch coverage: ${coverage.documentsFetched}/${coverage.documentsDiscovered} fetched, ` +
            `${coverage.documentsDead} dead, ratio ${coverage.fetchRatio}, corpusChars ${corpusChars}`,
        },
      } as any,
    });

    const enq = await storage.enqueueReexamination({
      companyId,
      companyName,
      frameworkId: framework.id,
      workspaceId,
    });
    if (enq) {
      console.warn(
        `[${companyName}] AUTO-REEXAM TRIGGERED (${nextCount}/${AUTO_REEXAM_MAX}): ` +
          `corpusChars=${corpusChars}, fetchRatio=${coverage.fetchRatio}, ` +
          `dead=${coverage.documentsDead}/${coverage.documentsDiscovered} ` +
          `-> re-enqueued as batch ${enq.batchId}, job ${enq.jobId} (skipFetch=false)`
      );
      return true;
    }
    return false;
  } catch (err: any) {
    console.warn(`[${companyName}] Auto-reexam check failed (non-fatal): ${err.message}`);
    return false;
  }
}

/**
 * Auto-rerun — bounded zero-corpus re-run (REPLACES any static char/doc floor).
 *
 * Fires ONLY on the R4 signal (`analysis.emptyCorpus.isEmpty` — 0 usable chunks
 * across ALL measures on a NON-empty fetched corpus, i.e. a degenerate/empty
 * evidence pack, not a genuine no-disclosure zero). When it fires, the outcome
 * must change from a silent success-with-29-No into an operational failure that
 * is either re-run once more (fresh discovery+fetch — a fresh chance for a
 * transient content-linkage race) or, once the dedicated budget is spent,
 * recorded as "Insufficient corpus" rather than emitting zeros.
 *
 * The rerun counter is DEDICATED (discoveryDiagnostics.zeroCorpusRerun.count,
 * capped at MAX_ZERO_CORPUS_RERUNS) and SEPARATE from the worker's general
 * MAX_RETRY_ATTEMPTS so a genuinely-empty company can't burn the whole budget.
 *
 * CRITICAL GATING — must NOT loop on known-deterministic classes where a re-run
 * cannot change state:
 *   (a) unresolved/absent company domain — a rerun can't resolve provenance;
 *       quarantine immediately.
 *   (b) anti-bot-stub-dominated corpus (dominated by sub-STUB_MAX_CHARS stub
 *       docs, Santos class) WHEN the residential proxy is NOT enabled — the
 *       stubs will re-fetch identically; quarantine. When the proxy IS enabled
 *       (EVOMI_PROXY_USER/PASS set) the stubs are no longer deterministic, so
 *       the corpus BECOMES eligible for rerun.
 *
 * Returns the decision so the caller can shape the PipelineResult:
 *   outcome="rerun"      → a fresh re-examination batch was enqueued (supersede)
 *   outcome="capped"     → dedicated budget spent → mark Insufficient corpus
 *   outcome="quarantine" → deterministic class → mark Insufficient corpus
 *   outcome="disabled"|"not_empty" → no-op, let the normal result stand
 */
const ZERO_CORPUS_STUB_MAX_CHARS = parseInt(process.env.ZERO_CORPUS_STUB_MAX_CHARS || "500", 10);
async function maybeZeroCorpusRerun(opts: {
  company: Company;
  framework: Framework;
  workspaceId: number;
  analysis: AnalysisResult;
}): Promise<{ outcome: "rerun" | "capped" | "quarantine" | "disabled" | "not_empty"; reason?: string }> {
  const { company, framework, workspaceId, analysis } = opts;
  const companyId = company.id;
  const companyName = company.name;
  if (!isZeroCorpusRerunEnabled()) return { outcome: "disabled" };
  // Fire strictly on the R4 mechanical-emptiness signal, never on a score value.
  if (!analysis?.emptyCorpus?.isEmpty) return { outcome: "not_empty" };
  try {
    const fresh = await storage.getCompanyById(companyId, workspaceId);
    const diag = (fresh?.discoveryDiagnostics as any) || {};
    const rerun = diag.zeroCorpusRerun || { count: 0 };

    // GATING (a): unresolved/absent domain → deterministic, quarantine (a rerun
    // cannot fix provenance). The worker already treats no-domain as
    // non-retriable; we keep that and refuse to loop here too.
    const domain = ((fresh?.domain as string) || "").trim();
    // FIX 3 — SAFE PATH / reader-audit note: the insufficient-corpus outcomes in
    // this file deliberately keep analysis_status = "completed" (not a new
    // "insufficient_corpus" value). A reader audit showed many consumers key off
    // the literal "completed" — the server "Analyzed" stat (api.ts), the
    // reconciler zero-score re-exam sweep that re-queues completed+0 companies
    // (reconciler.ts), storage.getCompletedCompanyIds, and the client Analyzed
    // count / score distribution / average score (DashboardPage). Rewriting the
    // durable status here would silently drop these companies from the re-exam
    // sweep and skew the dashboard. The evidence gap is instead detected and
    // CLASSIFIED read-side by GET /api/diagnostics/universe-completeness (it
    // reads this "completed + zero measure scores + Insufficient-corpus summary"
    // shape). Same reasoning applies to the other "completed" corpus-refusal
    // sites below (budget-exhausted rerun, no-documents-fetched, primaries-missing).
    const persistQuarantine = async (reason: string) => {
      try {
        await storage.updateCompany(companyId, workspaceId, {
          analysisStatus: "completed",
          totalScore: 0,
          summary: `Insufficient corpus — zero usable content across all measures (quarantined: ${reason}; a re-run cannot change this outcome).`,
          discoveryDiagnostics: {
            ...diag,
            zeroCorpusRerun: { ...rerun, quarantined: true, quarantineReason: reason, lastCheckedAt: new Date().toISOString() },
          } as any,
        } as any);
      } catch (e: any) {
        console.warn(`[${companyName}] Zero-corpus quarantine persist failed (non-fatal): ${e.message}`);
      }
    };

    if (!domain) {
      console.warn(`[${companyName}] ZERO-CORPUS RERUN QUARANTINED: no confirmed company domain — deterministic, not re-running`);
      await persistQuarantine("unresolved_domain");
      return { outcome: "quarantine", reason: "unresolved_domain" };
    }

    // GATING (b): anti-bot-stub dominance. Determine whether the fetched corpus
    // is dominated by sub-threshold stub documents (Santos class). Proxy-aware:
    // stubs are deterministic ONLY when the residential proxy is absent.
    const proxyEnabled = !!(process.env.EVOMI_PROXY_USER && process.env.EVOMI_PROXY_PASS);
    let stubDominated = false;
    try {
      const fetched = await storage.getAllFetchedDocumentsForCompany(companyId);
      if (fetched.length > 0) {
        const stubCount = fetched.filter(d => ((d.content || "").length) < ZERO_CORPUS_STUB_MAX_CHARS).length;
        stubDominated = stubCount / fetched.length >= 0.8;
      }
    } catch (e: any) {
      console.warn(`[${companyName}] Zero-corpus stub-dominance check failed (non-fatal): ${e.message}`);
    }
    if (stubDominated && !proxyEnabled) {
      console.warn(`[${companyName}] ZERO-CORPUS RERUN QUARANTINED: anti-bot-stub-dominated corpus and residential proxy NOT enabled — deterministic, not re-running (set EVOMI_PROXY_USER/PASS to make this eligible)`);
      await persistQuarantine("anti_bot_stub_no_proxy");
      return { outcome: "quarantine", reason: "anti_bot_stub_no_proxy" };
    }

    // BUDGET: dedicated, separate from the worker's general retry budget.
    if ((rerun.count || 0) >= MAX_ZERO_CORPUS_RERUNS) {
      console.warn(`[${companyName}] ZERO-CORPUS RERUN budget exhausted (${rerun.count}/${MAX_ZERO_CORPUS_RERUNS}) — marking Insufficient corpus (not scored)`);
      try {
        await storage.updateCompany(companyId, workspaceId, {
          analysisStatus: "completed",
          totalScore: 0,
          summary: `Insufficient corpus — zero usable content across all measures after ${rerun.count} bounded re-run(s).`,
          discoveryDiagnostics: {
            ...diag,
            zeroCorpusRerun: { ...rerun, capped: true, lastCheckedAt: new Date().toISOString() },
          } as any,
        } as any);
      } catch (e: any) {
        console.warn(`[${companyName}] Zero-corpus cap persist failed (non-fatal): ${e.message}`);
      }
      return { outcome: "capped" };
    }

    // ELIGIBLE: increment the dedicated counter and enqueue a fresh re-run
    // (full re-discovery + re-fetch — fresh chance for the transient race).
    const nextCount = (rerun.count || 0) + 1;
    await storage.updateCompany(companyId, workspaceId, {
      discoveryDiagnostics: {
        ...diag,
        zeroCorpusRerun: {
          count: nextCount,
          lastTriggeredAt: new Date().toISOString(),
          reason: `zero usable corpus (R4 emptyCorpus: ${analysis.emptyCorpus?.reason || "unknown"})`,
          proxyEnabled,
          stubDominated,
        },
      } as any,
    } as any);
    const enq = await storage.enqueueReexamination({ companyId, companyName, frameworkId: framework.id, workspaceId });
    if (enq) {
      console.warn(`[${companyName}] ZERO-CORPUS RERUN TRIGGERED (${nextCount}/${MAX_ZERO_CORPUS_RERUNS}): R4 emptyCorpus reason=${analysis.emptyCorpus?.reason} proxyEnabled=${proxyEnabled} stubDominated=${stubDominated} -> re-enqueued as batch ${enq.batchId}, job ${enq.jobId}`);
      return { outcome: "rerun" };
    }
    // Enqueue failed → fall back to marking Insufficient corpus so we still don't
    // record a silent success-with-zeros.
    return { outcome: "capped" };
  } catch (err: any) {
    console.warn(`[${companyName}] Zero-corpus rerun check failed (non-fatal): ${err.message}`);
    return { outcome: "not_empty" };
  }
}

// ─── Combined Pipeline (both phases in sequence) ────────────────────────────

export async function runAnalysisPipeline(opts: PipelineOptions): Promise<PipelineResult> {
  const { company, framework, measures, workspaceId, batchId, cancelCheck, skipFetch, skipDiscovery, sourceBatchId, recheck, boostScoringTokens, abortCheck } = opts;
  const companyName = company.name;
  const companyId = company.id;
  const pipelineStart = Date.now();

  // Fix 1 (abort-on-timeout): when the hard PIPELINE_TIMEOUT_MS below fires,
  // withTimeout rejects the outer promise but the underlying pipelinePromise
  // keeps running — orphaning for the full fetch/discovery/analyze tail and
  // holding the shared worker slot + PG pool away from fast resume retries.
  // Flip this flag in that path and compose it into the cancel check threaded
  // to every phase, so the orphan stops at its next cooperative-cancel
  // checkpoint (fetch pool L1023/L1291, fetch pass L912, analyze L2187) within
  // seconds (in-flight HTTP drains in ≤ its own socket timeout; no NEW work
  // starts). Composes with the worker watchdog, which drives cancelCheck.
  let pipelineTimedOut = false;
  const effectiveCancel = () => (cancelCheck?.() ?? false) || pipelineTimedOut;

  // P0.3 (timeout inversion): the SOFT pipeline deadline. It fires BEFORE the hard
  // withTimeout backstop (and well before the job watchdog). When it fires we flip
  // this flag, which composes into the abortCheck threaded to runAnalyzePhase, so
  // the scoring loop stops at its next checkpoint and takes the EXISTING F3
  // abort-flush path — persisting the measures scored so far and marking the company
  // 'partial' (a terminal-but-saved result) instead of being hard-killed by the
  // watchdog with all partial work lost. The hard withTimeout below remains only as
  // a last-resort backstop if the flush itself wedges. The timer is armed and
  // cleared alongside the hard guillotine further down.
  let pipelineSoftDeadlineHit = false;
  const softAbortCheck = () => (abortCheck?.() ?? false) || pipelineSoftDeadlineHit;

  // PR 1 · Change 4: instantiate the per-batch dedupe registry ONCE per pipeline
  // run. Threaded into runAnalyzePhase → analyzeCompanyMeasures so re-retrieval
  // can fire at most 1x per (company, measure) per batch. Cost gate.
  //
  // NOTE: today runAnalysisPipeline is invoked once per (company, framework)
  // by the worker, so "per batch" collapses to "per company" — which is still
  // the correct cost bound for this change since dedupe is keyed on
  // (companyId, measureId). Batch-scoped sharing would only widen the guard,
  // never narrow it, and can be layered on later without touching this file.
  const { RetrievalReviewQueue } = await import("./retrieval-review-queue.js");
  const reviewQueue = new RetrievalReviewQueue();

  // CORPUS REPLAY GUARD: when sourceBatchId is set, fetch/discovery/upsert is forbidden.
  // The pipeline MUST operate in score-only mode reading from the source corpus.
  if (sourceBatchId && !skipFetch) {
    throw new Error(`Corpus replay requires skipFetch=true (sourceBatchId=${sourceBatchId}). Refusing to run discovery/fetch during replay.`);
  }

  // ── Score-Only Replay harness (SCORE_ONLY_REPLAY) ──────────────────────────
  // HOLD EVIDENCE CONSTANT: when the harness is ON and this (company, framework)
  // has a pinned frozen_corpus_snapshot, bypass discovery + fetch + extraction
  // and feed EXACTLY that pinned corpus to scoring. The decision is a pure
  // function (decideScoreOnlyReplay) so the replay/skip/off contract is unit
  // tested. The pinned-corpus probe only runs when the flag is on AND no
  // batch_corpus replay (sourceBatchId) is already active, so with the flag off
  // there is zero behaviour change and no extra DB read.
  let scoreOnlyReplay = false;
  let effectiveSkipFetch = skipFetch;
  {
    const replayEnabled = scoreOnlyReplayEnabled();
    let pinnedDocCount = 0;
    if (replayEnabled && !sourceBatchId) {
      try {
        const pinned = await storage.getFrozenCorpus(companyId, freezeFrameworkKey({ flagOn: frameworkLineageFreezeEnabled(), frameworkId: framework.id, frameworkLineageId: (framework as any).frameworkLineageId }));
        pinnedDocCount = pinned.length;
      } catch (probeErr: any) {
        console.warn(`[${companyName}] SCORE_ONLY_REPLAY pinned-corpus probe failed (non-fatal), treating as no-pinned: ${probeErr?.message}`);
        pinnedDocCount = 0;
      }
    }
    const decision = decideScoreOnlyReplay({
      enabled: replayEnabled,
      sourceBatchIdPresent: !!sourceBatchId,
      pinnedDocCount,
      coldStartDiscovers: scoreOnlyReplayColdStartDiscoversEnabled(),
    });
    if (decision.mode === "discover") {
      // Cold start (SCORE_ONLY_REPLAY_COLD_START_DISCOVERS on): the harness is ON
      // but nothing is frozen yet for this pair. Do NOT skip — fall through to a
      // normal discovery+score run. The worker freezes the golden snapshot on
      // success (writeFrozenCorpus, first-wins), so the NEXT run of this pair
      // replays against it and evidence is held constant from here on. This is
      // what lets a fresh set of companies / a new framework yield complete
      // results in one run without a prior golden run.
      console.log(`[${companyName}] SCORE_ONLY_REPLAY cold-start: ${decision.reason} for (company=${companyId}, fw=${framework.id}) — running a normal discovery+freeze this run (no prior run required); subsequent runs will replay the frozen corpus.`);
    }
    if (decision.mode === "skip") {
      // Fail-safe: NO pinned corpus for this pair. Skip the company with a clear
      // logged reason — explicitly DO NOT fall through to re-discovery, which
      // would move the evidence and defeat the harness. Non-retriable (see
      // retry-policy NON_RETRIABLE_ERRORS "score-only-replay") so the worker does
      // not loop a fresh discovery on top.
      console.warn(`[${companyName}] SCORE_ONLY_REPLAY: ${decision.reason} for (company=${companyId}, fw=${framework.id}) — SKIPPING company (NOT re-discovering; evidence held constant).`);
      return {
        success: false,
        error: `score-only-replay: no pinned corpus for company=${companyId} fw=${framework.id} — skipped (no re-discovery)`,
        documentsProcessed: 0,
        documentsFresh: 0,
        documentsCached: 0,
        failureType: "no_documents" as const,
      };
    }
    if (decision.mode === "replay") {
      scoreOnlyReplay = true;
      effectiveSkipFetch = true; // bypass discovery + fetch + extraction entirely
      console.log(`[${companyName}] SCORE_ONLY_REPLAY ACTIVE (${decision.reason}) for (company=${companyId}, fw=${framework.id}): bypassing discovery/retrieval/extraction; feeding pinned corpus straight to scoring.`);
    }
  }

  // Wrap the entire pipeline in a hard timeout to prevent any single company
  // from blocking the worker indefinitely. This ensures batch counters always
  // increment and the batch eventually completes.
  // DIAGNOSTIC-ONLY (batch-1255 §6.3): attempt-wide stage timer. The pipeline
  // body runs in a child diag context carrying it, so ops the orphaned body
  // performs AFTER the hard timeout are logged as post-close ops. Pure
  // observation — the promise, its result and the timeout race are unchanged.
  const diagPipelineTimer = startStageTimer("pipeline", companyName);
  console.log(`[DIAG][pipeline] start company="${companyName}" opts_attempt_id=${opts.attemptId ?? "-"} ${diagTags()}`);
  const pipelinePromise = runWithChildTimer(diagPipelineTimer, () => (async (): Promise<PipelineResult> => {
    try {
      // Phase 1: Fetch (unless skipping to reuse cached docs)
      // PR 1 · Change 1c: type widened to carry the optional issuerProfile returned
      // by runFetchPhase; used to thread the profile into the analyze phase.
      let fetchResult: { fetchedCount: number; totalAccepted: number; issuerProfile?: import("./issuer-profile.js").IssuerProfile; corpusReadiness?: { ready: boolean; reason?: string; primariesDiscovered: number; primariesFetched: number; ownIssuerFetched: number; refetchAttempts: number } } = { fetchedCount: 0, totalAccepted: 0 };
      if (!effectiveSkipFetch) {
        setDiagStage("fetch");
        fetchResult = await runFetchPhase({ company, framework, workspaceId, batchId, cancelCheck: effectiveCancel, batchFetchState: opts.batchFetchState, skipDiscovery, recheck });
        
        if (effectiveCancel()) {
          return { success: false, error: "Cancelled", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0, failureType: "cancelled" as const };
        }

        if (fetchResult.fetchedCount === 0) {
          await storage.updateCompany(companyId, workspaceId, {
            analysisStatus: "completed",
            totalScore: 0,
            summary: "No documents could be fetched for analysis.",
          });
          // Auto-reexamination gate: if this empty corpus is a fetch-coverage
          // artifact (degraded retrieval, thin corpus) and the bounded retry
          // budget remains, enqueue a fresh re-discovery+re-fetch run. We then
          // return success:true so the worker does NOT also fire its generic
          // retry (which would reuse the same empty corpus) and the originating
          // batch counter advances cleanly. The re-exam runs as its own batch.
          const reexamined = await maybeAutoReexamine({ company, framework, workspaceId, totalScore: 0 });
          if (reexamined) {
            return {
              success: true,
              documentsProcessed: 0,
              documentsFresh: fetchResult.totalAccepted,
              documentsCached: 0,
            };
          }
          return {
            success: false,
            error: "No documents could be fetched",
            documentsProcessed: 0,
            documentsFresh: fetchResult.totalAccepted,
            documentsCached: 0,
            failureType: "no_documents" as const,
          };
        }

        // R1 — Corpus-readiness: when no genuine own-issuer fetched evidence was
        // found, the company is NO LONGER refused. It continues into the normal
        // analyze/score phase so a score is produced and saved, and is FLAGGED
        // for the dashboard low-document-count table via the persisted
        // discoveryDiagnostics.corpusReadiness (ready=false,
        // reason="primary_not_identified", written in runFetchPhase). The
        // analyze phase merges (never overwrites) discoveryDiagnostics, so the
        // flag survives to the end of the scored run — no re-assert needed here.
        if (isCorpusReadinessBarrierEnabled() && fetchResult.corpusReadiness && fetchResult.corpusReadiness.ready === false) {
          const cr = fetchResult.corpusReadiness;
          console.warn(`[${companyName}] CORPUS-READINESS: proceeding to score despite no own-issuer evidence (ownIssuerFetched=${cr.ownIssuerFetched}, ${cr.primariesFetched}/${cr.primariesDiscovered} regex-primary docs fetched) — company flagged "primary not identified" for review`);
        }
      } else {
        console.log(`[${companyName}] Skipping fetch phase (reusing cached documents)`);
        // Ensure status reflects we're past fetching
        await storage.updateCompany(companyId, workspaceId, { analysisStatus: "fetched" });
      }

      // Phase 2: Analyze
      // PR 1 · Change 1c: pass the resolved issuerProfile from Phase 1 into the
      // analyze phase so the pre-BM25 chunk sanity gate can fire. Undefined when
      // skipFetch=true (replay); gate is inert in that case.
      // PR 1 · Change 4: pass the reviewQueue + skipFetch through so the analyzer
      // can gate auto re-retrieval on the same dedupe registry used for the
      // whole pipeline run.
      setDiagStage("analyze");
      // TEST-ONLY (inert unless DIAG_FAULT_INJECT + DIAG_FAULT_BATCH/JOB target this
      // attempt): simulate an operator cancel arriving as the attempt enters
      // DB-bound analysis/scoring.
      await maybeFireCancel("cancel_waiting_db", "pipeline.analyze:pre-runAnalyzePhase", { batchId, companyId });
      const analysis = await runAnalyzePhase({
        company, framework, measures, workspaceId, batchId,
        sourceBatchId: opts.sourceBatchId,
        cancelCheck: effectiveCancel,
        issuerProfile: fetchResult.issuerProfile,
        reviewQueue,
        skipFetch: effectiveSkipFetch,
        // Score-Only Replay: load EXACTLY the pinned frozen_corpus_snapshot docs
        // as the evidence corpus (see runAnalyzePhase doc-loading branch).
        scoreOnlyReplay,
        // Job-lifecycle F1: failed-company re-run token boost, threaded through.
        boostScoringTokens,
        // Job-lifecycle F3 (abort-flush): per-job operator abort check, threaded
        // SEPARATELY from cancelCheck (a batch cancel discards; a job abort flushes).
        // P0.3: composed with the SOFT pipeline-deadline flag so a deadline flush
        // takes the SAME partial-save path as an operator abort.
        abortCheck: softAbortCheck,
      });

      if (!analysis) {
        return {
          success: false,
          error: "Analysis produced no results",
          documentsProcessed: fetchResult.fetchedCount,
          documentsFresh: fetchResult.totalAccepted,
          documentsCached: 0,
          failureType: "scoring_error" as const,
        };
      }

      const elapsed = Math.round((Date.now() - pipelineStart) / 1000);
      console.log(`[${companyName}] Pipeline completed in ${elapsed}s`);

      // Auto-rerun — bounded zero-corpus re-run (R4-signal-driven). This runs
      // BEFORE the generic auto-reexam because it is the more specific signal:
      // "0 usable chunks across ALL measures" (a degenerate/empty pack) is an
      // operational failure, not a legitimate zero. Replaces any static char/doc
      // floor. When the corpus is mechanically empty we NEVER return the silent
      // success-with-29-No result — either a fresh bounded re-run supersedes it,
      // or (budget spent / deterministic class) it becomes an "Insufficient
      // corpus" operational failure. No-op when disabled or corpus non-empty.
      if (analysis.emptyCorpus?.isEmpty && isZeroCorpusRerunEnabled()) {
        const zc = await maybeZeroCorpusRerun({ company, framework, workspaceId, analysis });
        if (zc.outcome === "rerun") {
          // Superseded by a fresh re-examination batch; return success so the
          // worker does not ALSO fire its generic retry on the same corpus.
          return {
            success: true,
            documentsProcessed: fetchResult.fetchedCount,
            documentsFresh: fetchResult.totalAccepted,
            documentsCached: effectiveSkipFetch ? fetchResult.fetchedCount : 0,
          };
        }
        if (zc.outcome === "capped" || zc.outcome === "quarantine") {
          // Operational failure (NOT a silent success). Marked "Insufficient
          // corpus" inside the helper; surface a non-retriable failure so the
          // worker records it as a final failure rather than looping.
          return {
            success: false,
            analysis,
            error: `Insufficient corpus — zero usable content across all measures (${zc.outcome}${zc.reason ? ": " + zc.reason : ""})`,
            documentsProcessed: fetchResult.fetchedCount,
            documentsFresh: fetchResult.totalAccepted,
            documentsCached: effectiveSkipFetch ? fetchResult.fetchedCount : 0,
            failureType: "scoring_error" as const,
          };
        }
      }

      // Auto-reexamination gate on the NORMAL completion path: a company can
      // finish with >0 fetched docs yet a 0% score because the few docs that
      // fetched were ancillary while the primary filings died. If the corpus is
      // thin AND fetch coverage was flagged degraded, re-examine (bounded). A
      // large, genuinely-zero corpus is left untouched.
      // F3: an operator-aborted partial must NOT trigger an auto-reexamination —
      // the operator stopped this run deliberately; re-enqueuing it would defeat
      // the abort and spend further budget.
      if (!analysis.aborted && (analysis.scorePercentage ?? 0) <= 0) {
        await maybeAutoReexamine({ company, framework, workspaceId, totalScore: 0 });
      }

      return {
        success: true,
        analysis,
        // F3: surface the abort-flush outcome so the worker records this job as a
        // terminal (non-retriable) completion that counts toward batch progress.
        aborted: analysis.aborted === true,
        documentsProcessed: fetchResult.fetchedCount,
        documentsFresh: fetchResult.totalAccepted,
        documentsCached: effectiveSkipFetch ? fetchResult.fetchedCount : 0,
      };
    } catch (error: any) {
      // Lifecycle: a dispatch gate / fenced write threw because this attempt lost
      // permission (cancel, supersession, timeout, ownership loss). Report it as
      // the cancellation the worker already recognises, and write NOTHING — a
      // stale attempt must not overwrite the owning attempt's company status.
      if (isLifecycleCancelledError(error)) {
        console.warn(`[${companyName}] Pipeline stopped by lifecycle fence: ${error.message} ${diagTags()}`);
        return { success: false, error: "Cancelled", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0, failureType: "cancelled" as const };
      }
      console.error(`[${companyName}] Pipeline error: ${error.message}`);
      await storage.updateCompany(companyId, workspaceId, { analysisStatus: "failed" });
      // I45: Persist structured pipeline failure with type classification
      const isTimeout = error instanceof TimeoutError || /timed? ?out|ETIMEDOUT/i.test(error.message);
      await storage.logProcessingError({
        workspaceId,
        companyId,
        companyName,
        stage: isTimeout ? "pipeline_timeout" : "pipeline_error",
        error: JSON.stringify({
          type: isTimeout ? "timeout" : "error",
          message: error.message,
          stack: error.stack?.slice(0, 500) || "",
        }),
      });
      return {
        success: false,
        error: error.message,
        documentsProcessed: 0,
        documentsFresh: 0,
        documentsCached: 0,
        failureType: (isTimeout ? "timeout" : "error") as "timeout" | "error",
      };
    }
  })());

  // Apply the hard pipeline timeout (BACKSTOP). This is the last-resort guillotine
  // below the job watchdog; it only fires if the SOFT-deadline partial-save flush
  // (below) itself wedges past the grace window.
  // TEST-ONLY: equals PIPELINE_TIMEOUT_MS unless DIAG_FAULT_INJECT targets this batch/job.
  const pipelineHardMs = faultTimeoutMs("pipeline_timeout", PIPELINE_TIMEOUT_MS, { batchId, companyId });
  // P0.3: arm the SOFT deadline so a slow job flushes partial scores FIRST. Fires
  // strictly before the hard backstop (soft = hard - flush grace, by construction in
  // deadlines.ts). unref so it can never keep the process alive on its own; cleared
  // in the finally once the race settles. A fault-injected tiny hard backstop still
  // wins the race (soft stays at its real value), preserving existing timeout tests.
  let pipelineSoftTimer: NodeJS.Timeout | undefined = setTimeout(() => {
    pipelineSoftDeadlineHit = true;
    const elapsed = Math.round((Date.now() - pipelineStart) / 1000);
    console.warn(`[${companyName}] PIPELINE SOFT DEADLINE after ${elapsed}s (limit ${Math.round(PIPELINE_SOFT_DEADLINE_MS / 1000)}s) — signalling partial-save abort-flush before hard backstop/watchdog`);
  }, PIPELINE_SOFT_DEADLINE_MS);
  pipelineSoftTimer.unref?.();
  // Lifecycle — REVOCATION PATHS (independent; all converge on revokeAttempt):
  //   #1 worker JOB_TIMEOUT watchdog  → worker.ts processJob watchdog timer
  //      (revokeAttempt(lifecycle, "job_watchdog_timeout")).
  //   #2 THIS pipeline timeout        → revoked synchronously inside the
  //      withTimeout timer callback below (reason "pipeline_timeout").
  //   #3 discovery's own timeout      → discovery.ts searchCompanyDocuments
  //      timer callback (reason "discovery_timeout").
  // None waits for another: whichever deadline fires first revokes. Each
  // revocation happens at the timer instant, i.e. BEFORE this function returns
  // its failure result, and therefore before the worker runs failJob and
  // before any requeue/retry of the job. The in-process flag is a fast path;
  // the SQL ownership/deadline predicates in runFencedWrite remain the
  // authority (a late write from this attempt is refused even if this
  // process never observed the revoke).
  const pipelineLifecycle = getDiagContext()?.lifecycle;
  try {
    const diagResult = await withTimeout(
      pipelinePromise,
      pipelineHardMs,
      `[${companyName}] pipeline`,
      () => revokeAttempt(pipelineLifecycle, "pipeline_timeout"),
    );
    diagPipelineTimer?.finish(diagResult?.success ? "ok" : `failed:${diagResult?.failureType ?? "result"}`, diagResult?.error);
    return diagResult;
  } catch (timeoutError: any) {
    diagPipelineTimer?.finish(timeoutError instanceof TimeoutError ? "timeout" : "error", timeoutError);
    if (timeoutError instanceof TimeoutError) {
      // Fix 1: flip the abort flag so the still-running pipelinePromise (the
      // orphan) stops launching/awaiting new work at its next checkpoint,
      // rather than running the full tail and starving fast resume retries.
      pipelineTimedOut = true;
      // Lifecycle: the timeout revokes this attempt's permission to dispatch or
      // persist (in-process notification; the SQL deadline/ownership guards are
      // the authority). Aborts in-flight search requests.
      // Already revoked at the timer instant (onTimeout above); idempotent.
      revokeAttempt(pipelineLifecycle, "pipeline_timeout");
      const elapsed = Math.round((Date.now() - pipelineStart) / 1000);
      console.error(`[${companyName}] PIPELINE TIMEOUT after ${elapsed}s — marking as failed; signalling orphan abort`);
      await storage.updateCompany(companyId, workspaceId, { analysisStatus: "failed" });
      // I45: Persist explicit timeout status with structured provenance so Gate
      // Report diagnostics can distinguish timeout zeros from no-evidence zeros.
      await storage.logProcessingError({
        workspaceId,
        companyId,
        companyName,
        stage: "pipeline_timeout",
        error: JSON.stringify({
          type: "timeout",
          elapsedSeconds: elapsed,
          limitSeconds: Math.round(pipelineHardMs / 1000),
          message: `Pipeline timed out after ${elapsed}s (limit: ${pipelineHardMs / 1000}s)`,
        }),
      });
      return {
        success: false,
        error: `Pipeline timed out after ${elapsed}s`,
        documentsProcessed: 0,
        documentsFresh: 0,
        documentsCached: 0,
        failureType: "timeout" as const,
      };
    }
    throw timeoutError;
  } finally {
    // P0.3: disarm the soft-deadline timer once the race has settled (success,
    // partial-flush, hard timeout, or throw) so it can never fire late.
    if (pipelineSoftTimer) { clearTimeout(pipelineSoftTimer); pipelineSoftTimer = undefined; }
  }
}
