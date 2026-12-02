import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateDrift,
  runDeployDriftMonitor,
  deployDriftAlertKind,
  type MainRef,
  type AlertSender,
  type AlertClearer,
} from "./deploy-drift.js";

const SHA_A = "151e20cee03b3f04a08ba859d871068d442b26f9";
const SHA_B = "0a316e7000000000000000000000000000000000";

function mainRef(ageMinutes: number, sha = SHA_A, nowMs = Date.now()): MainRef {
  return { sha, committedAtMs: nowMs - ageMinutes * 60000 };
}

/** Capturing mock alert sender + clearer. */
function mockAlerts() {
  const set: Array<{ kind: string; provider?: string; message: string }> = [];
  const cleared: Array<{ kind: string; provider?: string }> = [];
  const setAlert: AlertSender = (opts) => { set.push(opts); };
  const clearAlert: AlertClearer = (kind, provider) => { cleared.push({ kind, provider }); };
  return { set, cleared, setAlert, clearAlert };
}

// ─── evaluateDrift (pure core) ──────────────────────────────────────────────────

test("evaluateDrift: in sync → no alert", () => {
  const now = Date.now();
  const ev = evaluateDrift("worker", mainRef(120, SHA_A, now), SHA_A, now, 20);
  assert.equal(ev.drifted, false);
  assert.equal(ev.shouldAlert, false);
  assert.match(ev.message, /in sync/);
});

test("evaluateDrift: drifted but within grace window → no alert", () => {
  const now = Date.now();
  const ev = evaluateDrift("worker", mainRef(5, SHA_A, now), SHA_B, now, 20);
  assert.equal(ev.drifted, true);
  assert.equal(ev.shouldAlert, false);
  assert.equal(ev.driftAgeMin, 5);
  assert.match(ev.message, /within 20-min grace/);
});

test("evaluateDrift: drifted past threshold → alert names services, short SHAs, age", () => {
  const now = Date.now();
  const ev = evaluateDrift("app", mainRef(45, SHA_A, now), SHA_B, now, 20);
  assert.equal(ev.drifted, true);
  assert.equal(ev.shouldAlert, true);
  assert.equal(ev.driftAgeMin, 45);
  assert.match(ev.message, /app/);
  assert.match(ev.message, new RegExp(SHA_A.slice(0, 7)));
  assert.match(ev.message, new RegExp(SHA_B.slice(0, 7)));
  assert.match(ev.message, /45 min/);
});

test("evaluateDrift: exactly at threshold is NOT over (strictly greater)", () => {
  const now = Date.now();
  const ev = evaluateDrift("worker", mainRef(20, SHA_A, now), SHA_B, now, 20);
  assert.equal(ev.shouldAlert, false);
});

test("evaluateDrift: unknown running commit → error, no alert", () => {
  const now = Date.now();
  const ev = evaluateDrift("worker", mainRef(120, SHA_A, now), null, now, 20);
  assert.ok(ev.error);
  assert.equal(ev.shouldAlert, false);
});

// ─── deployDriftAlertKind ───────────────────────────────────────────────────────

test("deployDriftAlertKind: per-service namespacing", () => {
  assert.equal(deployDriftAlertKind("worker"), "deploy_drift:worker");
  assert.equal(deployDriftAlertKind("App"), "deploy_drift:app");
});

// ─── runDeployDriftMonitor (orchestration with injected deps) ───────────────────

const SERVICES = [{ name: "worker", id: "w-id" }, { name: "app", id: "a-id" }];

test("runDeployDriftMonitor: all in sync → clears alerts, no raise, exit-clean", async () => {
  const now = Date.now();
  const a = mockAlerts();
  const res = await runDeployDriftMonitor({
    now: () => now,
    thresholdMinutes: 20,
    services: SERVICES,
    getMainRef: () => mainRef(120, SHA_A, now),
    getRunningCommit: async () => SHA_A,
    setAlert: a.setAlert,
    clearAlert: a.clearAlert,
  });
  assert.equal(res.hadError, false);
  assert.equal(res.alertsActive, 0);
  assert.equal(a.set.length, 0);
  // both services cleared (self-heal)
  assert.deepEqual(a.cleared.map((c) => c.kind).sort(), ["deploy_drift:app", "deploy_drift:worker"]);
});

test("runDeployDriftMonitor: one service drifting past threshold → raises that alert only", async () => {
  const now = Date.now();
  const a = mockAlerts();
  const res = await runDeployDriftMonitor({
    now: () => now,
    thresholdMinutes: 20,
    services: SERVICES,
    getMainRef: () => mainRef(45, SHA_A, now),
    getRunningCommit: async (id) => (id === "a-id" ? SHA_B : SHA_A), // app drifted, worker in sync
    setAlert: a.setAlert,
    clearAlert: a.clearAlert,
  });
  assert.equal(res.alertsActive, 1);
  assert.equal(a.set.length, 1);
  assert.equal(a.set[0].kind, "deploy_drift:app");
  assert.match(a.set[0].message, /app/);
  // worker was in sync → cleared
  assert.ok(a.cleared.some((c) => c.kind === "deploy_drift:worker"));
});

test("runDeployDriftMonitor: drift within grace → neither raise nor clear", async () => {
  const now = Date.now();
  const a = mockAlerts();
  const res = await runDeployDriftMonitor({
    now: () => now,
    thresholdMinutes: 20,
    services: [{ name: "worker", id: "w-id" }],
    getMainRef: () => mainRef(5, SHA_A, now),
    getRunningCommit: async () => SHA_B,
    setAlert: a.setAlert,
    clearAlert: a.clearAlert,
  });
  assert.equal(res.alertsActive, 0);
  assert.equal(a.set.length, 0);
  assert.equal(a.cleared.length, 0);
});

test("runDeployDriftMonitor: Railway error for a service → hadError, no false clear", async () => {
  const now = Date.now();
  const a = mockAlerts();
  const res = await runDeployDriftMonitor({
    now: () => now,
    thresholdMinutes: 20,
    services: [{ name: "worker", id: "w-id" }],
    getMainRef: () => mainRef(120, SHA_A, now),
    getRunningCommit: async () => { throw new Error("HTTP 500"); },
    setAlert: a.setAlert,
    clearAlert: a.clearAlert,
  });
  assert.equal(res.hadError, true);
  assert.equal(a.set.length, 0);
  assert.equal(a.cleared.length, 0); // did NOT clear what it couldn't verify
});

test("runDeployDriftMonitor: git read failure → hadError, no evaluations", async () => {
  const a = mockAlerts();
  const res = await runDeployDriftMonitor({
    services: SERVICES,
    getMainRef: () => { throw new Error("not a git repo"); },
    getRunningCommit: async () => SHA_A,
    setAlert: a.setAlert,
    clearAlert: a.clearAlert,
  });
  assert.equal(res.hadError, true);
  assert.equal(res.evaluations.length, 0);
  assert.equal(res.mainRef, null);
});
