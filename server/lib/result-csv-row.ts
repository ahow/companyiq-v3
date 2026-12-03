/**
 * #89 — Shared per-company CSV-row mapping (the "base, feature-flag-off" column set).
 *
 * The per-snapshot export GET /results/:id/csv is the ESTABLISHED, authoritative
 * CSV. Its default (all feature flags OFF) column set and per-company cell mapping
 * are extracted here as pure functions so the NEW framework-scoped export
 * GET /frameworks/:id/results/csv produces byte-identical per-company fields —
 * there is exactly ONE definition of "how a company result becomes CSV cells",
 * and server/lib/result-csv-row.test.ts locks the two endpoints to field-by-field
 * parity for ≥3 companies.
 *
 * This helper intentionally covers ONLY the flags-OFF column set (the common,
 * stable ground between the two exports). The per-snapshot route keeps its own
 * feature-flag-gated extra columns (Override Reason, Self-Consistency Vote, run
 * manifest, confidence flags) inline; those are additive and out of scope here.
 *
 * A result entry is one element of analysis_results.resultsData (the same object
 * the GET /frameworks/:id/results JSON returns per company, minus the _source*
 * provenance fields the framework endpoint annotates on top).
 */

import { normalizeVerdict, isMet, computeCompanyScore } from "../../shared/verdict.js";
import { researchStatusCsvColumns } from "../../shared/research-state.js";

/** CSV cell escaping — identical to the client's escapeCSV and both routes'. */
export function escapeCsvCell(val: unknown): string {
  const str = String(val ?? "");
  return str.includes(",") || str.includes('"') || str.includes("\n")
    ? `"${str.replace(/"/g, '""')}"`
    : str;
}

// ── realQuotes: port of client/src/lib/quotes.ts (filter diagnostic blobs) ────────
const DIAG_SOURCE_URL_PREFIX = "diag://";
const DIAG_SOURCES = new Set(["retrieval-diagnostic", "evidence-gate"]);
function isRealQuote(q: any): boolean {
  if (!q) return false;
  const url = (q.sourceUrl || "").trim();
  if (url.toLowerCase().startsWith(DIAG_SOURCE_URL_PREFIX)) return false;
  const src = (q.source || "").trim().toLowerCase();
  if (DIAG_SOURCES.has(src)) return false;
  const text = (q.text || "").trim();
  if (!text) return false;
  if (text.startsWith('{"v":') || text.startsWith('{"topChunks"') || text.startsWith('{"quotesTotal"')) return false;
  return true;
}
function realQuotes(quotes: any[] | null | undefined): any[] {
  return (quotes || []).filter(isRealQuote);
}

/** The 10 base (flags-OFF) column headers, in order. */
export const BASE_RESULT_CSV_HEADERS = [
  "Company",
  "ISIN",
  "Sector",
  "Country",
  "Analysis Status",
  "Total Score (%)",
  "Measures Met",
  "Measures Total",
  "Coverage Level",
  "Missing Tier 1 Sources",
] as const;

/** The 14 per-measure sub-column suffixes (flags-OFF), in order. */
export const MEASURE_CSV_SUBHEADER_SUFFIXES = [
  "Score",
  "Rationale",
  "Supporting Quote",
  "Source Document",
  "Source Link",
  "Confidence",
  "Rule ID",
  "Rule Version",
  "Rule Provenance",
  "Rule Source Field",
  "Framework Hash",
  "Fallback Reason",
  "Validation Status",
  "Trace Diagnostics",
] as const;

/** The single "Source Documents" column header that follows the measure columns. */
export const SOURCE_DOCUMENTS_HEADER = "Source Documents";

/** Per-measure headers for the given measure titles (flags-OFF). */
export function measureCsvHeaders(measureTitles: string[]): string[] {
  const out: string[] = [];
  for (const title of measureTitles) {
    for (const suffix of MEASURE_CSV_SUBHEADER_SUFFIXES) out.push(`${title} - ${suffix}`);
  }
  return out;
}

/** Research-status column headers (flags-OFF), identical to both routes. */
export function researchCsvHeaders(): string[] {
  return researchStatusCsvColumns(null).map((c) => c.header);
}

/**
 * Derive the ordered measure-title list from the first entry that carries
 * measureScores — identical to both CSV routes.
 */
export function deriveMeasureTitles(rows: any[]): string[] {
  const measureTitles: string[] = [];
  for (const r of rows) {
    if (r.measureScores && Array.isArray(r.measureScores) && r.measureScores.length > 0) {
      r.measureScores.forEach((ms: any) => {
        if (ms.title && !measureTitles.includes(ms.title)) measureTitles.push(ms.title);
      });
      break;
    }
  }
  return measureTitles;
}

/**
 * The 10 base (flags-OFF) cell values for one company entry — byte-for-byte the
 * GET /results/:id/csv base mapping, including the canonical binary scoring via
 * computeCompanyScore and the manifest-sourced Analysis Status.
 */
