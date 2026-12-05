/**
 * decision-trace.ts — WS-B (P1): per-decision traceability record.
 *
 * WHY (reviewer): every scored measure/cell must carry, and be able to EXPORT, a
 * complete, immutable record of WHAT governed the decision, so a run can be
 * audited and reproduced long after it was executed:
 *   - the run/analysis ID it belongs to;
 *   - an immutable framework hash (a content hash of the framework + its measures
 *     AS EXECUTED) plus the framework id/version;
 *   - the canonical rule ID + version + provenance + sourceField;
 *   - the selected clauses used;
 *   - the fallback-activation reason (when a strict fallback governed the bar);
 *   - the evidence passage bound to THIS decision (a quote tied to the clauses);
 *   - the validation status (flaggedForReview + a THREE-VALUED pass/fail/unknown).
 *
 * FAIL-LOUD: if a decision lacks a bound canonical rule, or a positive verdict has
 * no bound evidence passage, the `diagnostics` array records exactly why and the
 * validation status becomes "fail". The record is NEVER silently blanked — an
 * un-attributable decision is surfaced, not hidden.
 *
 * PURE / DB-FREE / NON-MUTATING: every function is pure over plain objects. Inputs
 * are never mutated; a NEW trace object is always returned. Nothing here is
 * framework/measure/company/topic-specific.
 */

import { createHash } from "crypto";
import { measureContentHash } from "./canonical-rule.js";
import type { CanonicalRuleTrace } from "./canonical-rule.js";

/** A single evidence passage bound to a decision (a verbatim quote + its source). */
export interface DecisionTraceEvidence {
  /**
   * Stable, content-derived passage ID (see {@link derivePassageId}): a short hash
   * of the normalized quote + its source URL/label. The SAME passage content yields
   * the SAME id across rebuilds, so a scored cell's pack can be matched/verified
   * offline. ADDITIVE — older persisted traces predate this field, so readers must
   * treat it as optional (`id?`) even though every new writer sets it.
   */
  id: string;
  quote: string;
  source: string;
  sourceUrl?: string;
  page?: number;
}

/** Three-valued validation status of the decision record (Kleene-style). */
export type DecisionValidationStatus = "pass" | "fail" | "unknown";

/** The complete, exportable, immutable per-decision traceability record. */
export interface DecisionTrace {
  /** Bump when the record shape changes; lets exporters/consumers migrate safely. */
  schemaVersion: 1;

  // ── Run / analysis + framework identity ──────────────────────────────────
  /** Run/analysis (batch) ID this decision belongs to; null for ad-hoc scoring. */
  runId: number | null;
  companyId: number;
  measureId: string;
  frameworkId: number;
  frameworkVersion: number | null;
  /** Immutable content hash of the framework + measures AS EXECUTED. */
  frameworkHash: string;
  /** Content hash of THIS measure's decision-relevant fields (staleness detection). */
  measureContentHash: string | null;

  // ── Canonical rule that governed the decision ────────────────────────────
  canonicalRule: {
    ruleId: string;
    ruleVersion: number;
    provenance: string;
    sourceField: string;
    /** The selected clauses that make up the canonical Yes-bar used here. */
    clausesUsed: string[];
    finalDecisionBasis: string;
  } | null;

  // ── Fallback activation ──────────────────────────────────────────────────
  /** True when the Yes-bar was derived ONLY from a strict fallback criterion. */
  fallbackActivated: boolean;
  /** Human-readable reason a fallback governed the bar; null when it did not. */
  fallbackReason: string | null;

  // ── Decision + bound evidence ────────────────────────────────────────────
  verdict: string;
  /** Evidence passages bound to THIS decision (diagnostic sidecar quotes excluded). */
  evidencePassages: DecisionTraceEvidence[];
  /**
   * Deterministic content hash of the FULL ORDERED evidence pack bound to this
   * decision (see {@link computeEvidencePackHash}): a sha256 over the ordered list
   * of passage IDs. Lets the exact pack that produced this score be verified
   * offline — identical ordered packs hash identically; any change in pack content
   * or passage ORDER changes the hash. "" for a decision with no bound passages.
   * ADDITIVE — older persisted traces predate this field; readers must tolerate its
   * absence.
   */
  evidencePackHash: string;
  /** The clauses the bound evidence is tied to (the canonical rule's clausesUsed). */
  evidenceBoundToClauses: string[];
  /** Any operator override recorded on the decision (never mutates the outcome). */
  override: string | null;

  // ── Validation ───────────────────────────────────────────────────────────
  validation: {
    flaggedForReview: boolean;
    status: DecisionValidationStatus;
  };

