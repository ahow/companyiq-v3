import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import pg from "pg";
import * as schema from "../shared/schema.js";
import { instrumentedQuery, isPoolInstrumented, registerPoolForDiagnostics } from "./lib/pg-diag.js";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is required");
}

// PG pool size is environment-driven so we can scale worker replicas safely.
// Railway Postgres has max_connections=100; with N worker replicas the total
// pool demand is N * PG_POOL_MAX (plus the app service). Keep N*PG_POOL_MAX
// comfortably under ~90. e.g. 8 replicas * 10 = 80. Each replica only runs
// WORKER_CONCURRENCY jobs at a time, so 10 connections/replica is ample.
const PG_POOL_MAX_CONFIGURED = parseInt(process.env.PG_POOL_MAX || "20", 10);
// Worker isolation (docs/worker-isolation/DESIGN.md §7): when per-job child
// processes are enabled, the replica's PG_POOL_MAX budget is PARTITIONED, not
// grown — the worker parent keeps a small reserve for the control plane
// (claim, heartbeat, reaper, status writes) and each job child is forked with
// PG_POOL_MAX = floor((PG_POOL_MAX − reserve) / WORKER_CONCURRENCY). The
// replica-wide total therefore never exceeds the configured PG_POOL_MAX.
// CIQ_PROCESS_ROLE is set by server/lib/process-role.ts (worker entrypoint only).
export const PG_PARENT_RESERVE = Math.max(1, parseInt(process.env.WORKER_ISOLATION_PARENT_PG_RESERVE || "4", 10));
const PG_POOL_MAX =
  process.env.CIQ_PROCESS_ROLE === "worker-parent" && process.env.WORKER_ISOLATION_ENABLED === "true"
    ? Math.min(PG_PARENT_RESERVE, PG_POOL_MAX_CONFIGURED)
    : PG_POOL_MAX_CONFIGURED;
// Defaults to 10000ms; can be raised per-environment via PG_CONNECTION_TIMEOUT_MS
// so callers queue through transient pool-acquisition spikes instead of failing fast.
const PG_CONNECTION_TIMEOUT_MS = parseInt(process.env.PG_CONNECTION_TIMEOUT_MS || "10000", 10);

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: PG_POOL_MAX,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: PG_CONNECTION_TIMEOUT_MS,
});

// ─── Transient connection-acquisition retry ──────────────────────────────────
// ROOT CAUSE (batches 1244/1245 — the dominant per-company failure was
// "Connection terminated due to connection timeout", 5 of 7 failures in 1245):
// during peak scoring a single company fans out ~100 discrete drizzle queries
// (36 measures × primary/fallback/arbiter, plus document reads). With
// WORKER_CONCURRENCY jobs doing this simultaneously the burst of concurrent
// connection checkouts exceeds the pool (max = PG_POOL_MAX) and the overflow
// waiters exhaust connectionTimeoutMillis (PG_CONNECTION_TIMEOUT_MS = 30s)
// before a slot frees. The pool then rejects with an acquisition timeout and the
// WHOLE job fails — discarding 20+ min of already-completed discovery/scoring.
//
// These specific errors are raised BEFORE any SQL is sent (no connection was ever
// handed to the caller), so retrying is provably side-effect-free: the statement
// definitively did not execute, so no INSERT/UPDATE can be double-applied. We
// retry ONLY this acquisition-timeout class (never a mid-query "terminated
// unexpectedly" drop) with a short jittered backoff, giving the query burst a
// moment to drain. Throughput is unchanged — pool size and job concurrency are
// untouched; this is pure resilience that lets a run survive transient pool
// pressure instead of throwing away finished work. All regular drizzle queries
// route through pool.query (drizzle-orm/node-postgres NodePgSession), so wrapping
// it here covers the entire storage layer centrally. (db.transaction() would use
// a dedicated pool.connect() client, but the worker hot path uses none.)
const PG_QUERY_RETRIES = Math.max(1, parseInt(process.env.PG_QUERY_RETRIES || "4", 10));
const ACQUIRE_TIMEOUT_RE =
  /Connection terminated due to connection timeout|timeout exceeded when trying to connect/i;
const _rawPoolQuery = pool.query.bind(pool);
// DIAGNOSTIC-ONLY (batch-1255 §6.1): per-op checkout-wait / exec / total timing.
// instrumentedQuery mirrors pg-pool's query() lifecycle exactly; disable with
// DIAG_DB_INSTRUMENTATION=false to fall back to the raw pool.query.
registerPoolForDiagnostics("main", pool, PG_POOL_MAX);
const _diagPoolQuery = (...args: any[]): Promise<any> =>
  isPoolInstrumented("main") ? instrumentedQuery("main", args) : (_rawPoolQuery as any)(...args);
