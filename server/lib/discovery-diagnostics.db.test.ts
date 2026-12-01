/**
 * DB-backed integration test for discovery-diagnostics against a REAL Postgres.
 *
 * Exercises the real write path (persistDiscoveryDiagnostics -> db.execute INSERT)
 * end to end: ensures the discovery_diagnostics table exists (via the migration's
 * idempotent DDL), writes a mixed-outcome run, reads the row back, and asserts the
 * summary counts and per-URL candidate outcomes. Then verifies the flag-off path
 * writes nothing, and cleans up its own rows.
 *
 * Follows the repo .db.test.ts convention: SKIPs cleanly when DATABASE_URL is
 * unset (the expected local outcome), and REFUSES a non-loopback host.
 *
 * Run locally:
 *   DATABASE_URL=postgres://postgres@localhost:5433/ciqtest \
 *     node --import tsx --test server/lib/discovery-diagnostics.db.test.ts
 */
process.env.DATABASE_URL ??= ""; // read below; no placeholder needed when skipping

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
  const { applyDiscoveryDiagnostics } = await import("../migrations/20261201_discovery_diagnostics.js");
  const { persistDiscoveryDiagnostics } = await import("./discovery-diagnostics.js");

  // Ensure the table exists exactly as the merged migration would create it.
  await applyDiscoveryDiagnostics();

  const COMPANY_ID = 2_000_000_000 + Math.floor(Math.random() * 1_000_000); // sentinel, no FK
  const BATCH_ID = COMPANY_ID; // reuse sentinel to scope cleanup

  const prevFlag = process.env.PERSIST_DISCOVERY_DIAGNOSTICS;
  try {
    // --- flag ON: a mixed-outcome run writes one row with expected counts ---
    process.env.PERSIST_DISCOVERY_DIAGNOSTICS = "true";
    const wrote = await persistDiscoveryDiagnostics({
      companyId: COMPANY_ID,
      batchId: BATCH_ID,
      frameworkId: 25,
      candidates: [
        { url: "https://x.com/ok.pdf", fetchStatus: "ok", title: "OK" },
        { url: "https://x.com/dead1.pdf", fetchStatus: "dead", failureReason: "blocked_403" },
        { url: "https://x.com/dead2.html", fetchStatus: "dead", failureReason: "timeout" },
        { url: "https://x.com/pending", fetchStatus: "pending" },
      ],
    }); // real db (no deps) -> exercises the ../db.js path
    check("persist returned true on flag ON", wrote === true);

    const res: any = await db.execute(sql`
      SELECT urls_discovered, urls_fetched_ok, urls_failed, candidates
      FROM discovery_diagnostics WHERE company_id = ${COMPANY_ID}
    `);
    const rows: any[] = res.rows || [];
    check("exactly one row written", rows.length === 1, rows.length);
    const row = rows[0] || {};
    check("urls_discovered = 4", Number(row.urls_discovered) === 4, row.urls_discovered);
    check("urls_fetched_ok = 1", Number(row.urls_fetched_ok) === 1, row.urls_fetched_ok);
    check("urls_failed = 2", Number(row.urls_failed) === 2, row.urls_failed);
    const cands = Array.isArray(row.candidates) ? row.candidates : JSON.parse(row.candidates || "[]");
    check("candidates jsonb has 4 entries", cands.length === 4, cands.length);
    const failed403 = cands.find((c: any) => c.failureReason === "blocked_403");
    check("blocked_403 candidate parsed httpStatus 403", failed403?.httpStatus === 403, failed403);

    // --- flag OFF: no additional row written ---
    process.env.PERSIST_DISCOVERY_DIAGNOSTICS = "false";
    const wrote2 = await persistDiscoveryDiagnostics({
      companyId: COMPANY_ID,
      batchId: BATCH_ID,
      candidates: [{ url: "https://x.com/another", fetchStatus: "ok" }],
    });
    check("persist returned false on flag OFF", wrote2 === false);
    const res2: any = await db.execute(sql`
      SELECT count(*)::int AS n FROM discovery_diagnostics WHERE company_id = ${COMPANY_ID}
    `);
    check("still exactly one row after flag-OFF call", (res2.rows?.[0]?.n ?? -1) === 1, res2.rows?.[0]);
  } finally {
    if (prevFlag === undefined) delete process.env.PERSIST_DISCOVERY_DIAGNOSTICS;
    else process.env.PERSIST_DISCOVERY_DIAGNOSTICS = prevFlag;
    try {
      await db.execute(sql`DELETE FROM discovery_diagnostics WHERE company_id = ${COMPANY_ID}`);
    } catch { /* best-effort cleanup */ }
    await pool.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
