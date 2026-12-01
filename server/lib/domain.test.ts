import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseRegistrableDomain,
  companyRegistrableDomain,
  isSubdomainOfRegistrable,
  cleanDomainInput,
} from "./domain.js";
import { computeRetrievalConfidenceFlags } from "../../shared/retrieval-confidence.js";

test("bare public suffix com.qa is flagged invalid (not used as a domain)", () => {
  const p = parseRegistrableDomain("com.qa");
  assert.equal(p.valid, false);
  assert.equal(p.registrable, null);
  assert.equal(p.reason, "bare-public-suffix");
  assert.equal(companyRegistrableDomain("com.qa"), "");
});

test("bare public suffix co.th is flagged invalid", () => {
  const p = parseRegistrableDomain("co.th");
  assert.equal(p.valid, false);
  assert.equal(p.reason, "bare-public-suffix");
  assert.equal(companyRegistrableDomain("co.th"), "");
});

test("other bare multi-label suffixes are flagged invalid", () => {
  for (const s of ["co.uk", "com.br", "co.jp", "com.cn", "com.sa", "co.id", "co.il", "com.ph"]) {
    const p = parseRegistrableDomain(s);
    assert.equal(p.valid, false, `${s} should be invalid`);
    assert.equal(p.reason, "bare-public-suffix", `${s} reason`);
  }
});

test("foo.com.qa resolves to registrable foo.com.qa (multi-label suffix)", () => {
  const p = parseRegistrableDomain("foo.com.qa");
  assert.equal(p.valid, true);
  assert.equal(p.registrable, "foo.com.qa");
});

test("bar.co.th resolves to registrable bar.co.th", () => {
  assert.equal(companyRegistrableDomain("bar.co.th"), "bar.co.th");
});

test("a subdomain under a multi-label suffix still resolves to eTLD+1", () => {
  // www.foo.com.qa -> foo.com.qa ; ir.acme.co.uk -> acme.co.uk
  assert.equal(companyRegistrableDomain("www.foo.com.qa"), "foo.com.qa");
  assert.equal(companyRegistrableDomain("ir.acme.co.uk"), "acme.co.uk");
});

test("normal domain and subdomains resolve to example.com", () => {
  assert.equal(companyRegistrableDomain("example.com"), "example.com");
  assert.equal(companyRegistrableDomain("www.example.com"), "example.com");
  assert.equal(companyRegistrableDomain("sub.example.com"), "example.com");
  assert.equal(companyRegistrableDomain("a.b.example.com"), "example.com");
});

test("multi-level ICANN public suffixes resolve to the full host (tldts 7.x PSL)", () => {
  // bank.in, nic.in and jl.cn are themselves ICANN public suffixes in the
  // current PSL (shipped by tldts 7.x). The registrable domain is therefore the
  // full host, NOT the two trailing labels. tldts 6.1.86 lacked these entries
  // and wrongly stripped e.g. sbi.bank.in -> bank.in.
  const sbi = parseRegistrableDomain("sbi.bank.in");
  assert.equal(sbi.valid, true);
  assert.equal(sbi.registrable, "sbi.bank.in");
  assert.equal(companyRegistrableDomain("sbi.bank.in"), "sbi.bank.in");

  const rec = parseRegistrableDomain("recindia.nic.in");
  assert.equal(rec.valid, true);
  assert.equal(rec.registrable, "recindia.nic.in");
  assert.equal(companyRegistrableDomain("recindia.nic.in"), "recindia.nic.in");

  const ccht = parseRegistrableDomain("ccht.jl.cn");
  assert.equal(ccht.valid, true);
  assert.equal(ccht.registrable, "ccht.jl.cn");
  assert.equal(companyRegistrableDomain("ccht.jl.cn"), "ccht.jl.cn");
});

test("scheme/path/query are stripped before parsing", () => {
  assert.equal(cleanDomainInput("https://www.example.com/path?x=1"), "example.com");
  assert.equal(companyRegistrableDomain("https://sub.example.com/ir"), "example.com");
});

test("empty and malformed domains are flagged invalid", () => {
  assert.equal(parseRegistrableDomain("").reason, "empty");
  assert.equal(parseRegistrableDomain(null).reason, "empty");
  assert.equal(parseRegistrableDomain("   ").reason, "empty");
  assert.equal(companyRegistrableDomain("not a domain"), "");
});

test("isSubdomainOfRegistrable matches the registrable domain and its subdomains", () => {
  assert.equal(isSubdomainOfRegistrable("https://foo.com.qa/report.pdf", "foo.com.qa"), true);
  assert.equal(isSubdomainOfRegistrable("https://ir.foo.com.qa/x", "foo.com.qa"), true);
  assert.equal(isSubdomainOfRegistrable("https://other.com.qa/x", "foo.com.qa"), false);
  assert.equal(isSubdomainOfRegistrable("https://www.example.com", "example.com"), true);
  // empty anchor (invalid stored domain) never matches
  assert.equal(isSubdomainOfRegistrable("https://anything.com.qa", ""), false);
});

// --- own-domain matching in the shared confidence helper (sidecar/manifest paths) ---

const diagSidecar = (urlsWithChunks: Array<[string, number]>) => [
  {
    measureId: "G1",
    quotes: [
      {
        sourceUrl: "diag://retrieval-v1",
        text: JSON.stringify({ docBreakdown: urlsWithChunks.map(([docUrl, chunkCount]) => ({ docUrl, chunkCount })) }),
      },
    ],
  },
];

test("own-domain matching works via injected registrable domain (foo.com.qa fed)", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "com.qa", // raw stored value is a bare suffix...
    companyRegistrableDomain: "foo.com.qa", // ...but server injects the correct registrable
    documents: [{ url: "https://foo.com.qa/annual.pdf", lengthChars: 5000 }],
    measureScores: diagSidecar([["https://foo.com.qa/annual.pdf", 3]]),
  });
  assert.equal(flags.computable, true);
  assert.equal(flags.fedOwnDocCount, 1);
  assert.equal(flags.noOwnDocumentFound, false);
});

test("injected empty registrable (invalid stored domain) skips own-domain classification", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "com.qa",
    companyRegistrableDomain: "", // invalid -> do not anchor to the whole TLD
    documents: [{ url: "https://unrelated.com.qa/x.pdf", lengthChars: 5000 }],
    measureScores: diagSidecar([["https://unrelated.com.qa/x.pdf", 3]]),
  });
  // Cannot classify "own" without a valid domain -> empty flags, not a false match.
  assert.equal(flags.computable, false);
  assert.equal(flags.fedOwnDocCount, 0);
});

test("falls back to raw companyDomain when no registrable is injected", () => {
  const flags = computeRetrievalConfidenceFlags({
    companyDomain: "example.com",
    documents: [{ url: "https://www.example.com/a.pdf", lengthChars: 5000 }],
    measureScores: diagSidecar([["https://www.example.com/a.pdf", 2]]),
  });
  assert.equal(flags.fedOwnDocCount, 1);
});
