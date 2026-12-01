/**
 * Unit tests for the paired-compare DB write-guard. No live DB required — the
 * guard is exercised with plain statement strings and a fake pool object.
 *
 *   node --import tsx --test server/lib/paired-compare-write-guard.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertSqlAllowed,
  forbiddenTargetOf,
  extractSqlText,
  installWriteGuard,
  FORBIDDEN_WRITE_TABLES,
} from "./paired-compare-write-guard.js";

test("throws on a forbidden write to each protected table", () => {
  const writes: Array<[string, string]> = [
    ["measure_scores", `INSERT INTO measure_scores (company_id, verdict) VALUES (1, 'Yes')`],
    ["verdict_cache", `insert into verdict_cache (company_id, measure_id) values (1,'G1')`],
    ["analysis_results", `UPDATE analysis_results SET average_score = 5 WHERE id = 10`],
    ["analysis_result_companies", `DELETE FROM analysis_result_companies WHERE result_id = 3`],
    ["batch_runs", `UPDATE batch_runs SET status = 'completed' WHERE id = 42`],
  ];
  for (const [tbl, sqlText] of writes) {
    assert.equal(forbiddenTargetOf(sqlText), tbl, `should flag ${tbl}`);
    assert.throws(() => assertSqlAllowed(sqlText), /BLOCKED write to protected table/, `should throw for ${tbl}`);
  }
  // Every declared forbidden table is covered by a case above.
  assert.equal(new Set(writes.map((w) => w[0])).size, FORBIDDEN_WRITE_TABLES.length);
});

test("catches UPSERT (INSERT ... ON CONFLICT) and schema-qualified / quoted names", () => {
  assert.throws(
    () => assertSqlAllowed(`INSERT INTO verdict_cache (company_id) VALUES (1) ON CONFLICT DO NOTHING`),
    /protected table "verdict_cache"/,
  );
  assert.throws(
    () => assertSqlAllowed(`UPDATE public.measure_scores SET score = 0 WHERE id = 1`),
    /protected table "measure_scores"/,
  );
  assert.throws(
    () => assertSqlAllowed(`DELETE FROM "batch_runs" WHERE id = 1`),
    /protected table "batch_runs"/,
  );
});

test("permits SELECTs on protected tables", () => {
  assert.doesNotThrow(() => assertSqlAllowed(`SELECT * FROM measure_scores WHERE company_id = 145`));
  assert.doesNotThrow(() => assertSqlAllowed(`SELECT verdict FROM verdict_cache WHERE measure_id = 'G1'`));
  assert.doesNotThrow(() =>
    assertSqlAllowed(`SELECT c.id FROM companies c WHERE EXISTS (SELECT 1 FROM analysis_results a WHERE a.id = c.id)`),
  );
  assert.equal(forbiddenTargetOf(`SELECT * FROM batch_runs`), null);
});

test("permits ledger writes (accounting is allowed)", () => {
  assert.doesNotThrow(() =>
    assertSqlAllowed(`INSERT INTO llm_usage_events (model, total_cost_usd) VALUES ('deepseek', 0.01)`),
  );
  assert.doesNotThrow(() =>
    assertSqlAllowed(`INSERT INTO paid_call_events (request_id, call_kind) VALUES ('r1', 'llm')`),
  );
  assert.doesNotThrow(() =>
    assertSqlAllowed(`INSERT INTO llm_usage_events (model, run_tag) VALUES ('deepseek', 'experiment:retrieval_paired_compare')`),
  );
});

test("permits writes to unrelated tables and DDL on scratch tables", () => {
  assert.doesNotThrow(() => assertSqlAllowed(`INSERT INTO documents (url) VALUES ('x')`));
  assert.doesNotThrow(() => assertSqlAllowed(`CREATE TABLE IF NOT EXISTS summary_cache (id int)`));
  // A table whose name merely contains a protected name as a substring is fine.
  assert.equal(forbiddenTargetOf(`INSERT INTO measure_scores_archive (id) VALUES (1)`), null);
});

test("extractSqlText handles drizzle {text} config, strings, and junk", () => {
  assert.equal(extractSqlText(`SELECT 1`), `SELECT 1`);
  assert.equal(extractSqlText({ text: `SELECT 2`, values: [] }), `SELECT 2`);
  assert.equal(extractSqlText(null), "");
  assert.equal(extractSqlText(undefined), "");
  assert.equal(extractSqlText(123), "");
});

test("installWriteGuard patches pool.query, blocks a forbidden write, and uninstalls", () => {
  const calls: string[] = [];
  const fakePool: any = { query: (arg: any) => { calls.push(extractSqlText(arg)); return "ok"; } };

  const uninstall = installWriteGuard(fakePool);
  // allowed statement passes through to the original
  assert.equal(fakePool.query(`SELECT * FROM companies`), "ok");
  assert.equal(calls.length, 1);
  // drizzle-style config object that is a forbidden write throws before executing
  assert.throws(
    () => fakePool.query({ text: `UPDATE batch_runs SET status='x' WHERE id=1`, values: [] }),
    /BLOCKED write to protected table "batch_runs"/,
  );
  assert.equal(calls.length, 1, "forbidden write must not reach the underlying pool");
  // ledger write still allowed
  assert.equal(fakePool.query(`INSERT INTO llm_usage_events (model) VALUES ('x')`), "ok");
  assert.equal(calls.length, 2);

  // second install is a no-op (idempotent)
  const uninstall2 = installWriteGuard(fakePool);
  assert.equal(typeof uninstall2, "function");

  uninstall();
  // after uninstall, the guard no longer intercepts
  assert.equal(fakePool.query(`UPDATE batch_runs SET status='x' WHERE id=1`), "ok");
  assert.equal(calls.length, 3);
});
