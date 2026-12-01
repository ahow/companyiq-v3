/**
 * Stall Reconciler for CompanyIQ v3
 *
 * A periodic watchdog that prevents companies from silently stalling as
 * "incomplete" due to DB<->queue desync (worker restarts, lost status writes,
 * lock/timeout mismatches). It runs INSIDE the worker service (the only process
 * that consumes the queue) on a fixed interval.
 *
 * Behaviour (agreed with the product owner):
 *   - AUTO-RECOVER mechanical stalls (safe, idempotent):
 *       * A job stuck in `claimed` for longer than STUCK_THRESHOLD with NO live
 *         BullMQ job, OR a company stuck in `fetching`/`analyzing` with no live
 *         job, is reconciled:
 *           - If the company ALREADY has full results (measure_scores present)
 *             => this is a lost status-write. Mark job+company `completed`.
 *           - Else => genuinely incomplete. Re-enqueue via enqueueReexamination
 *             (fresh single-job batch, skipFetch=false), bounded to RECONCILE_MAX
 *             attempts tracked in discoveryDiagnostics.reconcile.count. When the
 *             budget is exhausted, mark the company `failed` and FLAG it for QA.
 *   - AUTO-RE-EXAMINE quality zeros (bounded), then FLAG residuals:
 *       * A company that COMPLETED cleanly but scored 0 with degraded evidence
 *         (lowEvidence + thin corpus < AUTO_REEXAM_MAX_CHARS) is a fetch-coverage
 *         artifact, not a legitimate zero. It is auto-re-examined up to
 *         AUTO_REEXAM_MAX times, REUSING the same discoveryDiagnostics.autoReexam
 *         .count the in-pipeline gate uses (one shared budget, so retries from
 *         either mechanism can never stack past the bound). Once the budget is
 *         exhausted the company is QA-flagged (qaFlag) and left as-is, surfacing
 *         in the QA worklist without ever looping. Legitimate large/clean zeros
 *         are never touched.
 *   - Reconcile batch_runs counters and close batches whose jobs are all terminal.
 *
 * All thresholds are env-overridable. The reconciler is strictly additive and
 * never deletes `ok` documents or alters analysis methodology.
 */

import { db, pool } from "./db.js";
import { sql } from "drizzle-orm";
import * as storage from "./storage.js";
import { getQueue } from "./queue.js";
import { isResurrectEligible, ORPHAN_REJECTION_REASON } from "./lib/reconcile-resurrect.js";
import { routeFailedBatch } from "./lib/batch-completion-route.js";
import { backfillNullDomainsViaFmp } from "./lib/domain-backfill.js";
import { checkOpenRouterFallbackRate, checkDeepSeekBalanceDaily } from "./lib/openrouter-alert.js";

