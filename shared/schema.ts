import { pgTable, serial, text, integer, boolean, timestamp, real, jsonb, uniqueIndex, index, doublePrecision, uuid, customType } from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

// ─── Users & Workspaces ─────────────────────────────────────────────────────

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const workspaces = pgTable("workspaces", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  ownerId: integer("owner_id").references(() => users.id).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const workspaceMembers = pgTable("workspace_members", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  userId: integer("user_id").references(() => users.id).notNull(),
  role: text("role").notNull().default("member"), // "owner" | "admin" | "member"
  joinedAt: timestamp("joined_at").defaultNow().notNull(),
}, (table) => ({
  uniqueMember: uniqueIndex("unique_workspace_member").on(table.workspaceId, table.userId),
}));

// ─── Companies (Workspace-Scoped) ──────────────────────────────────────────

export const companies = pgTable("companies", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  name: text("name").notNull(),
  isin: text("isin"),
  domain: text("domain"),
  sector: text("sector"),
  country: text("country"),
  ticker: text("ticker"),
  pinnedDocuments: jsonb("pinned_documents").$type<string[]>(),
  // FW25 Track A FIX 2: per-framework auto-pin store, Record<frameworkId, string[]>.
  // Auto-pins discovered during a run are kept here scoped to the framework that found
  // them (deduped + capped), so one framework's corpus never bleeds into another's.
  // pinnedDocuments stays MANUAL-only. Nullable/additive; absent ⇒ {} (no auto-pins).
  autoPinnedByFramework: jsonb("auto_pinned_by_framework").$type<Record<string, string[]>>(),
  // 40-G: OpenFIGI resolution cache + domain family
  figiName: text("figi_name"),
  figiTicker: text("figi_ticker"),
  figiResolvedAt: timestamp("figi_resolved_at"),
  figiPipelineVersion: text("figi_pipeline_version"),                     // 42-A
  relatedDomains: jsonb("related_domains").$type<string[]>(),
  relatedDomainsManual: jsonb("related_domains_manual").$type<string[]>(),
  relatedDomainsPipelineVersion: text("related_domains_pipeline_version"), // 42-A
  // I55: FMP authoritative issuer cache (website + rich metadata)
  fmpSymbol: text("fmp_symbol"),
  fmpCompanyName: text("fmp_company_name"),
  fmpWebsite: text("fmp_website"),
  fmpDescription: text("fmp_description"),
  fmpCountry: text("fmp_country"),
  fmpIndustry: text("fmp_industry"),
  fmpSector: text("fmp_sector"),
  fmpResolvedAt: timestamp("fmp_resolved_at"),
  fmpPipelineVersion: text("fmp_pipeline_version"),
  analysisStatus: text("analysis_status").notNull().default("idle"), // idle | fetching | fetched | analyzing | completed | failed | partial (F3 abort-flush: scoring stopped by operator job-abort, only the measures scored before the abort were persisted)
  totalScore: real("total_score"),
  measuresMetCount: integer("measures_met_count"),
  measuresTotalCount: integer("measures_total_count"),
  summary: text("summary"),
  discoveryDiagnostics: jsonb("discovery_diagnostics"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index("companies_workspace_idx").on(table.workspaceId),
  statusIdx: index("companies_status_idx").on(table.workspaceId, table.analysisStatus),
  // Finding 1 fix: structurally prevent duplicate securities. One row per
  // (workspace, normalized ISIN). Partial so rows without an ISIN are unaffected.
  isinUniq: uniqueIndex("companies_ws_isin_uniq")
    .on(table.workspaceId, sql`upper(trim(${table.isin}))`)
    .where(sql`${table.isin} is not null and trim(${table.isin}) <> ''`),
}));

// ─── Company Lists (Workspace-Scoped) ──────────────────────────────────────

export const companyLists = pgTable("company_lists", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  name: text("name").notNull(),
  description: text("description"),
  isShared: boolean("is_shared").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index("lists_workspace_idx").on(table.workspaceId),
}));

