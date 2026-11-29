# ScoringProfile — Setting Inventory (P1.3)

**Auto-derived from the real source tree** by `ci/gen-profile-registry.py`
(→ `server/lib/scoring-profile/registry.generated.ts`). Do not hand-edit the
tables; re-run the generator and commit the regenerated file. CI fails if this
registry is stale (see `.github/workflows/ci.yml`).

This inventory lists **every scoring/retrieval setting the pipeline reads today**:
each setting's name, where it is read, its type, its default, and its override
precedence (per-workspace override vs env var vs hardcoded default). The
ScoringProfile loader (`server/lib/scoring-profile/`) resolves all of them once at
job start into a typed, immutable, hashed profile; the `v3-current` profile is
proven field-by-field equal to this legacy resolution by
`server/lib/scoring-profile/equivalence.test.ts` (the hard merge gate).

## Count reconciliation (assumption — flagged)

The plan cites **~413** variables (process.env + per-workspace overrides). An
exhaustive scan of `server/` + `shared/` (excluding tests/fixtures) finds:

| Class | Count | What it is | How equivalence is proven |
|---|---|---|---|
| `core-ws` | 27 | Per-workspace settings resolved in `analyzer.resolveAnalysisSettings` (`workspace_settings` → env → default) | Cross-checked against the **real** `resolveAnalysisSettings` (Tier 1) |
| `core-sff` | 94 | `process.env` flags read via the typed helpers in `scoring-fix-flags.ts` | Cross-checked against the **real** exported accessor at defaults + raw contract (Tier 2) |
| `tail` | 390 | Every other `process.env.*` read across the scoring/retrieval/pipeline paths | Cross-checked against an **independent** env-contract reference across a value matrix (Tier 3) |
| **Total** | **511** | | Loader covers **100%**; see equivalence test |

**Assumption:** the plan's "~413" is approximate. The loader + equivalence harness
cover a **superset** (511 entries), so the gate is *stricter* than the
plan requires — no scoring/retrieval env read is left uncovered. The number is a
count of distinct reads harvested from the code, not a figure taken on faith; it
will move if reads are added/removed (the generator is deterministic and the CI
staleness check enforces regeneration).

**Precedence semantics** (encoded per-setting in the `type` column, resolved by
`resolveSetting` in `registry.ts`):

- `bool-eq-true` → `ws === "true"` (default OFF) · `bool-ne-false` → `ws !== "false"` (default ON)
- `tri-default-on` → ws `"false"`→off, `"true"`→on, else `env ?? "1" !== "0"`
- `int-parse` / `int-parse-max0` / `int-parse-max1-3` → `parseInt` with the shown floor
- `str-or` (ws||d) · `str-or3` (ws||env||d) · `str-nullish3` (ws??env??d) · `arbiter-special`
- `sff-bool-on` / `sff-bool-off` / `sff-int` / `sff-float` → the `scoring-fix-flags.ts` helper contract
- `int` / `float` / `str` / `str-raw` / `bool-eq` / `bool-ne` → long-tail env-only contract

## Virtual switch-group fields (ScoringProfile-only, introduced by `v3-2`)

These are **new** fields the profile adds (not plain env mirrors). For `v3-current`
each takes its legacy / pre-fix value, so deploying the profile is inert; `v3-2`
pins the fixed value. Defined in `profiles.ts`.

| Field | v3-current (legacy) | v3-2 (fix) | Plan item |
|---|---|---|---|
| `selfConsistencyPasses` | `max(1, SCORING_SELF_CONSISTENCY||3)` | `3` (explicit, no env mutation) | P2.1 |
| `retryBudgetPerStage` | `SCORING_PROVIDER_RETRIES||4` | `3` (bounded) | P2.3 |
| `reasoningEffort` | `"default"` | `"low"` | P0.6 |
| `scoringArbiterOutputMaxTokens` | `0` (no distinct cap) | `2000` | P0.6 |
| `glmThinkingDisabled` | `GLM_THINKING==="disabled"` | `true` | P0.6 |
| `abortOnTimeout` | `false` | `true` | P2.4 |
| `resumableRetry` | `false` | `true` | P2.5 |

---

## Tier 1 — core-ws (per-workspace settings)

| Setting | Env var | Workspace key | Type | Default | Precedence | Read at | Real fn |
|---|---|---|---|---|---|---|---|
| `ensembleScoring` | — | `ensemble_scoring` | `bool-eq-true` | `false` | ws=="true" | `analyzer.resolveAnalysisSettings` | — |
| `ensembleIterations` | — | `ensemble_iterations` | `int-parse` | `3` | parseInt(ws\|\|'3') | `analyzer.resolveAnalysisSettings` | — |
| `pipelineLlm1` | — | `pipeline_llm_1` | `str-or` | `"deepseek"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `pipelineLlm2` | — | `pipeline_llm_2` | `str-or` | `"claude"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `pipelineLlm3` | — | `pipeline_llm_3` | `str-or` | `"openrouter"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `scoringProvider` | — | `scoring_provider` | `str-or` | `"deepseek"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `useBm25Retrieval` | — | `use_bm25_retrieval` | `bool-ne-false` | `true` | ws!=='false' | `analyzer.resolveAnalysisSettings` | — |
| `bm25SkipSummarizationBelowChars` | — | `bm25_skip_summarization_below_chars` | `int-parse` | `600000` | parseInt(ws\|\|'600000') | `analyzer.resolveAnalysisSettings` | — |
| `terminologyDiscoveryEnabled` | — | `terminology_discovery_enabled` | `bool-ne-false` | `true` | ws!=='false' | `analyzer.resolveAnalysisSettings` | — |
| `twoPromptExtractionEnabled` | — | `two_prompt_extraction_enabled` | `bool-eq-true` | `false` | ws==='true' | `analyzer.resolveAnalysisSettings` | — |
| `crossVerifyEnabled` | — | `cross_verify_enabled` | `bool-eq-true` | `false` | ws==='true' | `analyzer.resolveAnalysisSettings` | — |
| `scoringMode` | — | `scoring_mode` | `str-or` | `"binary"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `lowConfidenceHandling` | — | `low_confidence_handling` | `str-or` | `"downgrade"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `scoringCascade` | `SCORING_CASCADE` | `scoring_cascade` | `tri-default-on` | `true` | ws false->off; env!=0 or ws true | `analyzer.resolveAnalysisSettings` | — |
| `cascadePrimary` | — | `cascade_primary` | `str-or` | `"deepseek"` | ws\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `cascadeSecondary` | `CASCADE_SECONDARY` | `cascade_secondary` | `str-or3` | `"glm-4.6-zai"` | ws\|\|env\|\|default | `analyzer.resolveAnalysisSettings` | — |
| `cascadePrimaryFallback` | `CASCADE_PRIMARY_FALLBACK` | `cascade_primary_fallback` | `str-nullish3` | `"openrouter"` | ws??env??default | `analyzer.resolveAnalysisSettings` | — |
| `cascadeSecondaryFallback` | `CASCADE_SECONDARY_FALLBACK` | `cascade_secondary_fallback` | `str-nullish3` | `"glm-4.6"` | ws??env??default | `analyzer.resolveAnalysisSettings` | — |
| `cascadeArbiterFallback` | `CASCADE_ARBITER_FALLBACK` | `cascade_arbiter_fallback` | `str-nullish3` | `"openrouter"` | ws??env??default | `analyzer.resolveAnalysisSettings` | — |
| `cascadeStageTimeoutMs` | `CASCADE_STAGE_TIMEOUT_MS` | — | `int-parse-max0` | `180000` | max(0,parseInt(env\|\|'180000')) | `analyzer.resolveAnalysisSettings` | — |
| `cascadeV2` | `CASCADE_V2` | `cascade_v2` | `tri-default-on` | `true` | ws false->off; ws true->on; env!=0 | `analyzer.resolveAnalysisSettings` | — |
| `cascadeArbiter` | — | `cascade_arbiter` | `arbiter-special` | `"gpt5-arbiter"` | ws\|\|(cascadeV2?gpt5-arbiter:claude-arbiter) | `analyzer.resolveAnalysisSettings` | — |
| `retrievalV2` | `RETRIEVAL_V2` | `retrieval_v2` | `tri-default-on` | `true` | ws false->off; ws true->on; env!=0 | `analyzer.resolveAnalysisSettings` | — |
| `autoReretrieval` | `AUTO_RERETRIEVAL` | `auto_reretrieval` | `tri-default-on` | `true` | ws false->off; ws true->on; env!=0 | `analyzer.resolveAnalysisSettings` | — |
| `verdictCacheEnabled` | `VERDICT_CACHE_ENABLED` | `verdict_cache_enabled` | `tri-default-on` | `true` | ws false->off; ws true->on; env!=0 | `analyzer.resolveAnalysisSettings` | — |
| `scoringMaxTokens` | `SCORING_MAX_TOKENS` | `scoring_max_tokens` | `int-parse-max1-3` | `6000` | max(1,parseInt(ws\|\|env\|\|'6000')) | `analyzer.resolveAnalysisSettings` | — |
| `scoringMaxTokensBoost` | `SCORING_MAX_TOKENS_BOOST` | `scoring_max_tokens_boost` | `int-parse-max1-3` | `12000` | max(1,parseInt(ws\|\|env\|\|'12000')) | `analyzer.resolveAnalysisSettings` | — |

---

## Tier 2 — core-sff (scoring-fix-flags.ts env flags)