export function resultCsvBaseCells(entry: any): Array<string | number> {
  const cs = computeCompanyScore(entry.measureScores || []);
  const binaryTotalScore = cs.answeredCount > 0 ? cs.totalScorePct : (entry.totalScore ?? 0);
  const binaryMeasuresMet = cs.answeredCount > 0 ? cs.measuresMet : (entry.measuresMetCount ?? "");
  return [
    entry.companyName || "",
    entry.isin || "",
    entry.sector || "",
    entry.country || "",
    entry.manifest?.analysisStatus || "completed",
    binaryTotalScore,
    binaryMeasuresMet,
    entry.measuresTotalCount ?? "",
    entry.coverageLevel || "unknown",
    (entry.missingTier1 || []).join("; "),
  ];
}

/**
 * The per-measure (flags-OFF) cell values for one company entry, in the same
 * order as measureCsvHeaders(measureTitles). 14 cells per measure; a measure the
 * entry does not carry emits 14 empty cells.
 */
export function resultCsvMeasureCells(entry: any, measureTitles: string[]): string[] {
  const titleToUrl: Record<string, string> = {};
  for (const doc of (entry.sourceDocuments || [])) {
    if (doc.title && doc.url) titleToUrl[doc.title.toLowerCase()] = doc.url;
    if (doc.url) titleToUrl[doc.url.toLowerCase()] = doc.url;
  }

  const measureValues: string[] = [];
  for (const title of measureTitles) {
    const ms = (entry.measureScores || []).find((m: any) => m.title === title);
    if (ms) {
      measureValues.push(normalizeVerdict(ms.verdict || (ms.score > 0 ? "Yes" : "No")));
      measureValues.push(ms.evidenceSummary || "");
      const quotes = realQuotes(ms.quotes).map((q: any) => q.text).filter(Boolean);
      if (isMet(ms.verdict, ms.score)) {
        measureValues.push(quotes.join(" | "));
      } else {
        measureValues.push("");
      }
      const sourceNames: string[] = [];
      const sourceLinks: string[] = [];
      const seenSources = new Set<string>();
      for (const q of realQuotes(ms.quotes)) {
        if (!q.source) continue;
        const srcKey = q.source.toLowerCase();
        if (seenSources.has(srcKey)) continue;
        seenSources.add(srcKey);
        sourceNames.push(q.source);
        const url = titleToUrl[srcKey] || "";
        if (url) {
          sourceLinks.push(url);
        } else {
          const matchedKey = Object.keys(titleToUrl).find((k) => k.includes(srcKey) || srcKey.includes(k));
          sourceLinks.push(matchedKey ? titleToUrl[matchedKey] : "");
        }
      }
      measureValues.push(sourceNames.join(" ; "));
      measureValues.push(sourceLinks.join(" ; "));
      measureValues.push(ms.confidence || "Low");
      const dt = ms.decisionTrace || null;
      const cr = dt?.canonicalRule || null;
      measureValues.push(cr?.ruleId ?? "");
      measureValues.push(cr?.ruleVersion != null ? String(cr.ruleVersion) : "");
      measureValues.push(cr?.provenance ?? "");
      measureValues.push(cr?.sourceField ?? "");
      measureValues.push(dt?.frameworkHash ?? "");
      measureValues.push(dt?.fallbackActivated ? (dt?.fallbackReason ?? "") : "");
      measureValues.push(dt?.validation?.status ?? "");
      measureValues.push((dt?.diagnostics || []).join(" | "));
    } else {
      measureValues.push("", "", "", "", "", "", "", "", "", "", "", "", "", "");
    }
  }
  return measureValues;
}

/** The single "Source Documents" cell for one company entry. */
export function resultCsvSourceDocsCell(entry: any): string {
  return (entry.sourceDocuments || [])
    .map((d: any) => `${d.title || ""} [${d.url || ""}]`)
    .filter(Boolean)
    .join(" ; ");
}

/** The research-status cell values for one company entry (flags-OFF). */
export function resultCsvResearchCells(entry: any): string[] {
  return researchStatusCsvColumns(entry.researchStatus).map((c) => c.value);
}

/**
 * The full flags-OFF per-company CSV cell row (base + measures + Source Documents
 * + research), in the exact order of resultCsvHeaders(measureTitles). This is the
 * single mapping both the per-snapshot and framework-scoped exports agree on.
 */
export function resultCsvRowCells(entry: any, measureTitles: string[]): Array<string | number> {
  return [
    ...resultCsvBaseCells(entry),
    ...resultCsvMeasureCells(entry, measureTitles),
    resultCsvSourceDocsCell(entry),
    ...resultCsvResearchCells(entry),
  ];
}

/** The full flags-OFF header row matching resultCsvRowCells. */
export function resultCsvHeaders(measureTitles: string[]): string[] {
  return [
    ...BASE_RESULT_CSV_HEADERS,
    ...measureCsvHeaders(measureTitles),
    SOURCE_DOCUMENTS_HEADER,
    ...researchCsvHeaders(),
  ];
}
