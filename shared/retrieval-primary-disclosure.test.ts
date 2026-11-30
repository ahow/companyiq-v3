// C2 — Junk-filter + primary-disclosure-tier unit tests for the
// RETRIEVAL_PRIMARY_DISCLOSURE profile group's shared classifier. Pure, DB-free,
// deterministic — mirrors the labelled splits behind /home/ubuntu/ciq_rerun/retr.py.
//
// Run: node --import tsx --test shared/retrieval-primary-disclosure.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  junkKind,
  isJunkDoc,
  isPrimaryDisclosureTier,
  regDomain,
  hostOf,
  normUrl,
  isFilingHost,
  editionYear,
  disclosureFamilyKey,
  supersededEditionDocIndexes,
} from "./retrieval-primary-disclosure.js";

// ── C2.1 junkKind: each junk category is detected ────────────────────────────
const JUNK_CASES: Array<{ url: string; title: string; kind: string }> = [
  // topic-probe synthetic URLs
  { url: "https://x.com/probe", title: "Topic Probe: climate adaptation", kind: "topic-probe" },
  // link-farm
  { url: "https://x.com/links", title: "[link-farm] outbound links", kind: "link-farm" },
  // sitemap by title bracket
  { url: "https://x.com/s", title: "[sitemap] all pages", kind: "sitemap" },
  // sitemap by url
  { url: "https://acme.com/sitemap.xml", title: "Acme", kind: "sitemap" },
  { url: "https://acme.com/sitemap", title: "Acme pages", kind: "sitemap" },
  // site-search result pages
  { url: "https://acme.com/search?q=climate", title: "Acme", kind: "search-results" },
  { url: "https://acme.com/results", title: "Results for climate risk", kind: "search-results" },
  { url: "https://acme.com/x?s=report", title: "Acme", kind: "search-results" },
  // terms / cookie / legal boilerplate
  { url: "https://acme.com/legal", title: "Terms of Use", kind: "terms" },
  { url: "https://acme.com/legal", title: "Cookie Policy", kind: "terms" },
  { url: "https://acme.com/legal", title: "Privacy Notice", kind: "terms" },
  // navigation landing pages (path segments all in NAV_VOCAB)
  { url: "https://acme.com/investors", title: "Investors", kind: "navigation" },
  { url: "https://acme.com/investor-relations/governance", title: "Governance", kind: "navigation" },
  { url: "https://acme.com/media/news", title: "News", kind: "navigation" },
  // navigation by last-segment
  { url: "https://acme.com/2024/q3/sustainability", title: "x", kind: "navigation" },
];

for (const c of JUNK_CASES) {
  test(`C2.1 junkKind drops ${c.kind}: ${c.title} ${c.url}`, () => {
    assert.equal(junkKind(c.url, c.title), c.kind);
    assert.equal(isJunkDoc(c.url, c.title), true);
    // Junk is never a primary disclosure, even with a disclosure-y title.
    assert.equal(isPrimaryDisclosureTier(c.url, c.title), false);
  });
}

// ── C2.2 genuine documents are KEPT (not junk) ───────────────────────────────
const KEEP_CASES: Array<{ url: string; title: string }> = [
  { url: "https://michelin.com/.../20200416-michelin-deu-2019-en.pdf", title: "Universal Registration Document" },
  { url: "https://acme.com/annual-report-2024.pdf", title: "Annual Report 2024" },
  { url: "https://www.sec.gov/Archives/edgar/data/320193/aapl-20240928.htm", title: "Apple 10-K" },
  { url: "https://acme.com/sustainability-report-2024.pdf", title: "Sustainability Report 2024" },
  { url: "https://acme.com/tcfd-2024.pdf", title: "TCFD Report" },
  // A real downloadable file is NEVER junk even if its path segment is nav-like.
  { url: "https://acme.com/investors/annual-report.pdf", title: "Annual Report" },
];

for (const c of KEEP_CASES) {
  test(`C2.2 junkKind keeps genuine doc: ${c.title}`, () => {
    assert.equal(junkKind(c.url, c.title), null);
    assert.equal(isJunkDoc(c.url, c.title), false);
  });
}

