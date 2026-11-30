/**
 * Regression (DB-backed) for the snapshot_saved / snapshot_rows rework
 * (supersedes the rejected strict-flag PR #72).
 *
 * Design under test:
 *   - snapshot_saved = TRUE means "finalise ran" (flipped UNCONDITIONALLY), so an
 *     empty / zero-scored terminal batch settles instead of being retried forever
 *     by getCompletedBatchesMissingSnapshot (which would crowd out its LIMIT 20)
 *     and keeping the recoverable / clearable banners stuck.
 *   - snapshot_rows (new INTEGER column) records how many analysis_results rows
 *     the finalise actually wrote: NULL = pending, 0 = legitimate "nothing to
 *     save", >0 = rows written.
 *
 * These tests exercise the REAL storage helpers against a REAL Postgres
 * (DATABASE_URL), seeding + cleaning up their own rows:
 *   - markBatchSnapshotSaved            (the finalise signal)
 *   - getCompletedBatchesMissingSnapshot (startup recovery)
 *   - getLatestClearableBatch           (the "clearable" banner)
 *
 * Run locally:
 *   DATABASE_URL=postgres://postgres@localhost:5433/ciqtest \
 *     node --import tsx --test server/lib/snapshot-rows-guard.db.test.ts
 * (In CI this runs automatically — the gate sets DATABASE_URL to a loopback DB.
 *  Without DATABASE_URL it SKIPs cleanly, which is the expected local outcome.)
 */
import pg from "pg";

