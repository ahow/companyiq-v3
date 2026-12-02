// READ-ONLY: build domain_corrections_proposed.csv from domain_classified.json.
// No DB writes, no network. Uses the PR#79 parser for bare-suffix fmp cleaning.
import { readFileSync, writeFileSync } from "node:fs";
import { parseRegistrableDomain, companyRegistrableDomain } from "./server/lib/domain.ts";

const d = JSON.parse(readFileSync("/home/ubuntu/ciq_rerun/domain_classified.json", "utf8"));

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const rows = [["company_id", "company_name", "category", "current_value", "proposed_domain", "confidence", "evidence"]];

const stats = { high: 0, medium: 0, low: 0, unverified: 0 };

// ---- SUBDOMAIN ----
for (const r of d.SUBDOMAIN) {
  const reg = r.registrable;
  let proposed, confidence, evidence;
  if (reg === "bank.in") {
    proposed = "";
    confidence = "unverified";
    evidence =
      "NEEDS VERIFICATION: bank.in is RBI's sponsored second-level registry (not in tldts PSL), so stripping yields the shared 'bank.in', not this bank's domain. The stored value '" +
      r.domain +
      "' may already be the bank's official domain under the RBI namespace. Do not strip.";
  } else {
    proposed = reg;
    confidence = "high";
    evidence = "Parser-derived registrable domain (eTLD+1 via tldts PSL) from stored subdomain '" + r.domain + "'.";
    // Flag obvious name/domain mismatches without lowering confidence of the mechanical strip.
    const nm = (r.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const core = reg.split(".")[0].replace(/[^a-z0-9]/g, "");
    if (core && nm && !nm.includes(core) && !core.includes(nm.slice(0, 5))) {
      evidence += " (Note: stored domain's registrable label does not obviously match company name — possible upstream data-quality issue, but strip of the stored value is mechanically correct.)";
    }
  }
  stats[confidence]++;
  rows.push([r.id, r.name, "SUBDOMAIN", r.domain, proposed, confidence, evidence]);
}

// ---- BARE_SUFFIX ----
for (const r of d.BARE_SUFFIX) {
  const fmp = r.fmpWebsite || "";
  const proposed = companyRegistrableDomain(fmp);
  let confidence, evidence;
  if (!proposed) {
    confidence = "unverified";
    evidence =
      "NEEDS VERIFICATION: stored value '" + r.domain + "' is a bare public suffix; no reliable fmp_website to resolve an official domain" +
      (fmp ? " (fmp_website '" + fmp + "' did not parse to a registrable domain)." : ".");
  } else {
    // high when the registrable label appears in the company name/ticker, else medium.
    const nm = (r.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const tk = (r.ticker || "").toLowerCase().split(/[.\-]/)[0].replace(/[^a-z0-9]/g, "");
    const core = proposed.split(".")[0].replace(/[^a-z0-9]/g, "");
    const nameMatch = core.length >= 3 && (nm.includes(core) || (core.length >= 3 && nm.includes(core.slice(0, 4))));
    const tickMatch = tk.length >= 2 && core.includes(tk);
    if (nameMatch || tickMatch) {
      confidence = "high";
      evidence =
        "FMP-resolved official website: " + fmp + " -> registrable '" + proposed +
        "'. Registrable label matches company " + (nameMatch ? "name" : "ticker") + ".";
    } else {
      confidence = "medium";
      evidence =
        "FMP-resolved official website: " + fmp + " -> registrable '" + proposed +
        "'. From a reliable stored identity column (fmp_website); registrable label not an obvious name/ticker match — verify before write.";
    }
  }
  stats[confidence]++;
  rows.push([r.id, r.name, "BARE_SUFFIX", r.domain, proposed, confidence, evidence]);
}

// ---- MALFORMED ---- (none live)

const out = rows.map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
writeFileSync("/home/ubuntu/ciq_rerun/domain_corrections_proposed.csv", out);

console.log("rows (excl header):", rows.length - 1);
console.log("stats:", JSON.stringify(stats));
