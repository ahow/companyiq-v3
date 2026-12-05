import { test } from "node:test";
import assert from "node:assert/strict";
import {
  loadFetchHostPolicyFrom,
  resolveSecUserAgent,
  EMPTY_FETCH_HOST_POLICY,
} from "./fetch-host-policy.js";

test("loader FAILS OPEN on junk input (null, string, number, array)", () => {
  for (const junk of [null, undefined, "x", 42, []]) {
    const p = loadFetchHostPolicyFrom(junk as unknown);
    assert.deepEqual(p.regulatorHosts, []);
    assert.deepEqual(p.paywallAggregatorHosts, []);
    assert.deepEqual(p.rateLimitMsPerHost, {});
    assert.deepEqual(p.budgetMultipliers, {});
  }
});

test("loader normalises host lists (lowercase, trimmed) and drops _comment keys", () => {
  const p = loadFetchHostPolicyFrom({
    regulatorHosts: ["SEC.gov", "  asx.com.au ", "_comment", 5],
    rateLimitMsPerHost: { _comment: "x", "SEC.gov": 150, bad: "nope" },
    budgetMultipliers: { regulatory: 2, "third-party": 1 },
  });
  assert.deepEqual(p.regulatorHosts, ["sec.gov", "asx.com.au"]);
  assert.equal(p.rateLimitMsPerHost["sec.gov"], 150);
  assert.ok(!("_comment" in p.rateLimitMsPerHost));
  assert.ok(!("bad" in p.rateLimitMsPerHost)); // non-numeric dropped
  assert.equal(p.budgetMultipliers["regulatory"], 2);
});

test("resolveSecUserAgent precedence: SEC_USER_AGENT env wins", () => {
  const p = loadFetchHostPolicyFrom({ secUserAgent: { app: "App", contact: "a@b.com" } });
  assert.equal(resolveSecUserAgent(p, { SEC_USER_AGENT: "Whole UA x@y.com" } as any), "Whole UA x@y.com");
});

test("resolveSecUserAgent uses SEC_UA_APP/CONTACT then config parts", () => {
  const p = loadFetchHostPolicyFrom({ secUserAgent: { app: "CfgApp", contact: "cfg@x.com" } });
  assert.equal(resolveSecUserAgent(p, { SEC_UA_APP: "EnvApp" } as any), "EnvApp cfg@x.com");
  assert.equal(resolveSecUserAgent(p, {} as any), "CfgApp cfg@x.com");
});

test("resolveSecUserAgent never returns empty even with empty policy", () => {
  const ua = resolveSecUserAgent(EMPTY_FETCH_HOST_POLICY, {} as any);
  assert.ok(ua.length > 0);
  assert.ok(ua.includes(" ")); // '<app> <contact>'
});
