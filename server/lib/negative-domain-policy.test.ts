/**
 * Tests for the framework-level negative_domains block-list
 * (server/lib/negative-domain-policy.ts) and its wiring into classifyProvenance.
 *
 * Proves a document hosted on a blocked domain (klover.ai, supplied as mock
 * framework DATA — NOT hard-coded in the matcher) is blocked / not counted as the
 * company's own disclosure.
 *
 * Run with:  npx tsx --test server/lib/negative-domain-policy.test.ts
 * (No DB, no prod.)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isDomainBlockedByNegativeList,
  matchedNegativeDomain,
  normalizeNegativeDomains,
} from "./negative-domain-policy.js";
import { classifyProvenance } from "./provenance.js";

// Framework DATA (would come from frameworks.negative_domains). Mocked here.
const framework = { negativeDomains: ["klover.ai"] };

test("isDomainBlockedByNegativeList: blocks the bare blocked domain", () => {
  assert.equal(isDomainBlockedByNegativeList("klover.ai", framework), true);
  assert.equal(isDomainBlockedByNegativeList("https://klover.ai/about", framework), true);
});

test("isDomainBlockedByNegativeList: blocks every sub-domain of the blocked domain", () => {
  assert.equal(isDomainBlockedByNegativeList("www.klover.ai", framework), true);
  assert.equal(isDomainBlockedByNegativeList("ir.klover.ai", framework), true);
  assert.equal(isDomainBlockedByNegativeList("https://blog.klover.ai/post/1", framework), true);
});

test("isDomainBlockedByNegativeList: does NOT block an unrelated domain that merely contains the label", () => {
  // registrable domain is evil.com, not klover.ai
  assert.equal(isDomainBlockedByNegativeList("klover.ai.evil.com", framework), false);
  assert.equal(isDomainBlockedByNegativeList("example.com", framework), false);
});

test("isDomainBlockedByNegativeList: empty / absent block-list blocks nothing (fail-open)", () => {
  assert.equal(isDomainBlockedByNegativeList("klover.ai", { negativeDomains: [] }), false);
  assert.equal(isDomainBlockedByNegativeList("klover.ai", { negativeDomains: null }), false);
  assert.equal(isDomainBlockedByNegativeList("klover.ai", {}), false);
  assert.equal(isDomainBlockedByNegativeList("", framework), false);
});

test("matchedNegativeDomain: returns the matched registrable entry (for audit) or null", () => {
  assert.equal(matchedNegativeDomain("ir.klover.ai", framework), "klover.ai");
  assert.equal(matchedNegativeDomain("example.com", framework), null);
});

test("normalizeNegativeDomains: de-dupes and reduces entries to registrable domains", () => {
  const set = normalizeNegativeDomains(["https://www.klover.ai/x", "klover.ai", "KLOVER.AI"]);
  assert.deepEqual([...set], ["klover.ai"]);
});

test("classifyProvenance: a document on a blocked domain is NEVER issuer (blocked → third_party)", () => {
  const res = classifyProvenance({
    url: "https://klover.ai/newsroom/some-article",
    companyName: "Example Corp",
    companyDomain: "example.com",
    negativeDomains: ["klover.ai"],
  });
  assert.equal(res.provenance, "third_party");
  assert.equal(/blocked by framework negative_domains \(klover\.ai\)/.test(res.reason), true);
});

test("classifyProvenance: block beats even an (accidental) issuer-domain match", () => {
  // Even if the blocked domain were ALSO listed as the company domain, the block
  // wins — a negative_domains entry can never be promoted to issuer.
  const res = classifyProvenance({
    url: "https://klover.ai/report.pdf",
    companyName: "Example Corp",
    companyDomain: "klover.ai",
    negativeDomains: ["klover.ai"],
  });
  assert.equal(res.provenance, "third_party");
  assert.equal(/blocked by framework negative_domains/.test(res.reason), true);
});

test("classifyProvenance: without the block-list the same host is NOT force-blocked", () => {
  const res = classifyProvenance({
    url: "https://klover.ai/newsroom/some-article",
    companyName: "Example Corp",
    companyDomain: "example.com",
  });
  // No negative_domains supplied → the Rule 0 block does not fire.
  assert.equal(/blocked by framework negative_domains/.test(res.reason), false);
});
