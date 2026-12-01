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
//   (3) emptyCorpusNoDocuments — the retrieved corpus is EMPTY: zero source/corpus
//       documents reached the scorer AND zero chunks were fed. This is a distinct,
//       more fundamental signal than (1)/(2) (which are own-DOMAIN specific). An
//       empty corpus trivially implies "no own document found", so when (3) is true
//       it is the PRIMARY / explanatory flag — but the three booleans stay
//       independent and individually correct: on an empty corpus (1) is also true
//       (nothing own was fed) while (2) is false (there is no own document at all
//       that could be "the largest not used").
//
// MANIFEST FALLBACK: flags (1)/(2) were originally computable ONLY from the
// per-measure `diag://retrieval-v1` sidecar. Results that predate the sidecar
// (e.g. the 565 batch-2270 empty-corpus companies) carry no sidecar, so the flags
// used to be `computable:false` for them. All three flags now FALL BACK to the
// stored detail_gz manifest when the sidecar is absent: the corpus-doc list is
// taken from `sourceDocuments` (+ `publicationRecords`), own-domain membership is
// derived with the same logic, and the empty-corpus case is detected from
// `researchStatus.coverage.retrieved == 0` and/or every measure being a backfilled
// `not_assessed` placeholder. Without a sidecar AND without positively-corroborated
// manifest data the result stays `computable:false` with every boolean false (never
// a false positive). Mirrors the read-only prevalence study exactly.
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
  /** Optional — used only by the manifest fallback to corroborate an empty corpus:
   *  the empty-corpus signature has every measure at verdict "not_assessed". */
  verdict?: string | null;
  /** Optional — used only by the manifest fallback: the empty-corpus signature has
   *  every measure backfilled (a placeholder score, not a real assessment). */
  backfilled?: boolean | null;
}

/** Minimal shape of the stored/derived `researchStatus` needed for the empty-corpus
 *  fallback. Only `coverage.retrieved` is read. */
export interface ConfidenceResearchStatusInput {
  coverage?: { retrieved?: number | null } | null;
}

export interface RetrievalConfidenceInput {
  /** company.domain (raw — this helper lowercases + strips leading www.). */
  companyDomain?: string | null;
  /**
   * The PSL-resolved registrable domain (eTLD+1) for own-domain matching, e.g.
   * "example.com" or "foo.com.qa". This module stays dependency-free (shared /
   * browser-safe), so the server computes this with the Node-only PSL helper
   * (server/lib/domain.ts) and INJECTS it here. When present it is used as the
   * own-site anchor in preference to `companyDomain`; pass "" to signal the
   * stored domain is invalid (bare public suffix / malformed) so own-domain
   * classification is skipped rather than anchoring to a whole TLD.
   */
  companyRegistrableDomain?: string | null;
  /** The corpus / source documents for the company (url + optional length). Primary
   *  source when present (e.g. the gate-accepted docs with char lengths). */
  documents?: ConfidenceDocInput[] | null;
  /** The company's per-measure scores carrying the diag sidecars. */
  measureScores?: ConfidenceMeasureInput[] | null;
  /** MANIFEST FALLBACK — the detail_gz `sourceDocuments` list. Used as the corpus-doc
   *  list when `documents` is empty (older results predating the sidecar). */
  sourceDocuments?: ConfidenceDocInput[] | null;
  /** MANIFEST FALLBACK — the detail_gz `publicationRecords` list, merged into the
   *  fallback corpus-doc list alongside `sourceDocuments`. */
  publicationRecords?: ConfidenceDocInput[] | null;
  /** MANIFEST FALLBACK — the stored/derived research status; its
   *  `coverage.retrieved == 0` corroborates an empty corpus. */
  researchStatus?: ConfidenceResearchStatusInput | null;
}

export interface RetrievalConfidenceFlags {
  noOwnDocumentFound: boolean;
  largestOwnDocumentNotUsed: boolean;
  /** The retrieved corpus is empty — zero corpus documents AND zero fed chunks. The
   *  primary/explanatory flag when true (an empty corpus implies noOwnDocumentFound). */
  emptyCorpusNoDocuments: boolean;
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
  emptyCorpusNoDocuments: "No documents found (empty corpus)",
} as const;

/** CSV column headers for the flags (kept here so both the header row and the
 *  value row reference the same constant). */