// ─── Tunables ────────────────────────────────────────────────────────────────
const RECONCILE_INTERVAL_MS = parseInt(process.env.RECONCILE_INTERVAL_MS || "300000", 10); // 5 min
// A job/company must be inactive for at least this long before it's considered
// orphaned. MUST exceed the worst-case pipeline runtime (≈35 min) to avoid
// reconciling a job that is simply slow-but-alive.
const STUCK_THRESHOLD_MIN = parseInt(process.env.RECONCILE_STUCK_MIN || "40", 10);
// Stale-claim reaper threshold (§0). A `claimed` job older than this with no live
// queue entry is released back to `pending` in its own batch. Defaults to the
// same 40 min as STUCK_THRESHOLD_MIN so a merely-slow-but-alive job (worst-case
// pipeline ≈35 min) is never reaped; override with RECONCILE_REAP_CLAIM_MIN.
const REAP_CLAIM_MIN = parseInt(process.env.RECONCILE_REAP_CLAIM_MIN || String(STUCK_THRESHOLD_MIN), 10);
// Dedicated budget for the stale-claim reaper (§0), tracked in
// discoveryDiagnostics.reap.count. This is INTENTIONALLY separate from
// analysis_jobs.attempts: a worker that died mid-claim should not burn the
// pipeline retry budget for a job it never actually ran. The budget still
// guarantees a genuinely unprocessable company is failed+QA-flagged rather than
// released forever. Override with RECONCILE_REAP_MAX.
const REAP_MAX = parseInt(process.env.RECONCILE_REAP_MAX || "5", 10);
const RECONCILE_MAX = parseInt(process.env.RECONCILE_MAX || "3", 10);
// Quality-zero thresholds (mirror the in-pipeline auto-reexam gate exactly so
// the reconciler and the pipeline share ONE budget and ONE definition).
const QA_THIN_CHARS = parseInt(process.env.AUTO_REEXAM_MAX_CHARS || "100000", 10);
// Shared retry budget with the in-pipeline gate (pipeline.ts AUTO_REEXAM_MAX).
// The reconciler reuses discoveryDiagnostics.autoReexam.count so retries from
// either mechanism count toward the SAME bound and can never stack past it.
const AUTO_REEXAM_MAX = parseInt(process.env.AUTO_REEXAM_MAX || "3", 10);
// Kill switch: when set to "false"/"0", the reconciler never schedules passes.
const RECONCILE_ENABLED = !/^(false|0|no|off)$/i.test(process.env.RECONCILE_ENABLED || "true");
// Postgres advisory-lock key. The reconciler runs inside EVERY worker replica
// (8 of them). To avoid a thundering herd of duplicate re-examinations, a pass
// only proceeds on the ONE replica that wins this transaction-scoped advisory
// lock; the others skip the pass entirely. Arbitrary stable 32-bit key.
const RECONCILE_LOCK_KEY = parseInt(process.env.RECONCILE_LOCK_KEY || "918273645", 10);
// ── Domain auto-population sweep (FMP-only, no Serper/LLM) ──
// Each reconcile pass resolves the blank `companies.domain` of up to this many
// companies via FMP, so newly-added companies are auto-populated within minutes
// with no per-import latency and no manual step. Kill switch + bound are env-
// overridable. Strictly additive: wrapped so a failure never breaks the pass.
const DOMAIN_SWEEP_ENABLED = !/^(false|0|no|off)$/i.test(process.env.DOMAIN_BACKFILL_SWEEP_ENABLED || "true");
const DOMAIN_SWEEP_LIMIT = parseInt(process.env.DOMAIN_BACKFILL_SWEEP_LIMIT || "25", 10);
// ── Resurrect-orphaned-failure sweep (§1.5) tunables ──
// On a server restart, startup-cleanup.ts fails in-flight jobs with a fixed
// orphan signature and cancels their batches with ORPHAN_REJECTION_REASON. Those
// failures are purely mechanical, so this bounded sweep resurrects them (sync to
// completed if results already exist, else re-enqueue). User-cancelled batches
// carry a different rejection_reason and are never touched.
const RESURRECT_ORPHANED_ENABLED = !/^(false|0|no|off)$/i.test(process.env.RESURRECT_ORPHANED_ENABLED || "true");
// Only resurrect jobs whose last progress is within this many minutes of now, so
// we never revive ancient orphan rows from long-past restarts.
const RESURRECT_WINDOW_MIN = parseInt(process.env.RESURRECT_WINDOW_MIN || "120", 10);
// Per-company resurrect attempt cap, tracked in discoveryDiagnostics.resurrect.
const RESURRECT_MAX = parseInt(process.env.RESURRECT_MAX || "3", 10);
// Per-cycle bound on how many orphan rows a single pass will resurrect.
const RESURRECT_BATCH_LIMIT = parseInt(process.env.RESURRECT_BATCH_LIMIT || "50", 10);

let running = false;
let timer: NodeJS.Timeout | null = null;
let firstPassTimer: NodeJS.Timeout | null = null;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** True if the company already has a non-terminal job in the DB (pending/claimed).
 *  Belt-and-suspenders against duplicate enqueues even within the leader pass. */
async function hasActiveDbJob(companyId: number): Promise<boolean> {
  const r = await db.execute(sql`
    SELECT 1 FROM analysis_jobs
    WHERE company_id = ${companyId} AND status IN ('pending','claimed') LIMIT 1
  `);
  return r.rows.length > 0;
}

/** Set of companyIds that currently have a live (waiting/active/delayed/prioritized) BullMQ job. */
async function liveQueueCompanyIds(): Promise<Set<number>> {
  const ids = new Set<number>();
  try {
    const q = getQueue();
    const jobs = await q.getJobs(["waiting", "active", "delayed", "prioritized", "paused"]);
    for (const j of jobs) {
      const cid = j?.data?.companyId;
      if (typeof cid === "number") ids.add(cid);
    }
  } catch (e: any) {
    console.warn(`[Reconciler] Could not read queue (treating as empty): ${e?.message}`);
  }
  return ids;
}

/** Does the company already have analysis results for this framework? */
async function hasMeasureScores(companyId: number, frameworkId: number): Promise<boolean> {
  const r = await db.execute(sql`
    SELECT 1 FROM measure_scores WHERE company_id = ${companyId} AND framework_id = ${frameworkId} LIMIT 1
  `);
  return r.rows.length > 0;
}

function getDiag(company: any): any {
  const d = company?.discoveryDiagnostics;
  return d && typeof d === "object" ? { ...d } : {};
}

/** Mark a company completed (lost status-write recovery) and resolve its job rows. */
async function syncCompleted(companyId: number, jobId: number | null): Promise<void> {
  await db.execute(sql`
    UPDATE companies SET analysis_status = 'completed', updated_at = NOW()
    WHERE id = ${companyId} AND analysis_status <> 'completed'
  `);
  if (jobId != null) {
    await db.execute(sql`
      UPDATE analysis_jobs SET status = 'completed', completed_at = NOW()
      WHERE id = ${jobId} AND status NOT IN ('completed','failed')
    `);
  }
}