| Setting | Env var | Workspace key | Type | Default | Precedence | Read at | Real fn |
|---|---|---|---|---|---|---|---|
| `ADMISSION_COMPETITOR_DOMINANCE` | `ADMISSION_COMPETITOR_DOMINANCE` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p2CompetitorDominanceAdmissionEnabled()` |
| `ADMISSION_COMPETITOR_DOMINANCE_MIN_RATIO` | `ADMISSION_COMPETITOR_DOMINANCE_MIN_RATIO` | — | `sff-float` | `4.0` | env-only (envFloat) | `scoring-fix-flags.ts` | `p2CompetitorDominanceMinRatio()` |
| `ADMISSION_GATE_PROTOTYPE` | `ADMISSION_GATE_PROTOTYPE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `fAdmissionGatePrototypeEnabled()` |
| `APPLICABILITY_RULES_EXECUTED` | `APPLICABILITY_RULES_EXECUTED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `applicabilityRulesExecuted()` |
| `ATTRIBUTION_FAIL_OPEN_WHEN_NO_TRUSTED_DATA` | `ATTRIBUTION_FAIL_OPEN_WHEN_NO_TRUSTED_DATA` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `attributionFailOpenWhenNoTrustedDataEnabled()` |
| `ATTRIBUTION_FILING_PROVENANCE` | `ATTRIBUTION_FILING_PROVENANCE` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc4FilingProvenanceEnabled()` |
| `ATTRIBUTION_MANUAL_DOMAINS_AT_GATE` | `ATTRIBUTION_MANUAL_DOMAINS_AT_GATE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `attributionManualDomainsAtGateEnabled()` |
| `ATTRIBUTION_OWNDOC_BEFORE_SUBSIDIARY` | `ATTRIBUTION_OWNDOC_BEFORE_SUBSIDIARY` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p2OwnDocBeforeSubsidiaryEnabled()` |
| `ATTRIBUTION_RC5_ENTITY_LIST_SCOPED` | `ATTRIBUTION_RC5_ENTITY_LIST_SCOPED` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p2Rc5EntityListScopedEnabled()` |
| `ATTRIBUTION_SUBSIDIARY_DISAMBIGUATION` | `ATTRIBUTION_SUBSIDIARY_DISAMBIGUATION` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc5SubsidiaryDisambiguationEnabled()` |
| `ATTRIBUTION_THIRD_PARTY_HOST_GATE` | `ATTRIBUTION_THIRD_PARTY_HOST_GATE` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p2ThirdPartyHostAttributionGateEnabled()` |
| `ATTRIBUTION_TRUSTED_SOURCE_RESOLVE` | `ATTRIBUTION_TRUSTED_SOURCE_RESOLVE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `attributionTrustedSourceResolveEnabled()` |
| `AUTO_SNAPSHOT_FRESH_RUNS` | `AUTO_SNAPSHOT_FRESH_RUNS` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `autoSnapshotFreshRunsEnabled()` |
| `CHECKLIST_CONTENT_FETCH_CHARS` | `CHECKLIST_CONTENT_FETCH_CHARS` | — | `sff-int` | `500000` | env-only (envInt) | `scoring-fix-flags.ts` | `rc1ChecklistContentFetchChars()` |
| `CHECKLIST_CONTENT_MAP_FALLBACK` | `CHECKLIST_CONTENT_MAP_FALLBACK` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `r1ChecklistContentFallbackEnabled()` |
| `CHECKLIST_EMBEDDING_CONTENT_CHECK` | `CHECKLIST_EMBEDDING_CONTENT_CHECK` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc1EmbeddingContentCheckEnabled()` |
| `CHECKLIST_SOURCE_TYPE_CLASSIFY` | `CHECKLIST_SOURCE_TYPE_CLASSIFY` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `checklistSourceTypeClassifyEnabled()` |
| `CHUNKING_DETERMINISTIC` | `CHUNKING_DETERMINISTIC` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `chunkingDeterministicEnabled()` |
| `COMPLETENESS_MANDATORY_RESEARCH` | `COMPLETENESS_MANDATORY_RESEARCH` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `gMandatoryCompletenessResearchEnabled()` |
| `COMPLETENESS_MANDATORY_RESEARCH_CONCURRENCY` | `COMPLETENESS_MANDATORY_RESEARCH_CONCURRENCY` | — | `sff-int` | `2` | env-only (envInt) | `scoring-fix-flags.ts` | `gMandatoryCompletenessResearchConcurrency()` |
| `CORPUS_COVERAGE_BAR_FREEZE` | `CORPUS_COVERAGE_BAR_FREEZE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `corpusCoverageBarFreezeEnabled()` |
| `CORPUS_COVERAGE_BAR_MAX_RETRIES` | `CORPUS_COVERAGE_BAR_MAX_RETRIES` | — | `sff-int` | `2` | env-only (envInt) | `scoring-fix-flags.ts` | `corpusCoverageBarMaxRetries()` |
| `CORPUS_FRAMEWORK_SCOPED_SNAPSHOT` | `CORPUS_FRAMEWORK_SCOPED_SNAPSHOT` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p1FrameworkScopedCorpusEnabled()` |
| `CORPUS_LOW_VALUE_PAGE_FILTER` | `CORPUS_LOW_VALUE_PAGE_FILTER` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc6LowValuePageFilterEnabled()` |
| `CORPUS_LOW_VALUE_PAGE_FILTER_EXTENDED` | `CORPUS_LOW_VALUE_PAGE_FILTER_EXTENDED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `corpusLowValuePageFilterExtendedEnabled()` |
| `CORPUS_NEAR_DUP_COLLAPSE` | `CORPUS_NEAR_DUP_COLLAPSE` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `corpusDedupEnabled()` |
| `CORPUS_ORPHAN_REDISCOVER` | `CORPUS_ORPHAN_REDISCOVER` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `frozenCorpusOrphanGuardEnabled()` |
| `CORPUS_OVERLAP_INSTRUMENT` | `CORPUS_OVERLAP_INSTRUMENT` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `corpusOverlapInstrumentEnabled()` |
| `CORPUS_PER_COMPANY_CAP` | `CORPUS_PER_COMPANY_CAP` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `corpusPerCompanyCapEnabled()` |
| `CORPUS_READINESS_RETRY` | `CORPUS_READINESS_RETRY` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc6CorpusReadinessRetryEnabled()` |
| `CORPUS_READINESS_RETRY_BUDGET` | `CORPUS_READINESS_RETRY_BUDGET` | — | `sff-int` | `6` | env-only (envInt) | `scoring-fix-flags.ts` | `rc6CorpusReadinessRetryBudget()` |
| `CORPUS_READINESS_RETRY_CONCURRENCY` | `CORPUS_READINESS_RETRY_CONCURRENCY` | — | `sff-int` | `1` | env-only (envInt) | `scoring-fix-flags.ts` | `rc6CorpusReadinessRetryConcurrency()` |
| `CORPUS_REFRESH_ENDPOINT` | `CORPUS_REFRESH_ENDPOINT` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p1CorpusRefreshEndpointEnabled()` |
| `CORPUS_REUSE_ACROSS_RUNS` | `CORPUS_REUSE_ACROSS_RUNS` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc7CorpusReuseAcrossRunsEnabled()` |
| `CORPUS_REUSE_ON_RECHECK` | `CORPUS_REUSE_ON_RECHECK` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `p1RecheckReusesCorpusEnabled()` |
| `COVERAGE_RULES_EXECUTED` | `COVERAGE_RULES_EXECUTED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `coverageRulesExecuted()` |
| `COVERAGE_SUSPECT_EXPECTED_SOURCING` | `COVERAGE_SUSPECT_EXPECTED_SOURCING` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `r2SuspectExpectedSourcingEnabled()` |
| `COVERAGE_SUSPECT_MIN_SOURCED_RATIO` | `COVERAGE_SUSPECT_MIN_SOURCED_RATIO` | — | `sff-float` | `0.8` | env-only (envFloat) | `scoring-fix-flags.ts` | `rc2CoverageSuspectMinSourcedRatio()` |
| `CROSS_MEASURE_CONSISTENCY` | `CROSS_MEASURE_CONSISTENCY` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `crossMeasureConsistencyEnabled()` |
| `CSV_RUN_MANIFEST_EXPORT` | `CSV_RUN_MANIFEST_EXPORT` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `csvRunManifestExportEnabled()` |
| `DISCOVERY_BACKOFF_BASE_MS` | `DISCOVERY_BACKOFF_BASE_MS` | — | `sff-int` | `500` | env-only (envInt) | `scoring-fix-flags.ts` | `discoveryBackoffBaseMs()` |
| `DISCOVERY_BACKOFF_MAX_RETRIES` | `DISCOVERY_BACKOFF_MAX_RETRIES` | — | `sff-int` | `3` | env-only (envInt) | `scoring-fix-flags.ts` | `discoveryBackoffMaxRetries()` |
| `DISCOVERY_DEEP_SECOND_PASS` | `DISCOVERY_DEEP_SECOND_PASS` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `eDeepSecondPassEnabled()` |
| `DISCOVERY_DEEP_SECOND_PASS_CONCURRENCY` | `DISCOVERY_DEEP_SECOND_PASS_CONCURRENCY` | — | `sff-int` | `2` | env-only (envInt) | `scoring-fix-flags.ts` | `eDeepSecondPassConcurrency()` |
| `DISCOVERY_DETERMINISTIC` | `DISCOVERY_DETERMINISTIC` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `discoveryDeterministicEnabled()` |
| `DISCOVERY_PROVIDER_BACKOFF` | `DISCOVERY_PROVIDER_BACKOFF` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `discoveryProviderBackoffEnabled()` |
| `ENTITY_FUND_DISAMBIGUATION` | `ENTITY_FUND_DISAMBIGUATION` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `z3FundEntityDisambiguationEnabled()` |
| `ENTITY_SCOPE_ENFORCED` | `ENTITY_SCOPE_ENFORCED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `entityScopeEnforced()` |
| `EVIDENCE_ADJACENT_PASSAGE_MAX_GAP` | `EVIDENCE_ADJACENT_PASSAGE_MAX_GAP` | — | `sff-int` | `400` | env-only (envInt) | `scoring-fix-flags.ts` | `evidenceAdjacentPassageMaxGap()` |
| `EVIDENCE_ADJACENT_PASSAGE_SPAN` | `EVIDENCE_ADJACENT_PASSAGE_SPAN` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `evidenceAdjacentPassageSpan()` |
| `EVIDENCE_QUOTE_OVERLAP_MATCH` | `EVIDENCE_QUOTE_OVERLAP_MATCH` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `evidenceQuoteOverlapMatchEnabled()` |
| `EVIDENCE_QUOTE_OVERLAP_THRESHOLD` | `EVIDENCE_QUOTE_OVERLAP_THRESHOLD` | — | `sff-float` | `0.6` | env-only (envFloat) | `scoring-fix-flags.ts` | `evidenceQuoteOverlapThreshold()` |
| `EVIDENCE_QUOTE_SINGLE_USE` | `EVIDENCE_QUOTE_SINGLE_USE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `evidenceQuoteSingleUse()` |
| `EVIDENCE_REPAIR_REGRADE` | `EVIDENCE_REPAIR_REGRADE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `evidenceRepairRegradeEnabled()` |
| `EXTRACTION_OVERLAP_INSTRUMENT` | `EXTRACTION_OVERLAP_INSTRUMENT` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `extractionOverlapInstrumentEnabled()` |
| `EXTRACTION_RETRY_BUDGET` | `EXTRACTION_RETRY_BUDGET` | — | `sff-int` | `1` | env-only (envInt) | `scoring-fix-flags.ts` | `extractionRetryBudget()` |
| `EXTRACTION_RETRY_FALLBACK` | `EXTRACTION_RETRY_FALLBACK` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `extractionRetryFallback()` |
| `FETCH_FLOOR_MAX_RETRIES` | `FETCH_FLOOR_MAX_RETRIES` | — | `sff-int` | `2` | env-only (envInt) | `scoring-fix-flags.ts` | `fetchFloorMaxRetries()` |
| `FETCH_FLOOR_REQUIRED_RETRY` | `FETCH_FLOOR_REQUIRED_RETRY` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `fetchFloorRequiredRetryEnabled()` |
| `FRAMEWORK_LINEAGE_FREEZE` | `FRAMEWORK_LINEAGE_FREEZE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `frameworkLineageFreezeEnabled()` |
| `FRAMEWORK_ONBOARDING_GATE` | `FRAMEWORK_ONBOARDING_GATE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `frameworkOnboardingGateEnabled()` |
| `FRAMEWORK_SCOPE_CONFIG_ENRICH` | `FRAMEWORK_SCOPE_CONFIG_ENRICH` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `frameworkScopeConfigEnrichEnabled()` |
| `FROZEN_CORPUS_CONTENT_HASH_REUSE` | `FROZEN_CORPUS_CONTENT_HASH_REUSE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `frozenCorpusContentHashReuse()` |
| `FROZEN_CORPUS_FRAMEWORK_SCOPED` | `FROZEN_CORPUS_FRAMEWORK_SCOPED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `frozenCorpusFrameworkScopedEnabled()` |
| `GATE_RATIONALE_SYNC` | `GATE_RATIONALE_SYNC` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `gateRationaleSyncEnabled()` |
| `PASSAGE_BOILERPLATE_PENALTY` | `PASSAGE_BOILERPLATE_PENALTY` | — | `sff-float` | `0.6` | env-only (envFloat) | `scoring-fix-flags.ts` | `z1BoilerplatePenalty()` |
| `PASSAGE_THEMATIC_BOOST` | `PASSAGE_THEMATIC_BOOST` | — | `sff-float` | `1.5` | env-only (envFloat) | `scoring-fix-flags.ts` | `z1ThematicBoost()` |
| `PASSAGE_WITHIN_DOC_REWEIGHT` | `PASSAGE_WITHIN_DOC_REWEIGHT` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `z1WithinDocReweightEnabled()` |
| `PINNED_DOCUMENTS_ENABLED` | `PINNED_DOCUMENTS_ENABLED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `pinnedDocumentsEnabled()` |
| `READJUDICATION_PASS` | `READJUDICATION_PASS` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `readjudicationPassEnabled()` |
| `RECENCY_CORPUS_POLICY` | `RECENCY_CORPUS_POLICY` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `recencyCorpusPolicyEnabled()` |
| `RECENCY_SOFT_DOWNGRADE_WEIGHT` | `RECENCY_SOFT_DOWNGRADE_WEIGHT` | — | `sff-float` | `0.5` | env-only (envFloat) | `scoring-fix-flags.ts` | `recencySoftDowngradeWeight()` |
| `REPORTING_PERIOD_ENFORCED` | `REPORTING_PERIOD_ENFORCED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `reportingPeriodEnforced()` |
| `REPORTING_PERIOD_WEBPAGE_FETCHDATE_FALLBACK` | `REPORTING_PERIOD_WEBPAGE_FETCHDATE_FALLBACK` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `reportingPeriodWebpageFetchdateFallbackEnabled()` |
| `RETRIEVAL_DETERMINISTIC_RANK` | `RETRIEVAL_DETERMINISTIC_RANK` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `retrievalDeterministicRankEnabled()` |
| `RETRIEVAL_EXCLUSION_KEYWORDS_RELAXED` | `RETRIEVAL_EXCLUSION_KEYWORDS_RELAXED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `retrievalExclusionKeywordsRelaxed()` |
| `RETRIEVAL_FUNNEL_INSTRUMENTATION` | `RETRIEVAL_FUNNEL_INSTRUMENTATION` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `retrievalFunnelInstrumentation()` |
| `RETRIEVAL_KNOWN_URLS_SEED` | `RETRIEVAL_KNOWN_URLS_SEED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `retrievalKnownUrlsSeed()` |
| `RETRIEVAL_VEHICLE_AGNOSTIC` | `RETRIEVAL_VEHICLE_AGNOSTIC` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `retrievalVehicleAgnostic()` |
| `RUN_HEADER_FULL_FLAG_SNAPSHOT` | `RUN_HEADER_FULL_FLAG_SNAPSHOT` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `runHeaderFullFlagSnapshotEnabled()` |
| `SCORE_ONLY_REPLAY` | `SCORE_ONLY_REPLAY` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoreOnlyReplayEnabled()` |
| `SCORE_ONLY_REPLAY_COLD_START_DISCOVERS` | `SCORE_ONLY_REPLAY_COLD_START_DISCOVERS` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoreOnlyReplayColdStartDiscoversEnabled()` |
| `SCORING_BASE_RATE_PRIOR_ALLOW` | `SCORING_BASE_RATE_PRIOR_ALLOW` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringBaseRatePriorAllowEnabled()` |
| `SCORING_ONE_QUOTE_PER_MEASURE` | `SCORING_ONE_QUOTE_PER_MEASURE` | — | `sff-bool-on` | `true` | env-only (envOnDefaultTrue) | `scoring-fix-flags.ts` | `rc3OneQuotePerMeasureEnabled()` |
| `SCORING_PHYSICAL_HAZARD_TERM_REQUIRED` | `SCORING_PHYSICAL_HAZARD_TERM_REQUIRED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringPhysicalHazardTermRequiredEnabled()` |
| `SCORING_PROVIDER_PINNED` | `SCORING_PROVIDER_PINNED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringProviderPinnedEnabled()` |
| `SCORING_QUOTE_VERBATIM_REQUIRED` | `SCORING_QUOTE_VERBATIM_REQUIRED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringQuoteVerbatimRequiredEnabled()` |
| `SCORING_TIEBREAK_RETRY` | `SCORING_TIEBREAK_RETRY` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringTiebreakRetryEnabled()` |
| `SCORING_TOPIC_TERM_REQUIRED` | `SCORING_TOPIC_TERM_REQUIRED` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringTopicTermRequiredEnabled()` |
| `SCORING_VOTE_EXPORT` | `SCORING_VOTE_EXPORT` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `scoringVoteExportEnabled()` |
| `VERDICT_CACHE_DURABLE` | `VERDICT_CACHE_DURABLE` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `verdictCacheDurableEnabled()` |
| `VERDICT_STABILITY` | `VERDICT_STABILITY` | — | `sff-bool-off` | `false` | env-only (envOnDefaultFalse) | `scoring-fix-flags.ts` | `verdictStabilityEnabled()` |
| `VERDICT_STABILITY_BORDERLINE_CONFIDENCE` | `VERDICT_STABILITY_BORDERLINE_CONFIDENCE` | — | `sff-float` | `0.7` | env-only (envFloat) | `scoring-fix-flags.ts` | `verdictStabilityBorderlineConfidence()` |
| `VERDICT_STABILITY_K` | `VERDICT_STABILITY_K` | — | `sff-int` | `3` | env-only (envInt) | `scoring-fix-flags.ts` | `verdictStabilityK()` |

---

## Tier 3 — long-tail env reads

| Setting | Env var | Workspace key | Type | Default | Precedence | Read at | Real fn |
|---|---|---|---|---|---|---|---|
| `A5_BATTERY` | `A5_BATTERY` | — | `str` | `"A5-recall-expansion-on"` | env-only | `server/scripts/a5_replay_enqueue.ts:29` | — |
| `A5_TEST_CYCLE` | `A5_TEST_CYCLE` | — | `str` | `"a5-gate5-replay"` | env-only | `server/scripts/a5_replay_enqueue.ts:28` | — |
| `ABACUS_API_KEY` | `ABACUS_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/framework-v2/builder-improve.ts:232` | — |
| `ABACUS_LLM_BASE_URL` | `ABACUS_LLM_BASE_URL` | — | `str` | `"https://routellm.abacus.ai/v1"` | env-only | `server/lib/framework-v2/builder-improve.ts:231` | — |
| `ABOUTNESS_DEPRIORITIZE_WEIGHT` | `ABOUTNESS_DEPRIORITIZE_WEIGHT` | — | `float` | `"0.5"` | env-only | `server/lib/aboutness.ts:26` | — |
| `ABOUTNESS_DOMINANCE_REJECT` | `ABOUTNESS_DOMINANCE_REJECT` | — | `float` | `"8"` | env-only | `server/lib/aboutness.ts:21` | — |
| `ABOUTNESS_ENABLED` | `ABOUTNESS_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/aboutness.ts:15` | — |
| `ABOUTNESS_MIN_DENSITY` | `ABOUTNESS_MIN_DENSITY` | — | `float` | `"0.5"` | env-only | `server/lib/aboutness.ts:17` | — |
| `ADMIN_TOKEN` | `ADMIN_TOKEN` | — | `str-raw` | `null` | env-only | `server/index.ts:283` | — |
| `ANTHROPIC_API_KEY` | `ANTHROPIC_API_KEY` | — | `str-raw` | `null` | env-only | `server/routes/api.ts:2233` | — |
| `AUTO_REEXAM_MAX` | `AUTO_REEXAM_MAX` | — | `int` | `"3"` | env-only | `server/reconciler.ts:69` | — |
| `AUTO_REEXAM_MAX_CHARS` | `AUTO_REEXAM_MAX_CHARS` | — | `int` | `"100000"` | env-only | `server/reconciler.ts:65` | — |
| `BLOCK_MIN_MS` | `BLOCK_MIN_MS` | — | `float` | `"50"` | env-only | `server/scripts/analyze-cpuprofile.ts:24` | — |
| `BROWSER_FETCH_TIMEOUT_MS` | `BROWSER_FETCH_TIMEOUT_MS` | — | `int` | `"45000"` | env-only | `server/lib/processor.ts:1385` | — |
| `BROWSER_LAUNCH_ATTEMPTS` | `BROWSER_LAUNCH_ATTEMPTS` | — | `int` | `"3"` | env-only | `server/lib/processor.ts:1744` | — |
| `BROWSER_LAUNCH_COOLDOWN_MS` | `BROWSER_LAUNCH_COOLDOWN_MS` | — | `int` | `"120000"` | env-only | `server/lib/processor.ts:1665` | — |
| `BROWSER_PDF_FALLBACK_ENABLED` | `BROWSER_PDF_FALLBACK_ENABLED` | — | `str` | `"false"` | env-only | `server/lib/pipeline.ts:2321` | — |
| `BUDGET_MATERIAL_FETCH_RATIO` | `BUDGET_MATERIAL_FETCH_RATIO` | — | `float` | `"0.9"` | env-only | `server/lib/completeness-marker.ts:40` | — |
| `BUILDER_REVIEW_MODEL` | `BUILDER_REVIEW_MODEL` | — | `str-raw` | `null` | env-only | `server/lib/framework-v2/builder-improve.ts:267` | — |
| `BUILDER_REVIEW_PROVIDER` | `BUILDER_REVIEW_PROVIDER` | — | `str` | `"claude"` | env-only | `server/lib/framework-v2/builder-improve.ts:266` | — |
| `BUILDER_REVIEW_SOURCE_PATH` | `BUILDER_REVIEW_SOURCE_PATH` | — | `str-raw` | `null` | env-only | `server/lib/framework-v2/builder-source.ts:60` | — |
| `BUMP_JOBS` | `BUMP_JOBS` | — | `str` | `""` | env-only | `server/scripts/priority-bump.ts:11` | — |
| `CACHE_LAYER_POLICY` | `CACHE_LAYER_POLICY` | — | `str-raw` | `null` | env-only | `server/scripts/gate4_cold_warm_bench.ts:236` | — |
| `CANARY_COUNT` | `CANARY_COUNT` | — | `int` | `"1"` | env-only | `server/scripts/a5_replay_enqueue.ts:32` | — |
| `CASCADE_MODE` | `CASCADE_MODE` | — | `str` | `"legacy"` | env-only | `server/scripts/variability_run.ts:109` | — |
| `CHUNK_GATE_FAIL_OPEN` | `CHUNK_GATE_FAIL_OPEN` | — | `str` | `""` | env-only | `server/lib/passage-retrieval.ts:29` | — |
| `CIQ_CHILD_POOL` | `CIQ_CHILD_POOL` | — | `bool-eq` | `"1"` | env-only | `server/lib/job-child.ts:27` | — |
| `CIQ_CHILD_TEST_MODULE` | `CIQ_CHILD_TEST_MODULE` | — | `str-raw` | `null` | env-only | `server/lib/job-child.ts:87` | — |
| `CIQ_FORCE_FRESH_SCORING` | `CIQ_FORCE_FRESH_SCORING` | — | `bool-eq` | `"1"` | env-only | `server/lib/pipeline.ts:3668` | — |
| `CIQ_ISOLATED_CHILD` | `CIQ_ISOLATED_CHILD` | — | `bool-eq` | `"1"` | env-only | `server/lib/isolation-ipc.ts:21` | — |
| `CIQ_PROCESS_ROLE` | `CIQ_PROCESS_ROLE` | — | `bool-eq` | `"worker-parent"` | env-only | `server/db.ts:28` | — |
| `COMPANY_VERIFY_CHARS` | `COMPANY_VERIFY_CHARS` | — | `int` | `"6000"` | env-only | `server/lib/company-verification.ts:36` | — |
| `COMPANY_VERIFY_MODEL` | `COMPANY_VERIFY_MODEL` | — | `str` | `"deepseek"` | env-only | `server/lib/company-verification.ts:30` | — |
| `COMPLETENESS_MARKER_ENABLED` | `COMPLETENESS_MARKER_ENABLED` | — | `str` | `"true"` | env-only | `server/worker.ts:1053` | — |
| `CONTENT_STABLE_HASH` | `CONTENT_STABLE_HASH` | — | `str` | `""` | env-only | `server/lib/analyzer.ts:1636` | — |
| `CORPUS_COVERAGE_REQUIRED_CATEGORIES` | `CORPUS_COVERAGE_REQUIRED_CATEGORIES` | — | `str` | `""` | env-only | `server/lib/scoring-fix-flags.ts:1404` | — |
| `CORPUS_HYGIENE` | `CORPUS_HYGIENE` | — | `bool-ne` | `"false"` | env-only | `server/lib/corpus-hygiene.ts:61` | — |
| `CORPUS_READINESS_BARRIER` | `CORPUS_READINESS_BARRIER` | — | `bool-ne` | `"false"` | env-only | `server/lib/pipeline.ts:149` | — |
| `CORPUS_READINESS_MIN_OWN_ISSUER_DOCS` | `CORPUS_READINESS_MIN_OWN_ISSUER_DOCS` | — | `int` | `"1"` | env-only | `server/lib/pipeline.ts:159` | — |
| `CORPUS_READINESS_REFETCH_MAX` | `CORPUS_READINESS_REFETCH_MAX` | — | `int` | `"3"` | env-only | `server/lib/pipeline.ts:152` | — |
| `CREDIT_BREAKER_COOLDOWN_MS` | `CREDIT_BREAKER_COOLDOWN_MS` | — | `int` | `"120000"` | env-only | `server/lib/credit-breaker.ts:30` | — |
| `CREDIT_BREAKER_THRESHOLD` | `CREDIT_BREAKER_THRESHOLD` | — | `int` | `"3"` | env-only | `server/lib/credit-breaker.ts:28` | — |
| `CREDIT_BREAKER_WINDOW_MS` | `CREDIT_BREAKER_WINDOW_MS` | — | `int` | `"60000"` | env-only | `server/lib/credit-breaker.ts:29` | — |
| `CREDIT_PAUSE_ENABLED` | `CREDIT_PAUSE_ENABLED` | — | `bool-ne` | `"false"` | env-only | `server/worker.ts:309` | — |
| `CREDIT_PAUSE_REQUEUE_MS` | `CREDIT_PAUSE_REQUEUE_MS` | — | `int` | `"60000"` | env-only | `server/worker.ts:311` | — |
| `CRITICAL_DISCOVERY_MIN_DOCS` | `CRITICAL_DISCOVERY_MIN_DOCS` | — | `float` | `"10"` | env-only | `server/routes/api.ts:3559` | — |
| `CRITICAL_DISCOVERY_RATIO` | `CRITICAL_DISCOVERY_RATIO` | — | `float` | `"0.3"` | env-only | `server/routes/api.ts:3560` | — |
| `CS_FORCE` | `CS_FORCE` | — | `bool-ne` | `"1"` | env-only | `server/scripts/coststsplit_run.ts:154` | — |
| `CS_GLM_TIMEOUT_MS` | `CS_GLM_TIMEOUT_MS` | — | `int` | `"60000"` | env-only | `server/scripts/coststsplit_run.ts:99` | — |
| `CS_LIMIT` | `CS_LIMIT` | — | `str-raw` | `null` | env-only | `server/scripts/coststsplit_run.ts:124` | — |
| `CS_OUT_DIR` | `CS_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/coststsplit_run.ts:57` | — |
| `DATABASE_URL` | `DATABASE_URL` | — | `str` | `"postgres://ciq:ciq@127.0.0.1:55432/ciq"` | env-only | `server/lib/trial-railway-driver.ts:30` | — |
| `DEEPSEEK_API_KEY` | `DEEPSEEK_API_KEY` | — | `str-raw` | `null` | env-only | `server/routes/api.ts:2230` | — |
| `DEFECT_LEDGER_PATH` | `DEFECT_LEDGER_PATH` | — | `str-raw` | `null` | env-only | `server/lib/framework-v2/defect-ledger.ts:70` | — |
| `DEFECT_PROMOTE_THRESHOLD` | `DEFECT_PROMOTE_THRESHOLD` | — | `str-raw` | `null` | env-only | `server/lib/framework-v2/defect-ledger.ts:57` | — |
| `DEFERRED_RETRY_BUDGET_MS` | `DEFERRED_RETRY_BUDGET_MS` | — | `int` | `"120000"` | env-only | `server/lib/pipeline.ts:2228` | — |
| `DEFERRED_RETRY_CONCURRENCY` | `DEFERRED_RETRY_CONCURRENCY` | — | `int` | `"2"` | env-only | `server/lib/pipeline.ts:2229` | — |
| `DEFERRED_RETRY_MAX_DOCS` | `DEFERRED_RETRY_MAX_DOCS` | — | `int` | `"40"` | env-only | `server/lib/pipeline.ts:2227` | — |
| `DIAG_DB_INSTRUMENTATION` | `DIAG_DB_INSTRUMENTATION` | — | `bool-ne` | `"false"` | env-only | `server/lib/pg-diag.ts:20` | — |
| `DIAG_DB_SAMPLE_RATE` | `DIAG_DB_SAMPLE_RATE` | — | `float` | `"0.01"` | env-only | `server/lib/pg-diag.ts:21` | — |
| `DIAG_PG_ACTIVITY_INTERVAL_MS` | `DIAG_PG_ACTIVITY_INTERVAL_MS` | — | `int` | `"15000"` | env-only | `server/lib/pg-diag.ts:29` | — |
| `DIAG_PG_ACTIVITY_SAMPLER` | `DIAG_PG_ACTIVITY_SAMPLER` | — | `bool-ne` | `"false"` | env-only | `server/lib/pg-diag.ts:26` | — |
| `DIAG_POOL_SAMPLER_MS` | `DIAG_POOL_SAMPLER_MS` | — | `int` | `"5000"` | env-only | `server/lib/pg-diag.ts:24` | — |
| `DIAG_RUNTIME_ENABLED` | `DIAG_RUNTIME_ENABLED` | — | `bool-ne` | `"false"` | env-only | `server/lib/runtime-diag.ts:36` | — |
| `DIAG_RUNTIME_INTERVAL_MS` | `DIAG_RUNTIME_INTERVAL_MS` | — | `int` | `"15000"` | env-only | `server/lib/runtime-diag.ts:37` | — |
| `DIAG_SLOW_OP_MS` | `DIAG_SLOW_OP_MS` | — | `int` | `"500"` | env-only | `server/lib/pg-diag.ts:23` | — |
| `DIAG_STAGE_TIMERS` | `DIAG_STAGE_TIMERS` | — | `bool-ne` | `"false"` | env-only | `server/lib/diag-context.ts:111` | — |
| `DISCOVERY_DEEP_NUM` | `DISCOVERY_DEEP_NUM` | — | `int` | `"30"` | env-only | `server/lib/discovery.ts:227` | — |
| `DISCOVERY_MAX_PER_PERIODIC_TYPE` | `DISCOVERY_MAX_PER_PERIODIC_TYPE` | — | `int` | `"999"` | env-only | `server/lib/discovery.ts:319` | — |
| `DISCOVERY_OUT_OF_WINDOW_SOFT_CAP` | `DISCOVERY_OUT_OF_WINDOW_SOFT_CAP` | — | `int` | `"2"` | env-only | `server/lib/discovery.ts:317` | — |
| `DISCOVERY_PARALLEL_POLICY` | `DISCOVERY_PARALLEL_POLICY` | — | `str` | `"on"` | env-only | `server/scripts/gate6_scale_bench.ts:204` | — |
| `DISCOVERY_PER_QUERY_RESULT_CAP` | `DISCOVERY_PER_QUERY_RESULT_CAP` | — | `int` | `"10"` | env-only | `server/lib/discovery.ts:3849` | — |
| `DISCOVERY_RECENCY_WINDOW_YEARS` | `DISCOVERY_RECENCY_WINDOW_YEARS` | — | `int` | `"4"` | env-only | `server/lib/discovery.ts:215` | — |
| `DISCOVERY_SIZE_PROBE` | `DISCOVERY_SIZE_PROBE` | — | `bool-eq` | `"true"` | env-only | `server/lib/discovery.ts:5943` | — |
| `DISCOVERY_TIMEOUT_MS` | `DISCOVERY_TIMEOUT_MS` | — | `str-raw` | `null` | env-only | `server/lib/discovery.ts:3834` | — |
| `DISCOVERY_TRACE_URLS` | `DISCOVERY_TRACE_URLS` | — | `str` | `""` | env-only | `server/lib/discovery-tracer.ts:19` | — |
| `DOMAIN_BACKFILL_SWEEP_ENABLED` | `DOMAIN_BACKFILL_SWEEP_ENABLED` | — | `str` | `"true"` | env-only | `server/reconciler.ts:82` | — |
| `DOMAIN_BACKFILL_SWEEP_LIMIT` | `DOMAIN_BACKFILL_SWEEP_LIMIT` | — | `int` | `"25"` | env-only | `server/reconciler.ts:83` | — |
| `DOMAIN_CORROBORATION_PERSIST` | `DOMAIN_CORROBORATION_PERSIST` | — | `str` | `""` | env-only | `server/lib/issuer-profile.ts:69` | — |
| `DRY_RUN` | `DRY_RUN` | — | `str` | `""` | env-only | `server/scripts/reexam_226.ts:27` | — |
| `DUMP_GLM_PROMPT` | `DUMP_GLM_PROMPT` | — | `str-raw` | `null` | env-only | `server/scripts/variability_run.ts:399` | — |
| `ELIGIBILITY_ENFORCE` | `ELIGIBILITY_ENFORCE` | — | `str` | `""` | env-only | `server/lib/analyzer.ts:4309` | — |
| `ELIGIBILITY_POLICY` | `ELIGIBILITY_POLICY` | — | `str` | `""` | env-only | `server/lib/eligibility-decision.ts:69` | — |
| `ENTITY_ATTRIBUTION_EXCLUSION` | `ENTITY_ATTRIBUTION_EXCLUSION` | — | `bool-ne` | `"false"` | env-only | `server/lib/provenance.ts:1223` | — |
| `ENTITY_ATTRIBUTION_GATE` | `ENTITY_ATTRIBUTION_GATE` | — | `str` | `""` | env-only | `server/lib/analyzer.ts:4068` | — |
| `ENTITY_RELATED_LISTED_GATE` | `ENTITY_RELATED_LISTED_GATE` | — | `str` | `""` | env-only | `server/lib/scoring-fix-flags.ts:2204` | — |
| `ENTITY_SCORE_IDENTIFIER_FLOOR` | `ENTITY_SCORE_IDENTIFIER_FLOOR` | — | `str` | `""` | env-only | `server/lib/issuer-profile.ts:81` | — |
| `ENTITY_SCORE_RECAL` | `ENTITY_SCORE_RECAL` | — | `str` | `""` | env-only | `server/lib/issuer-profile.ts:53` | — |
| `EVIDENCE_GATE_POLICY` | `EVIDENCE_GATE_POLICY` | — | `str` | `""` | env-only | `server/lib/evidence-gate.ts:223` | — |
| `EVOMI_PROXY_HOST` | `EVOMI_PROXY_HOST` | — | `str` | `"core-residential.evomi.com"` | env-only | `server/lib/processor.ts:74` | — |
| `EVOMI_PROXY_PASS` | `EVOMI_PROXY_PASS` | — | `str-raw` | `null` | env-only | `server/lib/pipeline.ts:4561` | — |
| `EVOMI_PROXY_PORT` | `EVOMI_PROXY_PORT` | — | `str` | `"1000"` | env-only | `server/lib/processor.ts:75` | — |
| `EVOMI_PROXY_USER` | `EVOMI_PROXY_USER` | — | `str-raw` | `null` | env-only | `server/lib/pipeline.ts:4561` | — |
| `EX04_COMPANY_ID` | `EX04_COMPANY_ID` | — | `str-raw` | `null` | env-only | `server/scripts/ex04_live_observe.ts:29` | — |
| `EX04_FRAMEWORK_ID` | `EX04_FRAMEWORK_ID` | — | `str-raw` | `null` | env-only | `server/scripts/ex04_live_observe.ts:31` | — |
| `EX04_WORKSPACE_ID` | `EX04_WORKSPACE_ID` | — | `str-raw` | `null` | env-only | `server/scripts/ex04_live_observe.ts:30` | — |
| `EXISTING_BATCH_ID` | `EXISTING_BATCH_ID` | — | `int` | `"0"` | env-only | `server/scripts/a5_replay_enqueue.ts:33` | — |
| `EXTRACTION_RECOVERABLE_VEHICLES` | `EXTRACTION_RECOVERABLE_VEHICLES` | — | `str-raw` | `null` | env-only | `server/lib/processor.ts:3008` | — |
| `FETCH_DEAD_RETRY_ENABLED` | `FETCH_DEAD_RETRY_ENABLED` | — | `str` | `"false"` | env-only | `server/lib/pipeline.ts:2316` | — |
| `FETCH_DEAD_RETRY_MAX_DOCS` | `FETCH_DEAD_RETRY_MAX_DOCS` | — | `int` | `"25"` | env-only | `server/lib/pipeline.ts:2320` | — |
| `FETCH_PHASE_BUDGET_MS` | `FETCH_PHASE_BUDGET_MS` | — | `int` | `"360000"` | env-only | `server/lib/pipeline.ts:117` | — |
| `FETCH_PHASE_BUDGET_RECHECK_MS` | `FETCH_PHASE_BUDGET_RECHECK_MS` | — | `int` | `"2700000"` | env-only | `server/lib/pipeline.ts:124` | — |
| `FETCH_RATIO_THRESHOLD` | `FETCH_RATIO_THRESHOLD` | — | `float` | `"0.7"` | env-only | `server/lib/completeness-marker.ts:37` | — |
| `FETCH_RETRY_MAX` | `FETCH_RETRY_MAX` | — | `int` | `"1"` | env-only | `server/lib/pipeline.ts:2319` | — |
| `FETCH_TIMEOUT_BINARY_MS` | `FETCH_TIMEOUT_BINARY_MS` | — | `int` | `"25000"` | env-only | `server/lib/processor.ts:169` | — |
| `FETCH_TIMEOUT_MS` | `FETCH_TIMEOUT_MS` | — | `int` | `"40000"` | env-only | `server/lib/processor.ts:168` | — |
| `FIRECRAWL_API_KEY` | `FIRECRAWL_API_KEY` | — | `str` | `""` | env-only | `server/lib/processor.ts:2267` | — |
| `FIRECRAWL_BASE_URL` | `FIRECRAWL_BASE_URL` | — | `str` | `""` | env-only | `server/lib/processor.ts:2266` | — |
| `FIRECRAWL_TIMEOUT_MS` | `FIRECRAWL_TIMEOUT_MS` | — | `int` | `"30000"` | env-only | `server/lib/processor.ts:2263` | — |
| `FIXTURE_CORPUS` | `FIXTURE_CORPUS` | — | `str` | `"/home/ubuntu/var_corpus/12.json"` | env-only | `server/lib/trial-railway-driver.ts:156` | — |
| `FMP_API_KEY` | `FMP_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/fmp-resolver.ts:41` | — |
| `FMP_TOKEN` | `FMP_TOKEN` | — | `str` | `""` | env-only | `server/lib/fmp-resolver.ts:41` | — |
| `FMP_TRANSCRIPTS_ENABLED` | `FMP_TRANSCRIPTS_ENABLED` | — | `str` | `""` | env-only | `server/lib/discovery.ts:116` | — |
| `FMP_TRANSCRIPT_HISTORY_QUARTERS` | `FMP_TRANSCRIPT_HISTORY_QUARTERS` | — | `str` | `""` | env-only | `server/lib/discovery.ts:4756` | — |
| `FRAMEWORK_V2_CHUNK_THRESHOLD` | `FRAMEWORK_V2_CHUNK_THRESHOLD` | — | `str-raw` | `null` | env-only | `server/routes/framework-builder-v2.ts:284` | — |
| `FRAMEWORK_V2_CONTEXT_EXPAND` | `FRAMEWORK_V2_CONTEXT_EXPAND` | — | `bool-eq` | `"1"` | env-only | `server/lib/analyzer.ts:5167` | — |
| `FRAMEWORK_V2_EVIDENCE_ABSENT` | `FRAMEWORK_V2_EVIDENCE_ABSENT` | — | `bool-eq` | `"1"` | env-only | `server/lib/analyzer.ts:5211` | — |
| `FRAMEWORK_V2_MAX_REPAIRS` | `FRAMEWORK_V2_MAX_REPAIRS` | — | `str-raw` | `null` | env-only | `server/routes/framework-builder-v2.ts:1566` | — |
| `FRAMEWORK_V2_MEASURES_PER_CALL` | `FRAMEWORK_V2_MEASURES_PER_CALL` | — | `str-raw` | `null` | env-only | `server/routes/framework-builder-v2.ts:287` | — |
| `FRAMEWORK_V2_REFINE_MAX_REPAIRS` | `FRAMEWORK_V2_REFINE_MAX_REPAIRS` | — | `str-raw` | `null` | env-only | `server/routes/framework-builder-v2.ts:1896` | — |
| `FRAMEWORK_V2_REPAIR_MEASURES_PER_CALL` | `FRAMEWORK_V2_REPAIR_MEASURES_PER_CALL` | — | `str-raw` | `null` | env-only | `server/routes/framework-builder-v2.ts:295` | — |
| `FRAMEWORK_V2_REPAIR_TIMEOUT_MS` | `FRAMEWORK_V2_REPAIR_TIMEOUT_MS` | — | `str-raw` | `null` | env-only | `server/routes/framework-builder-v2.ts:1579` | — |
| `FRAMEWORK_V2_TWO_STEP` | `FRAMEWORK_V2_TWO_STEP` | — | `bool-eq` | `"1"` | env-only | `server/lib/analyzer.ts:5030` | — |
| `GATE10_OUT_DIR` | `GATE10_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/gate10_prep_compute_bench.ts:57` | — |
| `GATE3_RELATED_OVERLAY` | `GATE3_RELATED_OVERLAY` | — | `str` | `""` | env-only | `server/scripts/gate3_build_labels_recovered.ts:298` | — |
| `GATE4_OUT_DIR` | `GATE4_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/gate4_cold_warm_bench.ts:47` | — |
| `GATE6_OUT_DIR` | `GATE6_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/gate6_scale_bench.ts:51` | — |
| `GATE7_OUT_DIR` | `GATE7_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/gate7_bytes_bench.ts:43` | — |
| `GATE7_TIMEOUT_MS` | `GATE7_TIMEOUT_MS` | — | `str-raw` | `null` | env-only | `server/scripts/gate7_bytes_bench.ts:45` | — |
| `GEMINI_API_KEY` | `GEMINI_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/ai-providers.ts:645` | — |
| `GIT_SHA` | `GIT_SHA` | — | `str` | `"unknown"` | env-only | `server/storage.ts:2582` | — |
| `GLM_THINKING` | `GLM_THINKING` | — | `bool-eq` | `"disabled"` | env-only | `server/lib/ai-providers.ts:941` | — |
| `HOME` | `HOME` | — | `str` | `"/home/ubuntu"` | env-only | `server/scripts/test_ek_distinct.ts:8` | — |
| `HOST_FAIL_THRESHOLD` | `HOST_FAIL_THRESHOLD` | — | `int` | `"3"` | env-only | `server/lib/pipeline.ts:1330` | — |
| `INCOMPANY_FETCH_CONCURRENCY` | `INCOMPANY_FETCH_CONCURRENCY` | — | `int` | `"4"` | env-only | `server/lib/pipeline.ts:131` | — |
| `INT_HOLD_MS` | `INT_HOLD_MS` | — | `int` | `"20000"` | env-only | `server/lib/trial-railway-driver.ts:33` | — |
| `INT_PDF_URL` | `INT_PDF_URL` | — | `str-raw` | `null` | env-only | `server/lib/trial-railway-driver.ts:143` | — |
| `INT_REQUIRED` | `INT_REQUIRED` | — | `bool-eq` | `"1"` | env-only | `server/lib/trial-railway-driver.ts:109` | — |
| `INT_TIMEOUT_MS` | `INT_TIMEOUT_MS` | — | `int` | `"240000"` | env-only | `server/lib/trial-railway-driver.ts:34` | — |
| `ISSUER_SEED_VERIFIED_DOMAIN` | `ISSUER_SEED_VERIFIED_DOMAIN` | — | `str` | `""` | env-only | `server/lib/issuer-profile.ts:38` | — |
| `ISSUER_SUMMARY_FROM_DIAGNOSTICS` | `ISSUER_SUMMARY_FROM_DIAGNOSTICS` | — | `str` | `""` | env-only | `server/lib/pipeline.ts:106` | — |
| `ISSUER_SWEEP_ENABLED` | `ISSUER_SWEEP_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/discovery.ts:235` | — |
| `ISSUER_SWEEP_MAX` | `ISSUER_SWEEP_MAX` | — | `int` | `"25"` | env-only | `server/lib/discovery.ts:236` | — |
| `ISSUER_SWEEP_MAX_DOMAINS` | `ISSUER_SWEEP_MAX_DOMAINS` | — | `int` | `"1"` | env-only | `server/lib/discovery.ts:255` | — |
| `ISSUER_SWEEP_NUM` | `ISSUER_SWEEP_NUM` | — | `int` | `"30"` | env-only | `server/lib/discovery.ts:243` | — |
| `ISSUER_SWEEP_SITEMAP` | `ISSUER_SWEEP_SITEMAP` | — | `str` | `"false"` | env-only | `server/lib/discovery.ts:237` | — |
| `ISSUER_SWEEP_SUFFICIENCY` | `ISSUER_SWEEP_SUFFICIENCY` | — | `int` | `"6"` | env-only | `server/lib/discovery.ts:256` | — |
| `JOB_HEARTBEAT_MS` | `JOB_HEARTBEAT_MS` | — | `int` | `"30000"` | env-only | `server/worker.ts:491` | — |
| `JOB_TIMEOUT_BOOST_MS` | `JOB_TIMEOUT_BOOST_MS` | — | `str-raw` | `null` | env-only | `server/worker.ts:103` | — |
| `JOB_TIMEOUT_MS` | `JOB_TIMEOUT_MS` | — | `int` | `"600000"` | env-only | `server/worker.ts:97` | — |
| `JS_SHELL_MIN_TEXT` | `JS_SHELL_MIN_TEXT` | — | `int` | `"400"` | env-only | `server/lib/processor.ts:489` | — |
| `LLM_MAX_CONCURRENCY` | `LLM_MAX_CONCURRENCY` | — | `int` | `"8"` | env-only | `server/lib/ai-providers.ts:72` | — |
| `LLM_PRICE_TABLE_JSON` | `LLM_PRICE_TABLE_JSON` | — | `str-raw` | `null` | env-only | `server/lib/llm-usage.ts:131` | — |
| `LLM_USAGE_BUFFER_MAX` | `LLM_USAGE_BUFFER_MAX` | — | `int` | `"5000"` | env-only | `server/lib/llm-usage.ts:299` | — |
| `LLM_USAGE_FLUSH_MS` | `LLM_USAGE_FLUSH_MS` | — | `int` | `"5000"` | env-only | `server/lib/llm-usage.ts:297` | — |
| `LLM_USAGE_FLUSH_ROWS` | `LLM_USAGE_FLUSH_ROWS` | — | `int` | `"200"` | env-only | `server/lib/llm-usage.ts:298` | — |
| `LLM_USAGE_LOGGING_ENABLED` | `LLM_USAGE_LOGGING_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/llm-usage.ts:227` | — |
| `LOUD_EMPTY_CORPUS` | `LOUD_EMPTY_CORPUS` | — | `bool-ne` | `"false"` | env-only | `server/lib/analyzer.ts:3019` | — |
| `LOW_DISCOVERY_RATIO` | `LOW_DISCOVERY_RATIO` | — | `float` | `"0.7"` | env-only | `server/routes/api.ts:3558` | — |
| `MASS_SCORING_FAILURE_THRESHOLD` | `MASS_SCORING_FAILURE_THRESHOLD` | — | `float` | `"0.5"` | env-only | `server/lib/pipeline.ts:4232` | — |
| `MAX_CONCURRENT_BROWSER` | `MAX_CONCURRENT_BROWSER` | — | `str` | `"2"` | env-only | `server/worker-main.ts:90` | — |
| `MAX_CONCURRENT_SUBPROC` | `MAX_CONCURRENT_SUBPROC` | — | `int` | `"6"` | env-only | `server/lib/processor.ts:643` | — |
| `MAX_DOC_BYTES` | `MAX_DOC_BYTES` | — | `str` | `""` | env-only | `server/lib/doc-size-guard.ts:34` | — |
| `MAX_LANE2_QUERIES_PER_COMPANY` | `MAX_LANE2_QUERIES_PER_COMPANY` | — | `int` | `"60"` | env-only | `server/lib/discovery.ts:4793` | — |
| `MAX_ZERO_CORPUS_RERUNS` | `MAX_ZERO_CORPUS_RERUNS` | — | `int` | `"2"` | env-only | `server/lib/pipeline.ts:167` | — |
| `MEASURES_FILE` | `MEASURES_FILE` | — | `str-raw` | `null` | env-only | `server/scripts/selfconsistency_run.ts:71` | — |
| `MEASURE_CONCURRENCY` | `MEASURE_CONCURRENCY` | — | `int` | `"5"` | env-only | `server/lib/analyzer.ts:3125` | — |
| `MODE` | `MODE` | — | `str` | `"canary"` | env-only | `server/scripts/a5_replay_enqueue.ts:31` | — |
| `MODELS_OVERRIDE` | `MODELS_OVERRIDE` | — | `str-raw` | `null` | env-only | `server/scripts/benchmark.ts:38` | — |
| `MULTILINGUAL_DISCOVERY_ENABLED` | `MULTILINGUAL_DISCOVERY_ENABLED` | — | `bool-ne` | `"false"` | env-only | `server/lib/discovery.ts:4996` | — |
| `MULTILINGUAL_TRANSLATION_ENABLED` | `MULTILINGUAL_TRANSLATION_ENABLED` | — | `bool-ne` | `"false"` | env-only | `server/lib/translation.ts:24` | — |
| `NODE_ENV` | `NODE_ENV` | — | `bool-eq` | `"production"` | env-only | `server/index.ts:85` | — |
| `OFFPEAK_GATE_ENABLED` | `OFFPEAK_GATE_ENABLED` | — | `bool-ne` | `"false"` | env-only | `server/worker.ts:352` | — |
| `OPENAI_API_BASE` | `OPENAI_API_BASE` | — | `str` | `"https://api.openai.com/v1"` | env-only | `server/lib/corpus-semantic.ts:35` | — |
| `OPENAI_API_KEY` | `OPENAI_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/corpus-semantic.ts:57` | — |
| `OPENFIGI_API_KEY` | `OPENFIGI_API_KEY` | — | `str` | `""` | env-only | `server/lib/issuer-resolver.ts:23` | — |
| `OPENROUTER_API_KEY` | `OPENROUTER_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/framework-v2/truth-check.ts:115` | — |
| `OUT_SUFFIX` | `OUT_SUFFIX` | — | `str` | `""` | env-only | `server/scripts/benchmark.ts:236` | — |
| `OWNERSHIP_WATCH_MS` | `OWNERSHIP_WATCH_MS` | — | `int` | `"30000"` | env-only | `server/worker.ts:532` | — |
| `PAID_CALL_ATTRIBUTION_ENABLED` | `PAID_CALL_ATTRIBUTION_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/paid-call-attribution.ts:101` | — |
| `PAID_CALL_BUFFER_MAX` | `PAID_CALL_BUFFER_MAX` | — | `int` | `"5000"` | env-only | `server/lib/paid-call-attribution.ts:106` | — |
| `PAID_CALL_FLUSH_MS` | `PAID_CALL_FLUSH_MS` | — | `int` | `"5000"` | env-only | `server/lib/paid-call-attribution.ts:104` | — |
| `PAID_CALL_FLUSH_ROWS` | `PAID_CALL_FLUSH_ROWS` | — | `int` | `"200"` | env-only | `server/lib/paid-call-attribution.ts:105` | — |
| `PDF_FALLBACK_THRESHOLD` | `PDF_FALLBACK_THRESHOLD` | — | `int` | `"5"` | env-only | `server/lib/pipeline.ts:1869` | — |
| `PDF_PARSE_MAX_BYTES` | `PDF_PARSE_MAX_BYTES` | — | `str-raw` | `null` | env-only | `server/lib/processor.ts:626` | — |
| `PDF_RECOVERY_ATTEMPT_BUDGET` | `PDF_RECOVERY_ATTEMPT_BUDGET` | — | `int` | `"40"` | env-only | `server/lib/pipeline.ts:2088` | — |
| `PDF_RECOVERY_BUDGET_MS` | `PDF_RECOVERY_BUDGET_MS` | — | `int` | `"180000"` | env-only | `server/lib/processor.ts:2638` | — |
| `PDF_RECOVERY_MAX_BUDGET_MS` | `PDF_RECOVERY_MAX_BUDGET_MS` | — | `int` | `"600000"` | env-only | `server/lib/pipeline.ts:337` | — |
| `PDF_RECOVERY_PER_URL_BUDGET_MS` | `PDF_RECOVERY_PER_URL_BUDGET_MS` | — | `int` | `"15000"` | env-only | `server/lib/processor.ts:2639` | — |
| `PER_DOCUMENT_TIMEOUT_MS` | `PER_DOCUMENT_TIMEOUT_MS` | — | `int` | `"100000"` | env-only | `server/lib/pipeline.ts:125` | — |
| `PG` | `PG` | — | `str` | `""` | env-only | `server/scripts/diag-calibrate.ts:8` | — |
| `PG_CONNECTION_TIMEOUT_MS` | `PG_CONNECTION_TIMEOUT_MS` | — | `int` | `"10000"` | env-only | `server/db.ts:33` | — |
| `PG_PAID_CALL_POOL_MAX` | `PG_PAID_CALL_POOL_MAX` | — | `int` | `"2"` | env-only | `server/lib/paid-call-attribution.ts:107` | — |
| `PG_POOL_MAX` | `PG_POOL_MAX` | — | `int` | `"20"` | env-only | `server/db.ts:18` | — |
| `PG_QUERY_RETRIES` | `PG_QUERY_RETRIES` | — | `int` | `"4"` | env-only | `server/db.ts:64` | — |
| `PG_RUN_MANIFEST_POOL_MAX` | `PG_RUN_MANIFEST_POOL_MAX` | — | `int` | `"1"` | env-only | `server/lib/run-manifest.ts:377` | — |
| `PG_STAGE_PROFILE_POOL_MAX` | `PG_STAGE_PROFILE_POOL_MAX` | — | `int` | `"2"` | env-only | `server/lib/stage-profile-sink.ts:99` | — |
| `PG_USAGE_POOL_MAX` | `PG_USAGE_POOL_MAX` | — | `int` | `"2"` | env-only | `server/lib/llm-usage.ts:300` | — |
| `PIPELINE_TIMEOUT_MS` | `PIPELINE_TIMEOUT_MS` | — | `int` | `"540000"` | env-only | `server/lib/pipeline.ts:116` | — |
| `PORT` | `PORT` | — | `int` | `"3000"` | env-only | `server/index.ts:21` | — |
| `PREP_COMPUTE_CACHE_POLICY` | `PREP_COMPUTE_CACHE_POLICY` | — | `str-raw` | `null` | env-only | `server/scripts/gate10_prep_compute_bench.ts:205` | — |
| `PROFILE_CONCURRENCY` | `PROFILE_CONCURRENCY` | — | `int` | `"4"` | env-only | `server/scripts/profile-worker-blocking.ts:53` | — |
| `PROFILE_CORPORA` | `PROFILE_CORPORA` | — | `str` | `"12,11,18,14"` | env-only | `server/scripts/profile-worker-blocking.ts:54` | — |
| `PROFILE_OUT` | `PROFILE_OUT` | — | `str` | `"/tmp/ciq-prof/harness-result.json"` | env-only | `server/scripts/profile-worker-blocking.ts:56` | — |
| `PROFILE_PHASES` | `PROFILE_PHASES` | — | `str` | `"extract,analyze"` | env-only | `server/scripts/profile-worker-blocking.ts:57` | — |
| `PROFILE_PROVIDER_LATENCY_MS` | `PROFILE_PROVIDER_LATENCY_MS` | — | `int` | `"400"` | env-only | `server/scripts/profile-worker-blocking.ts:55` | — |
| `PROVENANCE_EXCLUSION_REFILL_RATIO` | `PROVENANCE_EXCLUSION_REFILL_RATIO` | — | `str` | `""` | env-only | `server/lib/pipeline.ts:3436` | — |
| `PROVENANCE_REFILL_TELEMETRY` | `PROVENANCE_REFILL_TELEMETRY` | — | `str` | `""` | env-only | `server/lib/pipeline.ts:3532` | — |
| `PROVENANCE_ROBUSTNESS` | `PROVENANCE_ROBUSTNESS` | — | `bool-ne` | `"false"` | env-only | `server/lib/provenance.ts:1212` | — |
| `PROVIDER_BACKOFF_MULTIPLIER` | `PROVIDER_BACKOFF_MULTIPLIER` | — | `float` | `"2"` | env-only | `server/lib/provider-resilience.ts:173` | — |
| `PROVIDER_FALLBACK_ORDER` | `PROVIDER_FALLBACK_ORDER` | — | `str-raw` | `null` | env-only | `server/lib/provider-resilience.ts:127` | — |
| `PROVIDER_MAX_BACKOFF_MS` | `PROVIDER_MAX_BACKOFF_MS` | — | `int` | `"3600000"` | env-only | `server/lib/provider-resilience.ts:172` | — |
| `PROVIDER_PAUSE_BACKOFF_MS` | `PROVIDER_PAUSE_BACKOFF_MS` | — | `int` | `"120000"` | env-only | `server/lib/provider-resilience.ts:171` | — |
| `PUBLIC_URL` | `PUBLIC_URL` | — | `str` | `"https://app-sprint-10-preview.up.railway.app"` | env-only | `server/lib/framework-v2/truth-check.ts:140` | — |
| `PUPPETEER_EXECUTABLE_PATH` | `PUPPETEER_EXECUTABLE_PATH` | — | `str` | `"/usr/bin/chromium"` | env-only | `server/lib/processor.ts:1779` | — |
| `RAILWAY_GIT_COMMIT_SHA` | `RAILWAY_GIT_COMMIT_SHA` | — | `str` | `"unknown"` | env-only | `server/scripts/a5_replay_enqueue.ts:30` | — |
| `READJUDICATION_CONFIDENCE_THRESHOLD` | `READJUDICATION_CONFIDENCE_THRESHOLD` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:1643` | — |
| `RECALL_BENCH_OUT_DIR` | `RECALL_BENCH_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/evidence_recall_benchmark.ts:64` | — |
| `RECALL_DECISIVE_MAX` | `RECALL_DECISIVE_MAX` | — | `int` | `"12"` | env-only | `server/lib/evidence-recall.ts:100` | — |
| `RECALL_DECISIVE_MIN_DISTINCT` | `RECALL_DECISIVE_MIN_DISTINCT` | — | `int` | `"2"` | env-only | `server/lib/evidence-recall.ts:95` | — |
| `RECALL_EXPANSION_MAX_CHARS` | `RECALL_EXPANSION_MAX_CHARS` | — | `int` | `"12000"` | env-only | `server/lib/evidence-recall.ts:110` | — |
| `RECALL_EXPANSION_MAX_PASSAGES` | `RECALL_EXPANSION_MAX_PASSAGES` | — | `int` | `"6"` | env-only | `server/lib/evidence-recall.ts:105` | — |
| `RECALL_QUERY_EXPANSION` | `RECALL_QUERY_EXPANSION` | — | `bool-eq` | `"1"` | env-only | `server/scripts/recall_test.ts:131` | — |
| `RECALL_VARIANT` | `RECALL_VARIANT` | — | `str` | `"baseline"` | env-only | `server/scripts/recall_test.ts:23` | — |
| `RECENCY_BACKFILL_MAX` | `RECENCY_BACKFILL_MAX` | — | `int` | `"10"` | env-only | `server/lib/discovery.ts:6014` | — |
| `RECONCILE_ENABLED` | `RECONCILE_ENABLED` | — | `str` | `"true"` | env-only | `server/reconciler.ts:71` | — |
| `RECONCILE_INTERVAL_MS` | `RECONCILE_INTERVAL_MS` | — | `int` | `"300000"` | env-only | `server/reconciler.ts:45` | — |
| `RECONCILE_LOCK_KEY` | `RECONCILE_LOCK_KEY` | — | `int` | `"918273645"` | env-only | `server/reconciler.ts:76` | — |
| `RECONCILE_MAX` | `RECONCILE_MAX` | — | `int` | `"3"` | env-only | `server/reconciler.ts:62` | — |
| `RECONCILE_REAP_CLAIM_MIN` | `RECONCILE_REAP_CLAIM_MIN` | — | `str-raw` | `null` | env-only | `server/reconciler.ts:54` | — |
| `RECONCILE_REAP_MAX` | `RECONCILE_REAP_MAX` | — | `int` | `"5"` | env-only | `server/reconciler.ts:61` | — |
| `RECONCILE_STUCK_MIN` | `RECONCILE_STUCK_MIN` | — | `int` | `"40"` | env-only | `server/reconciler.ts:49` | — |
| `REDIS_URL` | `REDIS_URL` | — | `str` | `"redis://127.0.0.1:56379"` | env-only | `server/lib/trial-railway-driver.ts:31` | — |
| `REEXAM_THROTTLE_MS` | `REEXAM_THROTTLE_MS` | — | `int` | `"150"` | env-only | `server/scripts/reexam_226.ts:26` | — |
| `RELIABILITY_STALL_THRESHOLD_MS` | `RELIABILITY_STALL_THRESHOLD_MS` | — | `str-raw` | `null` | env-only | `server/routes/api.ts:1495` | — |
| `RELIABILITY_STALL_THRESHOLD_SECONDS` | `RELIABILITY_STALL_THRESHOLD_SECONDS` | — | `str-raw` | `null` | env-only | `server/startup-cleanup.ts:28` | — |
| `REPAIR_MIN_OVERLAP_RATIO` | `REPAIR_MIN_OVERLAP_RATIO` | — | `float` | `"0.34"` | env-only | `server/lib/evidence-gate.ts:663` | — |
| `REPAIR_MIN_OVERLAP_TOKENS` | `REPAIR_MIN_OVERLAP_TOKENS` | — | `int` | `"2"` | env-only | `server/lib/evidence-gate.ts:662` | — |
| `REPAIR_REGRADE_MIN_RATIO` | `REPAIR_REGRADE_MIN_RATIO` | — | `float` | `"0.5"` | env-only | `server/lib/evidence-gate.ts:700` | — |
| `REPAIR_REGRADE_MIN_TOKENS` | `REPAIR_REGRADE_MIN_TOKENS` | — | `int` | `"2"` | env-only | `server/lib/evidence-gate.ts:699` | — |
| `REPRO_CONCURRENCY` | `REPRO_CONCURRENCY` | — | `int` | `"4"` | env-only | `server/scripts/browser-lifetime-repro.ts:39` | — |
| `REPRO_DOCS_PER_CHILD` | `REPRO_DOCS_PER_CHILD` | — | `int` | `"2"` | env-only | `server/scripts/browser-lifetime-repro.ts:43` | — |
| `REPRO_DOC_BASE` | `REPRO_DOC_BASE` | — | `str-raw` | `null` | env-only | `server/scripts/browser-lifetime-repro.ts:147` | — |
| `REPRO_HOLD_MS` | `REPRO_HOLD_MS` | — | `str` | `"15000"` | env-only | `server/scripts/browser-lifetime-repro.ts:57` | — |
| `REPRO_JOBS` | `REPRO_JOBS` | — | `int` | `"16"` | env-only | `server/scripts/browser-lifetime-repro.ts:38` | — |
| `REPRO_LABEL` | `REPRO_LABEL` | — | `str` | `"run"` | env-only | `server/scripts/browser-lifetime-repro.ts:41` | — |
| `REPRO_OUT` | `REPRO_OUT` | — | `str-raw` | `null` | env-only | `server/scripts/browser-lifetime-repro.ts:42` | — |
| `REPRO_SAMPLE_MS` | `REPRO_SAMPLE_MS` | — | `int` | `"250"` | env-only | `server/scripts/browser-lifetime-repro.ts:40` | — |
| `REQUEUE_COMPANY_IDS` | `REQUEUE_COMPANY_IDS` | — | `str-raw` | `null` | env-only | `server/scripts/requeue-completeness.ts:67` | — |
| `REQUEUE_FRAMEWORK_ID` | `REQUEUE_FRAMEWORK_ID` | — | `int` | `"21"` | env-only | `server/scripts/requeue-completeness.ts:50` | — |
| `REQUEUE_WORKSPACE_ID` | `REQUEUE_WORKSPACE_ID` | — | `int` | `"3"` | env-only | `server/scripts/requeue-completeness.ts:49` | — |
| `RERUN_COMPANY_IDS` | `RERUN_COMPANY_IDS` | — | `str` | `""` | env-only | `server/scripts/rerun-acwi-129.ts:27` | — |
| `RERUN_FRAMEWORK_ID` | `RERUN_FRAMEWORK_ID` | — | `int` | `"7"` | env-only | `server/scripts/rerun-acwi-129.ts:26` | — |
| `RERUN_FULL_RESET` | `RERUN_FULL_RESET` | — | `str` | `"1"` | env-only | `server/scripts/rerun-acwi-129.ts:48` | — |
| `RERUN_WORKSPACE_ID` | `RERUN_WORKSPACE_ID` | — | `int` | `"3"` | env-only | `server/scripts/rerun-acwi-129.ts:25` | — |
| `RESURRECT_BATCH_LIMIT` | `RESURRECT_BATCH_LIMIT` | — | `int` | `"50"` | env-only | `server/reconciler.ts:97` | — |
| `RESURRECT_MAX` | `RESURRECT_MAX` | — | `int` | `"3"` | env-only | `server/reconciler.ts:95` | — |
| `RESURRECT_ORPHANED_ENABLED` | `RESURRECT_ORPHANED_ENABLED` | — | `str` | `"true"` | env-only | `server/reconciler.ts:90` | — |
| `RESURRECT_WINDOW_MIN` | `RESURRECT_WINDOW_MIN` | — | `int` | `"120"` | env-only | `server/reconciler.ts:93` | — |
| `RETRIEVAL_BM25_RESERVE_CHUNKS` | `RETRIEVAL_BM25_RESERVE_CHUNKS` | — | `int` | `"6"` | env-only | `server/lib/passage-retrieval.ts:1400` | — |
| `RETRIEVAL_BM25_RESERVE_EXTRA_CHARS` | `RETRIEVAL_BM25_RESERVE_EXTRA_CHARS` | — | `int` | `"16000"` | env-only | `server/lib/passage-retrieval.ts:1401` | — |
| `RETRIEVAL_BM25_RESERVE_MIN_FRAC` | `RETRIEVAL_BM25_RESERVE_MIN_FRAC` | — | `float` | `"0.45"` | env-only | `server/lib/passage-retrieval.ts:1407` | — |
| `RETRIEVAL_CHUNK_OVERLAP` | `RETRIEVAL_CHUNK_OVERLAP` | — | `int` | `"300"` | env-only | `server/lib/passage-retrieval.ts:616` | — |
| `RETRIEVAL_CHUNK_SIZE` | `RETRIEVAL_CHUNK_SIZE` | — | `int` | `"2200"` | env-only | `server/lib/passage-retrieval.ts:615` | — |
| `RETRIEVAL_CORPUS_MAX_CHARS` | `RETRIEVAL_CORPUS_MAX_CHARS` | — | `int` | `"560000"` | env-only | `server/lib/analyzer.ts:2061` | — |
| `RETRIEVAL_DEEPREAD_ENABLED` | `RETRIEVAL_DEEPREAD_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/analyzer.ts:3122` | — |
| `RETRIEVAL_DEEPREAD_MAX_CHARS` | `RETRIEVAL_DEEPREAD_MAX_CHARS` | — | `int` | `"40000"` | env-only | `server/lib/analyzer.ts:3121` | — |
| `RETRIEVAL_DEEPREAD_TOP_K` | `RETRIEVAL_DEEPREAD_TOP_K` | — | `int` | `"40"` | env-only | `server/lib/analyzer.ts:3120` | — |
| `RETRIEVAL_EMBED_BATCH` | `RETRIEVAL_EMBED_BATCH` | — | `int` | `"128"` | env-only | `server/lib/corpus-semantic.ts:37` | — |
| `RETRIEVAL_EMBED_CACHE_DIR` | `RETRIEVAL_EMBED_CACHE_DIR` | — | `str-raw` | `null` | env-only | `server/lib/corpus-semantic.ts:44` | — |
| `RETRIEVAL_EMBED_MAX_CHARS` | `RETRIEVAL_EMBED_MAX_CHARS` | — | `int` | `"8000"` | env-only | `server/lib/corpus-semantic.ts:40` | — |
| `RETRIEVAL_EMBED_MAX_CHUNKS` | `RETRIEVAL_EMBED_MAX_CHUNKS` | — | `int` | `"6000"` | env-only | `server/lib/analyzer.ts:2006` | — |
| `RETRIEVAL_EMBED_MODEL` | `RETRIEVAL_EMBED_MODEL` | — | `str` | `"text-embedding-3-small"` | env-only | `server/lib/corpus-semantic.ts:34` | — |
| `RETRIEVAL_EMBED_TIMEOUT_MS` | `RETRIEVAL_EMBED_TIMEOUT_MS` | — | `int` | `"30000"` | env-only | `server/lib/corpus-semantic.ts:42` | — |
| `RETRIEVAL_EVIDENCE_GATE` | `RETRIEVAL_EVIDENCE_GATE` | — | `str` | `""` | env-only | `server/lib/analyzer.ts:5535` | — |
| `RETRIEVAL_EVIDENCE_KEYWORD_WEIGHT` | `RETRIEVAL_EVIDENCE_KEYWORD_WEIGHT` | — | `int` | `"1"` | env-only | `server/lib/passage-retrieval.ts:1424` | — |
| `RETRIEVAL_EVIDENCE_MAX_CHARS` | `RETRIEVAL_EVIDENCE_MAX_CHARS` | — | `int` | `"45000"` | env-only | `server/lib/passage-rescore.ts:256` | — |
| `RETRIEVAL_EVIDENCE_REPAIR` | `RETRIEVAL_EVIDENCE_REPAIR` | — | `str` | `""` | env-only | `server/lib/analyzer.ts:5560` | — |
| `RETRIEVAL_EVIDENCE_TOP_K` | `RETRIEVAL_EVIDENCE_TOP_K` | — | `int` | `"45"` | env-only | `server/lib/passage-rescore.ts:257` | — |
| `RETRIEVAL_FORCE_INCLUDE_CHUNKS` | `RETRIEVAL_FORCE_INCLUDE_CHUNKS` | — | `int` | `"4"` | env-only | `server/lib/passage-retrieval.ts:1347` | — |
| `RETRIEVAL_FORCE_INCLUDE_EXTRA_CHARS` | `RETRIEVAL_FORCE_INCLUDE_EXTRA_CHARS` | — | `int` | `"9000"` | env-only | `server/lib/passage-retrieval.ts:1348` | — |
| `RETRIEVAL_FULL_DOC_ACCESS` | `RETRIEVAL_FULL_DOC_ACCESS` | — | `bool-ne` | `"0"` | env-only | `server/lib/passage-rescore.ts:58` | — |
| `RETRIEVAL_FULL_DOC_MAX_CHARS` | `RETRIEVAL_FULL_DOC_MAX_CHARS` | — | `int` | `"40000"` | env-only | `server/lib/passage-rescore.ts:59` | — |
| `RETRIEVAL_FULL_DOC_MAX_PER_MEASURE` | `RETRIEVAL_FULL_DOC_MAX_PER_MEASURE` | — | `int` | `"2"` | env-only | `server/lib/passage-rescore.ts:62` | — |
| `RETRIEVAL_GATE_STRICT_STRIP` | `RETRIEVAL_GATE_STRICT_STRIP` | — | `str` | `"true"` | env-only | `server/lib/analyzer.ts:5537` | — |
| `RETRIEVAL_GUARANTEED_TOPIC_CHUNKS` | `RETRIEVAL_GUARANTEED_TOPIC_CHUNKS` | — | `int` | `"8"` | env-only | `server/lib/passage-retrieval.ts:1320` | — |
| `RETRIEVAL_HYBRID_SEMANTIC` | `RETRIEVAL_HYBRID_SEMANTIC` | — | `bool-eq` | `"1"` | env-only | `server/lib/corpus-semantic.ts:52` | — |
| `RETRIEVAL_ITEM1A_RESERVE_CHARS` | `RETRIEVAL_ITEM1A_RESERVE_CHARS` | — | `int` | `"90000"` | env-only | `server/lib/analyzer.ts:2083` | — |
| `RETRIEVAL_LLM_RESCORE` | `RETRIEVAL_LLM_RESCORE` | — | `bool-ne` | `"0"` | env-only | `server/lib/passage-rescore.ts:35` | — |
| `RETRIEVAL_LLM_RESCORE_BM25_WEIGHT` | `RETRIEVAL_LLM_RESCORE_BM25_WEIGHT` | — | `float` | `"0.3"` | env-only | `server/lib/passage-rescore.ts:38` | — |
| `RETRIEVAL_LLM_RESCORE_CANDIDATES` | `RETRIEVAL_LLM_RESCORE_CANDIDATES` | — | `int` | `"30"` | env-only | `server/lib/passage-rescore.ts:37` | — |
| `RETRIEVAL_LLM_RESCORE_MAX_CHARS` | `RETRIEVAL_LLM_RESCORE_MAX_CHARS` | — | `int` | `"600"` | env-only | `server/lib/passage-rescore.ts:39` | — |
| `RETRIEVAL_LLM_RESCORE_MODEL` | `RETRIEVAL_LLM_RESCORE_MODEL` | — | `str` | `"deepseek"` | env-only | `server/lib/passage-rescore.ts:36` | — |
| `RETRIEVAL_LLM_RESCORE_SEED` | `RETRIEVAL_LLM_RESCORE_SEED` | — | `int` | `"42"` | env-only | `server/lib/passage-rescore.ts:45` | — |
| `RETRIEVAL_MAX_CHUNKS_PER_DOC` | `RETRIEVAL_MAX_CHUNKS_PER_DOC` | — | `int` | `"5"` | env-only | `server/lib/passage-retrieval.ts:1304` | — |
| `RETRIEVAL_PRIMARY_MAX_CHUNKS_PER_DOC` | `RETRIEVAL_PRIMARY_MAX_CHUNKS_PER_DOC` | — | `int` | `"10"` | env-only | `server/lib/passage-retrieval.ts:1313` | — |
| `RETRIEVAL_REG_FILING_EXTRA_CHARS` | `RETRIEVAL_REG_FILING_EXTRA_CHARS` | — | `int` | `"4000"` | env-only | `server/lib/passage-retrieval.ts:1340` | — |
| `RETRIEVAL_REG_FILING_FORCE_CHUNKS` | `RETRIEVAL_REG_FILING_FORCE_CHUNKS` | — | `int` | `"2"` | env-only | `server/lib/passage-retrieval.ts:1339` | — |
| `RETRIEVAL_SECTION_BOOST` | `RETRIEVAL_SECTION_BOOST` | — | `float` | `"2.5"` | env-only | `server/lib/passage-retrieval.ts:1303` | — |
| `RETRIEVAL_SOURCE_ATTRIBUTION` | `RETRIEVAL_SOURCE_ATTRIBUTION` | — | `str` | `""` | env-only | `server/lib/analyzer.ts:5545` | — |
| `RETRIEVAL_SPECIFICITY_RESERVE_CHARS` | `RETRIEVAL_SPECIFICITY_RESERVE_CHARS` | — | `str` | `"0"` | env-only | `server/scripts/recall_test.ts:24` | — |
| `RETRIEVAL_TOPIC_PRIMARY_MIN_BM25` | `RETRIEVAL_TOPIC_PRIMARY_MIN_BM25` | — | `float` | `"0.0"` | env-only | `server/lib/passage-retrieval.ts:2288` | — |
| `RETRIEVAL_TOPIC_PRIMARY_MIN_CHARS` | `RETRIEVAL_TOPIC_PRIMARY_MIN_CHARS` | — | `int` | `"0"` | env-only | `server/lib/passage-retrieval.ts:2289` | — |
| `RETRIEVAL_TOPIC_PRIMARY_RESERVE_CHARS` | `RETRIEVAL_TOPIC_PRIMARY_RESERVE_CHARS` | — | `str` | `"120000"` | env-only | `server/lib/analyzer.ts:2268` | — |
| `RETRIEVAL_TOPIC_WEIGHT` | `RETRIEVAL_TOPIC_WEIGHT` | — | `float` | `"2.0"` | env-only | `server/lib/passage-retrieval.ts:1299` | — |
| `RUN_MANIFEST_ENABLED` | `RUN_MANIFEST_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/run-manifest.ts:374` | — |
| `RUN_WORKER` | `RUN_WORKER` | — | `bool-eq` | `"false"` | env-only | `server/index.ts:361` | — |
| `SAMPLE_COMPANY_IDS` | `SAMPLE_COMPANY_IDS` | — | `str-raw` | `null` | env-only | `server/scripts/requeue-sample.ts:23` | — |
| `SAMPLE_FRAMEWORK_ID` | `SAMPLE_FRAMEWORK_ID` | — | `int` | `"7"` | env-only | `server/scripts/requeue-sample.ts:21` | — |
| `SAMPLE_FULL_RESET` | `SAMPLE_FULL_RESET` | — | `bool-eq` | `"1"` | env-only | `server/scripts/requeue-sample.ts:49` | — |
| `SAMPLE_WORKSPACE_ID` | `SAMPLE_WORKSPACE_ID` | — | `int` | `"3"` | env-only | `server/scripts/requeue-sample.ts:20` | — |
| `SCORING_BASE_RATE_PRIOR` | `SCORING_BASE_RATE_PRIOR` | — | `bool-eq` | `"true"` | env-only | `server/lib/analyzer.ts:4838` | — |
| `SCORING_CANONICAL_RULE_GOVERNS` | `SCORING_CANONICAL_RULE_GOVERNS` | — | `bool-eq` | `"1"` | env-only | `server/lib/analyzer.ts:839` | — |
| `SCORING_CONTENT_RETRIES` | `SCORING_CONTENT_RETRIES` | — | `int` | `"2"` | env-only | `server/lib/analyzer.ts:5285` | — |
| `SCORING_FLIP_PRONE_TRACKS` | `SCORING_FLIP_PRONE_TRACKS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:2537` | — |
| `SCORING_PER_COMPANY_DOC_CAP` | `SCORING_PER_COMPANY_DOC_CAP` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:2003` | — |
| `SCORING_PHYSICAL_HAZARD_TERMS` | `SCORING_PHYSICAL_HAZARD_TERMS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:1009` | — |
| `SCORING_PHYSICAL_HAZARD_TRACKS` | `SCORING_PHYSICAL_HAZARD_TRACKS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:1023` | — |
| `SCORING_PROVIDER_RETRIES` | `SCORING_PROVIDER_RETRIES` | — | `int` | `"4"` | env-only | `server/lib/ai-providers.ts:1233` | — |
| `SCORING_RECENCY_WINDOW_YEARS` | `SCORING_RECENCY_WINDOW_YEARS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:2080` | — |
| `SCORING_REQUIRED_FOR_TRACKS` | `SCORING_REQUIRED_FOR_TRACKS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:1966` | — |
| `SCORING_REQ_LOG` | `SCORING_REQ_LOG` | — | `str` | `"all"` | env-only | `server/lib/ai-providers.ts:191` | — |
| `SCORING_SELF_CONSISTENCY` | `SCORING_SELF_CONSISTENCY` | — | `int` | `"3"` | env-only | `server/lib/analyzer.ts:4621` | — |
| `SCORING_STRICT_PROVIDER` | `SCORING_STRICT_PROVIDER` | — | `str` | `"true"` | env-only | `server/lib/ai-providers.ts:1226` | — |
| `SCORING_TOPIC_TERMS` | `SCORING_TOPIC_TERMS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:1162` | — |
| `SC_FORCE` | `SC_FORCE` | — | `bool-ne` | `"1"` | env-only | `server/scripts/selfconsistency_run.ts:99` | — |
| `SC_K` | `SC_K` | — | `int` | `"5"` | env-only | `server/scripts/selfconsistency_run.ts:60` | — |
| `SC_M` | `SC_M` | — | `int` | `"5"` | env-only | `server/scripts/selfconsistency_run.ts:61` | — |
| `SC_OUT_DIR` | `SC_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/selfconsistency_run.ts:49` | — |
| `SEARCH_TIMEOUT_MS` | `SEARCH_TIMEOUT_MS` | — | `str-raw` | `null` | env-only | `server/lib/discovery.ts:73` | — |
| `SEC_USER_AGENT` | `SEC_USER_AGENT` | — | `str` | `"CompanyIQ Research admin@pullcite.com"` | env-only | `server/lib/processor.ts:151` | — |
| `SERPER_API_KEY` | `SERPER_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/temporal-validation.ts:106` | — |
| `SERPER_RESOLVE_ENABLED` | `SERPER_RESOLVE_ENABLED` | — | `str` | `"false"` | env-only | `server/lib/discovery.ts:1141` | — |
| `SERP_API_KEY` | `SERP_API_KEY` | — | `str-raw` | `null` | env-only | `server/lib/temporal-validation.ts:107` | — |
| `SESSION_SECRET` | `SESSION_SECRET` | — | `str` | `"companyiq-v3-secret-change-in-production"` | env-only | `server/middleware/auth.ts:14` | — |
| `SINGLE_ACTIVE_BATCH` | `SINGLE_ACTIVE_BATCH` | — | `bool-ne` | `"false"` | env-only | `server/routes/api.ts:1383` | — |
| `SKIP_EXTRA_LLMS` | `SKIP_EXTRA_LLMS` | — | `bool-eq` | `"1"` | env-only | `server/scripts/variability_run.ts:135` | — |
| `SOURCE_SHA` | `SOURCE_SHA` | — | `str-raw` | `null` | env-only | `server/scripts/a5_replay_enqueue.ts:30` | — |
| `STAGE_PROFILE_BUFFER_MAX` | `STAGE_PROFILE_BUFFER_MAX` | — | `int` | `"5000"` | env-only | `server/lib/stage-profile-sink.ts:98` | — |
| `STAGE_PROFILE_FLUSH_MS` | `STAGE_PROFILE_FLUSH_MS` | — | `int` | `"5000"` | env-only | `server/lib/stage-profile-sink.ts:96` | — |
| `STAGE_PROFILE_FLUSH_ROWS` | `STAGE_PROFILE_FLUSH_ROWS` | — | `int` | `"200"` | env-only | `server/lib/stage-profile-sink.ts:97` | — |
| `STAGE_PROFILE_PERSIST_ENABLED` | `STAGE_PROFILE_PERSIST_ENABLED` | — | `str` | `"true"` | env-only | `server/lib/stage-profile-sink.ts:93` | — |
| `STALLED_BATCH_MIN_COMPANIES` | `STALLED_BATCH_MIN_COMPANIES` | — | `float` | `"3"` | env-only | `server/lib/stalled-batch.ts:19` | — |
| `STALLED_BATCH_MIN_FRACTION` | `STALLED_BATCH_MIN_FRACTION` | — | `float` | `"1.0"` | env-only | `server/lib/stalled-batch.ts:20` | — |
| `TEST_DRIVE_MAX_RUNS` | `TEST_DRIVE_MAX_RUNS` | — | `int` | `"5"` | env-only | `server/routes/framework-builder-v2.ts:2885` | — |
| `TEST_DRIVE_RUNS` | `TEST_DRIVE_RUNS` | — | `int` | `"3"` | env-only | `server/routes/framework-builder-v2.ts:2884` | — |
| `TRANSLATION_BLOCK_SIZE` | `TRANSLATION_BLOCK_SIZE` | — | `int` | `"6000"` | env-only | `server/lib/translation.ts:31` | — |
| `TRANSLATION_MAX_CHARS` | `TRANSLATION_MAX_CHARS` | — | `int` | `"120000"` | env-only | `server/lib/translation.ts:29` | — |
| `TRANSLATION_NONENGLISH_RATIO` | `TRANSLATION_NONENGLISH_RATIO` | — | `float` | `"0.10"` | env-only | `server/lib/translation.ts:27` | — |
| `TRANSLATION_PROVIDER` | `TRANSLATION_PROVIDER` | — | `str` | `"deepseek"` | env-only | `server/worker.ts:1841` | — |
| `TV_CONCURRENCY` | `TV_CONCURRENCY` | — | `int` | `"3"` | env-only | `server/scripts/thirdvote_run.ts:103` | — |
| `TV_FORCE` | `TV_FORCE` | — | `bool-ne` | `"1"` | env-only | `server/scripts/thirdvote_run.ts:143` | — |
| `TV_K` | `TV_K` | — | `int` | `"5"` | env-only | `server/scripts/thirdvote_run.ts:93` | — |
| `TV_M` | `TV_M` | — | `int` | `"5"` | env-only | `server/scripts/thirdvote_run.ts:94` | — |
| `TV_MAX_ATTEMPTS` | `TV_MAX_ATTEMPTS` | — | `int` | `"6"` | env-only | `server/scripts/thirdvote_run.ts:104` | — |
| `TV_MODELS` | `TV_MODELS` | — | `str-raw` | `null` | env-only | `server/scripts/thirdvote_run.ts:98` | — |
| `TV_OUT_DIR` | `TV_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/thirdvote_run.ts:82` | — |
| `U17_PROVENANCE_FILTER` | `U17_PROVENANCE_FILTER` | — | `bool-ne` | `"false"` | env-only | `server/lib/pipeline.ts:3150` | — |
| `U17_SCORING_TIME_GATE` | `U17_SCORING_TIME_GATE` | — | `str` | `""` | env-only | `server/lib/provenance-gate.ts:40` | — |
| `VAL_COMPANY_IDS` | `VAL_COMPANY_IDS` | — | `str` | `""` | env-only | `server/scripts/validate-enqueue.ts:23` | — |
| `VAL_FRAMEWORK_ID` | `VAL_FRAMEWORK_ID` | — | `int` | `"7"` | env-only | `server/scripts/validate-enqueue.ts:22` | — |
| `VAL_FULL_RESET` | `VAL_FULL_RESET` | — | `bool-eq` | `"1"` | env-only | `server/scripts/validate-enqueue.ts:24` | — |
| `VAL_STATS_ONLY` | `VAL_STATS_ONLY` | — | `bool-eq` | `"1"` | env-only | `server/scripts/validate-enqueue.ts:25` | — |
| `VAL_WORKSPACE_ID` | `VAL_WORKSPACE_ID` | — | `int` | `"3"` | env-only | `server/scripts/validate-enqueue.ts:21` | — |
| `VARIABILITY_REPEATS` | `VARIABILITY_REPEATS` | — | `str-raw` | `null` | env-only | `server/scripts/variability_run.ts:90` | — |
| `VARIANCE_GATE_STRICT` | `VARIANCE_GATE_STRICT` | — | `str` | `""` | env-only | `server/lib/framework-readiness.ts:110` | — |
| `VARIANCE_MAX_FLIP_RATE` | `VARIANCE_MAX_FLIP_RATE` | — | `float` | `"0.05"` | env-only | `server/lib/variance-harness.ts:19` | — |
| `VARIANCE_MAX_SCORE_STDDEV` | `VARIANCE_MAX_SCORE_STDDEV` | — | `float` | `"1.0"` | env-only | `server/lib/variance-harness.ts:20` | — |
| `VAR_COMPANIES_PATH` | `VAR_COMPANIES_PATH` | — | `str-raw` | `null` | env-only | `server/scripts/gate10_prep_compute_bench.ts:59` | — |
| `VAR_CORPUS_DIR` | `VAR_CORPUS_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/gate10_prep_compute_bench.ts:58` | — |
| `VAR_OUT_DIR` | `VAR_OUT_DIR` | — | `str-raw` | `null` | env-only | `server/scripts/variability_run.ts:65` | — |
| `VERDICT_STABILITY_K_BANDS` | `VERDICT_STABILITY_K_BANDS` | — | `str-raw` | `null` | env-only | `server/lib/scoring-fix-flags.ts:2592` | — |
| `WAF_PRIME_BUDGET_MS` | `WAF_PRIME_BUDGET_MS` | — | `int` | `"7000"` | env-only | `server/lib/processor.ts:2056` | — |
| `WORKER_CONCURRENCY` | `WORKER_CONCURRENCY` | — | `str` | `"10"` | env-only | `server/worker-main.ts:90` | — |
| `WORKER_ISOLATION_CHILD_NICE` | `WORKER_ISOLATION_CHILD_NICE` | — | `int` | `"10"` | env-only | `server/lib/job-isolation.ts:345` | — |
| `WORKER_ISOLATION_ENABLED` | `WORKER_ISOLATION_ENABLED` | — | `bool-eq` | `"true"` | env-only | `server/db.ts:28` | — |
| `WORKER_ISOLATION_EXIT_GRACE_MS` | `WORKER_ISOLATION_EXIT_GRACE_MS` | — | `int` | `"2000"` | env-only | `server/lib/job-isolation.ts:343` | — |
| `WORKER_ISOLATION_KILL_GRACE_MS` | `WORKER_ISOLATION_KILL_GRACE_MS` | — | `int` | `"10000"` | env-only | `server/lib/job-isolation.ts:342` | — |
| `WORKER_ISOLATION_PARENT_PG_RESERVE` | `WORKER_ISOLATION_PARENT_PG_RESERVE` | — | `int` | `"4"` | env-only | `server/db.ts:26` | — |
| `WORKER_ISOLATION_PARENT_POLL_MS` | `WORKER_ISOLATION_PARENT_POLL_MS` | — | `int` | `"250"` | env-only | `server/lib/job-child.ts:48` | — |
| `WORKER_ISOLATION_QUARANTINE_POLL_MS` | `WORKER_ISOLATION_QUARANTINE_POLL_MS` | — | `int` | `"5000"` | env-only | `server/lib/job-isolation.ts:269` | — |
| `WORKER_ISOLATION_REAP_WINDOW_MS` | `WORKER_ISOLATION_REAP_WINDOW_MS` | — | `int` | `"2000"` | env-only | `server/lib/job-isolation.ts:344` | — |
| `WORKER_ISOLATION_STARTUP_TIMEOUT_MS` | `WORKER_ISOLATION_STARTUP_TIMEOUT_MS` | — | `int` | `"120000"` | env-only | `server/lib/job-isolation.ts:347` | — |
| `WORKER_LOCK_DURATION_MS` | `WORKER_LOCK_DURATION_MS` | — | `int` | `"60000"` | env-only | `server/worker.ts:120` | — |
| `WORKER_MAX_STALLED_COUNT` | `WORKER_MAX_STALLED_COUNT` | — | `int` | `"2"` | env-only | `server/worker.ts:122` | — |
| `WORKER_RUN_CLEANUP` | `WORKER_RUN_CLEANUP` | — | `bool-eq` | `"true"` | env-only | `server/worker-main.ts:80` | — |
| `WORKER_STALLED_INTERVAL_MS` | `WORKER_STALLED_INTERVAL_MS` | — | `int` | `"30000"` | env-only | `server/worker.ts:121` | — |
| `X` | `X` | — | `str` | `"true"` | env-only | `server/lib/scoring-fix-flags.ts:7` | — |
| `ZERO_CORPUS_RERUN` | `ZERO_CORPUS_RERUN` | — | `bool-ne` | `"false"` | env-only | `server/lib/pipeline.ts:163` | — |
| `ZERO_CORPUS_STUB_MAX_CHARS` | `ZERO_CORPUS_STUB_MAX_CHARS` | — | `int` | `"500"` | env-only | `server/lib/pipeline.ts:4501` | — |
