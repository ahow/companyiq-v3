// Before/after proof for the PSL own-site anchoring fix (PR #79).
//
// IMPORTANT (honest scoping): the affected-companies report flagged 351 Category-2
// companies as "wrong registrable" using a naive "last two dot-labels" parser.
// The LIVE pre-#79 pipeline does NOT use last-two-labels — it anchors on the full
// stored host (`(domain||"").replace(/^www\./,"").toLowerCase()`). Re-checked against
// that ACTUAL code, only 6 of the 351 are genuinely mis-anchored by the current
// pipeline: the ones stored with a subdomain prefix (cdn./ir./plc./v./...), which the
// full-host anchor OVER-restricts (it anchors to the subdomain host and misses the
// real own site). The other 345 already store the registrable domain, so the current
// full-host anchor is already correct for them. This script proves the 6 real cases
// (5 shown), exercising the REAL parsing on both sides.
//
// Own-site matching is `host === anchor || host.endsWith("." + anchor)`. With the
// current full-host anchor `cdn.whitbread.co.uk`, the real own site `www.whitbread.co.uk`
// does NOT match (over-restriction → own documents missed). The PSL anchor
// `whitbread.co.uk` matches it correctly.
//
// Run:  node --import tsx server/scripts/domain-anchoring-proof.ts
// Stored domains are the real production values (companies.id in 184,390,1671,2042,2156),
// cross-checked read-only against prod at authoring time.

import { companyRegistrableDomain, parseRegistrableDomain } from "../lib/domain.js";

/** Pre-#79 pipeline anchor EXACTLY: lowercase + strip a single leading "www.". */
function naivePipelineAnchor(domain: string | null | undefined): string {
  return (domain || "").replace(/^www\./, "").toLowerCase();
}

/** The live own-site match test used by the pipeline. */
function ownSiteMatches(host: string, anchor: string): boolean {
  if (!host || !anchor) return false;
  return host === anchor || host.endsWith("." + anchor);
}

// Five of the SIX companies genuinely mis-anchored by the current (pre-#79) pipeline
// code — all have a subdomain prefix, so the full-host anchor over-restricts.
// (The sixth is cid 2556 v.icbc.com.cn.)
const COMPANIES: Array<{ cid: number; name: string; domain: string }> = [
  { cid: 184, name: "WHITBREAD PLC", domain: "cdn.whitbread.co.uk" },
  { cid: 390, name: "Bank AlJazira SJSC", domain: "ir.aljazirabank.com.sa" },
  { cid: 1671, name: "Grupo Comercial Chedraui, S.A.B. de C.V.", domain: "inversionistas.grupochedraui.com.mx" },
  { cid: 2042, name: "AUTOTRADER GROUP PLC", domain: "plc.autotrader.co.uk" },
  { cid: 2156, name: "Rail Vikas Nigam Ltd", domain: "mrvc.indianrailways.gov.in" },
];

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

const rows = COMPANIES.map((c) => {
  const parsed = parseRegistrableDomain(c.domain);
  const before = naivePipelineAnchor(c.domain); // actual pre-#79 pipeline anchor
  const after = companyRegistrableDomain(c.domain); // PSL registrable (eTLD+1)
  const ownSite = "www." + (after || ""); // the company's real own site
  return {
    cid: String(c.cid),
    name: c.name,
    stored: c.domain,
    before,
    after,
    ownSite,
    beforeMatchesOwnSite: ownSiteMatches(ownSite, before), // expect FALSE (over-restriction)
    afterMatchesOwnSite: ownSiteMatches(ownSite, after), // expect TRUE
    publicSuffix: parsed.publicSuffix ?? "",
  };
});

// Markdown table.
const header =
  "| cid | name | stored domain | BEFORE anchor (current pipeline) | own site `www.<registrable>` matches BEFORE? | AFTER anchor (PSL fix) | matches AFTER? |";
const sep = "|---|---|---|---|---|---|---|";
const mdRows = rows.map(
  (r) =>
    `| ${r.cid} | ${r.name} | \`${r.stored}\` | \`${r.before}\` | ${r.beforeMatchesOwnSite ? "✅ yes" : "❌ **NO — own docs missed**"} | \`${r.after}\` | ${r.afterMatchesOwnSite ? "✅ yes" : "no"} |`,
);

console.log(header);
console.log(sep);
for (const line of mdRows) console.log(line);

// Plain aligned view for the console.
console.log("");
console.log(
  [pad("cid", 5), pad("stored", 36), pad("BEFORE anchor", 36), pad("own-site match?", 16), pad("AFTER(PSL)", 24)].join(" "),
);
for (const r of rows) {
  console.log(
    [pad(r.cid, 5), pad(r.stored, 36), pad(r.before, 36), pad(r.beforeMatchesOwnSite ? "MATCH" : "MISS (bug)", 16), pad(r.after, 24)].join(" "),
  );
}
