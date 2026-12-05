import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifySourceClass,
  normaliseDocType,
  derivePeriodKey,
  deriveLogicalDocId,
  logicalDocKey,
  pickAlternativeSource,
  hostOf,
} from "./document-fallback.js";

test("hostOf strips www and lowercases", () => {
  assert.equal(hostOf("https://WWW.Woolworths.com.au/path"), "woolworths.com.au");
  assert.equal(hostOf("not a url"), "");
});

test("classifySourceClass: issuer-site via supplied issuer hosts", () => {
  const issuer = ["woolworthsgroup.com.au"];
  assert.equal(classifySourceClass("https://www.woolworthsgroup.com.au/annual.pdf", issuer), "issuer-site");
  assert.equal(classifySourceClass("https://ir.woolworthsgroup.com.au/x", issuer), "issuer-site");
});

test("classifySourceClass: exchange-regulatory repositories", () => {
  assert.equal(classifySourceClass("https://www.sec.gov/Archives/x.htm"), "exchange-regulatory");
  assert.equal(classifySourceClass("https://announcements.asx.com.au/asxpdf/x.pdf"), "exchange-regulatory");
  assert.equal(classifySourceClass("https://find-and-update.company-information.service.gov.uk/x"), "exchange-regulatory");
});

test("classifySourceClass: aggregators / financial press", () => {
  assert.equal(classifySourceClass("https://www.wsj.com/articles/x"), "aggregator");
  assert.equal(classifySourceClass("https://seekingalpha.com/article/x"), "aggregator");
  assert.equal(classifySourceClass("https://finance.yahoo.com/quote/x"), "aggregator");
});

test("classifySourceClass: unknown when nothing matches", () => {
  assert.equal(classifySourceClass("https://example.org/x"), "unknown");
});

test("normaliseDocType recognises common filing types topic-agnostically", () => {
  assert.equal(normaliseDocType("2024 Annual Report", "pdf"), "annual-report");
  assert.equal(normaliseDocType("Form 10-K", "html"), "annual-report");
  assert.equal(normaliseDocType("Sustainability Report 2023", "pdf"), "sustainability-report");
  assert.equal(normaliseDocType("Q3 10-Q", "html"), "interim-report");
  assert.equal(normaliseDocType("Some page", "html"), "generic");
});

test("derivePeriodKey extracts latest year or FY notation", () => {
  assert.equal(derivePeriodKey("Annual Report 2024", null), "2024");
  assert.equal(derivePeriodKey("Report 2021 updated 2023", null), "2023");
  assert.equal(derivePeriodKey("FY24 results", null), "2024");
  assert.equal(derivePeriodKey("no year here", null), "");
});

test("deriveLogicalDocId + logicalDocKey produce a stable cross-URL key", () => {
  const a = deriveLogicalDocId({ companyKey: "Woolworths", title: "2024 Annual Report", type: "pdf", url: "https://woolworthsgroup.com.au/ar2024.pdf" });
  const b = deriveLogicalDocId({ companyKey: "woolworths", title: "Annual Report 2024", type: "html", url: "https://announcements.asx.com.au/x.pdf" });
  assert.deepEqual(a, { companyKey: "woolworths", docType: "annual-report", periodKey: "2024" });
  assert.equal(logicalDocKey(a), logicalDocKey(b), "same company/type/period must key identically across hosts");
});

test("pickAlternativeSource: issuer-site failure prefers exchange-regulatory", () => {
  const issuer = ["acme.com"];
  const pick = pickAlternativeSource(
    "https://acme.com/ar2024.pdf",
    [
      { url: "https://www.sec.gov/Archives/ar.htm" },
      { url: "https://seekingalpha.com/x" },
    ],
    issuer,
  );
  assert.ok(pick);
  assert.equal(pick!.sourceClass, "exchange-regulatory");
});

test("pickAlternativeSource: exchange failure prefers issuer-site over aggregator", () => {
  const issuer = ["acme.com"];
  const pick = pickAlternativeSource(
    "https://www.sec.gov/Archives/ar.htm",
    [
      { url: "https://wsj.com/x" },
      { url: "https://acme.com/ar2024.pdf" },
    ],
    issuer,
  );
  assert.ok(pick);
  assert.equal(pick!.sourceClass, "issuer-site");
});

test("pickAlternativeSource never returns the failed URL and treats aggregators as last resort", () => {
  const pick = pickAlternativeSource(
    "https://www.sec.gov/Archives/ar.htm",
    [
      { url: "https://www.sec.gov/Archives/ar.htm" }, // same as failed → excluded
      { url: "https://wsj.com/x" }, // only remaining is an aggregator
    ],
    [],
  );
  assert.ok(pick);
  assert.equal(pick!.sourceClass, "aggregator");
  assert.notEqual(pick!.url, "https://www.sec.gov/Archives/ar.htm");
});

test("pickAlternativeSource returns null when no alternative exists", () => {
  const pick = pickAlternativeSource("https://acme.com/x", [{ url: "https://acme.com/x" }], ["acme.com"]);
  assert.equal(pick, null);
});
