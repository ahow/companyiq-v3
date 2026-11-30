/**
 * Regression (DB-backed) for the cancel-path completed-state preservation fix.
 *
 * Bug (MICHELIN — company id 145, "COMPAGNIE GENERALE DES ETABLISSEMENTS
 * MICHELIN SCA"; 145 is the companies.id, NOT a score — its real last completed
 * score was 0/36 from batch 2760 under framework 26): a company that COMPLETED in
 * batch N lost its completed status + score when a LATER batch that re-enqueued it
 * was cancelled — the cancel/cleanup path forced analysis_status='idle' /
 * total_score=0.
 *
 * These tests exercise the REAL restore helpers (server/lib/restore-completed.ts)
 * that every cancel/orphan reset site now routes through:
 *   - restoreCompanyToLastCompleted  (pipeline cancel-check + storage.failJob path)
 *   - restoreIntermediateCompaniesToLastCompleted  (startup-cleanup step 3)
 * against a REAL Postgres (DATABASE_URL), seeding + cleaning up its own rows.
 *
 * Run locally:
 *   DATABASE_URL=postgres://postgres@localhost:5433/ciqtest \
 *     node --import tsx --test server/lib/restore-completed.db.test.ts
 * (In CI this runs automatically — the gate sets DATABASE_URL to a loopback DB.)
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
  const { db } = await import("../db.js");
  const { sql } = await import("drizzle-orm");
  const { restoreCompanyToLastCompleted, restoreIntermediateCompaniesToLastCompleted, INTERMEDIATE_STATUSES } =
    await import("./restore-completed.js");
  const { pool } = await import("../db.js");

  const tag = `restore-${Date.now()}`;
  const ids = {
    user: 0, ws: 0, fw: 0, michelin: 0, fresh: 0, settled: 0, batchN: 0, batchNp1: 0,
    // Two-framework case (Case E).
    multi: 0, fwA: 0, fwB: 0, batchA: 0, batchB: 0, batchAcancel: 0,
  };

  const one = async (q: any) => (await db.execute(q)).rows[0] as any;
  const colScore = async (id: number) =>
    (await one(sql`SELECT analysis_status, total_score, measures_met_count, measures_total_count FROM companies WHERE id = ${id}`));

  try {
    // ─── Seed base rows ──────────────────────────────────────────────────────
    ids.user = (await one(sql`INSERT INTO users(email,password_hash,name) VALUES(${`${tag}@test.local`},'x','t') RETURNING id`)).id;
    ids.ws = (await one(sql`INSERT INTO workspaces(name,slug,owner_id) VALUES(${tag},${tag},${ids.user}) RETURNING id`)).id;
    ids.fw = (await one(sql`INSERT INTO frameworks(workspace_id,name,is_active) VALUES(${ids.ws},${`${tag}-fw`},true) RETURNING id`)).id;

    // MICHELIN: completed in batch N, currently stuck 'fetching' (re-examine reset
    // nulled total_score, batch N+1 start moved it off 'completed'), batch N+1 then
    // cancelled. The seeded totalScore below is an ARBITRARY non-zero fixture (145,
    // chosen only so the assertion proves the value survives rather than resetting to
    // 0/null) — it is NOT MICHELIN's real score (which was 0/36); 145 is coincidentally
    // MICHELIN's company id in prod, but here it is just a distinctive test value.
    ids.michelin = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status,total_score) VALUES(${ids.ws},${`${tag} MICHELIN`},'fetching',NULL) RETURNING id`)).id;
    // A company re-enqueued with NO prior completed run, also stuck 'fetching'.
    ids.fresh = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status,total_score) VALUES(${ids.ws},${`${tag} FRESH`},'fetching',NULL) RETURNING id`)).id;
    // A company already settled 'completed' (must never be touched by the bulk reset).
    ids.settled = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status,total_score) VALUES(${ids.ws},${`${tag} SETTLED`},'completed',99) RETURNING id`)).id;

    ids.batchN = (await one(sql`INSERT INTO batch_runs(workspace_id,framework_id,status) VALUES(${ids.ws},${ids.fw},'completed') RETURNING id`)).id;
    ids.batchNp1 = (await one(sql`INSERT INTO batch_runs(workspace_id,framework_id,status) VALUES(${ids.ws},${ids.fw},'cancelled') RETURNING id`)).id;

    // Completed job for MICHELIN in batch N, + its results_data snapshot entry.
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status,completed_at)
      VALUES(${ids.ws},${ids.batchN},${ids.michelin},${`${tag} MICHELIN`},${ids.fw},'completed',NOW())`);
    const resultsData = JSON.stringify([
      { companyId: ids.michelin, companyName: `${tag} MICHELIN`, totalScore: 145, measuresMetCount: 12, measuresTotalCount: 20 },
    ]);
    await db.execute(sql`INSERT INTO analysis_results(workspace_id,batch_id,framework_id,framework_name,results_data,companies_count)
      VALUES(${ids.ws},${ids.batchN},${ids.fw},${`${tag}-fw`},${resultsData}::jsonb,1)`);
    // The cancelled batch N+1 left a failed job for MICHELIN (realistic; must NOT be
    // the row the restore picks — it is not status='completed').
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status)
      VALUES(${ids.ws},${ids.batchNp1},${ids.michelin},${`${tag} MICHELIN`},${ids.fw},'failed')`);

    // ─── Case A: per-company restore preserves completed state (MICHELIN 145) ──
    const outA = await restoreCompanyToLastCompleted(ids.michelin, { fallbackStatus: "idle" });
    const a = await colScore(ids.michelin);
    check("A: MICHELIN restored to completed (not idle)", a.analysis_status === "completed", a);
    check("A: MICHELIN total_score restored to 145 (not 0/null)", Number(a.total_score) === 145, a);
    check("A: MICHELIN measures restored to 12/20", a.measures_met_count === 12 && a.measures_total_count === 20, a);
    check("A: restore outcome reported 'completed'", outA === "completed", outA);

    // ─── Case B: company with NO prior completed run falls back to idle ────────
    const outB = await restoreCompanyToLastCompleted(ids.fresh, { fallbackStatus: "idle" });
    const b = await colScore(ids.fresh);
    check("B: FRESH (no prior completed) reset to idle", b.analysis_status === "idle", b);
    check("B: restore outcome reported 'fallback'", outB === "fallback", outB);

    // ─── Case C: bulk startup-cleanup restore ─────────────────────────────────
    // Re-stick MICHELIN into an intermediate state (as a fresh orphan would be).
    await db.execute(sql`UPDATE companies SET analysis_status='analyzing', total_score=NULL, measures_met_count=NULL, measures_total_count=NULL WHERE id=${ids.michelin}`);
    await db.execute(sql`UPDATE companies SET analysis_status='fetching' WHERE id=${ids.fresh}`);
    const counts = await restoreIntermediateCompaniesToLastCompleted();
    const cM = await colScore(ids.michelin);
    const cF = await colScore(ids.fresh);
    const cS = await colScore(ids.settled);
    check("C: bulk restored MICHELIN to completed+145+12/20", cM.analysis_status === "completed" && Number(cM.total_score) === 145 && cM.measures_met_count === 12 && cM.measures_total_count === 20, cM);
    check("C: bulk idled FRESH (no prior completed)", cF.analysis_status === "idle", cF);
    check("C: bulk left already-settled company untouched", cS.analysis_status === "completed" && Number(cS.total_score) === 99, cS);
    check("C: bulk counts {restored:1, idled:1}", counts.restored === 1 && counts.idled === 1, counts);

    // ─── Case D: status guard (storage.failJob batch-terminal path) ───────────
    // D1: a company already 'idle' with a prior completed run must NOT be touched
    //     when guarded to transient statuses (failJob never overwrites a settled row).
    await db.execute(sql`UPDATE companies SET analysis_status='idle', total_score=NULL WHERE id=${ids.michelin}`);
    const outD1 = await restoreCompanyToLastCompleted(ids.michelin, { onlyIfStatusIn: INTERMEDIATE_STATUSES, fallbackStatus: "failed" });
    const d1 = await colScore(ids.michelin);
    check("D1: guarded restore leaves an already-idle company untouched", d1.analysis_status === "idle" && outD1 === "noop", { d1, outD1 });
    // D2: a transient company WITH a prior completed run restores under the guard.
    await db.execute(sql`UPDATE companies SET analysis_status='analyzing' WHERE id=${ids.michelin}`);
    const outD2 = await restoreCompanyToLastCompleted(ids.michelin, { onlyIfStatusIn: INTERMEDIATE_STATUSES, fallbackStatus: "failed" });
    const d2 = await colScore(ids.michelin);
    check("D2: guarded restore recovers a transient company to completed+145", d2.analysis_status === "completed" && Number(d2.total_score) === 145 && outD2 === "completed", { d2, outD2 });
    // D3: a transient company with NO prior completed run falls back to 'failed'
    //     (preserves the pre-fix failJob behavior for genuinely-fresh companies).
    await db.execute(sql`UPDATE companies SET analysis_status='analyzing' WHERE id=${ids.fresh}`);
    const outD3 = await restoreCompanyToLastCompleted(ids.fresh, { onlyIfStatusIn: INTERMEDIATE_STATUSES, fallbackStatus: "failed" });
    const d3 = await colScore(ids.fresh);
    check("D3: guarded fallback marks a no-history transient company failed", d3.analysis_status === "failed" && outD3 === "fallback", { d3, outD3 });

    // ─── Case E: framework scoping (cross-framework score must NOT leak) ───────
    // One company completed under TWO different frameworks with DIFFERENT scores.
    // Framework B's completed run is made MORE RECENT than A's, so an UNSCOPED
    // restore (ORDER BY completed_at) would always pick B. Scoping to the cancelled
    // job's framework must override recency and pick that framework's own score.
    ids.fwA = (await one(sql`INSERT INTO frameworks(workspace_id,name,is_active) VALUES(${ids.ws},${`${tag}-fwA`},true) RETURNING id`)).id;
    ids.fwB = (await one(sql`INSERT INTO frameworks(workspace_id,name,is_active) VALUES(${ids.ws},${`${tag}-fwB`},true) RETURNING id`)).id;
    ids.batchA = (await one(sql`INSERT INTO batch_runs(workspace_id,framework_id,status) VALUES(${ids.ws},${ids.fwA},'completed') RETURNING id`)).id;
    ids.batchB = (await one(sql`INSERT INTO batch_runs(workspace_id,framework_id,status) VALUES(${ids.ws},${ids.fwB},'completed') RETURNING id`)).id;
    ids.multi = (await one(sql`INSERT INTO companies(workspace_id,name,analysis_status,total_score) VALUES(${ids.ws},${`${tag} MULTI`},'fetching',NULL) RETURNING id`)).id;

    // Framework A completed run: score 30 (5/15). Older.
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status,completed_at)
      VALUES(${ids.ws},${ids.batchA},${ids.multi},${`${tag} MULTI`},${ids.fwA},'completed',NOW() - INTERVAL '1 hour')`);
    await db.execute(sql`INSERT INTO analysis_results(workspace_id,batch_id,framework_id,framework_name,results_data,companies_count)
      VALUES(${ids.ws},${ids.batchA},${ids.fwA},${`${tag}-fwA`},${JSON.stringify([
        { companyId: ids.multi, companyName: `${tag} MULTI`, totalScore: 30, measuresMetCount: 5, measuresTotalCount: 15 },
      ])}::jsonb,1)`);
    // Framework B completed run: score 70 (14/18). Newer (would win an unscoped restore).
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status,completed_at)
      VALUES(${ids.ws},${ids.batchB},${ids.multi},${`${tag} MULTI`},${ids.fwB},'completed',NOW())`);
    await db.execute(sql`INSERT INTO analysis_results(workspace_id,batch_id,framework_id,framework_name,results_data,companies_count)
      VALUES(${ids.ws},${ids.batchB},${ids.fwB},${`${tag}-fwB`},${JSON.stringify([
        { companyId: ids.multi, companyName: `${tag} MULTI`, totalScore: 70, measuresMetCount: 14, measuresTotalCount: 18 },
      ])}::jsonb,1)`);

    // E1: cancel under framework A → restore A's score (30), NOT the newer B (70).
    await db.execute(sql`UPDATE companies SET analysis_status='fetching', total_score=NULL, measures_met_count=NULL, measures_total_count=NULL WHERE id=${ids.multi}`);
    const outE1 = await restoreCompanyToLastCompleted(ids.multi, { frameworkId: ids.fwA, fallbackStatus: "idle" });
    const e1 = await colScore(ids.multi);
    check("E1: cancel under framework A restores A's score (30), not newer B (70)", e1.analysis_status === "completed" && Number(e1.total_score) === 30 && e1.measures_met_count === 5 && e1.measures_total_count === 15 && outE1 === "completed", { e1, outE1 });

    // E2: cancel under framework B → restore B's score (70).
    await db.execute(sql`UPDATE companies SET analysis_status='analyzing', total_score=NULL, measures_met_count=NULL, measures_total_count=NULL WHERE id=${ids.multi}`);
    const outE2 = await restoreCompanyToLastCompleted(ids.multi, { frameworkId: ids.fwB, fallbackStatus: "idle" });
    const e2 = await colScore(ids.multi);
    check("E2: cancel under framework B restores B's score (70)", e2.analysis_status === "completed" && Number(e2.total_score) === 70 && e2.measures_met_count === 14 && e2.measures_total_count === 18 && outE2 === "completed", { e2, outE2 });

    // E3: bulk startup-cleanup also scopes per-framework. Stick MULTI into an
    //     intermediate state whose MOST RECENT job is under framework A → bulk must
    //     restore A's score (30), never the newer framework-B run (70).
    await db.execute(sql`UPDATE companies SET analysis_status='analyzing', total_score=NULL, measures_met_count=NULL, measures_total_count=NULL WHERE id=${ids.multi}`);
    // Make the framework-A job the most recent job for MULTI (higher id) so
    // intermediate_fw derives framework A as the orphaned framework. Use a NEW
    // cancelled batch under framework A (the analysis_jobs (batch_id, company_id)
    // unique index forbids reusing batchA for a second MULTI job).
    ids.batchAcancel = (await one(sql`INSERT INTO batch_runs(workspace_id,framework_id,status) VALUES(${ids.ws},${ids.fwA},'cancelled') RETURNING id`)).id;
    await db.execute(sql`INSERT INTO analysis_jobs(workspace_id,batch_id,company_id,company_name,framework_id,status)
      VALUES(${ids.ws},${ids.batchAcancel},${ids.multi},${`${tag} MULTI`},${ids.fwA},'failed')`);
    await restoreIntermediateCompaniesToLastCompleted();
    const e3 = await colScore(ids.multi);
    check("E3: bulk restore scopes to orphaned framework A (score 30, not B's 70)", e3.analysis_status === "completed" && Number(e3.total_score) === 30 && e3.measures_met_count === 5 && e3.measures_total_count === 15, e3);
  } finally {
    // Cleanup in FK-safe order.
    try {
      await db.execute(sql`DELETE FROM analysis_results WHERE workspace_id = ${ids.ws}`);
      await db.execute(sql`DELETE FROM analysis_jobs WHERE workspace_id = ${ids.ws}`);
      await db.execute(sql`DELETE FROM batch_runs WHERE workspace_id = ${ids.ws}`);
      await db.execute(sql`DELETE FROM companies WHERE workspace_id = ${ids.ws}`);
      await db.execute(sql`DELETE FROM frameworks WHERE workspace_id = ${ids.ws}`);
      await db.execute(sql`DELETE FROM workspaces WHERE id = ${ids.ws}`);
      await db.execute(sql`DELETE FROM users WHERE id = ${ids.user}`);
    } catch (e: any) {
      console.warn(`[restore-completed.db] cleanup warning: ${e?.message}`);
    }
    await (pool as pg.Pool).end().catch(() => {});
  }
}

main().then(() => {
  console.log(`\nrestore-completed.db: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
  setTimeout(() => process.exit(process.exitCode as number), 100).unref();
}, (e) => { console.error("FATAL", e); process.exit(1); });
