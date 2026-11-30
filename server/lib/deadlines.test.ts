/**
 * P0.3 — deadlines.ts unit tests (offline, pure; no DB, no network).
 * Locks in the timeout-inversion invariant: SOFT pipeline deadline < HARD pipeline
 * backstop < job watchdog, by construction and from any env configuration.
 * Run: node --import tsx --test server/lib/deadlines.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveDeadlines,
  assertDeadlineOrdering,
  DEFAULT_PIPELINE_DEADLINE_MS,
  DEFAULT_PIPELINE_FLUSH_GRACE_MS,
  DEFAULT_JOB_WATCHDOG_MARGIN_MS,
  type ResolvedDeadlines,
} from "./deadlines.js";

// Empty env → pure defaults (no process.env leakage).
const EMPTY = {} as NodeJS.ProcessEnv;

test("defaults: strictly ordered soft < hard < watchdog, prod-sized", () => {
  const d = resolveDeadlines(EMPTY);
  assert.equal(d.pipelineDeadlineMs, DEFAULT_PIPELINE_DEADLINE_MS); // 70 min
  assert.equal(d.pipelineHardTimeoutMs, DEFAULT_PIPELINE_DEADLINE_MS + DEFAULT_PIPELINE_FLUSH_GRACE_MS); // 73 min
  assert.equal(d.jobWatchdogMs, d.pipelineHardTimeoutMs + DEFAULT_JOB_WATCHDOG_MARGIN_MS); // 78 min
  assert.ok(d.pipelineDeadlineMs < d.pipelineHardTimeoutMs);
  assert.ok(d.pipelineHardTimeoutMs < d.jobWatchdogMs);
  assert.equal(d.derivedWatchdog, true);
  assert.equal(d.clampedWatchdog, false);
  assert.equal(d.warnings.length, 0);
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});

test("the invariant margin: watchdog exceeds the soft deadline by (grace + margin)", () => {
  const d = resolveDeadlines(EMPTY);
  assert.equal(
    d.jobWatchdogMs - d.pipelineDeadlineMs,
    DEFAULT_PIPELINE_FLUSH_GRACE_MS + DEFAULT_JOB_WATCHDOG_MARGIN_MS,
  );
});

test("PIPELINE_DEADLINE_MS is the primary knob; hard/watchdog derive from it", () => {
  const d = resolveDeadlines({
    PIPELINE_DEADLINE_MS: "3600000", // 60 min
    PIPELINE_FLUSH_GRACE_MS: "120000", // 2 min
    JOB_WATCHDOG_MARGIN_MS: "240000", // 4 min
  } as NodeJS.ProcessEnv);
  assert.equal(d.pipelineDeadlineMs, 3_600_000);
  assert.equal(d.pipelineHardTimeoutMs, 3_720_000);
  assert.equal(d.jobWatchdogMs, 3_960_000);
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});

test("back-compat: PIPELINE_TIMEOUT_MS is treated as the HARD backstop; soft derives below it", () => {
  const d = resolveDeadlines({ PIPELINE_TIMEOUT_MS: "4500000" } as NodeJS.ProcessEnv); // prod: 75 min
  assert.equal(d.pipelineHardTimeoutMs, 4_500_000); // echoed exactly (isolation tests rely on this)
  assert.equal(d.pipelineDeadlineMs, 4_500_000 - DEFAULT_PIPELINE_FLUSH_GRACE_MS); // 72 min
  assert.ok(d.pipelineDeadlineMs < d.pipelineHardTimeoutMs);
  assert.ok(d.jobWatchdogMs > d.pipelineHardTimeoutMs);
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});

test("PROD INVERSION is auto-corrected: watchdog 55m <= pipeline hard 75m is clamped UP (no inversion)", () => {
  // The exact batch-2780 production config that caused the inversion.
  const d = resolveDeadlines({
    PIPELINE_TIMEOUT_MS: "4500000", // 75 min pipeline
    JOB_TIMEOUT_MS: "3300000", // 55 min watchdog — BELOW the pipeline → the bug
  } as NodeJS.ProcessEnv);
  assert.equal(d.pipelineHardTimeoutMs, 4_500_000);
  assert.equal(d.clampedWatchdog, true);
  assert.equal(d.derivedWatchdog, true);
  assert.ok(d.jobWatchdogMs > d.pipelineHardTimeoutMs, "watchdog must end up ABOVE the pipeline hard backstop");
  assert.equal(d.jobWatchdogMs, d.pipelineHardTimeoutMs + DEFAULT_JOB_WATCHDOG_MARGIN_MS);
  assert.equal(d.warnings.length, 1);
  assert.match(d.warnings[0], /clamped UP/);
  // Resolved config is valid even though the raw env was inverted.
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});

test("PROD CONFIG lock: {PIPELINE_TIMEOUT_MS:4500000, JOB_TIMEOUT_MS:3300000} resolves to EXACTLY 72/75/80", () => {
  // Locks the "production will actually get 72/75/80" guarantee against the exact
  // env values deployed on companyiq.online. If anyone changes the flush-grace or
  // watchdog-margin defaults, or the back-compat derivation, this test fails loudly.
  const d = resolveDeadlines({
    PIPELINE_TIMEOUT_MS: "4500000", // 75 min (hard backstop)
    JOB_TIMEOUT_MS: "3300000", // 55 min (below hard → clamped up)
  } as NodeJS.ProcessEnv);
  assert.equal(d.pipelineDeadlineMs, 4_320_000, "SOFT must be 72 min (75 - 3 flush grace)");
  assert.equal(d.pipelineHardTimeoutMs, 4_500_000, "HARD must be 75 min (== PIPELINE_TIMEOUT_MS)");
  assert.equal(d.jobWatchdogMs, 4_800_000, "WATCHDOG must be 80 min (75 + 5 margin)");
  assert.equal(d.clampedWatchdog, true);
  // Minutes, for human sanity: 72 / 75 / 80.
  assert.equal(d.pipelineDeadlineMs / 60000, 72);
  assert.equal(d.pipelineHardTimeoutMs / 60000, 75);
  assert.equal(d.jobWatchdogMs / 60000, 80);
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});

test("an explicit watchdog ABOVE the hard backstop is honoured (not clamped)", () => {
  const d = resolveDeadlines({
    PIPELINE_DEADLINE_MS: "4200000", // 70 min → hard 73 min
    JOB_TIMEOUT_MS: "6000000", // 100 min — safely above the hard backstop
  } as NodeJS.ProcessEnv);
  assert.equal(d.jobWatchdogMs, 6_000_000);
  assert.equal(d.derivedWatchdog, false);
  assert.equal(d.clampedWatchdog, false);
  assert.equal(d.warnings.length, 0);
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});

test("JOB_TIMEOUT_BOOST-style env is irrelevant; only the resolved ordering matters", () => {
  // Sanity: the production boost env would be JOB_TIMEOUT_MS * 2 in worker.ts; the
  // base watchdog here must still be > the hard backstop regardless.
  const d = resolveDeadlines({ PIPELINE_DEADLINE_MS: "4200000" } as NodeJS.ProcessEnv);
  assert.ok(d.jobWatchdogMs > d.pipelineHardTimeoutMs);
});

test("assertDeadlineOrdering THROWS on a hand-constructed inversion (fail-fast guard)", () => {
  const inverted: ResolvedDeadlines = {
    pipelineDeadlineMs: 4_500_000, // 75 min
    pipelineHardTimeoutMs: 4_680_000, // 78 min
    pipelineFlushGraceMs: 180_000,
    jobWatchdogMs: 3_300_000, // 55 min — BELOW the hard backstop: the inversion
    jobWatchdogMarginMs: 300_000,
    derivedWatchdog: false,
    clampedWatchdog: false,
    warnings: [],
  };
  assert.throws(() => assertDeadlineOrdering(inverted), /inversion|watchdog/i);
});

test("assertDeadlineOrdering THROWS when the hard backstop is not above the soft deadline", () => {
  const noGrace: ResolvedDeadlines = {
    pipelineDeadlineMs: 4_200_000,
    pipelineHardTimeoutMs: 4_200_000, // equal → no flush grace: invalid
    pipelineFlushGraceMs: 0,
    jobWatchdogMs: 4_500_000,
    jobWatchdogMarginMs: 300_000,
    derivedWatchdog: true,
    clampedWatchdog: false,
    warnings: [],
  };
  assert.throws(() => assertDeadlineOrdering(noGrace), /inversion|backstop|grace/i);
});

test("malformed / non-positive env values fall back to defaults safely", () => {
  const d = resolveDeadlines({
    PIPELINE_DEADLINE_MS: "not-a-number",
    PIPELINE_FLUSH_GRACE_MS: "0",
    JOB_WATCHDOG_MARGIN_MS: "-5",
  } as NodeJS.ProcessEnv);
  assert.equal(d.pipelineDeadlineMs, DEFAULT_PIPELINE_DEADLINE_MS);
  assert.equal(d.pipelineFlushGraceMs, DEFAULT_PIPELINE_FLUSH_GRACE_MS);
  assert.equal(d.jobWatchdogMarginMs, DEFAULT_JOB_WATCHDOG_MARGIN_MS);
  assert.doesNotThrow(() => assertDeadlineOrdering(d));
});