// ── C2.3 isPrimaryDisclosureTier: authoritative disclosures are recognised ───
const PRIMARY_CASES: Array<{ url: string; title: string }> = [
  { url: "https://michelin.com/.../20200416-michelin-deu-2019-en.pdf", title: "Universal Registration Document" },
  { url: "https://acme.com/annual-report-2024.pdf", title: "Annual Report 2024" },
  { url: "https://www.sec.gov/Archives/edgar/data/320193/aapl-20240928.htm", title: "Apple Inc 10-K" },
  { url: "https://acme.com/x.pdf", title: "Sustainability Statement 2024" },
  { url: "https://acme.com/climate.pdf", title: "TCFD Climate-related Disclosure" },
  { url: "https://dart.fss.or.kr/x", title: "사업보고서" }, // filing host → primary
  { url: "https://acme.com/registration-document-2023.pdf", title: "Registration Document" },
];
for (const c of PRIMARY_CASES) {
  test(`C2.3 isPrimaryDisclosureTier=true: ${c.title}`, () => {
    assert.equal(isPrimaryDisclosureTier(c.url, c.title), true);
  });
}

// A marketing microsite / generic page is NOT a primary disclosure.
const NON_PRIMARY_CASES: Array<{ url: string; title: string }> = [
  { url: "https://mobilityintelligence.michelin.com/.../MMI_MovingMillions", title: "Moving Millions" },
  { url: "https://acme.com/blog/our-journey", title: "Our Journey" },
  { url: "https://acme.com/products/tyres", title: "Tyres" },
];
for (const c of NON_PRIMARY_CASES) {
  test(`C2.3 isPrimaryDisclosureTier=false: ${c.title}`, () => {
    assert.equal(isPrimaryDisclosureTier(c.url, c.title), false);
  });
}

// ── C2.4 URL primitives (reg_domain / host / norm_url / filing host) ─────────
test("C2.4 regDomain handles multi-part TLDs", () => {
  assert.equal(regDomain("investor.acme.co.uk"), "acme.co.uk");
  assert.equal(regDomain("www.michelin.com"), "michelin.com");
  assert.equal(regDomain("dart.fss.or.kr"), "fss.or.kr");
  assert.equal(regDomain("acme.com"), "acme.com");
});
test("C2.4 hostOf strips www and port", () => {
  assert.equal(hostOf("https://www.acme.com:8443/x"), "acme.com");
  assert.equal(hostOf("http://sub.acme.com/y"), "sub.acme.com");
});
test("C2.4 normUrl drops www, trailing slash, keeps query", () => {
  assert.equal(normUrl("https://www.acme.com/a/b/"), "acme.com/a/b");
  assert.equal(normUrl("https://acme.com/a?q=1"), "acme.com/a?q=1");
});
test("C2.4 isFilingHost recognises regulators/exchanges/blob", () => {
  assert.equal(isFilingHost("www.sec.gov"), true);
  assert.equal(isFilingHost("dart.fss.or.kr"), true);
  assert.equal(isFilingHost("x.blob.core.windows.net"), true);
  assert.equal(isFilingHost("acme.com"), false);
});

// ── C2.5 B5 recency helpers ──────────────────────────────────────────────────
test("C2.5 editionYear picks the most recent plausible year", () => {
  assert.equal(editionYear("https://a.com/ar-2019.pdf", "Annual Report 2019 (vs 2018)"), 2019);
  assert.equal(editionYear("https://a.com/ar.pdf", "Annual Report"), null);
});
test("C2.5 supersededEditionDocIndexes: older dated edition is superseded, only-copy is not", () => {
  const superseded = supersededEditionDocIndexes([
    { docIndex: 0, url: "https://a.com/annual-report-2019.pdf", title: "Annual Report 2019" },
    { docIndex: 1, url: "https://a.com/annual-report-2023.pdf", title: "Annual Report 2023" },
    { docIndex: 2, url: "https://b.com/sustainability-2022.pdf", title: "Sustainability Report 2022" }, // only copy of its family
  ]);
  assert.equal(superseded.has(0), true, "2019 superseded by 2023");
  assert.equal(superseded.has(1), false, "2023 is latest");
  assert.equal(superseded.has(2), false, "only copy never superseded");
});
test("C2.5 disclosureFamilyKey collapses editions of the same disclosure", () => {
  const k2019 = disclosureFamilyKey("https://a.com/annual-report-2019.pdf", "Annual Report 2019");
  const k2023 = disclosureFamilyKey("https://a.com/annual-report-2023.pdf", "Annual Report 2023");
  assert.equal(k2019, k2023);
});