/** Record a QA flag in discoveryDiagnostics without changing scores/status. */
async function flagForQa(company: any, reason: string): Promise<void> {
  const diag = getDiag(company);
  diag.qaFlag = { flagged: true, reason, flaggedAt: new Date().toISOString() };
  await storage.updateCompany(company.id, company.workspaceId, { discoveryDiagnostics: diag } as any);
}

// ─── Core reconcile pass ─────────────────────────────────────────────────────

type ReconcileStats = {
  syncedCompleted: number;
  recovered: number;
  resurrected: number;
  exhaustedFailed: number;
  qaFlagged: number;
  batchesClosed: number;
  domainsBackfilled?: number; // companies whose blank domain was FMP-resolved this pass
  skipped?: boolean; // true when this replica did not win the leader lock
};

/**
 * Public entry point. Acquires a Postgres session-level advisory lock so that
 * across all worker replicas, at most ONE reconcile pass runs at a time. If the
 * lock is already held (another replica is mid-pass), this call returns
 * immediately with skipped=true and does NO work — preventing the multi-replica
 * thundering herd of duplicate re-examinations.
 */
export async function reconcileOnce(): Promise<ReconcileStats> {
  const empty: ReconcileStats = { syncedCompleted: 0, recovered: 0, resurrected: 0, exhaustedFailed: 0, qaFlagged: 0, batchesClosed: 0, skipped: true };
  // Advisory locks are DATABASE-GLOBAL: whoever holds the key (on any connection)
  // blocks all other holders. We therefore hold the lock on a single dedicated
  // client for the whole pass (so lock + unlock are guaranteed same-connection,
  // safe under a pooled driver), while the pass itself uses the shared pool.
  const client = await pool.connect();
  let got = false;
  try {
    const r = await client.query("SELECT pg_try_advisory_lock($1) AS got", [RECONCILE_LOCK_KEY]);
    got = r.rows?.[0]?.got === true;
    if (!got) return empty; // another replica is the leader for this tick
    return await reconcilePass();
  } finally {
    if (got) {
      try { await client.query("SELECT pg_advisory_unlock($1)", [RECONCILE_LOCK_KEY]); } catch { /* connection may be gone; lock auto-releases on disconnect */ }
    }
    client.release();
  }
}