export const RETRIEVAL_CONFIDENCE_CSV_HEADERS = {
  noOwnDocumentFound: "No Own Document (Confidence)",
  largestOwnDocumentNotUsed: "Largest Own Doc Unused (Confidence)",
  emptyCorpusNoDocuments: "No Documents / Empty Corpus (Confidence)",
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
 * Compute the three read-only retrieval confidence flags. Pure + deterministic.
 * Falls back to the detail_gz manifest when the diag sidecar is absent.
 */
export function computeRetrievalConfidenceFlags(
  input: RetrievalConfidenceInput,
): RetrievalConfidenceFlags {
  const empty: RetrievalConfidenceFlags = {
    noOwnDocumentFound: false,
    largestOwnDocumentNotUsed: false,
    emptyCorpusNoDocuments: false,
    computable: false,
    fedDocCount: 0,
    fedOwnDocCount: 0,
    ownDocWithLengthCount: 0,
    largestOwnDocumentUrl: null,
  };

  // Prefer the injected PSL registrable domain when the caller provides it (incl.
  // "" to mean the stored domain is invalid); otherwise fall back to normalising
  // the raw company domain. normalizeCompanyDomain keeps this module dep-free.
  const companyDomainLower =
    input.companyRegistrableDomain !== undefined
      ? normalizeCompanyDomain(input.companyRegistrableDomain)
      : normalizeCompanyDomain(input.companyDomain);
  if (!companyDomainLower) return empty; // cannot classify "own" without a valid domain

  const { fedChunksByUrl, hasDiagData } = parseFedChunkCounts(input.measureScores);

  // Corpus-doc list for the own-domain + empty-corpus analysis. Prefer the explicit
  // `documents` list (gate-accepted corpus docs, carries char lengths); when it is
  // empty, fall back to the detail_gz manifest lists (sourceDocuments +
  // publicationRecords) so OLDER results that predate the sidecar still have a
  // corpus-doc list to reason over.
  const explicitDocs = (input.documents ?? []).filter((d): d is ConfidenceDocInput => !!d && !!d.url);
  const manifestDocs = [
    ...(input.sourceDocuments ?? []),
    ...(input.publicationRecords ?? []),
  ].filter((d): d is ConfidenceDocInput => !!d && !!d.url);
  const corpusDocs = explicitDocs.length > 0 ? explicitDocs : manifestDocs;
  const zeroCorpusDocs = corpusDocs.length === 0;

  // Empty-corpus corroboration from the manifest (when available): research coverage
  // recorded zero retrieved docs, OR every measure is a backfilled `not_assessed`
  // placeholder (the signature of the 565 batch-2270 empty runs). Requiring positive
  // corroboration (not merely an absent input) is what keeps the fallback from firing
  // a false positive when the caller simply did not supply a corpus list.
  const coverageRetrieved = input.researchStatus?.coverage?.retrieved;
  const retrievedZero = typeof coverageRetrieved === "number" && coverageRetrieved === 0;
  const ms = input.measureScores ?? [];
  const allBackfilledNotAssessed =
    ms.length > 0 &&
    ms.every(
      (m) =>
        !!m &&
        m.backfilled === true &&
        String(m.verdict ?? "").trim().toLowerCase() === "not_assessed",
    );
  const emptyCorpusCorroborated = retrievedZero || allBackfilledNotAssessed;

  // ── Sidecar path: the two existing flags are computed EXACTLY as before (no
  //    behavioural change / regression), plus the new empty-corpus flag. ──────────
  if (hasDiagData) {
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

    // Flag (3): empty corpus — zero corpus docs AND zero fed chunks (corroborated by
    // coverage/backfill when available). With a sidecar this is almost always false
    // (something was fed), but it is computed uniformly for consistency.
    const emptyCorpusNoDocuments = zeroCorpusDocs && fedUrls.size === 0 && emptyCorpusCorroborated;

    return {
      noOwnDocumentFound,
      largestOwnDocumentNotUsed,
      emptyCorpusNoDocuments,
      computable: true,
      fedDocCount: fedUrls.size,
      fedOwnDocCount,
      ownDocWithLengthCount,
      largestOwnDocumentUrl: largestOwn?.url ?? null,
    };
  }

  // ── Manifest-fallback path (no diag sidecar) ─────────────────────────────────
  // Without the per-doc fed-chunk breakdown we can only reason RELIABLY about the
  // EMPTY-CORPUS case: zero corpus docs, positively corroborated by the manifest.
  // When that holds, the corpus is empty, so by definition no own document fed any
  // chunk (noOwnDocumentFound = true) and there is no own document that could be the
  // "largest not used" (largestOwnDocumentNotUsed = false). The empty-corpus flag is
  // the primary signal; the booleans stay independent and individually correct.
  const emptyCorpusNoDocuments = zeroCorpusDocs && emptyCorpusCorroborated;
  if (emptyCorpusNoDocuments) {
    return {
      noOwnDocumentFound: true,
      largestOwnDocumentNotUsed: false,
      emptyCorpusNoDocuments: true,
      computable: true,
      fedDocCount: 0,
      fedOwnDocCount: 0,
      ownDocWithLengthCount: 0,
      largestOwnDocumentUrl: null,
    };
  }

  // Neither a sidecar NOR a positively-corroborated empty corpus: the fed-chunk
  // starvation flags are not assessable, and this is not a confirmed empty corpus.
  // Refuse to fire (never a false positive on legacy non-empty snapshots).
  return empty;
}
