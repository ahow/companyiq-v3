// ─── Source provenance classifier (item11e download-resilience) ──────────────
// Classifies a document URL into one of three provenance classes, DATA-DRIVEN
// from the fetch-host-policy (regulator + paywall/aggregator host lists) plus the
// company's own issuer hosts (supplied by the caller from company data, so no
// company-specific data lives here):
//
//   - "company-owned": hosted on the company's own registrable domain / IR host.
//   - "regulatory":    a regulator/exchange filing repository (sec.gov, asx, …).
//   - "third-party":   everything else (news, aggregators, paywalls, unknown).
//
// FAIL OPEN: with empty host lists every non-issuer host is "third-party", which
// is the neutral class (base budget, normal retries) — i.e. the engine behaves as
// if no policy existed. Pure and network-free, so it is unit-testable and shared
// by both the budget policy (fix 2) and the read-only provenance report.

import { getFetchHostPolicy, type FetchHostPolicy } from "./fetch-host-policy.js";

export type ProvenanceClass = "company-owned" | "regulatory" | "third-party";

/** Registrable-ish host of a URL, lowercased, with a leading www. stripped. */
export function hostOf(url: string): string {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.startsWith("www.") ? h.slice(4) : h;
  } catch {
    return "";
  }
}

/** True when `host` equals `entry` or is a sub-domain of it (suffix match). */
export function hostMatches(host: string, entry: string): boolean {
  if (!host || !entry) return false;
  const h = host.toLowerCase().replace(/^www\./, "");
  const e = entry.toLowerCase().replace(/^www\./, "");
  return h === e || h.endsWith("." + e);
}

/** True when `host` matches any entry in `list`. */
export function hostInList(host: string, list: readonly string[]): boolean {
  return list.some((e) => hostMatches(host, e));
}

/**
 * Classify a URL's provenance. `issuerHosts` are the company's own registrable
 * domains / IR subdomains (from company data). Classification order:
 *   issuer host  → company-owned
 *   regulator host → regulatory
 *   otherwise    → third-party (includes aggregators, paywalls, unknown).
 */
export function classifyProvenance(
  url: string,
  issuerHosts: readonly string[] = [],
  policy: FetchHostPolicy = getFetchHostPolicy(),
): ProvenanceClass {
  const host = hostOf(url);
  if (!host) return "third-party";
  for (const ih of issuerHosts) {
    if (ih && hostMatches(host, ih)) return "company-owned";
  }
  if (hostInList(host, policy.regulatorHosts)) return "regulatory";
  return "third-party";
}

/**
 * Whether a host is a known paywalled/aggregator source (fix 4: short-circuit
 * retries). FAIL OPEN: an empty list returns false everywhere (retry as normal).
 */
export function isPaywallAggregatorHost(
  host: string,
  policy: FetchHostPolicy = getFetchHostPolicy(),
): boolean {
  return hostInList(host, policy.paywallAggregatorHosts);
}
