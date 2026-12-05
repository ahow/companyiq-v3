// U17 — Source-provenance classifier.
//
// Determines whether a document is "issuer" (authored or filed by the target
// company) or "third_party" (about the target company but authored elsewhere).
//
// The pre-U17 classifier in pipeline.ts:295 uses hostname-only comparison
// against company.domain, which produced two systematic misclassifications:
//
//   (a) sec.gov EDGAR filings of the target company were tagged third_party
//       because the URL host is sec.gov, not e.g. newmont.com. This
//       under-scored issuers with rich SEC disclosure.
//
//   (b) Third-party PDFs that mention the target company as a case study
//       (e.g. Proteus Partners biodiversity training PDFs) were retained in
//       the corpus and their bullets quoted as if they were the issuer's own
//       disclosure. This produced false-positive Yes verdicts.
//
// R2 (2026-09-04) extended the classifier to a THIRD host class:
//   (c) Investor-relations CDNs and hosted-IR platforms (q4cdn.com, mziq.com,
//       precisionir.com, cloudfront-based IR distributions). These are shared
//       by many issuers but always encode the issuer's identity in the URL
//       path or filename. A Q4 Inc URL like `s24.q4cdn.com/382246808/files/...`
//       encodes the SEC CIK; an MZiQ URL like `api.mziq.com/mzfilemanager/v2/d/
//       c8182463-4b7e-408c-9d0f-42797662435e/...` carries the issuer's tenant
//       ID. Both are first-party equivalents. The pre-R2 classifier tagged
//       these as third_party because their hostname doesn't match the issuer's
//       corporate domain, which caused systematic recall loss on US-listed
//       (Q4 Inc) and Brazilian (MZiQ) issuers.
//
// Under the R2 rule set, per user steer (2026-09-04):
//   - Title + URL path is the PRIMARY signal for issuer identity.
//   - Content (if available) is the SECONDARY signal, used to corroborate
//     or as fallback when title/URL yields no signal.
//   - CDN + IR-platform hosts are treated as a distinct "ir_platform" class
//     that resolves to `issuer` when identity is confirmed and `third_party`
//     when it is not.
//
// The classifier here:
//   1. Recognises regulator/registry hosting patterns (SEC EDGAR, ASIC,
//      HKEX, SEDAR+, Australian Modern Slavery Register, LSE RNS, etc.).
//   2. Recognises IR-platform / hosted-IR CDN patterns (Q4 Inc, MZiQ, etc.).
//   3. For those hosts, applies an identity check that PREFERS title + URL
//      path signals over content.
//   4. For non-regulator, non-IR-platform hosts, retains the existing
//      hostname match against company.domain (and its related_domains).
//   5. Everything else is third_party.
//
// This module has no external dependencies beyond string parsing so it can
// be called from pipeline.ts (discovery-time tagging) and from analyzer.ts
// (verdict-time provenance gate).

export type ProvenanceClass = "issuer" | "third_party";

export interface ProvenanceInput {
  url: string;
  title?: string | null;
  content?: string | null; // may be a snippet; the first ~4KB is enough
  companyDomain?: string | null;
  relatedDomains?: string[] | null;
  companyName?: string | null;
  companyTicker?: string | null;
  companyAliases?: string[] | null; // distinctive tokens from deriveAliases()
  // R2 (2026-09-04): stable identifiers used to verify IR-platform / regulator
  // URLs whose paths encode issuer identity. All optional; classifier falls
  // back to name/ticker/alias identity when these are absent.
  companyIsin?: string | null;
  companySecCik?: string | null; // SEC EDGAR CIK, unpadded string of digits
  // R5c (2026-09-04): first-touch IR-platform tenant propagation. Callers
  // maintain a per-batch mutable map keyed by `<platform-label>:<tenant-id>`
  // with values that describe what confirmed the tenant. When the classifier
  // confirms a tenant via title/URL/content identity, it INSERTS an entry
  // into this map; subsequent sibling URLs on the same tenant match via a
  // cheap map lookup rather than needing their own identity signal.
  //
  // This closes the Newmont s24.q4cdn.com/382246808 recall gap identified in
  // the iter-14 investigation: R2 correctly recognised q4cdn.com as an IR
  // platform, but the Q4 tenant identifier (382246808) is a Q4-internal id
  // rather than a SEC CIK (Newmont's real CIK is 1164727), so the pre-R5c
  // `irPlatformPathIdentityMatch` returned false and the URL fell through to
  // third_party. With R5c, the FIRST Newmont Q4 URL that ALSO has a title
  // identity match (e.g. "Newmont 2024 Sustainability Report") writes
  // `q4:382246808 -> Newmont` into the map, and every later Q4 URL under
  // that tenant matches for free.
  //
  // The map is optional so callers that don't yet maintain one (tests, ad
  // hoc lookups) still get the pre-R5c behaviour. Stateless callers pass
  // undefined; batch-context callers pass a shared Map.
  knownIrTenants?: Map<string, IrTenantBinding>;
  // Domain-policy overrides (2026-11, human-in-the-loop). Keyed by registrable
  // domain (eTLD+1, lowercase). Consulted AFTER Rules 1/1a/1b/2/3 have had their
  // chance but BEFORE the Rule 4 third_party default. A 'primary' decision makes
  // the domain ELIGIBLE like a recognised IR/regulator host, but the existing
  // three-tier identity check MUST still match before the doc becomes issuer —
  // there is NO unconditional promotion. A 'third_party' decision silences the
  // domain permanently. An absent key / empty / undefined map changes nothing.
  domainPolicies?: Map<string, { decision: "primary" | "third_party"; scope: string }>;
  // WS1 entity attribution (2026-11). Related listed companies / parents / peers
  // of the target, each carrying BOTH identifying names/aliases AND known domains.
  // Supplied by the caller from framework config (fail-open: absent/empty ⇒ the
  // entity-attribution exclusion never fires). Used by classifyEntityAttribution
  // to recognise a foreign (parent/peer) document by NAME even on a shared domain
  // — closing the domain-only gap where e.g. a parent's report on a shared brand
  // domain was promoted to the subsidiary's own evidence. Generic: no company,
  // framework or measure name is encoded here, only the DATA the matcher reads.
  relatedEntities?: RelatedEntity[] | null;
  // Issuer self-filed documents (2026-12, general issuer-resolution fix). URLs
  // the CALLER has established are THIS issuer's OWN primary filings — e.g.
  // documents the discovery layer retrieved for this company from a recognised
  // exchange / regulatory filing repository, corroborated as the issuer's own
  // (see the analyzer's buildSelfFiledUrls). Company DATA, not policy: it is
  // scoped to the single assessed issuer, so it can NEVER promote a different
  // company's document on a shared host. Consulted ONLY on recognised
  // regulator/exchange hosts, and ONLY as a fallback AFTER the three-tier
  // title/URL/content identity check has missed — it rescues the common case
  // where an exchange announcement PDF carries an opaque-hash URL, a generic
  // cover-page title ("Authorised by: For personal use only") and bounded
  // passage text that never repeats the issuer name, so none of the three text
  // tiers can bind the filing to its own filer. Fail-open: absent/empty ⇒ exact
  // pre-fix behaviour.
  selfFiledUrls?: string[] | null;
}

// A related listed company / parent / peer of the target, as supplied from
// framework config. All fields optional; an entry is usable if it carries at
// least a name, an alias, or a domain.
export interface RelatedEntity {
  name?: string | null;
  aliases?: string[] | null;
  domains?: string[] | null;
}

export interface IrTenantBinding {
  companyName: string; // canonical company name at the moment of binding
  companyIdentifier?: string | null; // any stable identifier available at binding time
  confirmedBy: "title" | "url-path" | "content"; // which identity tier confirmed the binding
}

export interface ProvenanceResult {
  provenance: ProvenanceClass;
  reason: string; // one-line explanation for logging / audit
  regulatorHost: string | null; // if the URL lives on a regulator host, its label
  irPlatformHost?: string | null; // if the URL lives on an IR-platform CDN, its label
  identitySignal?: "title" | "url-path" | "content" | "cik-match" | "tenant-match" | "none";
  // R5c: when this classifier call added a new (platform, tenant) binding
  // to the shared map, we surface it in the result so the caller can log
  // the propagation for audit. Undefined when no binding was written.
  boundIrTenant?: { platform: string; tenantId: string; confirmedBy: "title" | "url-path" | "content" };
}

// ─── Regulator / registry host patterns ─────────────────────────────────────

