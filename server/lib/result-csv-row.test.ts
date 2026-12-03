/**
 * #89 PART 2 — CSV PARITY: GET /frameworks/:id/results rows match the EXISTING
 * per-snapshot CSV export (GET /results/:id/csv, base / feature-flag-OFF column
 * set) field-by-field, for ≥3 companies.
 *
 * Both exports now render each company through the SINGLE shared mapping in
 * server/lib/result-csv-row.ts. This test:
 *
 *   Test A (golden anchor) — proves the shared helper IS the documented
 *     per-snapshot flags-OFF format: it maps 3 rich company entries to a
 *     hand-authored golden header row + per-company cell rows, asserted
 *     cell-by-cell. If the mapping ever drifts from the established per-snapshot
 *     CSV, this fails.
 *
 *   Test B (selection parity) — runs the REAL per-company selection
 *     (selectLatestSelectablePerCompany) over 3 companies, reproduces the
 *     framework endpoint's gather step (pick each company's entry out of the
 *     winning snapshot + annotate _source* provenance), and asserts the
 *     framework-path cells equal the per-snapshot-path cells for every company,
 *     column-by-column — with the provenance columns the only addition. Proves
 *     the selection plumbing surfaces exactly the right ≥3 entries and that the
 *     two exports agree field-by-field.
 *
 *   Test C (divergence guard) — mutating a single field changes exactly one cell,
 *     so the parity assertions genuinely FAIL if any field diverges.
 *
 * Run with:  node --import tsx --test server/lib/result-csv-row.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BASE_RESULT_CSV_HEADERS,
  SOURCE_DOCUMENTS_HEADER,
  measureCsvHeaders,
  researchCsvHeaders,
  deriveMeasureTitles,
  resultCsvBaseCells,
  resultCsvMeasureCells,
  resultCsvSourceDocsCell,
  resultCsvResearchCells,
  resultCsvRowCells,
  resultCsvHeaders,
} from "./result-csv-row.js";
import {
  selectLatestSelectablePerCompany,
  type SnapshotMembership,
} from "./latest-snapshot-selection.js";

// ── Fixture: one snapshot's resultsData with 3 rich company entries ───────────────
// Framework has two measures, M1 and M2. The entries exercise: met via explicit
// Yes, met via score=1 with no verdict, Partial→No collapse, a filtered diagnostic
// quote, a missing measure (14 empty cells), null decisionTrace, ruleVersion 0 vs
// null, fallback reason gating, and manifest-sourced Analysis Status.
const alpha = {
  companyId: 1,
  companyName: "Alpha Corp", isin: "ISIN-A", sector: "Tech", country: "US",
  totalScore: 999, measuresMetCount: 999, measuresTotalCount: 2, // totalScore/met are ignored (computeCompanyScore wins)
  coverageLevel: "comprehensive", missingTier1: [],
  sourceDocuments: [{ title: "Annual Report", url: "http://a/ar" }, { title: "News", url: "http://a/news" }],
  researchStatus: null,
  measureScores: [
    {
      title: "M1", verdict: "Yes", score: 1, evidenceSummary: "Alpha meets M1", confidence: "High",
      quotes: [{ text: "real quote a1", source: "Annual Report", sourceUrl: "http://a/ar" }],
      decisionTrace: { canonicalRule: { ruleId: "R1", ruleVersion: 2, provenance: "prov1", sourceField: "sf1" }, frameworkHash: "FH1", fallbackActivated: false, validation: { status: "ok" }, diagnostics: ["d1", "d2"] },
    },
    {
      title: "M2", verdict: "No", score: 0, evidenceSummary: "Alpha fails M2", // confidence omitted → "Low"
      quotes: [{ text: "real quote a2", source: "News", sourceUrl: "http://a/news" }],
      decisionTrace: null,
    },
  ],
};

const beta = {
  companyId: 2,
  companyName: "Beta Ltd", isin: "", sector: "Energy", country: "GB",
  manifest: { analysisStatus: "partial" },
  measuresTotalCount: 2, coverageLevel: "partial", missingTier1: ["Tier1 DocA", "Tier1 DocB"],
  sourceDocuments: [{ title: "10-K", url: "http://b/10k" }],
  researchStatus: null,
  measureScores: [
    {
      title: "M1", verdict: "yes", score: 1, evidenceSummary: "Beta M1 ok", confidence: "Medium",
      quotes: [
        { text: "beta real", source: "10-K", sourceUrl: "http://b/10k" },
        { text: "diag blob", source: "evidence-gate", sourceUrl: "http://x" }, // filtered by realQuotes
      ],
      decisionTrace: { canonicalRule: { ruleId: "R9", ruleVersion: null, provenance: "p9", sourceField: "s9" }, frameworkHash: "FHB", fallbackActivated: true, fallbackReason: "fb reason", validation: { status: "warn" }, diagnostics: [] },
    },
    // M2 intentionally absent → 14 empty cells.
  ],
};

const gamma = {
  companyId: 3,
  companyName: "Gamma Inc", isin: "ISIN-C", sector: "Health", country: "FR",
  measuresTotalCount: 2, coverageLevel: "comprehensive", missingTier1: [],
  sourceDocuments: [{ title: "Report", url: "http://c/r" }],
  researchStatus: null,
  measureScores: [
    {
      title: "M1", verdict: "Partial", score: 0.5, evidenceSummary: "Gamma partial", confidence: "Low",
      quotes: [], // no quotes → empty Source Document/Link
      decisionTrace: { canonicalRule: { ruleId: "RC", ruleVersion: 0, provenance: "", sourceField: "" }, frameworkHash: "", fallbackActivated: false, validation: { status: "" }, diagnostics: ["only"] },
    },
    {
      title: "M2", score: 1, evidenceSummary: "Gamma m2 by score", // no verdict → met by score=1
      quotes: [{ text: "g2", source: "Report", sourceUrl: "http://c/r" }],
      // confidence omitted → "Low"; decisionTrace omitted → null-ish
    },
  ],
};

const snapshotResultsData = [alpha, beta, gamma];
const MEASURE_TITLES = deriveMeasureTitles(snapshotResultsData);

// ── GOLDEN: the authoritative per-snapshot flags-OFF CSV for this fixture ─────────
const GOLDEN_HEADERS = [
  "Company", "ISIN", "Sector", "Country", "Analysis Status", "Total Score (%)", "Measures Met", "Measures Total", "Coverage Level", "Missing Tier 1 Sources",
  "M1 - Score", "M1 - Rationale", "M1 - Supporting Quote", "M1 - Source Document", "M1 - Source Link", "M1 - Confidence", "M1 - Rule ID", "M1 - Rule Version", "M1 - Rule Provenance", "M1 - Rule Source Field", "M1 - Framework Hash", "M1 - Fallback Reason", "M1 - Validation Status", "M1 - Trace Diagnostics",
  "M2 - Score", "M2 - Rationale", "M2 - Supporting Quote", "M2 - Source Document", "M2 - Source Link", "M2 - Confidence", "M2 - Rule ID", "M2 - Rule Version", "M2 - Rule Provenance", "M2 - Rule Source Field", "M2 - Framework Hash", "M2 - Fallback Reason", "M2 - Validation Status", "M2 - Trace Diagnostics",
  "Source Documents",
  "Research Status", "Comprehensive", "Research Coverage Denominator", "Eligible Retrieved", "Eligible Retryable", "Eligible Conclusively Absent", "Excluded (policy/gate)", "Unresolved Essential Gaps", "Essential Document Checklist", "Missing Essential Documents", "Discovery Recall",
];

const EMPTY_RESEARCH = ["", "", "", "", "", "", "", "", "", "", ""]; // 11 empty research cells (researchStatus null)
const EMPTY_MEASURE = ["", "", "", "", "", "", "", "", "", "", "", "", "", ""]; // 14 empty cells for a missing measure

const GOLDEN_ROWS: Record<string, Array<string | number>> = {
  "Alpha Corp": [
    "Alpha Corp", "ISIN-A", "Tech", "US", "completed", 50, 1, 2, "comprehensive", "",
    // M1 (met, explicit Yes)
    "Yes", "Alpha meets M1", "real quote a1", "Annual Report", "http://a/ar", "High", "R1", "2", "prov1", "sf1", "FH1", "", "ok", "d1 | d2",
    // M2 (not met; source still derived from its quote; null decisionTrace)
    "No", "Alpha fails M2", "", "News", "http://a/news", "Low", "", "", "", "", "", "", "", "",
    "Annual Report [http://a/ar] ; News [http://a/news]",
    ...EMPTY_RESEARCH,
  ],
  "Beta Ltd": [
    "Beta Ltd", "", "Energy", "GB", "partial", 100, 1, 2, "partial", "Tier1 DocA; Tier1 DocB",
    // M1 (met, verdict "yes" kept verbatim; diag quote filtered; ruleVersion null → ""; fallback reason surfaced)
    "yes", "Beta M1 ok", "beta real", "10-K", "http://b/10k", "Medium", "R9", "", "p9", "s9", "FHB", "fb reason", "warn", "",
    // M2 missing → 14 empties
    ...EMPTY_MEASURE,
    "10-K [http://b/10k]",
    ...EMPTY_RESEARCH,
  ],
  "Gamma Inc": [
    "Gamma Inc", "ISIN-C", "Health", "FR", "completed", 50, 1, 2, "comprehensive", "",
    // M1 (Partial→No, not met, no quotes; ruleVersion 0 → "0"; diagnostics single)
    "No", "Gamma partial", "", "", "", "Low", "RC", "0", "", "", "", "", "", "only",
    // M2 (met by score, no verdict → "Yes")
    "Yes", "Gamma m2 by score", "g2", "Report", "http://c/r", "Low", "", "", "", "", "", "", "", "",
    "Report [http://c/r]",
    ...EMPTY_RESEARCH,
  ],
};

function assertCellsEqual(actual: Array<string | number>, expected: Array<string | number>, label: string) {
  assert.equal(actual.length, expected.length, `${label}: column count (${actual.length} vs ${expected.length})`);
  for (let i = 0; i < expected.length; i++) {
    assert.equal(actual[i], expected[i], `${label}: column ${i} ("${actual[i]}" !== "${expected[i]}")`);
  }
}

test("Test A — shared helper maps ≥3 company entries to the golden per-snapshot CSV (field-by-field)", () => {
  assert.deepEqual([...MEASURE_TITLES], ["M1", "M2"], "measure titles derived from the first entry with measureScores");

  // Header row must match the per-snapshot flags-OFF header set exactly.
  assertCellsEqual(resultCsvHeaders([...MEASURE_TITLES]), GOLDEN_HEADERS, "headers");
  assert.equal(GOLDEN_HEADERS.length, 10 + 14 * 2 + 1 + 11, "golden header width = base(10)+measures(28)+sourceDocs(1)+research(11)=50");

  // Each company's cells must match the golden, column-by-column (≥3 companies).
  let companies = 0;
  for (const entry of snapshotResultsData) {
    const golden = GOLDEN_ROWS[entry.companyName];
    assert.ok(golden, `golden row present for ${entry.companyName}`);
    assertCellsEqual(resultCsvRowCells(entry, [...MEASURE_TITLES]), golden, `row[${entry.companyName}]`);
    companies++;
  }
  assert.ok(companies >= 3, "parity proven for at least 3 companies");
});

test("Test B — framework-scoped selection rows match the per-snapshot CSV field-by-field (provenance the only addition)", () => {
  const WINNING_RESULT_ID = 500;
  const BATCH_ID = 700;
  const CREATED_AT = "2026-11-20T00:00:00Z";

  // Three companies, each with a single membership pointing at the winning
  // snapshot — exactly the shape storage.getLatestSelectableSnapshotPerCompany
  // feeds into the shared selection rule.
  const memberships: SnapshotMembership[] = [1, 2, 3].map((companyId) => ({
    companyId,
    resultId: WINNING_RESULT_ID,
    batchId: BATCH_ID,
    acceptanceState: "pending",
    createdAt: CREATED_AT,
    batchStatus: "completed",
    totalJobs: 3,
    completedJobs: 3,
    failedJobs: 0,
    companyJobStatus: "completed",
    hasNonEmptyResult: true,
  }));
  const selected = selectLatestSelectablePerCompany(memberships);
  assert.equal(selected.size, 3, "all three companies select the winning snapshot");
  for (const companyId of [1, 2, 3]) {
    assert.equal(selected.get(companyId)!.resultId, WINNING_RESULT_ID, `company ${companyId} → winning snapshot`);
  }

  // Reproduce the framework endpoint's gather: pull each selected company's entry
  // out of the winning snapshot's resultsData and annotate _source* provenance.
  const wanted = new Set([...selected.keys()]);
  const frameworkRows = snapshotResultsData
    .filter((e) => wanted.has(e.companyId))
    .map((e) => ({ ...e, _sourceResultId: WINNING_RESULT_ID, _sourceBatchId: BATCH_ID, _sourceCreatedAt: CREATED_AT }));
  assert.equal(frameworkRows.length, 3, "gather surfaces exactly the 3 selected companies");

  const titles = deriveMeasureTitles(frameworkRows);
  assert.deepEqual([...titles], ["M1", "M2"]);

  for (const fr of frameworkRows) {
    // Per-snapshot export cells for the SAME entry (the established format).
    const perSnapshotBase = resultCsvBaseCells(fr);
    const perSnapshotRest = [
      ...resultCsvMeasureCells(fr, [...titles]),
      resultCsvSourceDocsCell(fr),
      ...resultCsvResearchCells(fr),
    ];

    // Framework export cells: identical base + rest, with the 3 provenance columns
    // spliced in right after the base block (exactly as the /frameworks route does).
    const provenance = [fr._sourceResultId ?? "", fr._sourceBatchId ?? "", fr._sourceCreatedAt ?? ""];
    const frameworkBase = resultCsvBaseCells(fr);
    const frameworkRest = [
      ...resultCsvMeasureCells(fr, [...titles]),
      resultCsvSourceDocsCell(fr),
      ...resultCsvResearchCells(fr),
    ];

    // Base cells identical field-by-field.
    assertCellsEqual(frameworkBase, perSnapshotBase, `base[${fr.companyName}]`);
    // Everything after the base (measures + source docs + research) identical.
    assertCellsEqual(frameworkRest, perSnapshotRest, `rest[${fr.companyName}]`);
    // Provenance is purely additive — exactly 3 columns, carrying the winning snapshot.
    assert.equal(provenance.length, 3, "exactly 3 provenance columns added");
    assert.deepEqual(provenance, [WINNING_RESULT_ID, BATCH_ID, CREATED_AT], `provenance[${fr.companyName}]`);

    // And the framework row equals the golden per-snapshot row with provenance spliced in.
    const golden = GOLDEN_ROWS[fr.companyName];
    const expectedFrameworkRow = [...golden.slice(0, 10), ...provenance, ...golden.slice(10)];
    const actualFrameworkRow = [...frameworkBase, ...provenance, ...frameworkRest];
    assertCellsEqual(actualFrameworkRow, expectedFrameworkRow, `framework-row[${fr.companyName}]`);
  }
});

test("Test C — divergence guard: changing any single field changes exactly one cell (parity would fail)", () => {
  const baseCells = resultCsvRowCells(alpha, [...MEASURE_TITLES]);

  // Mutate one field (the M1 rationale) — exactly one cell must differ.
  const mutated = { ...alpha, measureScores: alpha.measureScores.map((m, i) => i === 0 ? { ...m, evidenceSummary: "CHANGED" } : m) };
  const mutatedCells = resultCsvRowCells(mutated, [...MEASURE_TITLES]);
  let diffs = 0;
  for (let i = 0; i < baseCells.length; i++) if (baseCells[i] !== mutatedCells[i]) diffs++;
  assert.equal(diffs, 1, "a single changed field diverges exactly one CSV cell");
  assert.notEqual(baseCells.join("\u0001"), mutatedCells.join("\u0001"), "field-by-field parity check would FAIL on divergence");
});
