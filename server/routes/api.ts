import { Router, Request, Response } from "express";
import multer from "multer";
import * as storage from "../storage.js";
import { requireWorkspace, getSessionContext } from "../middleware/auth.js";
import { addBatchJobs, removeBatchJobs, getQueueStats } from "../queue.js";
import { cancelBatch, enqueueReliabilityFinalizer, finalizeBatchAndSave, saveBatchSnapshot } from "../worker.js";
import { markJobAborted } from "../cancellation.js";
// A9 / WP15 (truthful publication). The canonical reader view: when the policy is
// not `passthrough` the stored per-cell publication records are rendered through
// the single toPublicationView accessor so API/UI can never diverge from the
// other surfaces (PU01 / CV07). At the default `passthrough` this is a no-op.
import { toPublicationView, resolvePublicationPolicy } from "../lib/truthful-publication.js";
import { cancelTrace } from "../lib/runtime-diag.js";
import {
  getAllPausedProviders,
  buildOperationalStatus,
  resumeProvider,
  getConfiguredFallbackOrder,
} from "../lib/provider-resilience.js";
import { getAvailableProviders, getProviderStatus, listProviderNames } from "../lib/ai-providers.js";
import { resetProvider as resetCreditBreaker, isProviderTripped, clearCreditAlert } from "../lib/credit-breaker.js";
import { detectScoreAnomalies } from "../lib/anomaly-detection.js";
import { db } from "../db.js";
import { sql } from "drizzle-orm";
import { assertProductionFingerprint, computeRecoveryLabels, deploymentFingerprintFromEnvironment, isTerminalLifecycleState, type DeploymentFingerprint } from "../lib/reliability.js";
import { analyzeCompanyMeasures } from "../lib/analyzer.js";
import { loadPriceTable, lookupPrice, computeCost } from "../lib/llm-usage.js";
import { runMeasureDesignDiagnostic } from "../lib/measure-design-diagnostic.js";
import { normalizeVerdict, isMet, normalizedScore, computeCompanyScore } from "../../shared/verdict.js";
import { gateRationaleSyncEnabled } from "../lib/scoring-fix-flags.js";
import { extractVerdictOverrideReason } from "../lib/verdict-override.js";
// WP02/A1 (additive): explicit research-state accounting. Pure derivation —
// never affects scores/verdicts; attached to responses as metadata only.
import { buildManifest, deriveResearchStatus, researchStatusCsvColumns, deriveEvidenceCompleteness, deriveQuoteReuse } from "../../shared/research-state.js";
// RC1: checklist embedding content check flags (central scoring-fix flags module).
import { rc1EmbeddingContentCheckEnabled, rc1ChecklistContentFetchChars, p1CorpusRefreshEndpointEnabled, frameworkLineageFreezeEnabled, freezeFrameworkKey, csvRunManifestExportEnabled, scoringVoteExportEnabled, attributionManualDomainsAtGateEnabled, pinnedDocumentsEnabled, unionOwnDomains, normalizeDomain, snapshotNonDefaultScoringFixFlags, formatVoteString, runHeaderFullFlagSnapshotEnabled, readSelfConsistencyVoteFromTrace, checklistSourceTypeClassifyEnabled, confidenceFlagsExportEnabled } from "../lib/scoring-fix-flags.js";
// Read-only retrieval confidence flags (own-document discovery/starvation signals).
// Single source of truth shared with the per-company UI so both compute identically.
import { computeRetrievalConfidenceFlags, RETRIEVAL_CONFIDENCE_CSV_HEADERS } from "../../shared/retrieval-confidence.js";
// BUG 6 helper: reused to decide whether a measure carries first-party (non
// third-party-host) evidence when deriving the BUG 2 insufficient-evidence label.
import { isThirdPartyHost } from "../lib/eligibility-flags.js";
// CHANGE 7: the scorer's source-type classifier, injected into the checklist builder.
import { detectSourceTypes } from "../lib/discovery.js";
import { buildEvidenceFunnel } from "../lib/evidence-funnel.js";
import { runCompletenessValidator } from "../lib/framework-completeness.js";
import { frameworkReadiness, computeOnboardingReadiness } from "../lib/framework-readiness.js";
import { frameworkOnboardingGateEnabled } from "../lib/scoring-fix-flags.js";
import { computeVarianceReport } from "../lib/variance-harness.js";
import { FRAMEWORK_READINESS_GATE, STALLED_BATCH_REQUEUE, VARIANCE_HARNESS, FROZEN_CORPUS_DEV } from "../lib/robustness-flags.js";
export const apiRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

// All API routes require workspace context
apiRouter.use(requireWorkspace);