async function reconcilePass(): Promise<ReconcileStats> {
  const stats: ReconcileStats = { syncedCompleted: 0, recovered: 0, resurrected: 0, exhaustedFailed: 0, qaFlagged: 0, batchesClosed: 0 };
  const live = await liveQueueCompanyIds();

  // ── 0) Stale-claim reaper: release orphaned `claimed` jobs back to `pending`
  //       IN PLACE (same batch) so the worker re-claims them, instead of letting
  //       them block their batch from ever reaching the completion/review gate.
  //
  //  Targets ONLY jobs that are: claimed past REAP_CLAIM_MIN, belong to a
  //  MULTI-company batch still `running`, have no live BullMQ entry, and whose
  //  company has no results yet. Single-company (re-exam) batches are left to
  //  §1, which handles them with the bounded recovery/QA path. Re-queueing in
  //  place (not new batches) is what prevents the single-company batch
  //  proliferation observed in production.
  //
  //  Liveness is judged PER JOB (the job's own idle time + its BullMQ presence),
  //  NOT per batch. The batch-heartbeat clause was removed: a BUSY batch keeps its
  //  heartbeat fresh via every sibling job's progress, so a per-batch gate let a
  //  single dead worker's claimed rows sit orphaned forever inside an otherwise
  //  healthy running batch. The per-job idle predicate + the runtime live.has()
  //  BullMQ check are the real safety net against reaping a slow-but-alive job.
  //
  //  The reap is bounded by a DEDICATED budget (discoveryDiagnostics.reap.count,
  //  cap REAP_MAX), decoupled from analysis_jobs.attempts so a worker that died
  //  mid-claim doesn't burn the pipeline retry budget for a job it never ran.
  try {
    const staleClaims = await db.execute(sql`
      SELECT j.id AS job_id, j.company_id, j.batch_id,
             j.framework_id, j.workspace_id, j.last_progress_at,
             (SELECT COUNT(*) FROM measure_scores ms
                WHERE ms.company_id = j.company_id AND ms.framework_id = j.framework_id) AS has_scores
      FROM analysis_jobs j
      JOIN batch_runs b ON b.id = j.batch_id
      WHERE j.status = 'claimed'
        AND COALESCE(j.last_progress_at, j.claimed_at, 'epoch') < NOW() - INTERVAL '${sql.raw(String(REAP_CLAIM_MIN))} minutes'
        AND b.status = 'running'
        AND b.total_jobs > 1
        AND j.id = (SELECT MAX(id) FROM analysis_jobs j2 WHERE j2.company_id = j.company_id)
    `);
    let reaped = 0, reapSynced = 0, reapFailed = 0;
    for (const row of staleClaims.rows as any[]) {
      const companyId = Number(row.company_id);
      const jobId = Number(row.job_id);
      if (live.has(companyId)) continue;            // still genuinely in-flight on the queue

      // Lost status-write: results already exist => sync to completed in place.
      if (Number(row.has_scores) > 0) {
        await syncCompleted(companyId, jobId);
        reapSynced++;
        stats.syncedCompleted++;
        console.log(`[Reconciler] Reaper synced company ${companyId} to completed (results already present)`);
        continue;
      }

      const company = await storage.getCompanyById(companyId, Number(row.workspace_id));
      if (!company) continue;
      const diag = getDiag(company);
      const reap = diag.reap || { count: 0 };

      if ((reap.count || 0) >= REAP_MAX) {
        // Budget exhausted: fail the job + QA-flag. Never loops.
        await db.execute(sql`UPDATE analysis_jobs SET status='failed', last_error='stale-claim reap budget exhausted', completed_at=NOW() WHERE id=${jobId} AND status='claimed'`);
        await flagForQa(company, `stale-claim reaper exhausted after ${reap.count} releases (no results produced)`);
        reapFailed++;
        stats.exhaustedFailed++;
        stats.qaFlagged++;
        console.log(`[Reconciler] Reaper FAILED + QA-flagged company ${companyId}: reap budget exhausted`);
        continue;
      }

      // Within budget: persist the incremented counter, then release back to
      // pending in the SAME batch and re-enqueue in place.
      diag.reap = {
        count: (reap.count || 0) + 1,
        lastAt: new Date().toISOString(),
        reason: "stale claim released (orphaned worker / DB<->queue desync)",
      };
      await storage.updateCompany(companyId, company.workspaceId, { discoveryDiagnostics: diag } as any);
      await db.execute(sql`
        UPDATE analysis_jobs SET status='pending', claimed_at=NULL
        WHERE id=${jobId} AND status='claimed'
      `);
      try {
        const { getQueue } = await import("./queue.js");
        const q = getQueue();
        await q.add(
          `reap-${row.batch_id}-${companyId}`,
          {
            jobId,
            companyId,
            frameworkId: Number(row.framework_id),
            batchId: Number(row.batch_id),
            workspaceId: Number(row.workspace_id),
            skipFetch: false,
          },
          // Unique jobId per reap pass so a re-claim isn't deduped against a
          // stale BullMQ id from a previous pass.
          { priority: 2, jobId: `reap-job-${jobId}-${Date.now()}` }
        );
      } catch (e: any) {
        console.warn(`[Reconciler] Reaper could not re-enqueue job ${jobId} (will rely on worker poll): ${e?.message}`);
      }
      reaped++;
    }
    if (reaped > 0 || reapSynced > 0 || reapFailed > 0) {
      console.log(`[Reconciler] Stale-claim reaper: released ${reaped}, synced ${reapSynced}, failed+flagged ${reapFailed}`);
    }
  } catch (e: any) {
    console.warn(`[Reconciler] Stale-claim reaper error (non-fatal): ${e?.message}`);
  }

  // ── 1) Orphaned jobs / companies: claimed jobs idle beyond threshold, OR
  //       companies stuck in fetching/analyzing beyond threshold, with NO live job.
  const orphans = await db.execute(sql`
    SELECT DISTINCT c.id AS company_id, c.workspace_id, c.name,
           j.id AS job_id, j.framework_id, j.batch_id
    FROM companies c
    JOIN analysis_jobs j ON j.company_id = c.id
    JOIN batch_runs b ON b.id = j.batch_id
    WHERE b.status = 'running'
      AND COALESCE(j.last_progress_at, j.claimed_at, 'epoch') < NOW() - INTERVAL '${sql.raw(String(STUCK_THRESHOLD_MIN))} minutes'
      AND j.status IN ('pending','claimed')
      AND j.id = (SELECT MAX(id) FROM analysis_jobs j2 WHERE j2.company_id = c.id)
  `);
  // NB: like §0, liveness here is judged per JOB (its own idle time + live.has())
  // not per batch. The batch-heartbeat clause was removed so a stranded job inside
  // a BUSY (fresh-heartbeat) running batch is still recoverable. live.has() below
  // is what prevents touching a slow-but-alive job.

  for (const row of orphans.rows as any[]) {
    const companyId = Number(row.company_id);
    const frameworkId = Number(row.framework_id);
    const jobId = row.job_id != null ? Number(row.job_id) : null;

    // Skip anything still genuinely in-flight on the queue.
    if (live.has(companyId)) continue;

    const company = await storage.getCompanyById(companyId, Number(row.workspace_id));
    if (!company) continue;

    // Lost status-write case: results already exist => just sync to completed.
    if (await hasMeasureScores(companyId, frameworkId)) {
      await syncCompleted(companyId, jobId);
      stats.syncedCompleted++;
      console.log(`[Reconciler] Synced company ${companyId} (${row.name}) to completed (results already present)`);
      continue;
    }

    // Already has a fresh job enqueued (e.g. by a previous pass or the pipeline)
    // => do not stack another. Idempotency guard against duplicate recovery.
    if (await hasActiveDbJob(companyId)) continue;

    // Genuinely incomplete => bounded auto-recovery.
    const diag = getDiag(company);
    const rec = diag.reconcile || { count: 0 };
    if ((rec.count || 0) >= RECONCILE_MAX) {
      // Budget exhausted: mark failed + flag for QA. Never loops.
      if (jobId != null) {
        await db.execute(sql`UPDATE analysis_jobs SET status='failed', last_error='reconcile budget exhausted', completed_at=NOW() WHERE id=${jobId} AND status NOT IN ('completed','failed')`);
      }
      await db.execute(sql`UPDATE companies SET analysis_status='failed', updated_at=NOW() WHERE id=${companyId}`);
      await flagForQa(company, `auto-recovery exhausted after ${rec.count} attempts (no results produced)`);
      stats.exhaustedFailed++;
      stats.qaFlagged++;
      console.log(`[Reconciler] Company ${companyId} (${row.name}) FAILED + QA-flagged: reconcile budget exhausted`);
      continue;
    }

    // Resolve the stale job row first so it can't be double-counted, then re-enqueue.
    if (jobId != null) {
      await db.execute(sql`UPDATE analysis_jobs SET status='failed', last_error='superseded by reconciler recovery', completed_at=NOW() WHERE id=${jobId} AND status NOT IN ('completed','failed')`);
    }
    // Persist the incremented reconcile counter BEFORE enqueue (enqueueReexamination
    // resets analysis_status to idle but preserves discoveryDiagnostics).
    diag.reconcile = {
      count: (rec.count || 0) + 1,
      lastAt: new Date().toISOString(),
      reason: "mechanical stall: orphaned job / lost worker",
    };
    await storage.updateCompany(companyId, company.workspaceId, { discoveryDiagnostics: diag } as any);

    const enq = await storage.enqueueReexamination({
      companyId,
      companyName: company.name,
      frameworkId,
      workspaceId: company.workspaceId,
    });
    if (enq) {
      stats.recovered++;
      console.log(`[Reconciler] Auto-recovered company ${companyId} (${row.name}) -> batch ${enq.batchId} (attempt ${diag.reconcile.count}/${RECONCILE_MAX})`);
    }
  }

  // ── 1.5) Resurrect orphaned-by-restart failures (bounded).
  //       startup-cleanup.ts fails in-flight jobs with a fixed orphan signature
  //       (last_error ~ "...orphaned") and cancels their batches with
  //       ORPHAN_REJECTION_REASON. Those failures are purely mechanical, so we
  //       resurrect the most recent orphan job per company: if results already
  //       exist, sync to completed; otherwise re-enqueue (bounded per company by
  //       RESURRECT_MAX, per cycle by RESURRECT_BATCH_LIMIT, and by recency via
  //       RESURRECT_WINDOW_MIN). User-cancelled batches carry a DIFFERENT
  //       rejection_reason and are never matched. Kill switch:
  //       RESURRECT_ORPHANED_ENABLED=false.
  if (RESURRECT_ORPHANED_ENABLED) {
    const orphanFailures = await db.execute(sql`
      SELECT c.id AS company_id, c.workspace_id, c.name,
             j.id AS job_id, j.framework_id, j.status AS job_status,
             j.last_error, j.last_progress_at,
             b.rejection_reason
      FROM companies c
      JOIN analysis_jobs j ON j.company_id = c.id
      JOIN batch_runs b ON b.id = j.batch_id
      WHERE j.status = 'failed'
        AND j.last_error ILIKE '%orphaned%'
        AND b.rejection_reason = ${ORPHAN_REJECTION_REASON}
        AND COALESCE(j.last_progress_at, 'epoch') > NOW() - INTERVAL '${sql.raw(String(RESURRECT_WINDOW_MIN))} minutes'
        AND j.id = (SELECT MAX(id) FROM analysis_jobs j2 WHERE j2.company_id = c.id)
      ORDER BY j.id DESC
      LIMIT ${sql.raw(String(RESURRECT_BATCH_LIMIT))}
    `);

    const now = new Date();
    for (const row of orphanFailures.rows as any[]) {
      const companyId = Number(row.company_id);
      const frameworkId = Number(row.framework_id);
      const jobId = row.job_id != null ? Number(row.job_id) : null;

      // Pure predicate re-check (defence in depth against SQL drift): confirms
      // failed + orphan last_error + orphan rejection_reason + within window.
      const eligible = isResurrectEligible(
        {
          status: String(row.job_status),
          lastError: row.last_error != null ? String(row.last_error) : null,
          rejectionReason: row.rejection_reason != null ? String(row.rejection_reason) : null,
          lastProgressAt: row.last_progress_at ?? null,
        },
        { windowMin: RESURRECT_WINDOW_MIN },
        now,
      );
      if (!eligible) continue;

      // Skip anything still genuinely in-flight on the queue or already re-queued.
      if (live.has(companyId)) continue;
      if (await hasActiveDbJob(companyId)) continue;

      const company = await storage.getCompanyById(companyId, Number(row.workspace_id));
      if (!company) continue;

      // Results already present => this was a lost status-write; just sync.
      if (await hasMeasureScores(companyId, frameworkId)) {
        await syncCompleted(companyId, jobId);
        stats.syncedCompleted++;
        console.log(`[Reconciler] Resurrect: synced company ${companyId} (${row.name}) to completed (results already present)`);
        continue;
      }

      // Genuinely incomplete => bounded re-enqueue.
      const diag = getDiag(company);
      const res = diag.resurrect || { count: 0 };
      if ((res.count || 0) >= RESURRECT_MAX) continue; // budget exhausted; leave for §1/QA paths

      // Persist the incremented resurrect counter BEFORE enqueue
      // (enqueueReexamination preserves discoveryDiagnostics).
      diag.resurrect = {
        count: (res.count || 0) + 1,
        lastAt: new Date().toISOString(),
        reason: "resurrected orphaned-by-restart failure",
      };
      await storage.updateCompany(companyId, company.workspaceId, { discoveryDiagnostics: diag } as any);

      const enq = await storage.enqueueReexamination({
        companyId,
        companyName: company.name,
        frameworkId,
        workspaceId: company.workspaceId,
      });
      if (enq) {
        stats.resurrected++;
        console.log(`[Reconciler] Resurrected orphaned company ${companyId} (${row.name}) -> batch ${enq.batchId} (attempt ${diag.resurrect.count}/${RESURRECT_MAX})`);
      }
    }
  }

  // ── 2) Quality-zeros: AUTO-RE-EXAMINE (bounded), then QA-FLAG residuals.
  //      A company that COMPLETED but scored 0 with degraded evidence
  //      (lowEvidence + thin corpus) is a fetch-coverage artifact, not a
  //      legitimate zero. We auto-re-examine it up to AUTO_REEXAM_MAX times,
  //      reusing the SAME discoveryDiagnostics.autoReexam.count the in-pipeline
  //      gate uses (so the two mechanisms share one budget). Once the budget is
  //      exhausted we QA-flag it (and stop), so it surfaces in the worklist
  //      without ever looping. Legitimate large/clean zeros are never touched.
  // NOTE: framework_id lives on analysis_jobs, not companies. Derive it from the
  // company's most recent job so we can re-enqueue against the right framework.
  const zeros = await db.execute(sql`
    SELECT c.id, c.workspace_id, c.name, c.discovery_diagnostics,
           (SELECT j.framework_id FROM analysis_jobs j
              WHERE j.company_id = c.id
              ORDER BY j.id DESC LIMIT 1) AS framework_id
    FROM companies c
    WHERE c.analysis_status = 'completed'
      AND COALESCE(c.total_score, 0) <= 0
  `);
  for (const row of zeros.rows as any[]) {
    const companyId = Number(row.id);
    if (live.has(companyId)) continue; // a re-exam is already in flight (BullMQ)
    if (await hasActiveDbJob(companyId)) continue; // a re-exam is already enqueued (DB)
    const diag = (row.discovery_diagnostics && typeof row.discovery_diagnostics === "object") ? { ...row.discovery_diagnostics } : {};
    if (diag?.qaFlag?.flagged) continue; // already exhausted + flagged
    const fc = diag?.fetchCoverage;
    const lowEvidence = fc?.lowEvidence === true;
    if (!lowEvidence) continue; // genuine zero (large/clean corpus) — leave alone
    let corpusChars = 0;
    try { corpusChars = await storage.getCorpusCharCount(companyId); } catch { /* ignore */ }
    if (corpusChars >= QA_THIN_CHARS) continue; // large corpus => legitimate zero

    const company = await storage.getCompanyById(companyId, Number(row.workspace_id));
    if (!company) continue;

    const reexam = diag.autoReexam || { count: 0 };
    if (row.framework_id == null) {
      // No job history => cannot determine framework; flag for QA rather than guess.
      await flagForQa(company, `quality zero with no analysis_job history (cannot determine framework)`);
      stats.qaFlagged++;
      console.log(`[Reconciler] QA-flagged company ${companyId} (${row.name}): quality zero, no job history`);
      continue;
    }
    const frameworkId = Number(row.framework_id);

    // Budget exhausted => QA-flag and stop retrying.
    if ((reexam.count || 0) >= AUTO_REEXAM_MAX) {
      await flagForQa(company, `quality zero unresolved after ${reexam.count} re-exam attempt(s): lowEvidence + thin corpus (${corpusChars} chars)`);
      stats.qaFlagged++;
      console.log(`[Reconciler] QA-flagged company ${companyId} (${row.name}): quality zero unresolved after ${reexam.count} attempts (${corpusChars} chars)`);
      continue;
    }

    // Budget remaining => auto-re-examine. Record the incremented shared counter
    // BEFORE enqueue (enqueueReexamination preserves discoveryDiagnostics).
    const nextCount = (reexam.count || 0) + 1;
    diag.autoReexam = {
      count: nextCount,
      lastTriggeredAt: new Date().toISOString(),
      reason: `reconciler quality-zero: lowEvidence + thin corpus (${corpusChars} chars), `
        + `dead ${fc?.documentsDead ?? "?"}/${fc?.documentsDiscovered ?? "?"}`,
    };
    await storage.updateCompany(companyId, company.workspaceId, { discoveryDiagnostics: diag } as any);

    const enq = await storage.enqueueReexamination({
      companyId,
      companyName: company.name,
      frameworkId,
      workspaceId: company.workspaceId,
    });
    if (enq) {
      stats.recovered++;
      console.log(`[Reconciler] Auto-re-examined quality-zero company ${companyId} (${row.name}) -> batch ${enq.batchId} (attempt ${nextCount}/${AUTO_REEXAM_MAX}, ${corpusChars} chars)`);
    }
  }

  // ── 3) Close batches whose jobs are all terminal but status is still 'running'.
  const openBatches = await db.execute(sql`
    SELECT b.id, b.framework_id, b.workspace_id, b.list_id,
           COUNT(*) FILTER (WHERE j.status='completed') AS comp,
           COUNT(*) FILTER (WHERE j.status='failed') AS fail,
           COUNT(*) AS tot,
           COUNT(*) FILTER (WHERE j.status IN ('pending','claimed')) AS open_jobs
    FROM batch_runs b
    JOIN analysis_jobs j ON j.batch_id = b.id
    WHERE b.status = 'running'
    GROUP BY b.id, b.framework_id, b.workspace_id, b.list_id
    HAVING COUNT(*) FILTER (WHERE j.status IN ('pending','claimed')) = 0
  `);
  for (const row of openBatches.rows as any[]) {
    const batchId = Number(row.id);
    const comp = Number(row.comp);
    const fail = Number(row.fail);
    // Persist the reconciled counters first.
    await db.execute(sql`
      UPDATE batch_runs SET completed_jobs=${comp}, failed_jobs=${fail} WHERE id=${batchId}
    `);

    // TEST-DRIVE-ONLY divergence (mirrors worker maybeHandleBatchCompletion):
    // a framework-builder test drive with failures is auto-completed with the
    // failed companies dropped, instead of entering pending_review. Every
    // non-test-drive batch still routes to pending_review, unchanged.
    const isTestDrive = fail > 0 ? await storage.isTestDriveBatch(batchId) : false;
    if (fail > 0 && routeFailedBatch({ isTestDrive }) === "pending-review") {
      // ── Review gate (mirrors worker maybeHandleBatchCompletion option-a) ──
      // A batch with terminal failures MUST NOT be silently completed/saved.
      // Route it to pending_review and raise the same batch_review alert so the
      // dashboard surfaces it for the user to re-examine or discard.
      await storage.setBatchRunStatus(batchId, "pending_review");
      try {
        let failedList: Array<{ companyName: string }> = [];
        try { failedList = await storage.getFailedJobsForBatch(batchId) as any; } catch { /* non-fatal */ }
        const names = failedList.slice(0, 5).map(f => f.companyName).filter(Boolean);
        const more = failedList.length > names.length ? " +" + (failedList.length - names.length) + " more" : "";
        const msg =
          "Batch #" + batchId + " finished with " + fail + " failed compan" +
          (fail === 1 ? "y" : "ies") + " (" + comp + " succeeded). Review before saving to Results" +
          (names.length ? ": " + names.join(", ") + more : ".");
        await storage.setSystemAlert({ kind: "batch_review", provider: String(batchId), message: msg });
      } catch (e: any) {
        console.warn(`[Reconciler] Could not raise batch_review alert for batch ${batchId}: ${e?.message}`);
      }
      stats.batchesClosed++;
      console.log(`[Reconciler] Batch ${batchId} -> pending_review: ${comp} completed, ${fail} failed`);
      continue;
    }

    // ── Finalise + save (reuse the worker's finaliser to keep one save path).
    //    Reached when fail === 0 (normal) OR the batch is a TEST DRIVE routed
    //    here above — finalizeBatchAndSave only snapshots status='completed'
    //    jobs, so any failed test-drive companies are dropped generically by
    //    status. Dynamic import avoids a load-time circular dep. ──
    try {
      const { finalizeBatchAndSave } = await import("./worker.js");
      await finalizeBatchAndSave(batchId, Number(row.framework_id), Number(row.workspace_id), row.list_id != null ? Number(row.list_id) : undefined);
    } catch (e: any) {
      // Fallback: at least mark it completed so it doesn't spin forever.
      // Lifecycle fence: only a still-running batch may be flipped; never a
      // cancelled/superseded/terminal one.
      await db.execute(sql`UPDATE batch_runs SET status='completed', completed_at=NOW() WHERE id=${batchId} AND status='running'`);
      console.warn(`[Reconciler] finalizeBatchAndSave failed for batch ${batchId} (${e?.message}); marked completed without save`);
    }
    stats.batchesClosed++;
    console.log(`[Reconciler] Closed batch ${batchId}: ${comp} completed, ${fail} failed${fail > 0 ? " dropped (test drive)" : ""} (results saved)`);
  }

  // ── Domain auto-population sweep (FMP-only; no Serper/LLM). Resolves the blank
  //    `companies.domain` of up to DOMAIN_SWEEP_LIMIT companies so newly-added
  //    companies are populated automatically. Strictly additive and fully
  //    guarded — any failure here must never affect the reconcile outcome.
  if (DOMAIN_SWEEP_ENABLED) {
    try {
      const r = await backfillNullDomainsViaFmp({ limit: DOMAIN_SWEEP_LIMIT, concurrency: 4 });
      stats.domainsBackfilled = r.resolved;
      if (r.resolved > 0 || r.fmpNoMatch > 0 || r.errors > 0) {
        console.log(`[Reconciler] Domain sweep: resolved ${r.resolved} (cache ${r.fromCache}, fmp ${r.fromFmpLookup}) of ${r.scanned} scanned · noIsin ${r.noIsin} · fmpNoMatch ${r.fmpNoMatch} · errors ${r.errors}`);
      }
    } catch (e: any) {
      console.warn(`[Reconciler] Domain sweep skipped: ${e?.message}`);
    }
  }

  return stats;
}