process.exitCode = 1; // premature exit must not look like success
let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`); }
}

const DB = process.env.DATABASE_URL;
if (!DB) { console.log("SKIP: DATABASE_URL not set"); process.exit(0); }
const u = new URL(DB);
if (!["127.0.0.1", "localhost", "::1"].includes(u.hostname)) {
  console.error(`REFUSING: ${u.hostname} is not a loopback test database`);
  process.exit(2);
}

async function main() {
  const { db, pool } = await import("../db.js");
  const { sql } = await import("drizzle-orm");
  const { markBatchSnapshotSaved, getCompletedBatchesMissingSnapshot, getLatestClearableBatch } =
    await import("../storage.js");

  const tag = `snaprows-${Date.now()}`;
  const ids = {
    user: 0,
    wsA: 0, wsB: 0, wsC: 0,
    fw: 0,
    coA: 0, coB1: 0, coB2: 0, coB3: 0,
    batchA: 0, batchB: 0, batchC: 0,
  };

  const one = async (q: any) => (await db.execute(q)).rows[0] as any;
  const snapCols = async (batchId: number) =>
    one(sql`SELECT snapshot_saved, snapshot_rows FROM batch_runs WHERE id = ${batchId}`);

  try {
    // ─── Ensure the raw columns these helpers read/write exist ────────────────
    // snapshot_saved / snapshot_rows / test_drive_labels are NOT in the Drizzle
    // schema (raw columns added by server/db.ts migration-on-boot), so a bare
    // `drizzle-kit push` does not create them. Add them defensively here, exactly
    // as db.ts does, mirroring the attempt_token pattern in lifecycle-fence.db.test.ts.
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS snapshot_saved BOOLEAN NOT NULL DEFAULT false`);
    await db.execute(sql`ALTER TABLE batch_runs ADD COLUMN IF NOT EXISTS snapshot_rows INTEGER`);
    await db.execute(sql`ALTER TABLE company_lists ADD COLUMN IF NOT EXISTS test_drive_labels JSONB`);

    // ─── Seed base rows ──────────────────────────────────────────────────────
    ids.user = (await one(sql`INSERT INTO users(email,password_hash,name) VALUES(${`${tag}@test.local`},'x','t') RETURNING id`)).id;
    // Dedicated workspace PER test so a workspace-scoped scan (getLatestClearableBatch)
    // sees only that test's rows and nothing interferes.
    ids.wsA = (await one(sql`INSERT INTO workspaces(name,slug,owner_id) VALUES(${`${tag}-A`},${`${tag}-A`},${ids.user}) RETURNING id`)).id;
    ids.wsB = (await one(sql`INSERT INTO workspaces(name,slug,owner_id) VALUES(${`${tag}-B`},${`${tag}-B`},${ids.user}) RETURNING id`)).id;
    ids.wsC = (await one(sql`INSERT INTO workspaces(name,slug,owner_id) VALUES(${`${tag}-C`},${`${tag}-C`},${ids.user}) RETURNING id`)).id;
    // One framework (in wsA; shared so getFrameworkById can read it from any ws).
    ids.fw = (await one(sql`INSERT INTO frameworks(workspace_id,name,is_active,is_shared) VALUES(${ids.wsA},${`${tag}-fw`},true,true) RETURNING id`)).id;

    // ─────────────────────────────────────────────────────────────────────────
    // (a) An EMPTY completed batch is NOT picked up by startup recovery.
    //     Seed a completed batch, total_jobs > 1, ZERO analysis_results rows.
    //     After markBatchSnapshotSaved: snapshot_saved=TRUE, snapshot_rows=0, and
    //     getCompletedBatchesMissingSnapshot() must NOT include it.
    // ─────────────────────────────────────────────────────────────────────────
    ids.batchA = (await one(sql`
      INSERT INTO batch_runs(workspace_id,framework_id,status,total_jobs,snapshot_saved)
      VALUES(${ids.wsA},${ids.fw},'completed',2,false) RETURNING id`)).id;
    // Sanity: before finalise it WOULD be a recovery candidate (snapshot_saved=false).
    const beforeA = await getCompletedBatchesMissingSnapshot();
    check("(a) pre-finalise: empty completed batch IS a recovery candidate",
      beforeA.some((b) => b.id === ids.batchA), { batchA: ids.batchA });

    const retA = await markBatchSnapshotSaved(ids.batchA);
    const colsA = await snapCols(ids.batchA);
    check("(a) snapshot_saved flipped TRUE", colsA.snapshot_saved === true, colsA);
    check("(a) snapshot_rows recorded as 0 (legitimate nothing-to-save)", Number(colsA.snapshot_rows) === 0, colsA);
    check("(a) return value {flipped:true, rows:0}", retA.flipped === true && retA.rows === 0, retA);
    const afterA = await getCompletedBatchesMissingSnapshot();
    check("(a) empty completed batch is NOT picked up by startup recovery after finalise",
      !afterA.some((b) => b.id === ids.batchA), { stillListed: afterA.map((b) => b.id) });

    // ─────────────────────────────────────────────────────────────────────────
    // (b) The CLEARABLE banner clears for a zero-scored batch.
    //     Terminal (completed) batch, ZERO completed analysis_jobs (scoredCount=0),
    //     ZERO analysis_results, snapshot_saved=false, NOT a test drive (list_id NULL),
    //     reliability_run_id NULL. getLatestClearableBatch RETURNS it (banner shows);
    //     after markBatchSnapshotSaved it no longer returns it (banner clears).
    // ─────────────────────────────────────────────────────────────────────────
    ids.batchB = (await one(sql`
      INSERT INTO batch_runs(workspace_id,framework_id,status,total_jobs,snapshot_saved)
      VALUES(${ids.wsB},${ids.fw},'completed',2,false) RETURNING id`)).id;
    // A company + two FAILED jobs (so total=2, scored=0 — the zero-scored case).
    ids.coB1 = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status) VALUES(${ids.wsB},${`${tag} B1`},'failed') RETURNING id`)).id;
    ids.coB2 = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status) VALUES(${ids.wsB},${`${tag} B2`},'failed') RETURNING id`)).id;
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status)
      VALUES(${ids.wsB},${ids.batchB},${ids.coB1},${`${tag} B1`},${ids.fw},'failed')`);
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status)
      VALUES(${ids.wsB},${ids.batchB},${ids.coB2},${`${tag} B2`},${ids.fw},'failed')`);

    const clearableBefore = await getLatestClearableBatch(ids.wsB);
    check("(b) clearable banner SHOWS the zero-scored batch before finalise",
      clearableBefore?.batchId === ids.batchB, clearableBefore);

    const retB = await markBatchSnapshotSaved(ids.batchB);
    const colsB = await snapCols(ids.batchB);
    check("(b) snapshot_saved flipped TRUE, snapshot_rows=0", colsB.snapshot_saved === true && Number(colsB.snapshot_rows) === 0, { colsB, retB });
    const clearableAfter = await getLatestClearableBatch(ids.wsB);
    check("(b) clearable banner CLEARS after finalise (no longer returned)",
      clearableAfter === null || clearableAfter.batchId !== ids.batchB, clearableAfter);

    // ─────────────────────────────────────────────────────────────────────────
    // (c) A batch WITH rows records the right count.
    //     Completed batch with N=3 analysis_results rows for distinct companies →
    //     markBatchSnapshotSaved records snapshot_rows === 3, snapshot_saved=TRUE.
    // ─────────────────────────────────────────────────────────────────────────
    const N = 3;
    ids.batchC = (await one(sql`
      INSERT INTO batch_runs(workspace_id,framework_id,status,total_jobs,snapshot_saved)
      VALUES(${ids.wsC},${ids.fw},'completed',${N},false) RETURNING id`)).id;
    for (let i = 0; i < N; i++) {
      const co = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status) VALUES(${ids.wsC},${`${tag} C${i}`},'completed') RETURNING id`)).id;
      await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status,completed_at)
        VALUES(${ids.wsC},${ids.batchC},${co},${`${tag} C${i}`},${ids.fw},'completed',NOW())`);
      // One analysis_results row per company (distinct snapshots keyed on batch_id).
      await db.execute(sql`INSERT INTO analysis_results(workspace_id,batch_id,framework_id,framework_name,results_data,companies_count)
        VALUES(${ids.wsC},${ids.batchC},${ids.fw},${`${tag}-fw`},${JSON.stringify([
          { companyId: co, companyName: `${tag} C${i}`, totalScore: 10 * i, measuresMetCount: i, measuresTotalCount: 10 },
        ])}::jsonb,1)`);
    }

    const retC = await markBatchSnapshotSaved(ids.batchC);
    const colsC = await snapCols(ids.batchC);
    check(`(c) snapshot_rows records the real count (${N})`, Number(colsC.snapshot_rows) === N, colsC);
    check("(c) snapshot_saved flipped TRUE", colsC.snapshot_saved === true, colsC);
    check(`(c) return value {flipped:true, rows:${N}}`, retC.flipped === true && retC.rows === N, retC);
  } finally {
    // Cleanup in FK-safe order, scoped to this test's three workspaces. The single
    // framework lives in wsA but wsB/wsC batches reference it, so ALL FK children
    // (across every workspace) must be deleted BEFORE any frameworks row.
    try {
      const wss = [ids.wsA, ids.wsB, ids.wsC].filter(Boolean);
      for (const ws of wss) {
        await db.execute(sql`DELETE FROM analysis_results WHERE workspace_id = ${ws}`);
        await db.execute(sql`DELETE FROM analysis_jobs WHERE workspace_id = ${ws}`);
        await db.execute(sql`DELETE FROM batch_runs WHERE workspace_id = ${ws}`);
        await db.execute(sql`DELETE FROM companies WHERE workspace_id = ${ws}`);
        await db.execute(sql`DELETE FROM company_lists WHERE workspace_id = ${ws}`);
      }
      // Frameworks only after every batch/job that references them is gone.
      for (const ws of wss) {
        await db.execute(sql`DELETE FROM frameworks WHERE workspace_id = ${ws}`);
      }
      // Workspaces only after their frameworks (FK).
      for (const ws of wss) {
        await db.execute(sql`DELETE FROM workspaces WHERE id = ${ws}`);
      }
      if (ids.user) await db.execute(sql`DELETE FROM users WHERE id = ${ids.user}`);
    } catch (e: any) {
      console.warn(`[snapshot-rows-guard.db] cleanup warning: ${e?.message}`);
    }
    await (pool as pg.Pool).end().catch(() => {});
  }
}

main().then(() => {
  console.log(`\nsnapshot-rows-guard.db: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
  setTimeout(() => process.exit(process.exitCode as number), 100).unref();
}, (e) => { console.error("FATAL", e); process.exit(1); });