(pool as any).query = async function patchedQuery(...args: any[]): Promise<any> {
  // Callback / submittable style (last arg is a function) passes straight through
  // — those callers manage their own lifecycle and must not be auto-retried.
  if (typeof args[args.length - 1] === "function") {
    return (_rawPoolQuery as any)(...args);
  }
  let lastErr: any = null;
  for (let attempt = 1; attempt <= PG_QUERY_RETRIES; attempt++) {
    try {
      return await _diagPoolQuery(...args);
    } catch (err: any) {
      lastErr = err;
      if (attempt < PG_QUERY_RETRIES && ACQUIRE_TIMEOUT_RE.test(String(err?.message || err))) {
        const backoff = 400 * attempt + Math.floor(Math.random() * 400);
        console.warn(
          `[DB] connection-acquisition timeout (attempt ${attempt}/${PG_QUERY_RETRIES}) — retrying in ${backoff}ms`,
        );
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
};

export const db = drizzle(pool, { schema });

/**
 * Close the main PG pool (graceful shutdown / integration-test teardown). Ends
 * every idle client so the pool's sockets stop keeping the event loop alive, and
 * drops it from the diagnostics registry first so the sampler never touches a
 * closing pool. Safe to call more than once (a second pool.end() is swallowed).
 */
export async function closeMainPool(): Promise<void> {
  try {
    const { unregisterPoolForDiagnostics } = await import("./lib/pg-diag.js");
    unregisterPoolForDiagnostics("main");
  } catch { /* diagnostics optional */ }
  try { await pool.end(); } catch { /* already ended */ }
}

/**
 * Auto-create tables on startup if they don't exist.
 * DDL matches shared/schema.ts exactly.
 */
export async function initializeDatabase(): Promise<void> {
  console.log("[DB] Initializing database tables...");

  try {
    // ─── Users ──────────────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);

    // ─── Workspaces ─────────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS workspaces (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL DEFAULT '',
        owner_id INTEGER NOT NULL REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS slug TEXT NOT NULL DEFAULT ''`);

    // ─── Workspace Members ──────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS workspace_members (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        role TEXT DEFAULT 'member' NOT NULL,
        joined_at TIMESTAMP DEFAULT NOW() NOT NULL,
        UNIQUE(workspace_id, user_id)
      )
    `);

    // ─── Frameworks ─────────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS frameworks (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        name TEXT NOT NULL,
        topic_description TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        is_active BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);

    // Add framework discovery configuration columns
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS is_shared BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS trusted_source_ids JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS search_templates JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS negative_keywords JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS negative_domains JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS known_disclosure_urls JSONB`);

    // Sprint 10 v2 framework-level fields (PR #2). All optional / nullable so legacy
    // v1 frameworks continue to score exactly as before. Only v2-builder frameworks
    // populate these; analyzer reads them if present, falls back to legacy behaviour
    // if null. See docs/framework-creation-design-v2.md.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS builder_version TEXT NOT NULL DEFAULT 'v1'`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS topic_term TEXT`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS topic_synonyms JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS scoring_persona TEXT`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS adjacent_topics JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS anchor_frameworks JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS sensitivity_preference TEXT`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS sub_area_structure JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS pushback_record JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS residual_warnings JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS test_drive_summary JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS test_drive_warnings JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS production_ready BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS rules_active JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS intake_artefact JSONB`);
    // W1 (Frozen-corpus dev workflow): locks a framework to a batch's corpus snapshot for deterministic rubric iteration.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS frozen_corpus JSONB`);
    // W8 (Variance harness): latest per-framework variance report (flip rate / score stddev / corpus-size variance).
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS variance_report JSONB`);
    // F1 (FRAMEWORK_LINEAGE_FREEZE): stable lineage id carried across /v2/import
    // re-imports. Nullable/additive — existing rows read NULL (freeze key falls
    // back to framework id, i.e. unchanged behaviour). Only consumed when the
    // FRAMEWORK_LINEAGE_FREEZE flag is ON.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS framework_lineage_id INTEGER`);

    // Generic per-framework scoring-capability map (Record<string, boolean>). Lets a
    // framework opt into individual scoring capabilities as DATA (e.g.
    // { physicalHazardTermRequired: true }) instead of a global env on/off. Read at
    // scoring time by scoring-fix-flags.ts. Nullable/additive — existing rows read
    // NULL and every capability falls back to its global env override (unchanged).
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS scoring_flags JSONB`);
    // FW25 Track A — scoring-correctness config (all nullable/additive; absent ⇒ fail-open).
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS required_for_tracks JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS per_company_doc_cap INTEGER`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS recency_window_years INTEGER`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS subsidiary_domains JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS related_listed_companies JSONB`);
    // WS1 (2026-11): bidirectional entity-relationship columns (parent/subsidiary),
    // additive + nullable ⇒ undeclared frameworks fail open (gate inert).
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS parent_entities JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS subsidiary_entities JSONB`);

    // ─── Framework Measures ─────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS framework_measures (
        id SERIAL PRIMARY KEY,
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        measure_id TEXT NOT NULL,
        category TEXT NOT NULL,
        category_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        definition TEXT,
        scoring_guidance TEXT,
        evidence_keywords JSONB,
        display_order INTEGER NOT NULL DEFAULT 0
      )
    `);
    // v3e (Section 3+5): per-measure required source types (topic-agnostic gating).
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS required_source_types JSONB`);

    // Sprint 10 v2 per-measure fields. All optional. Analyzer reads them if
    // present; falls back to current I76 behaviour when null.
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS primary_assessment_target TEXT`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS substantive_definition TEXT`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS what_constitutes_evidence TEXT`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS what_does_not_constitute_evidence TEXT`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS fallback_yes_criterion TEXT`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS positive_examples JSONB`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS negative_examples JSONB`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS coverage_whitelist JSONB`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS c1_achievement_guidance JSONB`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS min_quote_context_chars INTEGER`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS expected_yes_rate DOUBLE PRECISION`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS disclosure_vehicles JSONB`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS r3_1_exception_metrics BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS r3_1_exception_coverage BOOLEAN NOT NULL DEFAULT false`);
    // Sprint 10 (Feature 2): SOFT annotation for a measure that gave the same
    // verdict to every scored company. Set by an accepted non-discriminating
    // proposal to surface the measure for redefine/retire review. Additive and
    // non-destructive — the measure is never deleted or disabled. Default false.
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS flagged_non_discriminating BOOLEAN NOT NULL DEFAULT false`);
    // Calibrated per-measure majority-vote sample count (k), written by test-drive
    // calibration from empirical flip-proneness. NULL = uncalibrated. Generalised.
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS verdict_stability_k INTEGER`);

    // Framework Builder v2 edit-audit (observability). `updated_at` is nullable
    // and set on every measure write going forward; pre-audit rows deliberately
    // stay NULL rather than being backfilled with a misleading now(), so a NULL
    // means "never edited through the audited apply loop".
    await db.execute(sql`ALTER TABLE framework_measures ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`);

    // ─── Measure Edits (append-only edit-audit log) ─────────────────────────
    // One row per attempted field change in the /v2/improvement/apply loop.
    // `applied=true` rows carry before/after; `applied=false` rows carry a
    // skip_reason so silently-skipped accepts (e.g. an LLM batch returning no
    // updates) leave a durable, per-measure trace. Purely additive; the apply
    // flow never depends on this table existing (audit writes are defensive).
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS measure_edits (
        id BIGSERIAL PRIMARY KEY,
        workspace_id INTEGER,
        framework_id INTEGER NOT NULL,
        list_id INTEGER,
        measure_id TEXT NOT NULL,
        field TEXT NOT NULL,
        op TEXT,
        before_value TEXT,
        after_value TEXT,
        source TEXT NOT NULL,
        applied BOOLEAN NOT NULL,
        skip_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS measure_edits_framework_idx ON measure_edits(framework_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS measure_edits_measure_idx ON measure_edits(measure_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS measure_edits_created_idx ON measure_edits(created_at DESC)`);

    // ─── Framework v2 async jobs ─────────────────────────────────────────────
    // Sprint 10 P4 fix: /v2/draft LLM call runs ~4 minutes, exceeding mobile
    // browser socket timeouts. We now dispatch as an async job and let the
    // client poll. Each row is one draft attempt.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS framework_v2_jobs (
        id TEXT PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        intake JSONB NOT NULL,
        provider_name TEXT,
        result JSONB,
        error_message TEXT,
        error_stack TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS framework_v2_jobs_workspace_idx ON framework_v2_jobs(workspace_id, created_at DESC)`);
    // [fb2-telemetry] Diagnostic-first sidecar. A per-run JSON blob capturing the
    // skeleton phase, every per-category/per-batch/per-attempt LLM call (provider,
    // in/out tokens, finishReason, truncation, measures requested vs returned,
    // elapsed ms, semaphore-wait ms, error) and a run summary — persisted here so
    // it survives Railway's short log-retention window and can be queried after a
    // live draft to root-cause category under-production. Purely additive.
    await db.execute(sql`ALTER TABLE framework_v2_jobs ADD COLUMN IF NOT EXISTS telemetry JSONB`);

    // ─── Framework v2 poll telemetry sidecar ─────────────────────────────────
    // [fb2-poll-telemetry] Diagnostic-first, queryable record of the CLIENT's
    // draft/refine poll loop. The drafting UI polls /v2/draft/status every ~5s; a
    // stuck-spinner report is otherwise invisible server-side because the poll
    // loop lives entirely in the browser. Each row captures one poll (or terminal
    // event): the server-reported status, elapsed ms since the client started the
    // job, and an outcome marker (polling | succeeded | failed | soft_threshold |
    // lost_contact | 404). workspace_id/user_id are scoped from the authenticated
    // context server-side (never trusted from the client). Purely additive.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS framework_v2_poll_telemetry (
        id SERIAL PRIMARY KEY,
        job_id TEXT NOT NULL,
        workspace_id INTEGER NOT NULL,
        user_id INTEGER,
        flow TEXT,
        poll_status TEXT,
        elapsed_ms BIGINT,
        outcome TEXT,
        detail JSONB,
        client_ts TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS framework_v2_poll_telemetry_job_idx ON framework_v2_poll_telemetry(job_id, created_at DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS framework_v2_poll_telemetry_ws_idx ON framework_v2_poll_telemetry(workspace_id, created_at DESC)`);

    // ─── Company Lists ──────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS company_lists (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        name TEXT NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);

    await db.execute(sql`ALTER TABLE company_lists ADD COLUMN IF NOT EXISTS is_shared BOOLEAN NOT NULL DEFAULT false`);

    // Framework Creation v2 test-drive labels: {companyId:number, isKnownDiscloser:boolean}[]
    // Populated at /v2/test-drive/run and consumed by /v2/test-drive/results to
    // compute the discrimination robustness criterion (signal vs edge Yes-rate gap).
    await db.execute(sql`ALTER TABLE company_lists ADD COLUMN IF NOT EXISTS test_drive_labels JSONB`);

    // Framework Creation v2 draft state: cross-session resumable client state.
    // Shape: { stage: string, testDriveListId?: number, testDriveListName?: string,
    //          lastUpdated: ISO-string }. Populated by /v2/state/save; consumed by
    // /v2/state/load. Lets a user (or teammate) resume a v2 draft from any browser.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS v2_state JSONB`);

    // Framework Creation v2 iteration history. Every time the user re-runs the
    // test-drive against the same list, we snapshot the batch's per-measure scores
    // AND the computed robustness scorecard so the improvement panel can show the
    // trend across iterations. Storage grows linearly with iteration count —
    // acceptable at test-drive scale (50 companies × 20-40 measures per batch).
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS framework_v2_iterations (
        id SERIAL PRIMARY KEY,
        framework_id INTEGER NOT NULL REFERENCES frameworks(id) ON DELETE CASCADE,
        list_id INTEGER NOT NULL,
        batch_id INTEGER,
        iteration_number INTEGER NOT NULL,
        scored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        per_company JSONB NOT NULL,          -- [{companyId, companyName, yesCount, noCount, partialCount, yesRate}]
        per_measure JSONB NOT NULL,          -- {measureId: {yesCount, verdictsByCompany: {companyId: verdict}}}
        robustness JSONB,                    -- from computeRobustnessCriteria()
        rootCauses JSONB,                    -- from diagnoseRootCauses()
        UNIQUE (framework_id, list_id, iteration_number)
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_v2_iter_fw_list ON framework_v2_iterations(framework_id, list_id, iteration_number)`);

    // Framework Creation v2 mined framework-level candidate cache. Memoizes the
    // (expensive, LLM-backed) corpus mining for framework-level improvement
    // proposals per (framework, list, batch). Cached pools are re-filtered against
    // the framework's CURRENT registered lists on every read, so a stale cache can
    // only ever over-list candidates that are then filtered out — never mutate a
    // framework row. Keyed on the batch so a fresh scoring run mines afresh.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS framework_v2_mined_candidates (
        id SERIAL PRIMARY KEY,
        framework_id INTEGER NOT NULL,
        list_id INTEGER NOT NULL,
        batch_id INTEGER NOT NULL,
        mined JSONB NOT NULL,                -- {terminology:[{term,companyCount}], adjacentPhrases:[], anchorNames:[]}
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (framework_id, list_id, batch_id)
      )
    `);

    // Framework Creation v2 truth-check findings. One row per (framework, company, measure)
    // representing the independent Perplexity truth check. Multiple runs replace the
    // prior row so the DB always has the LATEST truth-check for a given cell.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS framework_v2_truth_findings (
        id SERIAL PRIMARY KEY,
        framework_id INTEGER NOT NULL REFERENCES frameworks(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL,
        measure_id TEXT NOT NULL,
        verdict TEXT NOT NULL,
        confidence TEXT NOT NULL,
        reasoning TEXT,
        quotes JSONB,
        sources JSONB,
        provider TEXT,
        model_id TEXT,
        checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (framework_id, company_id, measure_id)
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_v2_truth_fw ON framework_v2_truth_findings(framework_id, measure_id)`);

    // ─── Companies ──────────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS companies (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        name TEXT NOT NULL,
        isin TEXT,
        domain TEXT,
        sector TEXT,
        country TEXT,
        ticker TEXT,
        pinned_documents JSONB,
        analysis_status TEXT NOT NULL DEFAULT 'idle',
        total_score REAL,
        measures_met_count INTEGER,
        measures_total_count INTEGER,
        summary TEXT,
        discovery_diagnostics JSONB,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);

    // ─── Company List Members ───────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS company_list_members (
        id SERIAL PRIMARY KEY,
        list_id INTEGER NOT NULL REFERENCES company_lists(id),
        company_id INTEGER NOT NULL REFERENCES companies(id)
      )
    `);

    // ─── Documents ──────────────────────────────────────────────────────────
    // ─── Document Content (Deduplicated) ──────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS document_content (
        id SERIAL PRIMARY KEY,
        url_hash TEXT NOT NULL UNIQUE,
        url TEXT NOT NULL,
        content TEXT NOT NULL,
        content_length INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS documents (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        url TEXT NOT NULL,
        title TEXT,
        type TEXT NOT NULL DEFAULT 'html',
        gate_verdict TEXT,
        gate_reason TEXT,
        fetch_status TEXT NOT NULL DEFAULT 'pending',
        fetch_failures INTEGER NOT NULL DEFAULT 0,
        content_id INTEGER REFERENCES document_content(id),
        content TEXT,
        extraction_state TEXT,
        fetched_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        UNIQUE(company_id, url)
      )
    `);
    // Migration: add content_id column if documents table already exists
    await db.execute(sql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS content_id INTEGER REFERENCES document_content(id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS documents_content_id_idx ON documents(content_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS dc_url_hash_idx ON document_content(url_hash)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS dc_url_idx ON document_content(url)`);

    // ─── Measure Scores ─────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS measure_scores (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        measure_id TEXT NOT NULL,
        category TEXT NOT NULL,
        category_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        definition TEXT,
        score REAL NOT NULL DEFAULT 0,
        coverage TEXT,
        confidence TEXT NOT NULL DEFAULT 'Low',
        evidence_summary TEXT,
        quotes JSONB,
        verdict TEXT NOT NULL DEFAULT 'No',
        verdict_nuance TEXT,
        abstained BOOLEAN NOT NULL DEFAULT false,
        evidence_fingerprint TEXT,
        display_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    // v3e (Section 3 + 4): abstain flag + evidence fingerprint (idempotent migration).
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS abstained BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS evidence_fingerprint TEXT`);

    // ─── Reliability Runs ────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS reliability_runs (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        test_cycle_id TEXT NOT NULL,
        run_key TEXT NOT NULL UNIQUE,
        commit_sha TEXT NOT NULL,
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        list_id INTEGER REFERENCES company_lists(id),
        battery_label TEXT NOT NULL,
        deployment_fingerprint JSONB NOT NULL,
        lifecycle_state TEXT NOT NULL DEFAULT 'created',
        acceptance_state TEXT NOT NULL DEFAULT 'pending',
        diagnostic_run BOOLEAN NOT NULL DEFAULT FALSE,
        artifact_id TEXT,
        rejection_reason TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        started_at TIMESTAMP,
        last_heartbeat_at TIMESTAMP,
        last_progress_at TIMESTAMP,
        terminal_at TIMESTAMP
      )
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS reliability_runs_run_key_idx ON reliability_runs(run_key)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS reliability_runs_cycle_idx ON reliability_runs(workspace_id, test_cycle_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS reliability_runs_lifecycle_idx ON reliability_runs(workspace_id, lifecycle_state)`);

    // ─── Batch Runs ─────────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS batch_runs (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        list_id INTEGER REFERENCES company_lists(id),
        status TEXT NOT NULL DEFAULT 'running',
        total_jobs INTEGER NOT NULL DEFAULT 0,
        completed_jobs INTEGER NOT NULL DEFAULT 0,
        failed_jobs INTEGER NOT NULL DEFAULT 0,
        started_at TIMESTAMP DEFAULT NOW() NOT NULL,
        completed_at TIMESTAMP
      )
    `);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS reliability_run_id INTEGER REFERENCES reliability_runs(id)`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS run_key TEXT`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS test_cycle_id TEXT`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS battery_label TEXT`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS deployment_fingerprint JSONB`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMP`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS last_progress_at TIMESTAMP`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS terminal_at TIMESTAMP`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS acceptance_state TEXT NOT NULL DEFAULT 'pending'`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS artifact_id TEXT`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);
    // Spend guard (pre-flight approval gate): estimates persisted when a batch is
    // held in status='awaiting_approval'. status is free-text TEXT (no enum), so
    // the new 'awaiting_approval' value needs no type change. Idempotent.
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS estimated_companies INTEGER`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS estimated_cost_usd NUMERIC`);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS batch_runs_run_key_idx ON batch_runs(run_key) WHERE run_key IS NOT NULL`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS batch_runs_reliability_run_idx ON batch_runs(reliability_run_id)`);

    // ─── Analysis Jobs ──────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS analysis_jobs (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        batch_id INTEGER NOT NULL REFERENCES batch_runs(id),
        company_id INTEGER NOT NULL REFERENCES companies(id),
        company_name TEXT NOT NULL,
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        status TEXT NOT NULL DEFAULT 'pending',
        worker_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        claimed_at TIMESTAMP,
        completed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS last_progress_at TIMESTAMP DEFAULT NOW()`);
    await db.execute(sql`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS progress_detail JSONB`);
    // Lifecycle ownership identity (lifecycle-fence.ts ownerPredicate): a fresh
    // UUID minted by every claimJob and NEVER reset (requeueFailedJobsForBatch
    // resets `attempts`, which therefore cannot be the identity on its own).
    // Additive + nullable, no default: metadata-only ALTER, old code ignores it.
    await db.execute(sql`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS attempt_token UUID`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS analysis_jobs_progress_idx ON analysis_jobs(batch_id, last_progress_at)`);
    // Quarantine duplicate job rows from historical race windows before enforcing
    // one company job per batch. Rows are retained with an explicit reason.
    await db.execute(sql`
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY batch_id, company_id ORDER BY id ASC) AS rn
        FROM analysis_jobs
      )
      UPDATE analysis_jobs j SET
        status = 'failed',
        last_error = COALESCE(j.last_error, 'superseded duplicate analysis job'),
        completed_at = COALESCE(j.completed_at, NOW()),
        last_progress_at = NOW()
      FROM ranked r
      WHERE j.id = r.id AND r.rn > 1 AND j.status NOT IN ('failed')
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS analysis_jobs_batch_company_idx ON analysis_jobs(batch_id, company_id)`);

    // ─── Reliability Status Traces ───────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS reliability_status_traces (
        id SERIAL PRIMARY KEY,
        run_id INTEGER NOT NULL REFERENCES reliability_runs(id),
        batch_id INTEGER REFERENCES batch_runs(id),
        polled_at TIMESTAMP DEFAULT NOW() NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 0,
        pending INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        oldest_active_job_age_ms INTEGER,
        last_progress_at TIMESTAMP,
        classification TEXT NOT NULL DEFAULT 'active',
        job_progress JSONB
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS reliability_status_traces_run_poll_idx ON reliability_status_traces(run_id, polled_at)`);

    // ─── Reliability Audit Events ────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS reliability_audit_events (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        run_id INTEGER REFERENCES reliability_runs(id),
        batch_id INTEGER REFERENCES batch_runs(id),
        artifact_id TEXT,
        event_type TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT,
        reason TEXT NOT NULL,
        metadata JSONB,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS reliability_audit_workspace_event_idx ON reliability_audit_events(workspace_id, event_type)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS reliability_audit_run_event_idx ON reliability_audit_events(run_id, created_at)`);
    await db.execute(sql`
      INSERT INTO reliability_audit_events (workspace_id, run_id, batch_id, artifact_id, event_type, reason, metadata)
      SELECT b.workspace_id, b.reliability_run_id, b.id, b.run_key, 'rejection', 'historical duplicate analysis job quarantined', '{"source":"startup_migration"}'::jsonb
      FROM analysis_jobs j
      JOIN batch_runs b ON b.id = j.batch_id
      WHERE j.last_error = 'superseded duplicate analysis job'
        AND NOT EXISTS (
          SELECT 1 FROM reliability_audit_events e
          WHERE e.batch_id = j.batch_id AND e.artifact_id = b.run_key AND e.reason = 'historical duplicate analysis job quarantined'
        )
    `);

    // ─── Summary Cache ──────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS summary_cache (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        document_hash TEXT NOT NULL,
        summary TEXT NOT NULL,
        summarizer_model TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        UNIQUE(company_id, document_hash)
      )
    `);

    // ─── Terminology Cache ──────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS terminology_cache (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id),
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        terms JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        UNIQUE(company_id, framework_id)
      )
    `);

    // ─── Trusted Sources ────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS trusted_sources (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        name TEXT NOT NULL,
        domain TEXT NOT NULL,
        description TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`ALTER TABLE trusted_sources ADD COLUMN IF NOT EXISTS description TEXT`);
    await db.execute(sql`ALTER TABLE trusted_sources ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true`);

    // ─── Workspace Settings ─────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS workspace_settings (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        UNIQUE(workspace_id, key)
      )
    `);

    // ─── Processing Errors ──────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS processing_errors (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER REFERENCES workspaces(id),
        company_id INTEGER,
        company_name TEXT,
        stage TEXT,
        error TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);

    // ─── System Alerts ────────────────────────────────────────────────────────
    // Cross-process, cross-replica alert state (e.g. API credit exhaustion).
    // One active row per `kind` is the convention; `active=false` rows are kept
    // for history. Read by the dashboard via /batch/status to render a banner.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS system_alerts (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL,
        provider TEXT,
        message TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS idx_system_alerts_active ON system_alerts(kind, active)
    `);

    // ─── Analysis Results Snapshots ─────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS analysis_results (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        batch_id INTEGER NOT NULL REFERENCES batch_runs(id),
        framework_id INTEGER NOT NULL REFERENCES frameworks(id),
        framework_name TEXT NOT NULL,
        list_name TEXT,
        results_data JSONB NOT NULL,
        companies_count INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS list_name TEXT`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS average_score INTEGER`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS share_token TEXT`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS run_id INTEGER REFERENCES reliability_runs(id)`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS run_key TEXT`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS deployment_fingerprint JSONB`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS acceptance_state TEXT NOT NULL DEFAULT 'pending'`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS immutable_snapshot BOOLEAN NOT NULL DEFAULT TRUE`);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS analysis_results_workspace_run_idx ON analysis_results(workspace_id, run_key) WHERE run_key IS NOT NULL`);

    // Per-company detail rows for an analysis_results snapshot. The parent
    // analysis_results.results_data column holds only a SLIM per-company summary
    // (the light fields the SQL projections read directly). The heavy full
    // per-company object (measureScores, publicationRecords, etc.) is gzipped and
    // stored one row per company here, so a snapshot is NEVER serialised as one
    // giant jsonb value or one giant JS string. Legacy snapshots (no rows here)
    // keep the full array in results_data and continue to work unchanged.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS analysis_result_companies (
        id SERIAL PRIMARY KEY,
        result_id INTEGER NOT NULL REFERENCES analysis_results(id) ON DELETE CASCADE,
        company_id INTEGER,
        seq INTEGER,
        detail_gz BYTEA NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_arc_result_id ON analysis_result_companies(result_id)`);

    // ─── Durable Gate Reports ────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS gate_reports (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        test_cycle_id TEXT NOT NULL,
        deployment_fingerprint JSONB NOT NULL,
        source_run_keys JSONB NOT NULL,
        report_data JSONB NOT NULL,
        report_markdown TEXT NOT NULL,
        schema_version TEXT NOT NULL DEFAULT '1',
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL,
        UNIQUE(workspace_id, test_cycle_id)
      )
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS gate_reports_cycle_idx ON gate_reports(workspace_id, test_cycle_id)`);

    // ─── Indexes ────────────────────────────────────────────────────────────
    await db.execute(sql`CREATE INDEX IF NOT EXISTS companies_workspace_idx ON companies(workspace_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS companies_status_idx ON companies(workspace_id, analysis_status)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS lists_workspace_idx ON company_lists(workspace_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS measures_framework_idx ON framework_measures(framework_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS documents_company_idx ON documents(company_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS scores_company_framework_idx ON measure_scores(company_id, framework_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS batch_workspace_idx ON batch_runs(workspace_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS batch_status_idx ON batch_runs(status)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS jobs_status_idx ON analysis_jobs(status)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS jobs_batch_idx ON analysis_jobs(batch_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS jobs_workspace_idx ON analysis_jobs(workspace_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS frameworks_workspace_idx ON frameworks(workspace_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS trusted_workspace_idx ON trusted_sources(workspace_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS results_workspace_idx ON analysis_results(workspace_id)`);

    // ─── Excluded Sources ────────────────────────────────────────────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS excluded_sources (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        domain TEXT NOT NULL,
        reason TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS excluded_workspace_idx ON excluded_sources(workspace_id)`);

    // ─── Platform Sources (GLOBAL — shared multi-tenant hosts) ───────────────
    // workspace_id is nullable (global rows use NULL). domain is globally unique.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS platform_sources (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER REFERENCES workspaces(id),
        domain TEXT NOT NULL,
        reason TEXT,
        auto_detected BOOLEAN NOT NULL DEFAULT false,
        company_count INTEGER,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS platform_domain_idx ON platform_sources(domain)`);
    await db.execute(sql`ALTER TABLE platform_sources ADD COLUMN IF NOT EXISTS suppressed BOOLEAN NOT NULL DEFAULT false`);

    // Seed well-known shared/multi-tenant hosts (idempotent).
    const seedPlatformHosts: { domain: string; reason: string }[] = [
      { domain: "q4cdn.com", reason: "Shared investor-relations CDN (hosts many issuers)" },
      { domain: "q4web.com", reason: "Shared investor-relations platform" },
      { domain: "q4inc.com", reason: "Shared investor-relations platform" },
      { domain: "s3.amazonaws.com", reason: "Shared object storage (multi-tenant)" },
      { domain: "cloudfront.net", reason: "Shared CDN (multi-tenant)" },
      { domain: "sharepoint.com", reason: "Shared document hosting (multi-tenant)" },
      { domain: "substack.com", reason: "Third-party blog platform (multi-author)" },
      { domain: "blogspot.com", reason: "Third-party blog platform (multi-author)" },
      { domain: "wordpress.com", reason: "Third-party blog platform (multi-author)" },
      { domain: "medium.com", reason: "Third-party blog platform (multi-author)" },
      { domain: "seekingalpha.com", reason: "Third-party financial aggregator (covers many companies)" },
      { domain: "marketscreener.com", reason: "Third-party financial aggregator (covers many companies)" },
      { domain: "financialreports.eu", reason: "Third-party filing aggregator (covers many companies)" },
    ];
    for (const p of seedPlatformHosts) {
      await db.execute(sql`
        INSERT INTO platform_sources (workspace_id, domain, reason, auto_detected, is_active)
        VALUES (NULL, ${p.domain}, ${p.reason}, false, true)
        ON CONFLICT (domain) DO NOTHING
      `);
    }

    // ─── Domain Policies (Workspace-Scoped, framework-agnostic) ──────────────
    // Human-in-the-loop provenance overrides. Additive, backward-compatible:
    // an empty table reproduces pre-feature behaviour exactly. See
    // shared/schema.ts `domainPolicies` for the column semantics.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS domain_policies (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
        registrable_domain TEXT NOT NULL,
        decision TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'issuer_if_identity',
        note TEXT,
        decided_by TEXT,
        decided_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS domain_policies_workspace_domain_idx ON domain_policies(workspace_id, registrable_domain)`);

    // ─── Review Fix Columns (Aug 2026) ─────────────────────────────────
    // Fix 5: Methodology versioning on measure_scores
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS model_id TEXT`);
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS prompt_hash TEXT`);
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS pipeline_version TEXT`);
    // Change C/D: rationale↔score consistency flags (design-time re-adjudication).
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS rationale_score_inconsistent BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS inconsistency_reason TEXT`);
    // DIAGNOSTIC-ONLY score-write provenance (batch-1255 §6.2): nullable, no
    // index/constraint; populated at insert time, never read by scoring logic.
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS attempt_id UUID`);
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS batch_id INTEGER`);
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS needs_readjudication BOOLEAN NOT NULL DEFAULT false`);
    // WS-B (P1 per-decision traceability): immutable per-decision audit record.
    await db.execute(sql`ALTER TABLE measure_scores ADD COLUMN IF NOT EXISTS decision_trace JSONB`);
    // Fix 6: First-party vs third-party evidence tagging
    await db.execute(sql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS source_type TEXT`);
    // Share lifecycle: opt-in public sharing + expiry
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS share_expires_at TIMESTAMP`);
    // Off-peak scheduling: flag batches to only run during DeepSeek off-peak hours
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS off_peak_only BOOLEAN NOT NULL DEFAULT false`);
    // Score-only mode: skip fetch phase, score from stored corpus (reproducibility fix)
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS score_only BOOLEAN NOT NULL DEFAULT false`);
    // Snapshot persistence: track whether the results snapshot was saved successfully
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS snapshot_saved BOOLEAN NOT NULL DEFAULT false`);
    // Backfill: mark historical batches that already have snapshots in analysis_results
    await db.execute(sql`
      UPDATE batch_runs SET snapshot_saved = TRUE
      WHERE status = 'completed' AND snapshot_saved = FALSE
        AND id IN (SELECT DISTINCT (results_data->>'batchId')::int FROM analysis_results WHERE results_data->>'batchId' IS NOT NULL)
    `);
    // snapshot_rows: how many analysis_results rows the finalise actually wrote.
    //   NULL  = finalise has not run yet (pending) — the DEFAULT, distinct from 0;
    //   0     = finalise ran but there was nothing to save (every job failed /
    //           zero-scored terminal batch) — a LEGITIMATE state, NOT a failure;
    //   >0    = that many rows were written.
    // This keeps snapshot_saved meaning "finalise ran" (so an empty terminal batch
    // is NOT retried forever by getCompletedBatchesMissingSnapshot and the
    // recoverable/clearable banners can clear) while still exposing "did any row
    // get written?" via a dedicated column instead of corrupting snapshot_saved.
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS snapshot_rows INTEGER`);
    // Backfill: for batches already marked snapshot_saved, record their real
    // analysis_results count (idempotent — only fills rows still NULL), mirroring
    // the snapshot_saved backfill above. Uses the FK batch_id column directly.
    await db.execute(sql`
      UPDATE batch_runs b SET snapshot_rows = (
        SELECT COUNT(*)::int FROM analysis_results ar WHERE ar.batch_id = b.id
      )
      WHERE b.snapshot_saved = TRUE AND b.snapshot_rows IS NULL
    `);
    // Dead-fetch diagnosis fix 1: record failure reason on documents
    await db.execute(sql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS failure_reason TEXT`);
    await db.execute(sql`ALTER TABLE documents ALTER COLUMN failure_reason SET DEFAULT 'unspecified'`);
    // WP02/A1 (additive): extraction completeness of a successfully-fetched doc.
    // Nullable; never read by scoring/analyzer — research-state accounting only,
    // so adding/populating it cannot change any verdict or score. Legacy rows
    // stay NULL (completeness-unknown), treated conservatively (never a gap).
    await db.execute(sql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS extraction_state TEXT`);

    // FMP transcript lane (§3.5, additive): per-turn speaker attribution for
    // earnings_transcript documents (speaker/title/role/kept per turn). Nullable
    // JSONB; null for all non-transcript documents; never read by scoring/analyzer
    // (audit-only), so adding it cannot change any verdict or score.
    await db.execute(sql`ALTER TABLE documents ADD COLUMN IF NOT EXISTS transcript_attribution JSONB`);

    // Corpus snapshot: freeze the evidence set per batch for reproducibility
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS batch_corpus (
        batch_id INTEGER NOT NULL,
        company_id INTEGER NOT NULL,
        document_id INTEGER NOT NULL,
        PRIMARY KEY (batch_id, company_id, document_id)
      )
    `);

    // P1.1/P1.2 — framework-scoped immutable frozen-corpus snapshot. Unlike
    // batch_corpus (keyed per BATCH) this is keyed per (company_id, framework_id):
    // the evidence set is frozen on the FIRST successful assessment of that pair
    // and reused byte-for-byte on every later run of the same pair, so run-to-run
    // swings caused by a drifting document set disappear. Gated by
    // CORPUS_FRAMEWORK_SCOPED_SNAPSHOT (see scoring-fix-flags.ts).
    //
    // OOM-SAFE BY DESIGN: this table only REFERENCES content by document_id and
    // stores lightweight provenance fields (url, a content identity hash, gate
    // metadata). It NEVER duplicates document body text — readers load bodies
    // lazily from document_content by id, capped (see getAcceptedDocContentMap).
    // A prior 502 OOM came from loading full bodies for 1700+ companies at once;
    // this snapshot deliberately avoids that.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS frozen_corpus_snapshot (
        company_id INTEGER NOT NULL,
        framework_id INTEGER NOT NULL,
        document_id INTEGER NOT NULL,
        url TEXT,
        content_hash TEXT,
        gate_verdict TEXT,
        source_type TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        PRIMARY KEY (company_id, framework_id, document_id)
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS frozen_corpus_snapshot_pair_idx ON frozen_corpus_snapshot(company_id, framework_id)`);


    // P2d: Framework-declared required document types and data patterns
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS required_doc_types JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS data_patterns JSONB`);

    // B8: Topic-branched data-seed migrations REMOVED (Instruction 35 commit).
    // These fields are now populated by the framework-builder route on framework
    // creation, derived from the framework's own measures/evidenceKeywords.
    // Existing production rows (fw3/fw8/fw AI) retain their values because the
    // seeds only fired when the field was NULL, and they've already run.
    // See server/routes/framework-builder.ts for the replacement derivation logic.

    // Instruction 21a: Add legacyQueryTemplates and multiDocumentQueryTemplates columns
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS legacy_query_templates JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS multi_document_query_templates JSONB`);

    // B5: Auto-populate legacy_query_templates and multi_document_query_templates
    // from each framework's evidenceKeywords (generalised, no topic branches).
    // Frameworks that already have templates populated are not overwritten.
    await db.execute(sql`
      UPDATE frameworks f SET legacy_query_templates = (
        SELECT jsonb_agg(DISTINCT '"{company}" ' || elem || ' {currentYear} OR {lastYear}')
        FROM (
          SELECT DISTINCT jsonb_array_elements_text(m.evidence_keywords) AS elem
          FROM framework_measures m
          WHERE m.framework_id = f.id AND m.evidence_keywords IS NOT NULL
            AND jsonb_array_length(m.evidence_keywords) > 0
          LIMIT 8
        ) sub
      )
      WHERE (f.legacy_query_templates IS NULL OR jsonb_array_length(f.legacy_query_templates) = 0)
    `);

    // Fix B: Add prior_best_score column for below-prior-best diagnostics
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS prior_best_score INTEGER`);

    // 40-0: OpenFIGI canonical-name resolution fields
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS figi_name TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS figi_ticker TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS figi_resolved_at TIMESTAMPTZ`);
    // 42-A: Pipeline version tags for cache invalidation
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS figi_pipeline_version TEXT`);
    // 40-D: Evidence-gated related domains
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS auto_pinned_by_framework JSONB`); // FW25 Track A FIX 2
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS related_domains JSONB`);
    // 40-E: Manual override for cross-brand domain siblings
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS related_domains_manual JSONB`);
    // 42-A: Pipeline version for related domains cache
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS related_domains_pipeline_version TEXT`);

    // I55: FMP-based authoritative issuer profile (website + rich metadata).
    // Nullable — present only when FMP has a match for the company's ISIN.
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_symbol TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_company_name TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_website TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_description TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_country TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_industry TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_sector TEXT`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_resolved_at TIMESTAMPTZ`);
    await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS fmp_pipeline_version TEXT`);

    // 42-G: Explicitly null out pipeline version on existing rows so the new
    // cache-check treats them as needing re-derivation. Idempotent.
    await db.execute(sql`
      UPDATE companies SET
        figi_pipeline_version = NULL,
        related_domains_pipeline_version = NULL
      WHERE figi_pipeline_version IS NULL OR related_domains_pipeline_version IS NULL
    `);

    // Instruction 31: Add authoritative_registries and authoritative_filing_types columns
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS authoritative_registries JSONB`);
    // B1: Add scoring_examples and anti_inference_rules columns
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS scoring_examples JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS anti_inference_rules JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS authoritative_filing_types JSONB`);

    // Fix F: per-framework document priority URL patterns (jsonb array of regex
    // substrings). Used by the PDF-candidate recovery ordering in pipeline.ts to
    // promote a framework's highest-value dedicated disclosures (e.g. biodiversity
    // statement, water statement, SDG/TNFD report) into a tier above the general
    // ESG/sustainability tier, so they are attempted within the bounded budget.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS document_priority_url_patterns JSONB`);

    // Fix F / tier-1 generalisation: seed fw5 (nature & biodiversity) document priority
    // URL patterns. These short substrings match URL path segments for the framework's
    // highest-value dedicated disclosures (e.g. /biodiversityStatement_e.pdf,
    // /Water_Statement_e.pdf, /2023-SDGReport-e.pdf, tcfd/tnfd reports, and the broader
    // sustainability/ESG/CSR report families).
    //
    // The list was broadened when the hardcoded tier-1 ESG regex was removed from
    // pipeline.ts (that regex — sustainab|biodivers|nature|esg|/csr|climate|environment|
    // water|tcfd|tnfd — used to provide a second ordering tier for ALL frameworks, which
    // silently deprioritised documents for non-ESG frameworks). Topical prioritisation is
    // now entirely per-framework via documentPriorityUrlPatterns (tier-0). To preserve
    // fw5's recovery ordering after tier-1's removal, its patterns now include the full
    // set the tier-1 regex previously supplied, unioned with the biodiversity-specific
    // markers.
    //
    // Upgrade-safe: applies when unset OR when the row has not yet been broadened (i.e.
    // does not contain "sustainab"). Idempotent thereafter, and never clobbers a value a
    // user has since customised to include the broad terms.
    await db.execute(sql`
      UPDATE frameworks
        SET document_priority_url_patterns = '["biodivers","nature","sustainab","esg","/csr","climate","environment","water","sdg","tnfd","tcfd"]'::jsonb
      WHERE id = 5
        AND (
          document_priority_url_patterns IS NULL
          OR NOT (document_priority_url_patterns @> '["sustainab"]'::jsonb)
        )
    `);


    // B7 repair: fix corrupted authoritativeFilingTypes patterns containing literal
    // backspace characters (0x08) where \b word boundaries were intended.
    // Idempotent: only rows whose JSONB-cast-to-text contains the two-char sequence
    // `\b` are updated. This condition alone scopes to affected rows (only fw3 patterns
    // used \b word boundaries), so no topic branch is needed.
    await db.execute(sql`
      UPDATE frameworks SET
        authoritative_filing_types = '[{"pattern":"\\\\bcdp\\\\b|tcfd|climate.?report","weight":8.0},{"pattern":"sustainab|esg\\\\b|csr\\\\b|responsibility","weight":6.0}]'::jsonb
      WHERE authoritative_filing_types::text LIKE '%\\b%'
    `);

    // 41-C: Add withdrawal_patterns column
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS withdrawal_patterns JSONB DEFAULT '{"queries": [], "documentRegex": []}'::jsonb`);

    // Approach 2 (corpus-recall): curated DF-validated corpus-selection query vocabulary.
    // Additive/backward-compatible: default '[]' so existing rows and the analyzer behave
    // unchanged when no curated terms have been generated yet.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS retrieval_query_terms JSONB DEFAULT '[]'::jsonb`);

    // Framework-completeness validator report (Part B). Additive/nullable jsonb.
    // Written at finalisation and by the /audit-completeness endpoint; records per
    // required field whether it was present / derived / LLM-filled / justified-empty
    // / MISSING. Backward-compatible: existing rows read NULL and behave unchanged.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS completeness_report JSONB`);

    // Synonym-adjudication gate (Option 3). Additive/nullable jsonb columns.
    // synonym_adjudications records the operator's per-term decisions (removed/
    // kept) about suspect topicSynonyms so the lexicon-hygiene advisory
    // terminates instead of recurring; synonym_gate_report holds the last gate
    // run. Backward-compatible: existing rows read NULL and behave unchanged.
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS synonym_adjudications JSONB`);
    await db.execute(sql`ALTER TABLE frameworks ADD COLUMN IF NOT EXISTS synonym_gate_report JSONB`);

    // 41-C: Seed fw3 (climate) withdrawal patterns
    await db.execute(sql`
      UPDATE frameworks SET withdrawal_patterns = '{
        "queries": [
          "\\"\{companyName\}\\" withdraws climate target OR drops net zero OR leaves NZBA",
          "\\"\{companyName\}\\" scraps financed emissions target OR abandons climate goal",
          "\\"\{companyName\}\\" removes coal policy OR drops fossil fuel exclusion"
        ],
        "documentRegex": [
          "(?:withdrew|exited|left) (?:the )?(?:Net.?Zero|NZBA|SBTi|Climate Action)",
          "(?:removed|deleted) .{0,30}(?:coal|fossil|climate|net.?zero) .{0,30}(?:policy|commitment|target)"
        ]
      }'::jsonb
      WHERE id = 3 AND (withdrawal_patterns IS NULL OR withdrawal_patterns->>'queries' = '[]')
    `);

    // 41-C: Seed fw8 (modern slavery) withdrawal patterns
    await db.execute(sql`
      UPDATE frameworks SET withdrawal_patterns = '{
        "queries": [
          "\\"\{companyName\}\\" withdraws modern slavery statement OR discontinues supplier code",
          "\\"\{companyName\}\\" exits Ethical Trading Initiative OR leaves ETI"
        ],
        "documentRegex": [
          "(?:withdrew|discontinued) (?:the )?(?:modern slavery|human trafficking) statement",
          "(?:no longer) .{0,30}(?:supplier code|due diligence|human rights)"
        ]
      }'::jsonb
      WHERE id = 8 AND (withdrawal_patterns IS NULL OR withdrawal_patterns->>'queries' = '[]')
    `);

    // ─── Corpus Replay Provenance (G4 stability fix) ──────────────────
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS source_batch_id INTEGER REFERENCES batch_runs(id)`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS corpus_replay_provenance JSONB`);

    // ─── Provider Failure Events (quota-resilience layer) ──────────────
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS provider_failure_events (
        id SERIAL PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        failure_class TEXT NOT NULL,
        http_status INTEGER,
        error_message TEXT,
        job_id INTEGER REFERENCES analysis_jobs(id),
        batch_id INTEGER REFERENCES batch_runs(id),
        measure_id TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS idx_provider_failure_events_class
      ON provider_failure_events(failure_class, created_at DESC)
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS idx_provider_failure_events_batch
      ON provider_failure_events(batch_id, provider)
    `);
    // ─── Cascade failure recording (BRANCH A) ──────────────────────────
    // Additive, backward-compatible columns so a cascade stage failure
    // (primary/secondary grader OR tie-breaker arbiter) can be persisted as a
    // first-class per-cell record. All NULLABLE — a failure without full
    // context still records cleanly. Never drop/rename existing columns.
    await db.execute(sql`ALTER TABLE provider_failure_events ADD COLUMN IF NOT EXISTS company_id INTEGER`);
    await db.execute(sql`ALTER TABLE provider_failure_events ADD COLUMN IF NOT EXISTS framework_id INTEGER`);
    await db.execute(sql`ALTER TABLE provider_failure_events ADD COLUMN IF NOT EXISTS stage TEXT`);
    await db.execute(sql`ALTER TABLE provider_failure_events ADD COLUMN IF NOT EXISTS run_tag TEXT`);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS idx_provider_failure_events_cell
      ON provider_failure_events(company_id, framework_id, measure_id)
    `);
    // Add metadata column to system_alerts for structured pause state
    await db.execute(sql`ALTER TABLE system_alerts ADD COLUMN IF NOT EXISTS metadata JSONB`);

    // ─── LLM Usage Events (token + cost logging) ───────────────────────
    // One row per LLM call. Attribution columns are all NULLABLE so a call made
    // without full context still logs cleanly. Cost columns are NULLABLE too
    // (unknown model → cost null, tokens still recorded).
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS llm_usage_events (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER,
        batch_id INTEGER,
        company_id INTEGER,
        framework_id INTEGER,
        model TEXT,
        provider TEXT,
        call_type TEXT,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        input_cost_usd NUMERIC,
        output_cost_usd NUMERIC,
        total_cost_usd NUMERIC,
        created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL
      )
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS idx_llm_usage_events_batch ON llm_usage_events(batch_id)
    `);
    await db.execute(sql`
      CREATE INDEX IF NOT EXISTS idx_llm_usage_events_company ON llm_usage_events(company_id)
    `);
    // Optional, nullable experiment tag so EXPERIMENT spend (e.g. the retrieval
    // paired-comparison harness) is distinguishable from production scoring spend.
    // NULL for all normal runs; populated only when LLM_USAGE_TAG is set.
    await db.execute(sql`ALTER TABLE llm_usage_events ADD COLUMN IF NOT EXISTS run_tag TEXT`);

    // ─── WP13-A: per-call cost attribution ─────────────────────────────
    // One row per PAID call (LLM completion, search provider fetch, paid
    // browser/proxy fetch). Every row is self-describing: it carries its own
    // stable request_id, full attribution ids, provider/model, tokens, retry
    // count, cost split and an emit timestamp — so rows join by their OWN
    // identifiers/timestamp, never by log-arrival order. All attribution
    // columns are NULLABLE (a call made without full context still logs).
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS paid_call_events (
        id SERIAL PRIMARY KEY,
        request_id TEXT NOT NULL,
        call_kind TEXT NOT NULL,
        workspace_id INTEGER,
        batch_id INTEGER,
        job_id INTEGER,
        company_id INTEGER,
        framework_id INTEGER,
        measure_id TEXT,
        role TEXT,
        stage TEXT,
        provider TEXT,
        model TEXT,
        endpoint TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        retry_count INTEGER NOT NULL DEFAULT 0,
        input_cost_usd NUMERIC,
        output_cost_usd NUMERIC,
        total_cost_usd NUMERIC,
        emit_ts TIMESTAMPTZ NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_paid_call_events_job ON paid_call_events(job_id, emit_ts)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_paid_call_events_batch ON paid_call_events(batch_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_paid_call_events_request ON paid_call_events(request_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_paid_call_events_measure ON paid_call_events(framework_id, measure_id)`);
    // Optional, nullable experiment tag (see llm_usage_events.run_tag). NULL for
    // all normal runs; populated only when LLM_USAGE_TAG is set.
    await db.execute(sql`ALTER TABLE paid_call_events ADD COLUMN IF NOT EXISTS run_tag TEXT`);

    // ─── WP10: per-stage wall-clock profiler ───────────────────────────
    // One row per pipeline stage of a finished attempt-timer, PLUS one
    // attempt-total row (stage = '*'). Read after a batch run to attribute
    // wall-clock per job and per stage. Pure telemetry; no behaviour change.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS stage_profile_events (
        id SERIAL PRIMARY KEY,
        workspace_id INTEGER,
        batch_id INTEGER,
        job_id INTEGER,
        attempt_id TEXT,
        attempt_n INTEGER,
        company_id INTEGER,
        framework_id INTEGER,
        timer_kind TEXT NOT NULL,
        timer_label TEXT NOT NULL,
        outcome TEXT NOT NULL,
        stage TEXT NOT NULL,
        done INTEGER,
        errors INTEGER,
        pending INTEGER,
        busy_sum_ms INTEGER,
        union_wall_ms INTEGER,
        attempt_wall_ms INTEGER,
        tracked_wall_ms INTEGER,
        started_at TIMESTAMPTZ NOT NULL,
        emit_ts TIMESTAMPTZ NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_stage_profile_events_batch_stage ON stage_profile_events(batch_id, stage)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_stage_profile_events_job ON stage_profile_events(job_id, attempt_id)`);

    // ─── WP08: immutable replay / dependency-aware run manifest ─────────
    // One row per finalized run. manifest (jsonb) links framework/measure
    // hashes, entity/as-of scope, source content/version hashes, extraction/
    // translation versions, retrieval/tokenizer settings, prompts, provider/
    // model params and the code/runtime tree hash. run_mode separates a
    // fixed-corpus REPLAY from a FRESH-research run. manifest_hash is stable
    // across identical runs (it excludes wall-clock), so re-emission dedups
    // via UNIQUE(run_id).
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS run_manifests (
        id SERIAL PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        batch_id INTEGER,
        workspace_id INTEGER,
        framework_id INTEGER,
        run_mode TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        manifest JSONB NOT NULL,
        reproducibility_limits JSONB,
        emit_ts TIMESTAMPTZ NOT NULL
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_run_manifests_batch ON run_manifests(batch_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_run_manifests_hash ON run_manifests(manifest_hash)`);

    // F2 (VERDICT_CACHE_DURABLE): durable backing store for the analyzer's
    // in-memory verdictCache. Keyed on (company_id, measure_id, evidence_hash,
    // prompt_hash) — the same fingerprint as the in-memory key — so a verdict
    // computed in a prior run is reused on replay instead of re-calling the model.
    // Only read/written when the VERDICT_CACHE_DURABLE flag is ON; with it OFF this
    // table is never touched and the in-memory Map behaves exactly as today.
    // Idempotent: CREATE TABLE IF NOT EXISTS + ON CONFLICT upsert at write time.
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS verdict_cache (
        company_id INTEGER NOT NULL,
        measure_id TEXT NOT NULL,
        evidence_hash TEXT NOT NULL,
        prompt_hash TEXT NOT NULL,
        verdict JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (company_id, measure_id, evidence_hash, prompt_hash)
      )
    `);

    // ─── Seed Default Settings for All Workspaces ──────────────────────
    await seedDefaultSettings();

    console.log("[DB] All tables created successfully");
  } catch (error) {
    console.error("[DB] Migration error:", error);
    throw error;
  }
}

/**
 * Seed default ensemble scoring settings and trusted sources for all workspaces.
 * Uses INSERT ... ON CONFLICT DO NOTHING so it's idempotent.
 */
async function seedDefaultSettings(): Promise<void> {
  // Get all workspace IDs
  const workspaces = await db.execute(sql`SELECT id FROM workspaces`);
  if (!workspaces.rows || workspaces.rows.length === 0) return;

  const defaultSettings: Record<string, string> = {
    ensemble_scoring: "true",
    ensemble_iterations: "3",
    pipeline_llm_1: "deepseek",
    pipeline_llm_2: "claude",
    pipeline_llm_3: "gemini",
    scoring_provider: "deepseek",
    use_bm25_retrieval: "true",
    terminology_discovery_enabled: "true",
    scoring_mode: "binary",
    search_depth: "20",
    discovery_query_variants: "3",
    auto_pin_sources: "true",
  };

  const defaultTrustedSources = [
    // Generic filing repositories (relevant to ALL frameworks)
    { name: "US SEC", domain: "sec.gov", description: "US SEC filings - 10-K, DEF14A, proxy statements" },
    { name: "UK Companies House", domain: "find-and-update.company-information.service.gov.uk", description: "UK annual reports and accounts" },
    // AI Governance & Technology
    { name: "NIST", domain: "nist.gov", description: "NIST AI Risk Management Framework and standards" },
    { name: "OECD AI", domain: "oecd.ai", description: "OECD AI Policy Observatory - principles, country policies, company commitments" },
    { name: "Partnership on AI", domain: "partnershiponai.org", description: "Multi-stakeholder AI governance research and guidelines" },
    { name: "Responsible AI Institute", domain: "responsibleai.org", description: "Responsible AI certifications and assessments" },
    { name: "Evident AI Index", domain: "evidentinsights.com", description: "AI maturity benchmarking for financial institutions" },
    { name: "World Economic Forum", domain: "weforum.org", description: "AI governance frameworks and corporate pledges" },
    { name: "EU AI Act", domain: "artificialintelligenceact.eu", description: "EU AI Act compliance and high-risk AI systems registry" },
    // Climate & Emissions
    { name: "CDP", domain: "cdp.net", description: "CDP climate, water, and forest disclosures" },
    { name: "SBTi", domain: "sciencebasedtargets.org", description: "Science-based emissions reduction targets" },
    { name: "TCFD Hub", domain: "tcfdhub.org", description: "TCFD-aligned climate disclosures" },
    { name: "UNEP FI", domain: "unepfi.org", description: "Net Zero Banking Alliance materials" },
    { name: "Banking on Climate Chaos", domain: "bankingonclimatechaos.org", description: "Banks' fossil fuel financing activities" },
    { name: "Coal Policy Tool", domain: "coalpolicytool.org", description: "Banks' coal financing policies" },
    { name: "Oil & Gas Policy Tracker", domain: "oilgaspolicytracker.org", description: "Banks' oil and gas financing policies" },
    { name: "Net Zero Asset Managers", domain: "netzeroassetmanagers.org", description: "Asset managers' net-zero progress" },
    // ESG & Sustainability (broad)
    { name: "GRI", domain: "globalreporting.org", description: "GRI sustainability reporting standards" },
    { name: "UN Global Compact", domain: "unglobalcompact.org", description: "UN Global Compact sustainability commitments" },
    { name: "PRI", domain: "unpri.org", description: "Principles for Responsible Investment signatory reports" },
    // Human Rights & Social
    { name: "Modern Slavery Registry", domain: "modernslaveryregistry.org", description: "UK Modern Slavery Act statements" },
    { name: "Business & Human Rights", domain: "business-humanrights.org", description: "Corporate human rights tracking" },
  ];

  for (const row of workspaces.rows as any[]) {
    const workspaceId = row.id;

    // Seed settings (only if not already set)
    for (const [key, value] of Object.entries(defaultSettings)) {
      await db.execute(sql`
        INSERT INTO workspace_settings (workspace_id, key, value)
        VALUES (${workspaceId}, ${key}, ${value})
        ON CONFLICT (workspace_id, key) DO NOTHING
      `);
    }

    // Seed trusted sources (only if workspace has none)
    const existingSources = await db.execute(
      sql`SELECT COUNT(*) as cnt FROM trusted_sources WHERE workspace_id = ${workspaceId}`
    );
    const count = parseInt((existingSources.rows[0] as any).cnt || "0");
    if (count === 0) {
      for (const source of defaultTrustedSources) {
        await db.execute(sql`
          INSERT INTO trusted_sources (workspace_id, name, domain, description, is_active)
          VALUES (${workspaceId}, ${source.name}, ${source.domain}, ${source.description}, true)
        `);
      }
      console.log(`[DB] Seeded ${defaultTrustedSources.length} trusted sources for workspace ${workspaceId}`);
    }
  }

  console.log("[DB] Default settings seeded for all workspaces");
}
