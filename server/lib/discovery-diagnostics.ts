/**
 * Discovery diagnostics persistence.
 *
 * Records, per run and per company, which candidate URLs were discovered and the
 * outcome of each fetch (discovered-only / fetched_ok / fetch_failed, with reason
 * and http/proxy status where available), plus summary counts. This makes a
 * collapsed fetch stage VISIBLE (many discovered, few fetched_ok, many failed)
 * instead of a silent empty corpus backfilled to not_assessed.
 *
 * Gated behind PERSIST_DISCOVERY_DIAGNOSTICS, which is ON by default (mirrors the
 * LOUD_EMPTY_CORPUS convention): it is on unless explicitly set to "false". When
 * off, nothing is read or written and behaviour is exactly as before.
 *
 * The write is strictly best-effort: a diagnostics failure must never break or
 * slow the real analysis, so persistDiscoveryDiagnostics swallows every error.
 */
import { sql } from "drizzle-orm";

/** Outcome bucket for a single discovered candidate URL. */
export type CandidateOutcome = "discovered" | "fetched_ok" | "fetch_failed";

/** Per-URL discovery/fetch provenance persisted in the candidates JSONB array. */
export interface DiscoveryCandidateOutcome {
  url: string;
  title?: string | null;
  type?: string | null;
  gateVerdict?: string | null;
  outcome: CandidateOutcome;
  /** Fetch-failure reason, e.g. blocked_403 | not_found_404 | timeout | proxy error. */
  failureReason?: string | null;
  /** HTTP status when derivable (e.g. 403/404 parsed from failureReason), else null. */
  httpStatus?: number | null;
}

/** A discovered candidate as known at the end of the fetch stage. */
export interface DiscoveryDiagnosticsCandidateInput {
  url: string;
  title?: string | null;
  type?: string | null;
  gateVerdict?: string | null;
  /** The document's persisted fetch_status: "ok" | "dead" | "pending" | other. */
  fetchStatus?: string | null;
  /** The document's persisted failure_reason, if any. */
  failureReason?: string | null;
}

export interface DiscoveryDiagnosticsInput {
  companyId: number;
  batchId?: number | null;
  jobId?: number | null;
  frameworkId?: number | null;
  runTag?: string | null;
  candidates: DiscoveryDiagnosticsCandidateInput[];
}

export interface DiscoveryDiagnosticsRecord {
  companyId: number;
  batchId: number | null;
  jobId: number | null;
  frameworkId: number | null;
  runTag: string | null;
  urlsDiscovered: number;
  urlsFetchedOk: number;
  urlsFailed: number;
  candidates: DiscoveryCandidateOutcome[];
}

/**
 * Default-ON flag (on unless PERSIST_DISCOVERY_DIAGNOSTICS === "false").
 * Mirrors LOUD_EMPTY_CORPUS (`process.env.X !== "false"`).
 */
export function persistDiscoveryDiagnosticsEnabled(): boolean {
  return process.env.PERSIST_DISCOVERY_DIAGNOSTICS !== "false";
}

/** Map a persisted fetch_status to a diagnostics outcome bucket. */
export function fetchStatusToOutcome(fetchStatus?: string | null): CandidateOutcome {
  const s = (fetchStatus ?? "").toLowerCase();
  if (s === "ok") return "fetched_ok";
  if (s === "dead") return "fetch_failed";
  // pending / needs_verify / unknown / empty => discovered but not successfully fetched
  return "discovered";
}

/** Best-effort parse of an HTTP status out of a failure reason (e.g. blocked_403 -> 403). */
export function httpStatusFromReason(reason?: string | null): number | null {
  if (!reason) return null;
  const m = /(\d{3})/.exec(reason);
  if (!m) return null;
  const code = Number(m[1]);
  return code >= 100 && code <= 599 ? code : null;
}

/**
 * Pure: turn raw candidate inputs into a persistable record with summary counts.
 * No I/O, no flag check — safe to unit test directly.
 */
export function buildDiscoveryDiagnosticsRecord(
  input: DiscoveryDiagnosticsInput
): DiscoveryDiagnosticsRecord {
  const candidates: DiscoveryCandidateOutcome[] = (input.candidates ?? []).map((c) => {
    const outcome = fetchStatusToOutcome(c.fetchStatus);
    const failureReason = outcome === "fetch_failed" ? c.failureReason ?? null : c.failureReason ?? null;
    return {
      url: c.url,
      title: c.title ?? null,
      type: c.type ?? null,
      gateVerdict: c.gateVerdict ?? null,
      outcome,
      failureReason: failureReason ?? null,
      httpStatus: httpStatusFromReason(failureReason),
    };
  });
  const urlsFetchedOk = candidates.filter((c) => c.outcome === "fetched_ok").length;
  const urlsFailed = candidates.filter((c) => c.outcome === "fetch_failed").length;
  return {
    companyId: input.companyId,
    batchId: input.batchId ?? null,
    jobId: input.jobId ?? null,
    frameworkId: input.frameworkId ?? null,
    runTag: input.runTag ?? null,
    urlsDiscovered: candidates.length,
    urlsFetchedOk,
    urlsFailed,
    candidates,
  };
}

/** Minimal db surface so tests can inject a stub (and failures) without a real pool. */
export interface DiscoveryDiagnosticsDb {
  execute: (query: unknown) => Promise<unknown>;
}

/**
 * Persist one diagnostics row for a company's run. Gated by the default-on flag
 * and strictly best-effort: any error (flag logic, record build, DB) is caught
 * and logged, never thrown, so the caller's analysis is never broken or slowed.
 *
 * Returns true if a row was written, false if skipped (flag off) or swallowed.
 */
export async function persistDiscoveryDiagnostics(
  input: DiscoveryDiagnosticsInput,
  deps?: { db?: DiscoveryDiagnosticsDb }
): Promise<boolean> {
  if (!persistDiscoveryDiagnosticsEnabled()) return false;
  try {
    const rec = buildDiscoveryDiagnosticsRecord(input);
    const database =
      deps?.db ?? ((await import("../db.js")).db as unknown as DiscoveryDiagnosticsDb);
    await database.execute(sql`
      INSERT INTO discovery_diagnostics
        (batch_id, job_id, company_id, framework_id, run_tag,
         urls_discovered, urls_fetched_ok, urls_failed, candidates)
      VALUES (
        ${rec.batchId}, ${rec.jobId}, ${rec.companyId}, ${rec.frameworkId}, ${rec.runTag},
        ${rec.urlsDiscovered}, ${rec.urlsFetchedOk}, ${rec.urlsFailed},
        ${JSON.stringify(rec.candidates)}::jsonb
      )
    `);
    return true;
  } catch (err) {
    console.error(
      `[discovery-diagnostics] persist FAILED (best-effort, ignored) for company ${input?.companyId}:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}
