/**
 * BullMQ Worker for CompanyIQ v3
 * 
 * Implements fair-share scheduling across workspaces:
 * - Each workspace gets equal processing priority regardless of batch size
 * - Configurable concurrency per worker instance
 * - Automatic retry with exponential backoff (up to 3 attempts)
 * - Jobs that fail all retries are marked "failed" and batch progress updates
 * - Graceful shutdown handling
 */

import { Worker, Job } from "bullmq";
import { getRedisConnection } from "./redis.js";
import { runAnalysisPipeline, type PipelineResult, type BatchFetchState, newBatchFetchState } from "./lib/pipeline.js";
import * as storage from "./storage.js";
import crypto from "crypto";
import { isBatchCancelled, isBatchCancelledCached, markBatchCancelled, forgetBatchCancellation, isJobAbortedCached, forgetJobAbort } from "./cancellation.js";
import { detectScoreAnomalies } from "./lib/anomaly-detection.js";
import { resolveDeadlines, assertDeadlineOrdering, describeDeadlines } from "./lib/deadlines.js";
import { routeFailedBatch } from "./lib/batch-completion-route.js";
import { startReconciler, stopReconciler } from "./reconciler.js";
import { markBatchCompleteness } from "./lib/completeness-marker.js";
import { detectStalledBatch } from "./lib/stalled-batch.js";
import { STALLED_BATCH_REQUEUE } from "./lib/robustness-flags.js";
import { isCreditAlertActive, isProxyCreditAlertActive, ProviderScoringError } from "./lib/credit-breaker.js";
import { hasAnyLiveScoringProvider, assertNoFallbackSafe } from "./lib/ai-providers.js";
import {
  classifyProviderError,
  pauseProvider,
  resumeProvider,
  isProviderPaused,
  getAllPausedProviders,
  buildOperationalStatus,
  buildFailureRecord,
  type ProviderPauseState,
} from "./lib/provider-resilience.js";
import { buildGateReport, deploymentFingerprintFromEnvironment, fingerprintsEqual, type EvidenceSnapshot } from "./lib/reliability.js";
import { loadAdaptiveConfig, decideConcurrency, getSignalSnapshot } from "./lib/adaptive-concurrency.js";
import { runWithLlmContext } from "./lib/llm-usage.js";
import { isolationEnabled, runPipelineIsolated } from "./lib/job-isolation.js";
import { drainWorkerWithTimeout, resolveDrainTimeoutMs } from "./lib/worker-drain.js";
import { isRetriableError, fenceCancelledResult } from "./lib/retry-policy.js";
import { enforceBatchStopRule, readStopRuleThreshold, runStopRuleCancelSequence, COUNT_BATCH_FAILURES_SQL, isStopRuleFailure } from "./lib/batch-stop-rule.js";
import { resolveBatchResiliencePolicy, decideBatchContinuation, resolveResilienceConfig } from "./lib/batch-resilience-policy.js";
import { resolveStageInstrumentationPolicy, StageLedger, formatHeartbeatLog, observeResourceWait } from "./lib/stage-instrumentation.js";
import { resolvePipelineTimeBudgetPolicy, resolveEffectiveBudget, evaluateTimeBudget, stageProgressFromSpans } from "./lib/pipeline-time-budget.js";
import { processorSlotBroker } from "./lib/processor.js";
import { runWithDiagContext, setDiagStage, diagTags } from "./lib/diag-context.js";
import { createAttemptLifecycle, revokeAttempt, ownershipFromContext, dispatchRevokedReason, startOwnershipWatch, raceWithWatchdog } from "./lib/lifecycle-fence.js";
import { cancelTrace, maskToken, attachBullLockDiag, detachBullLockDiag, registerRedisForDiag } from "./lib/runtime-diag.js";
// WP08 — immutable replay / dependency-aware run manifest (additive telemetry).
import { buildAndRecordRunManifest } from "./lib/run-manifest.js";
// WP02/A1: additive research-state accounting. Pure derivation — never affects
// scores/verdicts; attached to the snapshot as metadata only.
import { buildManifest, deriveResearchStatus } from "../shared/research-state.js";
import { rc1EmbeddingContentCheckEnabled, rc1ChecklistContentFetchChars, rc7CorpusReuseAcrossRunsEnabled, shouldReuseCorpusForRerun, p1RecheckReusesCorpusEnabled, p1FrameworkScopedCorpusEnabled, frozenCorpusOrphanGuardEnabled, frozenCorpusContentHashReuse, r1ChecklistContentFallbackEnabled, frameworkLineageFreezeEnabled, freezeFrameworkKey, checklistSourceTypeClassifyEnabled } from "./lib/scoring-fix-flags.js";
import { evaluateFrameworkActiveGuard, buildInactiveFrameworkMessage } from "./lib/framework-active-guard.js";
// CHANGE 7: the scorer's source-type classifier, injected into the checklist builder.
import { detectSourceTypes } from "./lib/discovery.js";
import { resolveFrozenCorpus } from "./lib/retrieval-funnel.js";
import { computeCompanyScore } from "../shared/verdict.js";
// A9 / WP15 (truthful publication). Build the canonical per-cell publication
// record for each company and store it in the snapshot metadata so every reader
// surface (API/UI/CSV/Word/PDF) derives verdict/evidence/research-status from
// one shape and cannot diverge (PU01 / CV07). Additive — never changes a score.
import { buildPublicationRecord } from "./lib/truthful-publication.js";
import { computeFrameworkContentHash } from "./lib/framework-v2/reliability/decision-trace.js";
import { measureContentHash } from "./lib/framework-v2/reliability/canonical-rule.js";
import { computeBatchFingerprint } from "./lib/corpus-replay.js";
import { getPromptHash } from "./lib/analyzer.js";
import { getProviderStatus } from "./lib/ai-providers.js";
import { getConfiguredFallbackOrder } from "./lib/provider-resilience.js";
// WP14 / B6 — connection-budget-aware worker concurrency (kill-switch CAPACITY_POLICY).
import { resolveEffectiveConcurrency, loadCapacityConfig } from "./lib/capacity-config.js";
// Phase 3 / M4 — separate bounded resource pools (browser-recovery vs analysis),
// composed under the B6 97-usable connection ceiling (kill-switch
// RESOURCE_POOL_POLICY). At the shipped default (`shared`) this is byte-identical
// to the B6 shared slot count.
import { resolveResourcePools } from "./lib/resource-pools.js";

const QUEUE_NAME = "analysis";
const MAX_CONCURRENT = parseInt(process.env.WORKER_CONCURRENCY || "10", 10);
// WP14 / B6 — connection-budget-aware worker concurrency behind CAPACITY_POLICY.
// At the SHIPPED DEFAULT (static) this resolves to exactly MAX_CONCURRENT, so the
// worker behaves byte-identically to prior production. `shadow` logs the budget-
// derived value but still USES MAX_CONCURRENT; `dynamic` applies the budget-derived
// value (which can only ever LOWER concurrency as replicas scale, never raise it).
// Pure/DB-free; does NOT touch the analyzer/evidence/scoring path or any pool max.
const CAPACITY = resolveEffectiveConcurrency(loadCapacityConfig());
// Phase 3 / M4: resolve the resource-pool layout. At the shipped default
// (RESOURCE_POOL_POLICY=shared) `separated` is false and the effective analysis
// concurrency is exactly `sharedSlots` (== CAPACITY.effectiveConcurrency), so the
// worker is byte-identical to prior production. When `separated` is armed, the
// analysis pool is the dedicated `pools.analysis` slot count (composed under the
// B6 ceiling), leaving browser-recovery its own bounded pool.
const RESOURCE_POOLS = resolveResourcePools({ cfg: loadCapacityConfig() });
const EFFECTIVE_CONCURRENCY = RESOURCE_POOLS.separated
  ? RESOURCE_POOLS.pools.analysis
  : RESOURCE_POOLS.sharedSlots;
// P0.3 (timeout inversion): the per-job watchdog is DERIVED from the pipeline
// deadline (+ margin) in deadlines.ts so it can never again be configured BELOW
// the pipeline deadline (prod batch 2780: watchdog 55m < pipeline 75m → every
// heavy job hard-killed before its partial-save could run). resolveDeadlines
// clamps a too-low explicit JOB_TIMEOUT_MS UP (with a warning) and
// assertDeadlineOrdering fails fast if the ordering is ever inverted.
const DEADLINES = resolveDeadlines();
for (const w of DEADLINES.warnings) console.error(`[deadlines] ${w}`);
assertDeadlineOrdering(DEADLINES);
console.log(`[deadlines] resolved: ${describeDeadlines(DEADLINES)}`);
const JOB_TIMEOUT = DEADLINES.jobWatchdogMs; // = pipeline hard backstop + watchdog margin
// Job-lifecycle F1: paired longer watchdog budget for a failed-company re-run
// (rerunBoost). A re-run uses the boosted scoring token budget, so a company's
// analysis can legitimately take longer — the watchdog must not guillotine it at
// the first-pass cap. Defaults to 2× JOB_TIMEOUT so it scales with prod's env
// value (e.g. JOB_TIMEOUT_MS=3300000 → 6600000ms); override via JOB_TIMEOUT_BOOST_MS.
const JOB_TIMEOUT_BOOST = parseInt(process.env.JOB_TIMEOUT_BOOST_MS || String(JOB_TIMEOUT * 2), 10) || (JOB_TIMEOUT * 2);
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 30000; // 30 seconds between retries

// ── Stall-recovery tuning (decoupled from JOB_TIMEOUT) ──────────────────────
// Previously lockDuration == stalledInterval == JOB_TIMEOUT (10 min), so a job
// orphaned by a dead worker (e.g. an OOM kill) was not reclaimed for up to the
// full 10-minute window. We instead use a SHORT lock that BullMQ auto-renews
// every lockDuration/2 while the worker's event loop is alive, plus a short
// stalled-check interval, so a genuinely dead worker's job is moved back to
// 'wait' and reprocessed within ~1–2 min. Legitimately long jobs (up to
// JOB_TIMEOUT) stay alive via lock auto-renewal; the real end-to-end cap is
// enforced by the in-process Promise.race(JOB_TIMEOUT) watchdog around the
// pipeline, which is independent of lockDuration. maxStalledCount bounds how
// many times a repeatedly-stalling job is recovered before BullMQ fails it
// (the DB-level claimJob attempt counter, capped at MAX_RETRY_ATTEMPTS, remains
// the authoritative reprocessing limit).
const WORKER_LOCK_DURATION_MS = parseInt(process.env.WORKER_LOCK_DURATION_MS || "60000", 10); // 60s
const WORKER_STALLED_INTERVAL_MS = parseInt(process.env.WORKER_STALLED_INTERVAL_MS || "30000", 10); // 30s
const WORKER_MAX_STALLED_COUNT = parseInt(process.env.WORKER_MAX_STALLED_COUNT || "2", 10);

// Track cancelled batches
const cancelledBatches = new Set<number>();
// 42-F: Batch-scoped circuit-breaker state, keyed by batchId.
const batchFetchStates = new Map<number, BatchFetchState>();

export interface AnalysisJobData {
  kind?: "analysis";
  jobId: number;
  companyId: number;
  frameworkId: number;
  batchId: number;
  workspaceId: number;
  skipFetch?: boolean;
  skipDiscovery?: boolean; // Resume-not-restart retry: reuse persisted corpus, skip discovery search
  sourceBatchId?: number; // Corpus replay: read corpus from this source batch
  recheck?: boolean; // Re-examine / re-run job: use the longer fetch-phase budget
  forceRefresh?: boolean; // RC7: explicitly force fresh discovery, bypassing corpus-reuse
  // Job-lifecycle F1: failed-company re-run boost. Set by the re-run/re-examine
  // enqueue paths. Drives BOTH the scoring max-output-token boost (threaded into
  // the pipeline as boostScoringTokens) AND a paired longer job watchdog budget
  // (effectiveJobTimeout below). Framework/company-agnostic; inert when absent.
  rerunBoost?: boolean;
  // BRANCH D (framework selection guard): explicit experiment escape hatch. When
  // true, this run bypasses FRAMEWORK_ACTIVE_GUARD and may score an inactive
  // framework (e.g. dual-version small-batch experiments). Inert when absent, so
  // normal runs are unaffected. The established run-tag mechanism
  // (LLM_USAGE_TAG="experiment:…") is ALSO honoured by the guard.
  allowInactiveFramework?: boolean;
}

export interface ReliabilityFinalizerData {
  kind: "reliability_finalizer";
  testCycleId: string;
  workspaceId: number;
  expectedCompanyCount: number;
  deploymentFingerprint: ReturnType<typeof deploymentFingerprintFromEnvironment>;
}

export type QueueJobData = AnalysisJobData | ReliabilityFinalizerData;

async function finalizeReliabilityCycle(data: ReliabilityFinalizerData): Promise<PipelineResult> {
  const existing = await storage.getGateReport(data.testCycleId, data.workspaceId);
  if (existing) return { success: true, documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };

  const snapshots = await storage.getAcceptedEvidenceSnapshots(data.testCycleId, data.workspaceId) as EvidenceSnapshot[];
  const selection = (await import("./lib/reliability.js")).selectValidEvidenceSnapshots(snapshots, {
    expectedCompanyCount: data.expectedCompanyCount,
    deploymentFingerprint: data.deploymentFingerprint,
    requiredSnapshotCount: 4,
  });
  for (const rejected of selection.rejected) {
    await storage.recordReliabilityAuditEvent({
      workspaceId: data.workspaceId,
      batchId: rejected.snapshot.batchId,
      artifactId: rejected.snapshot.runKey,
      eventType: "rejection",
      reason: rejected.reason,
      metadata: { testCycleId: data.testCycleId, finalizer: true },
    });
  }
  if (selection.accepted.length !== 4) {
    throw new Error(`Gate Report waiting for four valid accepted snapshots; found ${selection.accepted.length}`);
  }

  const report = buildGateReport(data.testCycleId, selection.accepted, data.deploymentFingerprint, data.expectedCompanyCount);
  if (report.gates.length !== 7 || report.gates.some((gate) => !gate.passed)) {
    throw new Error("Gate Report schema or gate validation failed");
  }
  const reportMarkdown = [
    `# Gate Report: ${data.testCycleId}`,
    "",
    `Source run keys: ${report.sourceRunKeys.join(", ")}`,
    "",
    "## Gates",
    ...report.gates.map((gate) => `- Gate ${gate.id} (${gate.name}): ${gate.passed ? "PASS" : "FAIL"} — ${gate.reason}`),
    "",
    "## Machine-readable report",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
  ].join("\\n");
  const saved = await storage.saveGateReportIdempotent({
    workspaceId: data.workspaceId,
    testCycleId: data.testCycleId,
    deploymentFingerprint: data.deploymentFingerprint,
    sourceRunKeys: report.sourceRunKeys,
    reportData: report,
    reportMarkdown,
  });
  if (!saved) throw new Error("Gate Report persistence returned no row");
  await storage.recordReliabilityAuditEvent({
    workspaceId: data.workspaceId,
    eventType: "finalization",
    reason: "idempotent Gate Report persisted after four accepted snapshots",
    metadata: { testCycleId: data.testCycleId, reportId: saved.id, sourceRunKeys: report.sourceRunKeys },
  });
  return { success: true, documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
}

export async function enqueueReliabilityFinalizer(data: ReliabilityFinalizerData): Promise<void> {
  const { getQueue } = await import("./queue.js");
  const q = getQueue();
  const jobId = `reliability-finalizer-${data.testCycleId}`;
  const existing = await q.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === "completed" || state === "waiting" || state === "active" || state === "delayed") return;
    if (state === "failed") await existing.remove();
  }
  await q.add(`reliability-finalizer-${data.testCycleId}`, data, {
    priority: 0,
    jobId,
  });
}

// ─── Retry Helpers ─────────────────────────────────────────────────────────

// isRetriableError / fenceCancelledResult live in ./lib/retry-policy.ts (moved
// verbatim) so the isolated path is classified by the same implementation.

/**
 * Detect if an error is a provider quota/auth failure that should trigger a
 * system-wide pause rather than a per-job retry. Returns the failure class
 * or null if it's a normal retriable/non-retriable error.
 */
function isProviderQuotaError(error: any): boolean {
  if (error instanceof ProviderScoringError) {
    return error.failureClass === "quota_exhausted" || error.failureClass === "authentication";
  }
  if (typeof error === "string") {
    return error.includes("quota_exhausted") || error.includes("ProviderScoringError");
  }
  return false;
}

