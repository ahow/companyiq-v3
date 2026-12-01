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
  alertOnProviderCreditAuthError,
  providerCreditAuthAlertKind,
  checkDeepSeekBalanceDaily,
  parseDeepSeekUsdBalance,
  __resetDeepSeekBalanceGateForTests,
  DEEPSEEK_LOW_BALANCE_ALERT_KIND,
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

// ─── Direct-provider (DeepSeek / GLM-z.ai) credit/auth alert ────────────────────

test("DeepSeek direct 402 (credit) fires provider alert with no-auto-recharge note", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 402, message: "Insufficient Balance" };
  const fired = await alertOnProviderCreditAuthError(err, "deepseek", { setAlert, now: () => 1 });
  assert.equal(fired, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, providerCreditAuthAlertKind("deepseek"));
  assert.equal(calls[0].kind, "provider_credit_auth_error:deepseek");
  assert.equal(calls[0].provider, "deepseek");
  assert.match(calls[0].message, /NO auto-recharge/i);
  assert.match(calls[0].message, /402/);
});

test("DeepSeek direct 401 (auth) fires provider alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 401, message: "Authentication Fails" };
  const fired = await alertOnProviderCreditAuthError(err, "deepseek", { setAlert, now: () => 1 });
  assert.equal(fired, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /401\/403/);
});

test("GLM (z.ai) direct 403 (auth) fires provider alert namespaced per provider", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 403, message: "Forbidden" };
  const fired = await alertOnProviderCreditAuthError(err, "glm-4.6-zai", { setAlert, now: () => 1 });
  assert.equal(fired, true);
  assert.equal(calls[0].kind, "provider_credit_auth_error:glm-4.6-zai");
  // glm is not in the no-auto-recharge set → no recharge note
  assert.doesNotMatch(calls[0].message, /NO auto-recharge/i);
});

test("a non-credit/non-auth provider error does NOT fire the provider alert", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const fired = await alertOnProviderCreditAuthError({ status: 500, message: "boom" }, "deepseek", { setAlert, now: () => 1 });
  assert.equal(fired, false);
  assert.equal(calls.length, 0);
});

test("provider alert dedups per provider but different providers are independent", async () => {
  __resetOpenRouterAlertDedupForTests();
  const { calls, setAlert } = mockSender();
  const err = { status: 402, message: "Insufficient Balance" };
  const dedupMs = 3_600_000;
  const d1 = await alertOnProviderCreditAuthError(err, "deepseek", { setAlert, dedupMs, now: () => 0 });
  const d2 = await alertOnProviderCreditAuthError(err, "deepseek", { setAlert, dedupMs, now: () => 60_000 });
  const g1 = await alertOnProviderCreditAuthError(err, "glm-4.6-zai", { setAlert, dedupMs, now: () => 60_000 });
  assert.equal(d1, true);
  assert.equal(d2, false); // deepseek suppressed within window
  assert.equal(g1, true);  // glm independent kind → fires
  assert.equal(calls.length, 2);
});

// ─── DeepSeek low-balance check ─────────────────────────────────────────────────

test("parseDeepSeekUsdBalance picks the USD row", () => {
  const n = parseDeepSeekUsdBalance({ is_available: true, balance_infos: [
    { currency: "CNY", total_balance: "100.00" },
    { currency: "USD", total_balance: "7.50" },
  ]});
  assert.equal(n, 7.5);
});

test("balance check FIRES when USD balance is below threshold", async () => {
  __resetOpenRouterAlertDedupForTests();
  __resetDeepSeekBalanceGateForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkDeepSeekBalanceDaily({
    fetchBalance: async () => ({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "5.00" }] }),
    threshold: 10,
    setAlert,
    now: () => 1_000,
  });
  assert.equal(res.ran, true);
  assert.equal(res.usdBalance, 5);
  assert.equal(res.belowThreshold, true);
  assert.equal(res.fired, true);
  assert.equal(calls[0].kind, DEEPSEEK_LOW_BALANCE_ALERT_KIND);
  assert.match(calls[0].message, /NO auto-recharge/i);
});

test("balance check does NOT fire when balance is above threshold", async () => {
  __resetOpenRouterAlertDedupForTests();
  __resetDeepSeekBalanceGateForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkDeepSeekBalanceDaily({
    fetchBalance: async () => ({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "50.00" }] }),
    threshold: 10,
    setAlert,
    now: () => 1_000,
  });
  assert.equal(res.ran, true);
  assert.equal(res.belowThreshold, false);
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);
});

test("balance check FIRES when is_available is false even if balance is high", async () => {
  __resetOpenRouterAlertDedupForTests();
  __resetDeepSeekBalanceGateForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkDeepSeekBalanceDaily({
    fetchBalance: async () => ({ is_available: false, balance_infos: [{ currency: "USD", total_balance: "999.00" }] }),
    threshold: 10,
    setAlert,
    now: () => 1_000,
  });
  assert.equal(res.fired, true);
  assert.match(calls[0].message, /NOT available/i);
});

test("balance check skips gracefully when unconfigured (fetch returns null)", async () => {
  __resetOpenRouterAlertDedupForTests();
  __resetDeepSeekBalanceGateForTests();
  const { calls, setAlert } = mockSender();
  const res = await checkDeepSeekBalanceDaily({
    fetchBalance: async () => null,
    setAlert,
    now: () => 1_000,
  });
  assert.equal(res.ran, false);
  assert.equal(res.skippedReason, "unconfigured");
  assert.equal(res.fired, false);
  assert.equal(calls.length, 0);
});

test("balance check self-throttles to the daily interval; force bypasses", async () => {
  __resetOpenRouterAlertDedupForTests();
  __resetDeepSeekBalanceGateForTests();
  const { calls, setAlert } = mockSender();
  const fetchBalance = async () => ({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "1.00" }] });
  const intervalMs = 86_400_000;
  const r1 = await checkDeepSeekBalanceDaily({ fetchBalance, threshold: 10, setAlert, intervalMs, dedupMs: 0, now: () => 0 });
  const r2 = await checkDeepSeekBalanceDaily({ fetchBalance, threshold: 10, setAlert, intervalMs, dedupMs: 0, now: () => 3_600_000 }); // +1h
  assert.equal(r1.ran, true);
  assert.equal(r2.ran, false);
  assert.equal(r2.skippedReason, "interval-not-elapsed");
  // force runs even within the interval
  const r3 = await checkDeepSeekBalanceDaily({ fetchBalance, threshold: 10, setAlert, intervalMs, dedupMs: 0, force: true, now: () => 3_600_001 });
  assert.equal(r3.ran, true);
});
