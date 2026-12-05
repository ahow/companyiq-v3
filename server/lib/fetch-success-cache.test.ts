import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  rememberSuccessfulFetch,
  recallSuccessfulFetch,
  __resetSuccessCacheForTest,
  InMemorySuccessCacheStore,
  isSuccessCacheEnabled,
} from "./fetch-success-cache.js";
import { deriveLogicalDocId } from "./document-fallback.js";

const prev = process.env.FETCH_SUCCESS_CACHE_ENABLED;
beforeEach(() => {
  process.env.FETCH_SUCCESS_CACHE_ENABLED = "on";
  __resetSuccessCacheForTest();
});
afterEach(() => {
  if (prev === undefined) delete process.env.FETCH_SUCCESS_CACHE_ENABLED;
  else process.env.FETCH_SUCCESS_CACHE_ENABLED = prev;
});

const arId = (company: string) =>
  deriveLogicalDocId({ companyKey: company, title: "2024 Annual Report", type: "pdf" });

test("default OFF: remember/recall are no-ops unless explicitly enabled", () => {
  process.env.FETCH_SUCCESS_CACHE_ENABLED = "off";
  assert.equal(isSuccessCacheEnabled(), false);
  rememberSuccessfulFetch(arId("acme"), { text: "hello", url: "https://acme.com/a.pdf" });
  assert.equal(recallSuccessfulFetch(arId("acme")), undefined);
});

test("a later fetch for the SAME logical doc (different URL) recalls the earlier success", () => {
  rememberSuccessfulFetch(arId("acme"), {
    text: "the annual report text",
    url: "https://acme.com/ar2024.pdf",
    sourceClass: "issuer-site",
  });
  // Same company/type/period, but discovered later at a DIFFERENT (now-failing) URL.
  const hit = recallSuccessfulFetch(
    deriveLogicalDocId({ companyKey: "ACME", title: "Annual Report 2024", type: "html", url: "https://sec.gov/x.htm" }),
  );
  assert.ok(hit);
  assert.equal(hit!.text, "the annual report text");
  assert.equal(hit!.url, "https://acme.com/ar2024.pdf");
});

test("different period is a cache miss (no wrong-year bleed)", () => {
  rememberSuccessfulFetch(arId("acme"), { text: "2024 text", url: "https://acme.com/ar2024.pdf" });
  const miss = recallSuccessfulFetch(
    deriveLogicalDocId({ companyKey: "acme", title: "2023 Annual Report", type: "pdf" }),
  );
  assert.equal(miss, undefined);
});

test("empty text is never cached", () => {
  rememberSuccessfulFetch(arId("acme"), { text: "   ", url: "https://acme.com/a.pdf" });
  assert.equal(recallSuccessfulFetch(arId("acme")), undefined);
});

test("ambiguous generic+no-period docs are not cached (avoids unsafe cross-URL match)", () => {
  const ambiguous = deriveLogicalDocId({ companyKey: "acme", title: "Homepage", type: "html" });
  rememberSuccessfulFetch(ambiguous, { text: "some text", url: "https://acme.com/" });
  assert.equal(recallSuccessfulFetch(ambiguous), undefined);
});

test("InMemorySuccessCacheStore evicts the oldest beyond capacity", () => {
  const store = new InMemorySuccessCacheStore(2);
  store.set("a", { text: "A", url: "ua", fetchedAtMs: 1 });
  store.set("b", { text: "B", url: "ub", fetchedAtMs: 2 });
  store.set("c", { text: "C", url: "uc", fetchedAtMs: 3 }); // evicts "a"
  assert.equal(store.get("a"), undefined);
  assert.ok(store.get("b"));
  assert.ok(store.get("c"));
  assert.equal(store.size(), 2);
});