  /** FAIL-LOUD: concrete reasons the record could not be fully attributed. Empty
   *  array when the decision is fully bound; NEVER left undefined/blank. */
  diagnostics: string[];

  // ── Cascade voting detail (additive; written by the scoreWithCascade path) ──
  /** The per-grader cascade voting detail as computed at scoring time: the stage
   *  reached, the providers actually used, the per-provider votes/verdicts, and
   *  (for arbitrated cells) which side the arbiter sided with. Persisted so future
   *  analysis need not reconstruct it from the model_id string. Absent when the
   *  measure was not scored via the cascade path. */
  cascade?: CascadeTrace;
  /** The grader-provenance label (e.g. "deepseek+glm-4.6-zai",
   *  "...+gpt5-arbiter(arbiter->deepseek)") mirroring measure_scores.model_id,
   *  captured here so consumers need not re-parse model_id. Absent when unknown. */
  gradedBy?: string;
}

/** Cascade voting detail persisted inside a {@link DecisionTrace}. Shape mirrors
 *  the `_cascade` structure built by scoreWithCascade in analyzer.ts. Kept loose
 *  (extra fields allowed) so the analyzer can attach telemetry (e.g.
 *  `downgradeSuppressed`) without a type change here. */
export interface CascadeTrace {
  /** Cascade stage that produced the final verdict: "agreed" | "3-way" |
   *  "arbiter-majority" (and any future stage label). */
  stage?: string;
  /** The providers actually used to grade this cell, in order. Under PR #87 these
   *  reflect the ACTUAL answering provider rather than the configured one. */
  providers?: string[];
  /** The per-provider votes/verdicts collected during the cascade. Kept
   *  `unknown[]` (not `CascadeVote[]`) ON PURPOSE for backward compatibility:
   *  traces persisted before the cited-passage change carry bare numeric scores
   *  here, so consumers must tolerate both shapes. New writers use {@link
   *  CascadeVote}. */
  votes?: unknown[];
  /** For arbitrated (3-way / arbiter-majority) cells, which side the arbiter
   *  sided with. Absent when no arbiter ran. */
  arbiterSidedWith?: string;
  /** Allow additive analyzer telemetry (e.g. downgradeSuppressed) without a type
   *  change. */
  [key: string]: unknown;
}

/** One grader's vote within {@link CascadeTrace.votes}, as written by the current
 *  scoreWithCascade path. Additive over the older bare-number shape: `score` is
 *  the numeric score that used to live directly in `votes[]`, now carried inside
 *  the entry alongside the human-readable `verdict`, the grading `provider`, and
 *  — new (cascade-votes PR p5) — the evidence passages THAT grader cited plus a
 *  count of its quotes that matched no pack passage. All fields are optional so a
 *  consumer can read whichever it needs; extra fields are tolerated. Readers must
 *  still handle legacy entries that are a bare number rather than this object. */
export interface CascadeVote {
  /** The grader whose vote this is (positionally mirrors CascadeTrace.providers). */
  provider?: string;
  /** Human-readable verdict for this grader's score (e.g. "Yes" / "No"). */
  verdict?: string;
  /** The numeric score this grader returned (what `votes[]` held pre-change). */
  score?: number;
  /** Document-segment passage IDs this grader cited (see deriveCitedPassageIds in
   *  evidence-gate.ts). Empty array when the grader cited nothing matchable. */
  citedPassageIds?: string[];
  /** This grader's non-diagnostic quotes that matched no pack passage. */
  unmatchedQuoteCount?: number;
  [key: string]: unknown;
}

/** Minimal framework shape needed to compute the immutable framework hash. */
export interface FrameworkHashInput {
  id: number;
  version?: number | null;
  topicTerm?: string | null;
  topicSynonyms?: string[] | null;
}

/**
 * Compute the IMMUTABLE framework-content hash for a run: a stable digest of the
 * framework's identity/topic anchoring plus the per-measure decision-relevant
 * content hashes of every measure AS EXECUTED (in the order supplied). Reuses the
 * same `measureContentHash` the canonical rule uses, so the framework hash moves
 * in lockstep with the per-measure hashes. Pure; order-sensitive by design (a
 * reordered measure set is a different executed framework).
 */
export function computeFrameworkContentHash(framework: FrameworkHashInput, measures: any[]): string {
  const measureHashes = (Array.isArray(measures) ? measures : []).map((m) => measureContentHash(m));
  const payload = {
    frameworkId: framework?.id ?? null,
    frameworkVersion: framework?.version ?? null,
    topicTerm: framework?.topicTerm ?? null,
    topicSynonyms: Array.isArray(framework?.topicSynonyms) ? framework!.topicSynonyms : null,
    measureHashes,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);
}

