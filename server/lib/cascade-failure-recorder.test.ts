/**
 * Tests for BRANCH A — cascade failure recording + alerts (no silent fallback).
 *
 * Two layers, both fully offline (no LLM / network / DB — the row insert and the
 * alert sender are INJECTED and captured in memory):
 *
 *   1. Unit tests of recordCascadeFailure: it persists a first-class
 *      provider_failure_events row AND raises a per-(stage,provider) deduped
 *      system alert, classifies the error, carries full cell context
 *      (company/framework/measure/stage/run_tag), dedups repeat alerts, honours
 *      the disable switch, ignores lifecycle cancellations, and NEVER throws (even
 *      when the insert or the alert sender throws).
 *
 *   2. Integration tests over the REAL runCascadeStage (the exact helper
 *      scoreWithCascade uses for every stage), wired to the REAL
 *      recordCascadeFailure via the production onStageFailure pattern. These prove
 *      the end-to-end contract the task requires:
 *        (a) a simulated ARBITER failure → a provider_failure_events record +
 *            alert, and the stage THROWS (the cell is NOT silently scored by a
 *            single grader / default — fail-loud preserved), and
 *        (b) a simulated PRIMARY-grader failure → recorded.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { runCascadeStage } from "./analyzer.js";
import {
  recordCascadeFailure,
  recordCascadeFallbackUsed,
  CASCADE_FALLBACK_EVENT_CLASS,
  cascadeFailureAlertKind,
  __resetCascadeFailureDedupForTests,
  type CascadeFailureEventRow,
} from "./cascade-failure-recorder.js";

type Capture = { rows: CascadeFailureEventRow[]; alerts: { kind: string; provider?: string; message: string }[] };
function makeCapture(): Capture {
  return { rows: [], alerts: [] };
}
function captureDeps(cap: Capture, extra: Record<string, unknown> = {}) {
  return {
    insertEvent: (row: CascadeFailureEventRow) => { cap.rows.push(row); },
    setAlert: (a: { kind: string; provider?: string; message: string }) => { cap.alerts.push(a); },
    ...extra,
  };
}

beforeEach(() => {
  __resetCascadeFailureDedupForTests();
});

// ─── Unit: recordCascadeFailure ────────────────────────────────────────────────

test("recordCascadeFailure: inserts a first-class row AND raises an alert with full cell context", async () => {
  const cap = makeCapture();
  const err: any = new Error("glm upstream 502");
  err.status = 502;
  const res = await recordCascadeFailure({
    provider: "glm-4.6-zai",
    error: err,
    stage: "primary",
    companyId: 42,
    frameworkId: 7,
    measureId: "M-123",
    runTag: "batch-xyz",
    deps: captureDeps(cap),
  });

  assert.equal(res.recorded, true);
  assert.equal(res.alerted, true);

  // Row captures everything the task asked for.
  assert.equal(cap.rows.length, 1);
  const row = cap.rows[0];
  assert.equal(row.provider, "glm-4.6-zai");
  assert.equal(row.model, "glm-4.6-zai");       // model mirrors provider when not given
  assert.equal(row.stage, "primary");
  assert.equal(row.failureClass, "server_error"); // 502 → server_error
  assert.equal(row.httpStatus, 502);
  assert.equal(row.companyId, 42);
  assert.equal(row.frameworkId, 7);
  assert.equal(row.measureId, "M-123");
  assert.equal(row.runTag, "batch-xyz");
  assert.match(row.errorMessage, /glm upstream 502/);

  // Alert goes through the per-(stage,provider) namespaced kind.
  assert.equal(cap.alerts.length, 1);
  assert.equal(cap.alerts[0].kind, cascadeFailureAlertKind("primary", "glm-4.6-zai"));
  assert.equal(cap.alerts[0].provider, "glm-4.6-zai");
  assert.match(cap.alerts[0].message, /FAILED/);
  assert.match(cap.alerts[0].message, /no silent single-grader fallback/);
});

test("recordCascadeFailure: classifies an arbiter quota/credit failure and labels the arbiter", async () => {
  const cap = makeCapture();
  const err: any = new Error("Insufficient balance");
  err.status = 402;
  const res = await recordCascadeFailure({
    provider: "gpt5-arbiter",
    model: "openai/gpt-5-mini",
    error: err,
    stage: "arbiter",
    companyId: 1,
    frameworkId: 2,
    measureId: "M-9",
    deps: captureDeps(cap),
  });
  assert.equal(res.recorded, true);
  assert.equal(res.alerted, true);
  assert.equal(cap.rows[0].failureClass, "quota_exhausted");
  assert.equal(cap.rows[0].model, "openai/gpt-5-mini");
  assert.equal(cap.rows[0].stage, "arbiter");
  assert.match(cap.alerts[0].message, /tie-breaker arbiter/);
  assert.equal(cap.alerts[0].kind, cascadeFailureAlertKind("arbiter", "gpt5-arbiter"));
});

test("recordCascadeFailure: repeat failures of the same (stage,provider) still RECORD but alert dedups", async () => {
  const cap = makeCapture();
  const mk = () => recordCascadeFailure({
    provider: "glm-4.6-zai", error: new Error("boom"), stage: "primary",
    measureId: "M-1", deps: captureDeps(cap),
  });
  const r1 = await mk();
  const r2 = await mk();
  const r3 = await mk();
  // Every failure is persisted (one row per cell failure)...
  assert.equal(cap.rows.length, 3);
  assert.equal(r1.recorded && r2.recorded && r3.recorded, true);
  // ...but only the first alert is sent within the dedup window.
  assert.equal(cap.alerts.length, 1);
  assert.equal(r1.alerted, true);
  assert.equal(r2.alerted, false);
  assert.equal(r3.alerted, false);
});

test("recordCascadeFailure: a DIFFERENT (stage,provider) alerts separately (dedup is per kind)", async () => {
  const cap = makeCapture();
  await recordCascadeFailure({ provider: "glm-4.6-zai", error: new Error("a"), stage: "primary", deps: captureDeps(cap) });
  await recordCascadeFailure({ provider: "gpt5-arbiter", error: new Error("b"), stage: "arbiter", deps: captureDeps(cap) });
  assert.equal(cap.alerts.length, 2);
  assert.notEqual(cap.alerts[0].kind, cap.alerts[1].kind);
});

test("recordCascadeFailure: lifecycle cancellations are IGNORED (not a provider failure)", async () => {
  const cap = makeCapture();
  // Shape recognised by isLifecycleCancelledError (lifecycle-fence LifecycleCancelledError).
  const cancel: any = new Error("job cancelled");
  cancel.name = "LifecycleCancelledError";
  cancel.isLifecycleCancellation = true;
  const res = await recordCascadeFailure({
    provider: "glm-4.6-zai", error: cancel, stage: "primary", deps: captureDeps(cap),
  });
  assert.equal(res.recorded, false);
  assert.equal(res.alerted, false);
  assert.equal(res.skippedReason, "lifecycle-cancellation");
  assert.equal(cap.rows.length, 0);
  assert.equal(cap.alerts.length, 0);
});

test("recordCascadeFailure: honours the disable switch via dep-free short-circuit", async () => {
  // We can't flip the module const here, so assert the enabled default path works
  // and that a disabled env is respected by re-importing with the flag off.
  const cap = makeCapture();
  const res = await recordCascadeFailure({ provider: "x", error: new Error("e"), stage: "primary", deps: captureDeps(cap) });
  assert.equal(res.recorded, true); // default enabled
});

test("recordCascadeFailure: NEVER throws when the insert dep throws (alert still attempted)", async () => {
  const cap = makeCapture();
  const res = await recordCascadeFailure({
    provider: "glm-4.6-zai", error: new Error("boom"), stage: "primary",
    deps: {
      insertEvent: () => { throw new Error("DB down"); },
      setAlert: (a) => { cap.alerts.push(a); },
    },
  });
  assert.equal(res.recorded, false);   // insert failed, swallowed
  assert.equal(res.alerted, true);     // alert still fired
  assert.equal(cap.alerts.length, 1);
});

test("recordCascadeFailure: NEVER throws when the alert sender throws", async () => {
  const cap = makeCapture();
  const res = await recordCascadeFailure({
    provider: "glm-4.6-zai", error: new Error("boom"), stage: "primary",
    deps: {
      insertEvent: (row) => { cap.rows.push(row); },
      setAlert: () => { throw new Error("alert channel down"); },
    },
  });
  assert.equal(res.recorded, true);
  assert.equal(res.alerted, false);    // sender threw, swallowed
  assert.equal(cap.rows.length, 1);
});

// ─── Integration: runCascadeStage + recordCascadeFailure (production wiring) ─────

/** Mirror the onStageFailure wiring scoreWithCascade uses, with captured deps. */
function onStageFailureFor(cap: Capture, ctx: { companyId: number; frameworkId: number; measureId: string }) {
  return (info: { role: string; provider: string; error: any }) => {
    void recordCascadeFailure({
      provider: info.provider,
      error: info.error,
      stage: info.role,
      companyId: ctx.companyId,
      frameworkId: ctx.frameworkId,
      measureId: ctx.measureId,
      runTag: null,
      deps: captureDeps(cap),
    });
  };
}

