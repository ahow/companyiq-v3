import { test } from "node:test";
import assert from "node:assert/strict";
import {
  drainWorkerWithTimeout,
  resolveDrainTimeoutMs,
  DEFAULT_WORKER_DRAIN_TIMEOUT_MS,
  type ClosableWorker,
} from "./worker-drain.js";

// A fake BullMQ worker whose close() resolves after `closeDelayMs`, recording
// whether a graceful (force=false) or force (force=true) close was requested.
// The internal timer is unref'd so a still-pending close() never keeps the test
// process alive after the drain has already resolved via the time-box.
function fakeWorker(
  closeDelayMs: number,
  rec?: { graceful?: boolean; forced?: boolean; closeCalls?: number },
): ClosableWorker {
  return {
    close(force = false): Promise<void> {
      if (rec) {
        rec.closeCalls = (rec.closeCalls ?? 0) + 1;
        if (force) rec.forced = true; else rec.graceful = true;
      }
      return new Promise<void>((resolve) => {
        const t = setTimeout(resolve, closeDelayMs);
        (t as any).unref?.();
      });
    },
  };
}

test("drain returns 'drained' when in-flight jobs finish before the time-box", async () => {
  const rec: { graceful?: boolean; forced?: boolean } = {};
  const outcome = await drainWorkerWithTimeout(fakeWorker(10, rec), 1_000);
  assert.equal(outcome, "drained");
  assert.equal(rec.graceful, true, "attempts a graceful close(false)");
  assert.notEqual(rec.forced, true, "never force-closes on the happy path");
});

test("drain returns 'timeout' when a stuck job outlasts the time-box", async () => {
  // close() never resolves within the box -> the time-box must win.
  const outcome = await drainWorkerWithTimeout(fakeWorker(10_000), 25);
  assert.equal(outcome, "timeout");
});

test("drain requests exactly one graceful close and no force-close", async () => {
  const rec: { graceful?: boolean; forced?: boolean; closeCalls?: number } = {};
  await drainWorkerWithTimeout(fakeWorker(5, rec), 500);
  assert.equal(rec.closeCalls, 1);
  assert.equal(rec.graceful, true);
  assert.notEqual(rec.forced, true);
});

test("resolveDrainTimeoutMs: default when env var is unset", () => {
  assert.equal(resolveDrainTimeoutMs({} as NodeJS.ProcessEnv), DEFAULT_WORKER_DRAIN_TIMEOUT_MS);
});

test("resolveDrainTimeoutMs: honours a valid positive override", () => {
  assert.equal(
    resolveDrainTimeoutMs({ WORKER_DRAIN_TIMEOUT_MS: "45000" } as unknown as NodeJS.ProcessEnv),
    45_000,
  );
});

test("resolveDrainTimeoutMs: falls back on garbage / zero / negative", () => {
  const def = DEFAULT_WORKER_DRAIN_TIMEOUT_MS;
  assert.equal(resolveDrainTimeoutMs({ WORKER_DRAIN_TIMEOUT_MS: "nonsense" } as unknown as NodeJS.ProcessEnv), def);
  assert.equal(resolveDrainTimeoutMs({ WORKER_DRAIN_TIMEOUT_MS: "0" } as unknown as NodeJS.ProcessEnv), def);
  assert.equal(resolveDrainTimeoutMs({ WORKER_DRAIN_TIMEOUT_MS: "-5" } as unknown as NodeJS.ProcessEnv), def);
});