export const companyListMembers = pgTable("company_list_members", {
  id: serial("id").primaryKey(),
  listId: integer("list_id").references(() => companyLists.id).notNull(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
}, (table) => ({
  uniqueListMember: uniqueIndex("unique_list_member").on(table.listId, table.companyId),
}));

// ─── Frameworks (Workspace-Scoped) ─────────────────────────────────────────

export const frameworks = pgTable("frameworks", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  name: text("name").notNull(),
  topicDescription: text("topic_description"),
  version: integer("version").notNull().default(1),
  // F1 (FRAMEWORK_LINEAGE_FREEZE). Stable lineage identity that persists across
  // /v2/import re-imports (which mint a new framework id each time). Set to the id
  // of the lineage ROOT framework; a re-import of the same lineage carries this
  // value forward so the frozen corpus can be keyed on it instead of the per-import
  // id. Nullable/additive: existing rows read NULL (treated as "no lineage" → the
  // freeze key falls back to the framework id, i.e. unchanged behaviour).
  frameworkLineageId: integer("framework_lineage_id"),
  isActive: boolean("is_active").notNull().default(false),
  isShared: boolean("is_shared").notNull().default(false),
  trustedSourceIds: jsonb("trusted_source_ids").$type<number[]>(),
  searchTemplates: jsonb("search_templates").$type<string[]>(),
  negativeKeywords: jsonb("negative_keywords").$type<string[]>(),
  negativeDomains: jsonb("negative_domains").$type<string[]>(),
  knownDisclosureUrls: jsonb("known_disclosure_urls").$type<string[]>(),
  // P2d: Framework-declared required document types and data patterns.
  // requiredDocTypes: human-readable labels of documents that constitute a valid corpus
  //   e.g. ["TCFD/Climate Report", "Sustainability Report"] for financed emissions
  // dataPatterns: regex patterns (as strings) that prove the topic was found in content
  //   e.g. ["scope\\s*[123]", "financed.?emission", "tonnes?.?co2"] for climate
  // These replace the hard-coded contentPatterns in pipeline.ts, making corpus validity
  // checks work for ANY framework without code changes.
  requiredDocTypes: jsonb("required_doc_types").$type<string[]>(),
  dataPatterns: jsonb("data_patterns").$type<string[]>(),
  // Instruction 21: Topic-tuned query templates stored as framework data (not hardcoded).
  // legacyQueryTemplates: proven-breadth queries with {company}, {currentYear}, {lastYear} placeholders
  // multiDocumentQueryTemplates: ancillary/policy/regulatory query classes
  legacyQueryTemplates: jsonb("legacy_query_templates").$type<string[]>(),
  multiDocumentQueryTemplates: jsonb("multi_document_query_templates").$type<string[]>(),
  // Instruction 31: Framework-declared authoritative registries and filing-type weights
  authoritativeRegistries: jsonb("authoritative_registries").$type<string[]>(),
  authoritativeFilingTypes: jsonb("authoritative_filing_types").$type<Array<{ pattern: string; weight: number }>>(),
  // B1: Framework-declared scoring examples and anti-inference rules
  scoringExamples: jsonb("scoring_examples").$type<string[]>(),
  antiInferenceRules: jsonb("anti_inference_rules").$type<string[]>(),
  // 41-C: Framework-specific withdrawal detection patterns
  withdrawalPatterns: jsonb("withdrawal_patterns").$type<{ queries: string[]; documentRegex: string[] }>(),
  // Fix F: per-framework document priority URL patterns (regex substrings). Promotes a
  // framework's highest-value dedicated disclosures (e.g. biodiversity/water/SDG reports)
  // into the top tier of the PDF-candidate recovery ordering, so they are attempted within
  // the bounded budget even when an issuer hosts many PDFs on one ESG subdomain.
  documentPriorityUrlPatterns: jsonb("document_priority_url_patterns").$type<string[]>(),
  // Sprint 10 v2 fields (PR #2). Optional / nullable. Analyzer reads if
  // present, else falls back to current I76 behaviour on the existing fields.
  builderVersion: text("builder_version").notNull().default("v1"),
  topicTerm: text("topic_term"),
  topicSynonyms: jsonb("topic_synonyms").$type<string[]>(),
  // Topic-derived scoring-analyst persona (first sentence of the scoring system
  // prompt). Generated+stored by the V2 builder from the framework's own topic so
  // the live scorer frames itself as an expert in THIS framework's domain instead
  // of a hardcoded one. Nullable: when absent the analyzer derives an equivalent
  // persona at runtime from topicTerm/topicDescription/name (buildScoringPersona),
  // so existing frameworks keep working. Topic/company-agnostic by construction.
  scoringPersona: text("scoring_persona"),
  // Approach 2 (corpus-recall): curated, DF-validated corpus-SELECTION query vocabulary.
  // Distinct from topicSynonyms (which is prompt-only): these 15-30 topic discriminators
  // (product/technique/artefact terms) are generated at framework creation, validated
  // against a reference DF gate, and fed — WEIGHTED above free-text tokens — into
  // summarizeDocuments' allQueryTerms so the corpus is selected by the framework's own
  // discriminative vocabulary rather than generic business/stop words. Additive/nullable;
  // defaults to [] so existing frameworks and the analyzer behave unchanged when absent.
  retrievalQueryTerms: jsonb("retrieval_query_terms").$type<string[]>().default([]),
  adjacentTopics: jsonb("adjacent_topics").$type<Array<{
    name: string;
    example_phrases?: string[];
    cooccurrence_possible?: boolean;
  }>>(),
  anchorFrameworks: jsonb("anchor_frameworks").$type<Array<{ name: string; source?: string }>>(),
  sensitivityPreference: text("sensitivity_preference").$type<"precision" | "recall" | "balanced">(),
  subAreaStructure: jsonb("sub_area_structure").$type<{
    type: "tcfd" | "custom";
    categories: string[];
    rationale?: string;
  }>(),
  pushbackRecord: jsonb("pushback_record").$type<Array<{
    question: string;
    user_response: string;
    resolved: boolean;
  }>>(),
  residualWarnings: jsonb("residual_warnings").$type<Array<{
    issue: string;
    severity: "low" | "medium" | "high";
    note?: string;
  }>>(),
  testDriveSummary: jsonb("test_drive_summary").$type<any>(),
  testDriveWarnings: jsonb("test_drive_warnings").$type<any[]>(),
  productionReady: boolean("production_ready").notNull().default(false),
  rulesActive: jsonb("rules_active").$type<Record<string, boolean>>(),
  // Generic per-framework scoring-capability map. A framework opts into individual
  // scoring behaviours (e.g. { physicalHazardTermRequired: true }) as DATA, so a
  // capability can run for ONE framework without being a global env on/off. Read at
  // scoring time by scoring-fix-flags.ts (frameworkScoringCapabilityEnabled). Each
  // capability still honours its global env override as a fallback. Nullable/additive:
  // existing rows read NULL → every capability resolves to env-only (unchanged).
  // Reusable by any future capability; no company/framework/measure name is encoded.
  scoringFlags: jsonb("scoring_flags").$type<Record<string, boolean>>(),
  intakeArtefact: jsonb("intake_artefact").$type<any>(),
  // Completeness validator report (Part B). Nullable/additive. Written at
  // finalisation (framework-builder /save) and by the retroactive audit
  // endpoint (/audit-completeness). Records, per required field, whether it was
  // present / deterministically derived / LLM-filled / justified-empty / MISSING,
  // so a framework can never again be finalised with silently-empty metadata.
  completenessReport: jsonb("completeness_report").$type<any>(),
  // Synonym-adjudication gate (Option 3). Nullable/additive. Records the
  // operator's per-term decisions (removed/kept) about suspect topicSynonyms so
  // the lexicon-hygiene advisory terminates instead of recurring: an adjudicated
  // term is never re-flagged, and a "removed" term is dropped from topicSynonyms.
  // Backward-compatible: existing rows read NULL and behave unchanged.
  synonymAdjudications: jsonb("synonym_adjudications").$type<any[]>(),
  // Report from the last synonym-adjudication gate run (flagged/resolved/
  // unresolved/removed). Nullable/additive; surfaced so the UI can show what
  // still needs deciding. Fail-loud but dismissible (never blocks finalisation).
  synonymGateReport: jsonb("synonym_gate_report").$type<any>(),
  // W1 (Frozen-corpus dev workflow). Nullable/additive. When set, records the
  // batch whose corpus snapshot (batch_corpus) this framework is "locked" to
  // during rubric iteration, so every scoring run replays the IDENTICAL corpus
  // and rubric edits show rubric effects with zero corpus noise. Shape:
  // { sourceBatchId, corpusHash, docCount, companyCount, frozenAt }.
  // Gated by FROZEN_CORPUS_DEV. Backward-compatible: existing rows read NULL.
  frozenCorpus: jsonb("frozen_corpus").$type<{
    sourceBatchId: number;
    corpusHash: string;
    docCount: number;
    companyCount: number;
    frozenAt: string;
  } | null>(),
  // W8 (Variance harness). Nullable/additive. The latest variance report for this
  // framework — per-measure flip rate, score stddev, corpus-size variance across K
  // repeated runs, and whether it is within acceptable thresholds. Consumed by the
  // W3 readiness gate (a framework's variance should be known + acceptable before
  // activation). Gated by VARIANCE_HARNESS. Existing rows read NULL.
  varianceReport: jsonb("variance_report").$type<any>(),
  // ── FW25 Track A — scoring-correctness config (all nullable/additive; absent ⇒
  // fail-open, i.e. the corresponding gate never fires). No company/measure name is
  // encoded in logic — these columns carry the DATA each generic gate reads. ──
  // FIX 1: tracks (lowercased tokens, e.g. ["physical_climate"]) for which the
  // physical-hazard + topic-term gates apply. A measure declares its own track via a
  // leading `TRACK <token>` in substantiveDefinition; the gate fires only when the
  // measure's track is in this list. NULL / [] ⇒ no measure is track-gated.
  requiredForTracks: jsonb("required_for_tracks").$type<string[]>(),
  // FIX 2: max documents per company in a run's corpus for this framework. NULL ⇒ no cap.
  perCompanyDocCap: integer("per_company_doc_cap"),
  // FIX 3: recency window in years for the final date gate. A positive verdict whose
  // cited sources are ALL dated outside the window is downgraded. NULL ⇒ no date gate.
  recencyWindowYears: integer("recency_window_years"),
  // FIX 4: domains that DO count as the target (subsidiaries). Either a flat string[]
  // (applies to every company) or a Record<companyName,string[]>. NULL ⇒ none.
  subsidiaryDomains: jsonb("subsidiary_domains").$type<string[] | Record<string, string[]>>(),
  // FIX 4: separately-listed entities NEVER attributed to the target (hard-reject even
  // on a name-mention). Flat string[] or Record<companyName,string[]>. NULL ⇒ off.
  // Entries may be plain names (legacy) OR rich descriptors { name, aliases, domains }
  // so a NAME→DOMAIN relationship can be declared (consumed by WS1 entity attribution).
  relatedListedCompanies: jsonb("related_listed_companies").$type<string[] | Record<string, string[]> | Array<{ name?: string; aliases?: string[]; domains?: string[] }> | Record<string, Array<{ name?: string; aliases?: string[]; domains?: string[] }>>>(),
  // WS1 (2026-11): bidirectional entity-relationship model. Parent/holding entities of
  // the target (FOREIGN — their disclosures are never the target's own evidence) and
  // the target's own subsidiaries (OWN — their disclosures ARE the target's). Both are
  // flat lists OR per-company maps, of plain names or { name, aliases, domains }
  // descriptors. NULL ⇒ undeclared ⇒ fail-open (gate inert), additive/backward-compatible.
  parentEntities: jsonb("parent_entities").$type<string[] | Record<string, string[]> | Array<{ name?: string; aliases?: string[]; domains?: string[] }> | Record<string, Array<{ name?: string; aliases?: string[]; domains?: string[] }>>>(),
  subsidiaryEntities: jsonb("subsidiary_entities").$type<string[] | Record<string, string[]> | Array<{ name?: string; aliases?: string[]; domains?: string[] }> | Record<string, Array<{ name?: string; aliases?: string[]; domains?: string[] }>>>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index("frameworks_workspace_idx").on(table.workspaceId),
}));

