/**
 * Tests for the shared IR-hosting-domain policy + framework alternative/subsidiary
 * own-domain matching (server/lib/ir-hosting-policy.ts) and the alternative-domain
 * wiring into classifyProvenance.
 *
 * All company/domain specifics are supplied as MOCK framework DATA — none are
 * hard-coded in the matcher. No DB, no prod.
 *
 * Run with:  npx tsx --test server/lib/ir-hosting-policy.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isSharedIrHost,
  isAlternativeOwnDomain,
  decideSharedIrHost,
  isOwnDisclosureHost,
} from "./ir-hosting-policy.js";
import { classifyProvenance } from "./provenance.js";

// Framework-level DATA (mock). Would come from framework config / rows.
const sharedIrHosts = ["q4cdn.com", "gcs-web.com"];
const alternativeDomains = ["unicreditgroup.eu", "atmeta.com"];

// ── (a) shared IR host NOT own-disclosure by whole-domain alone ───────────────
test("(a) q4cdn.com is recognised as a shared IR host", () => {
  assert.equal(isSharedIrHost("https://s24.q4cdn.com/123/files/report.pdf", sharedIrHosts), true);
  assert.equal(isSharedIrHost("q4cdn.com", sharedIrHosts), true);
});

test("(a) gcs-web.com is recognised as a shared IR host (Item 7e)", () => {
  // Two production companies had gcs-web.com (a third-party IR-hosting/aggregator
  // domain that serves many issuers under per-issuer subdomains, e.g.
  // neurocrine.gcs-web.com, targaresources.gcs-web.com) wrongly stored as their
  // own domain. It must be recognised as a shared IR host so the whole-domain
  // rule never promotes it to own-disclosure.
  assert.equal(isSharedIrHost("https://neurocrine.gcs-web.com/investors/sec-filings", sharedIrHosts), true);
  assert.equal(isSharedIrHost("gcs-web.com", sharedIrHosts), true);
  assert.equal(
    decideSharedIrHost({ hostOrUrl: "https://targaresources.gcs-web.com/x/doc.pdf", sharedIrHosts }),
    "reject-shared-unverified",
  );
});

test("(a) a doc on q4cdn.com is NOT own-disclosure by whole-domain alone", () => {
  assert.equal(
    isOwnDisclosureHost({
      hostOrUrl: "https://s24.q4cdn.com/382246808/files/doc.pdf",
      sharedIrHosts,
      companyDomain: "example.com",
      alternativeDomains,
      // neither linked-from-verified-IR nor names-issuer
    }),
    false,
  );
  assert.equal(
    decideSharedIrHost({ hostOrUrl: "https://s24.q4cdn.com/x/doc.pdf", sharedIrHosts }),
    "reject-shared-unverified",
  );
});

// ── (b) shared IR host IS counted when linked from verified IR OR names issuer ─
test("(b) q4cdn.com doc IS own-disclosure when linked from the verified IR site", () => {
  assert.equal(
    isOwnDisclosureHost({
      hostOrUrl: "https://s24.q4cdn.com/382246808/files/doc.pdf",
      sharedIrHosts,
      linkedFromVerifiedIr: true,
    }),
    true,
  );
  assert.equal(
    decideSharedIrHost({ hostOrUrl: "https://s24.q4cdn.com/x/doc.pdf", sharedIrHosts, linkedFromVerifiedIr: true }),
    "accept-own",
  );
});

test("(b) q4cdn.com doc IS own-disclosure when the document names the company as issuer", () => {
  assert.equal(
    isOwnDisclosureHost({
      hostOrUrl: "https://s24.q4cdn.com/382246808/files/doc.pdf",
      sharedIrHosts,
      documentNamesIssuer: true,
    }),
    true,
  );
  assert.equal(
    decideSharedIrHost({ hostOrUrl: "https://s24.q4cdn.com/x/doc.pdf", sharedIrHosts, documentNamesIssuer: true }),
    "accept-own",
  );
});

// ── (c) alternative/subsidiary domains ARE own-disclosure once in framework DATA ─
test("(c) a doc on unicreditgroup.eu is own-disclosure once present in alternative-domain DATA", () => {
  assert.equal(isAlternativeOwnDomain("https://www.unicreditgroup.eu/en/report.pdf", alternativeDomains), true);
  assert.equal(
    isOwnDisclosureHost({ hostOrUrl: "https://www.unicreditgroup.eu/en/report.pdf", alternativeDomains, sharedIrHosts }),
    true,
  );
});

test("(c) a doc on atmeta.com is own-disclosure once present in alternative-domain DATA", () => {
  assert.equal(isAlternativeOwnDomain("https://about.atmeta.com/news/x", alternativeDomains), true);
  assert.equal(
    isOwnDisclosureHost({ hostOrUrl: "https://about.atmeta.com/news/x", alternativeDomains, sharedIrHosts }),
    true,
  );
});

test("(c) an alternative domain NOT in the DATA is not own-disclosure", () => {
  assert.equal(isAlternativeOwnDomain("https://unrelated.com/x", alternativeDomains), false);
  assert.equal(
    isOwnDisclosureHost({ hostOrUrl: "https://unrelated.com/x", alternativeDomains, sharedIrHosts, companyDomain: "example.com" }),
    false,
  );
});

// shared-host precedence: a domain that is BOTH alternative-listed AND a shared IR
// host is still governed by the shared-host rule.
test("shared-host rule wins over an alternative-domain listing for the same domain", () => {
  assert.equal(
    isOwnDisclosureHost({
      hostOrUrl: "https://s24.q4cdn.com/x/doc.pdf",
      sharedIrHosts,
      alternativeDomains: ["q4cdn.com"], // even if mis-listed as alternative
    }),
    false,
  );
});

// ── classifyProvenance wiring ─────────────────────────────────────────────────
test("classifyProvenance: alternative domain (unicreditgroup.eu) is classified issuer by whole-domain", () => {
  const res = classifyProvenance({
    url: "https://www.unicreditgroup.eu/en/investors/report.pdf",
    companyName: "Example Group",
    companyDomain: "example.com",
    alternativeDomains,
  });
  assert.equal(res.provenance, "issuer");
});

test("classifyProvenance: atmeta.com alternative domain is classified issuer by whole-domain", () => {
  const res = classifyProvenance({
    url: "https://about.atmeta.com/news/report",
    companyName: "Example Co",
    companyDomain: "example.com",
    alternativeDomains,
  });
  assert.equal(res.provenance, "issuer");
});

test("classifyProvenance: q4cdn.com is NOT promoted to issuer by whole-domain even if mis-listed as alternative", () => {
  const res = classifyProvenance({
    url: "https://s24.q4cdn.com/382246808/files/doc.pdf",
    companyName: "Example Co",
    companyDomain: "example.com",
    alternativeDomains: ["q4cdn.com"],
    sharedIrHosts,
  });
  assert.notEqual(res.reason, "hostname matches company domain (q4cdn.com)");
  // It must not be promoted to issuer via the whole-domain alternative listing.
  assert.equal(res.provenance === "issuer" && /matches company domain \(q4cdn\.com\)/.test(res.reason), false);
});
