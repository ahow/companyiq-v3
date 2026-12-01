// shared/retrieval-primary-disclosure.ts
//
// Pure, dependency-free classification helpers for the RETRIEVAL_PRIMARY_DISCLOSURE
// profile group (default OFF — see server/lib/scoring-fix-flags.ts). These mirror
// the working reference classifier in /home/ubuntu/ciq_rerun/retr.py (the engine
// behind the retrieval-prevalence report) so the in-pipeline junk filter and
// primary-disclosure tier match the prevalence evidence exactly.
//
// IMPORTANT: nothing here reads process.env or has any side effect. All gating is
// done by the callers behind the profile flags, so with the profile OFF none of
// this code runs and retrieval output is byte-identical to today. This module is
// the ONE source of truth for junk / own-domain / primary-disclosure rules and is
// imported by the server pipeline AND the C2 junk-filter unit tests.
//
// Reconciliation note (PR #74): a separate PR introduced
// shared/retrieval-confidence.ts with its own own-domain helpers. That file is not
// on origin/main as of this branch, so this module is intentionally self-contained.
// When both land, the own-domain/junk helpers below and PR #74's should be unified
// into a single shared module; see the PR body.

// ── URL / host primitives (mirror retr.py host_of / reg_domain / norm_url) ──────

const MULTI_TLD_SLD = new Set([
  "co", "com", "or", "ac", "go", "ne", "gov", "org", "net", "edu",
]);

/** netloc without a leading www., lowercased. Parser is tolerant of junk input. */
export function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const u = url.includes("://") ? url : "http://" + url;
    let h = new URL(u).host.toLowerCase();
    if (h.startsWith("www.")) h = h.slice(4);
    // URL.host includes a :port — strip it so it matches retr.py's netloc use.
    const colon = h.indexOf(":");
    if (colon !== -1) h = h.slice(0, colon);
    return h;
  } catch {
    return "";
  }
}