export const frameworkMeasures = pgTable("framework_measures", {
  id: serial("id").primaryKey(),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  measureId: text("measure_id").notNull(),
  category: text("category").notNull(),
  categoryNumber: integer("category_number").notNull(),
  title: text("title").notNull(),
  definition: text("definition"),
  scoringGuidance: text("scoring_guidance"),
  evidenceKeywords: jsonb("evidence_keywords").$type<string[]>(),
  // v3e (Section 3 + 5): per-measure declaration of which document/source TYPES
  // are REQUIRED to answer this measure (e.g. ["regulatory-filing"], ["proxy"],
  // ["annual-report"]). TOPIC-AGNOSTIC: the values are framework-authored source
  // categories, NOT topic keywords. When set and none of the required types are
  // present in the company's corpus, the measure is scored "Insufficient evidence"
  // (abstained) rather than a hard "No". Empty/null = no requirement (default).
  requiredSourceTypes: jsonb("required_source_types").$type<string[]>(),
  displayOrder: integer("display_order").notNull().default(0),
  // Sprint 10 v2 per-measure fields (PR #2). Optional / nullable. Analyzer
  // reads if present, else current I76 behaviour applies.
  primaryAssessmentTarget: text("primary_assessment_target"),
  substantiveDefinition: text("substantive_definition"),
  whatConstitutesEvidence: text("what_constitutes_evidence"),
  whatDoesNotConstituteEvidence: text("what_does_not_constitute_evidence"),
  fallbackYesCriterion: text("fallback_yes_criterion"),
  positiveExamples: jsonb("positive_examples").$type<string[]>(),
  negativeExamples: jsonb("negative_examples").$type<string[]>(),
  coverageWhitelist: jsonb("coverage_whitelist").$type<string[]>(),
  c1AchievementGuidance: jsonb("c1_achievement_guidance").$type<{
    yes_cases: string[];
    no_cases: string[];
    distinguishing_test: string;
  }>(),
  minQuoteContextChars: integer("min_quote_context_chars"),
  expectedYesRate: doublePrecision("expected_yes_rate"),
  // Issue 4 (the single ADD COLUMN across all builder-hardening fixes): captures
  // the base-rate reasoning behind an expected_yes_rate. Nullable & backward-
  // compatible — existing rows read null. REQUIRED (validated in C9) only when the
  // rate is extreme (<0.10 or >0.80), so an extreme calibration is reviewable and
  // regression-checkable instead of reading as unjustified.
  expectedYesRateJustification: text("expected_yes_rate_justification"),
  disclosureVehicles: jsonb("disclosure_vehicles").$type<string[]>(),
  r31ExceptionMetrics: boolean("r3_1_exception_metrics").notNull().default(false),
  r31ExceptionCoverage: boolean("r3_1_exception_coverage").notNull().default(false),
  // Sprint 10 (Feature 2): SOFT annotation flagging a measure that gave the same
  // verdict to every scored company (zero discriminating power). Set by an
  // accepted non-discriminating proposal so the measure is surfaced for
  // redefine/retire review. Non-destructive — the measure is never deleted or
  // disabled; this flag only marks it for attention. Default false.
  flaggedNonDiscriminating: boolean("flagged_non_discriminating").notNull().default(false),
  // Calibrated majority-vote sample count (k) for THIS measure, written by the
  // test-drive calibration from the measure's empirically-measured run-to-run
  // flip-proneness. NULL = not calibrated (runtime falls back to the global
  // default / track-gate). Generalised per framework/topic — no hardcoded
  // framework/track/measure names.
  verdictStabilityK: integer("verdict_stability_k"),
}, (table) => ({
  frameworkIdx: index("measures_framework_idx").on(table.frameworkId),
}));