async function reEnqueueForRetry(jobData: AnalysisJobData, attemptNumber: number): Promise<void> {
  // Never resurrect a cancelled batch via a retry.
  if (cancelledBatches.has(jobData.batchId) || isBatchCancelledCached(jobData.batchId)) {
    console.log("[Worker] Skipping retry re-enqueue for job " + jobData.jobId + " — batch " + jobData.batchId + " is cancelled");
    return;
  }
  try {
    const { getQueue } = await import("./queue.js");
    const q = getQueue();
    const delay = RETRY_DELAY_MS * attemptNumber;
    const jobName = "analysis-" + jobData.batchId + "-" + jobData.companyId + "-retry" + attemptNumber;
    const jobIdStr = "batch-" + jobData.batchId + "-company-" + jobData.companyId + "-attempt" + (attemptNumber + 1);
    // Resume-not-restart: if the first attempt already persisted a corpus, skip
    // the discovery fan-out on retry (fetch phase still runs for pending docs).
    let resumeData = jobData;
    try {
      const existing = await storage.getAcceptedDocuments(jobData.companyId);
      if (existing && existing.length > 0) {
        resumeData = { ...jobData, skipDiscovery: true };
        console.log("[Worker] Retry will RESUME (skip discovery) for job " + jobData.jobId + " — " + existing.length + " accepted documents already persisted");
      }
    } catch (e: any) {
      console.warn("[Worker] resume-check failed, retry will restart from discovery: " + e.message);
    }
    await q.add(jobName, resumeData, { delay, priority: 1, jobId: jobIdStr });
    console.log("[Worker] Re-enqueued job " + jobData.jobId + " for retry (attempt " + (attemptNumber + 1) + "/" + MAX_RETRY_ATTEMPTS + ", delay " + delay + "ms)");
  } catch (err: any) {
    console.error("[Worker] Failed to re-enqueue job " + jobData.jobId + ": " + err.message);
  }
}

// ─── Job Processor ──────────────────────────────────────────────────────────