/** A diagnostic sidecar quote (never real evidence) — excluded from bound evidence. */
function isDiagnosticQuote(q: { sourceUrl?: string } | null | undefined): boolean {
  const u = (q?.sourceUrl || "").trim().toLowerCase();
  return u.startsWith("diag://");
}

const POSITIVE_VERDICTS = new Set(["Yes", "Partial"]);
const INDETERMINATE_VERDICTS = new Set(["Insufficient evidence", "Scoring error"]);

// ── Stable passage IDs + deterministic evidence-pack hash (offline replay) ────
//
// WHY: decision_trace.evidencePassages historically stored only {quote, source,
// sourceUrl}. That is lossy for offline replay — a cell's exact evidence pack
// cannot be matched/verified later because rebuilt packs differ from the original.
// These helpers add (a) a stable, content-derived ID per passage, and (b) a
// deterministic hash of the full ORDERED pack, so the exact pack that produced a
// score can be reconstructed and verified offline.
//
// Both are PURE / DB-FREE and reuse the module's existing sha256 approach
// (`createHash`, as in computeFrameworkContentHash and prep-compute-cache's
// buildVerdictCacheKey). Field separator U+0001 never appears in a quote/URL or a
// sha256 hex digest, so distinct inputs cannot alias to the same joined string.

/** Separator that cannot appear in a quote, URL, or sha256 hex digest. */
const PASSAGE_FIELD_SEP = "\u0001";

/**
 * Normalize passage text for hashing: trim and collapse all runs of whitespace
 * (incl. newlines/tabs introduced by PDF flattening or re-chunking) to a single
 * space. This makes the ID robust to cosmetic whitespace differences between the
 * original pack and a rebuilt one, while remaining content-faithful.
 */
