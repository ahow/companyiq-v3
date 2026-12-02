import { readFileSync, writeFileSync } from "fs";
import { parseRegistrableDomain, cleanDomainInput } from "./server/lib/domain.ts";

const lines = readFileSync("/home/ubuntu/ciq_rerun/ws3_companies.tsv", "utf8").split("\n").filter((l) => l.length);
const cats = { SUBDOMAIN: [], BARE_SUFFIX: [], MALFORMED: [], EMPTY: [], OK: [] };
for (const line of lines) {
  const [id, name, domain, ticker, isin, fmpWebsite, fmpName, figiName, country] = line.split("\t");
  const row = { id: Number(id), name, domain, ticker, isin, fmpWebsite, fmpName, figiName, country };
  const p = parseRegistrableDomain(domain);
  const cleaned = cleanDomainInput(domain);
  if (!cleaned) { cats.EMPTY.push(row); continue; }
  if (p.valid && p.registrable) {
    if (cleaned !== p.registrable && cleaned.endsWith("." + p.registrable)) {
      cats.SUBDOMAIN.push({ ...row, registrable: p.registrable });
    } else {
      cats.OK.push(row);
    }
  } else if (p.reason === "bare-public-suffix") {
    cats.BARE_SUFFIX.push({ ...row, publicSuffix: p.publicSuffix });
  } else if (p.reason === "malformed") {
    cats.MALFORMED.push(row);
  } else {
    cats.EMPTY.push(row);
  }
}
console.log("LIVE COUNTS (workspace 3, n=" + lines.length + "):");
for (const k of ["SUBDOMAIN", "BARE_SUFFIX", "MALFORMED", "EMPTY", "OK"]) console.log(`  ${k}: ${cats[k].length}`);
writeFileSync("/home/ubuntu/ciq_rerun/domain_classified.json", JSON.stringify(cats, null, 2));
console.log("\nSUBDOMAIN cases:");
for (const r of cats.SUBDOMAIN) console.log(`  ${r.id} | ${r.domain} -> ${r.registrable} | ${r.name}`);