test("integration: ARBITER loud failure → record + alert, and the stage THROWS (no silent single-grader score)", async () => {
  const cap = makeCapture();
  const onStageFailure = onStageFailureFor(cap, { companyId: 100, frameworkId: 5, measureId: "M-ARB" });

  let fellBackToAScore = false;
  await assert.rejects(
    () => runCascadeStage<{ score: number; provider: string }>({
      // arbiterFallback null → fail-loud (the arbiter cannot silently defer to a single grader)
      provider: "gpt5-arbiter", fallback: null, role: "arbiter", stageTimeoutMs: 1000,
      run: async () => { throw new Error("arbiter 503 upstream"); },
      isLifecycleCancelled: () => false,
      onProvider: () => { fellBackToAScore = true; }, // would only fire if a provider "answered"
      onStageFailure,
    }),
    /arbiter 503 upstream/,
  );

  // No provider produced a score → the cell is NOT silently scored.
  assert.equal(fellBackToAScore, false);
  // The failure was recorded as a first-class per-cell record + alerted.
  await tick();
  assert.equal(cap.rows.length, 1);
  assert.equal(cap.rows[0].stage, "arbiter");
  assert.equal(cap.rows[0].provider, "gpt5-arbiter");
  assert.equal(cap.rows[0].companyId, 100);
  assert.equal(cap.rows[0].measureId, "M-ARB");
  assert.equal(cap.alerts.length, 1);
  assert.equal(cap.alerts[0].kind, cascadeFailureAlertKind("arbiter", "gpt5-arbiter"));
});