// Mirrors the STATUTORY_REGISTRY_HOSTS + REGULATORY_PRIMARY_HOST list in
// ranking.ts. Kept here as a self-contained mapping so the classifier does
// not import ranking.ts (which pulls the full issuer-profile chain).
//
// Keys are host suffixes; values are human-readable labels used only for the
// diagnostic reason string.
const REGULATOR_HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)sec\.gov$/i, "SEC EDGAR"],
  [/(^|\.)sedarplus\.ca$/i, "SEDAR+"],
  [/(^|\.)sedar\.com$/i, "SEDAR"],
  [/(^|\.)asx\.com\.au$/i, "ASX"],
  [/(^|\.)hkexnews\.hk$/i, "HKEX news"],
  [/(^|\.)hkex\.com\.hk$/i, "HKEX"],
  // R7g: ESMA ESEF filings repository — primary EU regulated-issuer filings
  [/(^|\.)filings\.xbrl\.org$/i, "ESMA ESEF filings"],
  [/(^|\.)modernslaveryregister\.gov\.au$/i, "Australian Modern Slavery Register"],
  [/(^|\.)find-and-update\.company-information\.service\.gov\.uk$/i, "UK Companies House"],
  [/(^|\.)data\.fca\.org\.uk$/i, "UK FCA"],
  [/(^|\.)fca\.org\.uk$/i, "UK FCA"],
  [/(^|\.)unternehmensregister\.de$/i, "German Unternehmensregister"],
  [/(^|\.)handelsregister\.de$/i, "German Handelsregister"],
  [/(^|\.)registers\.esma\.europa\.eu$/i, "ESMA registers"],
  [/(^|\.)esap\.europa\.eu$/i, "ESAP"],
  [/(^|\.)info-financiere\.fr$/i, "AMF (France)"],
  [/(^|\.)cnmv\.es$/i, "CNMV (Spain)"],
  [/(^|\.)1info\.it$/i, "1Info (Italy)"],
  [/(^|\.)registroimprese\.it$/i, "Registro Imprese"],
  [/(^|\.)afm\.nl$/i, "AFM (Netherlands)"],
  [/(^|\.)kvk\.nl$/i, "KvK (Netherlands)"],
  [/(^|\.)bolagsverket\.se$/i, "Bolagsverket"],
  [/(^|\.)brreg\.no$/i, "Brønnøysundregistrene"],
  [/(^|\.)datacvr\.virk\.dk$/i, "CVR (Denmark)"],
  [/(^|\.)zefix\.ch$/i, "Zefix (Switzerland)"],
  [/(^|\.)core\.cro\.ie$/i, "CRO (Ireland)"],
  [/(^|\.)disclosure2\.edinet-fsa\.go\.jp$/i, "EDINET (Japan)"],
  [/(^|\.)release\.tdnet\.info$/i, "TDnet (Japan)"],
  [/(^|\.)kind\.krx\.co\.kr$/i, "KRX (Korea)"],
  [/(^|\.)mops\.twse\.com\.tw$/i, "TWSE MOPS"],
  [/(^|\.)sgx\.com$/i, "SGX"],
  [/(^|\.)bseindia\.com$/i, "BSE India"],
  [/(^|\.)nseindia\.com$/i, "NSE India"],
  [/(^|\.)sebi\.gov\.in$/i, "SEBI"],
  [/(^|\.)cninfo\.com\.cn$/i, "CNINFO"],
  [/(^|\.)sse\.com\.cn$/i, "SSE"],
  [/(^|\.)szse\.cn$/i, "SZSE"],
  [/(^|\.)b3\.com\.br$/i, "B3 (Brazil)"],
  [/(^|\.)rad\.cvm\.gov\.br$/i, "CVM (Brazil)"],
  [/(^|\.)saudiexchange\.sa$/i, "Saudi Exchange"],
  [/(^|\.)adx\.ae$/i, "ADX"],
  [/(^|\.)dfm\.ae$/i, "DFM"],
  [/(^|\.)kap\.org\.tr$/i, "KAP (Turkey)"],
  [/(^|\.)maya\.tase\.co\.il$/i, "TASE (Israel)"],
  [/(^|\.)clientportal\.jse\.co\.za$/i, "JSE (South Africa)"],
  [/(^|\.)mca\.gov\.in$/i, "MCA (India)"],
  [/(^|\.)connectonline\.asic\.gov\.au$/i, "ASIC (Australia)"],
];

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return "";
  }
}

// ─── Search-engine redirect unwrapping (2026-10) ─────────────────────────────
//
// Discovery / grounding sometimes surfaces an issuer document behind a
// search-engine redirect mask rather than the document's own URL, e.g.
//   https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Freport.pdf
//   https://www.google.com/goto?url=<encoded target>&gsessionid=...
//   https://www.bing.com/ck/a?...&u=a1aHR0cHM...   (base64url, "a1" version tag)
// Classifying the mask host (google.com / bing.com) instead of the true target
// systematically tags the issuer's own disclosure third_party. We unwrap the
// mask to the real target URL BEFORE host classification.
//
// Only masks whose target is a plainly-decodable absolute http(s) URL are
// unwrapped. Some Google redirect tokens (the `/goto?url=CAES…` protobuf form)
// carry an OPAQUE/ENCRYPTED target that cannot be resolved client-side; those
// are left unchanged (honest no-op) and fall through to normal classification.
const REDIRECT_MASK_HOSTS: RegExp = /^(?:www\.)?(?:google\.[a-z.]+|bing\.com|duckduckgo\.com)$/i;
const REDIRECT_TARGET_PARAMS = ["url", "q", "u", "continue", "uddg", "target"];

function decodeMaybeBase64UrlTarget(v: string): string | null {
  // Bing /ck/a wraps the target as base64url, usually with a leading "a1"
  // version tag. Decode defensively; return a URL only if one actually falls out.
  const candidate = v.replace(/^a1/, "");
  try {
    const b64 = candidate.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    if (/^https?:\/\/\S+$/i.test(decoded)) return decoded;
  } catch {
    /* not base64 */
  }
  return null;
}

export function unwrapRedirectUrl(url: string, depth = 0): string {
  if (depth >= 3) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!REDIRECT_MASK_HOSTS.test(parsed.hostname.toLowerCase())) return url;
  for (const p of REDIRECT_TARGET_PARAMS) {
    const raw = parsed.searchParams.get(p); // URLSearchParams already %-decodes
    if (!raw) continue;
    let target: string | null = /^https?:\/\//i.test(raw) ? raw : null;
    if (!target) target = decodeMaybeBase64UrlTarget(raw);
    if (target) return unwrapRedirectUrl(target, depth + 1); // target may itself be a mask
    // param present but not a client-side-resolvable URL (e.g. Google's
    // encrypted protobuf token) — cannot unwrap; leave the URL unchanged.
  }
  return url;
}

function matchRegulatorHost(url: string): string | null {
  const host = hostOf(url);
  if (!host) return null;
  for (const [re, label] of REGULATOR_HOSTS) {
    if (re.test(host)) return label;
  }
  return null;
}