// ─── Document Content (Deduplicated, Shared Across Companies) ────────────────

export const documentContent = pgTable("document_content", {
  id: serial("id").primaryKey(),
  urlHash: text("url_hash").notNull().unique(), // SHA-256 of normalized URL
  url: text("url").notNull(),
  content: text("content").notNull(),
  contentLength: integer("content_length").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─── Documents (Company-Level, Reusable Across Frameworks) ─────────────────

export const documents = pgTable("documents", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
  url: text("url").notNull(),
  title: text("title"),
  type: text("type").notNull().default("html"), // html | pdf | earnings_transcript
  gateVerdict: text("gate_verdict"), // accept | reject
  gateReason: text("gate_reason"),
  fetchStatus: text("fetch_status").notNull().default("pending"), // pending | ok | dead
  fetchFailures: integer("fetch_failures").notNull().default(0),
  contentId: integer("content_id").references(() => documentContent.id), // FK to deduplicated content
  content: text("content"), // DEPRECATED: kept for migration rollback safety, will be NULLed
  // Review fix 2.3: distinguish first-party (company's own disclosure) from
  // third-party (news, NGO commentary, aggregators). Passed to scorer so
  // commitment-type measures require first-party support.
  sourceType: text("source_type"), // "first_party" | "third_party" | null (legacy)
  failureReason: text("failure_reason"), // blocked_403 | not_found_404 | timeout | empty_after_render | paywall_401 | transient | null
  // Item 11e FIX3 (additive, nullable): raw HTTP status + a compact blocking
  // marker recorded on EVERY failed fetch, so download failures can be bucketed
  // (paywall / forbidden / not_found / rate_limited / server_error / timeout /
  // circuit_open / …) without inference. Never read by scoring — diagnostics only.
  // Written fail-open: the DB write tolerates these columns being absent at runtime.
  httpStatus: integer("http_status"),
  blockingMarker: text("blocking_marker"),
  // WP02/A1 (additive): extraction completeness of a successfully-fetched doc.
  // "complete" | "partial" | "empty" | null (legacy = completeness-unknown).
  // Never read by scoring/analyzer — research-state accounting only, so verdicts
  // and scores are unaffected. Distinguishes extracted_complete vs extracted_partial.
  extractionState: text("extraction_state"),
  // FMP transcript lane (§3.5): per-turn speaker attribution for an
  // earnings_transcript document, so any scored sentence is traceable to a named
  // executive. JSON shape: { kept, excludeReason?, turns:[{speaker,title,role,kept}],
  // rosterSize, totalTurnCount, executiveTurnCount }. Null for all non-transcript
  // documents. Additive/nullable — never read by scoring, audit-only.
  transcriptAttribution: jsonb("transcript_attribution"),
  fetchedAt: timestamp("fetched_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  companyIdx: index("documents_company_idx").on(table.companyId),
  companyUrlIdx: uniqueIndex("documents_company_url_idx").on(table.companyId, table.url),
}));

// ─── Measure Scores (Framework-Specific Results) ───────────────────────────

export const measureScores = pgTable("measure_scores", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  measureId: text("measure_id").notNull(),
  category: text("category").notNull(),
  categoryNumber: integer("category_number").notNull(),
  title: text("title").notNull(),
  definition: text("definition"),
  score: real("score").notNull().default(0),
  coverage: text("coverage"),
  confidence: text("confidence").notNull().default("Low"),
  evidenceSummary: text("evidence_summary"),
  quotes: jsonb("quotes").$type<Array<{ text: string; source: string; sourceUrl?: string; page?: number }>>(),
  verdict: text("verdict").notNull().default("No"), // Yes | No | Partial | Insufficient evidence | Scoring error
  verdictNuance: text("verdict_nuance"),
  // v3e (Section 3): true when the measure could not be answered because a
  // REQUIRED source type was absent from the corpus. Abstained measures contribute
  // 0 to the numerator AND are excluded from the answered-measures denominator.
  abstained: boolean("abstained").notNull().default(false),
  // v3e (Section 4): SHA1 of the sorted evidence-chunk identifiers that produced
  // this verdict, enabling identical-evidence verdict caching and drift logging.
  evidenceFingerprint: text("evidence_fingerprint"),
  // Methodology versioning (review fix 3.2/4.1): enables cross-batch comparability,
  // model-mix detection, and prompt-drift tracking.
  modelId: text("model_id"),              // e.g. "deepseek-chat", "gpt-4o-mini"
  promptHash: text("prompt_hash"),         // SHA-256 of the scoring prompt template
  pipelineVersion: text("pipeline_version"), // git SHA or semantic version tag
  // Change C/D: deterministic rationale↔score consistency flags. These NEVER
  // alter the score/verdict — they route a cell to DESIGN-TIME re-adjudication
  // when the natural-language rationale disagrees with the numeric score.
  rationaleScoreInconsistent: boolean("rationale_score_inconsistent").notNull().default(false),
  inconsistencyReason: text("inconsistency_reason"),
  needsReadjudication: boolean("needs_readjudication").notNull().default(false),
  // WS-B (P1 per-decision traceability): the complete, immutable record proving
  // WHAT governed this decision — run/analysis ID, immutable framework hash +
  // id/version, canonical rule id/version/provenance/sourceField, selected clauses,
  // fallback-activation reason, the evidence passage bound to the decision, and the
  // three-valued validation status. Additive JSONB sidecar; see
  // server/lib/framework-v2/reliability/decision-trace.ts (DecisionTrace).
  decisionTrace: jsonb("decision_trace"),
  // DIAGNOSTIC-ONLY score-write provenance (batch-1255 §6.2): which job attempt
  // (worker-minted UUID per claim) and batch wrote this row. Nullable, no
  // constraint/index, never read by scoring/selection logic.
  attemptId: uuid("attempt_id"),
  batchId: integer("batch_id"),
  displayOrder: integer("display_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  companyFrameworkIdx: index("scores_company_framework_idx").on(table.companyId, table.frameworkId),
}));

