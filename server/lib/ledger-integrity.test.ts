process.env.DATABASE_URL ??= "postgresql://ciq-test:test@127.0.0.1:1/ciq_test_placeholder";
// LEDGER INTEGRITY — a failed cost-ledger write must NEVER fail silently.
//
// Before this change both flush paths (paid-call-attribution.flushPaidCalls and
// llm-usage.flushUsage) swallowed a write failure with a console.warn and no other
// signal, so a run could drop every cost-ledger row while the DB was unhappy and
// nothing observable recorded it. This test injects a failing pool into each flush
// path and asserts that a write failure (a) is logged at ERROR level with detail,
// and (b) increments an observable, exported failure counter by exactly 1.
//
// Pure fixtures only — no live DB (a failing in-memory pool stands in), no network,
// no LLM, no --test-force-exit.
// Run: node --import tsx --test server/lib/ledger-integrity.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

// Dynamic import AFTER the DATABASE_URL guard above. These modules import `pg`
// lazily (no pool until flush), but keep the guard for parity with the other
// hermetic tests and in case a transitive import ever touches db.ts.
const paidCall = await import("./paid-call-attribution.js");
const usage = await import("./llm-usage.js");

// A pool whose every query REJECTS, standing in for an unhappy DB. `query` is the
// only method the flush paths call.
function makeFailingPool(message: string): import("pg").Pool {
  return {
    query: async () => { throw new Error(message); },
  } as unknown as import("pg").Pool;
}

// Capture console.error calls for the duration of `fn`, restoring the original
// after. Returns the list of stringified error lines seen.
async function captureConsoleError(fn: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => { seen.push(args.map(String).join(" ")); };
  try { await fn(); } finally { console.error = orig; }
  return seen;
}

// ─── paid-call-attribution ────────────────────────────────────────────────────

test("ledger: paid-call flush failure logs an error AND increments the failure counter", async () => {
  paidCall.__resetPaidCallFlushFailureCountForTests();
  paidCall.__setPaidCallPoolForTests(makeFailingPool("simulated paid-call DB failure"));
  try {
    const before = paidCall.getPaidCallFlushFailureCount();

    // Enqueue one well-formed row (length === PAID_CALL_COLS) so the flush has a
    // batch to attempt — the injected pool then rejects the INSERT.
    paidCall.ingestPaidCallRowFromChild(new Array(paidCall.PAID_CALL_COLS).fill(null));

    const errors = await captureConsoleError(() => paidCall.__flushPaidCallsForTests());

    const after = paidCall.getPaidCallFlushFailureCount();
    assert.equal(after, before + 1, "paid-call flush failure must increment the exported counter by exactly 1");
    assert.ok(
      errors.some((l) => /\[paid-call\]/.test(l) && /FAILED/.test(l) && /simulated paid-call DB failure/.test(l)),
      `paid-call flush failure must console.error with detail; saw: ${JSON.stringify(errors)}`,
    );
  } finally {
    paidCall.__setPaidCallPoolForTests(null);
    paidCall.__resetPaidCallFlushFailureCountForTests();
  }
});

// ─── llm-usage ──────────────────────────────────────────────────────────────────

test("ledger: llm-usage flush failure logs an error AND increments the failure counter", async () => {
  usage.__resetUsageFlushFailureCountForTests();
  usage.__setUsagePoolForTests(makeFailingPool("simulated llm-usage DB failure"));
  try {
    const before = usage.getUsageFlushFailureCount();

    // Enqueue one well-formed usage row (length === USAGE_COLS=13) so the flush has
    // a batch to attempt; the injected pool rejects the INSERT.
    usage.ingestUsageRowFromChild(new Array(13).fill(null));
    assert.equal(usage.__usageBufferLengthForTests(), 1, "one usage row must be buffered before flush");

    const errors = await captureConsoleError(() => usage.__flushUsageForTests());

    const after = usage.getUsageFlushFailureCount();
    assert.equal(after, before + 1, "llm-usage flush failure must increment the exported counter by exactly 1");
    assert.ok(
      errors.some((l) => /\[llm-usage\]/.test(l) && /FAILED/.test(l) && /simulated llm-usage DB failure/.test(l)),
      `llm-usage flush failure must console.error with detail; saw: ${JSON.stringify(errors)}`,
    );
  } finally {
    usage.__setUsagePoolForTests(null);
    usage.__resetUsageFlushFailureCountForTests();
  }
});

// ─── success path does NOT increment the counter (guards against false positives) ─

test("ledger: a SUCCESSFUL paid-call flush does not increment the failure counter", async () => {
  paidCall.__resetPaidCallFlushFailureCountForTests();
  // A pool whose query RESOLVES — the happy path.
  paidCall.__setPaidCallPoolForTests({ query: async () => ({ rows: [] }) } as unknown as import("pg").Pool);
  try {
    const before = paidCall.getPaidCallFlushFailureCount();
    paidCall.ingestPaidCallRowFromChild(new Array(paidCall.PAID_CALL_COLS).fill(null));
    await paidCall.__flushPaidCallsForTests();
    assert.equal(paidCall.getPaidCallFlushFailureCount(), before, "a successful flush must NOT increment the failure counter");
  } finally {
    paidCall.__setPaidCallPoolForTests(null);
    paidCall.__resetPaidCallFlushFailureCountForTests();
  }
});
