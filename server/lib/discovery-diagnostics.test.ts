/**
 * Hermetic unit tests for discovery-diagnostics (no DB).
 *
 * Covers:
 *   - the default-on flag (on unless PERSIST_DISCOVERY_DIAGNOSTICS === "false")
 *   - buildDiscoveryDiagnosticsRecord: mixed fetch outcomes -> expected counts +
 *     per-URL outcome/httpStatus
 *   - persistDiscoveryDiagnostics: flag off -> NO write; flag on -> one write;
 *     a diagnostics-write failure does NOT propagate (returns false, no throw)
 *
 * Run: node --import tsx --test server/lib/discovery-diagnostics.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  persistDiscoveryDiagnosticsEnabled,
  buildDiscoveryDiagnosticsRecord,
  persistDiscoveryDiagnostics,
  fetchStatusToOutcome,
  httpStatusFromReason,
  type DiscoveryDiagnosticsDb,
} from "./discovery-diagnostics.js";

function withFlag(value: string | undefined, fn: () => void | Promise<void>) {
  const prev = process.env.PERSIST_DISCOVERY_DIAGNOSTICS;
  if (value === undefined) delete process.env.PERSIST_DISCOVERY_DIAGNOSTICS;
  else process.env.PERSIST_DISCOVERY_DIAGNOSTICS = value;
  const restore = () => {
    if (prev === undefined) delete process.env.PERSIST_DISCOVERY_DIAGNOSTICS;
    else process.env.PERSIST_DISCOVERY_DIAGNOSTICS = prev;
  };
  const r = fn();
  if (r instanceof Promise) return r.finally(restore);
  restore();
  return r;
}

test("flag is default-ON (unset -> true) and off only on exact 'false'", () => {
  withFlag(undefined, () => assert.equal(persistDiscoveryDiagnosticsEnabled(), true));
  withFlag("true", () => assert.equal(persistDiscoveryDiagnosticsEnabled(), true));
  withFlag("1", () => assert.equal(persistDiscoveryDiagnosticsEnabled(), true));
  withFlag("false", () => assert.equal(persistDiscoveryDiagnosticsEnabled(), false));
});

test("fetchStatusToOutcome + httpStatusFromReason map correctly", () => {
  assert.equal(fetchStatusToOutcome("ok"), "fetched_ok");
  assert.equal(fetchStatusToOutcome("dead"), "fetch_failed");
  assert.equal(fetchStatusToOutcome("pending"), "discovered");
  assert.equal(fetchStatusToOutcome(null), "discovered");
  assert.equal(httpStatusFromReason("blocked_403"), 403);
  assert.equal(httpStatusFromReason("not_found_404"), 404);
  assert.equal(httpStatusFromReason("timeout"), null);
  assert.equal(httpStatusFromReason(null), null);
});

test("buildDiscoveryDiagnosticsRecord computes counts + per-URL outcomes for mixed results", () => {
  const rec = buildDiscoveryDiagnosticsRecord({
    companyId: 42,
    batchId: 2270,
    frameworkId: 25,
    candidates: [
      { url: "https://a.com/ok.pdf", fetchStatus: "ok", title: "A" },
      { url: "https://b.com/dead.pdf", fetchStatus: "dead", failureReason: "blocked_403" },
      { url: "https://c.com/dead.html", fetchStatus: "dead", failureReason: "timeout" },
      { url: "https://d.com/never", fetchStatus: "pending" },
      { url: "https://e.com/never2" }, // no status -> discovered
    ],
  });
  assert.equal(rec.urlsDiscovered, 5);
  assert.equal(rec.urlsFetchedOk, 1);
  assert.equal(rec.urlsFailed, 2);
  assert.equal(rec.candidates[0].outcome, "fetched_ok");
  assert.equal(rec.candidates[1].outcome, "fetch_failed");
  assert.equal(rec.candidates[1].httpStatus, 403);
  assert.equal(rec.candidates[2].outcome, "fetch_failed");
  assert.equal(rec.candidates[2].httpStatus, null);
  assert.equal(rec.candidates[3].outcome, "discovered");
  assert.equal(rec.candidates[4].outcome, "discovered");
});

test("persistDiscoveryDiagnostics: flag OFF -> no write, returns false", async () => {
  await withFlag("false", async () => {
    let called = 0;
    const stub: DiscoveryDiagnosticsDb = { execute: async () => { called++; return {}; } };
    const wrote = await persistDiscoveryDiagnostics(
      { companyId: 1, candidates: [{ url: "x", fetchStatus: "ok" }] },
      { db: stub }
    );
    assert.equal(wrote, false);
    assert.equal(called, 0);
  });
});

test("persistDiscoveryDiagnostics: flag ON -> exactly one write, returns true", async () => {
  await withFlag("true", async () => {
    let called = 0;
    const stub: DiscoveryDiagnosticsDb = { execute: async () => { called++; return {}; } };
    const wrote = await persistDiscoveryDiagnostics(
      { companyId: 7, batchId: 99, candidates: [{ url: "x", fetchStatus: "dead", failureReason: "timeout" }] },
      { db: stub }
    );
    assert.equal(wrote, true);
    assert.equal(called, 1);
  });
});

test("persistDiscoveryDiagnostics: a write failure does NOT propagate (returns false, no throw)", async () => {
  await withFlag("true", async () => {
    const stub: DiscoveryDiagnosticsDb = {
      execute: async () => { throw new Error("db exploded"); },
    };
    const wrote = await persistDiscoveryDiagnostics(
      { companyId: 3, candidates: [{ url: "x", fetchStatus: "ok" }] },
      { db: stub }
    );
    assert.equal(wrote, false); // swallowed, not thrown
  });
});