// ─── Reliability Runs, Provenance, and Gate Reports ─────────────────────────

export const reliabilityRuns = pgTable("reliability_runs", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  testCycleId: text("test_cycle_id").notNull(),
  runKey: text("run_key").notNull().unique(),
  commitSha: text("commit_sha").notNull(),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  listId: integer("list_id").references(() => companyLists.id),
  batteryLabel: text("battery_label").notNull(),
  deploymentFingerprint: jsonb("deployment_fingerprint").$type<{
    sourceSha: string;
    liveAppSha: string;
    liveWorkerSha: string;
    tsCount: number;
    executableGeneralisationCount: number;
  }>().notNull(),
  lifecycleState: text("lifecycle_state").notNull().default("created"),
  acceptanceState: text("acceptance_state").notNull().default("pending"),
  diagnosticRun: boolean("diagnostic_run").notNull().default(false),
  artifactId: text("artifact_id"),
  rejectionReason: text("rejection_reason"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  startedAt: timestamp("started_at"),
  lastHeartbeatAt: timestamp("last_heartbeat_at"),
  lastProgressAt: timestamp("last_progress_at"),
  terminalAt: timestamp("terminal_at"),
}, (table) => ({
  runKeyIdx: uniqueIndex("reliability_runs_run_key_idx").on(table.runKey),
  cycleIdx: index("reliability_runs_cycle_idx").on(table.workspaceId, table.testCycleId),
  lifecycleIdx: index("reliability_runs_lifecycle_idx").on(table.workspaceId, table.lifecycleState),
}));

