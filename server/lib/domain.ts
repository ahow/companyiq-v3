// Public-suffix-aware domain parsing.
//
// The company's own domain (companies.domain) is used as the anchor for
// discovery / own-site fetching and for own-domain membership in the retrieval
// confidence flags. Historically this was parsed naively (lowercase + strip
// leading www.), which silently breaks for domains stored as a bare public
// suffix (e.g. "com.qa", "co.th") or for any domain under a multi-label public
// suffix where naive "last two labels" logic yields the suffix instead of the
// real registrable domain (e.g. "foo.com.qa" -> naive "com.qa").
//
// This module uses the Mozilla Public Suffix List (via `tldts`, ICANN section
// only) to extract the registrable domain (eTLD+1) and to DETECT a bare public
// suffix / malformed value so callers can flag it rather than silently anchoring
// discovery to an entire TLD.
//
// tldts bundles the PSL inline (no network at runtime) and has no runtime
// dependencies. This module is server-only (Node). The shared/browser module
// `shared/retrieval-confidence.ts` stays dependency-free: the server computes the
// registrable domain here and INJECTS it into the shared helpers rather than the
// shared module importing a Node lib.
import { parse } from "tldts";

export type ParsedDomainReason = "empty" | "bare-public-suffix" | "malformed";

export interface ParsedDomain {
  /** The trimmed/lowercased/scheme-stripped input that was classified. */
  input: string;
  /** Registrable domain (eTLD+1), e.g. "example.com", "foo.com.qa". null if invalid. */
  registrable: string | null;
  /** True when a registrable domain could be extracted. */
  valid: boolean;
  /** Why it is invalid (only set when valid === false). */
  reason?: ParsedDomainReason;
  /** The public suffix tldts matched (e.g. "com.qa"), when known. */
  publicSuffix?: string | null;
}

/** Strip scheme, path, query and leading www. from a raw domain/URL string. */
export function cleanDomainInput(raw: string | null | undefined): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "") // scheme://
    .replace(/[/?#].*$/, "") // path / query / fragment
    .replace(/^www\./, "");
}

/**
 * Parse a stored company domain (or a URL host) into its registrable domain
 * using the public suffix list.
 *
 * - "example.com" / "www.example.com" / "sub.example.com" -> registrable "example.com"
 * - "foo.com.qa" / "bar.co.th" -> registrable "foo.com.qa" / "bar.co.th" (multi-label suffix)
 * - "com.qa" / "co.th" (bare public suffix, no registrable label) -> invalid, "bare-public-suffix"
 * - "" / null -> invalid, "empty"
 * - unparseable junk -> invalid, "malformed"
 */
export function parseRegistrableDomain(raw: string | null | undefined): ParsedDomain {
  const input = cleanDomainInput(raw);
  if (!input) return { input, registrable: null, valid: false, reason: "empty" };
  const p = parse(input, { allowPrivateDomains: false });
  if (p.domain) {
    return { input, registrable: p.domain, valid: true, publicSuffix: p.publicSuffix ?? null };
  }
  if (p.publicSuffix) {
    // A recognised public suffix with no registrable label in front of it.
    return { input, registrable: null, valid: false, reason: "bare-public-suffix", publicSuffix: p.publicSuffix };
  }
  return { input, registrable: null, valid: false, reason: "malformed", publicSuffix: null };
}

/**
 * Convenience: the registrable domain to use as the own-site anchor, or "" when
 * the stored domain is invalid (bare suffix / malformed / empty). Returning ""
 * makes own-domain matching fall back to the un-anchored path instead of
 * silently matching an entire TLD.
 */
export function companyRegistrableDomain(raw: string | null | undefined): string {
  return parseRegistrableDomain(raw).registrable ?? "";
}

/** The host (lowercased, no leading www.) of a URL, or "" if unparseable. */
function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  const raw = String(url).trim();
  if (!raw) return "";
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "http://" + raw;
    let host = new URL(withScheme).hostname.toLowerCase();
    if (host.startsWith("www.")) host = host.slice(4);
    return host;
  } catch {
    return "";
  }
}

/**
 * True when `url`'s host is the company's registrable domain or a subdomain of
 * it. `companyRegistrable` MUST already be a registrable domain (e.g. from
 * companyRegistrableDomain). An empty anchor returns false.
 */
export function isSubdomainOfRegistrable(url: string | null | undefined, companyRegistrable: string): boolean {
  if (!companyRegistrable) return false;
  const host = hostOf(url);
  if (!host) return false;
  return host === companyRegistrable || host.endsWith("." + companyRegistrable);
}
