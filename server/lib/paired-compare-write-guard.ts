/**
 * paired-compare-write-guard.ts — hard DB write-guard for the score-only
 * retrieval paired-comparison harness (server/scripts/retrieval_paired_compare.ts).
 *
 * The harness must be read-only with respect to the live scoring result surface.
 * This guard inspects EVERY SQL statement that flows through the main PG pool and
 * THROWS (aborting the run) if any INSERT / UPDATE / DELETE / UPSERT targets one
 * of the protected result/verdict tables:
 *
 *     measure_scores · verdict_cache · analysis_results ·
 *     analysis_result_companies · batch_runs
 *
 * SELECTs against those tables are fine (the harness reads them). Writes to the
 * cost/usage LEDGER (llm_usage_events, paid_call_events) are explicitly allowed —
 * that is accounting, not scores — and in any case those writers use their own
 * separate pools, so they never reach this guard. The guard fails LOUDLY (throws
 * with the offending table + statement) rather than warning, so an accidental
 * write can never silently mutate production.
 *
 * `assertSqlAllowed` is a pure function (no DB needed) so it is unit-testable with
 * plain statement strings. `installWriteGuard` wraps a node-postgres Pool's
 * `query` method with it.
 */

/** Tables whose rows the harness must NEVER write. */
export const FORBIDDEN_WRITE_TABLES = [
  "measure_scores",
  "verdict_cache",
  "analysis_results",
  "analysis_result_companies",
  "batch_runs",
] as const;

/** Ledger tables whose writes are explicitly allowed (accounting, not scores). */
export const ALLOWED_LEDGER_TABLES = [
  "llm_usage_events",
  "paid_call_events",
  "stage_profile_events",
] as const;

/** Extract the SQL text from whatever node-postgres / drizzle hands to pool.query.
 *  drizzle passes a `{ text, values }` config object; some callers pass a string. */
export function extractSqlText(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object") {
    const t = (arg as { text?: unknown }).text;
    if (typeof t === "string") return t;
  }
  return "";
}

/** Normalise a statement for keyword/table inspection: strip -- and block
 *  comments, collapse whitespace, lowercase. */
function normalize(sqlText: string): string {
  return sqlText
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** True when the statement is a row-mutating write (INSERT/UPSERT/UPDATE/DELETE/
 *  TRUNCATE). A leading CTE (`with … as (…)`) that ends in a write is caught by
 *  the per-table targeting check below, so keyword detection stays simple. */
function isWriteStatement(norm: string): boolean {
  return /\b(insert\s+into|update|delete\s+from|truncate)\b/.test(norm);
}

/** Return the forbidden table a write statement targets, or null. Matches
 *  `insert into [schema.]tbl`, `update [schema.]tbl`, `delete from [schema.]tbl`,
 *  `truncate [table] [schema.]tbl`, tolerating optional double-quotes and an
 *  optional schema qualifier. */
export function forbiddenTargetOf(sqlText: string): string | null {
  const norm = normalize(sqlText);
  if (!isWriteStatement(norm)) return null;
  for (const tbl of FORBIDDEN_WRITE_TABLES) {
    // optional schema prefix (e.g. public.) and optional quotes around the name
    const t = `(?:"?[a-z_][a-z0-9_]*"?\\s*\\.\\s*)?"?${tbl}"?`;
    const re = new RegExp(
      `\\b(?:insert\\s+into|update|delete\\s+from|truncate(?:\\s+table)?)\\s+${t}\\b`,
    );
    if (re.test(norm)) return tbl;
  }
  return null;
}

/** Throw if the statement is a forbidden write; no-op otherwise (SELECTs and
 *  ledger/other writes pass). Pure — safe to call without a DB. */
export function assertSqlAllowed(sqlText: string): void {
  const target = forbiddenTargetOf(sqlText);
  if (target) {
    const snippet = sqlText.replace(/\s+/g, " ").trim().slice(0, 300);
    throw new Error(
      `[paired-compare write-guard] BLOCKED write to protected table "${target}". ` +
        `The retrieval paired-comparison harness is SELECT-only on scoring tables ` +
        `(ledger writes excepted). Offending statement: ${snippet}`,
    );
  }
}

type QueryablePool = { query: (...args: any[]) => any };

/** Wrap a pool's `query` so every statement is guarded. Idempotent (a second
 *  install is a no-op). Returns an uninstall fn that restores the original. */
export function installWriteGuard(pool: QueryablePool): () => void {
  const anyPool = pool as any;
  if (anyPool.__pairedCompareGuardInstalled) return anyPool.__pairedCompareGuardUninstall || (() => {});
  const original = pool.query.bind(pool);
  const patched = function patchedGuardedQuery(...args: any[]): any {
    assertSqlAllowed(extractSqlText(args[0]));
    return (original as any)(...args);
  };
  anyPool.query = patched;
  anyPool.__pairedCompareGuardInstalled = true;
  const uninstall = () => {
    anyPool.query = original;
    anyPool.__pairedCompareGuardInstalled = false;
  };
  anyPool.__pairedCompareGuardUninstall = uninstall;
  return uninstall;
}