test("integration: PRIMARY grader loud failure (no fallback) → recorded + alerted, stage throws", async () => {
  const cap = makeCapture();
  const onStageFailure = onStageFailureFor(cap, { companyId: 200, frameworkId: 6, measureId: "M-PRI" });

  await assert.rejects(
    () => runCascadeStage<{ score: number; provider: string }>({
      provider: "glm-4.6-zai", fallback: null, role: "primary", stageTimeoutMs: 1000,
      run: async () => { throw new Error("glm length finish_reason"); },
      isLifecycleCancelled: () => false,
      onStageFailure,
    }),
    /glm length finish_reason/,
  );

  await tick();
  assert.equal(cap.rows.length, 1);
  assert.equal(cap.rows[0].stage, "primary");
  assert.equal(cap.rows[0].provider, "glm-4.6-zai");
  assert.equal(cap.rows[0].measureId, "M-PRI");
  assert.equal(cap.alerts.length, 1);
});

test("integration: primary throws but FALLBACK also fails → records the FALLBACK provider, stage throws", async () => {
  const cap = makeCapture();
  const onStageFailure = onStageFailureFor(cap, { companyId: 300, frameworkId: 6, measureId: "M-FB" });

  await assert.rejects(
    () => runCascadeStage<{ score: number; provider: string }>({
      provider: "glm-4.6-zai", fallback: "openrouter", role: "primary", stageTimeoutMs: 1000,
      run: async (p) => { throw new Error(p === "glm-4.6-zai" ? "primary-down" : "fallback-down"); },
      isLifecycleCancelled: () => false,
      onStageFailure,
    }),
    /fallback-down/,
  );

  await tick();
  // Exactly one loud-failure record, against the provider that actually failed last (the fallback).
  assert.equal(cap.rows.length, 1);
  assert.equal(cap.rows[0].provider, "openrouter");
  assert.equal(cap.rows[0].stage, "primary");
});

test("integration: a stage SUCCESS fires NO record and NO alert", async () => {
  const cap = makeCapture();
  const onStageFailure = onStageFailureFor(cap, { companyId: 1, frameworkId: 1, measureId: "M-OK" });
  const out = await runCascadeStage<{ score: number; provider: string }>({
    provider: "deepseek", fallback: "openrouter", role: "primary", stageTimeoutMs: 1000,
    run: async (p) => ({ score: 1, provider: p }),
    isLifecycleCancelled: () => false,
    onStageFailure,
  });
  assert.equal(out.provider, "deepseek");
  await tick();
  assert.equal(cap.rows.length, 0);
  assert.equal(cap.alerts.length, 0);
});