// ─── QA Worklist ────────────────────────────────────────────────────────────
// Residual companies that exhausted bounded auto-re-examination and are flagged
// for human review (discoveryDiagnostics.qaFlag.flagged = true). Read-only.
apiRouter.get("/qa/worklist", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const companies = await storage.getCompanies(workspaceId);
    const items = companies
      .filter((c: any) => {
        const d = c.discoveryDiagnostics;
        return d && typeof d === "object" && d.qaFlag && d.qaFlag.flagged === true;
      })
      .map((c: any) => {
        const d = c.discoveryDiagnostics || {};
        const fc = d.fetchCoverage || {};
        return {
          id: c.id,
          name: c.name,
          analysisStatus: c.analysisStatus,
          totalScore: c.totalScore,
          qaReason: d.qaFlag?.reason ?? null,
          flaggedAt: d.qaFlag?.flaggedAt ?? null,
          autoReexamAttempts: d.autoReexam?.count ?? 0,
          reconcileAttempts: d.reconcile?.count ?? 0,
          documentsDiscovered: fc.documentsDiscovered ?? null,
          documentsFetched: fc.documentsFetched ?? null,
          documentsDead: fc.documentsDead ?? null,
          fetchRatio: fc.fetchRatio ?? null,
          lowEvidence: fc.lowEvidence ?? null,
        };
      })
      .sort((a: any, b: any) => (a.documentsFetched ?? 0) - (b.documentsFetched ?? 0));
    res.json({ count: items.length, items });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Companies ──────────────────────────────────────────────────────────────

apiRouter.get("/companies", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const companies = await storage.getCompanies(workspaceId);

    const total = companies.length;
    const completed = companies.filter((c) => c.analysisStatus === "completed").length;
    const scores = companies.filter((c) => c.totalScore !== null).map((c) => c.totalScore!);
    const avgScore = scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : 0;

    res.json({
      companies,
      stats: { total, completed, avgScore },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/companies/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const company = await storage.getCompanyById(parseInt(req.params.id), workspaceId);
    if (!company) return res.status(404).json({ error: "Company not found" });

    const rawScores = await storage.getMeasureScores(company.id);
    const documents = await storage.getAcceptedDocuments(company.id);

    // ─── Binary scoring + Task 2 field enrichment (read boundary) ─────────────
    // This endpoint is the single read boundary for a company's per-measure
    // results. We normalize EXISTING stored data on output (no destructive
    // migration) so any legacy "Partial" verdict/0.5 score is presented as a
    // binary "No"/0, and we recompute the company's aggregate score + met count
    // over ANSWERED (non-abstained) measures from the normalized values so the
    // dashboard cards reflect binary scoring for old and new runs alike.
    //
    // We also attach a generic, topic-agnostic `requirementsToScoreYes` string to
    // each measure, pulled from the framework's stored measure definition
    // (substantiveDefinition → fallbackYesCriterion → definition), for the slim
    // per-company detail view. No hardcoding — works for every framework.
    const frameworkIds = Array.from(
      new Set(rawScores.map((s: any) => s.frameworkId).filter((id: any) => id != null))
    );
    const measureDefByFramework = new Map<number, Map<string, any>>();
    // Issue 5 (part 2): collect the framework-declared required doc types across
    // all frameworks this company was assessed under, to drive the generic
    // essential-document checklist (no hardcoded company/topic strings).
    const requiredDocTypesSet = new Set<string>();
    for (const fid of frameworkIds) {
      const measures = await storage.getFrameworkMeasures(fid as number);
      const byMeasureId = new Map<string, any>();
      for (const m of measures) byMeasureId.set(m.measureId, m);
      measureDefByFramework.set(fid as number, byMeasureId);
      try {
        const fw = await storage.getFrameworkById(fid as number, workspaceId);
        const rdt = ((fw as any)?.requiredDocTypes as string[] | null) || [];
        for (const d of rdt) if (typeof d === "string" && d.trim()) requiredDocTypesSet.add(d.trim());
      } catch { /* framework lookup is best-effort; checklist is additive */ }
    }
    const requirementsToScoreYes = (def: any): string | null => {
      if (!def) return null;
      const candidate =
        (typeof def.substantiveDefinition === "string" && def.substantiveDefinition.trim()) ||
        (typeof def.fallbackYesCriterion === "string" && def.fallbackYesCriterion.trim()) ||
        (typeof def.definition === "string" && def.definition.trim()) ||
        "";
      return candidate.length > 0 ? candidate : null;
    };

    // 1.5 (GATE_RATIONALE_SYNC): when on, surface the controlling override reason in
    // a dedicated field, independent of the 600-char evidenceSummary slice. It is
    // extracted from the durable [OVERRIDE: …] marker the gate prefixed onto the
    // persisted evidenceSummary (no new DB column). No-op when the flag is off.
    const syncOn = gateRationaleSyncEnabled();
    const scores = rawScores.map((s: any) => {
      const def = measureDefByFramework.get(s.frameworkId)?.get(s.measureId);
      return {
        ...s,
        verdict: normalizeVerdict(s.verdict),
        score: normalizedScore(s.verdict, s.score),
        requirementsToScoreYes: requirementsToScoreYes(def),
        ...(syncOn ? { verdictOverrideReason: extractVerdictOverrideReason(s.evidenceSummary) } : {}),
      };
    });

    // Recompute aggregates via the SINGLE canonical aggregator (shared/verdict.ts)
    // so the screen, the saved score, and the CSV export all agree. Binary only;
    // "answered" excludes backfilled AND abstained/insufficient-evidence measures.
    const cs = computeCompanyScore(scores);
    // Kept for downstream evidence-completeness derivation (same semantics).
    const answered = scores.filter((s: any) => !s.abstained);
    const met = answered.filter((s: any) => isMet(s.verdict, s.score));
    const enrichedCompany = {
      ...company,
      totalScore: cs.answeredCount > 0 ? cs.totalScorePct : company.totalScore,
      measuresMetCount: cs.measuresMet,
      // Additive API fields so callers can surface all three numbers.
      coveragePct: cs.coveragePct,
      strictScorePct: cs.strictScorePct,
    };

    // WP02/A1 (additive): derive explicit research status at read time from the
    // same documents already loaded. Pure derivation — never reads/changes any
    // score/verdict. Returned as an additive field so the UI renders the SAME
    // status as CSV/export/share (CV07).
    // RC1: thread capped umbrella body content so the checklist can confirm an
    // embeddable disclosure is actually PRESENT inside a retrieved umbrella report
    // (never a bare "found" by title alone). Best-effort: if the content read
    // fails, the checklist falls back to not_found for unconfirmed embeddings.
    const rc1ContentCheck = rc1EmbeddingContentCheckEnabled();
    let documentsForChecklist: any[] = documents as any;
    if (rc1ContentCheck) {
      try {
        const contentMap = await storage.getAcceptedDocContentMap(company.id, rc1ChecklistContentFetchChars());
        documentsForChecklist = (documents as any[]).map((d) => ({
          ...d,
          content: contentMap.get(Number(d.id)) ?? null,
        }));
      } catch {
        /* content read is best-effort; checklist degrades to not_found safely */
      }
    }
    const researchStatus = deriveResearchStatus({
      documents: documentsForChecklist as any,
      manifest: buildManifest({
        entityBoundary: company.name,
        requiredDocTypes: requiredDocTypesSet.size > 0 ? Array.from(requiredDocTypesSet) : undefined,
      }),
      checklistOptions: {
        embeddingContentCheck: rc1ContentCheck,
        // CHANGE 7 (default off): classify each checklist item with the same
        // source-type classifier the scorer uses, and gate "Comprehensive" on both
        // an annual report and a sustainability/climate report being present.
        sourceTypeClassify: checklistSourceTypeClassifyEnabled(),
        classifySourceTypes: (u: string, t: string) =>
          Array.from(detectSourceTypes(u, t, requiredDocTypesSet.size > 0 ? Array.from(requiredDocTypesSet) : [])),
      },
    });

    // Evidence funnel (§3, additive/display-only): per-stage counts + the
    // same-domain-third-party provenance-health signal. Computed from ALL
    // document rows (not just gate-accepted) grouped by source_type/gate_verdict,
    // plus the authoritative fetchCoverage snapshot for discovered/fetched/dead.
    // Does not change scoring.
    let evidenceFunnel: any = null;
    try {
      const allDocs = await storage.getAllDocumentsForFunnel(company.id);
      const fetchCoverage =
        ((company as any).discoveryDiagnostics as any)?.fetchCoverage ?? null;
      evidenceFunnel = buildEvidenceFunnel(allDocs as any, company as any, fetchCoverage);
    } catch {
      /* funnel is additive/best-effort; never block the company read */
    }

    // BUG 2 (additive, display-only): distinguish a confident 0% from a retrieval
    // gap ("insufficient evidence"). NEVER changes totalScore/verdicts. Counts a
    // measure as carrying first-party evidence when it has >=1 real quote whose
    // host is NOT a known third-party news/analyst/aggregator domain.
    let evidenceCompleteness: any = null;
    try {
      const essentialChecklist = (researchStatus as any)?.essentialChecklist || [];
      const essentialTotalCount = essentialChecklist.length;
      // RC1: an `embedded` disclosure (confirmed inside an umbrella report body)
      // counts as present, exactly like a standalone `found` document.
      const essentialFoundCount = essentialChecklist.filter((i: any) => i?.status === "found" || i?.status === "embedded").length;
      const DIAG_PREFIX = "diag://";
      const hasFirstPartyEvidence = (s: any): boolean =>
        (s?.quotes || []).some((q: any) => {
          const text = (q?.text || "").trim();
          const url = (q?.sourceUrl || "").trim();
          if (!text || !url) return false;
          if (url.toLowerCase().startsWith(DIAG_PREFIX)) return false;
          return !isThirdPartyHost(url);
        });
      const measuresWithFirstPartyEvidence = answered.filter(hasFirstPartyEvidence).length;
      evidenceCompleteness = deriveEvidenceCompleteness({
        answeredCount: answered.length,
        metCount: met.length,
        essentialFoundCount,
        essentialTotalCount,
        measuresWithFirstPartyEvidence,
      });
    } catch {
      /* additive/best-effort; never block the company read */
    }

    // BUG 4 (additive, display-only): cross-measure quote-reuse advisory over the
    // POSITIVE (Yes/Partial) measures — the same passage "proving" several measures.
    let quoteReuse: any = null;
    try {
      const DIAG_PREFIX = "diag://";
      const positive = scores.filter((s: any) => isMet(s.verdict, s.score));
      quoteReuse = deriveQuoteReuse(
        positive.map((s: any) => ({
          measureId: (s.measureId ?? "").toString(),
          quoteTexts: (s?.quotes || [])
            .filter((q: any) => (q?.sourceUrl || "").toLowerCase().indexOf(DIAG_PREFIX) !== 0)
            .map((q: any) => q?.text),
        })),
      );
    } catch {
      /* additive/best-effort; never block the company read */
    }

    // Read-only retrieval confidence flags (own-document discovery/starvation
    // signals). Computed via the SHARED helper so the per-company UI and the CSV
    // export produce IDENTICAL booleans. Always attached (display-only, additive);
    // never affects any score/verdict. The flags need per-doc char lengths, which
    // getAcceptedDocuments does not carry, so resolve them with one SELECT-only
    // query. Best-effort: on any failure the field is omitted and the UI shows no
    // chips (never a false positive).
    let retrievalConfidence: any = null;
    try {
      const lRes = await db.execute(sql`
        SELECT d.url AS url,
               COALESCE(dc.content_length, length(d.content), 0) AS len
        FROM documents d
        LEFT JOIN document_content dc ON dc.id = d.content_id
        WHERE d.company_id = ${company.id} AND d.gate_verdict = 'accept'
      `);
      const corpusDocs = (lRes.rows as any[])
        .filter((lr) => lr && lr.url)
        .map((lr) => ({ url: String(lr.url), lengthChars: Number(lr.len) || 0 }));
      retrievalConfidence = computeRetrievalConfidenceFlags({
        companyDomain: (company as any).domain ?? null,
        documents: corpusDocs,
        measureScores: scores,
        // Manifest fallback so OLDER results that predate the diag sidecar — e.g. the
        // 565 batch-2270 empty-corpus companies — are still flagged. The derived
        // researchStatus carries coverage.retrieved (0 for an empty corpus), and the
        // measureScores carry the backfilled/not_assessed empty-corpus signature.
        researchStatus: (researchStatus as any) ?? null,
      });
    } catch {
      /* additive/best-effort; never block the company read */
    }

    res.json({ company: enrichedCompany, scores, documents, researchStatus, evidenceFunnel, evidenceCompleteness, quoteReuse, retrievalConfidence });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/companies", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const company = await storage.createCompany({ ...req.body, workspaceId });
    res.json(company);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.patch("/companies/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const company = await storage.updateCompany(parseInt(req.params.id), workspaceId, req.body);
    res.json(company);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/companies/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    await storage.deleteCompany(parseInt(req.params.id), workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Reset a single company (clear scores, status, summary)
apiRouter.post("/companies/:id/reset", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const companyId = parseInt(req.params.id);
    await storage.clearMeasureScores(companyId);
    // Also clear dead documents so fresh discovery can find better sources
    await storage.clearDiscoveredDocuments(companyId);
    await storage.updateCompany(companyId, workspaceId, { analysisStatus: "idle", totalScore: null, summary: null });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Reset all companies in a list
apiRouter.post("/lists/:id/reset", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listId = parseInt(req.params.id);
    const list = await storage.getListById(listId, workspaceId);
    if (!list) return res.status(404).json({ error: "List not found" });
    const resetCount = await storage.resetListCompanies(listId, workspaceId);
    res.json({ success: true, resetCount, listName: list.name });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Reset all companies in workspace (soft: keeps ok documents)
apiRouter.post("/companies/reset-all", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const resetCount = await storage.resetAllCompanies(workspaceId);
    res.json({ success: true, resetCount });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Full reset a single company (purge ALL documents including ok)
apiRouter.post("/companies/:id/full-reset", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const companyId = parseInt(req.params.id);
    await storage.clearMeasureScores(companyId);
    await storage.fullResetCompanyDocuments(companyId);
    await storage.updateCompany(companyId, workspaceId, {
      analysisStatus: "idle", totalScore: null, summary: null,
      measuresMetCount: null, measuresTotalCount: null, discoveryDiagnostics: null
    } as any);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Full reset all companies in a list (purge ALL documents)
apiRouter.post("/lists/:id/full-reset", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listId = parseInt(req.params.id);
    const list = await storage.getListById(listId, workspaceId);
    if (!list) return res.status(404).json({ error: "List not found" });
    // Guard: reject reset if any batch is currently in-flight for this list
    const activeBatches = await storage.getActiveBatchesForList(listId, workspaceId);
    if (activeBatches.length > 0) {
      return res.status(409).json({
        error: "Cannot reset while a batch is in-flight",
        activeBatchIds: activeBatches.map((b: any) => b.id),
        hint: "Wait for the batch to complete or cancel it first."
      });
    }
    const resetCount = await storage.fullResetListCompanies(listId, workspaceId);
    res.json({ success: true, resetCount, listName: list.name });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Full reset all companies in workspace (purge ALL documents)
apiRouter.post("/companies/full-reset-all", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const resetCount = await storage.fullResetAllCompanies(workspaceId);
    res.json({ success: true, resetCount });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Company Lists ──────────────────────────────────────────────────────────

apiRouter.get("/lists", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const lists = await storage.getCompanyLists(workspaceId);
    res.json(lists);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/lists", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const list = await storage.createCompanyList(workspaceId, req.body.name, req.body.description);
    res.json(list);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.patch("/lists/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listId = parseInt(req.params.id);
    const { isShared } = req.body;
    if (isShared !== undefined) {
      await storage.updateCompanyList(listId, workspaceId, { isShared });
    }
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/lists/:id/companies", async (req: Request, res: Response) => {
  try {
    const companies = await storage.getListCompanies(parseInt(req.params.id));
    res.json(companies.map((c) => c.company));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/lists/:id/companies", async (req: Request, res: Response) => {
  try {
    await storage.addCompanyToList(parseInt(req.params.id), req.body.companyId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Bulk Import Companies ──────────────────────────────────────────────────

apiRouter.post("/companies/import", upload.single("file"), async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listName = req.body.listName || "Imported List";
    const pastedText = req.body.pastedText;

    // Helper to find a value from multiple possible column names
    function findCol(row: any, ...keys: string[]): string | null {
      for (const key of keys) {
        if (row[key] !== undefined && row[key] !== null && String(row[key]).trim() !== "") {
          return String(row[key]).trim();
        }
      }
      // Also try case-insensitive partial match
      const rowKeys = Object.keys(row);
      for (const candidate of keys) {
        const found = rowKeys.find(k => k.toLowerCase().includes(candidate.toLowerCase()));
        if (found && row[found] !== undefined && row[found] !== null && String(row[found]).trim() !== "") {
          return String(row[found]).trim();
        }
      }
      return null;
    }

    let rows: any[] = [];

    if (req.file) {
      const mimeType = req.file.mimetype;
      const filename = req.file.originalname.toLowerCase();

      if (
        mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
        mimeType === "application/vnd.ms-excel" ||
        filename.endsWith(".xlsx") || filename.endsWith(".xls")
      ) {
        // Parse Excel file
        const XLSX = await import("xlsx");
        const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        rows = XLSX.utils.sheet_to_json(sheet);
      } else {
        // Parse CSV file
        const content = req.file.buffer.toString("utf-8");
        const lines = content.split("\n").filter((l: string) => l.trim());
        if (lines.length < 2) {
          return res.status(400).json({ error: "CSV file is empty or has no data rows" });
        }
        // Parse CSV with proper quote handling
        const parseCSVLine = (line: string): string[] => {
          const result: string[] = [];
          let current = "";
          let inQuotes = false;
          for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') {
              inQuotes = !inQuotes;
            } else if (ch === ',' && !inQuotes) {
              result.push(current.trim());
              current = "";
            } else {
              current += ch;
            }
          }
          result.push(current.trim());
          return result;
        };
        const headers = parseCSVLine(lines[0]).map(h => h.replace(/^"|"$/g, "").trim());
        for (let i = 1; i < lines.length; i++) {
          const values = parseCSVLine(lines[i]);
          const obj: any = {};
          headers.forEach((h, idx) => { obj[h] = values[idx]?.replace(/^"|"$/g, "") || undefined; });
          rows.push(obj);
        }
      }
    } else if (pastedText) {
      // Handle pasted text - could be CSV-like or just company names (one per line)
      const lines = pastedText.trim().split("\n").filter((l: string) => l.trim());
      if (lines.length === 0) {
        return res.status(400).json({ error: "No data provided" });
      }

      // Detect if first line is a header
      const firstLine = lines[0].toLowerCase();
      const hasCommas = lines[0].includes(",");
      const looksLikeHeader = firstLine.includes("name") || firstLine.includes("isin") || firstLine.includes("company") || firstLine.includes("sector");

      if (hasCommas) {
        // CSV-like pasted data
        const startIdx = looksLikeHeader ? 1 : 0;
        const headers = looksLikeHeader
          ? lines[0].split(",").map((h: string) => h.trim().replace(/^"|"$/g, ""))
          : ["name", "isin", "sector", "country", "domain"];
        for (let i = startIdx; i < lines.length; i++) {
          const values = lines[i].split(",").map((v: string) => v.trim().replace(/^"|"$/g, ""));
          const obj: any = {};
          headers.forEach((h: string, idx: number) => { obj[h] = values[idx] || undefined; });
          rows.push(obj);
        }
      } else {
        // Plain list of company names (one per line)
        for (const line of lines) {
          if (line.trim()) {
            rows.push({ name: line.trim() });
          }
        }
      }
    } else if (req.body.companies) {
      rows = JSON.parse(req.body.companies);
    } else {
      return res.status(400).json({ error: "No data provided. Upload a CSV/XLSX file or paste company names." });
    }

    // Create companies with flexible column matching
    const created: any[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      const name = findCol(row, "NAME", "name", "Name", "company", "Company", "COMPANY", "Company Name", "company_name");
      if (!name) continue;

      const isin = findCol(row, "ISIN", "isin", "Type", "type", "Identifier", "ID");
      const sector = findCol(row, "LEVEL2 SECTOR NAME", "LEVEL3 SECTOR NAME", "sector", "Sector", "SECTOR", "Industry", "industry");
      // "cntry" and "domicile" are GENERIC fallbacks: some issuer files spell the
      // country column without the 'o' (e.g. ISSUER_CNTRY_DOMICILE), which the
      // "country" candidates never substring-match. Both tokens are distinctive
      // enough to only hit a domicile/country column, and are tried after the
      // explicit country tokens so a plain "Country" header still wins first.
      const country = findCol(row, "GEOGRAPHIC DESCR.", "GEOGRAPHIC DESCR", "country", "Country", "COUNTRY", "cntry", "domicile", "Geography", "Region");
      const domain = findCol(row, "domain", "Domain", "DOMAIN", "website", "Website", "URL", "url");

      // F3 input plumbing: "Own Domains" column → related_domains_manual. Always
      // available regardless of ATTRIBUTION_MANUAL_DOMAINS_AT_GATE (that flag only
      // gates whether the gate CONSUMES these). Entries are split on any common
      // delimiter and normalized to bare hosts; malformed entries are dropped.
      const ownDomainsRaw = findCol(row, "Own Domains", "own domains", "OWN DOMAINS", "Related Domains Manual", "related_domains_manual", "Own Domains (manual)", "Manual Domains");
      const ownDomains = ownDomainsRaw
        ? Array.from(new Set(
            ownDomainsRaw
              .split(/[,;|\n\r\t ]+/)
              .map((d: string) => normalizeDomain(d))
              .filter((d: string) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))
          ))
        : null;

      // F5 input plumbing: "Pinned Documents" column → pinned_documents. Always
      // available (PINNED_DOCUMENTS_ENABLED gates pipeline consumption, not input).
      // Entries are split on newline/semicolon/pipe/whitespace and validated as
      // http(s) URLs. Commas are NOT delimiters here because URLs may contain them.
      const pinnedRaw = findCol(row, "Pinned Documents", "pinned documents", "PINNED DOCUMENTS", "Pinned URLs", "pinned_documents", "Pinned Docs");
      const pinnedDocs = pinnedRaw
        ? Array.from(new Set(
            pinnedRaw
              .split(/[;|\n\r\t ]+/)
              .map((u: string) => u.trim())
              .filter((u: string) => /^https?:\/\/\S+$/i.test(u))
          ))
        : null;

      // Finding 1 fix: dedup on IDENTITY (normalized ISIN) first, then fall back to
      // exact-name match only when no ISIN is supplied. This prevents the same
      // security being re-inserted as a duplicate row under a different name casing
      // (e.g. "Citigroup Inc." vs "CITIGROUP INC"). When a match is found we UPDATE
      // the existing row's metadata (so re-uploads keep names/sectors fresh) rather
      // than creating a new row, and we never touch its analysis state.
      const normIsin = (isin || "").trim();
      let existing = normIsin ? await storage.getCompanyByIsin(normIsin, workspaceId) : null;
      if (!existing) existing = await storage.getCompanyByName(name, workspaceId);
      if (existing) {
        // Refresh metadata in place without disturbing analysis status/scores.
        const patch: any = {};
        if (name && name !== existing.name) patch.name = name;
        if (sector && sector !== existing.sector) patch.sector = sector;
        if (country && country !== existing.country) patch.country = country;
        if (domain && domain !== existing.domain) patch.domain = domain;
        if (normIsin && normIsin !== (existing.isin || "")) patch.isin = normIsin;
        // Only overwrite the curated lists when the import actually supplied values,
        // so a re-upload without these columns never clears existing manual data.
        if (ownDomains && ownDomains.length > 0) patch.relatedDomainsManual = ownDomains;
        if (pinnedDocs && pinnedDocs.length > 0) patch.pinnedDocuments = pinnedDocs;
        if (Object.keys(patch).length > 0) {
          try { existing = await storage.updateCompany(existing.id, workspaceId, patch); } catch { /* keep existing on patch failure */ }
        }
        skipped.push(name);
        created.push(existing);
        continue;
      }

      const company = await storage.createCompany({
        name,
        isin: normIsin || null,
        sector: sector || null,
        country: country || null,
        domain: domain || null,
        relatedDomainsManual: ownDomains && ownDomains.length > 0 ? ownDomains : null,
        pinnedDocuments: pinnedDocs && pinnedDocs.length > 0 ? pinnedDocs : null,
        workspaceId,
      });
      created.push(company);
    }

    // Create list and add all companies (including existing ones)
    if (listName && created.length > 0) {
      const list = await storage.createCompanyList(workspaceId, listName);
      for (const company of created) {
        await storage.addCompanyToList(list.id, company.id);
      }
    }

    res.json({
      imported: created.length - skipped.length,
      existing: skipped.length,
      total: rows.length,
      listName,
      companies: created,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Frameworks ─────────────────────────────────────────────────────────────

apiRouter.get("/frameworks", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworks = await storage.getFrameworks(workspaceId);
    // W3: attach a lightweight readiness summary so the Frameworks list can badge
    // under-configured frameworks before activation. Additive (non-breaking).
    const withReadiness = frameworks.map((f: any) => {
      try {
        const r = frameworkReadiness(f);
        return { ...f, readiness: { score: r.score, ready: r.ready, genericFallback: r.genericFallback } };
      } catch {
        return f;
      }
    });
    res.json(withReadiness);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/frameworks/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const framework = await storage.getFrameworkById(parseInt(req.params.id), workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    const measures = await storage.getFrameworkMeasures(framework.id);
    res.json({ framework, measures });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── #89 OPTION (a): framework-scoped "latest VALID result per company" ──────────
//
// A NEW, ADDITIVE read path. It does NOT touch GET /results, GET /results/:id,
// GET /results/:id/csv, or the public share export — those keep returning whole
// snapshots unchanged. This endpoint instead returns ONE row per company: that
// company's latest SELECTABLE snapshot membership for the given framework, where
// "selectable" is decided by the shared, unit-tested selection rule
// (isSelectableSnapshot / isGenuinelyCompleteBatch via
// storage.getLatestSelectableSnapshotPerCompany) — completed, non-rejected,
// genuinely-complete (per-company) snapshots only. A partial re-run (e.g. batch
// 2537, 9/13) can therefore only surface for the companies whose own job
// completed and that it actually contains; it never wins a framework wholesale.
//
// The selection logic lives ENTIRELY in the shared helper — this route only
// gathers the chosen per-company rows out of their snapshots and shapes them.

/**
 * Gather, for one framework, each company's latest VALID per-company result row.
 * Reuses storage.getLatestSelectableSnapshotPerCompany (the shared selection
 * rule) to pick companyId -> winning analysis_results.id, then pulls each
 * company's own entry out of that snapshot's resultsData. One snapshot is fetched
 * at most once even when it wins for many companies. Returns the resolved
 * frameworkName plus one annotated row per company (provenance: _sourceResultId /
 * _sourceBatchId / _sourceCreatedAt), ordered by company name for stable output.
 */
async function gatherFrameworkLatestPerCompany(
  frameworkId: number,
  workspaceId: number,
): Promise<{ frameworkName: string | null; rows: any[] }> {
  // companyId -> winning result id (THE shared selection rule; never re-implemented here).
  const latestByCompany = await storage.getLatestSelectableSnapshotPerCompany(frameworkId, workspaceId);

  // Group the chosen companies by their winning snapshot so each snapshot's
  // (potentially large) resultsData blob is fetched only once.
  const companiesByResult = new Map<number, number[]>();
  for (const [companyId, resultId] of latestByCompany) {
    const list = companiesByResult.get(resultId);
    if (list) list.push(companyId);
    else companiesByResult.set(resultId, [companyId]);
  }

  let frameworkName: string | null = null;
  const rows: any[] = [];
  for (const [resultId, companyIds] of companiesByResult) {
    const snap = await storage.getAnalysisResultById(resultId, workspaceId);
    if (!snap) continue; // snapshot vanished (deleted concurrently) — skip its companies
    if (!frameworkName && (snap as any).frameworkName) frameworkName = (snap as any).frameworkName;
    const data: any[] = Array.isArray((snap as any).resultsData) ? (snap as any).resultsData : [];
    const wanted = new Set(companyIds);
    for (const entry of data) {
      const cid = Number(entry?.companyId);
      if (!Number.isFinite(cid) || !wanted.has(cid)) continue;
      rows.push({
        ...entry,
        // provenance of the winning snapshot this company's row came from
        _sourceResultId: resultId,
        _sourceBatchId: (snap as any).batchId ?? null,
        _sourceCreatedAt: (snap as any).createdAt ?? null,
      });
    }
  }

  // Fallback framework name if no snapshot carried one.
  if (!frameworkName) {
    try {
      const fw = await storage.getFrameworkById(frameworkId, workspaceId);
      frameworkName = (fw as any)?.name ?? null;
    } catch { /* non-fatal */ }
  }

  rows.sort((a, b) => String(a.companyName ?? "").localeCompare(String(b.companyName ?? "")));
  return { frameworkName, rows };
}

// GET /frameworks/:id/results — each company's latest VALID result for this
// framework (one row per company). JSON list, shaped like the per-company result
// rows the client already consumes, plus snapshot provenance fields.
apiRouter.get("/frameworks/:id/results", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(frameworkId)) return res.status(400).json({ error: "Invalid framework id." });
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    const { frameworkName, rows } = await gatherFrameworkLatestPerCompany(frameworkId, workspaceId);
    res.json({
      frameworkId,
      frameworkName: frameworkName ?? (framework as any).name ?? null,
      companyCount: rows.length,
      results: rows,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// GET /frameworks/:id/results/csv — CSV export of the SAME framework-scoped
// per-company-latest selection. Mirrors the column/format conventions of
// GET /results/:id/csv (base, feature-flag-off column set): same escapeCSV,
// realQuotes, normalizeVerdict/isMet verdict handling, and researchStatus columns.
apiRouter.get("/frameworks/:id/results/csv", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(frameworkId)) return res.status(400).json({ error: "Invalid framework id." });
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    const { frameworkName, rows: gathered } = await gatherFrameworkLatestPerCompany(frameworkId, workspaceId);

    // Replicate the client filter used by /results/:id/csv.
    const exclParam = String((req.query.excludeNonComprehensive ?? "")).toLowerCase();
    const excludeNonComprehensive = exclParam === "1" || exclParam === "true";
    let rows: any[] = gathered;
    if (excludeNonComprehensive) {
      rows = rows.filter((r: any) => r.researchStatus?.comprehensive !== false);
    }

    // ── escaping / quote filters — identical conventions to /results/:id/csv ──
    const escapeCSV = (val: any) => {
      const str = String(val ?? "");
      return str.includes(",") || str.includes('"') || str.includes("\n")
        ? `"${str.replace(/"/g, '""')}"`
        : str;
    };
    const DIAG_SOURCE_URL_PREFIX = "diag://";
    const DIAG_SOURCES = new Set(["retrieval-diagnostic", "evidence-gate"]);
    const isRealQuote = (q: any): boolean => {
      if (!q) return false;
      const url = (q.sourceUrl || "").trim();
      if (url.toLowerCase().startsWith(DIAG_SOURCE_URL_PREFIX)) return false;
      const src = (q.source || "").trim().toLowerCase();
      if (DIAG_SOURCES.has(src)) return false;
      const text = (q.text || "").trim();
      if (!text) return false;
      if (text.startsWith('{"v":') || text.startsWith('{"topChunks"') || text.startsWith('{"quotesTotal"')) return false;
      return true;
    };
    const realQuotes = (quotes: any[] | null | undefined): any[] => (quotes || []).filter(isRealQuote);

    const formatDate = (d: Date) =>
      new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    const fwName = frameworkName || (framework as any).name || "results";
    const filename = `${fwName}-latest-per-company-${formatDate(new Date())}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/"/g, "'")}"`);

    // Measure titles derived from the first row that has measureScores (same as
    // /results/:id/csv).
    const measureTitles: string[] = [];
    for (const r of rows) {
      if (r.measureScores && Array.isArray(r.measureScores) && r.measureScores.length > 0) {
        r.measureScores.forEach((ms: any) => {
          if (ms.title && !measureTitles.includes(ms.title)) measureTitles.push(ms.title);
        });
        break;
      }
    }

    // Base (feature-flag-off) column set — byte-for-byte the default column set of
    // /results/:id/csv, with a leading provenance column so the merged export still
    // says which snapshot each company's row came from.
    const baseHeaders = ["Company", "ISIN", "Sector", "Country", "Analysis Status", "Total Score (%)", "Measures Met", "Measures Total", "Coverage Level", "Missing Tier 1 Sources", "Source Result ID", "Source Batch ID", "Source Snapshot Date"];
    const measureHeaders: string[] = [];
    for (const title of measureTitles) {
      measureHeaders.push(`${title} - Score`);
      measureHeaders.push(`${title} - Rationale`);
      measureHeaders.push(`${title} - Supporting Quote`);
      measureHeaders.push(`${title} - Source Document`);
      measureHeaders.push(`${title} - Source Link`);
      measureHeaders.push(`${title} - Confidence`);
      measureHeaders.push(`${title} - Rule ID`);
      measureHeaders.push(`${title} - Rule Version`);
      measureHeaders.push(`${title} - Rule Provenance`);
      measureHeaders.push(`${title} - Rule Source Field`);
      measureHeaders.push(`${title} - Framework Hash`);
      measureHeaders.push(`${title} - Fallback Reason`);
      measureHeaders.push(`${title} - Validation Status`);
      measureHeaders.push(`${title} - Trace Diagnostics`);
    }
    const researchHeaders = researchStatusCsvColumns(null).map((c) => c.header);
    const headers = [...baseHeaders, ...measureHeaders, "Source Documents", ...researchHeaders];
    res.write(headers.map(escapeCSV).join(","));

    for (const r of rows) {
      const binaryTotalScore = r.totalScore ?? "";
      const binaryMeasuresMet = r.measuresMetCount ?? "";
      const baseValues = [
        r.companyName || "",
        r.isin || "",
        r.sector || "",
        r.country || "",
        r.analysisStatus || "",
        binaryTotalScore,
        binaryMeasuresMet,
        r.measuresTotalCount ?? "",
        r.coverageLevel || "unknown",
        (r.missingTier1 || []).join("; "),
        r._sourceResultId ?? "",
        r._sourceBatchId ?? "",
        r._sourceCreatedAt ? formatDate(new Date(r._sourceCreatedAt)) : "",
      ];

      const titleToUrl: Record<string, string> = {};
      for (const doc of (r.sourceDocuments || [])) {
        if (doc.title && doc.url) titleToUrl[doc.title.toLowerCase()] = doc.url;
        if (doc.url) titleToUrl[doc.url.toLowerCase()] = doc.url;
      }

      const measureValues: string[] = [];
      for (const title of measureTitles) {
        const ms = (r.measureScores || []).find((m: any) => m.title === title);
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

      const sourceDocs = (r.sourceDocuments || [])
        .map((d: any) => `${d.title || ""} [${d.url || ""}]`)
        .filter(Boolean)
        .join(" ; ");
      const researchValues = researchStatusCsvColumns(r.researchStatus).map((c) => c.value);

      const rowValues = [...baseValues, ...measureValues, sourceDocs, ...researchValues];
      res.write("\n" + rowValues.map(escapeCSV).join(","));
    }

    res.end();
  } catch (error: any) {
    if (res.headersSent) {
      try { res.end(); } catch { /* noop */ }
      return;
    }
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/frameworks", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    // Fix D: Reject empty dataPatterns at framework creation time (Instruction 21c strictness)
    if (!req.body.dataPatterns || !Array.isArray(req.body.dataPatterns) || req.body.dataPatterns.length === 0) {
      return res.status(400).json({
        error: "dataPatterns is required — provide ≥2 regex patterns that identify topic-relevant content in fetched documents. See the framework-builder docs for examples.",
      });
    }
    if (req.body.dataPatterns.length < 2) {
      return res.status(400).json({
        error: "dataPatterns must contain at least 2 patterns (used for the ≥2-distinct-hits corpus-validity check).",
      });
    }
    const framework = await storage.createFramework({ ...req.body, workspaceId });
    res.json(framework);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/frameworks/:id/activate", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(req.params.id);
    // W3: framework readiness gate. Block activation when the framework would fall
    // to the generic 6-query discovery fallback, unless the caller explicitly
    // overrides. Reversible via FRAMEWORK_READINESS_GATE=false.
    if (FRAMEWORK_READINESS_GATE()) {
      const override = req.body?.override === true || req.query?.override === "true";
      const framework = await storage.getFrameworkById(frameworkId, workspaceId);
      if (framework) {
        const readiness = frameworkReadiness(framework);
        if (!readiness.ready && !override) {
          return res.status(409).json({
            error: "Framework is not ready to activate — it would run on the generic discovery fallback.",
            code: "FRAMEWORK_NOT_READY",
            readiness,
          });
        }
      }
    }
    // WS5: framework onboarding gate. Checks that the SCORING-ROBUSTNESS config
    // consumed by WS1–WS4 (entity relationships, recency window, per-company cap,
    // required tracks) is populated before activation. Fully fail-open: ANY error
    // in the gate logic is swallowed and activation proceeds. When the flag is OFF
    // the checklist is computed but only logged; when ON a cleanly NOT-ready
    // framework is blocked with the structured, actionable readiness result.
    try {
      const override = req.body?.override === true || req.query?.override === "true";
      const framework = await storage.getFrameworkById(frameworkId, workspaceId);
      if (framework) {
        const onboarding = computeOnboardingReadiness(framework);
        if (!onboarding.ready) {
          if (frameworkOnboardingGateEnabled() && !override) {
            return res.status(422).json({
              error: "Framework onboarding gate: required scoring-robustness config is missing.",
              code: "FRAMEWORK_ONBOARDING_NOT_READY",
              onboarding,
            });
          }
          // Flag OFF (or overridden): warn but proceed — never block.
          console.warn(
            `[ws5-onboarding-gate] framework ${frameworkId} activated with incomplete config (flag ${frameworkOnboardingGateEnabled() ? "ON, override" : "OFF"}): ${onboarding.blockingReasons.join(" | ")}`,
          );
        }
      }
    } catch (gateErr: any) {
      // Fail-open: a bug in the onboarding gate must never block activation.
      console.warn(`[ws5-onboarding-gate] gate error for framework ${frameworkId} — proceeding (fail-open):`, gateErr?.message ?? gateErr);
    }
    await storage.setActiveFramework(frameworkId, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// W3: readiness report for a single framework (preflight / UI badge).
apiRouter.get("/frameworks/:id/readiness", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const framework = await storage.getFrameworkById(parseInt(String(req.params.id), 10), workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });
    res.json(frameworkReadiness(framework));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── W1: Frozen-corpus dev workflow ──────────────────────────────────────────
// Lock a framework to a batch's corpus snapshot so every subsequent scoring run
// replays the IDENTICAL corpus (discover-once → score-many). This isolates rubric
// effects from corpus noise during framework development. Reversible via
// FROZEN_CORPUS_DEV=false. Re-scoring against the frozen corpus reuses the
// existing POST /analyze/replay primitive with the stored sourceBatchId.
apiRouter.post("/frameworks/:id/freeze-corpus", async (req: Request, res: Response) => {
  try {
    if (!FROZEN_CORPUS_DEV()) {
      return res.status(403).json({ error: "Frozen-corpus dev workflow is disabled (FROZEN_CORPUS_DEV=false)." });
    }
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(String(req.params.id), 10);
    const sourceBatchId = Number(req.body?.sourceBatchId);
    if (!sourceBatchId || Number.isNaN(sourceBatchId)) {
      return res.status(400).json({ error: "sourceBatchId is required" });
    }
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    // Validate the source batch exists in this workspace.
    const sourceBatch = await storage.getBatchRunById(sourceBatchId, workspaceId);
    if (!sourceBatch) {
      return res.status(404).json({ error: "Source batch not found in this workspace" });
    }

    // Compute corpus fingerprint + size from batch_corpus (same scheme as /analyze/replay).
    const { db: dbLocal } = await import("../db.js");
    const { sql: sqlLocal } = await import("drizzle-orm");
    const corpusRows = await dbLocal.execute(sqlLocal`
      SELECT DISTINCT company_id, document_id FROM batch_corpus
      WHERE batch_id = ${sourceBatch.id}
      ORDER BY company_id, document_id
    `);
    if (corpusRows.rows.length === 0) {
      return res.status(409).json({ error: "Source batch has no corpus snapshot (batch_corpus is empty). Run a discovery batch first." });
    }
    const { createHash } = await import("crypto");
    const corpusHash = createHash("sha256")
      .update(corpusRows.rows.map((r: any) => `${r.company_id}:${r.document_id}`).join(","))
      .digest("hex");
    const companyCount = new Set(corpusRows.rows.map((r: any) => r.company_id)).size;

    const frozenCorpus = {
      sourceBatchId: sourceBatch.id,
      corpusHash,
      docCount: corpusRows.rows.length,
      companyCount,
      frozenAt: new Date().toISOString(),
    };
    await storage.updateFramework(frameworkId, { frozenCorpus });
    res.json({ success: true, frozenCorpus });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Re-discover corpus: clear the frozen lock so the next run does a fresh live pull.
apiRouter.delete("/frameworks/:id/freeze-corpus", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(String(req.params.id), 10);
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });
    await storage.updateFramework(frameworkId, { frozenCorpus: null });
    res.json({ success: true, frozenCorpus: null });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Report the current frozen-corpus state (hash + doc/company count) for a framework.
apiRouter.get("/frameworks/:id/freeze-corpus", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const framework = await storage.getFrameworkById(parseInt(String(req.params.id), 10), workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });
    res.json({ frozenCorpus: (framework as any).frozenCorpus ?? null });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── W8: Variance harness ────────────────────────────────────────────────────
// Launch K repeated scoring runs over the same list+framework to measure
// robustness (flip rate / score stddev / corpus-size variance). Two modes:
//   mode=frozen  — replay the framework's frozen corpus (W1) K times; isolates
//                  rubric/grader determinism. Requires a frozen corpus.
//   mode=live    — K live-discovery runs; measures real end-to-end variance.
// Runs are created as diagnostic reliability batches (they do NOT trip the
// interactive single-active-batch guard). Reversible via VARIANCE_HARNESS=false.
apiRouter.post("/variance/launch", async (req: Request, res: Response) => {
  try {
    if (!VARIANCE_HARNESS()) {
      return res.status(403).json({ error: "Variance harness is disabled (VARIANCE_HARNESS=false)." });
    }
    const { workspaceId } = getSessionContext(req);
    const frameworkId = Number(req.body?.frameworkId);
    const listId = req.body?.listId != null ? Number(req.body.listId) : null;
    const mode: "frozen" | "live" = req.body?.mode === "live" ? "live" : "frozen";
    const runs = Math.max(2, Math.min(10, Number(req.body?.runs ?? 3)));
    if (!frameworkId || Number.isNaN(frameworkId)) {
      return res.status(400).json({ error: "frameworkId is required" });
    }
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    // Resolve the company set.
    let companies: any[] = [];
    if (listId) {
      const listCompanies = await storage.getListCompanies(listId);
      companies = listCompanies.map((c: any) => c.company);
    }
    if (companies.length === 0) {
      return res.status(400).json({ error: "A non-empty listId is required for a variance run" });
    }

    const frozen = (framework as any).frozenCorpus;
    let sourceProvenance: any = undefined;
    if (mode === "frozen") {
      if (!frozen?.sourceBatchId) {
        return res.status(409).json({ error: "Framework has no frozen corpus. Freeze a corpus first (POST /frameworks/:id/freeze-corpus) or use mode=live." });
      }
      sourceProvenance = {
        sourceBatchId: frozen.sourceBatchId,
        sourceRunKey: `batch-${frozen.sourceBatchId}`,
        sourceCorpusFingerprint: frozen.corpusHash,
      };
    }

    const commitSha = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || "unknown";
    const harnessId = `variance-${frameworkId}-${Date.now()}`;
    const createdBatchIds: number[] = [];
    const { addBatchJobs: addJobs } = await import("../queue.js");

    for (let k = 0; k < runs; k++) {
      const batteryLabel = `${harnessId}-run${k + 1}`;
      const reliability = await storage.createOrAdoptReliabilityRun({
        workspaceId,
        testCycleId: harnessId,
        commitSha,
        frameworkId,
        listId: listId ?? null,
        batteryLabel,
        deploymentFingerprint: deploymentFingerprintFromEnvironment(),
        diagnosticRun: true,
      });
      const batch = await storage.createBatchRun(
        workspaceId,
        frameworkId,
        companies.length,
        listId ?? undefined,
        false,                       // offPeakOnly
        mode === "frozen",           // scoreOnly: frozen replays never re-fetch
        { runId: reliability.run.id, runKey: reliability.run.runKey, testCycleId: harnessId, batteryLabel, deploymentFingerprint: reliability.run.deploymentFingerprint as any },
        sourceProvenance,
      );
      await storage.updateReliabilityRunLifecycle(reliability.run.id, "running", { lastHeartbeatAt: new Date(), lastProgressAt: new Date() });
      const jobsData = companies.map((c) => ({ workspaceId, batchId: batch.id, companyId: c.id, companyName: c.name, frameworkId }));
      await storage.createAnalysisJobs(jobsData);
      const allJobs = await storage.getJobsForBatch(batch.id);
      const queueJobs = allJobs.filter((j: any) => j.status === "pending").map((j: any) => ({
        jobId: j.id, companyId: j.companyId, frameworkId: j.frameworkId, batchId: batch.id, workspaceId,
        skipFetch: mode === "frozen",
        ...(mode === "frozen" ? { sourceBatchId: frozen.sourceBatchId } : {}),
      }));
      await addJobs(queueJobs, workspaceId, batch.id);
      createdBatchIds.push(batch.id);
    }

    res.json({ success: true, harnessId, mode, runs, frameworkId, listId, batchIds: createdBatchIds,
      note: "Runs enqueued. When they complete, GET /variance/report?batchIds=<csv>&mode=" + mode + "&frameworkId=" + frameworkId + " to aggregate." });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Aggregate a variance report over a set of completed batches. Also persists the
// report onto the framework (consumed by the W3 readiness gate) when ?persist=true.
apiRouter.get("/variance/report", async (req: Request, res: Response) => {
  try {
    if (!VARIANCE_HARNESS()) {
      return res.status(403).json({ error: "Variance harness is disabled (VARIANCE_HARNESS=false)." });
    }
    const { workspaceId } = getSessionContext(req);
    const batchIds = String(req.query.batchIds ?? "")
      .split(",").map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0);
    if (batchIds.length < 2) {
      return res.status(400).json({ error: "Provide at least 2 batchIds (comma-separated) to compute variance." });
    }
    const mode: "frozen" | "live" | "mixed" = ["frozen", "live", "mixed"].includes(String(req.query.mode))
      ? (String(req.query.mode) as any) : "mixed";
    const report = await computeVarianceReport({ batchIds, mode });

    const frameworkId = parseInt(String(req.query.frameworkId ?? ""), 10);
    if ((req.query.persist === "true" || req.query.persist === "1") && Number.isInteger(frameworkId) && frameworkId > 0) {
      const framework = await storage.getFrameworkById(frameworkId, workspaceId);
      if (framework) {
        await storage.updateFramework(frameworkId, { varianceReport: report });
      }
    }

    // Simple human-readable results view (markdown) for quick inspection.
    if (String(req.query.format) === "md") {
      const lines: string[] = [];
      lines.push(`# Variance report (${report.mode})`);
      lines.push("");
      lines.push(`- Runs: **${report.runCount}** (batches ${report.batchIds.join(", ")})`);
      lines.push(`- Companies: **${report.companyCount}** · Measures: **${report.measureCount}**`);
      lines.push(`- Max No↔Yes flip rate: **${(report.maxFlipRate * 100).toFixed(1)}%** (threshold ${(report.thresholds.maxFlipRate * 100).toFixed(1)}%)`);
      lines.push(`- Mean flip rate: **${(report.meanFlipRate * 100).toFixed(1)}%**`);
      lines.push(`- Mean / max per-company score stddev: **${report.meanScoreStddev.toFixed(2)} / ${report.maxScoreStddev.toFixed(2)}** (threshold ${report.thresholds.maxScoreStddev.toFixed(2)})`);
      lines.push(`- Mean corpus-size variance: **${report.meanCorpusSizeVariance.toFixed(2)}**`);
      lines.push(`- **Acceptable: ${report.acceptable ? "YES ✅" : "NO ❌"}**`);
      lines.push("");
      lines.push("| Measure | Units | No↔Yes flips | Other flips | Flip rate |");
      lines.push("|---|---:|---:|---:|---:|");
      for (const m of report.perMeasure.slice(0, 100)) {
        lines.push(`| ${m.measureId} | ${m.units} | ${m.flippedYesNo} | ${m.flippedOther} | ${(m.flipRate * 100).toFixed(1)}% |`);
      }
      res.type("text/markdown").send(lines.join("\n"));
      return;
    }
    res.json(report);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/frameworks/:id/measures", async (req: Request, res: Response) => {
  try {
    const frameworkId = parseInt(req.params.id);
    const { measures } = req.body;

    // Replace all measures
    await storage.deleteFrameworkMeasures(frameworkId);
    for (let i = 0; i < measures.length; i++) {
      const measure = measures[i];
      const measureId = measure.measureId || `m_${frameworkId}_${i + 1}`;
      const categoryNumber = measure.categoryNumber || 1;
      const displayOrder = measure.displayOrder || (i + 1);
      await storage.createFrameworkMeasure({
        ...measure,
        frameworkId,
        measureId,
        categoryNumber,
        displayOrder,
      });
    }

    res.json({ success: true, count: measures.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Generic validator for the per-framework scoring-capability map (DB column
// scoring_flags JSONB). Accepts a plain object of { capabilityName: boolean };
// coerces values to strict booleans, drops non-boolean/empty-key entries, and
// never references any specific capability name — so ANY named scoring capability
// can be toggled as data. Returns {} for a malformed payload (clears the map).
function sanitizeScoringFlags(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== "string" || key.trim() === "") continue;
    if (typeof value === "boolean") out[key] = value;
    else if (value === "true" || value === 1) out[key] = true;
    else if (value === "false" || value === 0) out[key] = false;
  }
  return out;
}

apiRouter.patch("/frameworks/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(req.params.id);
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    const allowedFields = ["name", "topicDescription", "searchTemplates", "negativeKeywords", "negativeDomains", "knownDisclosureUrls", "trustedSourceIds", "isShared", "requiredDocTypes", "dataPatterns", "legacyQueryTemplates", "multiDocumentQueryTemplates", "authoritativeRegistries", "authoritativeFilingTypes", "scoringExamples", "antiInferenceRules", "documentPriorityUrlPatterns", "scoringFlags",
      // FW25 Track A — scoring-correctness config (framework-level DATA; absent ⇒ fail-open)
      "requiredForTracks", "perCompanyDocCap", "recencyWindowYears", "subsidiaryDomains", "relatedListedCompanies"];
    const updates: Record<string, any> = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }
    // scoringFlags is a generic boolean capability map (DB column scoring_flags
    // JSONB). Persist the WHOLE validated map — never special-case any capability
    // name — so the builder can toggle any named scoring capability as data.
    if (updates.scoringFlags !== undefined) {
      updates.scoringFlags = sanitizeScoringFlags(updates.scoringFlags);
    }
    // FW25 Track A config normalization — coerce into the shapes the gates expect
    // (lists stay lists; caps stay positive ints or null). Empty/invalid ⇒ null so
    // the gate fails open rather than persisting a malformed value.
    if (updates.requiredForTracks !== undefined) {
      updates.requiredForTracks = Array.isArray(updates.requiredForTracks)
        ? updates.requiredForTracks.map((t: any) => String(t).trim().toLowerCase()).filter((t: string) => t.length > 0)
        : [];
    }
    if (updates.perCompanyDocCap !== undefined) {
      const n = Number(updates.perCompanyDocCap);
      updates.perCompanyDocCap = Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
    }
    if (updates.recencyWindowYears !== undefined) {
      const n = Number(updates.recencyWindowYears);
      updates.recencyWindowYears = Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
    }
    // subsidiaryDomains / relatedListedCompanies accept EITHER a flat string[] or a
    // Record<companyName,string[]> — persist as-is when object/array, else null.
    for (const f of ["subsidiaryDomains", "relatedListedCompanies"]) {
      if (updates[f] !== undefined) {
        const v = updates[f];
        updates[f] = (Array.isArray(v) || (v && typeof v === "object")) ? v : null;
      }
    }

    if (Object.keys(updates).length > 0) {
      await storage.updateFramework(frameworkId, updates as any);
    }

    const updated = await storage.getFrameworkById(frameworkId, workspaceId);
    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Part D: Retroactive completeness audit / backfill ──────────────────────
// Runs the SAME shared completeness validator used at finalisation (Part B) over
// an EXISTING framework: derive → LLM-fill → report. User-triggered only (never
// auto-run). Framework-level fills are applied via the standard updateFramework
// path (the exact allowedFields set the PATCH handler enforces); per-measure
// fills via the whitelisted measure-field update path. Returns the full report.
// The framework is never blocked or deleted — this only backfills + records.
apiRouter.post("/frameworks/:id/audit-completeness", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(req.params.id as string);
    if (Number.isNaN(frameworkId)) return res.status(400).json({ error: "Invalid framework id" });
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });
    const measures = await storage.getFrameworkMeasures(frameworkId);

    // Opt-in LLM fill: default on, disable with ?llmFill=false for a dry, derive-only audit.
    const useLlm = String(req.query.llmFill ?? "true") !== "false";
    let llmComplete: any = undefined;
    if (useLlm) {
      const mod = await import("../lib/ai-providers.js");
      llmComplete = mod.completeWithFallback;
    }
    const justifiedEmpty = (req.body && typeof req.body.justifiedEmpty === "object" && req.body.justifiedEmpty) || {};

    const { report, frameworkUpdates, measureUpdates } = await runCompletenessValidator({
      framework: framework as any,
      measures: measures as any,
      llmComplete,
      justifiedEmpty,
    });

    // The standard framework update path enforces the same allowedFields the
    // PATCH handler uses — never write a field outside that allow-list.
    const allowedFrameworkFields = new Set(["requiredDocTypes", "dataPatterns", "negativeKeywords", "antiInferenceRules", "authoritativeRegistries", "authoritativeFilingTypes", "documentPriorityUrlPatterns"]);
    const appliedFrameworkUpdates: Record<string, any> = {};
    for (const [k, v] of Object.entries(frameworkUpdates)) {
      if (allowedFrameworkFields.has(k)) appliedFrameworkUpdates[k] = v;
    }
    const applyBackfill = String(req.query.apply ?? "true") !== "false";
    if (applyBackfill && Object.keys(appliedFrameworkUpdates).length > 0) {
      await storage.updateFramework(frameworkId, appliedFrameworkUpdates as any);
    }
    if (applyBackfill) {
      for (const [measureId, fields] of Object.entries(measureUpdates)) {
        if (fields && Object.keys(fields).length > 0) {
          await storage.updateFrameworkMeasureFields(frameworkId, measureId, fields as any);
        }
      }
    }
    // Persist the report on the framework row regardless of apply flag.
    await storage.updateFramework(frameworkId, { completenessReport: report } as any);

    res.json({
      frameworkId,
      applied: applyBackfill,
      frameworkUpdatesApplied: Object.keys(appliedFrameworkUpdates),
      measureUpdatesApplied: Object.keys(measureUpdates),
      incomplete: report.hasIncompleteness,
      report,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/frameworks/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(req.params.id);
    await storage.deleteFramework(frameworkId, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    // deleteFramework throws FrameworkDeleteBlockedError (httpStatus 409) when the
    // framework has saved results or is active, and httpStatus 404 when not found.
    const status = Number(error?.httpStatus) || 500;
    res.status(status).json({ error: error.message });
  }
});

// ─── Domain Policies (Source Domains review) ──────────────────────────────────
// Workspace-scoped, framework-agnostic human-in-the-loop provenance overrides.

// Raw policy rows for the workspace.
apiRouter.get("/domain-policies", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const rows = await storage.getDomainPolicies(workspaceId);
    res.json(rows);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Candidate domains aggregated from the third_party corpus.
apiRouter.get("/domain-policies/candidates", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const limitRaw = parseInt(String(req.query.limit ?? ""), 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 2000) : 200;
    const result = await storage.getDomainPolicyCandidates(workspaceId, limit);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Companies affected by an approved (primary) domain policy.
apiRouter.get("/domain-policies/affected-companies", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const companies = await storage.getAffectedCompanies(workspaceId);
    res.json(companies);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Upsert a decision for a registrable domain.
apiRouter.post("/domain-policies", async (req: Request, res: Response) => {
  try {
    const { workspaceId, email } = getSessionContext(req);
    const { registrableDomain, decision, note } = req.body || {};
    if (!registrableDomain || typeof registrableDomain !== "string") {
      return res.status(400).json({ error: "registrableDomain is required" });
    }
    if (decision !== "primary" && decision !== "third_party") {
      return res.status(400).json({ error: "decision must be 'primary' or 'third_party'" });
    }
    const row = await storage.upsertDomainPolicy(
      workspaceId,
      registrableDomain,
      decision,
      typeof note === "string" ? note : null,
      email || null,
    );
    res.json(row);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Batch Analysis ─────────────────────────────────────────────────────────

apiRouter.post("/analyze", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { frameworkId, listId, companyIds, offPeakOnly, scoreOnly } = req.body;
    const testCycleId = typeof req.body.testCycleId === "string" ? req.body.testCycleId.trim() : "";
    const batteryLabel = typeof req.body.batteryLabel === "string" ? req.body.batteryLabel.trim() : "";
    const commitSha = typeof req.body.commitSha === "string" ? req.body.commitSha.trim() : "";
    const diagnosticRun = req.body.diagnosticRun === true;
    const requestedFingerprint = req.body.deploymentFingerprint as DeploymentFingerprint | undefined;
    const liveFingerprint = deploymentFingerprintFromEnvironment();

    // Reliability runs are explicit so ordinary interactive analysis remains
    // backward-compatible. Battery runs are never allowed to proceed on mixed
    // source/app/worker/static-analysis fingerprints unless diagnostic mode is on.
    if (testCycleId || batteryLabel || commitSha || requestedFingerprint) {
      if (!testCycleId || !batteryLabel || !commitSha) {
        return res.status(400).json({ error: "testCycleId, batteryLabel, and commitSha are required for reliability runs" });
      }
      try {
        if (requestedFingerprint && requestedFingerprint.sourceSha && requestedFingerprint.sourceSha !== commitSha && !diagnosticRun) {
          throw new Error("Production battery refused: commit SHA does not match fingerprint source SHA");
        }
        assertProductionFingerprint(requestedFingerprint ?? liveFingerprint, liveFingerprint, diagnosticRun);
      } catch (error: any) {
        return res.status(409).json({ error: error.message, diagnosticRunAllowed: true, fingerprint: liveFingerprint });
      }
    }

    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    let companies: any[];
    if (companyIds && companyIds.length > 0) {
      companies = [];
      for (const id of companyIds) {
        const c = await storage.getCompanyById(id, workspaceId);
        if (c) companies.push(c);
      }
    } else if (listId) {
      const listCompanies = await storage.getListCompanies(listId);
      companies = listCompanies.map((c) => c.company);
    } else {
      companies = await storage.getCompanies(workspaceId);
    }
    if (companies.length === 0) return res.status(400).json({ error: "No companies to analyze" });

    let reliability: Awaited<ReturnType<typeof storage.createOrAdoptReliabilityRun>> | null = null;
    let adopted = false;
    if (testCycleId) {
      reliability = await storage.createOrAdoptReliabilityRun({
        workspaceId,
        testCycleId,
        commitSha,
        frameworkId,
        listId: listId ?? null,
        batteryLabel,
        deploymentFingerprint: requestedFingerprint ?? liveFingerprint,
        diagnosticRun,
      });
      adopted = reliability.adopted;
      const existingBatch = await storage.getBatchRunByReliabilityRunId(reliability.run.id, workspaceId);
      if (isTerminalLifecycleState(reliability.run.lifecycleState)) {
        return res.status(409).json({ error: "run_key already has a terminal result", terminal: true, adopted: true, runKey: reliability.run.runKey, batchId: existingBatch?.id ?? null });
      }
      if (existingBatch) {
        const progress = await storage.getBatchProgress(existingBatch.id);
        const pendingJobs = (await storage.getJobsForBatch(existingBatch.id)).filter((j: any) => j.status === "pending");
        await addBatchJobs(pendingJobs.map((j: any) => ({ jobId: j.id, companyId: j.companyId, frameworkId: j.frameworkId, batchId: existingBatch.id, workspaceId, skipFetch: existingBatch.scoreOnly === true })), workspaceId, existingBatch.id);
        return res.json({ success: true, adopted: true, runKey: reliability.run.runKey, batchId: existingBatch.id, scoreOnly: existingBatch.scoreOnly === true, totalJobs: existingBatch.totalJobs, progress });
      }
    }

    if (!adopted) {
      for (const company of companies) {
        await storage.updateCompany(company.id, workspaceId, { analysisStatus: "idle", totalScore: null, summary: null });
      }
      storage.detectAndUpsertPlatformSources(3)
        .then((d) => console.log(`[PlatformSources] Auto-detect at batch start: ${d.filter(x => x.added).length} new, ${d.length} qualifying (>=3 companies)`))
        .catch((e) => console.warn(`[PlatformSources] Auto-detect failed (non-fatal): ${e?.message || e}`));
    }

    // Legacy interactive requests still use the existing workspace guard. The
    // reliability path relies on a database-unique run_key instead of stale reads.
    if (!testCycleId && process.env.SINGLE_ACTIVE_BATCH !== "false") {
      const existingActive = await storage.getActiveBatchRun(workspaceId);
      if (existingActive && existingActive.status === "running") {
        return res.status(409).json({ error: "A batch is already running for this workspace.", alreadyRunning: true, batchId: existingActive.id, completed: existingActive.completedJobs, total: existingActive.totalJobs });
      }
      const pendingReview = await storage.getLatestReviewableBatch(workspaceId);
      if (pendingReview) {
        return res.status(409).json({ error: "A previous batch is awaiting review. Resolve it before starting a new analysis.", pendingReview: true, batchId: pendingReview.id, failed: pendingReview.failedJobs, completed: pendingReview.completedJobs, total: pendingReview.totalJobs });
      }
    }

    const batch = await storage.createBatchRun(
      workspaceId,
      frameworkId,
      companies.length,
      listId,
      offPeakOnly === true,
      scoreOnly === true,
      reliability ? { runId: reliability.run.id, runKey: reliability.run.runKey, testCycleId, batteryLabel, deploymentFingerprint: requestedFingerprint ?? liveFingerprint } : undefined,
    );
    if (reliability) {
      await storage.updateReliabilityRunLifecycle(reliability.run.id, "running", { lastHeartbeatAt: new Date(), lastProgressAt: new Date() });
      await storage.recordReliabilityAuditEvent({ workspaceId, runId: reliability.run.id, batchId: batch.id, eventType: adopted ? "adoption" : "creation", fromState: reliability.run.lifecycleState, toState: "running", reason: adopted ? "concurrent request adopted the existing non-terminal run" : "reliability run created" });
    }

    const jobsData = companies.map((c) => ({ workspaceId, batchId: batch.id, companyId: c.id, companyName: c.name, frameworkId }));
    await storage.createAnalysisJobs(jobsData);
    const allJobs = await storage.getJobsForBatch(batch.id);
    const queueJobs = allJobs.filter((j: any) => j.status === "pending").map((j: any) => ({ jobId: j.id, companyId: j.companyId, frameworkId: j.frameworkId, batchId: batch.id, workspaceId, skipFetch: scoreOnly === true }));
    await addBatchJobs(queueJobs, workspaceId, batch.id);

    res.json({ success: true, adopted, runKey: reliability?.run.runKey ?? null, batchId: batch.id, scoreOnly: scoreOnly === true, totalJobs: companies.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Batch Status ───────────────────────────────────────────────────────────

apiRouter.get("/batch/status", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batch = await storage.getActiveBatchRun(workspaceId);

    // Honest "is anything actually running" summary (in-flight work + ETA),
    // distinguishing a portfolio batch run from a 1-company re-examination.
    let activeRun: any = null;
    try { activeRun = await storage.getActiveRunSummary(workspaceId); } catch { /* non-fatal */ }

    // A batch awaiting review is reported via the `review` field so the
    // dashboard can show the review banner even though it is not "running".
    let review: any = null;
    try {
      const rb = await storage.getLatestReviewableBatch(workspaceId);
      if (rb) {
        const reviewAlert = await storage.getActiveSystemAlert("batch_review");
        let reviewableCount = 1;
        try { reviewableCount = await storage.countReviewableBatches(workspaceId); } catch { /* non-fatal */ }
        let failures: Array<{ companyId: number; name: string; error: string }> = [];
        try {
          const raw = await storage.getFailedJobsForBatch(rb.id);
          failures = raw.map(f => ({ companyId: f.companyId, name: f.companyName, error: f.error }));
        } catch { /* non-fatal */ }
        review = {
          batchId: rb.id,
          completed: rb.completedJobs,
          failed: rb.failedJobs,
          failedCount: rb.failedJobs ?? failures.length,
          total: rb.totalJobs,
          failures,
          reviewableCount,
          message: reviewAlert?.message,
          since: reviewAlert?.created_at,
        };
      }
    } catch { /* non-fatal */ }

    // A TERMINAL batch (cancelled/completed/failed) that scored companies but was
    // never saved to Results is surfaced via `recoverable` so the dashboard can
    // offer a "Save results" control. pending_review batches are handled by the
    // `review` path above, so never double-surface: if a review is set, skip.
    let recoverable: any = null;
    try {
      if (!review) {
        recoverable = await storage.getLatestRecoverableBatch(workspaceId);
      }
    } catch { /* non-fatal */ }

    // A TERMINAL batch that scored ZERO companies (all failed) is surfaced via
    // `clearable` so the dashboard can offer a "Clear this run" control.
    // Disjoint from `recoverable` by scored count; defensively, if they resolve
    // to the same batchId prefer `recoverable` and null out `clearable`.
    let clearable: any = null;
    try {
      if (!review) {
        clearable = await storage.getLatestClearableBatch(workspaceId);
        if (clearable && recoverable && clearable.batchId === recoverable.batchId) {
          clearable = null;
        }
      }
    } catch { /* non-fatal */ }

    if (!batch) {
      // Even with no `running` batch row, there may be genuine in-flight work
      // (e.g. re-exam jobs). `activeRun` reflects that truthfully.
      return res.json({ running: !!activeRun, completed: 0, total: 0, failed: 0, review, recoverable, clearable, activeRun });
    }

    let reliabilityStatus: any = null;
    try {
      const run = await storage.getReliabilityRunForBatch(batch.id);
      if (run) {
        const thresholdMs = Number(process.env.RELIABILITY_STALL_THRESHOLD_MS || 45 * 60 * 1000);
        const classified = await storage.classifyBatchStall(batch.id, thresholdMs);
        await storage.recordReliabilityStatusTrace(run.id, batch.id, classified.progress, classified.classification);
        reliabilityStatus = {
          runId: run.id,
          runKey: run.runKey,
          lifecycleState: run.lifecycleState,
          acceptanceState: run.acceptanceState,
          lastHeartbeatAt: run.lastHeartbeatAt,
          terminalAt: run.terminalAt,
          ...classified.progress,
          stalled: classified.stalled,
          classification: classified.classification,
        };
      }
    } catch (error: any) {
      console.warn(`[Reliability] status trace failed (non-fatal): ${error?.message || error}`);
    }

    // Surface any active system alert (e.g. API credit exhaustion) so the
    // dashboard can render a banner without an extra request.
    let alert: any = null;
    try {
      // Surface either an LLM credit alert OR a residential-proxy credit alert.
      // The banner renders provider + message, so it already distinguishes an
      // out-of-credit proxy ("evomi_proxy") from an out-of-credit LLM provider.
      let a =
        (await storage.getActiveSystemAlert("credit_exhaustion")) ||
        (await storage.getActiveSystemAlert("proxy_credit_exhaustion"));
      // Delivery route for the newer provider/openrouter/balance alerts: when
      // SYSTEM_ALERT_BANNER_ALL_KINDS is enabled and no credit/proxy alert is
      // active, surface the most recent active alert of ANY kind so the existing
      // dashboard banner makes it human-visible (default off: preserves prior
      // behaviour). See docs: system_alerts_delivery.
      if (!a && (process.env.SYSTEM_ALERT_BANNER_ALL_KINDS || "").toLowerCase() === "true") {
        try {
          const all = await storage.getActiveSystemAlerts();
          if (all && all.length > 0) a = all[0]; // getActiveSystemAlerts orders by id DESC
        } catch { /* non-fatal */ }
      }
      if (a) alert = { kind: a.kind, provider: a.provider, message: a.message, since: a.created_at };
    } catch { /* non-fatal */ }

    // F2/F3 — surface the non-terminal (outstanding) jobs so the dashboard can
    // offer per-job "Mark stalled" / "Abort" controls. Generic: jobId + company
    // identity only. Terminal jobs (completed/failed) are excluded.
    let outstandingJobs: Array<{ jobId: number; companyId: number; companyName: string; status: string }> = [];
    try {
      const jobs = await storage.getJobsForBatch(batch.id);
      outstandingJobs = jobs
        .filter((j: any) => j.status !== "completed" && j.status !== "failed")
        .map((j: any) => ({ jobId: j.id, companyId: j.companyId, companyName: j.companyName, status: j.status }));
    } catch { /* non-fatal */ }

    res.json({
      // Only report running when there is genuinely in-flight work, not merely
      // a stale `running` batch row.
      running: !!activeRun,
      batchId: batch.id,
      completed: batch.completedJobs,
      failed: batch.failedJobs,
      total: batch.totalJobs,
      outstandingJobs,
      paused: !!alert,
      alert,
      review,
      recoverable,
      clearable,
      activeRun,
      reliabilityStatus,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Dedicated alerts endpoint (all active alerts) for the dashboard banner.
apiRouter.get("/system/alerts", async (_req: Request, res: Response) => {
  try {
    const alerts = await storage.getActiveSystemAlerts();
    res.json({ alerts });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Manually clear a credit-exhaustion alert (e.g. after confirming a top-up).
// This resumes paused processing on the next worker tick.
apiRouter.post("/system/alerts/resume", async (req: Request, res: Response) => {
  try {
    const { kind } = req.body || {};
    if (kind) {
      await storage.clearSystemAlert(kind);
    } else {
      // No kind specified: clear BOTH an LLM credit alert and a residential-proxy
      // credit alert so the single dashboard Resume button works regardless of
      // which service ran out of credit.
      await storage.clearSystemAlert("credit_exhaustion");
      await storage.clearSystemAlert("proxy_credit_exhaustion");
    }
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Registered Provider Names Endpoint ─────────────────────────────────────
// Generic read-only endpoint returning the names of every provider wired into
// the provider registry (ai-providers.ts). No framework/company knowledge — it
// simply reflects what is actually available for scoring, so the Settings UI
// can populate the cascade / provider dropdowns from the live registry instead
// of a hardcoded list that drifts out of sync.
apiRouter.get("/providers", async (_req: Request, res: Response) => {
  try {
    res.json({ providers: listProviderNames() });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Provider Operational Status Endpoint ───────────────────────────────────
// Safe read-only endpoint exposing provider health, failure class, pause state,
// retry_after, affected jobs/batches, and resumable batch IDs.
apiRouter.get("/providers/status", async (_req: Request, res: Response) => {
  try {
    const providerNames = getAvailableProviders().map(p => p.name);
    const trippedSet = new Set<string>();
    for (const name of providerNames) {
      if (isProviderTripped(name)) trippedSet.add(name);
    }
    const status = buildOperationalStatus(providerNames, trippedSet);
    const fallbackOrder = getConfiguredFallbackOrder();
    const pausedProviders = getAllPausedProviders();

    // Find resumable batches: running batches with jobs in pending/claimed state
    let resumableBatchIds: number[] = [];
    try {
      const r = await db.execute(sql`
        SELECT DISTINCT b.id FROM batch_runs b
        JOIN analysis_jobs j ON j.batch_id = b.id
        WHERE b.status = 'running'
          AND j.status IN ('pending', 'claimed')
        ORDER BY b.id DESC
        LIMIT 20
      `);
      resumableBatchIds = (r.rows as any[]).map(row => Number(row.id));
    } catch { /* non-fatal */ }

    // Recent failure events from durable storage (last 24h, max 50)
    let recentFailures: any[] = [];
    try {
      recentFailures = await storage.getRecentProviderFailures({ limit: 50 });
    } catch { /* non-fatal */ }

    res.json({
      providers: status,
      fallbackOrder,
      pausedProviders: pausedProviders.map(p => ({
        provider: p.provider,
        failureClass: p.failureClass,
        pausedAt: new Date(p.pausedAt).toISOString(),
        retryAfter: new Date(p.retryAfter).toISOString(),
        backoffMs: p.backoffMs,
        affectedJobIds: p.affectedJobIds,
        affectedBatchIds: p.affectedBatchIds,
        resumeCount: p.resumeCount,
        lastResumedAt: p.lastResumedAt ? new Date(p.lastResumedAt).toISOString() : null,
        lastResumedBy: p.lastResumedBy,
      })),
      resumableBatchIds,
      recentFailures,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Provider Resume Endpoint ───────────────────────────────────────────────
// Idempotent and auditable: resumes a paused provider, clears the credit
// breaker and system alert, and returns the affected batch IDs for the caller
// to verify. Safe to call multiple times.
apiRouter.post("/providers/resume", async (req: Request, res: Response) => {
  try {
    const { provider } = req.body || {};
    if (!provider || typeof provider !== "string") {
      return res.status(400).json({ error: "provider name is required" });
    }
    // Idempotent resume: clear process-local pause state
    const wasResumed = resumeProvider(provider, "manual");
    // Clear the credit breaker (process-local rolling window)
    resetCreditBreaker(provider);
    // Clear the persisted system alert so worker picks up the change
    await clearCreditAlert(provider);
    // Also clear the generic credit_exhaustion alert if it matches
    await storage.clearSystemAlert("credit_exhaustion", provider);

    // Record an audit event
    try {
      const { workspaceId } = getSessionContext(req);
      await storage.recordReliabilityAuditEvent({
        workspaceId,
        eventType: "provider_resume",
        reason: `Manual provider resume: ${provider} (wasActuallyPaused=${wasResumed})`,
        metadata: { provider, wasResumed, resumedAt: new Date().toISOString(), by: "manual" },
      });
    } catch { /* non-fatal audit */ }

    res.json({
      success: true,
      provider,
      wasActuallyPaused: wasResumed,
      message: wasResumed
        ? `Provider ${provider} resumed. Paused jobs will auto-retry on next worker tick.`
        : `Provider ${provider} was not paused (idempotent, no-op).`,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Reliability Run and Gate Report API ─────────────────────────────────────

apiRouter.get("/reliability/run/:runKey", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const run = await storage.getReliabilityRunByKey(String(req.params.runKey), workspaceId);
    if (!run) return res.status(404).json({ error: "Reliability run not found" });
    const batch = await storage.getBatchRunByReliabilityRunId(run.id, workspaceId);
    const progress = batch ? await storage.getBatchProgress(batch.id) : null;
    res.json({ run, batch, progress });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/reliability/recovery-plan", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const testCycleId = String(req.body.testCycleId || "").trim();
    const expectedLabels = Array.isArray(req.body.expectedLabels) ? req.body.expectedLabels.map((label: unknown) => String(label)) : [];
    if (!testCycleId || expectedLabels.length === 0) return res.status(400).json({ error: "testCycleId and expectedLabels are required" });
    const runs = await storage.getReliabilityRunsForCycle(testCycleId, workspaceId);
    res.json({ testCycleId, ...computeRecoveryLabels(expectedLabels, runs) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/reliability/gate-report/:testCycleId", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const report = await storage.getGateReport(String(req.params.testCycleId), workspaceId);
    if (!report) return res.status(404).json({ error: "Gate Report not found", complete: false });
    res.json({ complete: true, report });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/reliability/finalize", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const testCycleId = String(req.body.testCycleId || "").trim();
    if (!testCycleId) return res.status(400).json({ error: "testCycleId is required" });
    const snapshots = await storage.getAcceptedEvidenceSnapshots(testCycleId, workspaceId);
    const expectedCompanyCount = Number(req.body.expectedCompanyCount || snapshots[0]?.companiesCount || 0);
    const deploymentFingerprint = (req.body.deploymentFingerprint || snapshots[0]?.deploymentFingerprint || deploymentFingerprintFromEnvironment()) as DeploymentFingerprint;
    await enqueueReliabilityFinalizer({ kind: "reliability_finalizer", testCycleId, workspaceId, expectedCompanyCount, deploymentFingerprint });
    res.status(202).json({ queued: true, testCycleId, expectedCompanyCount });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Corpus Replay (G4 stability fix) ─────────────────────────────────────────
// Enqueue a score-only batch that replays the exact corpus from a source batch,
// eliminating corpus-selection instability in A/B reliability comparisons.
apiRouter.post("/analyze/replay", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { sourceBatchId, testCycleId, batteryLabel, commitSha, diagnosticRun } = req.body;
    const requestedFingerprint = req.body.deploymentFingerprint as DeploymentFingerprint | undefined;
    const liveFingerprint = deploymentFingerprintFromEnvironment();

    if (!sourceBatchId || !testCycleId || !batteryLabel || !commitSha) {
      return res.status(400).json({ error: "sourceBatchId, testCycleId, batteryLabel, and commitSha are required for corpus replay" });
    }

    // Validate source batch exists, is in this workspace, and is accepted/terminal-success
    const sourceBatch = await storage.getBatchRunById(Number(sourceBatchId), workspaceId);
    if (!sourceBatch) {
      return res.status(404).json({ error: "Source batch not found in this workspace" });
    }
    const sourceRun = sourceBatch.reliabilityRunId ? await storage.getReliabilityRunForBatch(sourceBatch.id) : null;
    if (sourceRun && sourceRun.acceptanceState !== "accepted") {
      return res.status(409).json({ error: "Source batch is not accepted (terminal-success)", acceptanceState: sourceRun.acceptanceState });
    }
    if (!sourceBatch.frameworkId) {
      return res.status(409).json({ error: "Source batch has no framework" });
    }

    // Validate deployment fingerprint
    if (requestedFingerprint) {
      try {
        assertProductionFingerprint(requestedFingerprint, liveFingerprint, diagnosticRun === true);
      } catch (fpErr: any) {
        return res.status(409).json({ error: fpErr.message, fingerprint: liveFingerprint });
      }
    }

    // Compute source corpus fingerprint from batch_corpus
    const { db: dbLocal } = await import("../db.js");
    const { sql: sqlLocal } = await import("drizzle-orm");
    const corpusRows = await dbLocal.execute(sqlLocal`
      SELECT DISTINCT company_id, document_id FROM batch_corpus
      WHERE batch_id = ${sourceBatch.id}
      ORDER BY company_id, document_id
    `);
    if (corpusRows.rows.length === 0) {
      return res.status(409).json({ error: "Source batch has no corpus snapshot (batch_corpus is empty)" });
    }
    const { createHash } = await import("crypto");
    const sourceCorpusFingerprint = createHash("sha256")
      .update(corpusRows.rows.map((r: any) => `${r.company_id}:${r.document_id}`).join(","))
      .digest("hex");

    // Validate same workspace/framework/list/ordered company IDs
    const sourceJobs = await storage.getJobsForBatch(sourceBatch.id);
    const sourceCompanyIds = sourceJobs.map((j: any) => j.companyId);
    if (sourceBatch.listId) {
      const listCompanies = await storage.getListCompanies(sourceBatch.listId);
      const listCompanyIds = listCompanies.map((c: any) => c.company.id);
      const sourceIdStr = sourceCompanyIds.join(",");
      const listIdStr = listCompanyIds.join(",");
      if (sourceIdStr !== listIdStr) {
        return res.status(409).json({ error: "Source batch company set/order does not match current list membership" });
      }
    }

    // Create reliability run
    const reliability = await storage.createOrAdoptReliabilityRun({
      workspaceId,
      testCycleId,
      commitSha,
      frameworkId: sourceBatch.frameworkId,
      listId: sourceBatch.listId ?? null,
      batteryLabel,
      deploymentFingerprint: requestedFingerprint ?? liveFingerprint,
      diagnosticRun: diagnosticRun === true,
    });

    // Create batch with replay provenance
    const batch = await storage.createBatchRun(
      workspaceId,
      sourceBatch.frameworkId,
      sourceCompanyIds.length,
      sourceBatch.listId ?? undefined,
      false, // offPeakOnly
      true,  // scoreOnly (replay is always score-only)
      { runId: reliability.run.id, runKey: reliability.run.runKey, testCycleId, batteryLabel, deploymentFingerprint: requestedFingerprint ?? liveFingerprint },
      { sourceBatchId: sourceBatch.id, sourceRunKey: sourceRun?.runKey ?? `batch-${sourceBatch.id}`, sourceCorpusFingerprint },
    );

    await storage.updateReliabilityRunLifecycle(reliability.run.id, "running", { lastHeartbeatAt: new Date(), lastProgressAt: new Date() });
    await storage.recordReliabilityAuditEvent({ workspaceId, runId: reliability.run.id, batchId: batch.id, eventType: "corpus_replay", reason: `corpus replay from source batch ${sourceBatch.id}`, metadata: { sourceBatchId: sourceBatch.id, sourceCorpusFingerprint } });

    // Create jobs and enqueue
    const companies: any[] = [];
    for (const cid of sourceCompanyIds) {
      const c = await storage.getCompanyById(cid, workspaceId);
      if (c) companies.push(c);
    }
    const jobsData = companies.map((c) => ({ workspaceId, batchId: batch.id, companyId: c.id, companyName: c.name, frameworkId: sourceBatch.frameworkId }));
    await storage.createAnalysisJobs(jobsData);
    const allJobs = await storage.getJobsForBatch(batch.id);
    const { addBatchJobs: addJobs } = await import("../queue.js");
    const queueJobs = allJobs.filter((j: any) => j.status === "pending").map((j: any) => ({
      jobId: j.id,
      companyId: j.companyId,
      frameworkId: j.frameworkId,
      batchId: batch.id,
      workspaceId,
      skipFetch: true,
      sourceBatchId: sourceBatch.id,
    }));
    await addJobs(queueJobs, workspaceId, batch.id);

    res.json({
      success: true,
      replay: true,
      runKey: reliability.run.runKey,
      batchId: batch.id,
      sourceBatchId: sourceBatch.id,
      sourceCorpusFingerprint,
      totalJobs: companies.length,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Batch Completion Review Gate ─────────────────────────────────────────────
// When a batch finishes with terminal failures it enters `pending_review` and
// nothing is saved to the Results page until the user resolves it here.

// GET the batch awaiting review (with the full failed-company list + errors).
apiRouter.get("/batch/review", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batch = await storage.getLatestReviewableBatch(workspaceId);
    if (!batch) return res.json({ pendingReview: false });
    const failures = await storage.getFailedJobsForBatch(batch.id);
    res.json({
      pendingReview: true,
      batchId: batch.id,
      completed: batch.completedJobs,
      failed: batch.failedJobs,
      total: batch.totalJobs,
      failures,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Re-examine the failed companies: reset their jobs to pending, re-enqueue into
// the SAME batch, flip the batch back to `running`, clear the review alert.
apiRouter.post("/batch/review/reexamine", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batch = await storage.getLatestReviewableBatch(workspaceId);
    if (!batch) return res.status(404).json({ error: "No batch awaiting review." });

    // Reset failed jobs -> pending (also resets companies + decrements counter).
    const jobs = await storage.requeueFailedJobsForBatch(batch.id);
    if (jobs.length === 0) {
      // Nothing actually failed (race) — just finalise.
      await finalizeBatchAndSave(batch.id, batch.frameworkId, workspaceId, batch.listId ?? undefined);
      return res.json({ success: true, reexamined: 0, finalised: true });
    }

    // Clear any stale BullMQ keys for this batch, then re-enqueue the failures.
    try { await removeBatchJobs(batch.id); } catch { /* non-fatal */ }
    const queueJobs = jobs.map((j) => ({
      jobId: j.id,
      companyId: j.companyId,
      frameworkId: j.frameworkId,
      batchId: batch.id,
      workspaceId,
      // Re-examine (second iteration): give these jobs the longer fetch-phase
      // budget so slow own-host primaries that were cut off on the first pass
      // (budget_exceeded) get fetched this time.
      recheck: true,
      // F1: this is a re-run of failed jobs — boost the scoring token budget and
      // pair a longer watchdog budget so truncated scoring gets room to complete.
      rerunBoost: true,
    }));
    await addBatchJobs(queueJobs, workspaceId, batch.id);

    // Flip batch back to running and clear the review alert.
    await storage.setBatchRunStatus(batch.id, "running");
    try { await storage.clearSystemAlert("batch_review", String(batch.id)); } catch { /* non-fatal */ }

    res.json({ success: true, reexamined: jobs.length, batchId: batch.id });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── P1.4 — operator "refresh corpus" action ─────────────────────────────────
// Purges the immutable framework-scoped frozen-corpus snapshot so the NEXT run of
// the affected (company, framework) pair(s) re-discovers cleanly and re-freezes a
// new locked set. Default is "locked" (P1.1/P1.2); this is the deliberate escape
// hatch. Requires an explicit frameworkId; companyId is optional (omit to refresh
// every company's snapshot for that framework). Additive endpoint; the purge
// EFFECT is gated by CORPUS_REFRESH_ENDPOINT (default ON) so it can be disabled in
// Railway without a redeploy. This only deletes snapshot rows — it never touches
// documents, scores or results; a subsequent normal re-run rebuilds the lock.
apiRouter.post("/corpus/refresh", async (req: Request, res: Response) => {
  try {
    getSessionContext(req); // auth / workspace scoping (throws if unauthenticated)
    if (!p1CorpusRefreshEndpointEnabled()) {
      return res.status(403).json({ error: "Corpus refresh is disabled (CORPUS_REFRESH_ENDPOINT=false)." });
    }
    const frameworkId = Number((req.body ?? {}).frameworkId);
    const companyIdRaw = (req.body ?? {}).companyId;
    if (!Number.isFinite(frameworkId) || frameworkId <= 0) {
      return res.status(400).json({ error: "frameworkId (positive integer) is required." });
    }
    // F1 (FRAMEWORK_LINEAGE_FREEZE): when ON, snapshots are keyed on the stable
    // lineage id, so the per-company purge must target that same key. OFF → the
    // key is the framework id exactly as before.
    let purgeKey = frameworkId;
    if (frameworkLineageFreezeEnabled()) {
      try {
        const { workspaceId } = getSessionContext(req);
        const fw = await storage.getFrameworkById(frameworkId, workspaceId);
        purgeKey = freezeFrameworkKey({
          flagOn: true,
          frameworkId,
          frameworkLineageId: (fw as any)?.frameworkLineageId,
        });
      } catch { /* fall back to frameworkId */ }
    }
    let purged: number;
    let scope: string;
    if (companyIdRaw != null && companyIdRaw !== "") {
      const companyId = Number(companyIdRaw);
      if (!Number.isFinite(companyId) || companyId <= 0) {
        return res.status(400).json({ error: "companyId, when supplied, must be a positive integer." });
      }
      purged = await storage.purgeFrozenCorpus(companyId, purgeKey);
      scope = `company ${companyId} / framework ${frameworkId}`;
    } else {
      purged = await storage.purgeFrozenCorpusForFramework(purgeKey);
      scope = `all companies / framework ${frameworkId}`;
    }
    console.log(`[P1.4] Corpus refresh: purged ${purged} frozen-snapshot row(s) for ${scope}; next run re-discovers.`);
    res.json({ success: true, purged, scope, note: "Snapshot purged; the next analysis run re-discovers and re-freezes." });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Discard the failures and finalise: save results (completed companies only) to
// the Results page and clear the review alert.
apiRouter.post("/batch/review/finalize", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batch = await storage.getLatestReviewableBatch(workspaceId);
    if (!batch) {
      // Nothing user-facing to review. This can happen when the only "reviewable"
      // batch was a system reliability/recovery run (now excluded), or the alert
      // is stale. Clear any lingering batch_review alert so the UI doesn't
      // dead-end on a Resolve action, and return success rather than a bare 404.
      try {
        await storage.clearSystemAlert("batch_review");
      } catch { /* non-fatal */ }
      return res.json({ success: true, finalised: false, nothingToReview: true });
    }

    await finalizeBatchAndSave(batch.id, batch.frameworkId, workspaceId, batch.listId ?? undefined);
    res.json({ success: true, finalised: true, batchId: batch.id });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Admin recovery: force-save the analysis_results snapshot for a specific batch
// that completed work but was never finalised (e.g. cancelled large batches).
// Rebuilds the snapshot from the intact company + measure_scores data using the
// same save path as a normal finalisation, so the Results page shows it.
apiRouter.post("/batch/:batchId/recover-results", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batchId = parseInt(String(req.params.batchId), 10);
    if (!Number.isFinite(batchId)) return res.status(400).json({ error: "Invalid batchId." });
    const batch = await storage.getBatchRunById(batchId, workspaceId);
    if (!batch) return res.status(404).json({ error: "Batch not found in this workspace." });
    // Explicit admin recovery: may rebuild the snapshot of a terminal (e.g.
    // cancelled) batch, but never flips a cancelled batch to completed.
    await finalizeBatchAndSave(batch.id, batch.frameworkId, workspaceId, batch.listId ?? undefined, { adminRecoverTerminal: true });
    // Look up the snapshot by batchId (the durable upsert ensures batchId is current)
    const saved = await storage.getAnalysisResults(workspaceId);
    const row = saved.find((r: any) => r.batchId === batchId);
    // Also check batch_runs for artifact and acceptance state
    const batchAfter = await storage.getBatchRunById(batchId, workspaceId);
    res.json({
      success: true,
      batchId,
      saved: !!row,
      companiesCount: row?.companiesCount ?? null,
      averageScore: row?.averageScore ?? null,
      acceptanceState: batchAfter?.acceptanceState ?? null,
      artifactId: batchAfter?.artifactId ?? null,
      snapshotSaved: !!(batchAfter as any)?.snapshotSaved,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Clear a terminal batch that scored ZERO companies (all failed) so it stops
// surfacing as an incomplete run. storage.clearEmptyBatch re-asserts every safety
// precondition server-side and throws BatchClearBlockedError (httpStatus 409) if
// the batch has any scored work — never deletes a batch with scored companies.
apiRouter.post("/batch/:batchId/clear", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batchId = parseInt(String(req.params.batchId), 10);
    if (!Number.isFinite(batchId)) return res.status(400).json({ error: "Invalid batchId." });
    await storage.clearEmptyBatch(batchId, workspaceId);
    res.json({ success: true, cleared: true, batchId });
  } catch (error: any) {
    // BatchClearBlockedError -> 409 (safety refusal); 404 not-found; else 500.
    const status = Number(error?.httpStatus) || 500;
    res.status(status).json({ error: error.message });
  }
});

apiRouter.post("/batch/cancel", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const batch = await storage.getActiveBatchRun(workspaceId);
    let snapshotSaved = false;
    if (batch) {
      const diagT0 = Date.now();
      cancelBatch(batch.id);
      const diagRemoved = await removeBatchJobs(batch.id);
      cancelTrace("c", { batch: batch.id, removed: diagRemoved, note: "active jobs not swept", ms: Date.now() - diagT0 });
      // Safeguard: preserve any completed companies on the Results page before
      // cancelling, so cancellation never silently discards finished work.
      try {
        snapshotSaved = await saveBatchSnapshot(batch.id, batch.frameworkId, workspaceId, batch.listId ?? undefined);
      } catch { /* non-fatal */ }
      await storage.cancelBatchRun(batch.id);
      cancelTrace("a", { batch: batch.id, pg_cancel: "returned", ms_since_request: Date.now() - diagT0 });
    }
    res.json({ success: true, snapshotSaved });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// F2 — "Mark stalled": force-fail ONE wedged job (orphaned pending/claimed with
// no live worker) so its batch can leave `running`. Counts it as a failure and,
// if it was the last outstanding job, finalises the batch (saving the completed
// companies to Results) via the same path as the review "discard & finalise".
// Generic: operates on jobId + workspace only; no company/framework identity.
apiRouter.post("/jobs/:jobId/mark-stalled", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const jobId = parseInt(String(req.params.jobId), 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return res.status(400).json({ error: "Invalid jobId." });
    }
    const marked = await storage.markJobStalled(jobId, workspaceId);
    if (!marked.found) {
      return res.status(404).json({ error: "Job not found in this workspace." });
    }
    if (!marked.transitioned) {
      // Already terminal (completed/failed) — nothing to do, don't double-count.
      return res.json({
        success: true,
        stalled: false,
        alreadyTerminal: true,
        previousStatus: marked.previousStatus,
        batchId: marked.batchId,
      });
    }
    // Count the failure and check whether this was the last outstanding job.
    const batchRow = (await storage.incrementBatchFailed(marked.batchId!)) as any;
    const completed = Number(batchRow?.completed_jobs ?? 0);
    const failed = Number(batchRow?.failed_jobs ?? 0);
    const total = Number(batchRow?.total_jobs ?? 0);
    let finalised = false;
    if (total > 0 && completed + failed >= total) {
      // Last outstanding job — finalise and save completed companies to Results
      // (same path as the review "discard & finalise"). finalizeBatchAndSave is
      // lifecycle-fenced: it refuses a cancelled/failed/completed batch.
      const batch = await storage.getBatchRunById(marked.batchId!, workspaceId);
      if (batch) {
        await finalizeBatchAndSave(batch.id, batch.frameworkId, workspaceId, batch.listId ?? undefined);
        finalised = true;
      }
    }
    res.json({
      success: true,
      stalled: true,
      jobId,
      batchId: marked.batchId,
      companyId: marked.companyId,
      completed,
      failed,
      total,
      finalised,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// F3 — "Abort" (abort-flush, option a): raise a per-job abort signal for ONE
// in-flight job. The worker's pipeline observes it at its next scoring checkpoint,
// persists whatever partial scores already exist, and marks the company
// analysisStatus='partial' (rather than discarding like a batch cancel). Used for
// a run that is not progressing or not vital — losing the remaining measures of
// that one company is acceptable. Generic: operates on jobId + workspace only;
// no company/framework identity. The abort key is Redis-backed (1h TTL) so the
// separate worker replica observes it; the worker clears it on completion.
apiRouter.post("/jobs/:jobId/abort", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const jobId = parseInt(String(req.params.jobId), 10);
    if (!Number.isFinite(jobId) || jobId <= 0) {
      return res.status(400).json({ error: "Invalid jobId." });
    }
    const job = await storage.getJobForWorkspace(jobId, workspaceId);
    if (!job) {
      return res.status(404).json({ error: "Job not found in this workspace." });
    }
    if (job.status === "completed" || job.status === "failed") {
      // Already terminal — nothing in flight to abort.
      return res.json({
        success: true,
        aborted: false,
        alreadyTerminal: true,
        status: job.status,
        batchId: job.batchId,
        companyId: job.companyId,
      });
    }
    await markJobAborted(jobId);
    // If the job is still queued (not yet claimed), proactively remove it from the
    // queue so it never starts; an in-flight job is left to flush its partial.
    if (job.status === "pending" || job.status === "queued") {
      try { if (job.batchId != null) await removeBatchJobs(job.batchId); } catch { /* non-fatal */ }
    }
    res.json({
      success: true,
      aborted: true,
      jobId,
      status: job.status,
      batchId: job.batchId,
      companyId: job.companyId,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/queue/stats", async (req: Request, res: Response) => {
  try {
    const stats = await getQueueStats();
    res.json(stats);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Environment Check (for debugging) ─────────────────────────────────────

apiRouter.get("/env-check", async (req: Request, res: Response) => {
  res.json({
    SERPER_API_KEY: process.env.SERPER_API_KEY ? `set (${process.env.SERPER_API_KEY.slice(0, 8)}...)` : "NOT SET",
    SERP_API_KEY: process.env.SERP_API_KEY ? `set (${process.env.SERP_API_KEY.slice(0, 8)}...)` : "NOT SET",
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ? "set" : "NOT SET",
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ? "set" : "NOT SET",
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ? "set" : "NOT SET",
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ? "set" : "NOT SET",
    REDIS_URL: process.env.REDIS_URL ? "set" : "NOT SET",
    DATABASE_URL: process.env.DATABASE_URL ? "set" : "NOT SET",
  });
});

// ─── Results ────────────────────────────────────────────────────────────────

apiRouter.get("/results", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    // Metadata only — excludes the large results_data blob so the list always
    // loads quickly regardless of snapshot size. Full data via GET /results/:id.
    const results = await storage.getAnalysisResultsMeta(workspaceId);
    res.json(results);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Aggregate LLM token + cost totals for a saved result, resolved via its batch.
// Reads the llm_usage_events table populated during the run (see lib/llm-usage.ts).
// Defined BEFORE "/results/:id" so the literal sub-path takes precedence.
//
// Cost is RECOMPUTED at read-time from the stored token counts × the CURRENT
// price table (built-in defaults + LLM_PRICE_TABLE_JSON overrides). We do NOT
// simply sum the stored *_cost_usd columns, because those were frozen at
// write-time — any event whose model was unpriced when it ran (or whose price
// has since changed) would otherwise be under-counted. Recomputing here means
// price-table fixes apply retroactively with no DB backfill. Models the current
// table still cannot price are surfaced explicitly (unpricedModels + count) so
// the total is never silently wrong.
apiRouter.get("/results/:id/cost", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id." });
    // Resolve the batch this result belongs to (workspace-scoped).
    const resRows = (await db
      .execute(sql`SELECT batch_id FROM analysis_results WHERE id = ${id} AND workspace_id = ${workspaceId}`)
      .then((x: any) => x.rows)) as any[];
    if (!resRows || resRows.length === 0) return res.status(404).json({ error: "Result not found." });
    const batchId = resRows[0].batch_id;
    if (batchId == null) {
      return res.json({
        resultId: id,
        batchId: null,
        totals: null,
        byModel: [],
        unpricedModels: [],
        unpricedModelCount: 0,
        note: "Result has no batch_id; cost not attributable.",
      });
    }
    // Pull raw token sums grouped by model/provider/call_type. Cost is derived
    // below from these tokens, NOT read from the stored cost columns.
    const byModelRows = (await db
      .execute(sql`
        SELECT model, provider, call_type,
          COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
          COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
          COUNT(*)::bigint AS call_count
        FROM llm_usage_events WHERE batch_id = ${batchId}
        GROUP BY model, provider, call_type`)
      .then((x: any) => x.rows)) as any[];

    const priceTable = loadPriceTable();
    const unpricedSet = new Set<string>();
    let grandInput = 0, grandOutput = 0, grandTotalCost = 0;
    let grandPromptTokens = 0, grandCompletionTokens = 0, grandTotalTokens = 0, grandCalls = 0;

    const byModel = byModelRows.map((r: any) => {
      const promptTokens = Number(r.prompt_tokens) || 0;
      const completionTokens = Number(r.completion_tokens) || 0;
      const totalTokens = Number(r.total_tokens) || 0;
      const callCount = Number(r.call_count) || 0;
      const model = r.model || "";
      const priced = lookupPrice(model, priceTable) != null;
      if (!priced && model) unpricedSet.add(model);
      // Recompute cost from tokens × current price table (null if unpriced).
      const cost = computeCost(
        { promptTokens, completionTokens, totalTokens },
        model,
        priceTable
      );
      grandPromptTokens += promptTokens;
      grandCompletionTokens += completionTokens;
      grandTotalTokens += totalTokens;
      grandCalls += callCount;
      grandInput += cost.inputCostUsd ?? 0;
      grandOutput += cost.outputCostUsd ?? 0;
      grandTotalCost += cost.totalCostUsd ?? 0;
      return {
        model,
        provider: r.provider,
        callType: r.call_type,
        promptTokens,
        completionTokens,
        totalTokens,
        callCount,
        priced,
        inputCostUsd: cost.inputCostUsd,
        outputCostUsd: cost.outputCostUsd,
        totalCostUsd: cost.totalCostUsd,
      };
    });
    // Highest-cost models first; unpriced (0) sink to the bottom.
    byModel.sort((a, b) => (b.totalCostUsd ?? 0) - (a.totalCostUsd ?? 0));

    const unpricedModels = Array.from(unpricedSet).sort();
    res.json({
      resultId: id,
      batchId,
      totals: {
        prompt_tokens: grandPromptTokens,
        completion_tokens: grandCompletionTokens,
        total_tokens: grandTotalTokens,
        call_count: grandCalls,
        input_cost_usd: grandInput,
        output_cost_usd: grandOutput,
        total_cost_usd: grandTotalCost,
      },
      byModel,
      unpricedModels,
      unpricedModelCount: unpricedModels.length,
      costComplete: unpricedModels.length === 0,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Streaming CSV export for a saved result. Defined BEFORE "/results/:id" so the
// literal sub-path takes precedence (same pattern as "/results/:id/cost" and
// "/results/:id/share"). This replaces the old client-side path that fetched the
// entire snapshot as one JSON and built the CSV in the browser: for large
// snapshots (>~850 companies) JSON.stringify over all rows exceeded V8's ~512MB
// max string length and the JSON endpoint returned HTTP 500 "Invalid string
// length". Here the CSV is written row-by-row with res.write(...) so the full CSV
// text is NEVER assembled as one string in memory (neither on the server nor in
// the browser). The COLUMN LOGIC is a byte-for-byte port of the client's old
// handleExportCSV so the output is structurally identical to what small snapshots
// produced before.
apiRouter.get("/results/:id/csv", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id." });
    const row = await storage.getAnalysisResultById(id, workspaceId);
    if (!row) return res.status(404).json({ error: "Result not found." });

    // Replicate the client filter: when excludeNonComprehensive is on, drop rows
    // whose research is explicitly NOT comprehensive; ALWAYS keep rows with no
    // research status (legacy snapshots — never drop a row we cannot classify).
    const exclParam = String((req.query.excludeNonComprehensive ?? "")).toLowerCase();
    const excludeNonComprehensive = exclParam === "1" || exclParam === "true";

    let rows: any[] = Array.isArray((row as any).resultsData) ? (row as any).resultsData : [];
    if (excludeNonComprehensive) {
      rows = rows.filter((r: any) => r.researchStatus?.comprehensive !== false);
    }

    // ── CSV escaping: identical to the client's escapeCSV ────────────────────
    const escapeCSV = (val: any) => {
      const str = String(val ?? "");
      return str.includes(",") || str.includes('"') || str.includes("\n")
        ? `"${str.replace(/"/g, '""')}"`
        : str;
    };

    // ── realQuotes: port of client/src/lib/quotes.ts (filter diagnostic blobs) ─
    const DIAG_SOURCE_URL_PREFIX = "diag://";
    const DIAG_SOURCES = new Set(["retrieval-diagnostic", "evidence-gate"]);
    const isRealQuote = (q: any): boolean => {
      if (!q) return false;
      const url = (q.sourceUrl || "").trim();
      if (url.toLowerCase().startsWith(DIAG_SOURCE_URL_PREFIX)) return false;
      const src = (q.source || "").trim().toLowerCase();
      if (DIAG_SOURCES.has(src)) return false;
      const text = (q.text || "").trim();
      if (!text) return false;
      if (text.startsWith('{"v":') || text.startsWith('{"topChunks"') || text.startsWith('{"quotesTotal"')) return false;
      return true;
    };
    const realQuotes = (quotes: any[] | null | undefined): any[] => (quotes || []).filter(isRealQuote);

    // Filename: match the client format `${frameworkName}-${formatDate(createdAt)}.csv`
    // where formatDate uses en-GB "DD Mon YYYY".
    const formatDate = (d: Date) =>
      new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    const frameworkName = (row as any).frameworkName || "results";
    const filename = `${frameworkName}-${formatDate((row as any).createdAt)}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/"/g, "'")}"`);

    // Derive measure titles from the first row that has measureScores (same as
    // the client).
    const measureTitles: string[] = [];
    for (const r of rows) {
      if (r.measureScores && Array.isArray(r.measureScores) && r.measureScores.length > 0) {
        r.measureScores.forEach((ms: any) => {
          if (ms.title && !measureTitles.includes(ms.title)) measureTitles.push(ms.title);
        });
        break;
      }
    }

    // ── Header row (identical column set/order to the client) ────────────────
    // GATE_RATIONALE_SYNC (1.5): when ON, add a dedicated never-truncated
    // "Override Reason" column per measure, surfaced independently of the
    // Rationale (evidenceSummary) value. When OFF, the column set is byte-for-byte
    // identical to today.
    const syncOn = gateRationaleSyncEnabled();
    // F6 SCORING_VOTE_EXPORT (default off): add a per-measure self-consistency vote
    // column. Verdict-neutral; when OFF the column set is byte-for-byte unchanged.
    const voteOn = scoringVoteExportEnabled();
    // F4 CSV_RUN_MANIFEST_EXPORT (default off): add a run-header section + per-company
    // corpus columns. When OFF the CSV is byte-for-byte unchanged.
    const manifestOn = csvRunManifestExportEnabled();
    // F4b CONFIDENCE_FLAGS_EXPORT (default off): append two read-only own-document
    // retrieval confidence columns per row. Computed via the shared helper from the
    // already-stored per-measure diag sidecars + the company's accepted corpus docs.
    // When OFF the column set is byte-for-byte unchanged.
    const confidenceOn = confidenceFlagsExportEnabled();
    // "Analysis Status" surfaces partial companies (soft-deadline/operator abort-flush)
    // distinctly from fully 'completed' ones, so a partial run is never read as complete
    // in the exported spreadsheet. Sourced from the per-company snapshot manifest.
    const baseHeaders = ["Company", "ISIN", "Sector", "Country", "Analysis Status", "Total Score (%)", "Measures Met", "Measures Total", "Coverage Level", "Missing Tier 1 Sources"];
    const measureHeaders: string[] = [];
    for (const title of measureTitles) {
      measureHeaders.push(`${title} - Score`);
      measureHeaders.push(`${title} - Rationale`);
      if (syncOn) measureHeaders.push(`${title} - Override Reason`);
      measureHeaders.push(`${title} - Supporting Quote`);
      measureHeaders.push(`${title} - Source Document`);
      measureHeaders.push(`${title} - Source Link`);
      measureHeaders.push(`${title} - Confidence`);
      if (voteOn) measureHeaders.push(`${title} - Self-Consistency Vote`);
      measureHeaders.push(`${title} - Rule ID`);
      measureHeaders.push(`${title} - Rule Version`);
      measureHeaders.push(`${title} - Rule Provenance`);
      measureHeaders.push(`${title} - Rule Source Field`);
      measureHeaders.push(`${title} - Framework Hash`);
      measureHeaders.push(`${title} - Fallback Reason`);
      measureHeaders.push(`${title} - Validation Status`);
      measureHeaders.push(`${title} - Trace Diagnostics`);
    }
    const researchHeaders = researchStatusCsvColumns(null).map((c) => c.header);
    // F4 per-company corpus columns appended at the end of each row (so the base
    // column set stays stable when only this flag is on).
    const corpusHeaders = manifestOn
      ? ["Corpus Hash", "Docs In Corpus", "Corpus Frozen At", "Replay (Y/N)"]
      : [];
    // F4b per-company confidence columns appended at the very end of each row.
    const confidenceHeaders = confidenceOn
      ? [
          RETRIEVAL_CONFIDENCE_CSV_HEADERS.noOwnDocumentFound,
          RETRIEVAL_CONFIDENCE_CSV_HEADERS.largestOwnDocumentNotUsed,
          RETRIEVAL_CONFIDENCE_CSV_HEADERS.emptyCorpusNoDocuments,
        ]
      : [];
    const headers = [...baseHeaders, ...measureHeaders, "Source Documents", ...researchHeaders, ...corpusHeaders, ...confidenceHeaders];

    // ── F4 CSV_RUN_MANIFEST_EXPORT: gather run manifest + per-company frozen-corpus
    //    data (only when the flag is ON; otherwise this block is skipped and the CSV
    //    is byte-identical to today). Sources: the stored run_manifests row for this
    //    batch, and the frozen_corpus_snapshot freeze timestamps. Best-effort: any
    //    failure degrades to blank cells rather than failing the export. ──────────
    let runManifest: any = null;
    const frozenAtByCompany = new Map<number, string>();
    let runIsReplay = false;
    // CHANGE 2 (RUN_HEADER_FULL_FLAG_SNAPSHOT): hoisted so the run header can print
    // the freeze key and a "Replay: N of total" line when that flag is ON.
    let freezeKeyForHeader: number | null = null;
    let totalCompanyCount = 0;
    let replayCompanyCount = 0;
    if (manifestOn) {
      try {
        const mRes = await db.execute(sql`
          SELECT run_mode, manifest FROM run_manifests
          WHERE batch_id = ${(row as any).batchId}
          ORDER BY emit_ts DESC LIMIT 1
        `);
        const mr = (mRes.rows as any[])[0];
        if (mr) {
          runManifest = mr.manifest ?? null;
          runIsReplay = String(mr.run_mode || "").toLowerCase() === "replay";
        }
      } catch { /* best-effort: leave runManifest null */ }
      try {
        // The freeze key is the framework's lineage id when FRAMEWORK_LINEAGE_FREEZE
        // is ON (so the lookup matches the write), else its own id.
        const fw = await storage.getFrameworkById((row as any).frameworkId, workspaceId);
        const freezeKey = freezeFrameworkKey({
          flagOn: frameworkLineageFreezeEnabled(),
          frameworkId: (row as any).frameworkId,
          frameworkLineageId: (fw as any)?.frameworkLineageId ?? null,
        });
        freezeKeyForHeader = Number.isFinite(freezeKey) ? Number(freezeKey) : null;
        const companyIds = Array.from(new Set(
          rows.map((r: any) => Number(r.companyId)).filter((n: number) => Number.isFinite(n))
        ));
        totalCompanyCount = companyIds.length;
        if (companyIds.length > 0) {
          const fRes = await db.execute(sql`
            SELECT company_id, MIN(created_at) AS frozen_at
            FROM frozen_corpus_snapshot
            WHERE framework_id = ${freezeKey} AND company_id = ANY(${companyIds})
            GROUP BY company_id
          `);
          for (const fr of (fRes.rows as any[])) {
            if (fr.frozen_at) frozenAtByCompany.set(Number(fr.company_id), new Date(fr.frozen_at).toISOString());
          }
        }
        replayCompanyCount = frozenAtByCompany.size;
      } catch (err) {
        // CHANGE 2: when RUN_HEADER_FULL_FLAG_SNAPSHOT is ON, surface the freeze-key
        // lookup failure instead of swallowing it silently. Still best-effort (the
        // export continues with blank corpus cells).
        if (runHeaderFullFlagSnapshotEnabled()) {
          console.warn("[export] freeze-key/frozen-corpus lookup failed:", (err as any)?.message ?? err);
        }
      }
    }

    // ── F4b CONFIDENCE_FLAGS_EXPORT: batch-load the per-company data the flags need
    //    that the snapshot rows do not carry — the company's own domain, and the
    //    char length of each accepted corpus document (to find the "largest own
    //    document"). SELECT-only, best-effort: any failure leaves the maps empty and
    //    the confidence cells blank rather than failing the export. The diag fed-chunk
    //    data itself already rides on each row's measureScores[].quotes sidecars. ────
    const companyDomainById = new Map<number, string>();
    // companyId -> array of { url, lengthChars } for every gate-accepted doc.
    const corpusDocsByCompany = new Map<number, Array<{ url: string; lengthChars: number }>>();
    if (confidenceOn) {
      const companyIds = Array.from(new Set(
        rows.map((r: any) => Number(r.companyId)).filter((n: number) => Number.isFinite(n))
      ));
      if (companyIds.length > 0) {
        try {
          const dRes = await db.execute(sql`
            SELECT id, domain FROM companies WHERE id = ANY(${companyIds})
          `);
          for (const cr of (dRes.rows as any[])) {
            if (cr && cr.id != null) companyDomainById.set(Number(cr.id), String(cr.domain ?? ""));
          }
        } catch (err) {
          console.warn("[export] confidence company-domain lookup failed:", (err as any)?.message ?? err);
        }
        try {
          const lRes = await db.execute(sql`
            SELECT d.company_id AS company_id, d.url AS url,
                   COALESCE(dc.content_length, length(d.content), 0) AS len
            FROM documents d
            LEFT JOIN document_content dc ON dc.id = d.content_id
            WHERE d.company_id = ANY(${companyIds}) AND d.gate_verdict = 'accept'
          `);
          for (const lr of (lRes.rows as any[])) {
            if (!lr || lr.company_id == null || !lr.url) continue;
            const cid = Number(lr.company_id);
            if (!corpusDocsByCompany.has(cid)) corpusDocsByCompany.set(cid, []);
            corpusDocsByCompany.get(cid)!.push({ url: String(lr.url), lengthChars: Number(lr.len) || 0 });
          }
        } catch (err) {
          console.warn("[export] confidence doc-length lookup failed:", (err as any)?.message ?? err);
        }
      }
    }

    // Write the header line first, then one row at a time. Rows are joined with a
    // leading "\n" separator (never a trailing one) so the byte output is
    // identical to the client's old `[header, ...rows].join("\n")`. The full CSV
    // string is never assembled in memory.
    //
    // F4: when ON, a run-header section precedes the data header. Each line is a
    // 2-column "key,value" pair (CSV-escaped), followed by a blank spacer line.
    if (manifestOn) {
      const gitSha = runManifest?.codeTree?.components?.git_sha ?? "";
      const fwHash = runManifest?.framework?.hash ?? "";
      const fwVersion = runManifest?.framework?.version ?? "";
      const runMode = runManifest?.runMode ?? (runIsReplay ? "replay" : "");
      const headerPairs: Array<[string, any]> = [
        ["Run Manifest", "CompanyIQ run export"],
        ["Git Commit", gitSha],
        ["Framework ID", (row as any).frameworkId ?? ""],
        ["Framework Content Hash", fwHash],
        ["Framework Version", fwVersion],
        ["Run Mode", runMode],
        ["Non-Default Flags", snapshotNonDefaultScoringFixFlags()],
      ];
      // CHANGE 2 (RUN_HEADER_FULL_FLAG_SNAPSHOT): additively surface the resolved
      // freeze key and a replay count when that flag is ON.
      if (runHeaderFullFlagSnapshotEnabled()) {
        headerPairs.push(["Freeze Key", freezeKeyForHeader ?? ""]);
        headerPairs.push(["Replay", `${replayCompanyCount} of ${totalCompanyCount}`]);
      }
      for (const [k, v] of headerPairs) {
        res.write([escapeCSV(k), escapeCSV(v)].join(",") + "\n");
      }
      res.write("\n"); // blank spacer between manifest block and data header
    }
    res.write(headers.map(escapeCSV).join(","));

    for (const r of rows) {
      // BINARY SCORING via the SINGLE canonical aggregator (shared/verdict.ts) so
      // the CSV denominator matches the screen: excludes abstained AND backfilled.
      const cs = computeCompanyScore(r.measureScores || []);
      const binaryTotalScore = cs.answeredCount > 0 ? cs.totalScorePct : (r.totalScore ?? 0);
      const binaryMeasuresMet = cs.answeredCount > 0 ? cs.measuresMet : (r.measuresMetCount ?? "");

      const baseValues = [
        r.companyName || "",
        r.isin || "",
        r.sector || "",
        r.country || "",
        // Partial companies carry analysisStatus='partial' in the snapshot manifest;
        // everything else in a saved results snapshot is a completed analysis.
        r.manifest?.analysisStatus || "completed",
        binaryTotalScore,
        binaryMeasuresMet,
        r.measuresTotalCount ?? "",
        r.coverageLevel || "unknown",
        (r.missingTier1 || []).join("; "),
      ];

      // Lookup title -> URL from sourceDocuments.
      const titleToUrl: Record<string, string> = {};
      for (const doc of (r.sourceDocuments || [])) {
        if (doc.title && doc.url) titleToUrl[doc.title.toLowerCase()] = doc.url;
        if (doc.url) titleToUrl[doc.url.toLowerCase()] = doc.url;
      }

      const measureValues: string[] = [];
      for (const title of measureTitles) {
        const ms = (r.measureScores || []).find((m: any) => m.title === title);
        if (ms) {
          measureValues.push(normalizeVerdict(ms.verdict || (ms.score > 0 ? "Yes" : "No")));
          measureValues.push(ms.evidenceSummary || "");
          if (syncOn) {
            // Never-truncated override reason: prefer the dedicated field, else
            // recover it from the [OVERRIDE: …] marker on the (untruncated) summary.
            measureValues.push(ms.verdictOverrideReason || extractVerdictOverrideReason(ms.evidenceSummary) || "");
          }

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
          if (voteOn) {
            // Prefer the structured stamp; fall back to parsing the
            // "[Self-consistency X/Y on …]" note already embedded in verdictNuance
            // (present on older snapshots that predate the structured field).
            let vote = (ms as any).selfConsistencyVote || "";
            // CHANGE 6: the vote is now persisted inside the decision_trace jsonb
            // (gated on this same SCORING_VOTE_EXPORT flag at write time), so read it
            // back from there when the live object does not carry it.
            if (!vote) vote = readSelfConsistencyVoteFromTrace(ms.decisionTrace);
            if (!vote && typeof ms.verdictNuance === "string") {
              const m = ms.verdictNuance.match(/\[Self-consistency\s+(\d+)\/(\d+)/i);
              if (m) vote = `${m[1]}/${m[2]}`;
            }
            measureValues.push(vote);
          }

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
          if (syncOn) measureValues.push("");
          measureValues.push("", "", "", "", "", "");
          if (voteOn) measureValues.push("");
          measureValues.push("", "", "", "", "", "", "", "");
        }
      }

      const sourceDocs = (r.sourceDocuments || [])
        .map((d: any) => `${d.title || ""} [${d.url || ""}]`)
        .filter(Boolean)
        .join(" ; ");

      const researchValues = researchStatusCsvColumns(r.researchStatus).map((c) => c.value);

      // F4 per-company corpus values (only when manifestOn; else empty array keeps
      // the row byte-identical to today).
      let corpusValues: any[] = [];
      if (manifestOn) {
        const docIds = String(r.corpusHash || "").split(",").filter(Boolean);
        const cid = Number(r.companyId);
        corpusValues = [
          r.corpusHashSha || "",
          docIds.length,
          frozenAtByCompany.get(cid) || "",
          runIsReplay ? "Y" : "N",
        ];
      }

      // F4b per-company confidence values (only when confidenceOn; else empty array
      // keeps the row byte-identical to today). Computed via the shared helper so the
      // CSV and the per-company UI produce the same booleans.
      let confidenceValues: any[] = [];
      if (confidenceOn) {
        const cid = Number(r.companyId);
        const flags = computeRetrievalConfidenceFlags({
          companyDomain: companyDomainById.get(cid) ?? null,
          documents: corpusDocsByCompany.get(cid) ?? [],
          measureScores: r.measureScores || [],
          // Manifest fallback (detail_gz fields already on the snapshot row) so OLDER
          // results that predate the diag sidecar — e.g. the 565 batch-2270
          // empty-corpus companies — still get flagged in the CSV.
          sourceDocuments: r.sourceDocuments || [],
          publicationRecords: r.publicationRecords || [],
          researchStatus: r.researchStatus || null,
        });
        confidenceValues = [
          flags.noOwnDocumentFound ? "YES" : "",
          flags.largestOwnDocumentNotUsed ? "YES" : "",
          flags.emptyCorpusNoDocuments ? "YES" : "",
        ];
      }

      const rowValues = [...baseValues, ...measureValues, sourceDocs, ...researchValues, ...corpusValues, ...confidenceValues];
      res.write("\n" + rowValues.map(escapeCSV).join(","));
    }

    res.end();
  } catch (error: any) {
    // If headers were already sent, we can only abort the stream.
    if (res.headersSent) {
      try { res.end(); } catch { /* noop */ }
      return;
    }
    res.status(500).json({ error: error.message });
  }
});

// Full single result (includes results_data). Used on demand for CSV export.
apiRouter.get("/results/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id." });
    const row = await storage.getAnalysisResultById(id, workspaceId);
    if (!row) return res.status(404).json({ error: "Result not found." });
    // A9 / WP15: apply the canonical publication view unless the policy is
    // `passthrough` (the default, byte-identical no-op). When armed (`annotate`/
    // `shadow`), each company's stored per-cell publication records are rendered
    // through the single toPublicationView accessor and surfaced as
    // `publicationViews` — additive; the existing fields are left untouched.
    const pubPolicy = resolvePublicationPolicy();
    if (pubPolicy !== "passthrough") {
      try {
        const resultsData = (row as any)?.resultsData;
        if (Array.isArray(resultsData)) {
          for (const company of resultsData) {
            const records = Array.isArray(company?.publicationRecords) ? company.publicationRecords : [];
            company.publicationViews = records.map((r: any) => toPublicationView(r, pubPolicy));
          }
        }
      } catch (viewErr: any) {
        console.warn(`[api] A9 publication view skipped for result ${id}: ${viewErr?.message || viewErr}`);
      }
    }
    res.json(row);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Bulk-delete multiple saved results in one request. Scoped to the workspace so
// a user can only ever delete their own results. Defined BEFORE "/results/:id"
// so the literal path takes precedence over the param route.
apiRouter.post("/results/bulk-delete", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const rawIds = (req.body && req.body.ids) || [];
    const ids: number[] = Array.isArray(rawIds)
      ? rawIds.map((n: any) => parseInt(String(n), 10)).filter((n: number) => Number.isFinite(n))
      : [];
    if (ids.length === 0) return res.status(400).json({ error: "No valid result ids provided." });
    const deleted = await storage.deleteAnalysisResults(ids, workspaceId);
    res.json({ success: true, deleted });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/results/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    await storage.deleteAnalysisResult(id, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Share Management ─────────────────────────────────────────────────────
// Toggle public sharing on/off for a result (opt-in)
apiRouter.post("/results/:id/share/toggle", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    const { isPublic, expiresInDays } = req.body || {};
    const { db } = await import("../db.js");
    const { sql } = await import("drizzle-orm");
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86400000).toISOString() : null;
    await db.execute(sql`
      UPDATE analysis_results
      SET is_public = ${isPublic !== false}, share_expires_at = ${expiresAt}
      WHERE id = ${id} AND workspace_id = ${workspaceId}
    `);
    res.json({ success: true, isPublic: isPublic !== false, shareExpiresAt: expiresAt });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Rotate (revoke old + generate new) share token
apiRouter.post("/results/:id/share/rotate", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    const { db } = await import("../db.js");
    const { sql } = await import("drizzle-orm");
    const { randomUUID } = await import("crypto");
    const newToken = randomUUID();
    await db.execute(sql`
      UPDATE analysis_results
      SET share_token = ${newToken}
      WHERE id = ${id} AND workspace_id = ${workspaceId}
    `);
    res.json({ success: true, shareToken: newToken });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/results/:id/share", async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid result id." });

    // ?format=summary (default) -> lightweight per-company scores, browser-friendly.
    // ?format=full            -> complete dataset incl. measures/quotes/sources, streamed.
    const format = String(req.query.format || "summary").toLowerCase();
    const wantFull = format === "full";

    // Public share endpoint - returns the results data as JSON
    const { db } = await import("./db.js");
    const { sql } = await import("drizzle-orm");

    // Cache for 5 min at the edge; payload is immutable per id+format.
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Content-Type", "application/json; charset=utf-8");

    if (!wantFull) {
      // Default summary view. Project ONLY the light per-company fields *inside Postgres*
      // via jsonb_array_elements + jsonb_build_object, so the ~100MB results_data blob is
      // never loaded into the app. For 2,440 companies this is ~0.5MB instead of ~100MB.
      const r = await db.execute(sql`
        SELECT
          ar.id, ar.framework_name, ar.list_name, ar.companies_count,
          ar.average_score, ar.created_at,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'companyName', e->>'companyName',
              'isin',        e->>'isin',
              'sector',      e->>'sector',
              'country',     e->>'country',
              'totalScore',  e->'totalScore',
              'measuresMetCount',   e->'measuresMetCount',
              'measuresTotalCount', e->'measuresTotalCount',
              'coverageLevel',      e->>'coverageLevel',
              'corpusValidityWarning', e->>'corpusValidityWarning',
              'hasRequiredDataDoc',    e->'hasRequiredDataDoc',
              'corpusHash',            e->>'corpusHash',
              -- WP02/A1 (additive): explicit research status, surfaced in the
              -- summary projection so the shared view renders the SAME status as
              -- the full export / API / CSV (CV07). Full format carries the whole
              -- row verbatim, so researchStatus flows there automatically.
              'researchStatus',        e->'researchStatus'
            ))
            FROM jsonb_array_elements(ar.results_data) e
          ), '[]'::jsonb) AS summary
        FROM analysis_results ar WHERE ar.id = ${id}
      `).then((x: any) => x.rows) as any[];
      const row = r[0];
      if (!row) return res.status(404).json({ error: "Result not found" });
      return res.json({
        id: row.id,
        frameworkName: row.framework_name,
        listName: row.list_name,
        companiesCount: row.companies_count,
        averageScore: row.average_score,
        createdAt: row.created_at,
        format: "summary",
        note: "Summary view. Append ?format=full for the complete dataset (measures, quotes, sources).",
        results: row.summary || [],
      });
    }

    // Full export. Load the blob once, then stream the JSON so we never re-buffer a second
    // ~100MB copy. Compression middleware gzips this on the wire (~100MB -> a few MB).
    const [result] = await db.execute(sql`SELECT * FROM analysis_results WHERE id = ${id}`).then((x: any) => x.rows) as any[];
    if (!result) return res.status(404).json({ error: "Result not found" });
    const meta = {
      id: result.id,
      frameworkName: result.framework_name,
      listName: result.list_name,
      companiesCount: result.companies_count,
      averageScore: result.average_score,
      createdAt: result.created_at,
      format: "full",
    };
    // Per-company storage: if gzipped detail rows exist, stream them one company
    // at a time (gunzip each row, write it) so we never build one giant string.
    // Legacy snapshots (no detail rows) stream from the results_data column array.
    const { gunzipSync } = await import("node:zlib");
    const detail = await db.execute(sql`SELECT detail_gz FROM analysis_result_companies WHERE result_id = ${id} ORDER BY seq ASC`).then((x: any) => x.rows) as any[];
    res.write('{');
    for (const [k, v] of Object.entries(meta)) {
      res.write(JSON.stringify(k) + ':' + JSON.stringify(v) + ',');
    }
    res.write('"results":[');
    if (Array.isArray(detail) && detail.length > 0) {
      for (let i = 0; i < detail.length; i++) {
        if (i > 0) res.write(',');
        // detail_gz is a gzipped JSON string of one company object — write it verbatim.
        res.write(gunzipSync(detail[i].detail_gz as Buffer).toString("utf8"));
      }
    } else {
      const rows: any[] = Array.isArray(result.results_data) ? result.results_data : [];
      for (let i = 0; i < rows.length; i++) {
        if (i > 0) res.write(',');
        res.write(JSON.stringify(rows[i]));
      }
    }
    res.write(']}');
    return res.end();
  } catch (error: any) {
    if (!res.headersSent) return res.status(500).json({ error: error.message });
    try { res.end(); } catch {}
  }
});

// ─── Settings ───────────────────────────────────────────────────────────────

apiRouter.get("/settings", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const settings = await storage.getSettings(workspaceId);
    res.json(settings);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/settings", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { key, value } = req.body;
    await storage.setSetting(workspaceId, key, value);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── User / Workspace Member Management ──────────────────────────────────────

// Only owners and admins may manage members.
async function requireAdmin(req: Request, res: Response): Promise<{ workspaceId: number; userId: number; role: string } | null> {
  const { workspaceId, userId } = getSessionContext(req);
  const role = await storage.getMemberRole(workspaceId, userId);
  if (role !== "owner" && role !== "admin") {
    res.status(403).json({ error: "You do not have permission to manage users in this workspace" });
    return null;
  }
  return { workspaceId, userId, role };
}

const VALID_ROLES = ["owner", "admin", "member"];

// List members of the current workspace.
apiRouter.get("/users", async (req: Request, res: Response) => {
  try {
    const { workspaceId, userId } = getSessionContext(req);
    const myRole = await storage.getMemberRole(workspaceId, userId);
    const members = await storage.getWorkspaceMembers(workspaceId);
    res.json({ members, currentUserId: userId, currentUserRole: myRole });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Add a member: either an existing user by email, or create a new user.
apiRouter.post("/users", async (req: Request, res: Response) => {
  try {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const { workspaceId } = ctx;
    const { email, name, password, role } = req.body;

    if (!email) return res.status(400).json({ error: "Email is required" });
    const memberRole = VALID_ROLES.includes(role) ? role : "member";
    const normalizedEmail = String(email).toLowerCase().trim();

    const existing = await storage.getUserByEmail(normalizedEmail);
    if (existing) {
      const alreadyRole = await storage.getMemberRole(workspaceId, existing.id);
      if (alreadyRole) {
        return res.status(409).json({ error: "This user is already a member of the workspace" });
      }
      await storage.addWorkspaceMember(workspaceId, existing.id, memberRole);
      return res.json({ success: true, userId: existing.id, created: false });
    }

    // New user — name and password required.
    if (!name || !password) {
      return res.status(400).json({ error: "Name and an initial password are required to create a new user" });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters" });
    }
    const user = await storage.createUserAndAddToWorkspace(normalizedEmail, password, name, workspaceId, memberRole);
    res.json({ success: true, userId: user.id, created: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Update a member's role.
apiRouter.patch("/users/:userId", async (req: Request, res: Response) => {
  try {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const { workspaceId } = ctx;
    const targetUserId = parseInt(req.params.userId);
    const { role } = req.body;

    if (!VALID_ROLES.includes(role)) {
      return res.status(400).json({ error: "Invalid role" });
    }
    const currentRole = await storage.getMemberRole(workspaceId, targetUserId);
    if (!currentRole) return res.status(404).json({ error: "User is not a member of this workspace" });

    // Prevent demoting the last remaining owner.
    if (currentRole === "owner" && role !== "owner") {
      const ownerCount = await storage.countWorkspaceOwners(workspaceId);
      if (ownerCount <= 1) {
        return res.status(400).json({ error: "Cannot demote the last owner of the workspace" });
      }
    }
    await storage.updateMemberRole(workspaceId, targetUserId, role);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Remove a member from the workspace.
apiRouter.delete("/users/:userId", async (req: Request, res: Response) => {
  try {
    const ctx = await requireAdmin(req, res);
    if (!ctx) return;
    const { workspaceId, userId } = ctx;
    const targetUserId = parseInt(req.params.userId);

    const currentRole = await storage.getMemberRole(workspaceId, targetUserId);
    if (!currentRole) return res.status(404).json({ error: "User is not a member of this workspace" });

    // Prevent removing the last remaining owner.
    if (currentRole === "owner") {
      const ownerCount = await storage.countWorkspaceOwners(workspaceId);
      if (ownerCount <= 1) {
        return res.status(400).json({ error: "Cannot remove the last owner of the workspace" });
      }
    }
    if (targetUserId === userId) {
      return res.status(400).json({ error: "You cannot remove yourself" });
    }
    await storage.removeWorkspaceMember(workspaceId, targetUserId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Trusted Sources ────────────────────────────────────────────────────────

apiRouter.get("/trusted-sources", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const sources = await storage.getTrustedSources(workspaceId);
    res.json(sources);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/trusted-sources", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const source = await storage.addTrustedSource(workspaceId, req.body.name, req.body.domain);
    res.json(source);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.patch("/trusted-sources/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    await storage.updateTrustedSource(parseInt(req.params.id), workspaceId, req.body);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/trusted-sources/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    await storage.deleteTrustedSource(parseInt(req.params.id), workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Excluded Sources ───────────────────────────────────────────────────────────

apiRouter.get("/excluded-sources", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const sources = await storage.getExcludedSources(workspaceId);
    res.json(sources);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/excluded-sources", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const source = await storage.addExcludedSource(workspaceId, req.body.domain, req.body.reason);
    res.json(source);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.patch("/excluded-sources/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    await storage.updateExcludedSource(parseInt(req.params.id), workspaceId, req.body);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/excluded-sources/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    await storage.deleteExcludedSource(parseInt(req.params.id), workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Platform Sources (GLOBAL — shared multi-tenant hosts) ──────────────────────
// Documents on these hosts are ALWAYS issuer-verified (override own-domain
// fast-path). The list is global across all workspaces.

apiRouter.get("/platform-sources", async (_req: Request, res: Response) => {
  try {
    const sources = await storage.getPlatformSources();
    res.json(sources);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/platform-sources", async (req: Request, res: Response) => {
  try {
    const source = await storage.addPlatformSource(req.body.domain, req.body.reason, false);
    res.json(source);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.patch("/platform-sources/:id", async (req: Request, res: Response) => {
  try {
    await storage.updatePlatformSource(parseInt(req.params.id), req.body);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/platform-sources/:id", async (req: Request, res: Response) => {
  try {
    await storage.deletePlatformSource(parseInt(req.params.id));
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Delete-and-suppress: keep a tombstone so the >=3-companies auto-detection
// will NOT re-add this domain even if it keeps qualifying.
apiRouter.post("/platform-sources/:id/suppress", async (req: Request, res: Response) => {
  try {
    const domain = await storage.suppressPlatformSource(parseInt(req.params.id));
    res.json({ success: true, domain });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Lift suppression so the domain can be auto-detected / re-activated again.
apiRouter.post("/platform-sources/:id/unsuppress", async (req: Request, res: Response) => {
  try {
    await storage.unsuppressPlatformSource(parseInt(req.params.id));
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Run the >=3-companies auto-detection now and upsert any qualifying hosts.
apiRouter.post("/platform-sources/detect", async (req: Request, res: Response) => {
  try {
    const min = parseInt(req.body?.minCompanies ?? "3", 10) || 3;
    const detected = await storage.detectAndUpsertPlatformSources(min);
    res.json({ detected, added: detected.filter(d => d.added).length, total: detected.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Single Company Analyze ─────────────────────────────────────────────────
apiRouter.post("/companies/:id/analyze", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const companyId = parseInt(req.params.id);
    const { scoreOnly, frameworkId: bodyFrameworkId } = req.body || {};
    const company = await storage.getCompanyById(companyId, workspaceId);
    if (!company) return res.status(404).json({ error: "Company not found" });

    // Resolve framework: explicit body param > company's most-recent framework > active (fallback).
    // NEVER silently score on the active framework when the company was last scored on another.
    let framework;
    const frameworks = await storage.getFrameworks(workspaceId);
    if (bodyFrameworkId) {
      framework = frameworks.find((f: any) => f.id === bodyFrameworkId);
    } else {
      const lastFwId = await storage.getMostRecentFrameworkIdForCompany(companyId, workspaceId);
      framework = frameworks.find((f: any) => f.id === lastFwId)
               ?? frameworks.find((f: any) => f.isActive);
    }
    if (!framework) {
      return res.status(400).json({ error: "No framework resolved. Pass frameworkId." });
    }

    // Reset company status
    await storage.updateCompany(company.id, workspaceId, { analysisStatus: "idle", totalScore: null, summary: null });

    // Create a batch for single company
    // FIX: listId must be undefined (not false); put flags in their correct slots.
    const batch = await storage.createBatchRun(
      workspaceId, framework.id, 1, undefined /*listId*/, false /*offPeakOnly*/, !!scoreOnly /*scoreOnly*/
    );

    // Create jobs in DB (same pattern as batch analyze)
    const jobsData = [{
      workspaceId,
      batchId: batch.id,
      companyId: company.id,
      companyName: company.name,
      frameworkId: framework.id,
    }];
    const dbJobs = await storage.createAnalysisJobs(jobsData);

    // Add to BullMQ queue
    const queueJobs = dbJobs.map((j) => ({
      jobId: j.id,
      companyId: j.companyId,
      frameworkId: j.frameworkId,
      batchId: batch.id,
      workspaceId,
      ...(scoreOnly ? { skipFetch: true } : {}),
    }));
    await addBatchJobs(queueJobs, workspaceId, batch.id);

    res.json({ success: true, batchId: batch.id });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Update Measure (PATCH) ─────────────────────────────────────────────────
apiRouter.patch("/frameworks/:frameworkId/measures/:measureId", async (req: Request, res: Response) => {
  // I76: PATCH by measureId (string) so callers can update scoringGuidance and
  // other fields without knowing the numeric row id. Accepts an object for
  // scoringGuidance and stringifies before storing.
  try {
    const { workspaceId } = getSessionContext(req);
    const frameworkId = parseInt(req.params.frameworkId);
    const measureId = req.params.measureId;
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "Framework not found" });

    const allowed = ["title", "definition", "scoringGuidance", "evidenceKeywords", "category", "requiredSourceTypes"];
    const updates: Record<string, any> = {};
    for (const f of allowed) {
      if (req.body[f] !== undefined) {
        if (f === "scoringGuidance" && typeof req.body[f] !== "string") {
          updates[f] = JSON.stringify(req.body[f]);
        } else {
          updates[f] = req.body[f];
        }
      }
    }
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No updatable fields provided" });
    }
    await storage.updateMeasure(frameworkId, measureId, updates as any);
    res.json({ success: true, updated: Object.keys(updates) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Delete Measure ─────────────────────────────────────────────────────────
apiRouter.delete("/frameworks/:frameworkId/measures/:measureId", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const measureId = parseInt(req.params.measureId);
    await storage.deleteFrameworkMeasure(measureId, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Delete Framework ───────────────────────────────────────────────────────
apiRouter.delete("/frameworks/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    await storage.deleteFramework(id, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    // See FrameworkDeleteBlockedError — map refusals to 409 (and 404 not-found).
    const status = Number(error?.httpStatus) || 500;
    res.status(status).json({ error: error.message });
  }
});

// ─── Get Single List ────────────────────────────────────────────────────────
apiRouter.get("/lists/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    const list = await storage.getListById(id, workspaceId);
    if (!list) return res.status(404).json({ error: "List not found" });
    const members = await storage.getListMembers(id, workspaceId);
    res.json({ ...list, members });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Delete List ────────────────────────────────────────────────────────────
apiRouter.delete("/lists/:id", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    await storage.deleteList(id, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── List Members ───────────────────────────────────────────────────────────
apiRouter.post("/lists/:id/members", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listId = parseInt(req.params.id);
    const { companyId } = req.body;
    await storage.addListMember(listId, companyId, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.delete("/lists/:id/members/:companyId", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listId = parseInt(req.params.id);
    const companyId = parseInt(req.params.companyId);
    await storage.removeListMember(listId, companyId, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Diagnostics ───────────────────────────────────────────────────────────
apiRouter.get("/batch/runs", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const runs = await storage.getBatchRuns(workspaceId);
    res.json(runs);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/diagnostics/recent-errors", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const errors = await storage.getRecentErrors(workspaceId);
    res.json(errors);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Score Anomalies (Expected-Score Outlier Detection) ───────────────────

apiRouter.get("/score-anomalies", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const status = (req.query.status as string) || "pending";
    // Framework-scope the "Review Suggested" banner: when the dashboard passes
    // the framework it is viewing, only that framework's anomalies are returned.
    // Anomalies from other frameworks must never pollute the current framework's
    // dashboard — and since no reset deletes anomaly rows, an unscoped query
    // leaves old frameworks' pending anomalies visible across every reset.
    const fwRaw = parseInt(String(req.query.frameworkId ?? ""), 10);
    const frameworkId = Number.isInteger(fwRaw) && fwRaw > 0 ? fwRaw : undefined;
    const anomalies = await storage.getScoreAnomalies(workspaceId, status, frameworkId);
    res.json(anomalies);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.get("/score-anomalies/count", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const count = await storage.countPendingAnomalies(workspaceId);
    res.json({ count });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/score-anomalies/:id/dismiss", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    await storage.dismissAnomaly(id, workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/score-anomalies/:id/reexamine", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const id = parseInt(req.params.id);
    // Get the anomaly to find the company
    const anomaly = await storage.getAnomalyById(id, workspaceId);
    if (!anomaly) return res.status(404).json({ error: "Anomaly not found" });
    // Enqueue re-examination using the typed storage contract.
    const result = await storage.enqueueReexamination({
      companyId: anomaly.companyId,
      companyName: anomaly.companyName,
      frameworkId: anomaly.frameworkId,
      workspaceId,
    });
    if (!result) return res.status(503).json({ error: "Could not enqueue re-examination" });
    // Mark anomaly as re_examined
    await storage.markAnomalyReexamined(id, workspaceId);
    res.json({ success: true, batchId: result.batchId, jobId: result.jobId });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/score-anomalies/bulk-dismiss", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: "ids required" });
    await storage.bulkDismissAnomalies(ids, workspaceId);
    res.json({ success: true, dismissed: ids.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/score-anomalies/bulk-reexamine", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: "ids required" });
    const anomalies = await storage.getAnomaliesByIds(ids, workspaceId);
    const results: Array<{ companyId: number; batchId: number; jobId: number }> = [];
    const reexaminedIds: number[] = [];
    for (const a of anomalies) {
      const r = await storage.enqueueReexamination({
        companyId: a.companyId,
        companyName: a.companyName,
        frameworkId: a.frameworkId,
        workspaceId,
      });
      if (r) {
        results.push({ companyId: a.companyId, batchId: r.batchId, jobId: r.jobId });
        reexaminedIds.push(a.id);
      }
    }
    if (reexaminedIds.length > 0) {
      await storage.bulkMarkAnomaliesReexamined(reexaminedIds, workspaceId);
    }
    res.json({ success: true, reexamined: results.length, results });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Admin: Seed anomaly detection for all completed companies in a framework
apiRouter.post("/score-anomalies/seed", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { frameworkId } = req.body;
    if (!frameworkId) return res.status(400).json({ error: "frameworkId required" });

    // Get all completed company IDs for this workspace
    const allCompanies = await storage.getCompletedCompanyIds(workspaceId);
    if (allCompanies.length === 0) return res.json({ flagged: 0, message: "No completed companies" });

    // Find the latest completed batch for this framework to use as the batch reference
    const latestBatch = await storage.getLatestCompletedBatch(workspaceId, Number(frameworkId));
    if (!latestBatch) return res.json({ flagged: 0, message: "No completed batch found for this framework" });

    const flagged = await detectScoreAnomalies({
      batchId: latestBatch.id,
      workspaceId,
      frameworkId: Number(frameworkId),
      companyIds: allCompanies,
    });

    res.json({ success: true, flagged, totalCompanies: allCompanies.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Document-Discovery Coverage Diagnostics ────────────────────────────────
// Surfaces companies whose latest document-discovery coverage
// (discoveryDiagnostics.fetchCoverage) is weak, split into two tiers, and lets
// the dashboard re-run analysis for all or a selected subset using the SAME
// non-destructive per-company enqueue path the "Re-examine" buttons use
// (storage.enqueueReexamination — NOT the broken ANY(array) selector).
//
// Tunable thresholds (env-overridable so they are easy to adjust in prod):
//   LOW_DISCOVERY_RATIO        (default 0.7) — fetchRatio below this = "low"
//   CRITICAL_DISCOVERY_MIN_DOCS (default 10) — documentsDiscovered below this = critical
//   CRITICAL_DISCOVERY_RATIO   (default 0.3) — fetchRatio below this = critical
const LOW_DISCOVERY_RATIO = Number(process.env.LOW_DISCOVERY_RATIO ?? "0.7");
const CRITICAL_DISCOVERY_MIN_DOCS = Number(process.env.CRITICAL_DISCOVERY_MIN_DOCS ?? "10");
const CRITICAL_DISCOVERY_RATIO = Number(process.env.CRITICAL_DISCOVERY_RATIO ?? "0.3");
const CRITICAL_DISCOVERY_MIN_FETCHED = 3; // documentsFetched below this = critical

type DiscoveryRow = {
  id: number;
  name: string;
  sector: string | null;
  country: string | null;
  documentsFetched: number;
  documentsDiscovered: number;
  fetchRatio: number;
  budgetExceeded: boolean;
  lowEvidence: boolean;
  critical: boolean;
  score: number | null;
  // Distinguishes WHY a company is in the critical discoveryTooLow list:
  //   "thin_corpus"     — too few documents were discovered in search (existing).
  //   "missing_primary" — corpus-readiness found no genuine own-issuer fetched
  //                       evidence (reason="primary_not_identified"); it may have
  //                       discovered plenty of docs, so numeric fetch figures can
  //                       be absent/irrelevant. The client guards numeric rendering.
  reason?: "thin_corpus" | "missing_primary";
};

apiRouter.get("/diagnostics/low-discovery", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    // Resolve the framework the dashboard is scoped to: an explicitly selected
    // framework (query param) wins, otherwise the workspace's active framework.
    // Never hardcode a workspace or framework id.
    const selectedFrameworkId = parseInt(String(req.query.frameworkId ?? ""), 10);
    let framework: any = null;
    if (Number.isInteger(selectedFrameworkId) && selectedFrameworkId > 0) {
      framework = await storage.getFrameworkById(selectedFrameworkId, workspaceId);
    }
    if (!framework) {
      framework = await storage.getActiveFramework(workspaceId);
    }

    let companies = await storage.getCompanies(workspaceId);
    // Scope to the active framework's universe — the list last analysed for it,
    // the same resolution /diagnostics/universe-completeness uses. A low-discovery
    // flag for a company OUTSIDE the current framework's universe is noise on this
    // dashboard, and (critically) a universe-scoped reset never touches such a
    // company, so it would otherwise linger as an unclearable warning. Only scope
    // when a universe list can be resolved; otherwise leave the workspace-wide
    // behaviour untouched so nothing is hidden when there is no universe context.
    if (framework?.id) {
      const { db } = await import("../db.js");
      const { sql } = await import("drizzle-orm");
      let listId = parseInt(String(req.query.listId ?? ""), 10);
      if (!Number.isInteger(listId) || listId <= 0) {
        const latest = (await db
          .execute(sql`
            SELECT list_id FROM batch_runs
            WHERE workspace_id = ${workspaceId}
              AND framework_id = ${framework.id}
              AND list_id IS NOT NULL
            ORDER BY id DESC LIMIT 1
          `)
          .then((x: any) => x.rows)) as any[];
        listId = Number(latest?.[0]?.list_id ?? 0);
      }
      if (listId > 0) {
        const memberRows = (await db
          .execute(sql`SELECT company_id FROM company_list_members WHERE list_id = ${listId}`)
          .then((x: any) => x.rows)) as any[];
        const memberIds = new Set(memberRows.map((r: any) => Number(r.company_id)));
        companies = companies.filter((c: any) => memberIds.has(c.id));
      }
    }
    // Two DISTINCT signals, one company in exactly one list:
    //   • discoveryTooLow — too few documents were FOUND in search. A thin corpus
    //     cannot be fixed by retrying fetches, so this check wins outright.
    //   • lowRetrieval    — enough documents were found, but too few were actually
    //     RETRIEVED/fetched (fetchRatio below the threshold). Usually caused by the
    //     per-company fetch-time budget being hit; re-running retries the un-fetched
    //     documents. `critical` marks the worst of these (ratio below the critical
    //     ratio, or fewer than CRITICAL_DISCOVERY_MIN_FETCHED documents retrieved).
    const discoveryTooLow: DiscoveryRow[] = [];
    const lowRetrieval: DiscoveryRow[] = [];

    for (const c of companies) {
      // Corpus-readiness: a company with no genuine own-issuer fetched evidence
      // (reason="primary_not_identified") belongs in the critical discoveryTooLow
      // list EVEN IF it discovered plenty of documents — the evidence base lacks
      // a usable primary disclosure, which retrying fetches won't necessarily
      // fix. This check WINS over the thin-corpus / low-retrieval classification
      // so such a company is never double-counted.
      const corpusReadiness = (c as any).discoveryDiagnostics?.corpusReadiness;
      const missingPrimary = corpusReadiness && corpusReadiness.ready === false;

      const cov = (c as any).discoveryDiagnostics?.fetchCoverage;
      const hasCov = cov && typeof cov.fetchRatio === "number";

      if (missingPrimary) {
        // Emit a critical row with whatever fields are available. Fetch figures
        // may be absent (corpus-readiness is independent of fetchCoverage); the
        // client guards numeric rendering so no NaN is shown.
        const documentsFetched = hasCov ? Number(cov.documentsFetched ?? 0) : 0;
        const documentsDiscovered = hasCov ? Number(cov.documentsDiscovered ?? 0) : 0;
        const fetchRatio = hasCov ? Number(cov.fetchRatio ?? 0) : 0;
        discoveryTooLow.push({
          id: c.id,
          name: c.name,
          sector: c.sector ?? null,
          country: c.country ?? null,
          documentsFetched,
          documentsDiscovered,
          fetchRatio,
          budgetExceeded: hasCov ? cov.budgetExceeded === true : false,
          lowEvidence: hasCov ? cov.lowEvidence === true : false,
          critical: true,
          score: typeof (c as any).totalScore === "number" ? (c as any).totalScore : null,
          reason: "missing_primary",
        });
        continue; // prefer discoveryTooLow; never also count in lowRetrieval
      }

      if (!hasCov) continue;
      const documentsFetched = Number(cov.documentsFetched ?? 0);
      const documentsDiscovered = Number(cov.documentsDiscovered ?? 0);
      const fetchRatio = Number(cov.fetchRatio ?? 0);
      const row: DiscoveryRow = {
        id: c.id,
        name: c.name,
        sector: c.sector ?? null,
        country: c.country ?? null,
        documentsFetched,
        documentsDiscovered,
        fetchRatio,
        budgetExceeded: cov.budgetExceeded === true,
        lowEvidence: cov.lowEvidence === true,
        critical:
          fetchRatio < CRITICAL_DISCOVERY_RATIO ||
          documentsFetched < CRITICAL_DISCOVERY_MIN_FETCHED,
        // Company score (same totalScore shown across the dashboard/Results/CSV),
        // so the diagnostics tables stay consistent with the rest of the UI.
        score: typeof (c as any).totalScore === "number" ? (c as any).totalScore : null,
        reason: "thin_corpus",
      };
      if (documentsDiscovered < CRITICAL_DISCOVERY_MIN_DOCS) {
        discoveryTooLow.push(row);
      } else if (fetchRatio < LOW_DISCOVERY_RATIO) {
        lowRetrieval.push(row);
      }
    }

    // Worst coverage first within each list.
    const byRatio = (a: DiscoveryRow, b: DiscoveryRow) => a.fetchRatio - b.fetchRatio;
    discoveryTooLow.sort(byRatio);
    lowRetrieval.sort(byRatio);

    res.json({
      frameworkId: framework?.id ?? null,
      frameworkName: framework?.name ?? null,
      thresholds: {
        lowDiscoveryRatio: LOW_DISCOVERY_RATIO,
        criticalMinDocs: CRITICAL_DISCOVERY_MIN_DOCS,
        criticalRatio: CRITICAL_DISCOVERY_RATIO,
        criticalMinFetched: CRITICAL_DISCOVERY_MIN_FETCHED,
      },
      // Signal-split keys (current client).
      discoveryTooLow,
      lowRetrieval,
      // Back-compat aliases for any stale cached bundle (old field names).
      criticalDiscovery: discoveryTooLow,
      lowDiscovery: lowRetrieval,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Universe completeness (list-level silent-failure detector) ──────────────
// FIX 1+3. /diagnostics/low-discovery above only sees companies that wrote
// fetch-coverage diagnostics — it SKIPS (`continue`) anything that failed before
// writing them, so silently-failed members never surface in any warning. This
// endpoint is UNCONDITIONAL: it enumerates every member of a list and reports
// each one that produced NO real measure score for the framework, then
// classifies WHY. This is the exact silent-failure class that slipped through on
// list MSCI_ACWI_011126 / framework 21 (stuck-transient jobs + evidence gaps).
apiRouter.get("/diagnostics/universe-completeness", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { db } = await import("../db.js");
    const { sql } = await import("drizzle-orm");

    // Framework: an explicitly selected framework (query param) wins, otherwise
    // the workspace's active framework. Never hardcode a workspace/framework id.
    const selectedFrameworkId = parseInt(String(req.query.frameworkId ?? ""), 10);
    let framework: any = null;
    if (Number.isInteger(selectedFrameworkId) && selectedFrameworkId > 0) {
      framework = await storage.getFrameworkById(selectedFrameworkId, workspaceId);
    }
    if (!framework) {
      framework = await storage.getActiveFramework(workspaceId);
    }
    const frameworkId: number | null = framework?.id ?? null;

    const emptyPayload = {
      frameworkId,
      frameworkName: framework?.name ?? null,
      listId: null as number | null,
      listName: null as string | null,
      listTotal: 0,
      scored: 0,
      missing: 0,
      byClassification: {} as Record<string, number>,
      missingCompanies: [] as any[],
    };
    if (!frameworkId) {
      return res.json(emptyPayload);
    }

    // List: an explicit query param wins, otherwise the list of the most recent
    // batch run for this framework in the workspace (the universe last analysed).
    let listId = parseInt(String(req.query.listId ?? ""), 10);
    if (!Number.isInteger(listId) || listId <= 0) {
      const latest = (await db
        .execute(sql`
          SELECT list_id FROM batch_runs
          WHERE workspace_id = ${workspaceId}
            AND framework_id = ${frameworkId}
            AND list_id IS NOT NULL
          ORDER BY id DESC LIMIT 1
        `)
        .then((x: any) => x.rows)) as any[];
      listId = Number(latest?.[0]?.list_id ?? 0);
    }
    if (!listId) {
      return res.json({ ...emptyPayload, frameworkId });
    }

    const listRow = (await db
      .execute(sql`SELECT name FROM company_lists WHERE id = ${listId}`)
      .then((x: any) => x.rows)) as any[];
    const listName: string | null = listRow?.[0]?.name ?? null;

    const totalRows = (await db
      .execute(sql`
        SELECT COUNT(*)::int AS n
        FROM company_list_members m
        JOIN companies c ON c.id = m.company_id
        WHERE m.list_id = ${listId} AND c.workspace_id = ${workspaceId}
      `)
      .then((x: any) => x.rows)) as any[];
    const listTotal = Number(totalRows?.[0]?.n ?? 0);

    // One set-based pass over the ~2.3k members: each list member LEFT JOINed to
    // (a) whether it has ANY measure score for this framework, and (b) its latest
    // analysis job for this framework. Keep only members with no measure score.
    const missingRows = (await db
      .execute(sql`
        WITH members AS (
          SELECT m.company_id, c.name, c.analysis_status, c.summary
          FROM company_list_members m
          JOIN companies c ON c.id = m.company_id
          WHERE m.list_id = ${listId} AND c.workspace_id = ${workspaceId}
        ),
        scored AS (
          SELECT DISTINCT company_id FROM measure_scores WHERE framework_id = ${frameworkId}
        ),
        latest_job AS (
          SELECT DISTINCT ON (company_id) company_id, status AS job_status, last_error
          FROM analysis_jobs
          WHERE framework_id = ${frameworkId}
          ORDER BY company_id, id DESC
        )
        SELECT mem.company_id, mem.name, mem.analysis_status, mem.summary,
               lj.job_status, lj.last_error
        FROM members mem
        LEFT JOIN scored sc ON sc.company_id = mem.company_id
        LEFT JOIN latest_job lj ON lj.company_id = mem.company_id
        WHERE sc.company_id IS NULL
        ORDER BY mem.company_id
      `)
      .then((x: any) => x.rows)) as any[];

    // Classify each missing member. Priority is deliberate: a company's DURABLE
    // state (analysis_status / summary) wins over its latest job row, because a
    // completed-with-insufficient-corpus company can have a LATER orphaned
    // 'failed' job that does not reflect the real outcome (observed on 88/718/
    // 1616). FIX 3 (SAFE PATH): we classify here rather than mutating
    // analysis_status at the pipeline sites — see the reader-audit comment in
    // server/lib/pipeline.ts for why that durable rewrite is unsafe.
    const CORPUS_RE = /insufficient corpus|primaries missing|primary disclosure|no documents could be fetched/i;
    const TRANSIENT = new Set(["fetching", "fetched", "analyzing", "queued", "processing"]);
    const byClassification: Record<string, number> = {};
    const missingCompanies = (missingRows || []).map((r: any) => {
      const status = String(r.analysis_status ?? "").toLowerCase();
      const summary = String(r.summary ?? "");
      const jobStatus = String(r.job_status ?? "").toLowerCase();
      const lastError = String(r.last_error ?? "");
      let classification: string;
      let errorSnippet: string | null = null;
      if (TRANSIENT.has(status)) {
        // Job frozen in a transient state — looks "in progress" forever.
        classification = "In progress / stuck";
        errorSnippet = lastError ? lastError.slice(0, 160) : null;
      } else if (status === "idle") {
        // Durable reset state. A reset sets analysis_status='idle' and deletes
        // measure_scores/documents, but does NOT delete the company's older
        // analysis_jobs rows — so an orphaned 'failed' (or 'completed') job can
        // remain. The durable 'idle' status is authoritative here: the company
        // has been cleared and simply awaits re-analysis, so classify it as "Not
        // analysed" and ignore the stale job. Without this, a freshly reset
        // universe shows a phantom "Processing failure" sub-count.
        classification = "Not analysed";
        errorSnippet = null;
      } else if (status === "completed" || CORPUS_RE.test(summary) || CORPUS_RE.test(lastError)) {
        // Pipeline finished but refused to score an incomplete corpus — reads as
        // "completed, score 0" with no measure rows at all.
        classification = "No corpus / evidence gap";
        errorSnippet = (summary || lastError || "").slice(0, 200) || null;
      } else if (status === "failed" || jobStatus === "failed") {
        // Compute/worker failure (EAGAIN / SIGABRT / timeout, etc.).
        classification = "Processing failure";
        errorSnippet = (lastError || summary || "").slice(0, 200) || null;
      } else {
        // No job and no scores — never analysed for this framework.
        classification = "Not analysed";
        errorSnippet = lastError ? lastError.slice(0, 160) : null;
      }
      byClassification[classification] = (byClassification[classification] ?? 0) + 1;
      return {
        id: Number(r.company_id),
        name: r.name ?? null,
        analysisStatus: r.analysis_status ?? null,
        classification,
        errorSnippet,
      };
    });

    res.json({
      frameworkId,
      frameworkName: framework?.name ?? null,
      listId,
      listName,
      listTotal,
      scored: listTotal - missingCompanies.length,
      missing: missingCompanies.length,
      byClassification,
      missingCompanies,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

apiRouter.post("/diagnostics/low-discovery/rerun", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { companyIds, frameworkId: bodyFrameworkId } = req.body as {
      companyIds?: number[];
      frameworkId?: number;
    };
    if (!Array.isArray(companyIds) || companyIds.length === 0) {
      return res.status(400).json({ error: "companyIds required" });
    }
    const ids = companyIds
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length === 0) {
      return res.status(400).json({ error: "no valid companyIds" });
    }

    // Resolve the framework to re-analyze under (selected wins, else active).
    let framework: any = null;
    const selFw = Number(bodyFrameworkId);
    if (Number.isInteger(selFw) && selFw > 0) {
      framework = await storage.getFrameworkById(selFw, workspaceId);
    }
    if (!framework) framework = await storage.getActiveFramework(workspaceId);
    if (!framework) return res.status(400).json({ error: "No active or selected framework" });

    const results: Array<{ companyId: number; batchId: number; jobId: number }> = [];
    const skipped: Array<{ companyId: number; reason: string }> = [];
    // Enqueue one company at a time via the SAME non-destructive reset+enqueue
    // path the existing "Re-examine" buttons use. Never a single ANY(array)
    // selector (Postgres 42809). Other companies' completed results are untouched.
    for (const companyId of ids) {
      const company = await storage.getCompanyById(companyId, workspaceId);
      if (!company) {
        skipped.push({ companyId, reason: "not found in workspace" });
        continue;
      }
      const r = await storage.enqueueReexamination({
        companyId,
        companyName: company.name,
        frameworkId: framework.id,
        workspaceId,
        recoveryReason: "manual re-run from low-discovery dashboard section",
      });
      if (r) {
        results.push({ companyId, batchId: r.batchId, jobId: r.jobId });
      } else {
        skipped.push({ companyId, reason: "could not enqueue" });
      }
    }

    res.json({ success: true, reruns: results.length, results, skipped });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 41-F / 42-E: Manual override for related_domains_manual (standardised auth pattern)
apiRouter.post("/companies/:id/related-domains-manual", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const cid = parseInt(req.params.id, 10);
    const { domains } = req.body as { domains: string[] };
    if (!Array.isArray(domains) || domains.some(d => typeof d !== "string")) {
      return res.status(400).json({ error: "domains must be string[]" });
    }
    const cleaned = domains
      .map(d => d.trim().toLowerCase())
      .filter(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
    await db.execute(sql`
      UPDATE companies SET related_domains_manual = ${JSON.stringify(cleaned)}::jsonb, updated_at = NOW()
      WHERE id = ${cid} AND workspace_id = ${workspaceId}
    `);
    res.json({ success: true, related_domains_manual: cleaned });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// F5: Manual setter for pinned_documents (mirrors related-domains-manual route).
// Input plumbing — always available; the pipeline already consumes pinnedDocuments.
apiRouter.post("/companies/:id/pinned-documents", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const cid = parseInt(String(req.params.id), 10);
    const { documents } = req.body as { documents: string[] };
    if (!Array.isArray(documents) || documents.some(d => typeof d !== "string")) {
      return res.status(400).json({ error: "documents must be string[]" });
    }
    const cleaned = Array.from(new Set(
      documents
        .map(d => d.trim())
        .filter(d => /^https?:\/\/\S+$/i.test(d))
    ));
    await db.execute(sql`
      UPDATE companies SET pinned_documents = ${JSON.stringify(cleaned)}::jsonb, updated_at = NOW()
      WHERE id = ${cid} AND workspace_id = ${workspaceId}
    `);
    res.json({ success: true, pinned_documents: cleaned });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 42-C: Reset discovery cache (FIGI + related domains) for a single company
apiRouter.post("/companies/:id/reset-discovery-cache", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    await storage.resetCompanyDiscoveryCache(parseInt(req.params.id, 10), workspaceId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 42-C: Reset discovery cache for all companies in a list
apiRouter.post("/lists/:id/reset-discovery-cache", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const listId = parseInt(req.params.id, 10);
    const activeBatches = await storage.getActiveBatchesForList(listId, workspaceId);
    if (activeBatches.length > 0) {
      return res.status(409).json({
        error: "Cannot reset while a batch is in-flight",
        activeBatchIds: activeBatches.map((b: any) => b.id),
      });
    }
    const resetCount = await storage.resetListDiscoveryCache(listId, workspaceId);
    res.json({ success: true, resetCount });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── I59d DIAGNOSTIC: controlled single-corpus probe ─────────────────────────
// Run `analyzeCompanyMeasures` for a company/framework with a hand-filtered
// subset of that company's docs. Purpose: disambiguate retrieval vs scoring
// as the ceiling on any measure. Read-only — never writes to measure_scores
// or any other persistent store.
//
// POST /api/diagnostic/analyze-subset
// Body: { companyId, frameworkId, docFilter: { includeSubstrings?: string[], excludeSubstrings?: string[] } }
// Response: verdicts + evidenceSummary + first 3 quotes per measure.
apiRouter.post("/diagnostic/analyze-subset", async (req: Request, res: Response) => {
  try {
    const { workspaceId } = getSessionContext(req);
    const { companyId, frameworkId, docFilter } = req.body as any;
    if (!companyId || !frameworkId) {
      return res.status(400).json({ error: "companyId and frameworkId are required" });
    }
    const company = await storage.getCompanyById(companyId, workspaceId);
    if (!company) return res.status(404).json({ error: "company not found" });
    const framework = await storage.getFrameworkById(frameworkId, workspaceId);
    if (!framework) return res.status(404).json({ error: "framework not found" });
    const measures = await storage.getFrameworkMeasures(frameworkId);

    // Build a URL/title filter over this company's fetched-ok docs, reading
    // content directly from documents + document_content (bypasses any content
    // stripping that API summary paths apply).
    const inc = ((docFilter?.includeSubstrings || []) as string[]).map((s) => s.toLowerCase()).filter(Boolean);
    const exc = ((docFilter?.excludeSubstrings || []) as string[]).map((s) => s.toLowerCase()).filter(Boolean);
    const rows = await db.execute(sql`
      SELECT d.id, d.url, d.title,
             COALESCE(dc.content, d.content) AS content
      FROM documents d
      LEFT JOIN document_content dc ON dc.id = d.content_id
      WHERE d.company_id = ${companyId}
        AND d.fetch_status = 'ok'
        AND COALESCE(dc.content_length, length(d.content)) > 50
      ORDER BY d.id
    `);
    const allDocs: any[] = (rows.rows as any[]).filter((r) => r.content && r.content.length > 50);
    const filtered = allDocs.filter((d) => {
      const hay = `${(d.title || "").toLowerCase()} ${(d.url || "").toLowerCase()}`;
      if (inc.length > 0 && !inc.some((s) => hay.includes(s))) return false;
      if (exc.length > 0 && exc.some((s) => hay.includes(s))) return false;
      return true;
    });

    if (filtered.length === 0) {
      return res.json({
        error: "no docs match filter",
        totalDocs: allDocs.length,
        sample: allDocs.slice(0, 5).map((d) => ({ id: d.id, title: d.title, url: d.url })),
      });
    }

    const documentTexts = filtered.map((d) => d.content as string);
    const documentUrls = filtered.map((d) => d.url as string);
    const documentTitles = filtered.map((d) => d.title as string);
    // Opt2 corpus hygiene: pass DB ids so dropped near-duplicate / stale docs log by id.
    const documentIds = filtered.map((d) => d.id as number);
    const totalChars = documentTexts.reduce((s, t) => s + t.length, 0);

    const analysis = await analyzeCompanyMeasures({
      workspaceId,
      companyName: company.name,
      companyId,
      documentTexts,
      documentUrls,
      documentTitles,
      documentIds,
      framework: framework as any,
      measures: measures as any,
      freshScoring: true,
    });

    const allM = analysis.categories.flatMap((c: any) => c.measures);
    const report = allM.map((m: any) => ({
      measureId: m.measureId,
      title: m.title,
      verdict: m.verdict,
      score: m.score,
      confidence: m.confidence,
      abstained: (m as any).abstained === true,
      evidenceSummary: (m.evidenceSummary || "").slice(0, 600),
      quotes: (m.quotes || [])
        .filter((q: any) => q.sourceUrl !== "diag://retrieval-v1")
        .slice(0, 3)
        .map((q: any) => ({
          text: (q.text || "").slice(0, 300),
          source: q.source,
          sourceUrl: q.sourceUrl,
        })),
    }));
    res.json({
      company: company.name,
      framework: framework.name,
      inputDocs: filtered.map((d) => ({ id: d.id, title: d.title, url: d.url, chars: d.content.length })),
      totalChars,
      totalScore: analysis.scorePercentage,
      measures: report,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message, stack: (error.stack || "").split("\n").slice(0, 5) });
  }
});

// ─── Measure-design diagnostic (Change E) ────────────────────────────────────
// GENERIC, framework-agnostic design-time diagnostic. SURFACES findings only —
// performs NO writes and NO auto-edits. Read-only.
//   GET /api/measure-design-diagnostic?frameworkId=<id>&batchIds=<id,id,...>
// batchIds is optional: 0 => pre-test only; 1 => pre+post; >=2 => pre+post+multi-run.
apiRouter.get("/measure-design-diagnostic", async (req: Request, res: Response) => {
  try {
    const frameworkId = parseInt(String(req.query.frameworkId ?? ""), 10);
    if (!frameworkId || Number.isNaN(frameworkId)) {
      return res.status(400).json({ error: "frameworkId query param is required" });
    }
    const batchIds = String(req.query.batchIds ?? "")
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    const report = await runMeasureDesignDiagnostic({ frameworkId, batchIds });
    res.json(report);
  } catch (error: any) {
    res.status(500).json({ error: error.message, stack: (error.stack || "").split("\n").slice(0, 5) });
  }
});