/** Registrable domain, handling multi-part TLDs (co.uk, com.au, or.kr, ...). */
export function regDomain(host: string | null | undefined): string {
  if (!host) return "";
  let h = host.toLowerCase().trim().replace(/^\.+/, "");
  if (h.startsWith("www.")) h = h.slice(4);
  const parts = h.split(".");
  if (parts.length <= 2) return h;
  if (MULTI_TLD_SLD.has(parts[parts.length - 2]) && parts[parts.length - 1].length <= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

/** Normalised URL key: host(no www) + path(rstrip "/") + ("?"+query). */
export function normUrl(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const u = url.includes("://") ? url : "http://" + url;
    const p = new URL(u);
    let h = p.host.toLowerCase();
    if (h.startsWith("www.")) h = h.slice(4);
    const colon = h.indexOf(":");
    if (colon !== -1) h = h.slice(0, colon);
    const path = p.pathname.replace(/\/+$/, "");
    const q = p.search ? p.search : "";
    return h + path + q;
  } catch {
    return (url || "").trim().replace(/\/+$/, "");
  }
}

// ── Filing hosts (regulators / exchanges / repositories) — mirror retr.py ───────

const FILING_HOSTS = new Set([
  "sec.gov", "fss.or.kr", "dart.fss.or.kr", "opendart.fss.or.kr", "englishdart.fss.or.kr",
  "sedarplus.ca", "sedar.com", "nationalstoragemechanism.co.uk", "data.fca.org.uk",
  "publicnow.com", "docs.publicnow.com", "blob.core.windows.net", "dgaddcosprod.blob.core.windows.net",
  "europa.eu", "asx.com.au", "jpx.co.jp", "hkexnews.hk", "londonstockexchange.com", "bseindia.com",
  "nseindia.com", "tase.co.il", "set.or.th", "idx.co.id", "bursamalaysia.com", "sgx.com",
  "filings.xbrl.org", "xbrl.org", "sec.report", "annualreporting.info",
]);

export function isFilingHost(host: string | null | undefined): boolean {
  const h = (host || "").toLowerCase();
  const rd = regDomain(h);
  if (FILING_HOSTS.has(rd) || FILING_HOSTS.has(h)) return true;
  if (h.endsWith("blob.core.windows.net")) return true;
  return false;
}

// ── Junk classification (mirror retr.py junk_kind) ──────────────────────────────

export type JunkKind =
  | "topic-probe"
  | "link-farm"
  | "sitemap"
  | "search-results"
  | "terms"
  | "navigation";

// Navigation vocabulary — union of the two sets in retr.py (L95–L118).
const NAV_VOCAB = new Set([
  "investors", "investor-relations", "investor", "ir", "media", "news", "newsroom", "press",
  "press-releases", "about", "about-us", "aboutus", "company", "who-we-are", "overview",
  "governance", "corporate-governance", "leadership", "management", "board", "supervisory-board",
  "publications", "regulated-information", "presentation-events", "consensus", "results",
  "contact", "contact-us", "home", "careers", "jobs", "sustainability", "esg", "responsibility",
  "group", "en", "us", "uk", "fr", "de", "index", "sitemap", "links", "resources", "library",
  "events", "presentations", "reports", "financial-information", "share", "shares",
  "stock", "dividend", "agm", "calendar", "quality", "environmental", "social", "outline", "company-info",
  // second union block:
  "results-sales", "financial-results", "financial-calendar", "share-price", "shareholders",
  "annual-general-meeting", "regulatory-news", "rns", "financial-reports", "annual-reports",
  "half-year", "quarterly", "interim", "results-presentations", "webcasts",
]);

const NAV_TITLE_SET = new Set([
  "investors", "publications", "media", "newsroom", "home", "about us",
  "corporate governance", "investor relations", "news", "contact", "sustainability",
]);

const TERMS_TERMS = [
  "terms of use", "terms of service", "privacy policy", "cookie policy",
  "cookie notice", "privacy notice", "terms & conditions", "terms and conditions",
  "legal notice", "disclaimer",
];

// A real downloadable document is NEVER junk (mirror retr.py is_file guard).
const FILE_EXT_RE = /\.(pdf|docx?|xlsx?|pptx?|csv|zip)(\?|$)/;

function pathOf(url: string): string {
  try {
    const u = url.includes("://") ? url : "http://" + url;
    return new URL(u).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * Returns the junk kind for a (url, title), or null when the document is NOT junk.
 * Deterministic, byte-for-byte mirror of retr.py junk_kind().
 */
export function junkKind(url: string | null | undefined, title: string | null | undefined): JunkKind | null {
  const t = (title || "").trim().toLowerCase();
  const u = (url || "").toLowerCase();

  if (t.startsWith("topic probe")) return "topic-probe";
  if (t.includes("[link-farm")) return "link-farm";
  if (t.includes("[sitemap")) return "sitemap";
  if (
    t.startsWith("results for") ||
    u.includes("/search") || u.includes("search?") ||
    u.includes("?q=") || u.includes("&q=") || u.includes("?s=")
  ) {
    return "search-results";
  }
  if (TERMS_TERMS.some((x) => t.includes(x))) return "terms";
  if (t.includes("sitemap") || u.replace(/\/+$/, "").endsWith("/sitemap") || u.endsWith("sitemap.xml")) {
    return "sitemap";
  }

  // A genuine downloadable file is never navigation/junk.
  if (FILE_EXT_RE.test(u)) return null;

  const path = pathOf(url || "");
  const segs = path.split("/").filter((s) => s.length > 0);
  if (segs.length === 0) return "navigation";
  if (segs.every((s) => NAV_VOCAB.has(s.toLowerCase()))) return "navigation";
  if (NAV_VOCAB.has(segs[segs.length - 1].toLowerCase())) return "navigation";
  if (NAV_VOCAB.has(t) || NAV_TITLE_SET.has(t)) return "navigation";
  return null;
}

/** Convenience boolean: is this document deterministic junk (nav/search/sitemap/...)? */
export function isJunkDoc(url: string | null | undefined, title: string | null | undefined): boolean {
  return junkKind(url, title) !== null;
}

// ── Primary-disclosure tier (B2 — annual report / URD / registration / TCFD /
//    ESRS / CSRD / sustainability / regulatory filing) ───────────────────────────
//
// This is the "authoritative disclosure" tier that must survive truncation and is
// guaranteed a per-measure force-include reserve. It is deliberately recall-biased
// (it only ever ADDS protection when the profile is ON) and is driven purely by
// URL/title shape + filing host — no company or topic literals.

const PRIMARY_DISCLOSURE_TITLE_RE = new RegExp(
  [
    "annual report",
    "integrated report",
    "universal registration document",
    "registration document",
    "\\b10-?k\\b", "\\b20-?f\\b", "\\b40-?f\\b",
    "form 10-?k", "form 20-?f",
    "annual report on form",
    "sustainability report",
    "sustainability statement",
    "climate( |-)related",
    "\\btcfd\\b", "task force on climate",
    "\\besrs\\b", "\\bcsrd\\b",
    "esg report",
    "non-financial (statement|report)",
    "proxy statement", "def ?14a",
  ].join("|"),
  "i",
);

const PRIMARY_DISCLOSURE_URL_RE = new RegExp(
  [
    "annual[-_]?report",
    "integrated[-_]?report",
    "universal[-_]?registration",
    "[-_/]urd[-_./]", "[-_]urd\\.", "urd[-_]?\\d",
    "10-?k", "20-?f", "40-?f", "def ?14a",
    "sustainability[-_]?report",
    "tcfd",
    "esrs", "csrd",
    "registration[-_]?document",
  ].join("|"),
  "i",
);

/**
 * True when a document's URL/title (or filing host) identifies it as a primary
 * disclosure: annual report / URD / registration document / 10-K/20-F/40-F /
 * sustainability / TCFD / ESRS-CSRD / proxy, or any regulator/exchange filing host.
 */
export function isPrimaryDisclosureTier(
  url: string | null | undefined,
  title: string | null | undefined,
): boolean {
  const u = url || "";
  const t = title || "";
  // A junk page is never a primary disclosure, even if its title contains a
  // disclosure word (e.g. a "Sustainability" nav landing page).
  if (isJunkDoc(u, t)) return false;
  if (isFilingHost(hostOf(u))) return true;
  if (PRIMARY_DISCLOSURE_TITLE_RE.test(t)) return true;
  if (PRIMARY_DISCLOSURE_URL_RE.test(u)) return true;
  return false;
}

// ── B5 in-corpus recency: edition year + disclosure-family grouping ─────────────

/** Most-recent plausible 4-digit year (1990–2099) found in title then URL, or null. */
export function editionYear(
  url: string | null | undefined,
  title: string | null | undefined,
): number | null {
  const hay = `${title || ""} ${url || ""}`;
  const matches = hay.match(/\b(?:19|20)\d{2}\b/g);
  if (!matches) return null;
  const years = matches.map((y) => parseInt(y, 10)).filter((y) => y >= 1990 && y <= 2099);
  if (years.length === 0) return null;
  return Math.max(...years);
}

/**
 * A stable key grouping "the same disclosure across editions". We strip the
 * edition year and volatile digits from the registrable domain + last path
 * segment (or the title when no useful path), so e.g. the 2019 and 2023 URDs of
 * one issuer collapse to one family. Deterministic; used only to prefer the
 * latest edition when MULTIPLE editions are present (never to drop the only copy).
 */
export function disclosureFamilyKey(
  url: string | null | undefined,
  title: string | null | undefined,
): string {
  const host = regDomain(hostOf(url));
  const path = pathOf(url || "");
  const segs = path.split("/").filter((s) => s.length > 0);
  const last = segs.length > 0 ? segs[segs.length - 1] : "";
  const stripYearAndNums = (s: string) =>
    s
      .toLowerCase()
      .replace(/\b(?:19|20)\d{2}\b/g, "")
      .replace(/\.(pdf|docx?|xlsx?|pptx?|csv|zip)$/i, "")
      .replace(/[0-9]+/g, "")
      .replace(/[^a-z]+/g, "");
  const base = last ? stripYearAndNums(last) : stripYearAndNums(title || "");
  return `${host}|${base}`;
}

/**
 * Given a list of candidate docs (docIndex + url + title), return the set of
 * docIndexes that are SUPERSEDED — i.e. an older edition of a disclosure family
 * for which a strictly newer dated edition also exists in the list. A family with
 * only one edition, or whose editions are all undated / same-year, yields NO
 * superseded entries (so the only copy is never demoted — scope B5 constraint).
 */
export function supersededEditionDocIndexes(
  docs: Array<{ docIndex: number; url?: string | null; title?: string | null }>,
): Set<number> {
  const byFamily = new Map<string, Array<{ docIndex: number; year: number | null }>>();
  for (const d of docs) {
    const key = disclosureFamilyKey(d.url, d.title);
    const arr = byFamily.get(key) || [];
    arr.push({ docIndex: d.docIndex, year: editionYear(d.url, d.title) });
    byFamily.set(key, arr);
  }
  const superseded = new Set<number>();
  for (const [, arr] of byFamily) {
    if (arr.length < 2) continue;
    const years = arr.map((a) => a.year).filter((y): y is number => y !== null);
    if (years.length === 0) continue;
    const maxYear = Math.max(...years);
    // Only supersede a dated edition that is strictly older than the newest dated
    // edition. Undated editions are never superseded (fail-open: keep them).
    for (const a of arr) {
      if (a.year !== null && a.year < maxYear) superseded.add(a.docIndex);
    }
  }
  return superseded;
}
