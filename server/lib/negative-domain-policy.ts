// negative-domain-policy.ts — framework-level block-list for source domains.
//
// A framework may carry a `negative_domains` block-list (a real column on the
// `frameworks` table). When a document's source host resolves to a registrable
// domain (eTLD+1) that matches an entry in the framework's negative_domains, the
// document must be BLOCKED from counting as any kind of disclosure for that
// framework — it is junk / unrelated hosting that happens to surface in search.
//
// COMPLETELY GENERIC: this module contains NO hard-coded company, framework or
// measure names, and NO specific domain literals. The block-list is DATA, read
// off the framework object and passed in by the caller. The specific entries
// (e.g. klover.ai) live only as seed/migration DATA on the frameworks row, never
// as string literals in code — see scripts/seed/negative-domains-klover.sql.
//
// The matching semantics intentionally mirror the issuer-domain matcher in
// provenance.ts (registrableDomainOf): a block entry blocks the WHOLE registrable
// domain, i.e. the bare domain and every sub-domain of it.

import { registrableDomainOf } from "./provenance.js";

/** Minimal shape of the framework fields this policy reads. */
export interface NegativeDomainFramework {
  /** The framework-level block-list (frameworks.negative_domains). May be null. */
  negativeDomains?: string[] | null;
}

/** Extract a clean host from a raw host-or-URL string. Returns "" when unusable. */
function hostFrom(hostOrUrl: string | null | undefined): string {
  const raw = (hostOrUrl || "").trim();
  if (!raw) return "";
  // Accept either a bare host or a full URL.
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      return new URL(raw).hostname.toLowerCase();
    }
  } catch {
    /* fall through to bare-host handling */
  }
  // Bare host (possibly with a path appended) — take the authority segment.
  return raw.replace(/^\/\//, "").split("/")[0].split("?")[0].toLowerCase();
}

/**
 * Normalise a framework block-list to a de-duplicated set of registrable
 * domains. Invalid / empty entries are dropped. Pure.
 */
export function normalizeNegativeDomains(
  negativeDomains: string[] | null | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(negativeDomains)) return out;
  for (const entry of negativeDomains) {
    if (typeof entry !== "string") continue;
    const reg = registrableDomainOf(hostFrom(entry));
    if (reg) out.add(reg);
  }
  return out;
}

/**
 * THE mechanism. True when `hostOrUrl` resolves to a registrable domain that is
 * present in the framework's negative_domains block-list — i.e. the document
 * must NOT be classified/counted as disclosure for this framework.
 *
 * Blocks the whole registrable domain: an entry `klover.ai` blocks `klover.ai`,
 * `www.klover.ai`, `ir.klover.ai`, `blog.klover.ai`, etc. A different registrable
 * domain that merely contains the label (e.g. `klover.ai.evil.com` →
 * registrable `evil.com`) is NOT blocked.
 *
 * Pure and null-safe: an empty/absent block-list blocks nothing.
 */
export function isDomainBlockedByNegativeList(
  hostOrUrl: string | null | undefined,
  framework: NegativeDomainFramework | null | undefined,
): boolean {
  const blocklist = normalizeNegativeDomains(framework?.negativeDomains);
  if (blocklist.size === 0) return false;
  const reg = registrableDomainOf(hostFrom(hostOrUrl));
  if (!reg) return false;
  return blocklist.has(reg);
}

/**
 * Companion for the classification path: returns the matched block entry (the
 * registrable domain) when blocked, else null — useful for recording WHY a
 * document was dropped. Pure.
 */
export function matchedNegativeDomain(
  hostOrUrl: string | null | undefined,
  framework: NegativeDomainFramework | null | undefined,
): string | null {
  const blocklist = normalizeNegativeDomains(framework?.negativeDomains);
  if (blocklist.size === 0) return null;
  const reg = registrableDomainOf(hostFrom(hostOrUrl));
  if (reg && blocklist.has(reg)) return reg;
  return null;
}