export const reliabilityStatusTraces = pgTable("reliability_status_traces", {
  id: serial("id").primaryKey(),
  runId: integer("run_id").references(() => reliabilityRuns.id).notNull(),
  batchId: integer("batch_id").references(() => batchRuns.id),
  polledAt: timestamp("polled_at").defaultNow().notNull(),
  total: integer("total").notNull().default(0),
  completed: integer("completed").notNull().default(0),
  active: integer("active").notNull().default(0),
  pending: integer("pending").notNull().default(0),
  failed: integer("failed").notNull().default(0),
  oldestActiveJobAgeMs: integer("oldest_active_job_age_ms"),
  lastProgressAt: timestamp("last_progress_at"),
  classification: text("classification").notNull().default("active"),
  jobProgress: jsonb("job_progress"),
}, (table) => ({
  runPollIdx: index("reliability_status_traces_run_poll_idx").on(table.runId, table.polledAt),
}));

export const reliabilityAuditEvents = pgTable("reliability_audit_events", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  runId: integer("run_id").references(() => reliabilityRuns.id),
  batchId: integer("batch_id").references(() => batchRuns.id),
  artifactId: text("artifact_id"),
  eventType: text("event_type").notNull(),
  fromState: text("from_state"),
  toState: text("to_state"),
  reason: text("reason").notNull(),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  workspaceEventIdx: index("reliability_audit_workspace_event_idx").on(table.workspaceId, table.eventType),
  runEventIdx: index("reliability_audit_run_event_idx").on(table.runId, table.createdAt),
}));

export const gateReports = pgTable("gate_reports", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  testCycleId: text("test_cycle_id").notNull(),
  deploymentFingerprint: jsonb("deployment_fingerprint").notNull(),
  sourceRunKeys: jsonb("source_run_keys").$type<string[]>().notNull(),
  reportData: jsonb("report_data").notNull(),
  reportMarkdown: text("report_markdown").notNull(),
  schemaVersion: text("schema_version").notNull().default("1"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  cycleIdx: uniqueIndex("gate_reports_cycle_idx").on(table.workspaceId, table.testCycleId),
}));

// ─── Batch Runs (Workspace-Scoped) ─────────────────────────────────────────

export const batchRuns = pgTable("batch_runs", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  reliabilityRunId: integer("reliability_run_id").references(() => reliabilityRuns.id),
  runKey: text("run_key"),
  testCycleId: text("test_cycle_id"),
  batteryLabel: text("battery_label"),
  deploymentFingerprint: jsonb("deployment_fingerprint"),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  listId: integer("list_id").references(() => companyLists.id),
  status: text("status").notNull().default("running"), // running | completed | cancelled
  totalJobs: integer("total_jobs").notNull().default(0),
  completedJobs: integer("completed_jobs").notNull().default(0),
  failedJobs: integer("failed_jobs").notNull().default(0),
  offPeakOnly: boolean("off_peak_only").notNull().default(false),
  scoreOnly: boolean("score_only").notNull().default(false),
  // Corpus replay provenance: when set, this batch replays the corpus from sourceBatchId
  sourceBatchId: integer("source_batch_id"),
  corpusReplayProvenance: jsonb("corpus_replay_provenance").$type<{
    sourceRunKey: string;
    sourceBatchId: number;
    sourceCorpusFingerprint: string;
  }>(),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
  lastHeartbeatAt: timestamp("last_heartbeat_at"),
  lastProgressAt: timestamp("last_progress_at"),
  terminalAt: timestamp("terminal_at"),
  acceptanceState: text("acceptance_state").notNull().default("pending"),
  artifactId: text("artifact_id"),
  rejectionReason: text("rejection_reason"),
}, (table) => ({
  workspaceIdx: index("batch_workspace_idx").on(table.workspaceId),
  statusIdx: index("batch_status_idx").on(table.status),
}));

// ─── Analysis Jobs (Queue) ─────────────────────────────────────────────────

export const analysisJobs = pgTable("analysis_jobs", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  batchId: integer("batch_id").references(() => batchRuns.id).notNull(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
  companyName: text("company_name").notNull(),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  status: text("status").notNull().default("pending"), // pending | claimed | completed | failed
  workerId: text("worker_id"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  claimedAt: timestamp("claimed_at"),
  completedAt: timestamp("completed_at"),
  lastProgressAt: timestamp("last_progress_at").defaultNow().notNull(),
  progressDetail: jsonb("progress_detail"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  statusIdx: index("jobs_status_idx").on(table.status),
  batchIdx: index("jobs_batch_idx").on(table.batchId),
  workspaceIdx: index("jobs_workspace_idx").on(table.workspaceId),
  batchCompanyIdx: uniqueIndex("analysis_jobs_batch_company_idx").on(table.batchId, table.companyId),
}));

// ─── Summary Cache ─────────────────────────────────────────────────────────

export const summaryCache = pgTable("summary_cache", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
  documentHash: text("document_hash").notNull(),
  summary: text("summary").notNull(),
  summarizerModel: text("summarizer_model"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  companyHashIdx: uniqueIndex("summary_company_hash_idx").on(table.companyId, table.documentHash),
}));

// ─── Terminology Cache ─────────────────────────────────────────────────────

export const terminologyCache = pgTable("terminology_cache", {
  id: serial("id").primaryKey(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  terms: jsonb("terms").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  companyFrameworkIdx: uniqueIndex("terminology_company_framework_idx").on(table.companyId, table.frameworkId),
}));

// ─── Trusted Sources (Workspace-Scoped) ────────────────────────────────────

export const trustedSources = pgTable("trusted_sources", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  name: text("name").notNull(),
  domain: text("domain").notNull(),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index("trusted_workspace_idx").on(table.workspaceId),
}));