async function processAnalysisJob(job: Job<QueueJobData>): Promise<PipelineResult> {
  if (job.data.kind === "reliability_finalizer") {
    return finalizeReliabilityCycle(job.data);
  }
  const { jobId, companyId, frameworkId, batchId, workspaceId, skipFetch, skipDiscovery, sourceBatchId, recheck, forceRefresh, rerunBoost, allowInactiveFramework } = job.data;
  // Job-lifecycle F1: on a failed-company re-run, pair the boosted scoring token
  // budget with a longer watchdog so the (legitimately slower) re-run is not
  // guillotined at the first-pass cap. All downstream watchdog deadlines use this.
  const effectiveJobTimeout = rerunBoost ? JOB_TIMEOUT_BOOST : JOB_TIMEOUT;
  if (rerunBoost) {
    console.log(`[Worker][F1] job ${jobId} (company=${companyId}) re-run boost: watchdog ${JOB_TIMEOUT}ms → ${effectiveJobTimeout}ms + boosted scoring token budget`);
  }

  console.log("[Worker] Processing job " + jobId + ": company=" + companyId + ", framework=" + frameworkId + ", batch=" + batchId + ", workspace=" + workspaceId);

  // CREDIT BREAKER PAUSE: only pause when the ENTIRE fallback chain is exhausted.
  // A single provider hitting 402 raises an alert, but that alone should NOT halt
  // the worker — the fallback chain (OpenRouter, DeepSeek, Claude, OpenAI, ...) can
  // still carry the load. The correct pause condition is: alert active AND no
  // scoring provider is live. This lets OpenRouter (with independent billing) act
  // as the fail-safe route when a specific provider runs out of credit.
  const alertActive = await isCreditAlertActive();
  const noLiveProvider = alertActive && !hasAnyLiveScoringProvider();
  if (process.env.CREDIT_PAUSE_ENABLED !== "false" && noLiveProvider) {
    if (!(cancelledBatches.has(batchId) || isBatchCancelledCached(batchId))) {
      const delayMs = parseInt(process.env.CREDIT_PAUSE_REQUEUE_MS || "60000", 10);
      try {
        const { getQueue } = await import("./queue.js");
        const q = getQueue();
        const jobIdStr = "batch-" + batchId + "-company-" + companyId + "-creditpause-" + Date.now();
        await q.add("analysis-creditpause-" + batchId + "-" + companyId, job.data, { delay: delayMs, priority: 1, jobId: jobIdStr });
        console.warn("[Worker] ALL SCORING PROVIDERS EXHAUSTED — job " + jobId + " re-queued with " + delayMs + "ms delay (add credit to any provider incl. OpenRouter to resume)");
      } catch (err: any) {
        console.error("[Worker] Credit-pause re-enqueue failed for job " + jobId + ": " + err.message);
      }
    }
    return { success: false, error: "Paused: all scoring providers credit-exhausted", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  // PROXY CREDIT BREAKER PAUSE: unlike the LLM breaker above (which only pauses
  // when the ENTIRE scoring fallback chain is exhausted), the residential proxy
  // has NO fallback route. When it runs out of credit (Evomi returns HTTP 402)
  // document fetches through it silently fail and every company would be scored
  // on missing evidence. So we halt UNCONDITIONALLY while the proxy alert is
  // active and re-queue the job so it auto-resumes once credit is topped up and
  // the alert is cleared (via /system/alerts/resume or a successful probe fetch).
  if (process.env.CREDIT_PAUSE_ENABLED !== "false" && (await isProxyCreditAlertActive())) {
    if (!(cancelledBatches.has(batchId) || isBatchCancelledCached(batchId))) {
      const delayMs = parseInt(process.env.CREDIT_PAUSE_REQUEUE_MS || "60000", 10);
      try {
        const { getQueue } = await import("./queue.js");
        const q = getQueue();
        const jobIdStr = "batch-" + batchId + "-company-" + companyId + "-proxypause-" + Date.now();
        await q.add("analysis-proxypause-" + batchId + "-" + companyId, job.data, { delay: delayMs, priority: 1, jobId: jobIdStr });
        console.warn("[Worker] RESIDENTIAL PROXY CREDIT EXHAUSTED — job " + jobId + " re-queued with " + delayMs + "ms delay (add credit in the Evomi dashboard, then resume to continue)");
      } catch (err: any) {
        console.error("[Worker] Proxy credit-pause re-enqueue failed for job " + jobId + ": " + err.message);
      }
    }
    return { success: false, error: "Paused: residential proxy credit-exhausted", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  // OFF-PEAK SCHEDULING GATE: If this batch is marked offPeakOnly and we are
  // currently in a DeepSeek peak hour (01:00-04:00 or 06:00-10:00 UTC), re-queue
  // the job with a delay until the next off-peak window starts. This halves API
  // costs by deferring processing to off-peak rates.
  if (process.env.OFFPEAK_GATE_ENABLED !== "false") {
    const hour = new Date().getUTCHours();
    const isPeak = (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
    if (isPeak) {
      // Check if this batch is off-peak-only
      try {
        const batchRow = await storage.getBatchRunById(batchId, workspaceId);
        if (batchRow && batchRow.offPeakOnly) {
          // Calculate delay until next off-peak window
          const now = new Date();
          let target: Date;
          if (hour >= 1 && hour < 4) {
            target = new Date(now); target.setUTCHours(4, 0, 0, 0);
          } else {
            target = new Date(now); target.setUTCHours(10, 0, 0, 0);
          }
          const delayMs = Math.max(target.getTime() - now.getTime(), 60000);
          const { getQueue } = await import("./queue.js");
          const q = getQueue();
          const jobIdStr = `batch-${batchId}-company-${companyId}-offpeak-${Date.now()}`;
          await q.add(`analysis-offpeak-${batchId}-${companyId}`, job.data, { delay: delayMs, priority: 2, jobId: jobIdStr });
          console.log(`[Worker] OFF-PEAK GATE: job ${jobId} deferred ${Math.round(delayMs / 60000)}min until off-peak (batch ${batchId} is offPeakOnly)`);
          return { success: false, error: "Deferred: peak hour", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
        }
      } catch (err: any) {
        // Non-fatal: if we can't check, process normally
        console.warn(`[Worker] Off-peak gate check failed (non-fatal): ${err.message}`);
      }
    }
  }

  // Check if batch was cancelled. Authoritative (async) check against Redis so
  // that a cancel issued on the web service is honored by every worker replica,
  // including jobs already pulled from the queue. This also seeds the local
  // synchronous cache used by the pipeline's cancelCheck below.
  if (cancelledBatches.has(batchId) || (await isBatchCancelled(batchId))) {
    cancelledBatches.add(batchId);
    cancelTrace("d", { batch: batchId, job: jobId, where: "pre-claim", flag_read: true });
    return { success: false, error: "Cancelled", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  // Claim the job in our DB (increments attempts counter)
  const claimed = await storage.claimJob(jobId as number);
  if (!claimed) {
    console.warn("[Worker] Job " + jobId + " could not be claimed (already taken or max attempts reached)");
    return { success: false, error: "Could not claim job", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  const currentAttempt = (claimed as any).attempts || 1;
  // Lifecycle fence: the attempt deadline is anchored at claim time so every
  // SQL-guarded write of this attempt is refused once JOB_TIMEOUT has elapsed,
  // even if the watchdog timer callback has not run yet.
  const claimTimeMs = Date.now();
  console.log("[Worker] Job " + jobId + " claimed (attempt " + currentAttempt + "/" + MAX_RETRY_ATTEMPTS + ")");

  // DIAGNOSTIC-ONLY (batch-1255 §6.2): a fresh attempt_id per claim (each retry
  // gets a new one). Everything below runs inside this AsyncLocalStorage
  // context so DB ops, progress writes, stage timers and score rows can be
  // correlated to this exact attempt. The closure body is the unchanged
  // original code (left at its original indentation to keep the diff minimal);
  // control flow, awaits and return values are identical.
  const attemptId = crypto.randomUUID();
  const lifecycle = createAttemptLifecycle({ jobId: jobId as number, batchId, attemptNumber: currentAttempt, deadlineAt: new Date(claimTimeMs + effectiveJobTimeout), attemptToken: (claimed as any).attempt_token ?? null });
  const diagCtx = { batchId, jobId: jobId as number, attemptId, attemptNumber: currentAttempt, companyId, frameworkId, stage: "claimed", lifecycle };
  // Durable ownership token for every terminal/score write of THIS attempt.
  const ownership = ownershipFromContext(diagCtx)!;
  console.log(`[DIAG][job-transition] job=${jobId} -> claimed ${diagTags(diagCtx)}`);
  // Same object as job.data; a const keeps the reliability_finalizer narrowing
  // inside the closure below (type-only; no runtime difference).
  const analysisJobData = job.data;
  return runWithDiagContext(diagCtx, async (): Promise<PipelineResult> => {

  // Load company, framework, and measures
  const company = await storage.getCompanyById(companyId, workspaceId);
  if (!company) {
    const _f = await storage.failJob(jobId, "Company not found", ownership);
    if (_f.transitioned) await storage.incrementBatchFailed(batchId);
    return { success: false, error: "Company not found", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  const framework = await storage.getFrameworkById(frameworkId, workspaceId);
  if (!framework) {
    const _f = await storage.failJob(jobId, "Framework not found", ownership);
    if (_f.transitioned) await storage.incrementBatchFailed(batchId);
    return { success: false, error: "Framework not found", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  // BRANCH D — framework selection guard. Refuse scoring an INACTIVE framework in
  // a normal run unless the run is an experiment. Default OFF (FRAMEWORK_ACTIVE_GUARD),
  // so merging this changes nothing until the owner opts in. Experiment runs
  // (LLM_USAGE_TAG="experiment:…" or allowInactiveFramework=true) bypass it.
  const guardDecision = evaluateFrameworkActiveGuard({
    framework: framework as any,
    frameworkId,
    experiment: { allowInactiveFramework },
  });
  if (!guardDecision.allowed) {
    const msg = guardDecision.message ?? buildInactiveFrameworkMessage(frameworkId);
    console.error(`[Worker][framework-active-guard] REFUSED job=${jobId} ${diagTags(diagCtx)}: ${msg}`);
    const _f = await storage.failJob(jobId, msg, ownership);
    if (_f.transitioned) await storage.incrementBatchFailed(batchId);
    return { success: false, error: msg, documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  const measures = await storage.getFrameworkMeasures(frameworkId);
  if (measures.length === 0) {
    const _f = await storage.failJob(jobId, "No measures in framework", ownership);
    if (_f.transitioned) await storage.incrementBatchFailed(batchId);
    return { success: false, error: "No measures in framework", documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }

  // F1 (FRAMEWORK_LINEAGE_FREEZE): the key used for every frozen_corpus_snapshot
  // read/write in this job. With the flag OFF (default) it is exactly frameworkId,
  // so behaviour is unchanged; with it ON it is the stable lineage id so a
  // re-imported framework (new id) reuses the same golden corpus.
  const frozenKey = freezeFrameworkKey({
    flagOn: frameworkLineageFreezeEnabled(),
    frameworkId,
    frameworkLineageId: (framework as any).frameworkLineageId,
  });

  // Run the pipeline. cancelCheck stays synchronous (the pipeline calls it at
  // many hot checkpoints) but is backed by a Redis-refreshed cache, so an
  // in-flight pipeline aborts within ~2s of a cancel on any replica.
  // Fix 1 (abort-on-timeout): a per-job flag the watchdog sets so the losing
  // pipeline promise actually STOPS at its next cooperative-cancel checkpoint
  // instead of orphaning and holding a worker slot + PG connections for the
  // full fetch/discovery/analyze tail (observed 42–79 min past re-enqueue,
  // batch 1248). Composed into cancelCheck below.
  let jobWatchdogFired = false;
  const cancelCheck = () => cancelledBatches.has(batchId) || isBatchCancelledCached(batchId) || jobWatchdogFired || lifecycle.revoked;
  // Job-abort (option a, abort-flush): DISTINCT from cancelCheck. A per-job abort
  // flushes whatever partial scores exist and marks the company analysisStatus
  // 'partial' (handled inside the pipeline), rather than discarding like a batch
  // cancel. Threaded SEPARATELY and must NEVER be OR-ed into cancelCheck.
  const abortCheck = () => isJobAbortedCached(jobId);

  // Phase 3 / Issue 3 — stage instrumentation lever. DEFAULT (STAGE_INSTRUMENTATION_POLICY
  // unset → "off") leaves stageLedger null so the heartbeat below runs byte-identically
  // to today (updateJobProgress only). In shadow/on it also emits a durable heartbeat
  // snapshot of the in-flight stage spans — telemetry only, never affects the job.
  const stageInstrPolicy = resolveStageInstrumentationPolicy();
  const stageLedger = stageInstrPolicy === "off"
    ? null
    : new StageLedger({ workspaceId, batchId, jobId: jobId as number, attemptId, attemptNumber: currentAttempt, companyId, frameworkId });
  if (stageLedger) stageLedger.startStage("pipeline", Date.now());

  // Phase 3 / Issue 3 — M2 per-stage time-budget lever, consulted at the heartbeat
  // for OBSERVABILITY only. DEFAULT ("wallclock") skips the evaluation entirely;
  // the hard guillotine is owned by job-isolation.ts::pipelineTimeoutMs (which
  // itself returns the legacy value at wallclock), so wiring the decision here
  // never changes control flow — it surfaces, on real in-flight spans, which
  // stage WOULD be degraded to a retryable transient source under "budgeted".
  const timeBudgetPolicy = resolvePipelineTimeBudgetPolicy();
  const timeBudget = timeBudgetPolicy === "wallclock" ? null : resolveEffectiveBudget({ policy: timeBudgetPolicy });

  const heartbeatIntervalMs = parseInt(process.env.JOB_HEARTBEAT_MS || "30000", 10);
  const heartbeatTimer = setInterval(() => {
    void storage.updateJobProgress(jobId, { stage: "pipeline", companyId, frameworkId }, ownership).catch((error: any) => {
      console.warn(`[Worker] heartbeat failed for job ${jobId}: ${error?.message || error}`);
    });
    if (stageLedger) {
      try {
        // M1: close the empty-waits[] gap — sample the shared browser-slot broker
        // (the batch-1295 bottleneck) and record a queue-wait sample whenever a
        // task is queued for a permit. Pure helper; telemetry only.
        try {
          const bs = processorSlotBroker.browser.state();
          const sample = observeResourceWait({ resource: "browser", waiting: bs.waiting, intervalMs: heartbeatIntervalMs });
          if (sample) stageLedger.recordQueueWait(sample.resource, sample.waitedMs, sample.grantedAt);
        } catch { /* broker read is best-effort telemetry */ }
        const snap = stageLedger.snapshot(Date.now());
        console.log(formatHeartbeatLog(snap));
        // M2: evaluate the budgeted decision on the REAL in-flight spans (shadow or
        // budgeted). Telemetry only — the returned action is not acted on here.
        if (timeBudget) {
          try {
            const decision = evaluateTimeBudget({
              budget: timeBudget,
              elapsedMs: snap.totalElapsedMs,
              stages: stageProgressFromSpans(snap.stages, snap.snapshotAt),
            });
            console.log(`[TIME-BUDGET] policy=${decision.policy} job=${jobId} action=${decision.action} degraded=[${decision.degradedStages.join(",")}] source='${decision.degradedSourceState}' evidenceRetained=${decision.evidenceRetained} — ${decision.reason}`);
          } catch { /* time-budget telemetry only; never disturb the job */ }
        }
      } catch { /* instrumentation is telemetry-only; never disturb the job */ }
    }
  }, heartbeatIntervalMs);
  // Revocation path #4 (cross-replica reclaim): re-read this attempt's own
  // analysis_jobs row every OWNERSHIP_WATCH_MS (default 30s, 0 disables) and
  // self-revoke on token mismatch / status≠claimed, which aborts every
  // in-flight scoring request of this attempt via the lifecycle AbortSignal.
  // Fail-open on read errors; SQL fencing stays authoritative. Stopped in the
  // same finally as the heartbeat.
  const stopOwnershipWatch = startOwnershipWatch(
    lifecycle,
    () => storage.getJobOwnershipSnapshot(jobId as number),
    parseInt(process.env.OWNERSHIP_WATCH_MS || "30000", 10),
  );

  // RC7 (layer 1) — corpus reuse across runs. A re-analysis of a company that
  // already has a frozen accepted-document corpus reuses that corpus (skip
  // discovery) by default so the deterministic seed + verdict cache reproduce
  // prior verdicts, eliminating run-to-run verdict drift. A genuine first
  // analysis (no frozen corpus) still discovers normally, and an explicit
  // refresh (forceRefresh / recheck) still re-discovers. Flag:
  // CORPUS_REUSE_ACROSS_RUNS (default ON).
  let effectiveSkipDiscovery = skipDiscovery;
  try {
    if (!skipDiscovery) {
      // P1.1/P1.2 — key the "has frozen corpus?" test on (company, framework) via
      // the immutable snapshot table when CORPUS_FRAMEWORK_SCOPED_SNAPSHOT is ON,
      // instead of the GLOBAL per-company accepted-document set (which is not
      // framework-filtered and drifts as other runs touch the same company under
      // other frameworks — the plan §2.2 consistency defect). A genuine first
      // assessment of the pair has no snapshot → discovers normally, then writes
      // one after success (see the writeFrozenCorpus call in the success path).
      let hasFrozenCorpus: boolean;
      let frozenCount: number;
      let frozenSource: string;
      if (p1FrameworkScopedCorpusEnabled()) {
        const snapshot = await storage.getFrozenCorpus(companyId, frozenKey);
        frozenCount = snapshot.length;
        hasFrozenCorpus = frozenCount > 0;
        frozenSource = "framework-scoped snapshot";
        // P1.6 — orphaned-snapshot self-heal guard. The snapshot references
        // evidence by document_id, but reset/clear operations on the `documents`
        // table do NOT cascade to frozen_corpus_snapshot. A fully-orphaned
        // snapshot (every referenced document_id gone from the accepted set)
        // makes the reuse path load an EMPTY corpus → every measure abstains →
        // an all-zero score that looks like a real assessment. Detect that case,
        // purge the stale snapshot (so the immutable first-wins freeze can be
        // rebuilt), and fall through to a fresh discovery + re-freeze. Only acts
        // when the snapshot resolves to ZERO live accepted docs, so an intact or
        // partially-pruned snapshot is reused unchanged.
        if (hasFrozenCorpus && frozenCorpusOrphanGuardEnabled()) {
          try {
            const accepted = await storage.getAcceptedDocuments(companyId);
            const acceptedIds = new Set<number>(accepted.map((d: any) => Number(d.id)));
            // 3.1 — when FROZEN_CORPUS_CONTENT_HASH_REUSE is ON, re-resolve snapshot
            // rows whose document_id is gone (after a documents-table reset) by
            // content_hash/url against the live accepted set + document_content, so a
            // snapshot survives a reset and is rebuilt WITHOUT a fresh discovery pass.
            // Off → id-only resolution, byte-identical to the previous orphan check.
            const useContentReuse = frozenCorpusContentHashReuse();
            const byUrl = new Map<string, number>();
            for (const d of accepted as any[]) {
              const k = (d.url ?? "").toString().trim().replace(/\/+$/, "").toLowerCase();
              if (k && !byUrl.has(k)) byUrl.set(k, Number(d.id));
            }
            const byContentHash = useContentReuse
              ? await storage.getAcceptedContentHashMap(companyId)
              : null;
            const resolution = resolveFrozenCorpus(
              snapshot.map((s) => ({ documentId: s.documentId, url: s.url, contentHash: s.contentHash })),
              { acceptedIds, byUrl, byContentHash },
              useContentReuse,
            );
            const resolvable = resolution.resolvedIds.length;
            if (useContentReuse && resolution.resolvedByContent > 0) {
              console.log(
                "[Worker][3.1] Frozen snapshot for company=" + companyId + ", fw=" +
                frameworkId + " re-resolved " + resolution.resolvedByContent +
                " row(s) by content_hash/url (ids reset) — reusing corpus without re-discovery",
              );
            }
            if (resolvable === 0) {
              const purged = await storage.purgeFrozenCorpus(companyId, frozenKey);
              console.warn(
                "[Worker][P1.6] Frozen snapshot for company=" + companyId +
                ", fw=" + frameworkId + " is fully ORPHANED (" + frozenCount +
                " snapshot docs, 0 still in the live accepted set of " +
                accepted.length + ") — purged " + purged +
                " stale rows and will re-discover + re-freeze a clean corpus",
              );
              hasFrozenCorpus = false;
              frozenCount = 0;
            }
          } catch (orphanErr: any) {
            console.warn(
              "[Worker][P1.6] orphan-guard check failed (non-fatal), proceeding with existing reuse decision: " +
              orphanErr?.message,
            );
          }
        }
      } else {
        const frozen = await storage.getAcceptedDocuments(companyId);
        frozenCount = frozen?.length ?? 0;
        hasFrozenCorpus = frozenCount > 0;
        frozenSource = "global accepted set";
      }
      effectiveSkipDiscovery = shouldReuseCorpusForRerun({
        reuseEnabled: rc7CorpusReuseAcrossRunsEnabled(),
        hasFrozenCorpus,
        alreadySkippingDiscovery: !!skipDiscovery,
        forceRefresh,
        recheck,
        // P1.3 — when CORPUS_REUSE_ON_RECHECK is ON (now default), a plain recheck
        // re-SCORES against the frozen corpus instead of forcing a fresh discovery
        // (which historically gave the re-examined companies a DIFFERENT document
        // set). An explicit forceRefresh still always re-discovers.
        recheckReusesCorpus: p1RecheckReusesCorpusEnabled(),
      });
      if (effectiveSkipDiscovery && !skipDiscovery) {
        console.log("[Worker][RC7/P1] Reusing frozen corpus for job " + jobId + " (company=" + companyId + ", fw=" + frameworkId + ", " + frozenCount + " docs via " + frozenSource + ") — skipping re-discovery for verdict reproducibility");
      }
    }
  } catch (e: any) {
    console.warn("[Worker][RC7] corpus-reuse check failed, proceeding with discovery: " + e.message);
    effectiveSkipDiscovery = skipDiscovery;
  }

  try {
    // Hard watchdog: the analysis pipeline can occasionally hang on a network
    // fetch/discovery step that has no inner socket timeout. The heartbeat above
    // records genuine work even when aggregate counters remain unchanged.
    let result: PipelineResult;
    setDiagStage("pipeline");
    try {
      // Attribution context for LLM token/cost logging. Propagated implicitly
      // via AsyncLocalStorage to every LLM call made anywhere in the pipeline,
      // so usage events are tagged with this job's workspace/batch/company/
      // framework without threading params through every function. Tolerant —
      // if logging is disabled or context is missing, nothing breaks.
      result = await runWithLlmContext(
        { workspaceId, batchId, companyId, frameworkId, callType: "scoring" },
        () => raceWithWatchdog(
          (isolationEnabled() ? runPipelineIsolated : runAnalysisPipeline)({
            company,
            framework,
            measures,
            workspaceId,
            batchId,
            cancelCheck,
            abortCheck, // Job-abort (option a): flush partial scores + mark 'partial'
            skipFetch,
            skipDiscovery: effectiveSkipDiscovery, // RC7: reuse frozen corpus on re-runs
            sourceBatchId,
            recheck,
            // Job-lifecycle F1: failed-company re-run token boost (paired with the
            // longer effectiveJobTimeout watchdog below). Inert when absent.
            boostScoringTokens: rerunBoost,
            attemptId, // DIAGNOSTIC-ONLY: log correlation / score provenance
            // 42-F: Share circuit-breaker state across all companies in the batch
            batchFetchState: (() => {
              if (!batchFetchStates.has(batchId)) batchFetchStates.set(batchId, newBatchFetchState());
              return batchFetchStates.get(batchId)!;
            })(),
          }),
          effectiveJobTimeout,
          // Watchdog timer is cleared in raceWithWatchdog's finally once the
          // race settles (lifecycle-fence.ts), so it cannot fire after the job.
          () => {
            // Fix 1: signal the orphaned pipeline to abort at its next
            // cooperative-cancel checkpoint before we reject the race.
            jobWatchdogFired = true;
            // Lifecycle fence: revoke this attempt's permission to dispatch
            // or persist (aborts in-flight HTTP via the attempt AbortSignal).
            // Revocation path #1 of 3. Independent of #2 (pipeline.ts
            // PIPELINE_TIMEOUT_MS, withTimeout onTimeout) and #3
            // (discovery.ts DISCOVERY_TIMEOUT_MS timer): each revokes on its
            // own at its own deadline; none waits for this watchdog. All
            // three revoke before failJob/requeue below can run.
            revokeAttempt(lifecycle, "job_watchdog_timeout");
            console.warn(`[DIAG][job-transition] job=${jobId} watchdog-fired after ${effectiveJobTimeout}ms ${diagTags()}`);
            return new Error("Job watchdog timeout after " + effectiveJobTimeout + "ms");
          },
        )
      );
    } finally {
      clearInterval(heartbeatTimer);
      stopOwnershipWatch();
    }

    setDiagStage("finalize");
    console.log(`[DIAG][job-transition] job=${jobId} pipeline-result success=${result.success} error=${JSON.stringify(String(result.error ?? "").slice(0, 200))} ${diagTags()}`);
    // Lifecycle fence: a "Cancelled" result whose batch is NOT cancelled means
    // this attempt lost permission (deadline elapsed / revoked / ownership lost
    // and its score write was fenced). Treat it exactly like a watchdog timeout
    // (non-retriable final failure) so the job is released, not left claimed.
    if (!result.success && result.error === "Cancelled") {
      const why = dispatchRevokedReason(diagCtx) || lifecycle.revokedReason || "permission_revoked";
      result = fenceCancelledResult(result, cancelledBatches.has(batchId) || isBatchCancelledCached(batchId), why, effectiveJobTimeout);
    }
    let jobCompletionTransitioned = false;
    if (result.success) {
      const _jt = await storage.completeJob(jobId, ownership);
      jobCompletionTransitioned = _jt.transitioned;
      // Job-abort (option a): an aborted result is a terminal success (partial
      // scores already flushed + company marked 'partial' in the pipeline). Clear
      // the abort signal so a reused jobId cannot inherit it. Never fatal.
      if ((result as any).aborted) {
        try { await forgetJobAbort(jobId); } catch { /* best-effort */ }
        console.log("[Worker] Job " + jobId + " completed as ABORTED (partial scores flushed)");
      }
      console.log("[Worker] Job " + jobId + " completed successfully (attempt " + currentAttempt + ")");

      // P1.1/P1.2 — freeze the framework-scoped corpus snapshot after a successful
      // assessment so every later run of this (company, framework) pair reuses the
      // exact same evidence set. IDEMPOTENT / first-wins: if a snapshot already
      // exists for the pair it is left untouched (snapshot immutability), so this is
      // a no-op on reused-corpus re-runs and only writes on the first assessment
      // that built the set. OOM-safe (references content by id; no body text).
      // Never fatal — a snapshot write failure must not fail a scored job.
      if (p1FrameworkScopedCorpusEnabled()) {
        try {
          const wrote = await storage.writeFrozenCorpus(companyId, frozenKey);
          if (wrote > 0) {
            console.log("[Worker][P1] Froze framework-scoped corpus snapshot for company=" + companyId + ", fw=" + frameworkId + " (" + wrote + " accepted docs)");
          }
        } catch (snapErr: any) {
          console.warn("[Worker][P1] frozen-corpus snapshot write failed (non-fatal) for company=" + companyId + ", fw=" + frameworkId + ": " + snapErr.message);
        }
      }

      // Fix B: Update priorBestScore if this run's total exceeds the stored value.
      // This enables the below-prior-best diagnostics path (Instruction 8).
      try {
        const scores = await storage.getMeasureScores(companyId, frameworkId);
        // 1.4: route the legacy diagnostic sum through the single canonical
        // aggregator (shared/verdict.ts computeCompanyScore) so no second scoring
        // formula exists anywhere. Binary scoring (Partial = 0) → measuresMet is the
        // count of met measures, identical to the former reduce(score) sum. The
        // screen, CSV and saved score already use computeCompanyScore.
        const runTotal = computeCompanyScore(scores as any).measuresMet;
        const existing = (company as any).priorBestScore || 0;
        if (runTotal > existing) {
          await storage.updateCompany(companyId, workspaceId, {
            priorBestScore: runTotal,
          } as any);
        }
      } catch (e: any) {
        console.warn(`[${company.name}] priorBestScore update failed: ${e.message}`);
      }

      // Instruction 13: Multi-line diagnostics + DB dual-write for zero-score and
      // below-prior-best companies. Split into short prefixed lines so Railway's
      // log viewer doesn't truncate/filter the single JSON blob.
      try {
        const companyScores = await storage.getMeasureScores(companyId, frameworkId);
        // 1.4: single canonical aggregator (see note above) — measuresMet equals the
        // former reduce(score) sum under binary scoring. No second formula remains.
        const totalScore = computeCompanyScore(companyScores as any).measuresMet;

        // I45: Log scoring diagnostics for every completed company so Gate Report
        // can aggregate fleet-level timeout/fallback/failure counts.
        if (result.analysis?.scoringDiagnostics) {
          const sd = result.analysis.scoringDiagnostics;
          console.log(`[Worker][I45-diag] company=${companyId} fw=${frameworkId} score=${totalScore} failures=${sd.scoringFailures} timeouts=${sd.timeouts} fallback=${sd.fallbackUsed} defaultScore=${sd.defaultScoreUsed} emptyEvidence=${sd.evidencePackCounts.empty}`);
        }

        // Instruction 21: No hardcoded company names. Use the company's own
        // historical best score as the threshold for below-prior-best diagnostics.
        const priorBestScore = (company as any).priorBestScore || 0;
        const isBelowPriorBest = priorBestScore > 0 && totalScore < priorBestScore && totalScore > 0;
        if (totalScore === 0 || isBelowPriorBest) {
          const allDocs = await storage.getAcceptedDocuments(companyId);
          const okDocs = allDocs.filter((d: any) => d.fetchStatus === "ok");
          const deadDocs = allDocs.filter((d: any) => d.fetchStatus === "dead");
          const pinnedDocs = (company.pinnedDocuments as string[]) || [];
          const pinnedOk = pinnedDocs.filter(url => okDocs.some((d: any) => d.url === url)).length;
          const deadByReason: Record<string, number> = {};
          for (const d of deadDocs) {
            const reason = (d as any).failureReason || "unknown";
            deadByReason[reason] = (deadByReason[reason] || 0) + 1;
          }
          const diag = (company as any).discoveryDiagnostics || {};
          const tag = isBelowPriorBest ? "below-prior-best-diag" : "zero-score-diag";
          const diagData = {
            tag,
            companyName: company.name,
            totalScore,
            priorBestThreshold: priorBestScore || null,
            frameworkId,
            documentsDiscovered: allDocs.length,
            documentsFetched: okDocs.length,
            fetchRatio: +(okDocs.length / Math.max(1, allDocs.length)).toFixed(2),
            pinnedDocumentsAttempted: pinnedDocs.length,
            pinnedDocumentsFetchedOk: pinnedOk,
            hasRequiredDataDoc: !(diag.corpusValidityWarning),
            corpusValidityWarning: diag.corpusValidityWarning || null,
            deadByReason,
          };
          // Multi-line prefixed output (Railway-friendly)
          const prefix = `[${tag}] ${company.name}`;
          console.log(`${prefix} score=${totalScore} fw=${frameworkId} docs=${allDocs.length} fetched=${okDocs.length} ratio=${diagData.fetchRatio}`);
          console.log(`${prefix} pinned=${pinnedDocs.length} pinnedOk=${pinnedOk} hasDataDoc=${diagData.hasRequiredDataDoc} warning=${diagData.corpusValidityWarning || "none"}`);
          console.log(`${prefix} deadByReason=${JSON.stringify(deadByReason)}`);
          // DB dual-write: persist to discoveryDiagnostics so it's accessible via API.
          //
          // BUGFIX: the outer `company` variable was captured at the START of the
          // worker function (line 279), BEFORE the pipeline ran and wrote its own
          // discovery diagnostics (lanes, retrievalDiagnostics, filteringPipeline,
          // domainSearch, coverage, etc). Reading `company.discoveryDiagnostics`
          // here returned that stale snapshot — which for a freshly-reset company
          // is `{}`. We then wrote back `{lastZeroScoreDiag: diagData}` and
          // silently overwrote the pipeline's diagnostics, so zero-score companies
          // (Ambev, Prudential, Walmart on nature framework in iter-15..17) ended
          // up with only `{lastZeroScoreDiag: ...}` in their discoveryDiagnostics.
          // Fix: re-read the row from the DB so the merge preserves whatever the
          // pipeline just persisted.
          try {
            const freshCompany = await storage.getCompanyById(companyId, workspaceId);
            const existingDiag = (freshCompany as any)?.discoveryDiagnostics || {};
            existingDiag.lastZeroScoreDiag = diagData;
            await storage.updateCompany(companyId, workspaceId, { discoveryDiagnostics: existingDiag } as any);
          } catch (dbErr: any) {
            console.warn(`${prefix} DB dual-write failed: ${dbErr.message}`);
          }
        }
      } catch (diagErr: any) {
        console.warn("[Worker] Zero-score diagnostics failed: " + diagErr.message);
      }
    } else if (result.error === "Cancelled") {
      console.log("[Worker] Job " + jobId + " cancelled");
      console.log(`[DIAG][job-transition] job=${jobId} -> cancelled ${diagTags()}`);
      // Rule (iii): the owning attempt records its (cancellation) failure and
      // releases its claim. failJob sees the batch is not running → job
      // 'failed', batchTerminal; never requeued, never counted, batch_runs
      // untouched. If the batch row is somehow still 'running' (Redis flag
      // seen before PG cancel committed) the job goes back to 'pending' and
      // claimJob's PG fence refuses it once the cancel lands. No retry here.
      cancelTrace("e", { batch: batchId, job: jobId, attempt: currentAttempt, token: maskToken(lifecycle.attemptToken), where: "pipeline-returned-cancelled", revoked_reason: lifecycle.revokedReason ?? null });
      const _fc = await storage.failJob(jobId, "Cancelled (batch cancelled)", ownership);
      cancelTrace("f", { batch: batchId, job: jobId, attempt: currentAttempt, token: maskToken(lifecycle.attemptToken), transitioned: (_fc as any)?.transitioned ?? null, batchTerminal: (_fc as any)?.batchTerminal ?? null });
    } else {
      // Pipeline returned a failure result
      const errorMsg = result.error || "Unknown error";
      const _f = await storage.failJob(jobId, errorMsg, ownership);

      if (!_f.transitioned) {
        // Stale attempt (another attempt owns the job / already released):
        // its terminal write was ignored, so it must neither retry nor count.
        console.warn(`[DIAG][job-transition] job=${jobId} -> stale-attempt-no-op ${diagTags()}`);
      } else if (_f.batchTerminal) {
        // Rule (iii): failure recorded (job 'failed') but the batch is
        // cancelled/superseded/terminal → no requeue, no failed_jobs count.
        console.warn(`[DIAG][job-transition] job=${jobId} -> failed-batch-terminal-no-retry ${diagTags()}`);
      } else if (await stopRuleTripped(batchId, jobId, errorMsg, frameworkId, workspaceId)) {
        // S4 stop rule: batch cancelled; this failure is NOT re-enqueued.
        console.warn(`[DIAG][job-transition] job=${jobId} -> stop-rule-cancelled-no-retry ${diagTags()}`);
      } else if (currentAttempt < MAX_RETRY_ATTEMPTS && isRetriableError(errorMsg)) {
        // Retry: re-enqueue without incrementing batch failed
        console.log("[Worker] Job " + jobId + " failed (attempt " + currentAttempt + "/" + MAX_RETRY_ATTEMPTS + "), will retry: " + errorMsg);
        console.warn(`[DIAG][job-transition] job=${jobId} -> retry-enqueue ${diagTags()}`);
        await reEnqueueForRetry(analysisJobData, currentAttempt);
      } else {
        // Final failure: increment batch failed counter
        console.warn("[Worker] Job " + jobId + " permanently failed: " + errorMsg);
        console.warn(`[DIAG][job-transition] job=${jobId} -> permanently-failed ${diagTags()}`);
        await storage.incrementBatchFailed(batchId);
      }
    }

    // Check if batch is complete
    if (result.success) {
      if (jobCompletionTransitioned) {
        // Genuine first-time completion for this job — count it once.
        const batchRow = await storage.incrementBatchCompleted(batchId) as any;
        await maybeHandleBatchCompletion(batchRow, batchId, frameworkId, workspaceId);
      } else {
        // Duplicate success execution of an already-completed job (BullMQ at-least-once
        // redelivery, worker lock-expiry/redeploy mid-job, reconciler resurrection of a
        // slow-but-alive job). Do NOT double-count completed_jobs. Still re-check batch
        // completion from the authoritative row in case this observer is the one that
        // sees terminal state.
        const { db } = await import("./db.js");
        const { sql } = await import("drizzle-orm");
        const batchResult = await db.execute(sql`SELECT * FROM batch_runs WHERE id = ${batchId}`);
        await maybeHandleBatchCompletion(batchResult.rows[0] as any, batchId, frameworkId, workspaceId);
      }
    } else if (result.error !== "Cancelled") {
      // For failed jobs (final failure only), check if batch is now complete
      if (currentAttempt >= MAX_RETRY_ATTEMPTS || !isRetriableError(result.error || "")) {
        try {
          const { db } = await import("./db.js");
          const { sql } = await import("drizzle-orm");
          const batchResult = await db.execute(sql`SELECT * FROM batch_runs WHERE id = ${batchId}`);
          const batchRow = batchResult.rows[0] as any;
          await maybeHandleBatchCompletion(batchRow, batchId, frameworkId, workspaceId);
        } catch (checkErr: any) {
          console.error("[Worker] Failed to check batch completion: " + checkErr.message);
        }
      }
    }

    return result;
  } catch (error: any) {
    console.error("[Worker] Job " + jobId + " threw error (attempt " + currentAttempt + "): " + error.message);
    setDiagStage("error-handling");
    console.warn(`[DIAG][job-transition] job=${jobId} threw error=${JSON.stringify(String(error?.message ?? error).slice(0, 300))} code=${error?.code ?? "-"} ${diagTags()}`);

    // PROVIDER QUOTA PAUSE: if the error is a provider quota/auth failure,
    // do NOT count this as a permanent failure or burn retries. Instead,
    // persist the failure class, re-enqueue with credit-pause delay, and
    // let the system-wide pause handle recovery. The job stays in the SAME
    // batch and will resume when the provider recovers.
    if (isProviderQuotaError(error)) {
      const failureClass = (error instanceof ProviderScoringError) ? error.failureClass : "quota_exhausted";
      const failedProvider = (error instanceof ProviderScoringError) ? error.provider : "unknown";
      console.warn(`[Worker] PROVIDER QUOTA PAUSE for job ${jobId} [${failureClass}] — re-enqueuing for resume (not counting as failure)`);
      console.warn(`[DIAG][job-transition] job=${jobId} -> provider-paused class=${failureClass} ${diagTags()}`);
      // Record the failure class in job progress_detail for audit
      await storage.updateJobProgress(jobId, {
        stage: "provider_paused",
        failureClass,
        provider: failedProvider,
        pausedAt: new Date().toISOString(),
        message: error.message?.slice(0, 500),
      }, ownership);
      // Persist durable failure event for auditability and status reporting
      try {
        const record = buildFailureRecord({
          provider: failedProvider,
          model: "unknown",
          error,
          jobId,
          batchId,
          measureId: undefined,
        });
        await storage.recordProviderFailureEvent(record);
      } catch (persistErr: any) {
        console.warn(`[Worker] Non-fatal: failed to persist provider failure event: ${persistErr.message}`);
      }
      // Reset job back to pending (not failed) so it can be resumed
      await storage.failJob(jobId, `provider_paused:${failureClass}:${error.message?.slice(0, 200)}`, ownership);
      // Re-enqueue with credit-pause delay for auto-resume
      const delayMs = parseInt(process.env.CREDIT_PAUSE_REQUEUE_MS || "60000", 10);
      try {
        const { getQueue } = await import("./queue.js");
        const q = getQueue();
        const jobIdStr = `batch-${batchId}-company-${companyId}-quotapause-${Date.now()}`;
        await q.add(`analysis-quotapause-${batchId}-${companyId}`, job.data, { delay: delayMs, priority: 1, jobId: jobIdStr });
      } catch (reqErr: any) {
        console.error(`[Worker] Quota-pause re-enqueue failed for job ${jobId}: ${reqErr.message}`);
      }
      return { success: false, error: `provider_paused:${failureClass}`, documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
    }

    const _fe = await storage.failJob(jobId, error.message, ownership);

    if (!_fe.transitioned) {
      console.warn(`[DIAG][job-transition] job=${jobId} -> stale-attempt-no-op (after exception) ${diagTags()}`);
    } else if (_fe.batchTerminal) {
      console.warn(`[DIAG][job-transition] job=${jobId} -> failed-batch-terminal-no-retry (after exception) ${diagTags()}`);
    } else if (await stopRuleTripped(batchId, jobId, String(error.message), frameworkId, workspaceId)) {
      console.warn(`[DIAG][job-transition] job=${jobId} -> stop-rule-cancelled-no-retry (after exception) ${diagTags()}`);
    } else if (currentAttempt < MAX_RETRY_ATTEMPTS && isRetriableError(error.message)) {
      // Retry: re-enqueue without incrementing batch failed
      console.log("[Worker] Job " + jobId + " will retry after exception (attempt " + currentAttempt + "/" + MAX_RETRY_ATTEMPTS + ")");
      console.warn(`[DIAG][job-transition] job=${jobId} -> retry-enqueue (after exception) ${diagTags()}`);
      await reEnqueueForRetry(analysisJobData, currentAttempt);
    } else {
      // Final failure
      await storage.incrementBatchFailed(batchId);
      // Check if batch is complete after this failure
      try {
        const { db } = await import("./db.js");
        const { sql } = await import("drizzle-orm");
        const batchResult = await db.execute(sql`SELECT * FROM batch_runs WHERE id = ${batchId}`);
        const batchRow = batchResult.rows[0] as any;
        await maybeHandleBatchCompletion(batchRow, batchId, frameworkId, workspaceId);
      } catch (checkErr: any) {
        console.error("[Worker] Failed to check batch completion after error: " + checkErr.message);
      }
    }
    return { success: false, error: error.message, documentsProcessed: 0, documentsFresh: 0, documentsCached: 0 };
  }
  }); // end runWithDiagContext (DIAGNOSTIC-ONLY wrapper)
}

// ─── Batch Completion Review Gate ────────────────────────────────────────────
//
// When a batch finishes (all jobs terminal), we DO NOT auto-save results to the
// Results page if there are terminal failures. Instead the batch enters
// `pending_review` and a `batch_review` system alert is raised so the user can
// either re-examine the failed companies or discard them and finalise. Batches
// with zero terminal failures auto-finalise (save) exactly as before.
//
// This is invoked from all batch-completion sites. It is idempotent: it only
// acts when the batch has just reached the terminal job count and is still in a
// non-terminal status (running). Concurrent callers are guarded by
// `finalizingBatches`.
const finalizingBatches = new Set<number>();

async function maybeHandleBatchCompletion(
  batchRow: any,
  batchId: number,
  frameworkId: number,
  workspaceId: number,
): Promise<void> {
  if (!batchRow) return;
  const completed = Number(batchRow.completed_jobs);
  const failed = Number(batchRow.failed_jobs);
  const total = Number(batchRow.total_jobs);
  if (completed + failed < total) return; // not done yet
  // 42-F: Clean up batch-scoped circuit-breaker state
  batchFetchStates.delete(batchId);

  // Only the first caller that observes a still-active batch proceeds.
  const status = String(batchRow.status || "");
  if (status === "completed" || status === "pending_review" || status === "cancelled") return;
  if (finalizingBatches.has(batchId)) return;
  finalizingBatches.add(batchId);

  try {
    const listId = batchRow.list_id ? Number(batchRow.list_id) : undefined;

    // ─── Permanent completeness marker (2026-11) ─────────────────────────────
    // When a (non-reliability) batch finishes, persist a NON-DESTRUCTIVE
    // `completenessFlag` on every company that FAILED (job exhausted attempts)
    // or is INCOMPLETE (scored, but under-scored because document discovery/
    // fetch was truncated — the 3M case). This lets the operator re-run exactly
    // those companies later (via requeue-completeness.ts) without losing any
    // existing scores/quotes/documents. Best-effort: never blocks finalisation,
    // and never touches scoring. Toggle with COMPLETENESS_MARKER_ENABLED (ON by
    // default; set to "false"/"0" to disable).
    const markerEnabled = !["false", "0"].includes(
      (process.env.COMPLETENESS_MARKER_ENABLED || "true").toLowerCase(),
    );
    if (markerEnabled && !batchRow.reliability_run_id) {
      try {
        const res = await markBatchCompleteness({ batchId, frameworkId, workspaceId });
        console.log(
          `[Worker] Completeness marker (batch ${batchId}): marked ${res.marked} ` +
          `(${res.failed} failed, ${res.incomplete} incomplete), cleared ${res.cleared}`,
        );
      } catch (markErr: any) {
        console.warn(
          `[Worker] Completeness marker failed for batch ${batchId} (non-fatal): ${markErr?.message || markErr}`,
        );
      }
    }

    // Reliability/recovery batches (system-generated diagnostic runs) must never
    // enter the user-facing interactive review queue. They have their own
    // acceptance/rejection lifecycle keyed off `reliability_run_id`, and their
    // jobs are allowed to fail transiently by design. Routing them into
    // `pending_review` + a `batch_review` alert would surface a system batch as
    // the "latest reviewable batch", blocking /api/analyze and dead-ending the
    // Resolve flow. Mark the batch terminal and let the reliability lifecycle
    // handle the outcome; do NOT raise a batch_review alert.
    if (batchRow.reliability_run_id) {
      console.log(
        "[Worker] Batch " + batchId + " is a reliability/recovery run (reliability_run_id=" +
        batchRow.reliability_run_id + ") with " + failed +
        " failure(s) — handled via reliability lifecycle, not surfaced to the interactive review queue",
      );
      await storage.completeBatchRun(batchId); // conditional: refused if cancelled/terminal
      return;
    }

    // TEST-DRIVE-ONLY divergence: a framework-builder test drive that finishes
    // with failures DROPs the failed companies and finalises as completed (so the
    // builder page stops hanging on "still running"), instead of the normal
    // pending_review gate. Every non-test-drive batch still routes to
    // pending_review below, byte-for-byte unchanged. See lib/batch-completion-route.
    const isTestDrive = failed > 0 ? await storage.isTestDriveBatch(batchId) : false;
    if (failed > 0 && routeFailedBatch({ isTestDrive }) === "pending-review") {
      // ── Option (a): pause for review, do NOT save (NORMAL analysis only) ──
      console.log(
        "[Worker] Batch " + batchId + " finished with " + failed +
        " terminal failure(s) — entering pending_review (results NOT saved)",
      );
      if (!(await storage.setBatchRunStatus(batchId, "pending_review"))) {
        // Lifecycle fence: batch was cancelled/superseded concurrently — no review alert.
        return;
      }

      // Build a concise failure list for the alert payload.
      let failedList: Array<{ companyId: number; companyName: string; error: string }> = [];
      try {
        failedList = await storage.getFailedJobsForBatch(batchId);
      } catch (e: any) {
        console.warn("[Worker] Could not load failed jobs for batch " + batchId + ": " + e.message);
      }
      const names = failedList.slice(0, 5).map(f => f.companyName).filter(Boolean);
      const more = failedList.length > names.length ? " +" + (failedList.length - names.length) + " more" : "";
      const msg =
        "Batch #" + batchId + " finished with " + failed + " failed compan" +
        (failed === 1 ? "y" : "ies") + " (" + completed + " succeeded). Review before saving to Results" +
        (names.length ? ": " + names.join(", ") + more : ".");
      try {
        await storage.setSystemAlert({
          kind: "batch_review",
          provider: String(batchId),
          message: msg,
        });
      } catch (e: any) {
        console.warn("[Worker] Could not raise batch_review alert: " + e.message);
      }
      return;
    }

    // ── W7: Stalled-batch detection & auto-requeue ──────────────────────────
    // Before saving a normal multi-company list batch, check for the zero-
    // retrieval stall signature (companies "completed" but no documents were
    // retrieved for them — a transient discovery/infra failure, not a real
    // "nothing disclosed" result). If detected, requeue the affected companies
    // (forcing a fresh fetch) instead of persisting false zeros. Recovery/
    // reliability batches already returned above, so this never loops on itself.
    // Reversible via STALLED_BATCH_REQUEUE=false.
    if (STALLED_BATCH_REQUEUE() && failed === 0 && listId && total > 1) {
      try {
        const report = await detectStalledBatch({ batchId });
        if (report.stalled) {
          console.warn(
            `[Worker] Batch ${batchId} STALLED (${report.reason}) — requeueing ${report.zeroRetrievalCompanies.length} zero-retrieval compan${report.zeroRetrievalCompanies.length === 1 ? "y" : "ies"} instead of saving zeros`,
          );
          let requeued = 0;
          for (const c of report.zeroRetrievalCompanies) {
            try {
              const r = await storage.enqueueReexamination({
                companyId: c.companyId,
                companyName: c.companyName,
                frameworkId,
                workspaceId,
                recoveryReason: `W7 stalled-batch auto-requeue (batch ${batchId}: zero documents retrieved)`,
              });
              if (r) requeued++;
            } catch (reqErr: any) {
              console.warn(`[Worker] W7 requeue failed for company ${c.companyId} (non-fatal): ${reqErr?.message || reqErr}`);
            }
          }
          // Mark the batch terminal WITHOUT saving a zeros snapshot, so the stall
          // never pollutes the Results page. The requeued companies update their
          // own scores live when their recovery runs complete.
          await storage.completeBatchRun(batchId);
          try {
            await storage.setSystemAlert({
              kind: "batch_review",
              provider: String(batchId),
              message:
                `Batch #${batchId} stalled: ${report.zeroRetrievalCompanies.length}/${report.completedCompanies} companies retrieved zero documents. ` +
                `Auto-requeued ${requeued} for a fresh pull (results NOT saved as zeros).`,
            });
          } catch (alertErr: any) {
            console.warn(`[Worker] Could not raise stalled-batch alert: ${alertErr?.message || alertErr}`);
          }
          return;
        }
      } catch (stallErr: any) {
        console.warn(`[Worker] W7 stalled-batch detection failed for batch ${batchId} (non-fatal, saving normally): ${stallErr?.message || stallErr}`);
      }
    }

    // ── Finalise + save ──
    //  • failed === 0 (normal): save exactly as before.
    //  • failed  >  0 (TEST DRIVE only — routed here by routeFailedBatch): the
    //    failed companies are DROPPED (saveAnalysisResultsForBatch keeps only
    //    status='completed' jobs, generically by status) and the batch is
    //    finalised as completed so the builder stops showing "still running".
    if (failed > 0) {
      console.log(
        "[Worker] Batch " + batchId + " is a TEST DRIVE with " + failed +
        " failed compan" + (failed === 1 ? "y" : "ies") + " (" + completed +
        " succeeded) — dropping failed and finalising as complete",
      );
    } else {
      console.log(
        "[Worker] Batch " + batchId + " complete with no failures: " + completed + " succeeded — finalising",
      );
    }
    if (!(await storage.completeBatchRun(batchId))) {
      // Lifecycle fence: a cancelled/superseded/terminal batch never becomes
      // completed and never gets a Results snapshot from this path.
      return;
    }

    // Option A: suppress Results snapshot for single-company / re-exam batches.
    // These are typically auto-reexaminations or manual single-company analyses
    // that clutter the Results page with 1-company rows. The company's scores are
    // still updated live; they'll be included in the next full-run or consolidated
    // snapshot. Only suppress when there's no list_id (re-exams never have one)
    // AND total <= 1.
    if (total <= 1 && !listId) {
      console.log(
        "[Worker] Batch " + batchId + " is a single-company batch with no list — skipping Results snapshot",
      );
      return;
    }

    // Snapshot persistence fix: save synchronously (no setTimeout).
    // The 60s delay was a reliability hazard — a redeploy/crash in that window
    // silently lost the snapshot with no retry or persistence.
    try {
      await saveAnalysisResultsForBatch(batchId, frameworkId, workspaceId, listId);
      await storage.markBatchSnapshotSaved(batchId);
    } catch (err: any) {
      console.error("[Worker] snapshot save failed for batch " + batchId + ": " + err.message);
      // Mark as pending so the self-heal on startup can retry
      try { await storage.markBatchSnapshotPending(batchId); } catch { /* best effort */ }
    }
    // Run anomaly detection after save
    try {
      const jobRows = await storage.getJobsForBatch(batchId);
      const companyIds = jobRows.filter((j: any) => j.status === "completed").map((j: any) => j.companyId || j.company_id);
      await detectScoreAnomalies({ batchId, workspaceId, frameworkId, companyIds });
    } catch (err: any) {
      console.warn("[Worker] Anomaly detection failed for batch " + batchId + ": " + err.message);
    }
  } finally {
    finalizingBatches.delete(batchId);
  }
}

/**
 * Explicit finalisation used by the review endpoints' "discard & finalise" path.
 * Marks the batch completed and saves results immediately (no 60s delay).
 */
export async function finalizeBatchAndSave(
  batchId: number,
  frameworkId: number,
  workspaceId: number,
  listId?: number,
  opts: { adminRecoverTerminal?: boolean } = {},
): Promise<void> {
  // Lifecycle fence: a cancelled (incl. superseded), failed or already
  // completed batch is terminal — this path never flips it to completed.
  // Automatic callers (reconciler, review endpoints) also skip the save. The
  // explicit admin recover-results endpoint (adminRecoverTerminal) may still
  // rebuild the Results snapshot for a terminal batch, but the status flip is
  // refused by completeBatchRun's conditional UPDATE either way.
  const { db } = await import("./db.js");
  const { sql } = await import("drizzle-orm");
  const cur = (await db.execute(sql`SELECT status FROM batch_runs WHERE id = ${batchId}`)).rows[0] as any;
  const curStatus = String(cur?.status ?? "");
  const terminal = curStatus === "cancelled" || curStatus === "failed" || curStatus === "completed";
  if (terminal && !opts.adminRecoverTerminal) {
    console.warn(`[LIFECYCLE] finalizeBatchAndSave REFUSED batch=${batchId} status=${curStatus}`);
    return;
  }
  // Conditional UPDATE is the atomic guard (closes the read→write race above).
  const flipped = await storage.completeBatchRun(batchId);
  if (!flipped && !opts.adminRecoverTerminal) return;
  await saveAnalysisResultsForBatch(batchId, frameworkId, workspaceId, listId);
  // Flip the snapshot flag so the "unsaved results" recoverable banner clears.
  // Without this a terminal (e.g. cancelled) batch keeps snapshot_saved=false
  // even after a successful save, so getLatestRecoverableBatch keeps returning
  // it and the green "Save results to Results page" banner never clears after
  // the user clicks it. The normal completion path already does this (see the
  // maybeFinalize path above); the admin recover-results path missed it.
  try {
    await storage.markBatchSnapshotSaved(batchId);
  } catch (err: any) {
    console.error("[Worker] finalizeBatchAndSave: markBatchSnapshotSaved failed for batch " + batchId + ": " + err.message);
  }
  try {
    await storage.clearSystemAlert("batch_review", String(batchId));
  } catch { /* non-fatal */ }
  // Run anomaly detection after finalise
  try {
    const jobRows = await storage.getJobsForBatch(batchId);
    const companyIds = jobRows.filter((j: any) => j.status === "completed").map((j: any) => j.companyId || j.company_id);
    await detectScoreAnomalies({ batchId, workspaceId, frameworkId, companyIds });
  } catch (err: any) {
    console.warn("[Worker] Anomaly detection failed for batch " + batchId + ": " + err.message);
  }
}

/**
 * Save a results snapshot for a batch WITHOUT changing its status. Used as a
 * safeguard when a batch is cancelled, so any completed companies are still
 * preserved on the Results page rather than discarded. Idempotent: skips if a
 * snapshot already exists for the batch.
 */
export async function saveBatchSnapshot(
  batchId: number,
  frameworkId: number,
  workspaceId: number,
  listId?: number,
): Promise<boolean> {
  try {
    const existing = await storage.getAnalysisResultsMeta(workspaceId);
    if (existing.some((r: any) => r.batchId === batchId)) {
      // Snapshot already exists — idempotent success
      return true;
    }
    await saveAnalysisResultsForBatch(batchId, frameworkId, workspaceId, listId);
    const after = await storage.getAnalysisResultsMeta(workspaceId);
    const saved = after.some((r: any) => r.batchId === batchId);
    if (!saved) {
      console.error("[Worker] saveBatchSnapshot: saveAnalysisResultsForBatch completed but no row found for batch " + batchId);
    }
    return saved;
  } catch (err: any) {
    console.error("[Worker] saveBatchSnapshot failed for batch " + batchId + ": " + err.message);
    return false;
  }
}

// ─── Batch Results Saving ───────────────────────────────────────────────────

// Guard against concurrent saves for the same batch
const savingBatches = new Set<number>();

async function saveAnalysisResultsForBatch(batchId: number, frameworkId: number, workspaceId: number, listId?: number): Promise<void> {
  // Prevent duplicate saves
  if (savingBatches.has(batchId)) {
    console.log("[Worker] Skipping duplicate save for batch " + batchId);
    return;
  }
  savingBatches.add(batchId);

  try {
    const reliabilityRun = await storage.getReliabilityRunForBatch(batchId);
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return;

    // Full list of framework measures, used to back-fill any measure that has no
    // measure_scores row for a company so EVERY company in the saved snapshot
    // carries ALL measures (missing ones explicitly score 0 / "No" / no evidence).
    const allMeasures = await storage.getFrameworkMeasures(frameworkId);
    const measureCount = allMeasures.length;

    // Get companies from this specific batch's jobs.
    // CRITICAL: Use the batch's own analysis_jobs status as the source of truth
    // for which companies completed successfully, NOT the live company.analysisStatus.
    // The live status can be overwritten by a concurrent batch (e.g. fw3-A resets
    // companies to 'idle' while fw8-A's snapshot is being built).
    const { db } = await import("./db.js");
    const { sql } = await import("drizzle-orm");
    const jobsResult = await db.execute(sql`
      SELECT id, company_id, company_name, status FROM analysis_jobs
      WHERE batch_id = ${batchId}
      ORDER BY id ASC
    `);

    if (jobsResult.rows.length === 0) return;

    // Gather results for each company that was successfully analyzed
    const resultsData: any[] = [];
    for (const row of jobsResult.rows as any[]) {
      // Use batch-scoped job status: only include companies whose job completed
      // in THIS batch. This is immune to concurrent batch resets.
      if (String(row.status) !== "completed") continue;
      const company = await storage.getCompanyById(row.company_id, workspaceId);
      if (!company) continue;

      // Framework-scoped score read: only retrieve scores for this framework
      // to prevent cross-framework contamination in the snapshot.
      const scores = await storage.getMeasureScores(company.id, frameworkId);
      // Get source documents used in analysis.
      // METADATA-ONLY: the snapshot only needs {url, title}. Using the
      // content-returning getFetchedDocuments here loaded the full corpus
      // (~16GB for a large batch) into memory and OOM-crashed the app during
      // snapshot/finalise/re-examine. getFetchedDocumentsMeta never reads content.
      const docs = await storage.getFetchedDocumentsMeta(company.id);
      const sourceDocuments = docs.map(d => ({ url: d.url, title: d.title || d.url }));
      // Extract coverage level from discovery diagnostics
      const diagnostics = company.discoveryDiagnostics as any;
      const coverageLevel = diagnostics?.coverage?.coverageLevel || "unknown";
      const missingTier1 = diagnostics?.coverage?.missingTier1Types || [];
      // Fetch-coverage signal (how much discovered evidence was actually read).
      const fetchCoverage = diagnostics?.fetchCoverage || null;
      // v3l (CORPUS_DRIFT_REDESIGN_V3 §4): run manifest / ranker provenance so the
      // saved snapshot and shared link carry determinism evidence.
      const manifest = {
        pipelineVersion: "v3l-r1",
        gitSha: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || undefined,
        candidatePoolFingerprint: diagnostics?.candidatePoolFingerprint ?? undefined,
        finalCorpusFingerprint: diagnostics?.finalCorpusFingerprint ?? diagnostics?.candidateFingerprint ?? undefined,
        rankerDiagnostics: diagnostics?.rankerDiagnostics ?? undefined,
        nearDupCollapsedGroups: diagnostics?.nearDupCollapsedGroups ?? undefined,
        capUsed: diagnostics?.capUsed ?? undefined,
        // Instruction 50 — surface persisted retrieval diagnostics into the
        // snapshot manifest so gate reports can diagnose zero-scoring
        // companies without a re-run. Sourced from company.discoveryDiagnostics
        // (populated by pipeline.ts fetch-phase merge).
        retrievalDiagnostics: diagnostics?.retrievalDiagnostics ?? undefined,
        issuerProfileSummary: diagnostics?.issuerProfileSummary ?? undefined,
        // I51-B — per-measure passage-retrieval telemetry (diagnostic-only).
        // Compact top-3 chunks per measure showing what BM25 selected. Used to
        // diagnose the retrieval→scoring bridge (e.g. Barclays fw8 = 0 despite
        // MSS PDFs in corpus).
        passageRetrievalSummary: diagnostics?.passageRetrievalSummary ?? undefined,
        // I51-A — mass scoring-failure detection. Present when >50% of measures
        // returned _scoringFailure; downstream fleet metrics should exclude
        // these companies rather than treat the mass-zero as substantive.
        scoringFailureSummary: diagnostics?.scoringFailureSummary ?? undefined,
        analysisStatus: (company as any).analysisStatus ?? undefined,
      };

      // Compute the coverage-adjusted score via the SINGLE canonical aggregator
      // (shared/verdict.ts) so the saved score matches the screen and CSV export.
      // Binary only — no 0.5 partial credit — and "answered" excludes backfilled
      // (not_assessed) AND abstained/insufficient-evidence measures.
      const fullMeasureScores = buildFullMeasureScores(allMeasures, scores);
      const cs = computeCompanyScore(fullMeasureScores, measureCount);
      const assessedCount = cs.assessedCount;
      const metCount = cs.measuresMet;
      const coveragePct = cs.coveragePct;
      const adjustedScore = cs.answeredCount > 0 ? cs.totalScorePct : (company.totalScore || 0);

      // Fix 2 (instrumentation): surface diagnostics so CI/harness can measure
      // corpus validity precision, determinism, and dead-fetch composition.
      const corpusValidityWarning = diagnostics?.corpusValidityWarning || null;
      const hasRequiredDataDoc = !corpusValidityWarning; // true if corpus passed validity check
      // Dead-fetch breakdown by reason (live documents — diagnostics only)
      const allAccepted = await storage.getAcceptedDocuments(company.id);
      const deadDocs = allAccepted.filter((d: any) => d.fetchStatus === "dead");
      const deadByReason: Record<string, number> = {};
      for (const d of deadDocs) {
        const reason = (d as any).failureReason || "unknown";
        deadByReason[reason] = (deadByReason[reason] || 0) + 1;
      }
      // FIX 3 (I44-FU): Compute corpusHash from the frozen batch_corpus snapshot
      // when a batchId exists, using deterministic ORDER BY document_id. This
      // ensures the hash reflects the immutable snapshot rather than the live
      // documents table (which may have been augmented by concurrent discovery).
      // Fallback to live accepted documents only for non-batch contexts.
      let corpusHash: string;
      if (batchId) {
        try {
          const batchCorpusRows = await db.execute(sql`
            SELECT document_id FROM batch_corpus
            WHERE batch_id = ${batchId} AND company_id = ${company.id}
            ORDER BY document_id ASC
          `);
          if (batchCorpusRows.rows.length > 0) {
            corpusHash = batchCorpusRows.rows.map((r: any) => r.document_id).join(",");
          } else {
            // No batch_corpus rows — fall back to live docs (should not happen for
            // properly snapshotted batches, but keeps backward compat)
            const acceptedOk = allAccepted.filter((d: any) => d.fetchStatus === "ok");
            corpusHash = acceptedOk.map((d: any) => d.id).sort((a: number, b: number) => a - b).join(",");
          }
        } catch (bcErr: any) {
          console.warn(`[Worker] batch_corpus hash failed for batch ${batchId}, company ${company.id}: ${bcErr.message}`);
          const acceptedOk = allAccepted.filter((d: any) => d.fetchStatus === "ok");
          corpusHash = acceptedOk.map((d: any) => d.id).sort((a: number, b: number) => a - b).join(",");
        }
      } else {
        const acceptedOk = allAccepted.filter((d: any) => d.fetchStatus === "ok");
        corpusHash = acceptedOk.map((d: any) => d.id).sort((a: number, b: number) => a - b).join(",");
      }

      // WP02/A1 (additive): derive explicit research status from the documents
      // already loaded (allAccepted has fetchStatus/failureReason/gateVerdict/
      // sourceType/extractionState). This is pure derivation over existing fields
      // — it never reads or changes any score/verdict. Attached to the snapshot
      // so API, UI, CSV and export all render the SAME status (CV07).
      const researchManifest = buildManifest({
        entityBoundary: company.name,
        // Issue 5 (part 2): framework-declared required doc types drive the
        // essential-document checklist generically (no hardcoded strings).
        requiredDocTypes: ((framework as any)?.requiredDocTypes as string[] | null) || undefined,
      });
      // RC1: thread capped umbrella body content so the persisted checklist only
      // marks an embeddable disclosure `embedded` when the umbrella report's body
      // actually contains the disclosure's own terms (never a bare title match).
      const rc1ContentCheck = rc1EmbeddingContentCheckEnabled();
      let docsForChecklist: any[] = allAccepted as any;
      // R1: the embedding content check only STAYS on for this run if the content
      // map is usable. When it comes back empty for EVERY accepted document (the
      // systematic all-or-nothing JOIN failure that flipped "report found" ~50/50 →
      // 0/50 across a whole run), the strict check would mark every embeddable
      // disclosure not_found. Instead fall back to the title/type checklist signal
      // for this run so a report whose TITLE identifies it is still recognised.
      let effectiveEmbeddingCheck = rc1ContentCheck;
      if (rc1ContentCheck) {
        const acceptedArr = allAccepted as any[];
        try {
          const contentMap = await storage.getAcceptedDocContentMap(company.id, rc1ChecklistContentFetchChars());
          const withContent = acceptedArr.filter((d) => {
            const c = contentMap.get(Number(d.id));
            return typeof c === "string" && c.length > 0;
          }).length;
          if (r1ChecklistContentFallbackEnabled() && acceptedArr.length > 0 && withContent === 0) {
            // Systematic failure — no document has content. Fall back to title/type.
            effectiveEmbeddingCheck = false;
            docsForChecklist = acceptedArr;
            console.warn(`[Worker][R1] checklist content map EMPTY for all ${acceptedArr.length} accepted docs (company=${company.id}); falling back to title/type checklist for this run`);
          } else {
            const degraded = acceptedArr.length - withContent;
            if (degraded > 0) {
              console.warn(`[Worker][R1] checklist content map degraded for ${degraded}/${acceptedArr.length} accepted docs (company=${company.id}); those entries fall to not_found`);
            }
            docsForChecklist = acceptedArr.map((d) => ({
              ...d,
              content: contentMap.get(Number(d.id)) ?? null,
            }));
          }
        } catch (cmErr: any) {
          // The whole fetch threw — the same all-or-nothing failure mode. Prefer the
          // title/type fallback over silently degrading every embedding to not_found.
          if (r1ChecklistContentFallbackEnabled()) {
            effectiveEmbeddingCheck = false;
            docsForChecklist = acceptedArr;
            console.warn(`[Worker][R1] checklist content map fetch failed (company=${company.id}: ${cmErr?.message}); falling back to title/type checklist for this run`);
          } else {
            /* best-effort; checklist degrades to not_found for unconfirmed embeddings */
          }
        }
      }
      const declaredDocTypes = (((framework as any)?.requiredDocTypes as string[] | null) || [])
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0);
      const researchStatus = deriveResearchStatus({
        documents: docsForChecklist as any,
        manifest: researchManifest,
        checklistOptions: {
          embeddingContentCheck: effectiveEmbeddingCheck,
          // CHANGE 7 (default off): classify checklist items with the scorer's
          // source-type classifier; gate "Comprehensive" on both an annual report
          // and a sustainability/climate report being present.
          sourceTypeClassify: checklistSourceTypeClassifyEnabled(),
          classifySourceTypes: (u: string, t: string) => Array.from(detectSourceTypes(u, t, declaredDocTypes)),
        },
      });

      // A9 / WP15: build the canonical publication record for every measure cell
      // of this company. One shape every reader surface derives from, so verdict /
      // evidence / research-status can never diverge (PU01 / CV07). Additive
      // metadata only — never reads or changes a score. The verdict field is the
      // existing canonical normalizeVerdict, so it is byte-identical to what
      // surfaces show today.
      const publicationScope = {
        frameworkVersion: (framework as any)?.version ?? frameworkId,
        frameworkHash: (manifest as any)?.finalCorpusFingerprint ?? null,
        asOf: null,
        entityScope: { companyId: company.id, listId: listId ?? null },
      };
      const publicationRecords = fullMeasureScores.map((m: any) =>
        buildPublicationRecord({
          companyId: company.id,
          measureId: String(m.measureId),
          verdict: m.verdict ?? null,
          score: typeof m.score === "number" ? m.score : null,
          evidenceSummary: m.evidenceSummary ?? null,
          supportingQuote: Array.isArray(m.quotes) && m.quotes.length > 0
            ? (typeof m.quotes[0] === "string" ? m.quotes[0] : (m.quotes[0]?.text ?? null))
            : null,
          sourceDocument: null,
          sourceLink: null,
          scope: publicationScope,
          researchStatus: researchStatus as any,
        }),
      );

      resultsData.push({
        companyId: company.id,
        companyName: company.name,
        isin: company.isin || undefined,
        sector: company.sector || undefined,
        country: company.country || undefined,
        totalScore: adjustedScore,
        // Instruction 46 FU: Persist corpus hash for replay verification
        corpusHashSha: (() => {
          const ids = corpusHash.split(",").filter(Boolean).map(Number).sort((a: number, b: number) => a - b);
          return ids.length > 0 ? crypto.createHash("sha256").update(ids.join(",")).digest("hex") : "empty";
        })(),
        measuresMetCount: metCount,
        measuresTotalCount: assessedCount,
        measuresCoverage: coveragePct,
        summary: company.summary || undefined,
        coverageLevel,
        missingTier1,
        documentsFetched: fetchCoverage?.documentsFetched ?? undefined,
        documentsDiscovered: fetchCoverage?.documentsDiscovered ?? undefined,
        fetchRatio: fetchCoverage?.fetchRatio ?? undefined,
        lowEvidence: fetchCoverage?.lowEvidence ?? undefined,
        // Instrumentation (Fix 2): diagnostics for CI/harness measurement
        corpusValidityWarning,
        hasRequiredDataDoc,
        deadByReason: Object.keys(deadByReason).length > 0 ? deadByReason : undefined,
        corpusHash,
        manifest,
        sourceDocuments,
        measureScores: fullMeasureScores,
        // WP02/A1 (additive): explicit research status. Metadata only.
        researchStatus,
        // A9 / WP15 (additive): canonical per-cell publication records. Metadata
        // only; the single shape every reader surface derives verdict/evidence/
        // status from (PU01 / CV07). Never changes a score.
        publicationRecords,
      });
    }

    const expectedCompanyCount = Number((await storage.getBatchRunById(batchId, workspaceId))?.totalJobs || jobsResult.rows.length);
    const snapshotIsComplete = resultsData.length === expectedCompanyCount && jobsResult.rows.length === expectedCompanyCount;

    // ── Instruction 46 FU: Strict replay corpus pinning — quarantine on hash divergence ──
    // When this batch is a corpus replay (sourceBatchId set), verify that every
    // company's corpus hash matches the source batch BEFORE KPI aggregation.
    let replayCorpusDivergence: { mismatchCount: number; mismatches: Array<{ companyId: number }> } | null = null;
    const batchRow = await storage.getBatchRunById(batchId, workspaceId);
    const isReplayBatch = !!(batchRow as any)?.sourceBatchId;
    if (isReplayBatch && snapshotIsComplete) {
      try {
        const sourceBId = (batchRow as any).sourceBatchId as number;
        // Load source batch corpus hashes
        const sourceCorpusRows = await db.execute(sql`
          SELECT company_id, array_agg(document_id ORDER BY document_id) as doc_ids
          FROM batch_corpus WHERE batch_id = ${sourceBId}
          GROUP BY company_id ORDER BY company_id
        `);
        const replayCorpusRows = await db.execute(sql`
          SELECT company_id, array_agg(document_id ORDER BY document_id) as doc_ids
          FROM batch_corpus WHERE batch_id = ${batchId}
          GROUP BY company_id ORDER BY company_id
        `);
        const sourceMap = new Map<number, string>();
        for (const r of sourceCorpusRows.rows as any[]) {
          sourceMap.set(Number(r.company_id), (r.doc_ids || []).join(","));
        }
        const mismatches: Array<{ companyId: number }> = [];
        for (const r of replayCorpusRows.rows as any[]) {
          const cid = Number(r.company_id);
          const replayIds = (r.doc_ids || []).join(",");
          const sourceIds = sourceMap.get(cid) || "";
          if (replayIds !== sourceIds) {
            mismatches.push({ companyId: cid });
          }
        }
        if (mismatches.length > 0) {
          replayCorpusDivergence = { mismatchCount: mismatches.length, mismatches };
          console.warn(`[Worker] REPLAY CORPUS DIVERGENCE: ${mismatches.length}/${expectedCompanyCount} companies have mismatched corpus hashes (batch ${batchId} vs source ${sourceBId})`);
        } else {
          console.log(`[Worker] Replay corpus verification PASSED: ${expectedCompanyCount}/${expectedCompanyCount} corpus hashes match (batch ${batchId} vs source ${sourceBId})`);
        }
      } catch (rcErr: any) {
        console.warn(`[Worker] Replay corpus verification failed (non-fatal): ${rcErr.message}`);
      }
    }

    // Quarantine: if replay divergence detected, reject the snapshot
    const quarantineReason = replayCorpusDivergence
      ? `corpus-hash-divergence: ${replayCorpusDivergence.mismatchCount}/${expectedCompanyCount} companies diverged`
      : null;
    const rejectionReason = quarantineReason
      || (snapshotIsComplete ? null : `snapshot company coverage ${resultsData.length}/${expectedCompanyCount}`);
    if (resultsData.length === 0 && !reliabilityRun) {
      console.warn(`[Worker] saveAnalysisResultsForBatch: no completed companies found for batch ${batchId} (${jobsResult.rows.length} jobs, 0 with completed status in this batch). Possible cause: concurrent batch reset company status.`);
      return;
    }
    if (resultsData.length === 0 && reliabilityRun) {
      // For reliability runs, an empty snapshot is a hard failure — do NOT silently skip.
      // This surfaces the root cause rather than leaving acceptanceState=pending forever.
      throw new Error(`Snapshot build failed: 0/${expectedCompanyCount} companies have scores for batch ${batchId}. Likely cause: concurrent batch overwrote company analysisStatus or measure_scores were cleared.`);
    }
    // Get list name
    let listName: string | undefined;
    if (listId) {
      const list = await storage.getListById(listId, workspaceId);
      listName = (list as any)?.name as string | undefined;
    }
    // Fallback: if no listId stored, try to infer from company membership
    if (!listName) {
      try {
        const { db } = await import("./db.js");
        const { sql } = await import("drizzle-orm");
        const companyIds = resultsData.map(r => r.companyId);
        // Find lists where ALL companies in this batch are members
        const listResult = await db.execute(sql`
          SELECT cl.id, cl.name, COUNT(clm.company_id) as match_count
          FROM company_lists cl
          JOIN company_list_members clm ON clm.list_id = cl.id
          WHERE cl.workspace_id = ${workspaceId}
            AND clm.company_id = ANY(ARRAY[${sql.raw(companyIds.join(","))}]::int[])
          GROUP BY cl.id, cl.name
          HAVING COUNT(clm.company_id) = ${companyIds.length}
          ORDER BY cl.id DESC
          LIMIT 1
        `);
        if (listResult.rows.length > 0) {
          listName = (listResult.rows[0] as any).name;
        }
      } catch (err) {
        // Non-critical fallback, ignore errors
      }
    }

    // Calculate average score (exclude null/backfilled measures from per-company scores)
    // Each company's totalScore is already computed from assessed measures only (see below).
    const avgScore = resultsData.length > 0
      ? Math.round(resultsData.reduce((sum, r) => sum + (r.totalScore || 0), 0) / resultsData.length)
      : 0;

    const shareToken = reliabilityRun ? undefined : crypto.randomUUID();
    const artifactId = reliabilityRun ? `artifact-${reliabilityRun.runKey}` : null;
    const saved = await storage.saveAnalysisResults({
      workspaceId,
      batchId,
      runId: reliabilityRun?.id ?? null,
      runKey: reliabilityRun?.runKey ?? null,
      deploymentFingerprint: (reliabilityRun?.deploymentFingerprint as any) ?? null,
      frameworkId,
      frameworkName: framework.name,
      listName,
      resultsData,
      companiesCount: resultsData.length,
      averageScore: avgScore,
      shareToken,
      acceptanceState: reliabilityRun && (!snapshotIsComplete || quarantineReason) ? "rejected" : "pending",
      rejectionReason: rejectionReason || undefined,
    });

    // Explicit failure reporting: if saveAnalysisResults returned null, the
    // snapshot was rejected at the storage layer (empty data or zero companies).
    if (!saved) {
      const msg = `saveAnalysisResults returned null for batch ${batchId} (empty/invalid data rejected at storage layer)`;
      console.error(`[Worker] ${msg}`);
      if (reliabilityRun && artifactId) {
        await storage.markReliabilityRunRejected(reliabilityRun.id, batchId, msg, artifactId);
      }
      throw new Error(msg);
    }

    // Verify the persisted snapshot matches expectations: batchId must match
    // (durable upsert ensures this) and companiesCount must equal expected.
    const persistedBatchMatches = Number(saved.batchId) === batchId;
    const persistedCountMatches = Number(saved.companiesCount || 0) === expectedCompanyCount;
    const persistedSnapshotIsComplete = snapshotIsComplete && !quarantineReason && persistedBatchMatches && persistedCountMatches;

    if (!persistedBatchMatches) {
      console.error(`[Worker] Snapshot batchId mismatch for batch ${batchId}: persisted batchId=${saved.batchId}`);
    }
    if (!persistedCountMatches) {
      console.error(`[Worker] Snapshot companiesCount mismatch for batch ${batchId}: persisted=${saved.companiesCount} expected=${expectedCompanyCount}`);
    }

    if (reliabilityRun) {
      if (persistedSnapshotIsComplete && artifactId) {
        // Artifact-before-acceptance ordering: write artifactId to batch_runs
        // BEFORE attempting acceptance, so the batch_runs row always reflects
        // the artifact even if acceptance fails partway through.
        try {
          const { db: dbLocal } = await import("./db.js");
          const { sql: sqlLocal } = await import("drizzle-orm");
          await dbLocal.execute(sqlLocal`UPDATE batch_runs SET artifact_id = ${artifactId} WHERE id = ${batchId}`);
        } catch (artErr: any) {
          console.error(`[Worker] Failed to write artifactId to batch_runs for batch ${batchId}: ${artErr.message}`);
        }

        // Durable acceptance: verify the snapshot was actually persisted with a
        // non-null artifactId before flipping acceptance state. markReliabilityRunAccepted
        // also independently verifies the snapshot row exists.
        const accepted = await storage.markReliabilityRunAccepted(reliabilityRun.id, batchId, artifactId, "complete immutable snapshot accepted");
        if (accepted) {
          const acceptedSnapshots = await storage.getAcceptedEvidenceSnapshots(reliabilityRun.testCycleId, workspaceId);
          if (reliabilityRun.testCycleId !== "recovery" && acceptedSnapshots.length >= 4) {
            await enqueueReliabilityFinalizer({
              kind: "reliability_finalizer",
              testCycleId: reliabilityRun.testCycleId,
              workspaceId,
              expectedCompanyCount,
              deploymentFingerprint: reliabilityRun.deploymentFingerprint as any,
            });
          }
        } else {
          // Acceptance gate failed (snapshot row missing or artifactId invalid)
          console.error(`[Worker] Durable acceptance gate failed for batch ${batchId}: markReliabilityRunAccepted returned null`);
          await storage.markReliabilityRunRejected(reliabilityRun.id, batchId, "durable acceptance gate failed: snapshot row missing or artifactId invalid", artifactId);
        }
      } else {
        const failReason = !artifactId
          ? "artifactId is null"
          : !persistedBatchMatches
            ? `snapshot batchId mismatch: persisted=${saved.batchId} expected=${batchId}`
            : !persistedCountMatches
              ? `snapshot companiesCount mismatch: persisted=${saved.companiesCount} expected=${expectedCompanyCount}`
              : rejectionReason || "snapshot failed acceptance validation";
        await storage.markReliabilityRunRejected(reliabilityRun.id, batchId, failReason, artifactId);
      }
    }

    if (quarantineReason) {
      console.warn(`[Worker] QUARANTINED batch ${batchId}: ${quarantineReason}`);
    }
    console.log("[Worker] Saved analysis results for batch " + batchId + " (" + resultsData.length + " companies, avg " + avgScore + "%, acceptance=" + (persistedSnapshotIsComplete ? "accepted" : "rejected") + ")");

    // ── WP08: emit the immutable run manifest (additive, fully swallowed) ──
    // One row per finalized run. Runs AFTER the snapshot has been persisted, so
    // it cannot alter the saved snapshot bytes. All inputs are read from state
    // already in scope; buildAndRecordRunManifest never throws and honours its
    // own kill-switch (RUN_MANIFEST_ENABLED).
    try {
      const prov = (batchRow as any)?.corpusReplayProvenance || null;
      const sourceBatchId = (batchRow as any)?.sourceBatchId ?? prov?.sourceBatchId ?? null;
      const scoreOnly = (batchRow as any)?.scoreOnly ?? null;
      const asOfRaw = (batchRow as any)?.startedAt ?? (batchRow as any)?.createdAt ?? null;
      const asOf = asOfRaw instanceof Date ? asOfRaw.toISOString()
        : (typeof asOfRaw === "string" && asOfRaw ? new Date(asOfRaw).toISOString() : null);

      const perCompanyCorpus = resultsData
        .filter((r) => r.companyId != null && r.corpusHash)
        .map((r) => ({ companyId: Number(r.companyId), corpusHash: String(r.corpusHash) }));
      const corpusFingerprint = perCompanyCorpus.length > 0
        ? computeBatchFingerprint(perCompanyCorpus.map((c) => ({ companyId: c.companyId, hash: c.corpusHash })) as any)
        : null;

      const measureHashes = allMeasures.map((m: any) => ({
        measureId: String(m?.measureId ?? m?.measure_id ?? ""),
        hash: measureContentHash(m),
      }));
      const frameworkHash = computeFrameworkContentHash(framework as any, allMeasures);

      // Honest provider/model set: the configured scoring fallback order resolved
      // to its current model aliases (every entry is drift-prone — recorded as a
      // reproducibility limit by run-manifest). Plus the translation provider.
      const status = getProviderStatus();
      const providerModelParams = getConfiguredFallbackOrder()
        .filter((name) => status[name])
        .map((name) => ({ role: "scoring", provider: name, model: status[name].model, temperature: 0 }));
      providerModelParams.push({
        role: "translation",
        provider: process.env.TRANSLATION_PROVIDER || "deepseek",
        model: status[process.env.TRANSLATION_PROVIDER || "deepseek"]?.model || (process.env.TRANSLATION_PROVIDER || "deepseek"),
        temperature: 0,
      });

      void buildAndRecordRunManifest({
        runId: reliabilityRun?.runKey ? String(reliabilityRun.runKey) : `batch-${batchId}`,
        batchId,
        workspaceId,
        frameworkId,
        listId: listId ?? null,
        scoreOnly,
        sourceBatchId,
        asOf,
        entityScope: { companyIds: perCompanyCorpus.map((c) => c.companyId), listId: listId ?? null },
        frameworkHash,
        frameworkVersion: (framework as any)?.version ?? null,
        measureHashes,
        corpusFingerprint,
        sourceCorpusFingerprint: prov?.sourceCorpusFingerprint ?? null,
        perCompanyCorpus,
        promptHashes: { binary: getPromptHash("binary"), partial: getPromptHash("partial") },
        providerModelParams,
      });
    } catch (manifestErr: any) {
      console.warn("[Worker] run-manifest emission skipped (swallowed) for batch " + batchId + ": " + (manifestErr?.message || manifestErr));
    }

    // ── Reconciliation guarantee ──────────────────────────────────────────
    // Every company in the batch must be accounted for as either SAVED (in the
    // snapshot) or terminally FAILED. saved + failed must equal the batch total.
    // Also assert every saved company carries the full measure set.
    try {
      await reconcileBatchSave(batchId, resultsData, measureCount);
    } catch (e: any) {
      console.warn("[Worker] Reconciliation check error for batch " + batchId + ": " + e.message);
    }
  } catch (error: any) {
    console.error("[Worker] Failed to save analysis results for batch " + batchId + ": " + error.message);
    // Rethrow so callers (finalizeBatchAndSave, saveBatchSnapshot, recover-results)
    // can detect the failure and surface it rather than silently returning saved=false.
    throw error;
  } finally {
    // Always release the guard so a failed save doesn't permanently block re-saving.
    savingBatches.delete(batchId);
  }
}

/**
 * Merge a company's measure_scores rows against the FULL framework measure list
 * so the saved record always contains EVERY measure. Measures with no score row
 * are emitted with score: null / verdict: "not_assessed" and flagged with
 * `backfilled: true`. These are EXCLUDED from the total_score denominator so
 * they don't create downward bias. Never fabricates evidence.
 */
function buildFullMeasureScores(allMeasures: any[], scores: any[]): any[] {
  const byId = new Map<string, any>();
  for (const s of scores) byId.set(String(s.measureId), s);
  return allMeasures.map((m: any) => {
    const s = byId.get(String(m.measureId));
    if (s) {
      return {
        measureId: s.measureId,
        title: s.title || m.title || "",
        category: s.category || m.category || "",
        score: s.score,
        verdict: s.verdict || undefined,
        // Surface abstained so the canonical aggregator (computeCompanyScore)
        // can exclude abstained/insufficient-evidence measures from "answered".
        abstained: s.abstained === true,
        confidence: s.confidence || "Low",
        evidenceSummary: s.evidenceSummary || undefined,
        quotes: s.quotes || [],
        // Change C/D: surface consistency flags into the persisted snapshot so the
        // design-time diagnostic can read them per stored cell.
        rationaleScoreInconsistent: s.rationaleScoreInconsistent === true,
        inconsistencyReason: s.inconsistencyReason ?? undefined,
        needsReadjudication: s.needsReadjudication === true,
        // WS-B (P1): surface the per-decision traceability record into the persisted
        // snapshot so it flows through to the results view and CSV export. Additive;
        // never overwrites existing fields.
        decisionTrace: s.decisionTrace ?? undefined,
      };
    }
    // Back-filled: measure was not scored for this company (no data) — include it
    // explicitly with null score / "not_assessed" verdict. These are excluded from
    // the total_score denominator so they don't create downward bias.
    return {
      measureId: m.measureId,
      title: m.title || "",
      category: m.category || "",
      score: null,
      verdict: "not_assessed",
      confidence: null,
      evidenceSummary: undefined,
      quotes: [],
      backfilled: true,
    };
  });
}

/**
 * Post-save reconciliation. Confirms saved + terminally-failed = total batch
 * jobs, and that every saved company has the full measure set. Records a
 * `batch_reconcile` system alert when the numbers don't add up so the
 * discrepancy is surfaced rather than hidden.
 */
async function reconcileBatchSave(batchId: number, resultsData: any[], measureCount: number): Promise<void> {
  const { db } = await import("./db.js");
  const { sql } = await import("drizzle-orm");
  const counts = await db.execute(sql`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
      COUNT(*) FILTER (WHERE status NOT IN ('completed','failed'))::int AS open
    FROM analysis_jobs WHERE batch_id = ${batchId}
  `);
  const r: any = counts.rows[0] || {};
  const total = Number(r.total || 0);
  const completed = Number(r.completed || 0);
  const failed = Number(r.failed || 0);
  const open = Number(r.open || 0);
  const saved = resultsData.length;

  // Measure-completeness: every saved company must carry all framework measures.
  const incomplete = measureCount > 0
    ? resultsData.filter(c => !Array.isArray(c.measureScores) || c.measureScores.length !== measureCount)
    : [];

  const balanced = (saved + failed === total) && open === 0;
  const measuresOk = incomplete.length === 0;

  console.log(
    "[Reconcile] batch " + batchId + ": total=" + total + " saved=" + saved +
    " failed=" + failed + " open=" + open + " | saved+failed=" + (saved + failed) +
    (balanced ? " OK" : " MISMATCH") +
    " | measures/company=" + measureCount + " incomplete=" + incomplete.length +
    (measuresOk ? " OK" : " MISMATCH"),
  );

  if (!balanced || !measuresOk) {
    const parts: string[] = [];
    if (!balanced) parts.push("saved(" + saved + ")+failed(" + failed + ")!=total(" + total + ")" + (open ? ", open=" + open : ""));
    if (!measuresOk) parts.push(incomplete.length + " compan" + (incomplete.length === 1 ? "y" : "ies") + " missing measures");
    try {
      await storage.setSystemAlert({
        kind: "batch_reconcile",
        provider: String(batchId),
        message: "Batch #" + batchId + " reconciliation mismatch: " + parts.join("; "),
      });
    } catch { /* non-fatal */ }
  } else {
    try { await storage.clearSystemAlert("batch_reconcile", String(batchId)); } catch { /* non-fatal */ }
  }
}

// ─── Worker Initialization ──────────────────────────────────────────────────

let worker: Worker | null = null;
// The IORedis connection handed to the Worker. BullMQ does NOT disconnect an
// externally-supplied connection on worker.close(), so we keep a reference and
// disconnect it in teardownWorker() — otherwise its socket leaks and keeps the
// process alive under `node --test` (no --test-force-exit).
let workerConnection: any = null;
// Module-scoped so teardownWorker()/stopWorker() can reliably clear them no matter
// which startWorker() invocation created them. Keeping them in closures (the old
// design) meant a restart whose graceful close hung could never clear the previous
// interval, so intervals — and the Worker objects they spawned — accumulated.
let healthCheckInterval: NodeJS.Timeout | null = null;
let adaptiveInterval: NodeJS.Timeout | null = null;
// Re-entrancy guard: startWorker() is async and may be re-invoked (by the health
// check, by a caller) before a previous call completes. Without this, multiple
// Worker objects could be created on the shared `worker` var in one process.
let workerStarting = false;
// Tracks in-flight jobs so the health check can distinguish "all slots busy with
// legitimately long jobs" (healthy) from "idle while work is waiting" (wedged).
let activeJobCount = 0;

// Fully tear down the current worker and its timers. Idempotent and time-boxed.
//
// Two modes, selected by `graceful`:
//   - graceful=false (default, the RESTART path used by startWorker()): force-close
//     (worker.close(true)) wrapped in Promise.race so a close that hangs on a stuck
//     in-flight job can never block a restart. A health-check-triggered restart must
//     be fast, so it does NOT wait for in-flight jobs.
//   - graceful=true (the SHUTDOWN path used by stopWorker() on SIGTERM/deploy): drain
//     first — worker.close(false) waits for in-flight jobs to FINISH, time-boxed by
//     WORKER_DRAIN_TIMEOUT_MS (default 90s). Only if the time-box elapses do we stop
//     waiting; the reconciler reaps any still-orphaned 'claimed' jobs as a safety net.
//     This replaces the old unconditional force-close that orphaned in-flight jobs on
//     every deploy (2,673 "Server restarted — job was orphaned" failures / 30d).
async function teardownWorker(graceful = false): Promise<void> {
  if (healthCheckInterval) { clearInterval(healthCheckInterval); healthCheckInterval = null; }
  if (adaptiveInterval) { clearInterval(adaptiveInterval); adaptiveInterval = null; }
  const w = worker;
  worker = null;
  activeJobCount = 0;
  if (w) {
    try {
      if (graceful) {
        // Graceful drain: wait for in-flight jobs to finish, time-boxed so a stuck
        // job can never block shutdown forever. See worker-drain.ts for the BullMQ
        // single-close-promise semantics that make the time-box the hard guarantee.
        const drainMs = resolveDrainTimeoutMs();
        const outcome = await drainWorkerWithTimeout(w, drainMs);
        if (outcome === "timeout") {
          console.warn("[Worker] Graceful drain exceeded " + drainMs + "ms — proceeding; any still-orphaned 'claimed' jobs will be reaped by the reconciler");
        } else {
          console.log("[Worker] Graceful drain complete — in-flight jobs finished before shutdown");
        }
      } else {
        await Promise.race([
          w.close(true), // force=true: do NOT wait for in-flight jobs to finish (restart path)
          new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
        ]);
      }
    } catch { /* ignore close errors */ }
    // Detach the diagnostic listeners we attached to this worker.
    try { detachBullLockDiag(w); } catch { /* diagnostics only */ }
  }
  // BullMQ does not disconnect the externally-supplied connection on close(),
  // so disconnect it ourselves to free its Redis socket.
  if (workerConnection) {
    try {
      if (typeof workerConnection.disconnect === "function") workerConnection.disconnect();
    } catch { /* ignore disconnect errors */ }
    workerConnection = null;
  }
}

export async function startWorker(workerId?: string): Promise<Worker> {
  // Prod guard (ItemB): refuse to start if EXPERIMENT_NO_FALLBACK is set in a
  // production/Railway runtime. EXPERIMENT_NO_FALLBACK disables provider fallback
  // (a stage failure aborts the company rather than being graded by a substitute)
  // — an offline-experiment control that would abort real scoring jobs on any
  // transient provider blip. Mirrors assertMockModeSafe(). Throws before any
  // Worker/queue is created so a misconfigured deploy fails loud at startup.
  assertNoFallbackSafe();
  // If a start is already in progress, don't create a second Worker; return the
  // current one. This makes concurrent/overlapping startWorker() calls safe.
  if (workerStarting) { return worker as Worker; }
  workerStarting = true;
  try {
    // Always tear down any previous worker + timers FIRST so we can never stack
    // Workers or intervals on the shared module vars.
    await teardownWorker();

  const connection = getRedisConnection();
  workerConnection = connection;

  worker = new Worker<QueueJobData>(
    QUEUE_NAME,
    processAnalysisJob,
    {
      connection: connection as any,
      // WP14/B6: at default static this === MAX_CONCURRENT (byte-identical to prod).
      concurrency: EFFECTIVE_CONCURRENCY,
      // Short lock (auto-renewed by BullMQ while the event loop is alive) + short
      // stalled-check, so a job orphaned by a dead/OOM-killed worker is reclaimed
      // within ~1–2 min instead of waiting the full JOB_TIMEOUT window. Long jobs
      // stay alive via lock renewal; the pipeline's hard cap is the in-process
      // Promise.race(JOB_TIMEOUT) watchdog, independent of lockDuration.
      lockDuration: WORKER_LOCK_DURATION_MS,
      stalledInterval: WORKER_STALLED_INTERVAL_MS,
      maxStalledCount: WORKER_MAX_STALLED_COUNT,
    }
  );
  // DIAGNOSTIC-ONLY (batch-1271): listeners + ping registration; no behaviour change.
  try { attachBullLockDiag(worker); registerRedisForDiag("bullmq-worker", connection); } catch { /* diagnostics only */ }

  worker.on("completed", (job) => {
    console.log("[Worker] BullMQ job " + job.id + " completed");
  });

  worker.on("failed", (job, error) => {
    console.error("[Worker] BullMQ job " + (job?.id || "unknown") + " failed: " + error.message);
  });

  worker.on("error", (error) => {
    console.error("[Worker] Worker error: " + error.message);
  });

  worker.on("stalled", (jobId) => {
    console.warn("[Worker] Job " + jobId + " stalled - will be retried");
  });

  // Health check: detect if worker becomes disconnected from Redis
  let lastActivityTimestamp = Date.now();
  const HEALTH_CHECK_INTERVAL = 60_000; // Check every 60 seconds
  const MAX_IDLE_TIME = 180_000; // 3 minutes without activity = likely disconnected

  worker.on("active", () => { lastActivityTimestamp = Date.now(); activeJobCount++; });
  worker.on("completed", () => { lastActivityTimestamp = Date.now(); activeJobCount = Math.max(0, activeJobCount - 1); });
  worker.on("failed", () => { lastActivityTimestamp = Date.now(); activeJobCount = Math.max(0, activeJobCount - 1); });

  healthCheckInterval = setInterval(async () => {
    if (!worker) { if (healthCheckInterval) { clearInterval(healthCheckInterval); healthCheckInterval = null; } return; }
    try {
      const queue = (await import("./queue.js")).getQueue();
      const waitingCount = await queue.getWaitingCount();
      const timeSinceActivity = Date.now() - lastActivityTimestamp;

      // All concurrency slots occupied by legitimately long-running jobs is NOT a
      // failure: no NEW job can start (so no `active` event fires and the idle
      // timer climbs), yet the worker is perfectly healthy. Only treat the worker
      // as wedged when it has FREE slots AND work is waiting AND nothing has
      // happened for MAX_IDLE_TIME. `effectiveConcurrency` tracks the live
      // (possibly adaptive-adjusted) concurrency, not just the configured max.
      const effectiveConcurrency = Number((worker as any).concurrency) || EFFECTIVE_CONCURRENCY;
      const hasFreeSlots = activeJobCount < effectiveConcurrency;

      if (waitingCount > 0 && hasFreeSlots && timeSinceActivity > MAX_IDLE_TIME) {
        console.error("[Worker] HEALTH CHECK FAILED: " + waitingCount + " jobs waiting, " + activeJobCount + "/" + effectiveConcurrency + " slots busy, no activity for " + Math.round(timeSinceActivity / 1000) + "s - restarting worker");
        // Clear THIS interval immediately and synchronously so it can never fire
        // again while the (async, possibly slow) restart is in flight. The restart
        // itself runs startWorker(), which calls teardownWorker() first — so there
        // is exactly one teardown→recreate path and Workers can never stack.
        if (healthCheckInterval) { clearInterval(healthCheckInterval); healthCheckInterval = null; }
        setTimeout(() => {
          console.log("[Worker] Restarting after health check failure...");
          void startWorker(workerId);
        }, 2000);
      } else if (waitingCount > 0) {
        console.log("[Worker] Health OK: " + waitingCount + " jobs waiting, " + activeJobCount + "/" + effectiveConcurrency + " slots busy, last active " + Math.round(timeSinceActivity / 1000) + "s ago");
      }
    } catch (err: any) {
      console.warn("[Worker] Health check error (non-fatal): " + err.message);
    }
  }, HEALTH_CHECK_INTERVAL);

  // Adaptive worker-concurrency controller. GENERIC and env-tunable: when
  // ADAPTIVE_CONCURRENCY_ENABLED is on, poll provider back-pressure signals on a
  // timer and adjust the live BullMQ concurrency between ADAPTIVE_CONCURRENCY_MIN
  // and WORKER_CONCURRENCY. When disabled, the worker keeps the fixed configured
  // concurrency (MAX_CONCURRENT) and this controller is never consulted.
  const adaptiveConfig = loadAdaptiveConfig();
  if (adaptiveConfig.enabled) {
    let currentConcurrency = EFFECTIVE_CONCURRENCY;
    adaptiveInterval = setInterval(() => {
      if (!worker) { if (adaptiveInterval) { clearInterval(adaptiveInterval); adaptiveInterval = null; } return; }
      try {
        const snapshot = getSignalSnapshot(adaptiveConfig.windowMs);
        const decision = decideConcurrency(currentConcurrency, snapshot, adaptiveConfig);
        if (decision.changed) {
          // BullMQ supports adjusting concurrency on a live worker.
          (worker as any).concurrency = decision.concurrency;
          currentConcurrency = decision.concurrency;
          console.log("[Worker] Adaptive concurrency → " + decision.concurrency + " (" + decision.reason + ")");
        }
      } catch (err: any) {
        console.warn("[Worker] Adaptive concurrency tick error (non-fatal): " + err.message);
      }
    }, adaptiveConfig.tickMs);
    console.log("[Worker] Adaptive concurrency ENABLED (min=" + adaptiveConfig.min + ", max=" + adaptiveConfig.max + ", window=" + adaptiveConfig.windowMs + "ms, tick=" + adaptiveConfig.tickMs + "ms)");
  }

  // NOTE: interval teardown is owned centrally by teardownWorker() (which clears
  // both module-scoped intervals and force-closes the worker). The old close()
  // monkey-patch has been removed — it only cleared the adaptive interval and
  // relied on a graceful close that could hang, which is exactly what allowed
  // Workers and intervals to accumulate.

  // WP14/B6: surface the capacity policy + the budget-derived value (shadow/dynamic
  // observability). At default static, effective === MAX_CONCURRENT.
  console.log("[Worker] CAPACITY_POLICY=" + CAPACITY.policy + " replicaCount=" + loadCapacityConfig().replicaCount + " static=" + CAPACITY.staticConcurrency + " dynamic=" + CAPACITY.dynamicConcurrency + " effective=" + EFFECTIVE_CONCURRENCY + " withinBudget=" + CAPACITY.withinBudget + " maxSafeReplicas=" + CAPACITY.maxSafeReplicas);
  console.log("[Worker] Started with concurrency=" + EFFECTIVE_CONCURRENCY + ", timeout=" + JOB_TIMEOUT + "ms, maxRetries=" + MAX_RETRY_ATTEMPTS + ", lockDuration=" + WORKER_LOCK_DURATION_MS + "ms, stalledInterval=" + WORKER_STALLED_INTERVAL_MS + "ms, maxStalledCount=" + WORKER_MAX_STALLED_COUNT);

  // Periodic reconciler: reaps orphaned `claimed` jobs back to `pending`,
  // re-enqueues DB-pending rows that have fallen out of the Redis queue, and
  // routes all-terminal batches to pending_review (which restores the dashboard
  // "re-run" control). Self-guarded: no-op if already scheduled (`if (timer)
  // return`), gated by RECONCILE_ENABLED, multi-replica-safe via an advisory
  // lock, first pass 30s after boot. Without this call the reconciler module is
  // defined but never runs, so stranded jobs are never recovered and a batch can
  // hang in "running" forever (batch-1339 stall, 2026-11-02).
  startReconciler();

  return worker;
  } finally {
    workerStarting = false;
  }
}

/**
 * Phase 3 / Issue 3 — batch resilience stats (M3). Read-only replica-wide count
 * for decideBatchContinuation(): the batch total plus the number of jobs that
 * have conclusively failed or been quarantined-with-reason. Cancellation and
 * provider-quota pauses are excluded (they are not company failures), matching
 * COUNT_BATCH_FAILURES_SQL's exclusions. Kept local to worker.ts so
 * batch-resilience-policy.ts stays pure (no DB dependency).
 */
const COUNT_BATCH_RESILIENCE_STATS_SQL = `
  SELECT
    count(*)::int AS total_jobs,
    count(*) FILTER (WHERE status = 'failed' AND last_error IS NOT NULL
                       AND last_error NOT LIKE 'Cancelled%' AND last_error NOT LIKE 'provider_paused:%')::int AS failed_or_quarantined
  FROM analysis_jobs WHERE batch_id = $1`;

/**
 * Validation stop rule S4 (lib/batch-stop-rule.ts). Inert unless
 * BATCH_STOP_RULE_FAILED_JOBS > 0. When tripped it runs the same sequence as
 * POST /batch/cancel and the caller skips the retry re-enqueue.
 */
export async function stopRuleTripped(batchId: number, jobId: number, error: string, frameworkId: number, workspaceId: number): Promise<boolean> {
  // Phase 3 / Issue 3 — batch resilience lever (consulted at the decision point).
  // DEFAULT (BATCH_RESILIENCE_POLICY unset → "legacy") falls straight through to
  // enforceBatchStopRule below — byte-identical to today.
  //   - "shadow"    : surface the resilient decision for telemetry, then fall
  //                   through to the legacy executor (non-mutating).
  //   - "resilient" : ARMED. An isolated failure NEVER cancels the batch (retry →
  //                   quarantine-with-reason proceed via the normal BullMQ retry
  //                   path, return false); the batch is cancelled ONLY on a
  //                   systemic signal (>systemicFailFraction of the batch failing/
  //                   quarantined, or a cost overrun), via the SAME durable cancel
  //                   sequence legacy uses. Fail-open to legacy on any error.
  const resiliencePolicy = resolveBatchResiliencePolicy();
  if (resiliencePolicy === "resilient" && isStopRuleFailure(error)) {
    try {
      const { pool } = await import("./db.js");
      const r = await pool.query(COUNT_BATCH_RESILIENCE_STATS_SQL, [batchId]);
      const row = r.rows[0] ?? {};
      const stats = {
        total: Number(row.total_jobs ?? 0),
        failedOrQuarantined: Number(row.failed_or_quarantined ?? 0),
      };
      const decision = decideBatchContinuation({
        policy: "resilient",
        stats,
        cfg: resolveResilienceConfig(),
      });
      console.log(`[BATCH-RESILIENCE] ARMED batch=${batchId} job=${jobId} total=${stats.total} failedOrQuarantined=${stats.failedOrQuarantined} cancel=${decision.cancel} systemic=${decision.systemic} — ${decision.reason}`);
      if (!decision.cancel) {
        // Isolated failure: do not cancel the batch — let retry/quarantine proceed.
        return false;
      }
      // Systemic: cancel the whole batch via the same durable-first sequence as S4.
      await runStopRuleCancelSequence(batchId, `resilience ${decision.reason}`, {
        flag: cancelBatch,
        purge: async (bid) => { const { removeBatchJobs } = await import("./queue.js"); await removeBatchJobs(bid); },
        snapshot: (bid, rr) => saveStopRuleSnapshot(bid, frameworkId, workspaceId, rr),
        pgCancel: (bid, rr) => storage.cancelBatchRun(bid, rr),
      });
      return true;
    } catch (e: any) {
      // Fail-open to the legacy executor (standing production behaviour).
      console.warn(`[BATCH-RESILIENCE] ARMED batch=${batchId} decision failed (non-fatal, fail-open to legacy): ${e?.message ?? e}`);
    }
  } else if (resiliencePolicy === "shadow") {
    try {
      const { pool } = await import("./db.js");
      const r = await pool.query(COUNT_BATCH_RESILIENCE_STATS_SQL, [batchId]);
      const row = r.rows[0] ?? {};
      const legacyRow = await pool.query(COUNT_BATCH_FAILURES_SQL, [batchId]);
      const lr = legacyRow.rows[0] ?? {};
      const legacyCounts = { failedAttemptJobs: Number(lr.failed_attempt_jobs ?? 0), retryExhaustedJobs: Number(lr.retry_exhausted_jobs ?? 0) };
      const decision = decideBatchContinuation({
        policy: "shadow",
        stats: {
          total: Number(row.total_jobs ?? 0),
          failedOrQuarantined: Number(row.failed_or_quarantined ?? 0),
          legacyCounts,
        },
        cfg: resolveResilienceConfig(),
      });
      console.log(`[BATCH-RESILIENCE] shadow batch=${batchId} job=${jobId} cancel=${decision.cancel} systemic=${decision.systemic} — ${decision.reason} (executor: legacy)`);
    } catch (e: any) {
      console.warn(`[BATCH-RESILIENCE] shadow batch=${batchId} telemetry failed (non-fatal): ${e?.message ?? e}`);
    }
  }
  return enforceBatchStopRule(batchId, jobId, error, {
    threshold: readStopRuleThreshold(),
    countFailures: async (id) => {
      const { pool } = await import("./db.js");
      const r = await pool.query(COUNT_BATCH_FAILURES_SQL, [id]);
      const row = r.rows[0] ?? {};
      return { failedAttemptJobs: Number(row.failed_attempt_jobs ?? 0), retryExhaustedJobs: Number(row.retry_exhausted_jobs ?? 0) };
    },
    cancelBatch: (id, reason) => runStopRuleCancelSequence(id, reason, {
      flag: cancelBatch,
      purge: async (bid) => { const { removeBatchJobs } = await import("./queue.js"); await removeBatchJobs(bid); },
      snapshot: (bid, r) => saveStopRuleSnapshot(bid, frameworkId, workspaceId, r),
      pgCancel: (bid, r) => storage.cancelBatchRun(bid, r),
    }),
  });
}

/**
 * Stop-rule snapshot: preserves completed companies like POST /batch/cancel,
 * then marks every snapshot row of the batch rejected with an explicit
 * "cancelled/partial" reason so it can never read as an accepted or
 * comprehensive result. Exported for the real-Postgres stop-rule test.
 */
export async function saveStopRuleSnapshot(batchId: number, frameworkId: number, workspaceId: number, reason: string): Promise<void> {
  const { pool } = await import("./db.js");
  const b = await pool.query("SELECT list_id FROM batch_runs WHERE id = $1", [batchId]);
  const listId = b.rows[0]?.list_id != null ? Number(b.rows[0].list_id) : undefined;
  await saveBatchSnapshot(batchId, frameworkId, workspaceId, listId);
  await pool.query(
    "UPDATE analysis_results SET acceptance_state = 'rejected', accepted_at = NULL, rejection_reason = $2 WHERE batch_id = $1",
    [batchId, `cancelled/partial snapshot — batch stopped by ${reason}; not comprehensive`],
  );
}

export function cancelBatch(batchId: number): void {
  // Local flag for this process (cheap fast-path)...
  cancelledBatches.add(batchId);
  // ...and a durable, cross-process signal in Redis so every worker replica
  // honors the cancel for jobs they have already pulled or have queued/delayed.
  void markBatchCancelled(batchId);
  cancelTrace("b", { batch: batchId, outcome: "issued", mode: "fire-and-forget", pid: process.pid });
  // Clean up local memory after 1 hour (Redis key has its own TTL).
  setTimeout(() => {
    cancelledBatches.delete(batchId);
    forgetBatchCancellation(batchId);
  }, 3600000);
}

export async function stopWorker(): Promise<void> {
  // startWorker() starts the reconciler; stop it here so a stopped worker leaves no
  // background reconcile loop running (its interval + first-pass timer otherwise
  // keep the event loop alive and can run a pass against closed resources).
  stopReconciler();
  if (worker) {
    // teardownWorker(true) clears both module-scoped intervals AND gracefully
    // DRAINS the worker — in-flight jobs finish before shutdown, time-boxed by
    // WORKER_DRAIN_TIMEOUT_MS so a stuck job can never block shutdown forever.
    // This is the SIGTERM/deploy path (index.ts / worker-main.ts gracefulShutdown).
    await teardownWorker(true);
    console.log("[Worker] Stopped");
  }
  try {
    const { closeSharedBrowser } = await import("./lib/processor.js");
    await closeSharedBrowser();
  } catch {
    /* ignore */
  }
}