function normalizePassageText(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Normalize a passage source/URL for hashing: trim + lowercase (URLs/labels are
 *  case-insensitive for identity purposes here). */
function normalizePassageSource(s: string | null | undefined): string {
  return (s ?? "").trim().toLowerCase();
}

/**
 * Derive a STABLE, content-derived passage ID from a quote + its source. The same
 * normalized (quote, sourceUrl||source) pair always yields the same ID, so a
 * passage keeps its ID across pack rebuilds (enabling offline replay matching).
 * Returns a 16-hex-char digest prefixed `p:` (e.g. "p:1a2b3c4d5e6f7a8b").
 * Pure; never throws.
 */
export function derivePassageId(passage: {
  quote?: string | null;
  text?: string | null;
  source?: string | null;
  sourceUrl?: string | null;
}): string {
  const quote = normalizePassageText(passage.quote ?? passage.text);
  // Prefer the URL as the source identity; fall back to the human-readable source.
  const src = normalizePassageSource(passage.sourceUrl ?? passage.source);
  const payload = `${quote}${PASSAGE_FIELD_SEP}${src}`;
  return "p:" + createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Compute the DETERMINISTIC hash of the full ORDERED evidence pack from its
 * passage IDs (in order). Identical ordered ID lists hash identically; any change
 * to the passages OR their order changes the hash. Returns a 32-hex-char sha256
 * digest, or "" for an empty pack (no bound passages). Pure; never throws.
 */
export function computeEvidencePackHash(passageIds: string[]): string {
  if (!Array.isArray(passageIds) || passageIds.length === 0) return "";
  return createHash("sha256")
    .update(passageIds.join(PASSAGE_FIELD_SEP))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Build the per-decision traceability record for one scored measure. Pure; safe on
 * the scoring/persistence path. `canonicalRuleTrace` is the trace already attached
 * to the MeasureResult (see canonical-rule.buildCanonicalRuleTrace); `frameworkHash`
 * is the run-level immutable hash from computeFrameworkContentHash. FAIL-LOUD:
 * missing rule/evidence is recorded in `diagnostics`, never silently dropped.
 */
export function buildDecisionTrace(input: {
  companyId: number;
  measureId: string;
  verdict: string;
  quotes?: Array<{ text: string; source: string; sourceUrl?: string; page?: number }> | null;
  canonicalRuleTrace?: CanonicalRuleTrace | null;
  runId?: number | null;
  frameworkId: number;
  frameworkVersion?: number | null;
  frameworkHash: string;
  override?: string | null;
}): DecisionTrace {
  const trace = input.canonicalRuleTrace ?? null;
  const diagnostics: string[] = [];

  // Bind ONLY real evidence passages (drop diagnostic sidecar quotes). Each passage
  // gets a STABLE content-derived id (derivePassageId) so the pack can be matched
  // offline; the order is preserved for the pack hash below.
  const evidencePassages: DecisionTraceEvidence[] = (input.quotes || [])
    .filter((q) => q && typeof q.text === "string" && q.text.trim().length > 0 && !isDiagnosticQuote(q))
    .map((q) => ({
      id: derivePassageId({ quote: q.text, source: q.source, sourceUrl: q.sourceUrl }),
      quote: q.text,
      source: q.source,
      ...(q.sourceUrl ? { sourceUrl: q.sourceUrl } : {}),
      ...(typeof q.page === "number" ? { page: q.page } : {}),
    }));

  // Deterministic hash of the full ORDERED pack (over the passage IDs in order), so
  // the exact evidence pack that produced this score can be verified offline.
  const evidencePackHash = computeEvidencePackHash(evidencePassages.map((p) => p.id));

  // FAIL-LOUD 1: a decision must have a bound canonical rule.
  if (!trace) {
    diagnostics.push(
      "No canonical rule trace bound to this decision — the Yes-bar that governed it cannot be attributed.",
    );
  }

  // FAIL-LOUD 2: a positive verdict must have at least one bound evidence passage.
  const isPositive = POSITIVE_VERDICTS.has(input.verdict);
  if (isPositive && evidencePassages.length === 0) {
    diagnostics.push(
      `Positive verdict ("${input.verdict}") has no bound evidence passage — the evidence-to-decision binding is missing.`,
    );
  }

  const fallbackActivated = trace?.provenance === "fallback-derived";
  const fallbackReason = fallbackActivated
    ? trace?.finalDecisionBasis ??
      "Yes-bar derived only from a strict fallback criterion (no substantive criterion present)."
    : null;

  const flaggedForReview = trace?.flaggedForReview ?? false;

  // Three-valued validation status:
  //   fail    → a fail-loud integrity problem was recorded above
  //   unknown → the rule was flagged for review, or the verdict is indeterminate
  //   pass    → fully bound, not flagged, and a determinate verdict
  let status: DecisionValidationStatus;
  if (diagnostics.length > 0) {
    status = "fail";
  } else if (flaggedForReview || INDETERMINATE_VERDICTS.has(input.verdict)) {
    status = "unknown";
  } else {
    status = "pass";
  }

  return {
    schemaVersion: 1,
    runId: input.runId ?? null,
    companyId: input.companyId,
    measureId: input.measureId,
    frameworkId: input.frameworkId,
    frameworkVersion: input.frameworkVersion ?? null,
    frameworkHash: input.frameworkHash,
    measureContentHash: trace?.frameworkHash ?? null,
    canonicalRule: trace
      ? {
          ruleId: trace.ruleId,
          ruleVersion: trace.ruleVersion,
          provenance: trace.provenance,
          sourceField: trace.sourceField,
          clausesUsed: trace.clausesUsed ?? [],
          finalDecisionBasis: trace.finalDecisionBasis,
        }
      : null,
    fallbackActivated,
    fallbackReason,
    verdict: input.verdict,
    evidencePassages,
    evidencePackHash,
    evidenceBoundToClauses: trace?.clausesUsed ?? [],
    override: input.override ?? trace?.override ?? null,
    validation: { flaggedForReview, status },
    diagnostics,
  };
}

// ── Cascade voting detail persisted into decision_trace (additive) ────────────
/**
 * Pure: merge the cascade voting detail (`_cascade`) and the grader-provenance
 * label (`_gradedBy`) into a decision_trace jsonb value WITHOUT overwriting any
 * existing trace data. Returns the (possibly new) trace object.
 *
 * - `cascade` is written to `trace.cascade` only when it is a non-null, non-array
 *   object (the `_cascade` structure built by scoreWithCascade).
 * - `gradedBy` is written to `trace.gradedBy` only when it is a non-empty string.
 * - A no-op (returns the trace unchanged, aside from the object copy) when neither
 *   value is usable. Tolerant of a null/undefined/non-object trace (starts fresh).
 *
 * This only ADDS fields; `evidencePassages`, `diagnostics`, `selfConsistencyVote`
 * and every other existing field are preserved. Mirrors
 * withSelfConsistencyVoteInTrace in scoring-fix-flags.ts.
 */
export function withCascadeInTrace(
  trace: unknown,
  cascade: unknown,
  gradedBy: unknown,
): unknown {
  const cascadeUsable =
    cascade !== null && typeof cascade === "object" && !Array.isArray(cascade);
  const gradedByStr = typeof gradedBy === "string" ? gradedBy.trim() : "";
  if (!cascadeUsable && gradedByStr === "") return trace;
  const base: Record<string, unknown> =
    trace && typeof trace === "object" && !Array.isArray(trace)
      ? { ...(trace as Record<string, unknown>) }
      : {};
  if (cascadeUsable) base.cascade = cascade;
  if (gradedByStr !== "") base.gradedBy = gradedByStr;
  return base;
}
