/**
 * Migration: spend guard (pre-flight approval gate at batch-create).
 *
 * WHY THIS EXISTS
 * ---------------
 * The last month showed the failure mode this guards against: a full
 * 2,343-company pass fired repeatedly, each worth $600–$1,500, with no
 * confirmation step. The spend guard (see ciq_rerun/item4_spend_guard_proposal.md)
 * holds any batch whose company count or projected cost crosses a configured
 * threshold in a new `awaiting_approval` state until an authorised user approves
 * it. This migration adds the durable state the guard needs on batch_runs:
 *
 *   - estimated_companies  INTEGER  — company count estimated at hold time
 *   - estimated_cost_usd   NUMERIC  — projected USD cost estimated at hold time
 *
 * The new status VALUE ('awaiting_approval') needs NO type change: batch_runs.status
 * is a free-text TEXT column (no Postgres enum), so the application simply writes
 * and reads the new value. The columns are nullable — normal (under-threshold)
 * batches leave them NULL and behave exactly as before.
 *
 * SCOPE / SAFETY
 * --------------
 *   - ALTER TABLE ADD COLUMN IF NOT EXISTS only. No existing row is modified and
 *     no existing column is touched. IDEMPOTENT: safe to run any number of times.
 *   - Purely additive and backward compatible.
 *
 * This migration is NOT run against prod by the author. It runs on the user's
 * merge + deploy, like the other server migrations:
 *   DATABASE_URL=... node --import tsx server/migrations/20261204_spend_guard.ts
 */
import { sql } from "drizzle-orm";
import { db, pool } from "../db.js";

export async function applySpendGuard(): Promise<void> {
  await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS estimated_companies INTEGER`);
  await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS estimated_cost_usd NUMERIC`);
}

// Run standalone: `node --import tsx server/migrations/20261204_spend_guard.ts`
if (import.meta.url === `file://${process.argv[1]}`) {
  applySpendGuard()
    .then(() => {
      console.log(
        "[migration 20261204_spend_guard] batch_runs.estimated_companies + estimated_cost_usd ensured (idempotent)"
      );
    })
    .catch((err) => {
      console.error("[migration 20261204_spend_guard] FAILED:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}
