// Follow-up to #67 — flush-before-close for the buffered cost-ledger sinks.
//
// Contract under test: close*Pool() must DRAIN its in-memory buffer (write the
// rows out) BEFORE it ends the pool, so a buffered-but-not-yet-flushed row can
// never be dropped on shutdown. The #67 ordering set `closed = true` FIRST, which
// made the final flush a no-op and silently dropped any buffered rows — a
// cost-ledger data-loss bug. This asserts a genuinely buffered paid_call_events
// row (the cost ledger the operator settles batches against) survives the close.
//
// Run: DATABASE_URL=... node --import tsx --test server/lib/sink-flush-before-close.test.ts
//
// Skips (test skipped, exit 0) when PG is unreachable unless INT_REQUIRED=1, so
// it is safe in environments without a database and enforced in CI (which sets a DB).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  buildPaidCallRow,
  ingestPaidCallRowFromChild,
  closePaidCallPool,
  __paidCallBufferLengthForTests,
} from "./paid-call-attribution.js";

const DB = process.env.DATABASE_URL || "postgres://ciq:ciq@127.0.0.1:5432/ciq";
const REQUIRED = process.env.INT_REQUIRED === "1";

async function pgReachable(): Promise<string | null> {
  const c = new pg.Client({ connectionString: DB, connectionTimeoutMillis: 3000 });
  try {
    await c.connect();
    await c.query("select 1 from paid_call_events limit 1");
    return null;
  } catch (e: any) {
    return "postgres: " + (e?.message || e);
  } finally {
    await c.end().catch(() => {});
  }
}

// The sink keeps module-level state (buffer, pool, closed); the final close below
// sets `closed` for the process, so this file deliberately holds ONE test.
after(async () => {
  // Idempotent: safe even if the test already closed the pool (or skipped).
  await closePaidCallPool().catch(() => {});
});

test("buffered paid-call (cost-ledger) row survives close*Pool()", async (t) => {
  // Ensure DATABASE_URL is what the sink's lazy pool will read.
  process.env.DATABASE_URL = DB;

  const why = await pgReachable();
  if (why) {
    if (REQUIRED) assert.fail(`INT_REQUIRED=1 but PG unreachable (${why})`);
    t.skip(`PG unreachable (${why})`);
    return;
  }

  // A uniquely-tagged row so the assertion cannot collide with any real data.
  const tag = `flush-before-close-${randomUUID()}`;
  const row = buildPaidCallRow({
    callKind: "llm",
    provider: "deepseek",
    model: "deepseek-chat",
    measureId: tag, // unique marker we can SELECT on
    rawUsage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    context: { workspaceId: 999001, batchId: 999002, jobId: 999003, companyId: 999004, frameworkId: 999005 },
  });

  // Buffer the row through the same parent-side path a job child uses. With a
  // single row the sink neither flushes immediately (needs FLUSH_MAX_ROWS) nor
  // has its 5s timer fired yet, so it is genuinely in-memory, unflushed.
  assert.equal(__paidCallBufferLengthForTests(), 0, "buffer must start empty");
  ingestPaidCallRowFromChild(row);
  assert.equal(__paidCallBufferLengthForTests(), 1, "row must be buffered, not yet written");

  // THE CONTRACT: close must drain the buffer before ending the pool. On the old
  // (closed-first) ordering this flush would no-op and the row would be lost.
  await closePaidCallPool();
  assert.equal(__paidCallBufferLengthForTests(), 0, "buffer must be drained by close");

  // Verify with a FRESH connection (independent of the sink's now-closed pool).
  const client = new pg.Client({ connectionString: DB });
  await client.connect();
  try {
    const res = await client.query(
      "select measure_id, total_tokens, call_kind from paid_call_events where measure_id = $1",
      [tag],
    );
    assert.equal(res.rowCount, 1, "the buffered cost-ledger row must be persisted by close");
    assert.equal(res.rows[0].measure_id, tag);
    assert.equal(res.rows[0].total_tokens, 18);
    assert.equal(res.rows[0].call_kind, "llm");
    // Clean up the synthetic row.
    await client.query("delete from paid_call_events where measure_id = $1", [tag]);
  } finally {
    await client.end().catch(() => {});
  }
});
