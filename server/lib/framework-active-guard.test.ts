/**
 * BRANCH D — framework selection guard tests.
 *
 * Proves: with the guard ENABLED and no experiment tag, scoring an INACTIVE
 * framework (id 27, is_active=false) in a normal run is REFUSED; tagging the run
 * as an experiment allows it; an ACTIVE framework (id 26) is unaffected; and the
 * guard is reversible (OFF by default → never refuses).
 *
 * Uses a mocked framework store returning is_active flags. No DB, no production.
 *
 * Run with:  npx tsx --test server/lib/framework-active-guard.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateFrameworkActiveGuard,
  assertFrameworkScorable,
  InactiveFrameworkError,
  isExperimentRun,
  isExperimentRunTag,
  frameworkActiveGuardEnabled,
} from "./framework-active-guard.js";

// Mocked framework store (mirrors production state at investigation time): id 27
// inactive (AI Management clarified v5), id 26 active (Physical Climate), id 21
// inactive (AI Management v4).
const MOCK_FRAMEWORKS: Record<number, { id: number; name: string; isActive: boolean }> = {
  21: { id: 21, name: "AI Management v4", isActive: false },
  26: { id: 26, name: "Physical Climate Resilience v3.1", isActive: true },
  27: { id: 27, name: "AI Management clarified v5", isActive: false },
};
function getFrameworkByIdMock(id: number) {
  return MOCK_FRAMEWORKS[id] ?? null;
}

test("guard ON + normal run + inactive framework 27 → REFUSED, message names id 27 and how to proceed", () => {
  const decision = evaluateFrameworkActiveGuard({
    framework: getFrameworkByIdMock(27),
    frameworkId: 27,
    guardEnabled: true,
    experiment: { allowInactiveFramework: false, runTag: null },
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "inactive-framework");
  assert.match(decision.message ?? "", /id 27/);
  assert.match(decision.message ?? "", /activate|experiment/i);
});

test("guard ON + inactive framework 27 + experiment run-tag → ALLOWED", () => {
  const decision = evaluateFrameworkActiveGuard({
    framework: getFrameworkByIdMock(27),
    frameworkId: 27,
    guardEnabled: true,
    experiment: { runTag: "experiment:grader_paired_compare" },
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "experiment");
});

test("guard ON + inactive framework 27 + explicit allowInactiveFramework → ALLOWED", () => {
  const decision = evaluateFrameworkActiveGuard({
    framework: getFrameworkByIdMock(27),
    frameworkId: 27,
    guardEnabled: true,
    experiment: { allowInactiveFramework: true },
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "experiment");
});

test("guard ON + ACTIVE framework 26 + normal run → ALLOWED (active framework unaffected)", () => {
  const decision = evaluateFrameworkActiveGuard({
    framework: getFrameworkByIdMock(26),
    frameworkId: 26,
    guardEnabled: true,
    experiment: { allowInactiveFramework: false, runTag: null },
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "active");
});

test("guard OFF (default) + inactive framework 27 + normal run → ALLOWED (reversible; merging changes nothing)", () => {
  const decision = evaluateFrameworkActiveGuard({
    framework: getFrameworkByIdMock(27),
    frameworkId: 27,
    guardEnabled: false,
    experiment: { allowInactiveFramework: false, runTag: null },
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "guard-disabled");
});

test("guard ON + unknown active-state (null) → ALLOWED (fail-open; only explicit false blocks)", () => {
  const decision = evaluateFrameworkActiveGuard({
    framework: { id: 99, name: "legacy", isActive: null as any },
    frameworkId: 99,
    guardEnabled: true,
    experiment: { allowInactiveFramework: false, runTag: null },
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "unknown-active-state");
});

test("assertFrameworkScorable throws InactiveFrameworkError for a refused run", () => {
  assert.throws(
    () =>
      assertFrameworkScorable({
        framework: getFrameworkByIdMock(27),
        frameworkId: 27,
        guardEnabled: true,
        experiment: { allowInactiveFramework: false, runTag: null },
      }),
    (err: unknown) => err instanceof InactiveFrameworkError && (err as InactiveFrameworkError).frameworkId === 27,
  );
  // allowed run does not throw
  assert.doesNotThrow(() =>
    assertFrameworkScorable({ framework: getFrameworkByIdMock(26), frameworkId: 26, guardEnabled: true, experiment: false }),
  );
});

test("isExperimentRunTag recognises the established experiment: run-tag convention", () => {
  assert.equal(isExperimentRunTag("experiment:grader_paired_compare"), true);
  assert.equal(isExperimentRunTag("experiment"), true);
  assert.equal(isExperimentRunTag("EXPERIMENT:Foo"), true);
  assert.equal(isExperimentRunTag("prod-run"), false);
  assert.equal(isExperimentRunTag(""), false);
  assert.equal(isExperimentRunTag(null), false);
});

test("isExperimentRun honours explicit allowInactiveFramework and the run tag", () => {
  assert.equal(isExperimentRun({ allowInactiveFramework: true, runTag: null }), true);
  assert.equal(isExperimentRun({ runTag: "experiment:x" }), true);
  assert.equal(isExperimentRun({ allowInactiveFramework: false, runTag: "prod" }), false);
});

test("frameworkActiveGuardEnabled: default OFF; opt-in via 1/true/on/yes", () => {
  const prev = process.env.FRAMEWORK_ACTIVE_GUARD;
  delete process.env.FRAMEWORK_ACTIVE_GUARD;
  assert.equal(frameworkActiveGuardEnabled(), false, "default OFF");
  for (const v of ["1", "true", "on", "yes", "TRUE"]) {
    process.env.FRAMEWORK_ACTIVE_GUARD = v;
    assert.equal(frameworkActiveGuardEnabled(), true, `opt-in via ${v}`);
  }
  process.env.FRAMEWORK_ACTIVE_GUARD = "false";
  assert.equal(frameworkActiveGuardEnabled(), false);
  if (prev === undefined) delete process.env.FRAMEWORK_ACTIVE_GUARD;
  else process.env.FRAMEWORK_ACTIVE_GUARD = prev;
});

// --- Batch-creation gate (PR #95 review): the /analyze route evaluates the SAME
// pure guard upfront before creating the batch, with experiment signals
// { allowInactiveFramework } from the request body. These lock that contract.
test("batch-create gate: guard ON + inactive framework → REFUSED upfront (one message)", () => {
  const d = evaluateFrameworkActiveGuard({
    framework: { id: 27, name: "AI Mgmt (old)", isActive: false },
    frameworkId: 27,
    guardEnabled: true,
    experiment: { allowInactiveFramework: false },
  });
  assert.equal(d.allowed, false);
  assert.equal(d.reason, "inactive-framework");
  assert.match(d.message ?? "", /inactive/i);
});

test("batch-create gate: allowInactiveFramework=true bypasses (experiment batch)", () => {
  const d = evaluateFrameworkActiveGuard({
    framework: { id: 27, name: "AI Mgmt (old)", isActive: false },
    frameworkId: 27,
    guardEnabled: true,
    experiment: { allowInactiveFramework: true },
  });
  assert.equal(d.allowed, true);
  assert.equal(d.reason, "experiment");
});

test("batch-create gate: active framework proceeds", () => {
  const d = evaluateFrameworkActiveGuard({
    framework: { id: 26, name: "Physical Climate Resilience", isActive: true },
    frameworkId: 26,
    guardEnabled: true,
    experiment: { allowInactiveFramework: false },
  });
  assert.equal(d.allowed, true);
  assert.equal(d.reason, "active");
});
