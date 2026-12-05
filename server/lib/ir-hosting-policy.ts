// ir-hosting-policy.ts — shared IR-hosting-domain policy + framework alternative
// (subsidiary/alternative) own-domain matching.
//
// Two related, DATA-driven mechanisms for deciding whether a document counts as a
// company's OWN disclosure:
//
// 1) SHARED IR-HOSTING DOMAINS (e.g. q4cdn.com and similar CDNs that host MANY
//    different issuers' IR material under one registrable domain). A shared IR
//    host must NOT be accepted as the company's own disclosure merely because the
//    whole domain is an IR host. It is accepted ONLY when EITHER:
//      (a) the document is linked from the company's VERIFIED IR site, OR
//      (b) the document itself NAMES the company as the issuer.
//    The set of shared IR-hosting domains is framework-level/config DATA (a
//    configurable list), consulted by the matcher — never hard-coded company
//    names, never an unconditional whole-domain promotion.
//
// 2) ALTERNATIVE / SUBSIDIARY OWN-DOMAINS (e.g. a group's alternative TLD or a
//    subsidiary brand domain). These are DATA keyed to the framework/company rows
//    (frameworks.subsidiary_domains or an alternative-domain field). A document on
//    such a domain counts as own-disclosure by whole-domain, exactly like the
//    primary company domain — because a dedicated single-issuer domain is not
//    shared. (A domain that is BOTH alternative-listed AND a shared IR host is
//    still governed by the shared-host rule above: shared-host wins.)
//
// COMPLETELY GENERIC: no company / framework / measure names and no specific
// domain literals appear here. All specific domains live as seed/config DATA —
// see scripts/seed/ir-hosting-and-alternative-domains.sql.

import { registrableDomainOf } from "./provenance.js";

/** Clean a host out of a bare host or a full URL. Returns "" when unusable. */
function hostFrom(hostOrUrl: string | null | undefined): string {
  const raw = (hostOrUrl || "").trim();
  if (!raw) return "";
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return new URL(raw).hostname.toLowerCase();
  } catch {
    /* fall through */
  }
  return raw.replace(/^\/\//, "").split("/")[0].split("?")[0].toLowerCase();
}

/** Reduce a list of host/URL/domain strings to a set of registrable domains. */
export function toRegistrableSet(list: string[] | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const reg = registrableDomainOf(hostFrom(entry));
    if (reg) out.add(reg);
  }
  return out;
}

/** True when the host's registrable domain is in the shared IR-hosting DATA list. */
export function isSharedIrHost(
  hostOrUrl: string | null | undefined,
  sharedIrHosts: string[] | null | undefined,
): boolean {
  const set = toRegistrableSet(sharedIrHosts);
  if (set.size === 0) return false;
  const reg = registrableDomainOf(hostFrom(hostOrUrl));
  return !!reg && set.has(reg);
}

/** True when the host's registrable domain matches a framework alternative /
 *  subsidiary own-domain (DATA). */
export function isAlternativeOwnDomain(
  hostOrUrl: string | null | undefined,
  alternativeDomains: string[] | null | undefined,
): boolean {
  const set = toRegistrableSet(alternativeDomains);
  if (set.size === 0) return false;
  const reg = registrableDomainOf(hostFrom(hostOrUrl));
  return !!reg && set.has(reg);
}

export interface SharedIrDecisionInput {
  /** The document's host or URL. */
  hostOrUrl: string | null | undefined;
  /** Framework-level DATA: the configurable shared IR-hosting domain list. */
  sharedIrHosts?: string[] | null;
  /** (a) the document is linked from the company's verified IR site. */
  linkedFromVerifiedIr?: boolean | null;
  /** (b) the document itself names the company as the issuer. */
  documentNamesIssuer?: boolean | null;
}

export type OwnDisclosureDecision =
  | "accept-own" // counts as the company's own disclosure
  | "reject-shared-unverified" // shared IR host, neither (a) nor (b) → not own
  | "not-shared"; // host is not a shared IR host → this policy is silent

/**
 * THE shared-IR-host mechanism. For a document on a shared IR-hosting domain,
 * accept it as own-disclosure ONLY when linked-from-verified-IR OR
 * document-names-issuer; otherwise reject the whole-domain acceptance. When the
 * host is NOT a shared IR host, returns "not-shared" (the caller applies its
 * normal domain rules). Pure.
 */
export function decideSharedIrHost(input: SharedIrDecisionInput): OwnDisclosureDecision {
  if (!isSharedIrHost(input.hostOrUrl, input.sharedIrHosts)) return "not-shared";
  if (input.linkedFromVerifiedIr === true || input.documentNamesIssuer === true) {
    return "accept-own";
  }
  return "reject-shared-unverified";
}

export interface OwnDisclosureInput extends SharedIrDecisionInput {
  /** The company's primary verified domain. */
  companyDomain?: string | null;
  /** Framework alternative / subsidiary own-domains (DATA). */
  alternativeDomains?: string[] | null;
}

/**
 * Convenience resolver combining both mechanisms, for callers that want a single
 * yes/no on "does this host count as the company's own disclosure?". Pure.
 *
 * Order of precedence:
 *   1. Shared IR host → governed strictly by decideSharedIrHost (a)/(b). This
 *      wins even if the domain is also alternative-listed, because a shared host
 *      is never a single-issuer domain.
 *   2. Primary company domain (whole-domain match) → own.
 *   3. Alternative / subsidiary own-domain (whole-domain match) → own.
 *   4. Otherwise → not own (by this policy).
 */
export function isOwnDisclosureHost(input: OwnDisclosureInput): boolean {
  const reg = registrableDomainOf(hostFrom(input.hostOrUrl));
  if (!reg) return false;

  // 1. Shared IR host takes precedence.
  if (isSharedIrHost(input.hostOrUrl, input.sharedIrHosts)) {
    return decideSharedIrHost(input) === "accept-own";
  }

  // 2. Primary company domain.
  const primaryReg = registrableDomainOf(hostFrom(input.companyDomain));
  if (primaryReg && primaryReg === reg) return true;

  // 3. Alternative / subsidiary own-domains.
  if (isAlternativeOwnDomain(input.hostOrUrl, input.alternativeDomains)) return true;

  return false;
}
