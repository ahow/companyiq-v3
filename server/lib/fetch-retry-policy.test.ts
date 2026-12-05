import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyFetchError,
  computeBackoffDelay,
  statusOf,
} from "./fetch-retry-policy.js";

const axiosErr = (status: number) => ({ response: { status }, message: `Request failed with status code ${status}` });
const codeErr = (code: string) => ({ code, message: code });

test("hard client errors are NOT retryable (404/401/403/410/400)", () => {
  for (const s of [400, 401, 403, 404, 405, 410, 451]) {
    const c = classifyFetchError(axiosErr(s));
    assert.equal(c.retryable, false, `status ${s} should not be retryable`);
    assert.equal(c.klass, "client-error");
    assert.equal(c.status, s);
  }
});

test("429 (rate limited) IS retryable", () => {
  const c = classifyFetchError(axiosErr(429));
  assert.equal(c.retryable, true);
  assert.equal(c.klass, "rate-limited");
});

test("408 (request timeout) IS retryable", () => {
  const c = classifyFetchError(axiosErr(408));
  assert.equal(c.retryable, true);
  assert.equal(c.klass, "timeout");
});

test("5xx server errors ARE retryable", () => {
  for (const s of [500, 502, 503, 504]) {
    const c = classifyFetchError(axiosErr(s));
    assert.equal(c.retryable, true, `status ${s} should be retryable`);
    assert.equal(c.klass, "server-error");
  }
});

test("timeout error codes ARE retryable", () => {
  for (const code of ["ECONNABORTED", "ETIMEDOUT"]) {
    const c = classifyFetchError(codeErr(code));
    assert.equal(c.retryable, true);
    assert.equal(c.klass, "timeout");
  }
});

test("connection error codes ARE retryable", () => {
  for (const code of ["ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ERR_NETWORK"]) {
    const c = classifyFetchError(codeErr(code));
    assert.equal(c.retryable, true);
    assert.equal(c.klass, "connection");
  }
});

test("timeout detected from message when code absent", () => {
  const c = classifyFetchError({ message: "timeout of 40000ms exceeded" });
  assert.equal(c.retryable, true);
  assert.equal(c.klass, "timeout");
});

test("unknown bare error is treated as retryable (bounded by maxAttempts upstream)", () => {
  const c = classifyFetchError(new Error("socket hang up but no code"));
  assert.equal(c.retryable, true);
  assert.equal(c.klass, "unknown");
});

test("statusOf reads response.status or status", () => {
  assert.equal(statusOf({ response: { status: 503 } }), 503);
  assert.equal(statusOf({ status: 404 }), 404);
  assert.equal(statusOf({}), null);
});

test("computeBackoffDelay grows exponentially and is capped", () => {
  const z = { jitterMaxMs: 0, rng: () => 0 };
  assert.equal(computeBackoffDelay(0, { baseMs: 1000, capMs: 30000, ...z }), 1000);
  assert.equal(computeBackoffDelay(1, { baseMs: 1000, capMs: 30000, ...z }), 2000);
  assert.equal(computeBackoffDelay(2, { baseMs: 1000, capMs: 30000, ...z }), 4000);
  // 1000 * 2^10 = 1,024,000 but capped at 30,000
  assert.equal(computeBackoffDelay(10, { baseMs: 1000, capMs: 30000, ...z }), 30000);
});

test("computeBackoffDelay adds bounded jitter deterministically via injected rng", () => {
  const d = computeBackoffDelay(0, { baseMs: 1000, capMs: 30000, jitterMaxMs: 1500, rng: () => 0.5 });
  assert.equal(d, 1000 + 750);
});