// Canonicalise a URL for self-filed-document membership comparison. Lowercases,
// drops the fragment, and trims a trailing slash so trivially-different renders
// of the same filing URL compare equal. Query strings are KEPT (some exchange
// repositories encode the filing id in the query, e.g. links.sgx.com FileID).
// Invalid URLs fall back to a trimmed/lowercased raw compare.
function normalizeUrlForMatch(url: string | null | undefined): string {
  const raw = (url || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    u.hash = "";
    let s = u.toString().toLowerCase();
    if (s.endsWith("/")) s = s.slice(0, -1);
    return s;
  } catch {
    return raw.toLowerCase().replace(/#.*$/, "").replace(/\/$/, "");
  }
}

// True when `url` is in the issuer's caller-supplied self-filed document set.
// The set is company-scoped (the single assessed issuer's own filings), so a
// hit is an authoritative ownership assertion independent of the per-quote text.
function isSelfFiledUrl(url: string, selfFiled: string[] | null | undefined): boolean {
  if (!selfFiled || selfFiled.length === 0) return false;
  const target = normalizeUrlForMatch(url);
  if (!target) return false;
  for (const s of selfFiled) {
    if (normalizeUrlForMatch(s) === target) return true;
  }
  return false;
}

// ─── IR-platform / hosted-IR CDN patterns (R2) ───────────────────────────────
//
// These are shared platforms that host issuer-authored documents (annual
// reports, sustainability reports, proxy statements, factsheets). Each
// platform encodes the issuer's identity in the URL path so we can attribute
// a given URL to the correct issuer even though the hostname is generic.
//
// Each entry: hostname pattern → human label + optional path extractor. The
// path extractor returns a stable identifier we can compare against the
// company's known identifiers (SEC CIK, ISIN, ticker) when available.
//
// Coverage is intentionally conservative — only well-known IR platforms with
// stable path conventions are listed here. Company-owned CDNs (a company's
// own `assets.<company>.com` or `media.<company>.com`) are matched by the
// standard domain rule (Rule 1) via related_domains, not here.
export interface IrPlatformSpec {
  hostRegex: RegExp;
  label: string;
  // Extract an issuer identifier from the URL path/subdomain, if the platform
  // encodes one in a predictable way. Return null if this URL doesn't carry
  // one (e.g. a landing page or a shared marketing asset).
  //
  // R5c (2026-09-04): expanded identifier kinds to distinguish Q4's tenant
  // ID (an internal Q4 integer that identifies a Q4 customer) from a SEC
  // CIK. Prior to R5c the Q4 rule returned `kind: "cik"` for Q4 tenant IDs,
  // which caused a false mismatch when the tenant ID happened not to equal
  // the company's actual SEC CIK (e.g. Newmont: Q4 tenant=382246808, real
  // CIK=1164727). Q4 tenant IDs are now labeled `q4_tenant_id` and are only
  // trusted when the tenant appears in `knownIrTenants` (populated by a
  // prior title/URL/content identity match).
  extractIdentifier: (url: string) => { kind: "cik" | "q4_tenant_id" | "tenant" | "path-token"; value: string } | null;
}

// Q4 Inc — hosts investor relations for hundreds of US-listed issuers on
// subdomains like `s{n}.q4cdn.com/{tenant-id}/files/...`. The digit run in
// the path is a Q4-internal tenant ID (verified across cohort: Newmont
// tenant=382246808 vs SEC CIK=1164727; Corning tenant=24741 whose CIK is
// 24741 — illustrating that a coincidental match is unreliable evidence).
//
// R5c (2026-09-04): the extractor previously labeled this identifier as
// `kind: "cik"`, which caused mismatches whenever the Q4 tenant ID differed
// from the SEC CIK (the common case). The identifier is now labeled
// `q4_tenant_id`. Downstream identity is established via one of:
//   (a) three-tier identity check (title/URL/content) on this URL; or
//   (b) `knownIrTenants` cache hit from a prior URL that established (a).
const Q4_CDN_HOSTS: IrPlatformSpec = {
  hostRegex: /(^|\.)q4cdn\.com$/i,
  label: "Q4 Inc IR CDN",
  extractIdentifier: (url: string) => {
    const path = pathOf(url);
    // Path form: /<tenant-digits>/files/...  OR  /<tenant-digits>/download/...
    // Tenant IDs are 1-10 digits historically; Q4 stores the shortest unique
    // form. Match 4-10 digits at the first path segment.
    const m = path.match(/^\/(\d{4,10})(?:\/|$)/);
    if (!m) return null;
    return { kind: "q4_tenant_id", value: m[1] };
  },
};

// MZiQ — Brazilian IR platform. Path form:
//   api.mziq.com/mzfilemanager/v2/d/<tenant-uuid>/<file-uuid>?origin=<n>
// Or:
//   ri.<company>.com.br (usually cnamed to mziq.com; matched by domain rule)
const MZIQ_CDN: IrPlatformSpec = {
  hostRegex: /(^|\.)mziq\.com$/i,
  label: "MZiQ IR platform",
  extractIdentifier: (url: string) => {
    const path = pathOf(url);
    // Match the tenant UUID as the first UUID-shaped segment of the path.
    const m = path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
    if (!m) return null;
    return { kind: "tenant", value: m[1] };
  },
};

// PrecisionIR — another shared IR CDN used by non-US issuers.
const PRECISION_IR: IrPlatformSpec = {
  hostRegex: /(^|\.)precisionir\.com$/i,
  label: "PrecisionIR",
  extractIdentifier: (url: string) => {
    // Precision IR URLs typically include a ticker or ISIN as a path segment.
    // Return the first alphanumeric token that looks like a ticker or ISIN.
    const path = pathOf(url);
    const m = path.match(/\/([A-Za-z]{2}[A-Za-z0-9]{9}[0-9]|[A-Za-z]{1,6})(?:\/|$)/);
    if (!m) return null;
    return { kind: "path-token", value: m[1] };
  },
};

// Q4 legacy "corporate-solutions" URLs
const Q4_CORPORATE: IrPlatformSpec = {
  hostRegex: /(^|\.)q4inc\.com$/i,
  label: "Q4 Inc corporate",
  extractIdentifier: () => null,
};

// s3.amazonaws.com / cloudfront.net are too generic to trust on hostname
// alone; a company-owned CloudFront distribution should be listed in that
// company's `related_domains`. Do NOT add these to the IR platform list.

const IR_PLATFORMS: IrPlatformSpec[] = [
  Q4_CDN_HOSTS,
  MZIQ_CDN,
  PRECISION_IR,
  Q4_CORPORATE,
];

function matchIrPlatform(url: string): { spec: IrPlatformSpec; label: string } | null {
  const host = hostOf(url);
  if (!host) return null;
  for (const spec of IR_PLATFORMS) {
    if (spec.hostRegex.test(host)) return { spec, label: spec.label };
  }
  return null;
}

// ─── Identity heuristics ────────────────────────────────────────────────────

// Normalise a string for substring search: lowercase, collapse whitespace,
// strip a handful of punctuation that varies across HTML/PDF extraction.
function normalise(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .toLowerCase()
    .replace(/[\u00a0\u2007\u202f]/g, " ") // various non-breaking spaces
    .replace(/[’'`]/g, "'")
    .replace(/[""]/g, '"')
    .replace(/[\s\r\n\t]+/g, " ")
    .trim();
}

// Distinctive tokens from a company name — same "distinctive words" idea as
// issuer-profile.deriveAliases but simpler and generic-safe. We only accept
// tokens ≥ 4 chars that aren't generic corporate qualifiers, because a match
// on "group" or "bank" would fire on almost every filing.
const GENERIC_TOKENS = new Set([
  "the", "and", "for", "group", "holding", "holdings", "company", "companies",
  "corp", "corporation", "incorporated", "ltd", "limited", "llc", "plc",
  "international", "global", "worldwide", "industries", "industrial",
  "enterprise", "enterprises", "technologies", "technology", "systems",
  "solutions", "services", "products", "bank", "banking", "capital",
  "partners", "resources", "materials", "energy", "power", "motors",
  "financial", "pharmaceutical", "pharmaceuticals", "chemical", "chemicals",
  "insurance", "asset", "management", "trust", "australia", "america",
  "american", "national", "japan", "china", "korea", "india", "canada",
  "canadian", "british", "german", "french",
  // R2: extend generic list. These words appear in many company names but
  // are not by themselves identifying enough to justify a hostname match.
  "general", "electric", "electronics", "foods", "food", "beverage", "beverages",
  "health", "healthcare", "medical", "gold", "silver", "mining", "metals",
  "platinum", "petroleum", "petrochemicals", "telecom", "telecommunications",
  "retail", "stores", "consumer", "cosmetics", "pharma", "biotech",
]);

function distinctiveNameTokens(name: string | null | undefined): string[] {
  if (!name) return [];
  return normalise(name)
    .replace(/[\/\\,.'()&]+/g, " ")
    .split(/\s+/)
    .filter(w => w.length >= 4 && !GENERIC_TOKENS.has(w));
}

// ─── Registrable-domain (eTLD+1) helpers — for Rule 1a (2026-11) ─────────────
//
// Two-part country-code TLD suffixes where the registrable domain is the last
// THREE labels (e.g. "sainsburys.co.uk"). Mirrors the list in
// discovery.normaliseToRegistrableDomain; replicated locally (rather than
// imported) to avoid a provenance <-> discovery module cycle.
const TWO_PART_CC_TLDS = new Set([
  "co.uk", "org.uk", "gov.uk", "ac.uk", "com.au", "org.au", "gov.au",
  "co.jp", "or.jp", "ne.jp", "co.nz", "com.sg", "com.hk", "com.mx",
  "com.br", "bank.in", "co.in", "org.in", "net.in", "bank.cn", "com.cn",
  "net.cn", "gov.cn", "edu.cn", "co.kr", "or.kr", "go.kr", "com.tr",
  "gov.tr", "org.tr", "co.za", "org.za", "com.ph", "com.my", "com.tw",
]);

// Reduce a hostname to its registrable domain (eTLD+1), honouring the two-part
// cc-TLD list above. "ir.3m.com" -> "3m.com"; "3m.co.uk" -> "3m.co.uk";
// "www.example.com" -> "example.com".
export function registrableDomainOf(host: string | null | undefined): string {
  const clean = (host || "").replace(/^www\./i, "").toLowerCase().trim();
  if (!clean) return "";
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  if (TWO_PART_CC_TLDS.has(lastTwo)) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

// Short issuer identity tokens for the Rule 1a leading-label rescue: the ticker
// and short acronym-style name tokens (2–4 chars). These are exactly the tokens
// that distinctiveNameTokens (>= 4 chars) and the Rule 1b brand rescue (>= 5
// chars) both DROP, which is why short-ticker issuers ("3M", "AAC", "ACS")
// never recover their own-domain documents. Used ONLY for EXACT leading-label
// equality against a registrable domain, never substring — so "3m" matches
// "3m.com"/"3m.co.uk" but never "3minsights.com".
function shortIdentityTokensOf(input: ProvenanceInput): string[] {
  const out = new Set<string>();
  const ticker = normalise(input.companyTicker).replace(/[^a-z0-9]/g, "");
  if (ticker.length >= 2 && ticker.length <= 6 && !GENERIC_TOKENS.has(ticker)) {
    out.add(ticker);
  }
  const nameToks = normalise(input.companyName)
    .replace(/[\/\\,.'()&]+/g, " ")
    .split(/\s+/)
    .map(t => t.replace(/[^a-z0-9]/g, ""))
    .filter(Boolean);
  const nonCorp = nameToks.filter(t => !CORP_FORM_TOKENS.has(t));
  // Only mine short tokens from COMPACT names (<= 2 tokens after dropping
  // corporate-form words). Long multi-word names yield noisy short words
  // ("at", "de", "co") that must never be treated as standalone identity.
  if (nonCorp.length <= 2) {
    for (const t of nonCorp) {
      if (t.length >= 2 && t.length <= 4 && !GENERIC_TOKENS.has(t)) out.add(t);
    }
  }
  return [...out];
}

// Corporate-form / legal-suffix tokens that carry no identity on their own.
// Stripped from the leading/trailing edges of a name before building the
// full-name identity phrase. Topic/company-agnostic: a closed list of legal
// entity forms and the leading article, present across issuer names worldwide.
const CORP_FORM_TOKENS = new Set([
  "the", "inc", "incorporated", "corp", "corporation", "co", "company",
  "companies", "ltd", "limited", "llc", "lp", "llp", "plc", "sa", "se",
  "ag", "nv", "spa", "oyj", "asa", "ab", "as", "bv", "kg", "gmbh", "sas",
  "sarl", "pte", "pty", "kk", "aps", "oy", "srl",
]);

// Full-name identity phrase: the issuer's complete name with leading/trailing
// corporate-form words stripped, as an ordered token list. This is the GENERAL
// signal for issuers whose INDIVIDUAL name tokens are all generic/short and so
// yield no `distinctiveNameTokens` (e.g. "S&P Global Inc." → ["s","p","global"],
// "Coca-Cola Co" → ["coca","cola"]). A contiguous match of the whole phrase is
// a far stronger identity assertion than any single generic word, so it can be
// trusted where token matching cannot. Company/topic-agnostic: derived purely
// from the name, applies to every issuer, needs no per-company data.
function namePhraseTokens(name: string | null | undefined): string[] {
  if (!name) return [];
  let toks = normalise(name)
    .replace(/[\/\\,.'()&]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  while (toks.length && CORP_FORM_TOKENS.has(toks[toks.length - 1])) toks.pop();
  while (toks.length && CORP_FORM_TOKENS.has(toks[0])) toks.shift();
  return toks;
}

// True when the issuer's full name (minus corporate-form words) appears as a
// contiguous phrase in `text`, with `minOccurrences` repetitions. Guarded
// against over-fire: requires >= 2 phrase tokens AND >= 6 non-separator chars,
// so short/single-word names ("Visa", "Nike", "3M", "AT&T") never fire — only
// multi-token names where the full sequence is genuinely distinctive.
function fullNamePhraseMatch(
  name: string | null | undefined,
  text: string,
  minOccurrences: number,
): { matched: boolean; matchedOn: string | null } {
  const phrase = namePhraseTokens(name);
  if (phrase.length < 2) return { matched: false, matchedOn: null };
  if (phrase.join("").length < 6) return { matched: false, matchedOn: null };
  const body = phrase
    .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^a-z0-9]+");
  const re = new RegExp(`(^|[^a-z0-9])${body}([^a-z0-9]|$)`, "gi");
  const matches = text.match(re) || [];
  if (matches.length >= minOccurrences) {
    return { matched: true, matchedOn: `full-name:${phrase.join(" ")}` };
  }
  return { matched: false, matchedOn: null };
}

// Identity match against a single text field (title, URL path, or content).
// Applies the same ticker / alias / name-token rules as documentReferencesIssuer
// but on ONE field so the caller can control which signal fires and record
// which one it was. Returns the specific matcher label for diagnostics.
//
// The occurrence thresholds are calibrated for the input length:
//   • Titles (typically < 200 chars) fire on 1 occurrence — titles are almost
//     never long enough to spuriously match twice.
//   • URL paths (typically < 200 chars) fire on 1 occurrence for the same reason.
//   • Content (up to 8KB) fires on 2 occurrences to avoid case-study-footnote
//     false positives.
function identityMatch(
  input: ProvenanceInput,
  text: string,
  minOccurrences: number,
): { matched: boolean; matchedOn: string | null } {
  if (!text) return { matched: false, matchedOn: null };
  const nameTokens = distinctiveNameTokens(input.companyName);
  const nameTokenSet = new Set(nameTokens);
  const aliases = (input.companyAliases || [])
    .map(a => normalise(a))
    .filter(a => a.length >= 3);
  const ticker = normalise(input.companyTicker);

  // Ticker: word-bounded match. In a URL path or title, ONE occurrence is
  // enough; in body content we require the caller-supplied threshold.
  if (ticker && ticker.length >= 2) {
    const re = new RegExp(`(^|[^a-z0-9])${ticker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "gi");
    const matches = text.match(re) || [];
    if (matches.length >= 1) {
      // Single occurrence of a ticker in a title/URL is a strong signal; single
      // occurrence in body content is weak (case studies, comparison tables).
      // Callers pass minOccurrences=1 for title/URL, 2 for body.
      if (matches.length >= minOccurrences || minOccurrences === 1) {
        return { matched: true, matchedOn: `ticker:${input.companyTicker}` };
      }
    }
  }

  // Alias whole-string match. Multi-word aliases are strong signals; single-word
  // aliases that duplicate the sole distinctive name token defer to the name-token
  // occurrence rule below.
  for (const a of aliases) {
    if (a.length < 3) continue;
    const isMultiWord = /\s/.test(a);
    const isSoleDistinctiveToken = nameTokens.length === 1 && nameTokenSet.has(a);
    if (!isMultiWord && isSoleDistinctiveToken) continue;
    if (text.includes(a)) return { matched: true, matchedOn: `alias:${a}` };
  }

  // Distinctive name-token match.
  if (nameTokens.length >= 2) {
    const hits = nameTokens.filter(t => text.includes(t));
    if (hits.length >= 2) return { matched: true, matchedOn: `name-tokens:${hits.slice(0,2).join(",")}` };
    // Fallback: at least one name-token in a title/URL is a match under
    // low-threshold mode (minOccurrences=1). Body content still requires 2.
    if (hits.length >= 1 && minOccurrences === 1) {
      return { matched: true, matchedOn: `name-token:${hits[0]}` };
    }
  } else if (nameTokens.length === 1) {
    const t = nameTokens[0];
    let count = 0;
    let idx = 0;
    while (count < minOccurrences) {
      const found = text.indexOf(t, idx);
      if (found < 0) break;
      count++;
      idx = found + t.length;
    }
    if (count >= minOccurrences) {
      return { matched: true, matchedOn: minOccurrences === 1 ? `name-token:${t}` : `name-token:${t}(x2)` };
    }
  }

  // Full-name phrase match (general fallback). Fires when the issuer's complete
  // name appears as a contiguous phrase even though no single token is
  // distinctive enough on its own — the only identity signal available for
  // issuers like "S&P Global Inc." whose words are all generic/short. Last
  // because it is the broadest; guarded to >=2 tokens / >=6 chars so it never
  // fires for short single-word names.
  const phraseHit = fullNamePhraseMatch(input.companyName, text, minOccurrences);
  if (phraseHit.matched) return phraseHit;

  return { matched: false, matchedOn: null };
}

// True if the target company can be identified in the document based on its
// name tokens, ticker, or provided aliases appearing in title+content head.
// This is the "filer identity match" check for regulator-hosted docs.
//
// Preserved for backwards compatibility with the pre-R2 API. New code should
// prefer identityMatch() with an explicit occurrence threshold.
function documentReferencesIssuer(
  input: ProvenanceInput,
  content: string
): { matched: boolean; matchedOn: string | null } {
  return identityMatch(input, content, 2);
}

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * Classify a document's provenance relative to a target company.
 *
 * Rules (in order):
 *   1. If hostname matches company.domain or any related_domain → issuer.
 *   2. If hostname is a known IR-platform / hosted-IR CDN (Q4 Inc, MZiQ,
 *      PrecisionIR) AND the URL path encodes the issuer's identifier
 *      (CIK for Q4, tenant UUID we've seen before), OR the title / URL
 *      path / content confirms issuer identity → issuer.
 *      (Title + URL are checked FIRST per the R2 title-primary rule.)
 *   3. If hostname is a known regulator/registry host, apply the same
 *      title-primary → URL-path → content identity check. If issuer
 *      identified → issuer, otherwise → third_party.
 *   4. Otherwise → third_party.
 *
 * The R2 title-primary rule: for regulator and IR-platform hosts, the
 * identity check runs in three tiers, and the first positive tier wins:
 *   a. Title — fires on a single occurrence of ticker/alias/name-token.
 *   b. URL path — fires on a single occurrence (or exact CIK/tenant match).
 *   c. Content — fires on 2 occurrences to guard against case-study reuse.
 * The rationale is that titles are curated by the platform to identify the
 * filer, so they are the most reliable single-signal source. Content is
 * corroborative but weakest because case-study PDFs often mention the target
 * company by name without being authored by them.
 */
export function classifyProvenance(input: ProvenanceInput): ProvenanceResult {
  // Unwrap any search-engine redirect mask to the true target URL before host
  // classification (2026-10). No-op when the URL is not a mask or its target is
  // not client-side resolvable (e.g. Google's encrypted protobuf redirect token).
  const unwrappedUrl = unwrapRedirectUrl(input.url);
  if (unwrappedUrl !== input.url) {
    input = { ...input, url: unwrappedUrl };
  }

  const host = hostOf(input.url);

  // Rule 1: hostname match on primary or related domain.
  const primaryDomain = (input.companyDomain || "").replace(/^www\./i, "").toLowerCase();
  const relatedDomains = (input.relatedDomains || [])
    .map(d => (d || "").replace(/^www\./i, "").toLowerCase())
    .filter(Boolean);
  const allIssuerDomains = [primaryDomain, ...relatedDomains].filter(Boolean);
  if (host) {
    for (const d of allIssuerDomains) {
      if (host === d || host.endsWith("." + d)) {
        return {
          provenance: "issuer",
          reason: `hostname matches company domain (${d})`,
          regulatorHost: null,
          irPlatformHost: null,
          identitySignal: "url-path",
        };
      }
    }
  }

  // Rule 1a (2026-11): registrable-domain (eTLD+1) match + short-identity
  // leading-label rescue. Rule 1's exact/sub-domain test misses two legitimate
  // first-party cases:
  //   (i)  the stored companyDomain carries an extra sub-domain (e.g.
  //        "ir.3m.com") while the document lives on the bare registrable
  //        domain ("3m.com") — host.endsWith("."+d) only matches the OTHER
  //        direction (doc deeper than the stored domain), so this is missed.
  //   (ii) a regional/country variant on the SAME registrable label but a
  //        different TLD (e.g. "3m.co.uk", "3m.de") when only "3m.com" is
  //        known and the variant isn't in related_domains.
  // Both are also defeated by the Rule 1b brand rescue's >= 5-char floor, so
  // short-ticker / acronym issuers ("3M", "AAC", "ACS") never recover their
  // own-domain documents and get misfiled third_party (the 3M 1/37 case).
  // Fix: EXACT registrable-domain equality (never substring) for (i), and
  // EXACT leading-label equality against a short identity token for (ii).
  if (host) {
    const hostReg = registrableDomainOf(host);
    // (i) exact registrable-domain (eTLD+1) match against any issuer domain.
    for (const d of allIssuerDomains) {
      const dReg = registrableDomainOf(d);
      if (hostReg && dReg && hostReg === dReg) {
        return {
          provenance: "issuer",
          reason: `registrable domain matches company domain (${dReg})`,
          regulatorHost: null,
          irPlatformHost: null,
          identitySignal: "url-path",
        };
      }
    }
    // (ii) short-identity leading-label rescue (ticker / short acronym name
    // token). EXACT equality on the registrable domain's leading label only.
    const hostLabel = hostReg.split(".")[0];
    if (hostLabel) {
      for (const tok of shortIdentityTokensOf(input)) {
        if (hostLabel === tok) {
          return {
            provenance: "issuer",
            reason: `short issuer identity token "${tok}" is the registrable-domain label (${hostReg})`,
            regulatorHost: null,
            irPlatformHost: null,
            identitySignal: "url-path",
          };
        }
      }
    }
  }

  // WS1 entity-attribution exclusion (2026-11). Runs AFTER the own-domain
  // Rules 1/1a (so the target's own exact/registrable-domain documents are never
  // excluded) but BEFORE the Rule 1b brand-token-in-hostname rescue — which is
  // exactly the rule that previously promoted a parent/peer's report on a shared
  // brand domain to the target's own evidence. When the document resolves to a
  // declared related listed company / parent / peer (by domain, distinctive name
  // token, or full-name phrase) and NOT to the target, it is third_party
  // regardless of domain. Fail-open: no relatedEntities ⇒ classifyEntityAttribution
  // returns foreign:false and this is a no-op, so existing frameworks are
  // unaffected.
  if (isEntityAttributionExclusionEnabled()) {
    const ea = classifyEntityAttribution(input, host);
    if (ea.foreign) {
      return {
        provenance: "third_party",
        reason: `entity-attribution: ${ea.reason}`,
        regulatorHost: null,
        irPlatformHost: null,
        identitySignal: "none",
      };
    }
  }

  // Rule 1b (R2): brand-token-in-hostname fallback. Catches subsidiary and
  // regional-brand sites that weren't captured in related_domains but carry
  // the parent's distinctive brand token in the host label (e.g.
  // unilevernepal.com, unileverconsumercarebd.com, santandermedia.com).
  //
  // Only fires when:
  //  - the company has 1 or 2 distinctive brand tokens (companies with 3+
  //    distinctive tokens are typically compound names where any single token
  //    is not identifying — e.g. "American Water Works"), AND
  //  - at least one such token has >= 5 chars (short tokens like "nike" or
  //    "bp" would over-fire), AND
  //  - that token appears word-bounded in the hostname's registrable-domain
  //    segments (a segment either equals the token, starts with it, or
  //    ends with it — caught by segments split on '.', '-', '_').
  //
  // This preserves the pre-R2 permissive behaviour on regional subsidiaries
  // without accepting arbitrary third-party mentions. The alternative — the
  // old pre-U17 fuzzy hostname-in-hostname check — accepted too much (e.g.
  // any host containing the string "kering" including news aggregators);
  // the word-bounded check is stricter but still catches genuine subsidiaries.
  if (host) {
    const nameTokens = distinctiveNameTokens(input.companyName);
    const brandCandidates = nameTokens.filter(t => t.length >= 5);
    const registrable = host.replace(/^www\./i, "");
    const segments = registrable.split(/[.\-_]/);
    const tokenMatchesSegment = (token: string) =>
      segments.some(seg => seg === token || seg.startsWith(token) || seg.endsWith(token));
    if (brandCandidates.length >= 1 && nameTokens.length <= 2) {
      for (const token of brandCandidates) {
        if (tokenMatchesSegment(token)) {
          return {
            provenance: "issuer",
            reason: `brand-token "${token}" in hostname segment (subsidiary/regional site)`,
            regulatorHost: null,
            irPlatformHost: null,
            identitySignal: "url-path",
          };
        }
      }
    } else if (isProvenanceRobustnessEnabled() && nameTokens.length >= 3 && brandCandidates.length >= 1) {
      // R3.2 (2026-09): the pre-R3 brand rescue above only fired for issuer
      // names with <= 2 distinctive tokens, so multi-token names (e.g.
      // "Japan Exchange Group") whose issuer site was missing from
      // related_domains fell through to third_party. Broaden generically,
      // keyed to VERIFIABLE identity (distinctive name-token overlap in the
      // host segments — never a score signal), while guarding against
      // over-firing on generic compound names by requiring either:
      //   - two or more distinct brand tokens matching host segments, OR
      //   - a single long (>= 8 char) distinctive token matching.
      const matched = brandCandidates.filter(tokenMatchesSegment);
      const longMatch = matched.find(t => t.length >= 8);
      if (matched.length >= 2 || longMatch) {
        return {
          provenance: "issuer",
          reason: `brand-token overlap (${matched.slice(0, 2).join(",")}) in hostname segment (multi-token issuer name, R3)`,
          regulatorHost: null,
          irPlatformHost: null,
          identitySignal: "url-path",
        };
      }
    }
  }

  // Rule 2: IR-platform / hosted-IR CDN. Title-primary identity check.
  const irPlatform = matchIrPlatform(input.url);
  if (irPlatform) {
    // R5c: check the propagated-tenant cache FIRST. If a prior URL on the
    // same IR platform has been confirmed for this issuer via title/URL/
    // content match, this URL is accepted for free provided its extracted
    // tenant identifier matches the cached one. This closes the sibling-URL
    // coverage gap: e.g. once we've seen `s24.q4cdn.com/382246808/…/
    // Newmont-2024-Sustainability-report-1.pdf` (title match), we accept
    // every other `s24.q4cdn.com/382246808/…` URL as Newmont without
    // requiring each to re-establish identity.
    if (input.knownIrTenants && input.knownIrTenants.size > 0) {
      const extracted = irPlatform.spec.extractIdentifier(input.url);
      if (extracted) {
        const key = tenantCacheKey(irPlatform.label, extracted.value);
        const bound = input.knownIrTenants.get(key);
        if (bound && companyMatchesBinding(input, bound)) {
          return {
            provenance: "issuer",
            reason: `IR-platform (${irPlatform.label}) + tenant-cache hit ${extracted.value} (first-touch via ${bound.confirmedBy})`,
            regulatorHost: null,
            irPlatformHost: irPlatform.label,
            identitySignal: "tenant-match",
          };
        }
      }
    }

    const identity = threeTierIdentityCheck(input);
    if (identity.matched) {
      // R5c: write-through to the tenant cache so future sibling URLs on
      // the same tenant are accepted without re-running the identity check.
      // Only writes when the caller provided a mutable map AND the URL
      // carries an extractable tenant identifier (i.e. it's a Q4/MZiQ/etc
      // path with a stable per-issuer segment).
      let boundIrTenant: ProvenanceResult["boundIrTenant"] = undefined;
      if (input.knownIrTenants) {
        const extracted = irPlatform.spec.extractIdentifier(input.url);
        if (extracted && identity.tier) {
          const key = tenantCacheKey(irPlatform.label, extracted.value);
          if (!input.knownIrTenants.has(key)) {
            input.knownIrTenants.set(key, {
              companyName: input.companyName || "",
              companyIdentifier: input.companySecCik || input.companyIsin || input.companyTicker || null,
              confirmedBy: identity.tier,
            });
            boundIrTenant = { platform: irPlatform.label, tenantId: extracted.value, confirmedBy: identity.tier };
          }
        }
      }
      return {
        provenance: "issuer",
        reason: `IR-platform (${irPlatform.label}) + ${identity.tier} identity match on ${identity.matchedOn}`,
        regulatorHost: null,
        irPlatformHost: irPlatform.label,
        identitySignal: identity.signal,
        boundIrTenant,
      };
    }
    // IR-platform host but no identity signal from title/URL/content. Try
    // the stronger path-identifier check (Q4 CIK, MZiQ tenant UUID) if the
    // caller supplied the corresponding company identifier.
    const pathIdentity = irPlatformPathIdentityMatch(input, irPlatform.spec);
    if (pathIdentity.matched) {
      return {
        provenance: "issuer",
        reason: `IR-platform (${irPlatform.label}) + ${pathIdentity.reason}`,
        regulatorHost: null,
        irPlatformHost: irPlatform.label,
        identitySignal: pathIdentity.signal,
      };
    }
    // IR-platform tenant explicitly declared in the issuer's related_domains.
    // Precise, per-issuer, data-driven binding (see helper) — closes the recall
    // gap for issuers whose name yields no distinctive identity tokens.
    const declaredTenant = irTenantDeclaredInRelatedDomains(input, irPlatform);
    if (declaredTenant.matched) {
      return {
        provenance: "issuer",
        reason: `IR-platform (${irPlatform.label}) + tenant ${declaredTenant.tenant} declared in issuer related_domains`,
        regulatorHost: null,
        irPlatformHost: irPlatform.label,
        identitySignal: "tenant-match",
      };
    }
    // IR-platform but no issuer identity confirmed. Fall through to
    // third_party — could be a competitor's filing surfaced by mistake.
    return {
      provenance: "third_party",
      reason: `IR-platform (${irPlatform.label}) but no title/URL/content/CIK/tenant-cache/declared-tenant match for issuer`,
      regulatorHost: null,
      irPlatformHost: irPlatform.label,
      identitySignal: "none",
    };
  }

  // Rule 3: regulator host with identity check. Same title-primary sequence.
  const regulatorLabel = matchRegulatorHost(input.url);
  if (regulatorLabel) {
    const identity = threeTierIdentityCheck(input);
    if (identity.matched) {
      return {
        provenance: "issuer",
        reason: `regulator-hosted (${regulatorLabel}) + ${identity.tier} identity match on ${identity.matchedOn}`,
        regulatorHost: regulatorLabel,
        irPlatformHost: null,
        identitySignal: identity.signal,
      };
    }
    // Rule 3b (2026-12, general issuer-resolution fix): the three-tier text
    // identity check missed, but the caller has established — via company-scoped
    // discovery — that THIS exact URL is the assessed issuer's OWN filing on this
    // exchange/regulatory repository. This is the Woolworths-class case: an ASX
    // announcement PDF whose opaque-hash URL, generic cover-page title and
    // bounded passage text carry no issuer token, so title/URL/content all miss
    // even though the document genuinely is the issuer's own primary disclosure.
    // Binding here is SAFE because selfFiledUrls is scoped to the single assessed
    // issuer: a DIFFERENT company's filing on the same shared host is not in this
    // set and still falls through to third_party below.
    if (isSelfFiledUrl(input.url, input.selfFiledUrls)) {
      return {
        provenance: "issuer",
        reason: `regulator-hosted (${regulatorLabel}) + issuer self-filed document (company-scoped discovery binding)`,
        regulatorHost: regulatorLabel,
        irPlatformHost: null,
        identitySignal: "url-path",
      };
    }
    // Regulator host but no identity signal — likely another issuer's filing
    // that was surfaced under this issuer by search-side entity confusion.
    return {
      provenance: "third_party",
      reason: `regulator-hosted (${regulatorLabel}) but no title/URL/content match for issuer`,
      regulatorHost: regulatorLabel,
      irPlatformHost: null,
      identitySignal: "none",
    };
  }

  // Rule 3.5 (2026-11): domain-policy override (human-in-the-loop). Consulted
  // AFTER Rules 1/1a/1b/2/3 have all failed to classify as issuer, but BEFORE
  // the Rule 4 third_party default. A 'primary' decision makes the domain
  // eligible like a recognised IR/regulator host, but — per Andy's hard
  // requirement — the three-tier identity check MUST still match before the doc
  // is treated as issuer (no unconditional promotion; never promotes a different
  // company's doc on a shared host). A 'third_party' decision silences the
  // domain permanently. An absent/empty/undefined map changes nothing, so the
  // pre-feature behaviour is reproduced exactly when no policy applies.
  const policyMap = input.domainPolicies;
  if (host && policyMap && policyMap.size > 0) {
    const regDomain = registrableDomainOf(host);
    const policy = regDomain ? policyMap.get(regDomain) : undefined;
    if (policy) {
      if (policy.decision === "primary") {
        const identity = threeTierIdentityCheck(input);
        if (identity.matched) {
          return {
            provenance: "issuer",
            reason: `domain-policy (primary, ${identity.tier} identity match on ${identity.matchedOn})`,
            regulatorHost: null,
            irPlatformHost: null,
            identitySignal: identity.signal,
          };
        }
        // Primary-eligible but no identity signal — do NOT promote. Falls through
        // to the Rule 4 default (third_party). This is the critical safety
        // behaviour: a shared host hosting a DIFFERENT company's doc stays
        // third_party even though Andy approved the domain.
      } else if (policy.decision === "third_party") {
        return {
          provenance: "third_party",
          reason: `domain-policy (marked third_party)`,
          regulatorHost: null,
          irPlatformHost: null,
          identitySignal: "none",
        };
      }
    }
  }

  // Rule 4: default.
  return {
    provenance: "third_party",
    reason: host
      ? `hostname ${host} does not match company domain, IR-platform or regulator host`
      : "invalid URL",
    regulatorHost: null,
    irPlatformHost: null,
    identitySignal: "none",
  };
}

// Suggested-bucket classifier for the Source Domains review page (2026-11).
// Given a registrable domain (or any URL/host), returns which review bucket it
// belongs to so the UI can group recognised-host identity-misses and genuinely
// unrecognised hosts apart from obvious aggregators. Reuses the classifier's own
// regulator/IR-platform host matching so the buckets stay consistent with how
// documents are actually classified.
export type SuggestedBucket = "recognised_host_identity_miss" | "known_aggregator" | "unrecognised_host";

// Built-in denylist of obvious aggregators / news / data platforms. These are
// hosts that cover MANY companies; a doc on one is almost never the issuer's own
// primary disclosure. Seeded per Andy's list. dataclouds.cninfo.com.cn is the
// official CN regulator host (NOT an aggregator) and is deliberately excluded.
export const KNOWN_AGGREGATOR_DOMAINS = new Set<string>([
  "stocklight.com",
  "financialfilings.com",
  "stocktitan.net",
  "finance.yahoo.com", // yahoo.com registrable; handled specially below
  "yahoo.com",
  "companiesmarketcap.com",
  "alphaspread.com",
  "fortune.com",
  "scribd.com",
  "tradingview.com",
  "gurufocus.com",
  "seekingalpha.com",
  "fool.com",
  "marketscreener.com",
  "fintel.io",
  "last10k.com",
  "quartr.com",
  "filingreader.com",
]);

export function classifySuggestedBucket(domainOrUrl: string): SuggestedBucket {
  const raw = (domainOrUrl || "").trim();
  if (!raw) return "unrecognised_host";
  // Build a usable URL for the host-matching helpers (they expect full URLs).
  const asUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^www\./i, "")}`;
  // Recognised official host whose identity check missed.
  if (matchRegulatorHost(asUrl) || matchIrPlatform(asUrl)) {
    return "recognised_host_identity_miss";
  }
  const reg = registrableDomainOf(hostOf(asUrl) || raw);
  if (KNOWN_AGGREGATOR_DOMAINS.has(reg) || KNOWN_AGGREGATOR_DOMAINS.has(raw.toLowerCase().replace(/^www\./i, ""))) {
    return "known_aggregator";
  }
  return "unrecognised_host";
}

// R2: three-tier identity check for regulator + IR-platform hosts. Runs
// title → URL path → content and returns the first positive result. Encoded
// as a named helper so both callers (regulator + IR platform) apply the
// identical rule and record which tier fired for diagnostics.
function threeTierIdentityCheck(input: ProvenanceInput): {
  matched: boolean;
  matchedOn: string | null;
  tier: "title" | "url-path" | "content" | null;
  signal: "title" | "url-path" | "content" | "none";
} {
  // Tier 1: title. Normalised to lowercase; single occurrence sufficient.
  const title = normalise(input.title || "");
  if (title) {
    const t = identityMatch(input, title, 1);
    if (t.matched) return { matched: true, matchedOn: t.matchedOn, tier: "title", signal: "title" };
  }

  // Tier 2: URL path. Percent-decoded and lowercased; single occurrence.
  // We compare against the path only (not host), because host is what put
  // us in this branch in the first place — it carries no additional signal.
  let urlPath = "";
  try {
    urlPath = decodeURIComponent(pathOf(input.url)).replace(/[-_/\\.]+/g, " ").toLowerCase();
  } catch {
    urlPath = pathOf(input.url).replace(/[-_/\\.]+/g, " ").toLowerCase();
  }
  if (urlPath) {
    const u = identityMatch(input, urlPath, 1);
    if (u.matched) return { matched: true, matchedOn: u.matchedOn, tier: "url-path", signal: "url-path" };
  }

  // Tier 3: content (fallback). Requires 2 occurrences to guard against
  // case-study PDFs that mention the target company once in a bulleted list.
  const content = normalise((input.content || "").slice(0, 8192));
  if (content) {
    const c = identityMatch(input, content, 2);
    if (c.matched) return { matched: true, matchedOn: c.matchedOn, tier: "content", signal: "content" };
  }

  return { matched: false, matchedOn: null, tier: null, signal: "none" };
}

// R2: IR-platform path-identifier match (Q4 CIK, MZiQ tenant UUID).
// Runs only when the caller supplied the corresponding company identifier
// (companySecCik for Q4, no analogue for MZiQ yet). This is the strongest
// possible signal for platforms that encode issuer identity in the URL,
// because it's an exact platform-verified match rather than a text heuristic.
function irPlatformPathIdentityMatch(
  input: ProvenanceInput,
  spec: IrPlatformSpec,
): { matched: boolean; reason: string; signal: "cik-match" | "tenant-match" | "none" } {
  const extracted = spec.extractIdentifier(input.url);
  if (!extracted) return { matched: false, reason: "no identifier in URL path", signal: "none" };

  if (extracted.kind === "cik" && input.companySecCik) {
    // Normalise both sides to unpadded digits.
    const urlCik = extracted.value.replace(/^0+/, "") || "0";
    const knownCik = input.companySecCik.replace(/^0+/, "") || "0";
    if (urlCik === knownCik) {
      return { matched: true, reason: `CIK path match (${urlCik})`, signal: "cik-match" };
    }
    return { matched: false, reason: `CIK path mismatch (url=${urlCik}, company=${knownCik})`, signal: "none" };
  }

  // For q4_tenant_id / tenant / path-token identifiers we have no company-side
  // value to compare against directly. Identity is established either via the
  // three-tier title/URL/content check (already tried by the caller) or via
  // the `knownIrTenants` cache (checked before we get here in the R5c flow).
  // R5c note (2026-09-04): pre-R5c, Q4 tenant IDs were labeled `cik` and
  // compared against `companySecCik` here, which produced false mismatches
  // that dropped legitimate first-party Q4 URLs (Newmont's Sustainability
  // Report). See `Q4_CDN_HOSTS` for the fix.
  return { matched: false, reason: `${extracted.kind} identifier present but no company-side value to compare`, signal: "none" };
}

// IR-platform tenant explicitly declared in the issuer's related_domains
// (2026-10). Issuers that distribute their own filings through a shared IR CDN
// (Q4 Inc, MZiQ, PrecisionIR) can DECLARE the specific tenant they own by adding
// a `<cdn-host>/<tenant-id>` entry to related_domains — e.g. S&P Global declares
// `s29.q4cdn.com/690959130`. This is a precise, per-issuer, data-driven binding
// (NOT a blanket acceptance of the CDN host): it fires only when the URL's
// extracted tenant identifier EXACTLY equals a declared tenant on the SAME
// platform. It closes the recall gap for issuers whose corporate name yields no
// distinctive identity tokens (e.g. "S&P Global Inc." → no usable tokens), so
// neither the three-tier text check nor the alias check can self-confirm a Q4
// URL even though the tenant is unambiguously the issuer's own.
function irTenantDeclaredInRelatedDomains(
  input: ProvenanceInput,
  irPlatform: { spec: IrPlatformSpec; label: string },
): { matched: boolean; tenant: string | null } {
  const extracted = irPlatform.spec.extractIdentifier(input.url);
  if (!extracted) return { matched: false, tenant: null };
  const related = (input.relatedDomains || [])
    .map(d => (d || "").trim().toLowerCase())
    .filter(Boolean);
  for (const rd of related) {
    const noScheme = rd.replace(/^https?:\/\//, "").replace(/^www\./, "");
    const slash = noScheme.indexOf("/");
    if (slash < 0) continue; // a bare host declares no tenant
    const rdHost = noScheme.slice(0, slash);
    if (!irPlatform.spec.hostRegex.test(rdHost)) continue; // declaration must be on the same platform
    // Reuse the platform's OWN extractor on both sides so the match is exactly
    // as precise as the platform's identifier scheme.
    const rdExtract = irPlatform.spec.extractIdentifier("https://" + noScheme);
    if (rdExtract && rdExtract.kind === extracted.kind && rdExtract.value === extracted.value) {
      return { matched: true, tenant: extracted.value };
    }
  }
  return { matched: false, tenant: null };
}

// R5c: shared helpers for the tenant propagation cache. Exported so the
// pipeline caller can construct/inspect keys consistently (e.g. for logging
// or for cross-batch persistence in a future enhancement).
export function tenantCacheKey(platformLabel: string, tenantId: string): string {
  return `${platformLabel.toLowerCase()}:${tenantId.toLowerCase()}`;
}

/**
 * Guard the tenant-cache hit against cross-company reuse. A cached binding is
 * only valid for a URL when the input's declared company matches the company
 * that originally bound the tenant. Without this guard, two companies in the
 * same batch that happen to hit the same Q4/MZiQ tenant would be mis-classified.
 *
 * Match rule is lenient because binding is per-batch and per-issuer: exact
 * name match OR at least one shared stable identifier (SEC CIK / ISIN /
 * ticker). Returns true only when we have positive corroboration.
 */
function companyMatchesBinding(input: ProvenanceInput, bound: IrTenantBinding): boolean {
  const inName = (input.companyName || "").trim().toLowerCase();
  const boundName = (bound.companyName || "").trim().toLowerCase();
  if (inName && boundName && inName === boundName) return true;
  const inIds = [input.companySecCik, input.companyIsin, input.companyTicker]
    .filter((v): v is string => !!v)
    .map(v => v.toLowerCase());
  const boundId = (bound.companyIdentifier || "").toLowerCase();
  if (boundId && inIds.includes(boundId)) return true;
  return false;
}

// Exported for use by pipeline.ts (existing string field) — encodes the
// two-way class into the DB `source_type` column.
export function provenanceToSourceType(p: ProvenanceClass): "first_party" | "third_party" {
  return p === "issuer" ? "first_party" : "third_party";
}

// R3 (2026-09): master flag for the provenance-robustness behaviours —
//   (1) fail-open on unconfirmed company domain (pipeline.ts U17 gate),
//   (2) broadened multi-token brand-token rescue (Rule 1b above),
//   (3) high-exclusion-ratio empty-pack refill trigger (pipeline.ts).
// Default-ON; set PROVENANCE_ROBUSTNESS="false" to restore pre-R3 behaviour
// exactly. Mirrors the `!== "false"` default-on idiom used elsewhere.
export function isProvenanceRobustnessEnabled(): boolean {
  return process.env.PROVENANCE_ROBUSTNESS !== "false";
}

// ─── WS1: entity-attribution exclusion (2026-11) ─────────────────────────────
//
// Master flag for the entity-NAME-based exclusion. Default-ON; set
// ENTITY_ATTRIBUTION_EXCLUSION="false" to disable (restores pure domain-based
// provenance). Even when ON, the exclusion is a no-op unless the caller supplies
// a non-empty `relatedEntities` list (fail-open by DATA, exactly like the other
// Track-A gates).
export function isEntityAttributionExclusionEnabled(): boolean {
  return process.env.ENTITY_ATTRIBUTION_EXCLUSION !== "false";
}

// True when `host` is the same registrable site as `domain` (exact, sub-domain,
// or eTLD+1 equality). Reuses the Rule-1/1a host-matching semantics.
function hostBelongsToDomain(host: string, domain: string | null | undefined): boolean {
  const d = (domain || "").replace(/^www\./i, "").toLowerCase().trim();
  if (!host || !d) return false;
  if (host === d || host.endsWith("." + d)) return true;
  const hr = registrableDomainOf(host);
  const dr = registrableDomainOf(d);
  return !!hr && !!dr && hr === dr;
}

// Word-bounded, case-insensitive containment of a (possibly multi-word) token or
// phrase in an already-normalised haystack. Never a substring match, so "motor"
// does not fire inside "motorway" and a brand token only matches as a whole word.
function wordBoundedContains(hayLower: string, needleLower: string): boolean {
  if (!needleLower) return false;
  const esc = needleLower
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\s+/g, "[^a-z0-9]+");
  try {
    return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, "i").test(hayLower);
  } catch {
    return hayLower.includes(needleLower);
  }
}

/**
 * Decide whether a document is FOREIGN to the target company — i.e. it is the
 * disclosure of a RELATED listed company / parent / peer rather than the target
 * itself. This is the structural fix for the domain-only exclusion gap: a
 * parent/peer's report hosted on a shared brand domain (e.g. a subsidiary and
 * its listed parent sharing `brand.com`) used to be promoted to the subsidiary's
 * own evidence because the exclusion compared DOMAINS only. Here we additionally
 * compare ENTITY IDENTITY (name/alias/domain), reusing the same distinctive-token
 * and full-name-phrase machinery the issuer-inclusion checks use.
 *
 * Algorithm (fully generic — the only company-specific input is the DATA in
 * `relatedEntities`, supplied from framework config):
 *   0. No related entities declared ⇒ never foreign (fail-open).
 *   1. Document on the target's OWN domain ⇒ never foreign (own site wins).
 *   2. If the document carries the target's OWN distinguishing identity
 *      (a distinctive name token the target does NOT share with any related
 *      entity, its ticker, or its full-name phrase) ⇒ keep — it is the target's
 *      own document even on a shared/foreign domain.
 *   3. Otherwise, for each related entity, the document is FOREIGN when its host
 *      belongs to that entity's domain, OR it carries that entity's distinguishing
 *      token (not shared with the target), OR its full-name phrase — with no
 *      target identity present.
 *
 * Short tokens cannot over-match: distinctiveNameTokens already drops generic and
 * < 4-char tokens, and matching is word-bounded.
 */
export function classifyEntityAttribution(
  input: ProvenanceInput,
  hostArg?: string,
): { foreign: boolean; reason: string; matchedEntity?: string } {
  const related = (input.relatedEntities || []).filter(
    (e) => e && ((e.name && e.name.trim()) || (e.aliases && e.aliases.length) || (e.domains && e.domains.length)),
  );
  if (related.length === 0) {
    return { foreign: false, reason: "no related entities declared (fail-open)" };
  }

  const host = (hostArg != null ? hostArg : hostOf(input.url)) || "";

  // (1) Target's own domain always wins — never exclude a doc on the target site.
  const ownDomains = [input.companyDomain || "", ...(input.relatedDomains || [])]
    .map((d) => (d || "").replace(/^www\./i, "").toLowerCase())
    .filter(Boolean);
  for (const d of ownDomains) {
    if (hostBelongsToDomain(host, d)) {
      return { foreign: false, reason: `document on target's own domain (${d})` };
    }
  }

  // Build distinctive-token sets for the target and each related entity.
  const targetTokens = new Set<string>(distinctiveNameTokens(input.companyName));
  for (const a of input.companyAliases || []) {
    for (const t of distinctiveNameTokens(a)) targetTokens.add(t);
  }
  const relatedTokenSets = related.map((e) => {
    const s = new Set<string>(distinctiveNameTokens(e.name));
    for (const a of e.aliases || []) for (const t of distinctiveNameTokens(a)) s.add(t);
    return s;
  });
  // Tokens shared between the target and ANY related entity are not
  // distinguishing for either side (e.g. a shared brand word).
  const sharedTokens = new Set<string>();
  for (const s of relatedTokenSets) {
    for (const t of s) if (targetTokens.has(t)) sharedTokens.add(t);
  }

  // Haystack = title + URL path + content head (NOT the host — domain identity is
  // handled separately so the shared brand word in the host never leaks in).
  const hay = normalise(`${input.title || ""} ${pathOf(input.url)} ${(input.content || "").slice(0, 4000)}`);

  // (2) Target's own distinguishing identity present ⇒ keep.
  const ticker = normalise(input.companyTicker).replace(/[^a-z0-9]/g, "");
  const targetDistinguishing = [...targetTokens].filter((t) => !sharedTokens.has(t) && t.length >= 4);
  for (const t of targetDistinguishing) {
    if (wordBoundedContains(hay, t)) {
      return { foreign: false, reason: `target distinguishing identity "${t}" present` };
    }
  }
  if (ticker.length >= 2 && wordBoundedContains(hay, ticker)) {
    return { foreign: false, reason: `target ticker "${input.companyTicker}" present` };
  }
  if (fullNamePhraseMatch(input.companyName, hay, 1).matched) {
    return { foreign: false, reason: `target full-name phrase present` };
  }

  // (3) Any related entity's identity present (and no target identity) ⇒ foreign.
  for (let i = 0; i < related.length; i++) {
    const e = related[i];
    const label = (e.name || "").trim() || (e.domains && e.domains[0]) || "related-entity";
    for (const d of e.domains || []) {
      if (hostBelongsToDomain(host, d)) {
        return {
          foreign: true,
          reason: `document host "${host}" belongs to related entity "${label}" (${d})`,
          matchedEntity: label,
        };
      }
    }
    const entDistinguishing = [...relatedTokenSets[i]].filter((t) => !sharedTokens.has(t) && t.length >= 4);
    for (const t of entDistinguishing) {
      if (wordBoundedContains(hay, t)) {
        return {
          foreign: true,
          reason: `related-entity distinguishing identity "${t}" ("${label}") present without target identity`,
          matchedEntity: label,
        };
      }
    }
    if (e.name && fullNamePhraseMatch(e.name, hay, 1).matched) {
      return {
        foreign: true,
        reason: `related-entity full-name phrase "${e.name}" present without target identity`,
        matchedEntity: label,
      };
    }
  }

  return { foreign: false, reason: "no related-entity attribution signal" };
}

// ─── Issuer self-filed document discovery (2026-12, general issuer fix) ───────
//
// Build the company-scoped set of the assessed issuer's OWN filings on
// recognised exchange / regulatory repositories, by HOST corroboration across
// the issuer's already-retrieved corpus. This is the general, topic-agnostic
// remedy for the Woolworths-class defect: an issuer's own ASX announcement PDFs
// carry opaque-hash URLs, generic cover-page titles ("Authorised by: For
// personal use only") and bounded passage text that never repeats the issuer
// name, so the three-tier title/URL/content identity check cannot bind them to
// their own filer and they are discarded as an "unrelated" entity.
//
// Mechanism (mirrors the R5c IR-tenant propagation precedent): a regulator/
// exchange HOST is accepted as THIS issuer's filing venue once AT LEAST ONE of
// the issuer's corpus documents on that host resolves to the issuer by its own
// identity (its title/URL/content names the company). Every corpus document on
// that now-confirmed host is then returned as self-filed, so the sibling
// opaque-titled filings inherit the venue binding earned by their named sibling.
//
// SAFETY / §8.3 generality:
//   - Pure company DATA: the input is only this one issuer's retrieved corpus
//     plus its identity fields; nothing framework/topic-specific is encoded.
//   - Company-scoped: the set contains only URLs from THIS issuer's corpus, so
//     it can never promote a different company's filing on the same shared host
//     unless that URL was itself retrieved into this issuer's corpus.
//   - Corroboration must be EARNED from a sibling's own identity — selfFiledUrls
//     is intentionally NOT passed into the corroborating classify calls here, so
//     the binding can never bootstrap itself (no circular confirmation).
//   - Fail-open and total: never throws; an empty/zero-corroboration corpus
//     returns [], reproducing exact pre-fix behaviour.
export interface SelfFiledInput {
  documents: Array<{ url: string; title?: string | null }>;
  identity: {
    companyDomain?: string | null;
    relatedDomains?: string[] | null;
    companyName?: string | null;
    companyTicker?: string | null;
    companyAliases?: string[] | null;
    companyIsin?: string | null;
    companySecCik?: string | null;
    knownIrTenants?: Map<string, IrTenantBinding>;
  };
}

export function buildSelfFiledUrls(input: SelfFiledInput): string[] {
  const docs = input?.documents || [];
  if (docs.length === 0) return [];
  const id = input.identity || {};
  // Group this issuer's corpus docs by regulator/exchange host; a host is
  // "confirmed" once one of its docs names the issuer by its own identity.
  const byHost = new Map<string, { urls: Set<string>; confirmed: boolean }>();
  for (const d of docs) {
    const url = (d?.url || "").trim();
    if (!url) continue;
    const host = hostOf(url);
    if (!host) continue;
    if (!matchRegulatorHost(url)) continue; // only exchange/regulatory repositories
    let bucket = byHost.get(host);
    if (!bucket) {
      bucket = { urls: new Set<string>(), confirmed: false };
      byHost.set(host, bucket);
    }
    bucket.urls.add(url);
    if (bucket.confirmed) continue; // venue already corroborated; just collect URLs
    try {
      const prov = classifyProvenance({
        url,
        title: d.title ?? null,
        content: null,
        companyDomain: id.companyDomain ?? null,
        relatedDomains: id.relatedDomains ?? null,
        companyName: id.companyName ?? null,
        companyTicker: id.companyTicker ?? null,
        companyAliases: id.companyAliases ?? null,
        companyIsin: id.companyIsin ?? null,
        companySecCik: id.companySecCik ?? null,
        knownIrTenants: id.knownIrTenants,
        // selfFiledUrls intentionally omitted — corroboration must be earned
        // from this doc's OWN identity, never from the set we are building.
      });
      if (prov.provenance === "issuer" && prov.regulatorHost) bucket.confirmed = true;
    } catch {
      /* fail-open: a classification error never confirms a venue */
    }
  }
  const out: string[] = [];
  for (const bucket of byHost.values()) {
    if (bucket.confirmed) for (const u of bucket.urls) out.push(u);
  }
  return out;
}