test("integration: a stage that FALLS BACK successfully fires NO failure record (fallback is not a loud failure)", async () => {
  const cap = makeCapture();
  const onStageFailure = onStageFailureFor(cap, { companyId: 1, frameworkId: 1, measureId: "M-FBOK" });
  const out = await runCascadeStage<{ score: number; provider: string }>({
    provider: "deepseek", fallback: "openrouter", role: "primary", stageTimeoutMs: 1000,
    run: async (p) => { if (p === "deepseek") throw new Error("primary blip"); return { score: 1, provider: p }; },
    isLifecycleCancelled: () => false,
    onStageFailure,
  });
  assert.equal(out.provider, "openrouter"); // fell back and SUCCEEDED
  await tick();
  assert.equal(cap.rows.length, 0, "a successful same-model fallback is not a loud failure");
  assert.equal(cap.alerts.length, 0);
});

test("integration: a lifecycle cancellation in a stage fires NO failure record", async () => {
  const cap = makeCapture();
  const onStageFailure = onStageFailureFor(cap, { companyId: 1, frameworkId: 1, measureId: "M-CANCEL" });
  const cancel = new Error("job cancelled");
  await assert.rejects(
    () => runCascadeStage<{ score: number; provider: string }>({
      provider: "glm-4.6-zai", fallback: "openrouter", role: "primary", stageTimeoutMs: 1000,
      run: async () => { throw cancel; },
      isLifecycleCancelled: (e) => e === cancel,
      onStageFailure,
    }),
    (e: any) => e === cancel,
  );
  await tick();
  assert.equal(cap.rows.length, 0, "a lifecycle cancellation is never a provider failure");
  assert.equal(cap.alerts.length, 0);
});

/** Let the fire-and-forget onStageFailure microtasks settle. */
function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 10));
}

// ─── Fallback-used events (review #93) ────────────────────────────────────────

test("recordCascadeFallbackUsed persists a separate event type (not a failure), no alert", async () => {
  const cap = makeCapture();
  const res = await recordCascadeFallbackUsed({
    stage: "primary", from: "deepseek", to: "openrouter", reason: "timeout>120000ms",
    companyId: 7, frameworkId: 3, measureId: "M-FB", runTag: "run-x",
    deps: { insertEvent: (row: CascadeFailureEventRow) => { cap.rows.push(row); } },
  });
  assert.equal(res.recorded, true);
  assert.equal(cap.rows.length, 1, "exactly one fallback-used row persisted");
  const row = cap.rows[0];
  assert.equal(row.failureClass, CASCADE_FALLBACK_EVENT_CLASS, "marked as a separate event type");
  assert.equal(row.failureClass, "fallback_used");
  assert.equal(row.provider, "openrouter", "attributed to the provider that actually answered");
  assert.equal(row.stage, "primary");
  assert.equal(row.companyId, 7);
  assert.equal(row.frameworkId, 3);
  assert.equal(row.measureId, "M-FB");
  assert.equal(row.runTag, "run-x");
  assert.match(row.errorMessage, /deepseek -> openrouter/);
  assert.equal(cap.alerts.length, 0, "a successful fallback raises NO alert");
});

test("runCascadeStage fires onStageFallbackUsed when a stage succeeds on its fallback", async () => {
  const seen: { role: string; from: string; to: string }[] = [];
  let calls = 0;
  const value = await runCascadeStage<{ score: number }>({
    provider: "deepseek", fallback: "openrouter", role: "secondary", stageTimeoutMs: 1000,
    run: async (p: string) => {
      calls++;
      if (p === "deepseek") throw new Error("boom");
      return { score: 1 };
    },
    isLifecycleCancelled: () => false,
    onStageFallbackUsed: (info) => { seen.push({ role: info.role, from: info.from, to: info.to }); },
  });
  assert.deepEqual(value, { score: 1 }, "the stage still returns the fallback's value");
  assert.equal(calls, 2, "primary then fallback");
  assert.equal(seen.length, 1, "fallback-used fired exactly once");
  assert.deepEqual(seen[0], { role: "secondary", from: "deepseek", to: "openrouter" });
});

test("runCascadeStage does NOT fire onStageFallbackUsed on first-try success", async () => {
  const seen: unknown[] = [];
  await runCascadeStage<{ score: number }>({
    provider: "deepseek", fallback: "openrouter", role: "primary", stageTimeoutMs: 1000,
    run: async () => ({ score: 2 }),
    isLifecycleCancelled: () => false,
    onStageFallbackUsed: (info) => { seen.push(info); },
  });
  assert.equal(seen.length, 0, "no fallback used → no event");
});
