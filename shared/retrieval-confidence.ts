// ─── Read-only retrieval "confidence flags" ──────────────────────────────────
//
// Two diagnostic signals, computed PURELY from already-stored per-company data
// (the per-measure `diag://retrieval-v1` sidecars + the corpus source documents).
// NO re-scoring, NO pipeline run, NO DB writes. This module is the SINGLE source
// of truth so the CSV export (server) and the per-company UI (client) compute the
// flags IDENTICALLY — it is intentionally dependency-free so it imports cleanly
// in both the Node server and the browser bundle.
//
//   (1) noOwnDocumentFound — the company's OWN-domain disclosures contributed
//       ZERO fed chunks to the scorer. Equivalent: among all documents that fed
//       chunks to the scorer, NONE is on the company's own domain. A discovery/
//       starvation gap at the own-domain level.
//
//   (2) largestOwnDocumentNotUsed — the LARGEST own-domain document in the corpus
//       (by resolved source length) contributed ZERO fed chunks: it was
//       discovered/accepted but starved out before/at chunking.
//
// Own-domain classification mirrors the canonical pipeline logic
// (server/lib/pipeline.ts `companyDomainLower` / `isSubdomainOfCompany`) and the
// prevalence classifier (/tmp/retr.py `host_of` + domain match): a document is
// "own" when its host === companyDomain OR host.endsWith("." + companyDomain).
// URL normalisation mirrors /tmp/retr.py `norm_url` (host without leading www +
// path with trailing slash stripped + query) so fed-doc URLs and corpus-doc URLs
// compare on the same key — i.e. the flags match the prevalence report.
//
// NOTE on "own": these flags are deliberately own-DOMAIN specific (matching their
// names "own document"). Third-party regulatory FILING hosts (sec.gov, etc.),
// which the broader prevalence `share_own` bucket also counted as "own", are NOT
// treated as own-domain here — a filing on sec.gov is not a document on the
// company's own domain.

export interface ConfidenceDocInput {
  /** Document URL (as stored in the corpus / source documents). */
  url?: string | null;
  /** Resolved source length in characters, when known. Optional: when every own
   *  doc lacks a known length, flag (2) cannot be computed and stays false. */
  lengthChars?: number | null;
}

export interface ConfidenceQuoteInput {
  text?: string | null;
  source?: string | null;
  sourceUrl?: string | null;
}

export interface ConfidenceMeasureInput {
  /** The persisted per-measure quotes JSON, which carries the
   *  `diag://retrieval-v1` sidecar entry among the real quotes. */
  quotes?: ConfidenceQuoteInput[] | null;
}

export interface RetrievalConfidenceInput {
  /** company.domain (raw — this helper lowercases + strips leading www.). */
  companyDomain?: string | null;
  /** The corpus / source documents for the company (url + optional length). */
  documents?: ConfidenceDocInput[] | null;
  /** The company's per-measure scores carrying the diag sidecars. */
  measureScores?: ConfidenceMeasureInput[] | null;
}

export interface RetrievalConfidenceFlags {
  noOwnDocumentFound: boolean;
  largestOwnDocumentNotUsed: boolean;
  // ── diagnostics (for UI tooltips / debugging; never affect the booleans) ──
  /** False when the flags could not be computed (no company domain, or no diag
   *  fed-chunk data at all — e.g. a legacy snapshot predating the sidecar). When
   *  false, BOTH booleans are forced false so the surfaces never show a false
   *  positive. */
  computable: boolean;
  /** Count of distinct documents that fed >=1 chunk to the scorer. */
  fedDocCount: number;
  /** Count of fed documents that are on the company's own domain. */
  fedOwnDocCount: number;
  /** Count of own-domain documents in the corpus with a known length. */
  ownDocWithLengthCount: number;
  /** The largest own-domain document's URL (when resolvable), else null. */
  largestOwnDocumentUrl: string | null;
}

/** Human-readable labels, shared by CSV headers and UI chips so they never drift. */
export const RETRIEVAL_CONFIDENCE_LABELS = {
  noOwnDocumentFound: "No own document found",
  largestOwnDocumentNotUsed: "Largest own document not used",
} as const;

/** CSV column headers for the two flags (kept here so both the header row and the
 *  value row reference the same constant). */
export const RETRIEVAL_CONFIDENCE_CSV_HEADERS = {
  noOwnDocumentFound: "No Own Document (Confidence)",
  largestOwnDocumentNotUsed: "Largest Own Doc Unused (Confidence)",
} as const;

const DIAG_RETRIEVAL_SIDECAR_URL = "diag://retrieval-v1";
const DIAG_RETRIEVAL_SIDECAR_SOURCE = "retrieval-diagnostic";

/** Normalise a URL to a comparison key: host without leading www + path with any
 *  trailing slash stripped + query. Mirrors /tmp/retr.py `norm_url`. Returns ""
 *  for empty/unparseable input. */
export function normalizeDocUrl(url: string | null | undefined): string {
  if (!url) return "";
  const raw = String(url).trim();
  if (!raw) return "";
  try {
    // Add a scheme if missing so the URL parser yields a host.
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "http://" + raw;
    const u = new URL(withScheme);
    let host = u.hostname.toLowerCase();
    if (host.startsWith("www.")) host = host.slice(4);
    const path = u.pathname.replace(/\/+$/, ""); // strip trailing slash(es)
    const query = u.search ? u.search : ""; // includes leading "?"
    return host + path + query;
  } catch {
    // Fall back to a best-effort trim when the URL cannot be parsed.
    return raw.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();
  }
}

