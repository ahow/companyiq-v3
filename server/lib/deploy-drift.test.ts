import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decideDrift,
  driftIssueTitle,
  driftIssueBody,
  runDeployDriftMonitor,
  type MainRef,
  type ContextState,
  type IssueApi,
} from "./deploy-drift.js";

const SHA = "151e20cee03b3f04a08ba859d871068d442b26f9";
const REQUIRED = ["companyiq-v3 - worker", "companyiq-v3 - app"];

function mainRef(ageMinutes: number, nowMs = Date.now()): MainRef {
  return { sha: SHA, committedAtMs: nowMs - ageMinutes * 60000 };
}

// ─── decideDrift (pure core) ─────────────────────────────────────────────────────

test("decideDrift: both contexts success → deployed, no alert", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(120, now), { "companyiq-v3 - worker": "success", "companyiq-v3 - app": "success" }, now, REQUIRED, 20);
  assert.equal(d.deployed, true);
  assert.equal(d.shouldAlert, false);
  assert.equal(d.problemContexts.length, 0);
});

test("decideDrift: missing context past grace → alert naming the context", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(45, now), { "companyiq-v3 - worker": "success" }, now, REQUIRED, 20);
  assert.equal(d.shouldAlert, true);
  assert.equal(d.deployed, false);
  assert.equal(d.problemContexts.length, 1);
  assert.equal(d.problemContexts[0].context, "companyiq-v3 - app");
  assert.equal(d.problemContexts[0].state, "missing");
  assert.match(d.message, /companyiq-v3 - app/);
  assert.match(d.message, /45 min/);
  assert.match(d.message, new RegExp(SHA.slice(0, 7)));
});

test("decideDrift: failed context past grace → alert", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(30, now), { "companyiq-v3 - worker": "success", "companyiq-v3 - app": "failure" }, now, REQUIRED, 20);
  assert.equal(d.shouldAlert, true);
  assert.equal(d.problemContexts[0].state, "failure");
});

test("decideDrift: missing context WITHIN grace → waiting, no alert", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(5, now), { "companyiq-v3 - worker": "success" }, now, REQUIRED, 20);
  assert.equal(d.shouldAlert, false);
  assert.equal(d.waiting, true);
  assert.match(d.message, /within 20-min grace/);
});

test("decideDrift: exactly at threshold is NOT over (strictly greater)", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(20, now), {}, now, REQUIRED, 20);
  assert.equal(d.shouldAlert, false);
  assert.equal(d.waiting, true);
});

test("decideDrift: pending context past grace → alert", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(60, now), { "companyiq-v3 - worker": "pending", "companyiq-v3 - app": "pending" }, now, REQUIRED, 20);
  assert.equal(d.shouldAlert, true);
  assert.equal(d.problemContexts.length, 2);
});

test("issue title/body name sha and contexts", () => {
  const now = Date.now();
  const d = decideDrift(mainRef(45, now), { "companyiq-v3 - worker": "success" }, now, REQUIRED, 20);
  assert.equal(driftIssueTitle(d.shortSha), `Deploy drift: main ${SHA.slice(0, 7)} not deployed`);
  const body = driftIssueBody(d);
  assert.match(body, /companyiq-v3 - app/);
  assert.match(body, new RegExp(SHA));
});

// ─── runDeployDriftMonitor (orchestration with injected deps) ───────────────────

function mockIssues(openNum: number | null = null) {
  const calls: string[] = [];
  let open = openNum;
  const api: IssueApi = {
    findOpenDriftIssue: async () => open,
    createIssue: async (t) => { calls.push(`create:${t}`); open = 123; return 123; },
    updateIssue: async (n, t) => { calls.push(`update:${n}`); },
    commentIssue: async (n) => { calls.push(`comment:${n}`); },
    closeIssue: async (n) => { calls.push(`close:${n}`); open = null; },
  };
  return { api, calls };
}

const states = (s: Record<string, ContextState>) => async () => s;

test("monitor: drift past grace, no existing issue → creates issue, alerted", async () => {
  const now = Date.now();
  const m = mockIssues(null);
  const res = await runDeployDriftMonitor({
    token: "x", now: () => now, requiredContexts: REQUIRED, thresholdMinutes: 20,
    getMainRef: async () => mainRef(45, now),
    getContextStates: states({ "companyiq-v3 - worker": "success" }),
    issueApi: m.api,
  });
  assert.equal(res.alerted, true);
  assert.equal(res.issueNumber, 123);
  assert.ok(m.calls.some((c) => c.startsWith("create:Deploy drift")));
});

test("monitor: drift with existing issue → updates, no duplicate", async () => {
  const now = Date.now();
  const m = mockIssues(55);
  const res = await runDeployDriftMonitor({
    token: "x", now: () => now, requiredContexts: REQUIRED, thresholdMinutes: 20,
    getMainRef: async () => mainRef(45, now),
    getContextStates: states({}),
    issueApi: m.api,
  });
  assert.equal(res.alerted, true);
  assert.equal(res.issueNumber, 55);
  assert.deepEqual(m.calls, ["update:55"]);
});

test("monitor: deployed with open issue → closes it (self-heal), not alerted", async () => {
  const now = Date.now();
  const m = mockIssues(55);
  const res = await runDeployDriftMonitor({
    token: "x", now: () => now, requiredContexts: REQUIRED, thresholdMinutes: 20,
    getMainRef: async () => mainRef(120, now),
    getContextStates: states({ "companyiq-v3 - worker": "success", "companyiq-v3 - app": "success" }),
    issueApi: m.api,
  });
  assert.equal(res.alerted, false);
  assert.ok(m.calls.includes("comment:55"));
  assert.ok(m.calls.includes("close:55"));
});

test("monitor: within grace → no issue action", async () => {
  const now = Date.now();
  const m = mockIssues(null);
  const res = await runDeployDriftMonitor({
    token: "x", now: () => now, requiredContexts: REQUIRED, thresholdMinutes: 20,
    getMainRef: async () => mainRef(5, now),
    getContextStates: states({}),
    issueApi: m.api,
  });
  assert.equal(res.alerted, false);
  assert.equal(m.calls.length, 0);
});

test("monitor: no token → hadError, no network", async () => {
  const res = await runDeployDriftMonitor({ token: "" });
  assert.equal(res.hadError, true);
  assert.equal(res.decision, null);
});

test("monitor: GitHub read failure → hadError", async () => {
  const res = await runDeployDriftMonitor({
    token: "x",
    getMainRef: async () => { throw new Error("HTTP 500"); },
    getContextStates: states({}),
    issueApi: mockIssues().api,
  });
  assert.equal(res.hadError, true);
});
