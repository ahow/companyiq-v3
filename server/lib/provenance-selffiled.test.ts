// General issuer-resolution fix (2026-12) — self-filed exchange/regulatory
// document rescue. Proves the Woolworths-class defect (an issuer's OWN ASX
// announcement PDF discarded as "unrelated" because its opaque-hash URL,
// generic cover-page title and bounded passage carry no issuer token) is
// resolved, WITHOUT promoting a genuinely unrelated page or another company's
// filing on the same shared exchange host.
//
// Run: DATABASE_URL="postgres://localhost:5432/postgres" \
//        node --import tsx --test server/lib/provenance-selffiled.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyProvenance, buildSelfFiledUrls } from "./provenance.js";

// Woolworths Group — the production R08 / fw26 P4 case.
const WOW = {
  companyName: "Woolworths Group Limited",
  companyDomain: "woolworthsgroup.com.au",
  relatedDomains: [] as string[],
  companyTicker: "WOW",
  companyAliases: ["woolworths"],
};

// The real shape of the excluded passages: opaque-hash ASX URL, generic ASX
// cover-page title, passage text that never repeats the issuer name.
const WOW_OPAQUE_ASX = "https://announcements.asx.com.au/asxpdf/20260826/pdf/07373b6rz18h2x.pdf";
const WOW_GENERIC_TITLE = "Authorised by: For personal use only";
const WOW_PASSAGE = "The Board approved the climate resilience and business continuity plan for the coming period.";

// A sibling ASX filing whose TITLE does name the issuer — the corroborating doc.
const WOW_NAMED_ASX = "https://announcements.asx.com.au/asxpdf/20260101/pdf/07aaa0namedww.pdf";

test("Woolworths-class: opaque own ASX filing with NO self-filed set → third_party (baseline defect)", () => {
  const r = classifyProvenance({
    url: WOW_OPAQUE_ASX,
    title: WOW_GENERIC_TITLE,
    content: WOW_PASSAGE,
    ...WOW,
  });
  // Baseline: without the self-filed binding the three text tiers all miss and
  // the issuer's own filing is wrongly classed third_party (→ "unrelated").
  assert.equal(r.provenance, "third_party");
});

test("Woolworths-class: opaque own ASX filing WITH self-filed set → issuer (Fix A rescue)", () => {
  const r = classifyProvenance({
    url: WOW_OPAQUE_ASX,
    title: WOW_GENERIC_TITLE,
    content: WOW_PASSAGE,
    ...WOW,
    selfFiledUrls: [WOW_OPAQUE_ASX],
  });
  assert.equal(r.provenance, "issuer");
  assert.equal(r.regulatorHost, "ASX");
  assert.match(r.reason, /self-filed/i);
});

test("genuinely unrelated page is NOT rescued even when a self-filed set is present", () => {
  const r = classifyProvenance({
    url: "https://www.fool.com/investing/2026/woolworths-analysis",
    title: "Is Woolworths a buy right now?",
    content: "Analysts weigh in on the grocery giant's prospects.",
    ...WOW,
    // A populated set must never leak to an off-venue third-party host.
    selfFiledUrls: [WOW_OPAQUE_ASX, WOW_NAMED_ASX],
  });
  assert.equal(r.provenance, "third_party");
});

test("another company's ASX filing on the same shared host is NOT rescued (URL not in this issuer's set)", () => {
  const otherCompanyAsx = "https://announcements.asx.com.au/asxpdf/20260826/pdf/99zzz9otherco.pdf";
  const r = classifyProvenance({
    url: otherCompanyAsx,
    title: WOW_GENERIC_TITLE, // same generic ASX cover title
    content: "An unrelated issuer's board approved an unrelated plan.",
    ...WOW,
    // The set holds only Woolworths' own corpus URLs — not this foreign filing.
    selfFiledUrls: [WOW_OPAQUE_ASX, WOW_NAMED_ASX],
  });
  assert.equal(r.provenance, "third_party");
});

test("buildSelfFiledUrls: a named sibling corroborates the venue → both ASX filings returned, news excluded", () => {
  const sf = buildSelfFiledUrls({
    documents: [
      { url: WOW_NAMED_ASX, title: "Woolworths Group Limited Annual Report 2025" },
      { url: WOW_OPAQUE_ASX, title: WOW_GENERIC_TITLE },
      { url: "https://www.fool.com/investing/woolworths-analysis", title: "Is Woolworths a buy?" },
    ],
    identity: {
      companyDomain: WOW.companyDomain,
      companyName: WOW.companyName,
      companyTicker: WOW.companyTicker,
      companyAliases: WOW.companyAliases,
      relatedDomains: [],
    },
  });
  assert.ok(sf.includes(WOW_NAMED_ASX), "named ASX filing should be self-filed");
  assert.ok(sf.includes(WOW_OPAQUE_ASX), "opaque sibling ASX filing should inherit the venue binding");
  assert.ok(
    !sf.some((u) => u.includes("fool.com")),
    "a third-party news host must never be self-filed",
  );
});

test("buildSelfFiledUrls: no corroborating sibling → empty (no self-bootstrapping)", () => {
  // Only an opaque, un-named ASX filing in the corpus: nothing confirms the
  // venue belongs to this issuer, so the set stays empty (fail-closed binding).
  const sf = buildSelfFiledUrls({
    documents: [{ url: WOW_OPAQUE_ASX, title: WOW_GENERIC_TITLE }],
    identity: {
      companyDomain: WOW.companyDomain,
      companyName: WOW.companyName,
      companyTicker: WOW.companyTicker,
      companyAliases: WOW.companyAliases,
      relatedDomains: [],
    },
  });
  assert.deepEqual(sf, []);
});

test("buildSelfFiledUrls: empty corpus → empty (fail-open)", () => {
  assert.deepEqual(
    buildSelfFiledUrls({ documents: [], identity: { companyName: WOW.companyName } }),
    [],
  );
});

test("end-to-end: corroborated opaque filing resolves as issuer via the discovered set", () => {
  // Build the set from the corpus (as the analyzer does once per company)...
  const selfFiledUrls = buildSelfFiledUrls({
    documents: [
      { url: WOW_NAMED_ASX, title: "Woolworths Group Limited Annual Report 2025" },
      { url: WOW_OPAQUE_ASX, title: WOW_GENERIC_TITLE },
    ],
    identity: {
      companyDomain: WOW.companyDomain,
      companyName: WOW.companyName,
      companyTicker: WOW.companyTicker,
      companyAliases: WOW.companyAliases,
      relatedDomains: [],
    },
  });
  // ...then classify the opaque passage with it, as the eligibility path does.
  const r = classifyProvenance({
    url: WOW_OPAQUE_ASX,
    title: WOW_GENERIC_TITLE,
    content: WOW_PASSAGE,
    ...WOW,
    selfFiledUrls,
  });
  assert.equal(r.provenance, "issuer");
});