/** Lowercase + strip leading www. from a company domain. */
export function normalizeCompanyDomain(domain: string | null | undefined): string {
  return String(domain ?? "").trim().toLowerCase().replace(/^www\./, "");
}

/** Extract the host (lowercased, no leading www.) of a URL. */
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

/** True when `url`'s host is the company's own domain or a subdomain of it.
 *  Mirrors server/lib/pipeline.ts: host === companyDomainLower ||
 *  host.endsWith("." + companyDomainLower). */
export function isOwnDomainUrl(url: string | null | undefined, companyDomainLower: string): boolean {
  if (!companyDomainLower) return false;
  const host = hostOf(url);
  if (!host) return false;
  return host === companyDomainLower || host.endsWith("." + companyDomainLower);
}

/** Parse the `diag://retrieval-v1` sidecars across all measures and sum
 *  chunkCount per normalised document URL. Returns a map normUrl -> total fed
 *  chunks, plus whether ANY diag sidecar was found at all (so callers can tell a
 *  genuine "nothing fed" from "no diagnostic data present"). */
export function parseFedChunkCounts(
  measureScores: ConfidenceMeasureInput[] | null | undefined,
): { fedChunksByUrl: Map<string, number>; hasDiagData: boolean } {
  const fedChunksByUrl = new Map<string, number>();
  let hasDiagData = false;
  for (const m of measureScores ?? []) {
    for (const q of m?.quotes ?? []) {
      if (!q) continue;
      const sourceUrl = String(q.sourceUrl ?? "").trim().toLowerCase();
      const source = String(q.source ?? "").trim().toLowerCase();
      const isDiag = sourceUrl === DIAG_RETRIEVAL_SIDECAR_URL || source === DIAG_RETRIEVAL_SIDECAR_SOURCE;
      if (!isDiag) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(String(q.text ?? ""));
      } catch {
        continue; // malformed sidecar — skip, do not crash the surface
      }
      if (!parsed || typeof parsed !== "object") continue;
      hasDiagData = true;
      const breakdown = Array.isArray(parsed.docBreakdown) ? parsed.docBreakdown : [];
      for (const b of breakdown) {
        const key = normalizeDocUrl(b?.docUrl);
        if (!key) continue;
        const cnt = Number(b?.chunkCount);
        if (!Number.isFinite(cnt) || cnt <= 0) continue;
        fedChunksByUrl.set(key, (fedChunksByUrl.get(key) ?? 0) + cnt);
      }
    }
  }
  return { fedChunksByUrl, hasDiagData };
}

/**
 * Compute the two read-only retrieval confidence flags. Pure + deterministic.
 */
export function computeRetrievalConfidenceFlags(
  input: RetrievalConfidenceInput,
): RetrievalConfidenceFlags {
  const empty: RetrievalConfidenceFlags = {
    noOwnDocumentFound: false,
    largestOwnDocumentNotUsed: false,
    computable: false,
    fedDocCount: 0,
    fedOwnDocCount: 0,
    ownDocWithLengthCount: 0,
    largestOwnDocumentUrl: null,
  };

  const companyDomainLower = normalizeCompanyDomain(input.companyDomain);
  if (!companyDomainLower) return empty; // cannot classify "own" without a domain

  const { fedChunksByUrl, hasDiagData } = parseFedChunkCounts(input.measureScores);
  // Without any diag fed-chunk data we cannot distinguish "own doc fed nothing"
  // from "no diagnostic recorded". Refuse to fire (avoids false positives on
  // legacy snapshots that predate the sidecar).
  if (!hasDiagData) return empty;

  // Fed documents (chunkCount > 0), keyed by normalised URL.
  const fedUrls = new Set<string>();
  for (const [u, c] of fedChunksByUrl) {
    if (c > 0) fedUrls.add(u);
  }

  // Flag (1): among fed docs, is any on the company's own domain?
  let fedOwnDocCount = 0;
  for (const u of fedUrls) {
    if (isOwnDomainUrl(u, companyDomainLower)) fedOwnDocCount += 1;
  }
  const noOwnDocumentFound = fedOwnDocCount === 0;

  // Flag (2): the largest own-domain corpus document (by known length) fed nothing.
  let largestOwn: { url: string; normUrl: string; len: number } | null = null;
  let ownDocWithLengthCount = 0;
  for (const d of input.documents ?? []) {
    const url = d?.url ?? "";
    if (!url || !isOwnDomainUrl(url, companyDomainLower)) continue;
    const len = Number(d?.lengthChars);
    if (!Number.isFinite(len) || len <= 0) continue;
    ownDocWithLengthCount += 1;
    if (!largestOwn || len > largestOwn.len) {
      largestOwn = { url, normUrl: normalizeDocUrl(url), len };
    }
  }
  const largestOwnDocumentNotUsed = largestOwn != null && !fedUrls.has(largestOwn.normUrl);

  return {
    noOwnDocumentFound,
    largestOwnDocumentNotUsed,
    computable: true,
    fedDocCount: fedUrls.size,
    fedOwnDocCount,
    ownDocWithLengthCount,
    largestOwnDocumentUrl: largestOwn?.url ?? null,
  };
}
