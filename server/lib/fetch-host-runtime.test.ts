import { test } from "node:test";
import assert from "node:assert/strict";
import {
  minIntervalForHost,
  reserveHostSlot,
  decideCircuit,
  canRequestHost,
  recordHostFailure,
  recordHostSuccess,
  resetFetchHostRuntime,
  type CircuitConfig,
  type CircuitState,
} from "./fetch-host-runtime.js";
import { loadFetchHostPolicyFrom } from "./fetch-host-policy.js";

const policy = loadFetchHostPolicyFrom({
  rateLimitMsPerHost: { "sec.gov": 150, "efts.sec.gov": 150 },
});

// ─── Pacing (SEC Fair Access) ────────────────────────────────────────────────

test("minIntervalForHost returns the SEC interval, 0 for unpaced hosts", () => {
  assert.equal(minIntervalForHost("www.sec.gov", policy), 150);
  assert.equal(minIntervalForHost("efts.sec.gov", policy), 150);
  assert.equal(minIntervalForHost("example.com", policy), 0);
});

test("reserveHostSlot spaces successive SEC requests by the min interval", () => {
  resetFetchHostRuntime();
  const url = "https://www.sec.gov/a";
  // First request at t=1000 goes immediately.
  assert.equal(reserveHostSlot(url, policy, 1000), 0);
  // Second request at t=1000 must wait 150ms (next slot at 1150).
  assert.equal(reserveHostSlot(url, policy, 1000), 150);
  // Third request at t=1000 queues behind that (next slot 1300 => wait 300).
  assert.equal(reserveHostSlot(url, policy, 1000), 300);
  // A request after the window has passed waits 0.
  assert.equal(reserveHostSlot(url, policy, 5000), 0);
});

test("reserveHostSlot never paces an unlisted host (fail open)", () => {
  resetFetchHostRuntime();
  const url = "https://example.com/a";
  assert.equal(reserveHostSlot(url, policy, 0), 0);
  assert.equal(reserveHostSlot(url, policy, 0), 0);
});

// ─── Time-windowed circuit breaker (must auto-reset, never lock SEC out) ──────

const cfg: CircuitConfig = { failureThreshold: 3, windowMs: 10_000, cooldownMs: 5_000 };

test("decideCircuit: closed -> open after threshold -> half-open after cooldown", () => {
  const closed: CircuitState = { failures: [], openedAt: null };
  assert.equal(decideCircuit(closed, cfg, 0), "closed");
  const open: CircuitState = { failures: [1, 2, 3], openedAt: 1000 };
  assert.equal(decideCircuit(open, cfg, 1000), "open");
  assert.equal(decideCircuit(open, cfg, 1000 + 4999), "open");
  // After cooldown it is HALF-OPEN (a probe is allowed) — NOT a permanent lockout.
  assert.equal(decideCircuit(open, cfg, 1000 + 5000), "half-open");
});

test("canRequestHost opens after threshold failures then auto re-probes after cooldown", () => {
  resetFetchHostRuntime();
  const url = "https://www.sec.gov/x";
  // Below threshold: still allowed.
  recordHostFailure(url, cfg, 0);
  recordHostFailure(url, cfg, 1);
  assert.equal(canRequestHost(url, cfg, 2), true);
  // Hit threshold (3rd failure) -> circuit opens.
  recordHostFailure(url, cfg, 3);
  assert.equal(canRequestHost(url, cfg, 4), false, "circuit should be OPEN");
  // Still blocked during cooldown (circuit opened at t=3; cooldown ends at 5003).
  assert.equal(canRequestHost(url, cfg, 3 + 4999), false);
  // After cooldown: a half-open probe is allowed (SEC not locked out for the run).
  assert.equal(canRequestHost(url, cfg, 3 + 5000), true, "should half-open after cooldown");
});

test("recordHostSuccess closes the circuit immediately", () => {
  resetFetchHostRuntime();
  const url = "https://www.sec.gov/y";
  recordHostFailure(url, cfg, 0);
  recordHostFailure(url, cfg, 1);
  recordHostFailure(url, cfg, 2);
  assert.equal(canRequestHost(url, cfg, 3), false);
  recordHostSuccess(url);
  assert.equal(canRequestHost(url, cfg, 3), true, "success should close the circuit");
});

test("failureThreshold <= 0 disables the breaker (fail open)", () => {
  resetFetchHostRuntime();
  const off: CircuitConfig = { failureThreshold: 0, windowMs: 1, cooldownMs: 1 };
  const url = "https://www.sec.gov/z";
  for (let i = 0; i < 10; i++) recordHostFailure(url, off, i);
  assert.equal(canRequestHost(url, off, 11), true);
});

test("old failures outside the window do not accumulate to open the circuit", () => {
  resetFetchHostRuntime();
  const url = "https://www.sec.gov/w";
  recordHostFailure(url, cfg, 0);
  recordHostFailure(url, cfg, 1);
  // This failure is far outside the 10s window — the earlier two are evicted.
  recordHostFailure(url, cfg, 100_000);
  assert.equal(canRequestHost(url, cfg, 100_001), true, "stale failures must not trip the breaker");
});
