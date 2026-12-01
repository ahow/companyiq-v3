import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkOpenRouterFallbackRate,
  alertOnOpenRouterError,
  isAuthError,
  isCreditOrAuthError,
  __resetOpenRouterAlertDedupForTests,
  OPENROUTER_RATE_ALERT_KIND,
  OPENROUTER_ERROR_ALERT_KIND,
  type AlertSender,
} from "./openrouter-alert.js";

/** A capturing mock alert sender. */
function mockSender() {
  const calls: Array<{ kind: string; provider?: string; message: string }> = [];
  const setAlert: AlertSender = (opts) => { calls.push(opts); };
  return { calls, setAlert };
}

// ─── Rate check ───────────────────────────────────────────────────────────────

test("rate check FIRES when openrouter share strictly exceeds 10%", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkOpenRouterFallbackRate({
    getCounts: async () => ({ total: 100, openrouter: 15 }), // 15% > 10%
    setAlert,
    threshold: 0.10,
    minSample: 20,
    now: () => 1_000,
  });
  assert.equal(res.exceeded, true);
  assert.equal(res.fired, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, OPENROUTER_RATE_ALERT_KIND);
  assert.match(calls[0].message, /15\/100/);
});

test("rate check does NOT fire at exactly 10% (not strictly greater)", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkOpenRouterFallbackRate({
    getCounts: async () => ({ total: 100, openrouter: 10 }), // 10% == threshold
    setAlert,
    threshold: 0.10,
    minSample: 20,
    now: () => 1_000,
  });
  assert.equal(res.exceeded, false);
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);
});

test("rate check does NOT fire below 10%", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkOpenRouterFallbackRate({
    getCounts: async () => ({ total: 100, openrouter: 5 }), // 5%
    setAlert,
    threshold: 0.10,
    minSample: 20,
    now: () => 1_000,
  });
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);
});

test("rate check suppressed below minimum sample even if share is high", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkOpenRouterFallbackRate({
    getCounts: async () => ({ total: 2, openrouter: 1 }), // 50% but tiny sample
    setAlert,
    threshold: 0.10,
    minSample: 20,
    now: () => 1_000,
  });
  assert.equal(res.exceeded, true);
  assert.equal(res.belowMinSample, true);
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);
});

test("rate check handles zero traffic without firing", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkOpenRouterFallbackRate({
    getCounts: async () => ({ total: 0, openrouter: 0 }),
    setAlert,
    threshold: 0.10,
    minSample: 20,
    now: () => 1_000,
  });
  assert.equal(res.share, 0);
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);
});

// ─── Error alert ──────────────────────────────────────────────────────────────

test("openrouter 402 (credit) error triggers the error alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 402, message: "Payment Required" };
  const fired = await alertOnOpenRouterError(err, { setAlert, now: () => 2_000 });
  assert.equal(fired, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, OPENROUTER_ERROR_ALERT_KIND);
  assert.equal(calls[0].provider, "openrouter");
});

test("openrouter insufficient-credits message triggers the error alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { response: { data: { error: { message: "Insufficient balance" } } } };
  const fired = await alertOnOpenRouterError(err, { setAlert, now: () => 2_000 });
  assert.equal(fired, true);
  assert.equal(calls.length, 1);
});

test("openrouter 401 (auth) error triggers the error alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 401, message: "No auth credentials found" };
  assert.equal(isAuthError(err), true);
  const fired = await alertOnOpenRouterError(err, { setAlert, now: () => 2_000 });
  assert.equal(fired, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, OPENROUTER_ERROR_ALERT_KIND);
});

test("openrouter 403 (auth) error triggers the error alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 403, message: "Forbidden" };
  const fired = await alertOnOpenRouterError(err, { setAlert, now: () => 2_000 });
  assert.equal(fired, true);
  assert.equal(calls.length, 1);
});

test("a non-credit / non-auth error does NOT trigger the alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 500, message: "Internal Server Error" };
  assert.equal(isCreditOrAuthError(err), false);
  const fired = await alertOnOpenRouterError(err, { setAlert, now: () => 2_000 });
  assert.equal(fired, false);
  assert.equal(calls.length, 0);
});

test("a 429 rate-limit error does NOT trigger the credit/auth alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 429, message: "Too Many Requests" };
  const fired = await alertOnOpenRouterError(err, { setAlert, now: () => 2_000 });
  assert.equal(fired, false);
  assert.equal(calls.length, 0);
});

// ─── Dedup / rate-limiting ────────────────────────────────────────────────────

test("error alert is deduped within the dedup window (once per hour per kind)", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 402, message: "Payment Required" };
  const dedupMs = 3_600_000;
  const first = await alertOnOpenRouterError(err, { setAlert, dedupMs, now: () => 0 });
  const second = await alertOnOpenRouterError(err, { setAlert, dedupMs, now: () => 60_000 }); // +1min
  assert.equal(first, true);
  assert.equal(second, false); // suppressed
  assert.equal(calls.length, 1);
  // After the window elapses it can fire again.
  const third = await alertOnOpenRouterError(err, { setAlert, dedupMs, now: () => dedupMs + 1 });
  assert.equal(third, true);
  assert.equal(calls.length, 2);
});
