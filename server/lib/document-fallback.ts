// ─── Alternative-source document fallback (Item 11e, fix #2) ─────────────────
// General, topic-agnostic logic for recovering a logical document from an
// ALTERNATIVE source when the originally-chosen URL fails to fetch.
//
// The item11e analysis showed the worst-hit host is sec.gov (circuit-broken) and
// that paywalled financial-press mirrors (wsj/reuters) fail unrecoverably — while
// the SAME logical filing is frequently also reachable from the issuer's own site
// or an exchange/regulatory repository. The pipeline already discovers multiple
// candidate URLs per company; this module lets a failed fetch fall back to a
// different candidate that points at the SAME logical document but a DIFFERENT
// source class, rather than losing the document entirely.
//
// Pure and network-free: callers supply the already-discovered candidate URLs and
// decide how to fetch the chosen alternative. No hardcoded company/topic data.

export type SourceClass =
  | "issuer-site" // the company's own domain / IR subdomain
  | "exchange-regulatory" // SEC/ASX/LSE/regulator/exchange filing repositories
  | "aggregator" // third-party data aggregators & financial press
  | "unknown";

// Exchange / regulatory filing repositories (host suffix match). General set of
// the major primary-source repositories — NOT tied to any framework or company.
const EXCHANGE_REGULATORY_HOSTS: RegExp[] = [
  /(^|\.)sec\.gov$/i,
  /(^|\.)efts\.sec\.gov$/i,
  /(^|\.)asx\.com\.au$/i,
  /(^|\.)announcements\.asx\.com\.au$/i,
  /(^|\.)londonstockexchange\.com$/i,
  /(^|\.)rns-pdf\.londonstockexchange\.com$/i,
  /(^|\.)nationalstorage\.com$/i,
  /(^|\.)sedar\.com$/i,
  /(^|\.)sedarplus\.ca$/i,
  /(^|\.)filings\.xbrl\.org$/i,
  /(^|\.)data\.fca\.org\.uk$/i,
  /(^|\.)find-and-update\.company-information\.service\.gov\.uk$/i,
  /(^|\.)jpx\.co\.jp$/i,
  /(^|\.)hkexnews\.hk$/i,
  /(^|\.)bseindia\.com$/i,
  /(^|\.)nseindia\.com$/i,
];

// Third-party data aggregators & financial press (never the primary issuer).
const AGGREGATOR_HOSTS: RegExp[] = [
  /(^|\.)wsj\.com$/i,
  /(^|\.)reuters\.com$/i,
  /(^|\.)bloomberg\.com$/i,
  /(^|\.)ft\.com$/i,
  /(^|\.)seekingalpha\.com$/i,
  /(^|\.)investing\.com$/i,
  /(^|\.)simplywall\.st$/i,
  /(^|\.)stocktitan\.net$/i,
  /(^|\.)alphaspread\.com$/i,
  /(^|\.)fintel\.io$/i,
  /(^|\.)scribd\.com$/i,
  /(^|\.)marketscreener\.com$/i,
  /(^|\.)finance\.yahoo\.com$/i,
  /(^|\.)sustainabilityreports\.com$/i,
  /(^|\.)financialfilings\.com$/i,
  /(^|\.)annualreports\.com$/i,
];

export function hostOf(url: string): string {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.startsWith("www.") ? h.slice(4) : h;
  } catch {
    return "";
  }
}

/**
 * Classify a URL's source class. `issuerHosts` are the company's own registrable
 * domains / IR subdomains (supplied by the caller from company data — kept out of
 * this module so it stays topic/company-agnostic).
 */
export function classifySourceClass(url: string, issuerHosts: readonly string[] = []): SourceClass {
  const host = hostOf(url);
  if (!host) return "unknown";
  for (const ih of issuerHosts) {
    const h = ih.toLowerCase().replace(/^www\./, "");
    if (h && (host === h || host.endsWith("." + h))) return "issuer-site";
  }
  if (EXCHANGE_REGULATORY_HOSTS.some((rx) => rx.test(host))) return "exchange-regulatory";
  if (AGGREGATOR_HOSTS.some((rx) => rx.test(host))) return "aggregator";
  return "unknown";
}

// ─── Logical document identity ───────────────────────────────────────────────
// Two URLs are "the same logical document" when they are the same company's same
// document type for the same reporting period — regardless of which host serves
// them. This lets a failure at one URL reuse / fall back to another.

export interface LogicalDocId {
  companyKey: string;
  docType: string;
  periodKey: string; // e.g. "2024", or "" when no year could be derived
}

export interface LogicalDocInput {
  companyKey: string | number;
  title?: string | null;
  type?: string | null;
  url?: string | null;
}

