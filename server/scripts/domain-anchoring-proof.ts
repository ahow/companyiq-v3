// Before/after proof for the PSL own-site anchoring fix (PR #79).
//
// Demonstrates that the pre-#79 "naive" own-domain anchor mis-resolves the
// registrable domain for companies stored under a multi-label public suffix
// (co.uk, co.jp, com.hk, com.mx, ...), and that the PSL path (tldts, via
// server/lib/domain.ts) resolves the correct registrable domain.
//
// This script exercises the REAL parsing on both sides:
//   BEFORE (naive)  — reproduces the exact pre-#79 pipeline logic
//                     `(domain||"").replace(/^www\./,"").toLowerCase()`, plus the
//                     naive "last two dot-labels" registrable interpretation the
//                     affected-companies report used to characterise the bug.
//   AFTER  (PSL)    — calls the real companyRegistrableDomain() from
//                     server/lib/domain.ts (tldts, ICANN-only).
//
// The anchor matters because own-site matching is `host === anchor ||
// host.endsWith("." + anchor)`. A bare-suffix anchor like "co.uk" matches EVERY
// site under .co.uk (under-restriction); an un-stripped "cdn." host anchor
// (e.g. cdn.whitbread.co.uk) fails to match the real own site www.whitbread.co.uk
// (over-restriction). The PSL anchor is the correct registrable domain.
//
// Run:  node --import tsx server/scripts/domain-anchoring-proof.ts
// Stored domains are the real production values (companies.id in 184,25,27,79,125),
// cross-checked read-only against prod at authoring time.

import { companyRegistrableDomain, parseRegistrableDomain } from "../lib/domain.js";

/** Pre-#79 pipeline anchor EXACTLY: lowercase + strip a single leading "www.". */
function naivePipelineAnchor(domain: string | null | undefined): string {
  return (domain || "").replace(/^www\./, "").toLowerCase();
}

/**
 * Naive "registrable = last two dot-labels" interpretation. This is the parsing
 * the affected-companies report used to show what a naive registrable extractor
 * yields; for a multi-label public suffix it collapses to the bare suffix
 * (co.uk, co.jp, com.hk, com.mx), i.e. the wrong anchor.
 */
function naiveLastTwoLabels(domain: string | null | undefined): string {
  const host = naivePipelineAnchor(domain);
  if (!host) return "";
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return host;
  return labels.slice(-2).join(".");
}

// Five Category-2 companies (real production stored domains).
const COMPANIES: Array<{ cid: number; name: string; domain: string }> = [
  { cid: 184, name: "WHITBREAD PLC", domain: "cdn.whitbread.co.uk" },
  { cid: 25, name: "OTSUKA CORPORATION", domain: "otsuka-shokai.co.jp" },
  { cid: 27, name: "ASSOCIATED BRITISH FOODS PLC", domain: "abf.co.uk" },
  { cid: 79, name: "Hong Kong Exchanges and Clearing Limited", domain: "hkex.com.hk" },
  { cid: 125, name: "Grupo Aeroportuario del Pacifico, S.A.B. de C.V.", domain: "aeropuertosgap.com.mx" },
];

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

const rows = COMPANIES.map((c) => {
  const parsed = parseRegistrableDomain(c.domain);
  return {
    cid: String(c.cid),
    name: c.name,
    stored: c.domain,
    beforeFullHost: naivePipelineAnchor(c.domain), // actual pre-#79 pipeline anchor
    beforeLastTwo: naiveLastTwoLabels(c.domain), // naive-registrable (bare suffix)
    after: companyRegistrableDomain(c.domain), // PSL registrable (eTLD+1)
    publicSuffix: parsed.publicSuffix ?? "",
  };
});

// Markdown table.
const header =
  "| cid | name | stored domain | BEFORE: naive pipeline anchor (strip www + lowercase) | BEFORE: naive last-two-labels (bare registrable) | AFTER: PSL registrable (tldts) |";
const sep = "|---|---|---|---|---|---|";
const mdRows = rows.map(
  (r) =>
    `| ${r.cid} | ${r.name} | \`${r.stored}\` | \`${r.beforeFullHost}\` | \`${r.beforeLastTwo}\` | \`${r.after}\` |`,
);

console.log(header);
console.log(sep);
for (const line of mdRows) console.log(line);

// Also emit a plain aligned view for the console.
console.log("");
console.log(
  [pad("cid", 5), pad("stored", 24), pad("naive(fullhost)", 24), pad("naive(last2)", 14), pad("PSL(after)", 20)].join(" "),
);
for (const r of rows) {
  console.log(
    [pad(r.cid, 5), pad(r.stored, 24), pad(r.beforeFullHost, 24), pad(r.beforeLastTwo, 14), pad(r.after, 20)].join(" "),
  );
}
