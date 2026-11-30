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
import { drainBufferWithDeadline } from "./sink-drain.js";
import {
  ingestStageProfileRowFromChild,
  closeStageProfilePool,
  __stageProfileBufferLengthForTests,
  STAGE_PROFILE_COLS,
  type StageProfileRow,
} from "./stage-profile-sink.js";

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

// Also close the stage-profile pool after the e2e test below (idempotent).
after(async () => {
  await closeStageProfilePool().catch(() => {});
});

// ── The added #68 asks: a ≈5s drain deadline, a warning logging the dropped-row
//    count, and an unreachable-DB test that also bounds the drain to ≈7s. ──

// (1) DETERMINISTIC unit test of the deadline + dropped-row-count warning, with NO
// database. flushOnce never resolves (models a flush blocked on a dead DB) and the
// buffer never drains, so the drain is GUARANTEED to hit the deadline — proving the
// wall-clock bound fires and the warning reports the exact count left behind.
test("drainBufferWithDeadline: stops at the deadline and warns with the dropped-row count", async () => {
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.join(" ")); };

  // Model a flush blocked on a dead DB: it would only resolve far past the deadline.
  // Back it with a REF'd timer so the event loop stays alive while the drain's own
  // (unref'd) deadline timer fires — exactly as a real hung flush holds a ref'd TCP
  // socket. The pending timers are cleared afterwards so the test leaks nothing.
  const pending: NodeJS.Timeout[] = [];
  const t0 = Date.now();
  let res;
  try {
    res = await drainBufferWithDeadline({
      label: "unit-test-sink",
      bufferLength: () => 3,                       // never drains (always 3 buffered)
      flushing: () => false,
      flushOnce: () =>
        new Promise<void>((resolve) => { pending.push(setTimeout(resolve, 10000)); }),
      deadlineMs: 300,                              // short, for a fast test
    });
  } finally {
    console.warn = realWarn;
    pending.forEach((t) => clearTimeout(t));
  }
  const elapsed = Date.now() - t0;

  assert.equal(res.timedOut, true, "must report it stopped on the deadline");
  assert.equal(res.remaining, 3, "must report the 3 rows it could not persist");
  assert.ok(elapsed < 3000, `drain must be bounded, took ${elapsed}ms`);
  const warn = warnings.find((w) => w.includes("unit-test-sink") && w.includes("drain deadline"));
  assert.ok(warn, `expected a drain-deadline warning, got: ${JSON.stringify(warnings)}`);
  assert.ok(warn!.includes("3 buffered"), `warning must log the dropped-row count, got: ${warn}`);
});

// (2) Fast-path: when the buffer drains inside the budget there is NO timeout and
// NO warning (the deadline must not fire on the healthy path).
test("drainBufferWithDeadline: drains within budget without timing out or warning", async () => {
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.join(" ")); };

  let count = 1;
  let res;
  try {
    res = await drainBufferWithDeadline({
      label: "unit-test-fast",
      bufferLength: () => count,
      flushing: () => false,
      flushOnce: async () => { count = 0; }, // drains on the first pass
      deadlineMs: 5000,
    });
  } finally {
    console.warn = realWarn;
  }

  assert.equal(res.timedOut, false, "healthy drain must not time out");
  assert.equal(res.remaining, 0, "buffer must be fully drained");
  assert.equal(warnings.length, 0, `healthy drain must not warn, got: ${JSON.stringify(warnings)}`);
});

// (3) E2E: close*Pool() against an UNREACHABLE database must still return promptly
// (bounded shutdown), never hang. Points the sink at a black-hole address (RFC5737
// TEST-NET-1, 192.0.2.1 — not routed, so the connect hangs) with a high connect
// timeout so the ≈5s drain deadline (not a fast connect-fail) is what bounds it.
// Asserts ONLY the upper time bound, which holds whether the connect hangs (cut at
// the deadline) or fast-fails — the deadline+warning mechanism itself is proven
// deterministically by test (1) above.
test("closeStageProfilePool() returns in under ~7s when the DB is unreachable", async () => {
  const savedUrl = process.env.DATABASE_URL;
  const savedTimeout = process.env.PG_CONNECTION_TIMEOUT_MS;
  // Black-hole DB + a long connect timeout, so the drain deadline is the bound.
  process.env.DATABASE_URL = "postgres://ciq:ciq@192.0.2.1:5432/ciq";
  process.env.PG_CONNECTION_TIMEOUT_MS = "20000";

  try {
    // A well-formed stage-profile row (20 cols) so ingest accepts and buffers it.
    const now = new Date().toISOString();
    const row = [
      999001, 999002, 999003, `attempt-${randomUUID()}`, 1, 999004, 999005,
      "job", "scoring", "ok", "*",
      1, 0, 0, 100, 100, 100, 100, now, now,
    ] as unknown as StageProfileRow;
    assert.equal(row.length, STAGE_PROFILE_COLS, "test row must match the column count");

    assert.equal(__stageProfileBufferLengthForTests(), 0, "buffer must start empty");
    ingestStageProfileRowFromChild(row);
    assert.equal(__stageProfileBufferLengthForTests(), 1, "row must be buffered, not yet written");

    const t0 = Date.now();
    await closeStageProfilePool(); // must NOT hang on the unreachable DB
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 7000, `close must be bounded even with a down DB, took ${elapsed}ms`);
  } finally {
    if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
    if (savedTimeout === undefined) delete process.env.PG_CONNECTION_TIMEOUT_MS; else process.env.PG_CONNECTION_TIMEOUT_MS = savedTimeout;
  }
});
