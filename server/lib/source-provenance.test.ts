import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyProvenance,
  isPaywallAggregatorHost,
  hostOf,
  hostMatches,
} from "./source-provenance.js";
import { loadFetchHostPolicyFrom } from "./fetch-host-policy.js";

const policy = loadFetchHostPolicyFrom({
  regulatorHosts: ["sec.gov", "efts.sec.gov", "asx.com.au"],
  paywallAggregatorHosts: ["wsj.com", "reuters.com"],
  budgetMultipliers: { "company-owned": 2.0, regulatory: 2.0, "third-party": 1.0 },
});

test("hostOf strips www and lowercases", () => {
  assert.equal(hostOf("https://WWW.Example.com/x"), "example.com");
  assert.equal(hostOf("not a url"), "");
});

test("hostMatches does suffix (sub-domain) matching, not substring", () => {
  assert.equal(hostMatches("ir.sec.gov", "sec.gov"), true);
  assert.equal(hostMatches("sec.gov", "sec.gov"), true);
  assert.equal(hostMatches("notsec.gov", "sec.gov"), false); // not a sub-domain
  assert.equal(hostMatches("evilsec.gov.attacker.com", "sec.gov"), false);
});

test("classifyProvenance: issuer host -> company-owned (precedence over everything)", () => {
  assert.equal(
    classifyProvenance("https://ir.acme.com/report.pdf", ["acme.com"], policy),
    "company-owned",
  );
});

test("classifyProvenance: regulator host -> regulatory (from URL alone)", () => {
  assert.equal(classifyProvenance("https://www.sec.gov/Archives/x.htm", [], policy), "regulatory");
  assert.equal(classifyProvenance("https://efts.sec.gov/LATEST/search", [], policy), "regulatory");
});

test("classifyProvenance: unknown / paywall -> third-party", () => {
  assert.equal(classifyProvenance("https://www.wsj.com/a", [], policy), "third-party");
  assert.equal(classifyProvenance("https://randomblog.example/a", [], policy), "third-party");
});

test("FAIL OPEN: empty policy classifies every non-issuer host as third-party", () => {
  const empty = loadFetchHostPolicyFrom({});
  assert.equal(classifyProvenance("https://www.sec.gov/x", [], empty), "third-party");
  assert.equal(classifyProvenance("https://ir.acme.com/x", ["acme.com"], empty), "company-owned");
});

test("isPaywallAggregatorHost matches listed hosts and sub-domains; fail open when empty", () => {
  assert.equal(isPaywallAggregatorHost("wsj.com", policy), true);
  assert.equal(isPaywallAggregatorHost("blogs.reuters.com", policy), true);
  assert.equal(isPaywallAggregatorHost("acme.com", policy), false);
  assert.equal(isPaywallAggregatorHost("wsj.com", loadFetchHostPolicyFrom({})), false);
});

test("budget multiplier differentiates provenance (company-owned/regulatory > third-party)", () => {
  const mult = (url: string, issuers: string[] = []) =>
    policy.budgetMultipliers[classifyProvenance(url, issuers, policy)] ?? 1.0;
  assert.equal(mult("https://ir.acme.com/x", ["acme.com"]), 2.0);
  assert.equal(mult("https://www.sec.gov/x"), 2.0);
  assert.equal(mult("https://www.wsj.com/x"), 1.0);
});
