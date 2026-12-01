/**
 * Migration: discovery diagnostics persistence (per-run, per-company discovery
 * provenance + per-URL fetch outcome).
 *
 * WHY THIS EXISTS
 * ---------------
 * A large batch (2270) failed because the FETCH stage collapsed (178k searches
 * vs 5,775 fetches; 74 pipeline timeouts) and 565 companies silently produced
 * empty corpora that were backfilled to not_assessed. The failure was INVISIBLE
 * because:
 *   (a) provider_failure_events exists but is EMPTY — provider/fetch failures are
 *       never written, and
 *   (b) there was NO persisted discovery provenance — nothing recorded which URLs
 *       were discovered for a company and whether each fetch succeeded or failed.
 * So a dead fetch was indistinguishable from "never discovered".
 *
 * This table makes discovery + fetch outcomes durable per run and per company:
 * the discovered candidate URLs and, for each, whether it was discovered only,
 * fetched OK, or failed (with reason / http status / proxy error where available),
 * plus summary counts (urls_discovered, urls_fetched_ok, urls_failed). A run whose
 * fetch stage collapses now leaves a visible row (many discovered, few fetched_ok,
 * many failed) instead of a silent empty corpus.
 *
 * SCOPE / SAFETY
 * --------------
 *   - CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS only. No data is
 *     modified. IDEMPOTENT: safe to run any number of times.
 *   - Additive: no existing table/column is touched.
 *   - company_id / batch_id / job_id / framework_id are kept as plain integers
 *     (no FKs): diagnostics must never fail to insert because a referenced row was
 *     cleaned, and must never block the referenced rows from being deleted.
 *
 * This migration is NOT run against prod by the author. It runs on the user's
 * merge + deploy, like the other server migrations:
 *   DATABASE_URL=... node --import tsx server/migrations/20261201_discovery_diagnostics.ts
 */
import { sql } from "drizzle-orm";
import { db, pool } from "../db.js";

export async function applyDiscoveryDiagnostics(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS discovery_diagnostics (
      id SERIAL PRIMARY KEY,
      batch_id INTEGER,
      job_id INTEGER,
      company_id INTEGER NOT NULL,
      framework_id INTEGER,
      run_tag TEXT,
      urls_discovered INTEGER NOT NULL DEFAULT 0,
      urls_fetched_ok INTEGER NOT NULL DEFAULT 0,
      urls_failed INTEGER NOT NULL DEFAULT 0,
      candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMP DEFAULT NOW() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_discovery_diagnostics_batch
    ON discovery_diagnostics(batch_id, company_id)
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS idx_discovery_diagnostics_company
    ON discovery_diagnostics(company_id, created_at DESC)
  `);
}

// Run standalone: `node --import tsx server/migrations/20261201_discovery_diagnostics.ts`
if (import.meta.url === `file://${process.argv[1]}`) {
  applyDiscoveryDiagnostics()
    .then(() => {
      console.log(
        "[migration 20261201_discovery_diagnostics] discovery_diagnostics table + indexes ensured (idempotent)"
      );
    })
    .catch((err) => {
      console.error("[migration 20261201_discovery_diagnostics] FAILED:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}