// ─── Scheduler ───────────────────────────────────────────────────────────────

export function startReconciler(): void {
  if (timer) return;
  if (!RECONCILE_ENABLED) {
    console.log("[Reconciler] Disabled via RECONCILE_ENABLED=false; not scheduling any passes.");
    return;
  }
  console.log(`[Reconciler] Starting (interval=${RECONCILE_INTERVAL_MS}ms, stuckThreshold=${STUCK_THRESHOLD_MIN}min, maxAttempts=${RECONCILE_MAX}, lockKey=${RECONCILE_LOCK_KEY}, resurrect=${RESURRECT_ORPHANED_ENABLED ? `on(window=${RESURRECT_WINDOW_MIN}min,max=${RESURRECT_MAX},limit=${RESURRECT_BATCH_LIMIT})` : "off"})`);
  const tick = async () => {
    if (running) return; // never overlap passes within THIS replica
    running = true;
    try {
      const s = await reconcileOnce();
      if (s.skipped) return; // another replica is the leader for this tick
      const total = s.syncedCompleted + s.recovered + s.resurrected + s.exhaustedFailed + s.qaFlagged + s.batchesClosed;
      if (total > 0) {
        console.log(`[Reconciler] pass done: synced=${s.syncedCompleted} recovered=${s.recovered} resurrected=${s.resurrected} exhausted=${s.exhaustedFailed} qaFlagged=${s.qaFlagged} batchesClosed=${s.batchesClosed}`);
      }
      // Rolling-window OpenRouter fallback-rate alert. Only the leader replica
      // reaches here (s.skipped already returned). Non-fatal: alerting must never
      // break a reconcile pass.
      try {
        const r = await checkOpenRouterFallbackRate();
        if (r.fired) {
          console.warn(`[Reconciler] OpenRouter fallback-rate alert raised: ${r.openrouter}/${r.total} (${(r.share * 100).toFixed(1)}%) in last ${r.windowMinutes}min`);
        }
      } catch (e: any) {
        console.error(`[Reconciler] openrouter fallback-rate check error (non-fatal): ${e?.message}`);
      }
      // Daily DeepSeek low-balance check (self-throttles to once/day internally).
      // DeepSeek has no auto-recharge, so a draining balance must surface before it
      // hits zero. Non-fatal: alerting must never break a reconcile pass.
      try {
        const b = await checkDeepSeekBalanceDaily();
        if (b.fired) {
          console.warn(`[Reconciler] DeepSeek low-balance alert raised (balance=${b.usdBalance ?? "unknown"} USD, available=${b.isAvailable})`);
        }
      } catch (e: any) {
        console.error(`[Reconciler] deepseek balance check error (non-fatal): ${e?.message}`);
      }
    } catch (e: any) {
      console.error(`[Reconciler] pass error (non-fatal): ${e?.message}`);
    } finally {
      running = false;
    }
  };
  // First pass after a short delay so the worker finishes booting. The advisory
  // lock ensures only one replica actually executes even if all fire at once.
  timer = setInterval(() => { void tick(); }, RECONCILE_INTERVAL_MS);
  firstPassTimer = setTimeout(() => { firstPassTimer = null; void tick(); }, 30_000);
}

export function stopReconciler(): void {
  if (timer) { clearInterval(timer); timer = null; }
  // The 30s first-pass timer was previously left pending: it kept the event loop
  // alive and, if it fired after resources were closed, ran a pass against an
  // ended pool. Clear it too so stopReconciler() fully stops the reconciler.
  if (firstPassTimer) { clearTimeout(firstPassTimer); firstPassTimer = null; }
}