const DOC_TYPE_PATTERNS: Array<[RegExp, string]> = [
  [/annual\s+report|annual\s+review|form\s*10-?k|form\s*20-?f|appendix\s*4e/i, "annual-report"],
  [/sustainability\s+report|esg\s+report|tcfd|csr\s+report/i, "sustainability-report"],
  [/proxy\s+statement|def\s*14a|notice\s+of\s+meeting/i, "proxy"],
  [/quarterly|10-?q|half[-\s]?year|interim\s+report/i, "interim-report"],
  [/modern\s+slavery/i, "modern-slavery"],
];

export function normaliseDocType(title?: string | null, type?: string | null): string {
  const hay = `${title || ""} ${type || ""}`;
  for (const [rx, label] of DOC_TYPE_PATTERNS) {
    if (rx.test(hay)) return label;
  }
  // Fall back to the raw type (html/pdf is not a doc TYPE, so treat as generic).
  const t = (type || "").toLowerCase();
  if (t && t !== "html" && t !== "pdf") return t;
  return "generic";
}

export function derivePeriodKey(title?: string | null, url?: string | null): string {
  const hay = `${title || ""} ${url || ""}`;
  // Prefer a 4-digit year in 1990-2099.
  const m = hay.match(/\b(19[9]\d|20[0-5]\d)\b/g);
  if (m && m.length) {
    // Use the latest plausible year mentioned.
    return String(Math.max(...m.map(Number)));
  }
  // FY notation, e.g. FY24 / FY2024.
  const fy = hay.match(/\bFY\s?(\d{2,4})\b/i);
  if (fy) {
    const n = fy[1].length === 2 ? `20${fy[1]}` : fy[1];
    return n;
  }
  return "";
}

export function deriveLogicalDocId(input: LogicalDocInput): LogicalDocId {
  return {
    companyKey: String(input.companyKey).trim().toLowerCase(),
    docType: normaliseDocType(input.title, input.type),
    periodKey: derivePeriodKey(input.title, input.url),
  };
}

/** Stable string form of a LogicalDocId for use as a cache key. */
export function logicalDocKey(id: LogicalDocId): string {
  return `${id.companyKey}::${id.docType}::${id.periodKey}`;
}

export interface SourceCandidate {
  url: string;
  /** Optional precomputed class; derived from the URL when omitted. */
  sourceClass?: SourceClass;
}

export interface AlternativePick {
  url: string;
  sourceClass: SourceClass;
  reason: string;
}

/**
 * Given a URL that failed to fetch and a set of candidate URLs for the SAME
 * logical document, choose the best alternative to try next.
 *
 * Strategy (general, host-agnostic):
 *  - Never return the failed URL (or an exact duplicate of it).
 *  - Prefer a candidate from a DIFFERENT source class than the one that failed.
 *  - Class preference order depends on what failed:
 *      issuer-site failed      → prefer exchange-regulatory, then aggregator
 *      exchange-regulatory failed → prefer issuer-site, then aggregator
 *      aggregator/unknown failed  → prefer exchange-regulatory, then issuer-site
 *  - Aggregators are always the last resort (they paywall / render empty).
 */
export function pickAlternativeSource(
  failedUrl: string,
  candidates: readonly SourceCandidate[],
  issuerHosts: readonly string[] = [],
): AlternativePick | null {
  const norm = (u: string) => u.trim().replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
  const failedNorm = norm(failedUrl);
  const failedClass = classifySourceClass(failedUrl, issuerHosts);

  const pool = candidates
    .map((c) => ({
      url: c.url,
      sourceClass: c.sourceClass ?? classifySourceClass(c.url, issuerHosts),
    }))
    .filter((c) => c.url && norm(c.url) !== failedNorm);

  if (pool.length === 0) return null;

  const orderFor = (fc: SourceClass): SourceClass[] => {
    switch (fc) {
      case "issuer-site":
        return ["exchange-regulatory", "aggregator"];
      case "exchange-regulatory":
        return ["issuer-site", "aggregator"];
      default:
        return ["exchange-regulatory", "issuer-site", "aggregator"];
    }
  };

  const order = orderFor(failedClass);
  for (const cls of order) {
    const hit = pool.find((c) => c.sourceClass === cls);
    if (hit) {
      return {
        url: hit.url,
        sourceClass: hit.sourceClass,
        reason: `fallback from ${failedClass} to ${cls}`,
      };
    }
  }

  // No different-class candidate; fall back to any remaining candidate that is
  // not itself an aggregator (a same-class non-aggregator mirror still helps).
  const nonAgg = pool.find((c) => c.sourceClass !== "aggregator");
  if (nonAgg) {
    return {
      url: nonAgg.url,
      sourceClass: nonAgg.sourceClass,
      reason: `same-class mirror fallback (${nonAgg.sourceClass})`,
    };
  }
  // Last resort: an aggregator is better than nothing.
  return { url: pool[0].url, sourceClass: pool[0].sourceClass, reason: "last-resort aggregator" };
}