// ─── Excluded Sources (Workspace-Scoped) ─────────────────────────────────

export const excludedSources = pgTable("excluded_sources", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  domain: text("domain").notNull(),
  reason: text("reason"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index("excluded_workspace_idx").on(table.workspaceId),
}));

// ─── Platform Sources (Global — shared multi-tenant hosts) ─────────────────
// Hosts that serve documents for MANY different companies (shared
// investor-relations CDNs, blogs, aggregators). A document on one of these
// hosts is ALWAYS issuer-verified by the LLM, even if it would otherwise
// match a company's own verified domain (closes the fast-path bypass).
// `autoDetected` marks entries added by the >=3-companies heuristic.

export const platformSources = pgTable("platform_sources", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id),
  domain: text("domain").notNull(),
  reason: text("reason"),
  autoDetected: boolean("auto_detected").notNull().default(false),
  companyCount: integer("company_count"),
  isActive: boolean("is_active").notNull().default(true),
  // When true, this domain has been deliberately removed and must NOT be
  // re-added by the >=3-companies auto-detection, even if it keeps qualifying.
  suppressed: boolean("suppressed").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  domainIdx: uniqueIndex("platform_domain_idx").on(table.domain),
}));

// ─── Workspace Settings ────────────────────────────────────────────────────
// Per-workspace key/value store. Known feature-flag keys (all values stored
// as text; treat missing/other values as "false"):
//   - scoring_cascade   "true" | "false"  (I80 — DeepSeek/GLM/arbiter cascade)
//   - cascade_v2        "true" | "false"  (PR 2 — Mistral arbiter + downgrade
//                                          suppression when cascade fires)
//   - cascade_arbiter   provider name     (explicit override; when unset and
//                                          cascade_v2=true defaults to
//                                          mistral-arbiter, else claude-arbiter)
//   - retrieval_v2      "true" | "false"  (PR 1 · Change 1a — latest-primary-
//                                          disclosure verification + targeted
//                                          follow-up queries)
//   - auto_reretrieval  "true" | "false"  (PR 1 · Change 4 — auto re-retrieval
//                                          on Low-confidence cells; requires
//                                          retrieval_v2="true")

export const workspaceSettings = pgTable("workspace_settings", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  key: text("key").notNull(),
  value: text("value").notNull(),
}, (table) => ({
  workspaceKeyIdx: uniqueIndex("settings_workspace_key_idx").on(table.workspaceId, table.key),
}));

// ─── Domain Policies (Workspace-Scoped, framework-agnostic) ─────────────────
// Human-in-the-loop overrides for the provenance classifier. Andy reviews
// registrable domains (eTLD+1) that surfaced in the third_party corpus and
// marks each one:
//   - 'primary'      → ELIGIBLE like a recognised IR/regulator host, BUT the
//                      existing three-tier identity check in provenance.ts MUST
//                      still run and pass before a doc on that domain is treated
//                      as issuer. NEVER an unconditional promotion.
//   - 'third_party'  → permanently silence an aggregator (default behaviour,
//                      made explicit).
// The DEFAULT for an absent domain is third_party, so an empty table produces
// ZERO behaviour change versus pre-feature. Decisions apply across ALL
// frameworks (no framework_id anywhere). `scope` is kept for forward-compat but
// the only value ever written is 'issuer_if_identity' — there is deliberately
// no 'always_primary' scope.
export const domainPolicies = pgTable("domain_policies", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  registrableDomain: text("registrable_domain").notNull(), // normalised eTLD+1, lowercase
  decision: text("decision").notNull(), // 'primary' | 'third_party'
  scope: text("scope").notNull().default("issuer_if_identity"),
  note: text("note"),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
}, (table) => ({
  workspaceDomainIdx: uniqueIndex("domain_policies_workspace_domain_idx").on(table.workspaceId, table.registrableDomain),
}));

// ─── Processing Errors (for diagnostics) ───────────────────────────────────

export const processingErrors = pgTable("processing_errors", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id),
  companyId: integer("company_id"),
  companyName: text("company_name"),
  stage: text("stage"),
  error: text("error"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ─── Analysis Results Snapshots ────────────────────────────────────────────

export const analysisResults = pgTable("analysis_results", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  batchId: integer("batch_id").references(() => batchRuns.id).notNull(),
  runId: integer("run_id").references(() => reliabilityRuns.id),
  runKey: text("run_key"),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  frameworkName: text("framework_name").notNull(),
  listName: text("list_name"),
  resultsData: jsonb("results_data").notNull(),
  companiesCount: integer("companies_count").notNull(),
  averageScore: integer("average_score"),
  shareToken: text("share_token"),
  isPublic: boolean("is_public").notNull().default(false),
  shareExpiresAt: timestamp("share_expires_at"),
  deploymentFingerprint: jsonb("deployment_fingerprint"),
  acceptanceState: text("acceptance_state").notNull().default("pending"),
  acceptedAt: timestamp("accepted_at"),
  rejectionReason: text("rejection_reason"),
  immutableSnapshot: boolean("immutable_snapshot").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index("results_workspace_idx").on(table.workspaceId),
  uniqueRunIdx: uniqueIndex("analysis_results_workspace_run_idx").on(table.workspaceId, table.runKey).where(sql`${table.runKey} IS NOT NULL`),
}));

// Postgres BYTEA mapped to a Node Buffer (drizzle has no built-in bytea column).
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// Per-company detail rows for an analysis_results snapshot. Each row holds the
// gzipped full per-company result object. The parent results_data jsonb column
// holds only a slim per-company summary. See server/db.ts for the authoritative
// DDL (migration-on-boot); this definition is kept for schema consistency. The
// write/read path uses raw SQL via the pool for the BYTEA + gzip handling.
export const analysisResultCompanies = pgTable("analysis_result_companies", {
  id: serial("id").primaryKey(),
  resultId: integer("result_id").references(() => analysisResults.id, { onDelete: "cascade" }).notNull(),
  companyId: integer("company_id"),
  seq: integer("seq"),
  detailGz: bytea("detail_gz").notNull(),
}, (table) => ({
  resultIdx: index("idx_arc_result_id").on(table.resultId),
}));

// ─── Score Anomalies (Expected-Score Outlier Detection) ─────────────────────

export const scoreAnomalies = pgTable("score_anomalies", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id).notNull(),
  batchId: integer("batch_id").references(() => batchRuns.id).notNull(),
  frameworkId: integer("framework_id").references(() => frameworks.id).notNull(),
  companyId: integer("company_id").references(() => companies.id).notNull(),
  companyName: text("company_name").notNull(),
  sector: text("sector"),
  country: text("country"),
  actualScore: real("actual_score").notNull(),
  expectedScore: real("expected_score").notNull(),
  residual: real("residual").notNull(), // actual - expected (positive = over, negative = under)
  peerGroupSize: integer("peer_group_size").notNull(),
  peerGroupMedian: real("peer_group_median").notNull(),
  reason: text("reason").notNull(), // human-readable explanation
  status: text("status").notNull().default("pending"), // pending | reviewed | re_examined | dismissed
  createdAt: timestamp("created_at").defaultNow().notNull(),
  reviewedAt: timestamp("reviewed_at"),
}, (table) => ({
  workspaceIdx: index("anomalies_workspace_idx").on(table.workspaceId),
  batchIdx: index("anomalies_batch_idx").on(table.batchId),
  statusIdx: index("anomalies_status_idx").on(table.workspaceId, table.status),
}));

// ─── Type Exports ──────────────────────────────────────────────────────────

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;
export type Workspace = typeof workspaces.$inferSelect;
export type InsertWorkspace = typeof workspaces.$inferInsert;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type Company = typeof companies.$inferSelect;
export type InsertCompany = typeof companies.$inferInsert;
export type CompanyList = typeof companyLists.$inferSelect;
export type Framework = typeof frameworks.$inferSelect;
export type InsertFramework = typeof frameworks.$inferInsert;
export type FrameworkMeasure = typeof frameworkMeasures.$inferSelect;
export type InsertFrameworkMeasure = typeof frameworkMeasures.$inferInsert;
export type DocumentContent = typeof documentContent.$inferSelect;
export type InsertDocumentContent = typeof documentContent.$inferInsert;
export type Document = typeof documents.$inferSelect;
export type MeasureScore = typeof measureScores.$inferSelect;
export type ReliabilityRun = typeof reliabilityRuns.$inferSelect;
export type ReliabilityStatusTrace = typeof reliabilityStatusTraces.$inferSelect;
export type ReliabilityAuditEvent = typeof reliabilityAuditEvents.$inferSelect;
export type GateReport = typeof gateReports.$inferSelect;
export type BatchRun = typeof batchRuns.$inferSelect;
export type AnalysisJob = typeof analysisJobs.$inferSelect;
export type TrustedSource = typeof trustedSources.$inferSelect;
export type WorkspaceSetting = typeof workspaceSettings.$inferSelect;
export type AnalysisResultSnapshot = typeof analysisResults.$inferSelect;
export type AnalysisResultCompany = typeof analysisResultCompanies.$inferSelect;
export type InsertAnalysisResultCompany = typeof analysisResultCompanies.$inferInsert;
export type ExcludedSource = typeof excludedSources.$inferSelect;
export type PlatformSource = typeof platformSources.$inferSelect;
export type ScoreAnomaly = typeof scoreAnomalies.$inferSelect;
export type InsertScoreAnomaly = typeof scoreAnomalies.$inferInsert;

// Corpus replay provenance type
export type CorpusReplayProvenance = {
  sourceRunKey: string;
  sourceBatchId: number;
  sourceCorpusFingerprint: string;
};

// ─── Discovery diagnostics ────────────────────────────────────────────────
// Per-run, per-company discovery provenance + per-URL fetch outcome. Makes a
// collapsed fetch stage visible (many discovered, few fetched_ok, many failed)
// instead of a silent empty corpus. Written best-effort behind the default-on
// PERSIST_DISCOVERY_DIAGNOSTICS flag (see server/lib/discovery-diagnostics.ts).
// company_id / batch_id / job_id / framework_id are plain integers (no FKs) so a
// diagnostics insert never fails on a cleaned referenced row and never blocks
// those rows from being deleted. See migration 20261201_discovery_diagnostics.ts.
export const discoveryDiagnostics = pgTable("discovery_diagnostics", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id"),
  jobId: integer("job_id"),
  companyId: integer("company_id").notNull(),
  frameworkId: integer("framework_id"),
  runTag: text("run_tag"),
  urlsDiscovered: integer("urls_discovered").notNull().default(0),
  urlsFetchedOk: integer("urls_fetched_ok").notNull().default(0),
  urlsFailed: integer("urls_failed").notNull().default(0),
  // Array of { url, title, type, gateVerdict, outcome, failureReason, httpStatus }.
  candidates: jsonb("candidates").notNull().default(sql`'[]'::jsonb`),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  batchIdx: index("idx_discovery_diagnostics_batch").on(table.batchId, table.companyId),
  companyIdx: index("idx_discovery_diagnostics_company").on(table.companyId, table.createdAt),
}));
