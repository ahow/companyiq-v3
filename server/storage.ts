import { db } from "./db.js";
import { eq, ne, and, or, sql, desc, asc, inArray, notInArray, isNull } from "drizzle-orm";
import * as schema from "../shared/schema.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildRunKey, computeProgressSnapshot, deploymentFingerprintFromEnvironment, isHeartbeatStalled, type DeploymentFingerprint, type RunKeyInput, type RunLifecycleState } from "./lib/reliability.js";
import { promoteHardeningFields } from "./lib/framework-v2/promote-hardening-fields.js";
import { registrableDomainOf, classifySuggestedBucket, type SuggestedBucket } from "./lib/provenance.js";
import { diagTags, getDiagContext } from "./lib/diag-context.js";
import { isPartialBatch } from "./lib/results-visibility.js";
import { restoreCompanyToLastCompleted, INTERMEDIATE_STATUSES } from "./lib/restore-completed.js";
import { frozenCorpusContentHashReuse, frameworkScopeConfigEnrichEnabled, frozenCorpusFrameworkScopedEnabled } from "./lib/scoring-fix-flags.js";
import { enrichFrameworkScopeConfig } from "./lib/framework-scope-config.js";
import { type AttemptOwnership, type FenceDb, runFencedWrite, fenceLogScore, fenceLogTerminal, dispatchRevokedReason, lockJobAndBatch, claimPredicate, successCompletionPredicate, failureRecordPredicate, ownershipFromContext } from "./lib/lifecycle-fence.js";
import {
  documentUpsertFingerprint,
  shouldSkipDocumentUpsert,
  recordDocumentUpsert,
  invalidateDocumentUpsertForCompany,
  invalidateDocumentUpsertByDocId,
  clearDocumentUpsertDedupe,
} from "./lib/prep-compute-cache.js";

// ─── URL Hashing for Content Deduplication ─────────────────────────────────

function hashUrl(url: string): string {
  // Normalize URL before hashing: lowercase, trim, remove trailing slash
  const normalized = url.trim().toLowerCase().replace(/\/+$/, "");
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

// ─── User Operations ────────────────────────────────────────────────────────

export async function createUser(email: string, password: string, name: string) {
  const passwordHash = await bcrypt.hash(password, 12);
  const [user] = await db.insert(schema.users).values({ email, passwordHash, name }).returning();
  return user;
}

export async function getUserByEmail(email: string) {
  const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email));
  return user || null;
}

export async function getUserById(id: number) {
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, id));
  return user || null;
}

export async function verifyPassword(user: schema.User, password: string) {
  return bcrypt.compare(password, user.passwordHash);
}

/** Update a user's password (bcrypt cost 12). */
export async function updateUserPassword(userId: number, newPassword: string) {
  const passwordHash = await bcrypt.hash(newPassword, 12);
  await db.update(schema.users).set({ passwordHash }).where(eq(schema.users.id, userId));
}

// ─── Workspace Operations ───────────────────────────────────────────────────

export async function createWorkspace(name: string, ownerId: number) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const [workspace] = await db.insert(schema.workspaces).values({ name, slug, ownerId }).returning();
  // Add owner as a member
  await db.insert(schema.workspaceMembers).values({
    workspaceId: workspace.id,
    userId: ownerId,
    role: "owner",
  });
  return workspace;
}

export async function getUserWorkspaces(userId: number) {
  const memberships = await db
    .select({ workspace: schema.workspaces, role: schema.workspaceMembers.role })
    .from(schema.workspaceMembers)
    .innerJoin(schema.workspaces, eq(schema.workspaceMembers.workspaceId, schema.workspaces.id))
    .where(eq(schema.workspaceMembers.userId, userId));
  return memberships;
}

export async function getWorkspaceById(id: number) {
  const [workspace] = await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, id));
  return workspace || null;
}

export async function isWorkspaceMember(workspaceId: number, userId: number) {
  const [member] = await db
    .select()
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId)));
  return !!member;
}

export async function getAllWorkspaces() {
  return db.select({
    id: schema.workspaces.id,
    name: schema.workspaces.name,
    slug: schema.workspaces.slug,
  }).from(schema.workspaces).orderBy(asc(schema.workspaces.name));
}

export async function joinWorkspace(workspaceId: number, userId: number) {
  await db.insert(schema.workspaceMembers).values({
    workspaceId,
    userId,
    role: "member",
  }).onConflictDoNothing();
}

// ─── Workspace Member Management ────────────────────────────────────────────

// List all members of a workspace with their user details and role.
export async function getWorkspaceMembers(workspaceId: number) {
  return db
    .select({
      membershipId: schema.workspaceMembers.id,
      userId: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      role: schema.workspaceMembers.role,
      joinedAt: schema.workspaceMembers.joinedAt,
    })
    .from(schema.workspaceMembers)
    .innerJoin(schema.users, eq(schema.workspaceMembers.userId, schema.users.id))
    .where(eq(schema.workspaceMembers.workspaceId, workspaceId))
    .orderBy(asc(schema.users.name));
}

// Get a single member's role within a workspace (null if not a member).
export async function getMemberRole(workspaceId: number, userId: number): Promise<string | null> {
  const [member] = await db
    .select({ role: schema.workspaceMembers.role })
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId)));
  return member?.role ?? null;
}

// Add an existing user to a workspace with a given role (idempotent).
export async function addWorkspaceMember(workspaceId: number, userId: number, role: string = "member") {
  await db.insert(schema.workspaceMembers).values({ workspaceId, userId, role }).onConflictDoNothing();
  return getMemberRole(workspaceId, userId);
}

// Create a brand-new user and add them to the workspace in one step.
export async function createUserAndAddToWorkspace(
  email: string,
  password: string,
  name: string,
  workspaceId: number,
  role: string = "member"
) {
  const user = await createUser(email, password, name);
  await addWorkspaceMember(workspaceId, user.id, role);
  return user;
}

// Update a member's role within a workspace.
export async function updateMemberRole(workspaceId: number, userId: number, role: string) {
  await db
    .update(schema.workspaceMembers)
    .set({ role })
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId)));
  return getMemberRole(workspaceId, userId);
}

// Remove a member from a workspace.
export async function removeWorkspaceMember(workspaceId: number, userId: number) {
  await db
    .delete(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId)));
}

// Count members holding the "owner" role in a workspace (used to prevent
// removing or demoting the last owner).
export async function countWorkspaceOwners(workspaceId: number): Promise<number> {
  const rows = await db
    .select({ id: schema.workspaceMembers.id })
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.role, "owner")));
  return rows.length;
}

// ─── Company Operations (Workspace-Scoped) ──────────────────────────────────

export async function getCompanies(workspaceId: number) {
  return db.select({
    id: schema.companies.id,
    workspaceId: schema.companies.workspaceId,
    name: schema.companies.name,
    isin: schema.companies.isin,
    domain: schema.companies.domain,
    sector: schema.companies.sector,
    country: schema.companies.country,
    ticker: schema.companies.ticker,
    analysisStatus: schema.companies.analysisStatus,
    totalScore: schema.companies.totalScore,
    measuresMetCount: schema.companies.measuresMetCount,
    measuresTotalCount: schema.companies.measuresTotalCount,
    summary: schema.companies.summary,
    discoveryDiagnostics: schema.companies.discoveryDiagnostics,
    createdAt: schema.companies.createdAt,
    updatedAt: schema.companies.updatedAt,
  }).from(schema.companies).where(eq(schema.companies.workspaceId, workspaceId)).orderBy(asc(schema.companies.name));
}

export async function getCompanyById(companyId: number, workspaceId: number) {
  const [company] = await db
    .select()
    .from(schema.companies)
    .where(and(eq(schema.companies.id, companyId), eq(schema.companies.workspaceId, workspaceId)));
  return company || null;
}

export async function createCompany(data: schema.InsertCompany) {
  const [company] = await db.insert(schema.companies).values(data).returning();
  return company;
}

export async function updateCompany(companyId: number, workspaceId: number, data: Partial<schema.InsertCompany>) {
  const [company] = await db
    .update(schema.companies)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(schema.companies.id, companyId), eq(schema.companies.workspaceId, workspaceId)))
    .returning();
  return company;
}

export async function deleteCompany(companyId: number, workspaceId: number) {
  await db.delete(schema.companies).where(and(eq(schema.companies.id, companyId), eq(schema.companies.workspaceId, workspaceId)));
}

// ─── Company List Operations ────────────────────────────────────────────────

export async function getCompanyLists(workspaceId: number) {
  // Get own workspace lists + shared lists from other workspaces
  const lists = await db.select().from(schema.companyLists)
    .where(sql`${schema.companyLists.workspaceId} = ${workspaceId} OR ${schema.companyLists.isShared} = true`)
    .orderBy(desc(schema.companyLists.createdAt));
  
  // Add memberCount for each list
  const listsWithCounts = await Promise.all(
    lists.map(async (list) => {
      const [result] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.companyListMembers)
        .where(eq(schema.companyListMembers.listId, list.id));
      return { ...list, memberCount: result?.count || 0 };
    })
  );
  
  return listsWithCounts;
}

export async function createCompanyList(workspaceId: number, name: string, description?: string) {
  const [list] = await db.insert(schema.companyLists).values({ workspaceId, name, description }).returning();
  return list;
}

export async function updateCompanyList(listId: number, workspaceId: number, updates: { isShared?: boolean }) {
  await db.update(schema.companyLists)
    .set(updates)
    .where(and(eq(schema.companyLists.id, listId), eq(schema.companyLists.workspaceId, workspaceId)));
}

export async function getListCompanies(listId: number) {
  return db
    .select({ company: schema.companies })
    .from(schema.companyListMembers)
    .innerJoin(schema.companies, eq(schema.companyListMembers.companyId, schema.companies.id))
    .where(eq(schema.companyListMembers.listId, listId))
    .orderBy(asc(schema.companies.id));
}

export async function addCompanyToList(listId: number, companyId: number) {
  await db.insert(schema.companyListMembers).values({ listId, companyId }).onConflictDoNothing();
}

export async function removeCompanyFromList(listId: number, companyId: number) {
  await db.delete(schema.companyListMembers).where(
    and(eq(schema.companyListMembers.listId, listId), eq(schema.companyListMembers.companyId, companyId))
  );
}

// ─── Framework Operations (Workspace-Scoped) ────────────────────────────────

export async function getFrameworks(workspaceId: number) {
  // Get own workspace frameworks + shared frameworks from other workspaces
  return db.select().from(schema.frameworks)
    .where(sql`${schema.frameworks.workspaceId} = ${workspaceId} OR ${schema.frameworks.isShared} = true`)
    .orderBy(desc(schema.frameworks.updatedAt));
}

export async function getActiveFramework(workspaceId: number) {
  const [framework] = await db
    .select()
    .from(schema.frameworks)
    .where(and(eq(schema.frameworks.workspaceId, workspaceId), eq(schema.frameworks.isActive, true)));
  return framework || null;
}

export async function getFrameworkById(frameworkId: number, workspaceId: number) {
  // Also allow access to shared frameworks from other workspaces
  const [framework] = await db
    .select()
    .from(schema.frameworks)
    .where(sql`${schema.frameworks.id} = ${frameworkId} AND (${schema.frameworks.workspaceId} = ${workspaceId} OR ${schema.frameworks.isShared} = true)`);
  if (!framework) return null;

  // Instruction 50 — Root-cause fix (framework-agnostic, data-driven):
  //
  // Some frameworks have framework.evidenceKeywords stored as NULL because
  // topic-specific keywords are held per-measure in framework_measures rather
  // than at the framework row. Downstream code (HIGH_VALUE_RE fetch
  // prioritisation in pipeline.ts runFetchPhase; query-expansion; discovery)
  // reads (framework as any).evidenceKeywords and expects a populated array.
  // When it is NULL, the fetch-priority regex loses all topic-specific
  // patterns (only universal filings + document containers remain), causing
  // systematic under-retrieval on framework-relevant primary sources.
  //
  // The single source of truth is framework_measures.evidenceKeywords. This
  // block back-fills the framework-level view from the measure rows on every
  // read. No topic, company, or jurisdiction literal is introduced. New
  // frameworks inherit the same behaviour automatically. Behaviour is
  // deterministic (measure order + string sort).
  try {
    const existingKws = (framework as any).evidenceKeywords as string[] | null | undefined;
    if (!existingKws || existingKws.length === 0) {
      const measures = await getFrameworkMeasures(frameworkId);
      const kwSet = new Set<string>();
      for (const m of measures) {
        const mk = (m as any).evidenceKeywords as string[] | null | undefined;
        if (Array.isArray(mk)) {
          for (const kw of mk) {
            if (typeof kw === "string") {
              const norm = kw.trim().toLowerCase();
              if (norm.length >= 3) kwSet.add(norm);
            }
          }
        }
      }
      if (kwSet.size > 0) {
        // Sort by discriminativeness: longer multi-word phrases first (they are
        // more specific and better fetch-priority signals than short numeric or
        // year tokens like "2030"). Break length ties alphabetically for
        // determinism. Downstream code (pipeline.ts HIGH_VALUE_RE) truncates to
        // ~20 patterns via .slice(0, N); this ordering ensures the surviving
        // 20 are the most informative rather than the alphabetically-earliest.
        (framework as any).evidenceKeywords = Array.from(kwSet)
          .sort((a, b) => (b.length - a.length) || a.localeCompare(b));
      }
    }
  } catch (kwErr: any) {
    // Non-fatal: leave framework.evidenceKeywords as-is if measure lookup fails.
    console.warn(`[getFrameworkById] evidenceKeywords back-fill failed for framework ${frameworkId}: ${kwErr?.message ?? kwErr}`);
  }

  // Approach 2 (corpus-recall): normalise retrievalQueryTerms to a clean string[] on
  // every read so summarizeDocuments can consume it unconditionally. Drizzle already
  // maps the snake_case `retrieval_query_terms` column to camelCase; this guard only
  // coerces null / legacy rows to [] and drops non-strings. Fully backward-compatible.
  try {
    const rqt = (framework as any).retrievalQueryTerms as unknown;
    (framework as any).retrievalQueryTerms = Array.isArray(rqt)
      ? rqt.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : [];
  } catch {
    (framework as any).retrievalQueryTerms = [];
  }

  // Approach 2 (corpus-recall) — lazy backfill for EXISTING frameworks. New
  // frameworks get retrievalQueryTerms at creation (/v2/save); frameworks created
  // before that path existed have an empty column. When the terms are absent AND
  // the framework carries topic info (topicTerm / topicDescription / topicSynonyms),
  // generate the curated, DF-validated corpus-SELECTION vocabulary ONCE, persist it
  // to frameworks.retrieval_query_terms, and use it for the object returned here —
  // so generation becomes automatic in the dashboard/scoring flow (not CLI-only)
  // without an LLM call on every read. Mirrors the evidenceKeywords back-fill above.
  // Non-fatal and backward-compatible: on any failure it degrades to [] (or the
  // already-normalised value) and proceeds, and it NEVER regenerates once populated.
  try {
    const current = (framework as any).retrievalQueryTerms as string[];
    const hasTopicInfo =
      (typeof (framework as any).topicTerm === "string" && (framework as any).topicTerm.trim().length > 0) ||
      (typeof (framework as any).topicDescription === "string" && (framework as any).topicDescription.trim().length > 0) ||
      (Array.isArray((framework as any).topicSynonyms) && (framework as any).topicSynonyms.length > 0);
    if ((!current || current.length === 0) && hasTopicInfo) {
      const { completeWithFallback } = await import("./lib/ai-providers.js");
      const { generateRetrievalQueryTerms } = await import("./lib/framework-v2/retrieval-query-terms.js");
      const gen = await generateRetrievalQueryTerms(
        {
          topicTerm: (framework as any).topicTerm ?? null,
          topicSynonyms: Array.isArray((framework as any).topicSynonyms) ? (framework as any).topicSynonyms : [],
          topicDescription: (framework as any).topicDescription ?? null,
          frameworkName: (framework as any).name ?? null,
        },
        completeWithFallback as any,
      );
      if (gen.terms.length > 0) {
        // Persist once so subsequent reads skip generation.
        await db
          .update(schema.frameworks)
          .set({ retrievalQueryTerms: gen.terms } as any)
          .where(eq(schema.frameworks.id, frameworkId));
        (framework as any).retrievalQueryTerms = gen.terms;
        console.log(
          `[getFrameworkById] retrievalQueryTerms back-filled for framework ${frameworkId}: ${gen.terms.length} kept, ${gen.validation.dropped.length} dropped (of ${gen.raw.length} candidates)`,
        );
      }
    }
  } catch (rqtErr: any) {
    // Non-fatal: leave the already-normalised retrievalQueryTerms as-is.
    console.warn(`[getFrameworkById] retrievalQueryTerms back-fill failed for framework ${frameworkId}: ${rqtErr?.message ?? rqtErr}`);
  }

  // FRAMEWORK_SCOPE_CONFIG_ENRICH — back-fill entityType / universe /
  // reportingPeriodMonths / subsidiaryDomains from framework.metadata.scopeConfig
  // so the already-enabled REPORTING_PERIOD_ENFORCED / ENTITY_SCOPE_ENFORCED
  // strictness flags (which read exactly these fields in analyzer.ts) can engage.
  // Default OFF → returns the framework unchanged. Non-fatal: any throw falls back
  // to the un-enriched framework, consistent with the back-fills above.
  try {
    return enrichFrameworkScopeConfig(framework as any, {
      enabled: frameworkScopeConfigEnrichEnabled(),
    });
  } catch (scErr: any) {
    console.warn(`[getFrameworkById] scope-config enrich failed for framework ${frameworkId}: ${scErr?.message ?? scErr}`);
    return framework;
  }
}

export async function createFramework(data: schema.InsertFramework) {
  // Belt-and-suspenders promotion of the hardening fields the scorer reads
  // (antiInferenceRules / negativeKeywords) from the intake artefact into the
  // top-level columns whenever the caller left them empty. Central choke point
  // for every creation path (v2/save, v2/import, …) so a framework can never be
  // persisted with a populated intake artefact but null top-level hardening.
  // Non-destructive: never overwrites values the caller already set.
  const { framework: promoted, changed, promoted: fields } = promoteHardeningFields(data as any);
  if (changed) {
    console.log(`[storage.createFramework] promoted hardening field(s) from intake: ${fields.join(", ")}`);
  }
  const [framework] = await db.insert(schema.frameworks).values(promoted as schema.InsertFramework).returning();
  return framework;
}

export async function setActiveFramework(frameworkId: number, workspaceId: number) {
  // Deactivate all frameworks in workspace
  await db.update(schema.frameworks).set({ isActive: false }).where(eq(schema.frameworks.workspaceId, workspaceId));
  // Activate the specified one
  await db.update(schema.frameworks).set({ isActive: true }).where(
    and(eq(schema.frameworks.id, frameworkId), eq(schema.frameworks.workspaceId, workspaceId))
  );
}

export async function getFrameworkMeasures(frameworkId: number) {
  return db
    .select()
    .from(schema.frameworkMeasures)
    .where(eq(schema.frameworkMeasures.frameworkId, frameworkId))
    .orderBy(asc(schema.frameworkMeasures.categoryNumber), asc(schema.frameworkMeasures.displayOrder));
}

export async function createFrameworkMeasure(data: schema.InsertFrameworkMeasure) {
  const [measure] = await db.insert(schema.frameworkMeasures).values(data).returning();
  return measure;
}

/**
 * Additive, whitelisted per-measure field update used by the completeness
 * validator's backfill (Parts B & D). Only the completeness-relevant measure
 * fields may be written here; scoringGuidance is stringified if an object is
 * passed. Matches on (frameworkId, measureId). Backward-compatible: unknown
 * fields are ignored and existing values are only overwritten when a value is
 * explicitly provided.
 */
export async function updateFrameworkMeasureFields(
  frameworkId: number,
  measureId: string,
  fields: Partial<{
    requiredSourceTypes: string[];
    substantiveDefinition: string;
    fallbackYesCriterion: string;
    evidenceKeywords: string[];
    scoringGuidance: any;
  }>,
) {
  const allowed = ["requiredSourceTypes", "substantiveDefinition", "fallbackYesCriterion", "evidenceKeywords", "scoringGuidance"] as const;
  const toSet: Record<string, any> = {};
  for (const key of allowed) {
    const v = (fields as any)[key];
    if (v === undefined || v === null) continue;
    toSet[key] = key === "scoringGuidance" && typeof v === "object" ? JSON.stringify(v) : v;
  }
  if (Object.keys(toSet).length === 0) return;
  await db
    .update(schema.frameworkMeasures)
    .set(toSet as any)
    .where(and(eq(schema.frameworkMeasures.frameworkId, frameworkId), eq(schema.frameworkMeasures.measureId, measureId)));
}

export async function deleteFrameworkMeasures(frameworkId: number) {
  await db.delete(schema.frameworkMeasures).where(eq(schema.frameworkMeasures.frameworkId, frameworkId));
}

// ─── Document Operations (with Content Deduplication) ───────────────────────

export async function getAcceptedDocuments(companyId: number) {
  return db
    .select({
      id: schema.documents.id,
      companyId: schema.documents.companyId,
      url: schema.documents.url,
      title: schema.documents.title,
      type: schema.documents.type,
      gateVerdict: schema.documents.gateVerdict,
      gateReason: schema.documents.gateReason,
      fetchStatus: schema.documents.fetchStatus,
      fetchFailures: schema.documents.fetchFailures,
      failureReason: schema.documents.failureReason,
      sourceType: schema.documents.sourceType,
      extractionState: schema.documents.extractionState, // WP02/A1 (additive)
      fetchedAt: schema.documents.fetchedAt,
      createdAt: schema.documents.createdAt,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.companyId, companyId), eq(schema.documents.gateVerdict, "accept")))
    .orderBy(asc(schema.documents.id));  // 37-A.1: deterministic ordering
}

/**
 * RC1: capped body content for a company's gate-accepted first-party documents,
 * keyed by document id. Used ONLY to confirm an embeddable thematic disclosure is
 * actually present inside an umbrella report (the checklist content check). The
 * per-document character cap bounds memory (the whole point of this read is a
 * token membership test, not full-text processing). Reads the same
 * COALESCE(dc.content, d.content) source the rest of the pipeline uses.
 */
export async function getAcceptedDocContentMap(
  companyId: number,
  capChars: number,
): Promise<Map<number, string>> {
  const cap = Number.isFinite(capChars) && capChars > 0 ? Math.floor(capChars) : 500_000;
  const rows = await db.execute(sql`
    SELECT d.id AS id,
           LEFT(COALESCE(dc.content, d.content), ${cap}) AS content
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId}
      AND d.gate_verdict = 'accept'
      AND d.source_type = 'first_party'
      AND COALESCE(dc.content_length, length(d.content)) > 50
  `);
  const map = new Map<number, string>();
  for (const r of rows.rows as any[]) {
    if (r && r.id != null && typeof r.content === "string") {
      map.set(Number(r.id), r.content);
    }
  }
  return map;
}

// ─── P1.1/P1.2 — framework-scoped frozen-corpus snapshot ─────────────────────
// An immutable evidence set per (company_id, framework_id), frozen on the first
// successful assessment of that pair and reused byte-for-byte on every later run.
// This is the single biggest consistency lever (plan §3): the global
// getAcceptedDocuments(companyId) reuse set drifts as other runs touch the same
// company under other frameworks; this snapshot does not.
//
// OOM-SAFE: these rows reference content by document_id and carry only lightweight
// provenance (url, a content-identity hash, gate metadata). They NEVER hold body
// text — callers load bodies lazily from document_content by id, capped, exactly
// as getAcceptedDocContentMap does. See the frozen_corpus_snapshot DDL in db.ts.

export interface FrozenCorpusRow {
  documentId: number;
  url: string | null;
  contentHash: string | null;
  gateVerdict: string | null;
  sourceType: string | null;
}

/** Return the frozen snapshot rows for a (company, framework) pair, or [] when
 *  no snapshot exists yet (a genuine first assessment of that pair). Deterministic
 *  ORDER BY document_id so a corpus hash built from this is stable. */
export async function getFrozenCorpus(
  companyId: number,
  frameworkId: number,
): Promise<FrozenCorpusRow[]> {
  const rows = await db.execute(sql`
    SELECT document_id, url, content_hash, gate_verdict, source_type
    FROM frozen_corpus_snapshot
    WHERE company_id = ${companyId} AND framework_id = ${frameworkId}
    ORDER BY document_id ASC
  `);
  return (rows.rows as any[]).map((r) => ({
    documentId: Number(r.document_id),
    url: r.url ?? null,
    contentHash: r.content_hash ?? null,
    gateVerdict: r.gate_verdict ?? null,
    sourceType: r.source_type ?? null,
  }));
}

/** Freeze the current gate-accepted document set for a (company, framework) pair.
 *  IDEMPOTENT, FIRST-WINS: if a snapshot already exists for the pair it is left
 *  untouched (snapshot immutability — mirrors the batch_corpus freeze semantics in
 *  pipeline.ts), so concurrent runs on the same company under other frameworks can
 *  never alter it. OOM-safe: it SELECTs only id/url/url_hash/gate/source columns
 *  from documents+document_content — never body text. Returns the number of rows
 *  written (0 when the snapshot was already present). */
export async function writeFrozenCorpus(
  companyId: number,
  frameworkId: number,
): Promise<number> {
  const existing = await db.execute(sql`
    SELECT 1 FROM frozen_corpus_snapshot
    WHERE company_id = ${companyId} AND framework_id = ${frameworkId}
    LIMIT 1
  `);
  if (existing.rows.length > 0) return 0; // already frozen — immutable, do not touch

  // CHANGE 1 (FROZEN_CORPUS_FRAMEWORK_SCOPED, default OFF): when ON, restrict the
  // frozen set to documents accepted FOR THIS FRAMEWORK. The only relation that
  // links a framework to the documents it scored is batch_corpus (document_id)
  // ⋈ batch_runs (framework_id); we accept any framework id sharing the same
  // framework_lineage_id (falling back to the framework's own id when the lineage
  // is null) so a re-imported framework's frozen set survives an id change. When
  // OFF the filter is absent and the frozen set is the current per-company
  // accepted-document set, byte-for-byte as today.
  let frameworkScopeFilter = sql``;
  if (frozenCorpusFrameworkScopedEnabled()) {
    // Resolve the set of framework ids that are lineage-equivalent to this one.
    const lineageRows = await db.execute(sql`
      SELECT framework_lineage_id FROM frameworks WHERE id = ${frameworkId} LIMIT 1
    `);
    const lineageId =
      lineageRows.rows.length > 0 && (lineageRows.rows[0] as any).framework_lineage_id != null
        ? Number((lineageRows.rows[0] as any).framework_lineage_id)
        : null;
    let frameworkIds: number[] = [frameworkId];
    if (lineageId != null) {
      const sibRows = await db.execute(sql`
        SELECT id FROM frameworks WHERE framework_lineage_id = ${lineageId}
      `);
      const sibs = (sibRows.rows as any[])
        .map((r) => Number(r.id))
        .filter((n) => Number.isFinite(n));
      frameworkIds = Array.from(new Set<number>([frameworkId, ...sibs]));
    }
    const idList = sql.join(
      frameworkIds.map((id) => sql`${id}`),
      sql`, `,
    );
    frameworkScopeFilter = sql`
      AND d.id IN (
        SELECT bc.document_id
        FROM batch_corpus bc
        JOIN batch_runs br ON br.id = bc.batch_id
        WHERE bc.company_id = ${companyId}
          AND br.framework_id IN (${idList})
      )`;
  }

  const res = await db.execute(sql`
    INSERT INTO frozen_corpus_snapshot
      (company_id, framework_id, document_id, url, content_hash, gate_verdict, source_type)
    SELECT ${companyId}, ${frameworkId}, d.id, d.url, dc.url_hash, d.gate_verdict, d.source_type
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId}
      AND d.gate_verdict = 'accept'${frameworkScopeFilter}
    ON CONFLICT (company_id, framework_id, document_id) DO NOTHING
  `);
  return (res as any).rowCount ?? 0;
}

/** Purge the frozen snapshot for a (company, framework) pair (P1.4 operator
 *  "refresh corpus" action) so the next run re-discovers cleanly and re-freezes.
 *  When frameworkId is omitted, purges every framework snapshot for the company. */
export async function purgeFrozenCorpus(
  companyId: number,
  frameworkId?: number,
): Promise<number> {
  const res = frameworkId == null
    ? await db.execute(sql`DELETE FROM frozen_corpus_snapshot WHERE company_id = ${companyId}`)
    : await db.execute(sql`DELETE FROM frozen_corpus_snapshot WHERE company_id = ${companyId} AND framework_id = ${frameworkId}`);
  return (res as any).rowCount ?? 0;
}

/** 3.1 — build a content-identity index of the CURRENTLY-LIVE accepted corpus so
 *  a frozen snapshot can be re-resolved by content_hash/url when a documents-table
 *  reset has changed the ids out from under it. Returns the live document_content
 *  identity hash (url_hash) → live accepted document id, resolved via the same
 *  documents⋈document_content join writeFrozenCorpus froze. OOM-safe: selects only
 *  id/url_hash, never body text. Only called under FROZEN_CORPUS_CONTENT_HASH_REUSE. */
export async function getAcceptedContentHashMap(
  companyId: number,
): Promise<Map<string, number>> {
  const rows = await db.execute(sql`
    SELECT d.id AS id, dc.url_hash AS url_hash
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId}
      AND d.gate_verdict = 'accept'
      AND dc.url_hash IS NOT NULL
  `);
  const map = new Map<string, number>();
  for (const r of rows.rows as any[]) {
    if (r && r.url_hash != null && r.id != null) {
      const k = String(r.url_hash).trim();
      if (k && !map.has(k)) map.set(k, Number(r.id));
    }
  }
  return map;
}

/** 3.1 — cascade-invalidate frozen snapshots when a documents purge/reset deletes
 *  the rows a snapshot points at, for every company matching a subquery. Mirrors
 *  the company-subquery DELETE pattern the reset paths already use. Gated by the
 *  caller (FROZEN_CORPUS_CONTENT_HASH_REUSE); with the flag off it is never
 *  invoked, so reset behaviour is byte-for-byte unchanged. Returns rows deleted. */
export async function purgeFrozenCorpusForCompany(companyId: number): Promise<number> {
  const res = await db.execute(sql`DELETE FROM frozen_corpus_snapshot WHERE company_id = ${companyId}`);
  return (res as any).rowCount ?? 0;
}
export async function purgeFrozenCorpusForWorkspace(workspaceId: number): Promise<number> {
  const res = await db.execute(sql`
    DELETE FROM frozen_corpus_snapshot WHERE company_id IN (
      SELECT id FROM companies WHERE workspace_id = ${workspaceId}
    )`);
  return (res as any).rowCount ?? 0;
}
export async function purgeFrozenCorpusForList(listId: number): Promise<number> {
  const res = await db.execute(sql`
    DELETE FROM frozen_corpus_snapshot WHERE company_id IN (
      SELECT company_id FROM company_list_members WHERE list_id = ${listId}
    )`);
  return (res as any).rowCount ?? 0;
}

/** Purge EVERY company's frozen snapshot for one framework (P1.4 operator
 *  "refresh corpus" action at framework scope). Next run of each affected pair
 *  re-discovers cleanly and re-freezes. Returns the number of snapshot rows
 *  deleted. */
export async function purgeFrozenCorpusForFramework(
  frameworkId: number,
): Promise<number> {
  const res = await db.execute(sql`DELETE FROM frozen_corpus_snapshot WHERE framework_id = ${frameworkId}`);
  return (res as any).rowCount ?? 0;
}

/**
 * Evidence funnel (display-only): return ALL document rows for a company with
 * the provenance / gate / fetch columns needed to build the per-stage funnel
 * and the same-domain-third-party provenance-health signal. Additive, read-only
 * — does not change scoring. Unlike getAcceptedDocuments this is NOT filtered to
 * gate_verdict='accept', because the funnel must show discovered → fetched → dead
 * → gate-accepted → first/third-party stages across every source_type.
 */
export async function getAllDocumentsForFunnel(companyId: number) {
  return db
    .select({
      id: schema.documents.id,
      url: schema.documents.url,
      type: schema.documents.type,
      gateVerdict: schema.documents.gateVerdict,
      fetchStatus: schema.documents.fetchStatus,
      failureReason: schema.documents.failureReason,
      sourceType: schema.documents.sourceType,
      extractionState: schema.documents.extractionState,
    })
    .from(schema.documents)
    .where(eq(schema.documents.companyId, companyId))
    .orderBy(asc(schema.documents.id));
}

/**
 * U17: Update a document's source_type after re-classification with full
 * content. Used by the pipeline's corpus-build provenance filter to persist
 * upgrades (title-only misclassified third_party → issuer once content shows
 * an identity match) and downgrades (title-suggested issuer → third_party
 * when full content reveals the doc doesn't actually reference the issuer).
 */
export async function updateDocumentSourceType(
  docId: number,
  sourceType: "first_party" | "third_party"
): Promise<void> {
  await db.execute(sql`
    UPDATE documents SET source_type = ${sourceType} WHERE id = ${docId}
  `);
  // B1/WP10: source_type is one of the upsert-fingerprinted fields, so this write
  // makes any recorded upsert fingerprint for this row stale. Invalidate it so a
  // later upsert is never skipped against an out-of-date fingerprint.
  invalidateDocumentUpsertByDocId(docId);
}

/**
 * Document Pool: returns ALL ever-successfully-fetched documents for a company,
 * regardless of current fetch_status. This includes docs that were fetched in
 * prior runs (even under different frameworks) and may have been reset since.
 * The pool is safe because BM25 + topic-term signal self-filter off-topic docs.
 */
export async function getAllFetchedDocumentsForCompany(companyId: number) {
  // Return all documents that have content (either via content_id or inline),
  // including those currently marked 'ok' AND those that have content_id set
  // (meaning they were successfully fetched at some point, even if later reset).
  const rows = await db.execute(sql`
    SELECT d.id, d.company_id, d.url, d.title, d.type, d.gate_verdict,
           d.gate_reason, d.fetch_status, d.fetch_failures, d.fetched_at, d.created_at,
           d.source_type,
           COALESCE(dc.content, d.content) AS content
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId}
      AND (d.fetch_status = 'ok' OR d.content_id IS NOT NULL)
      AND COALESCE(dc.content_length, length(d.content)) > 50
    ORDER BY d.id
  `);
  return rows.rows as Array<{
    id: number;
    company_id: number;
    url: string;
    title: string | null;
    type: string;
    gate_verdict: string | null;
    gate_reason: string | null;
    fetch_status: string;
    fetch_failures: number;
    fetched_at: Date | null;
    created_at: Date;
    source_type: string | null;
    content: string | null;
  }>;
}

export async function getFetchedDocuments(companyId: number) {
  // JOIN with document_content to get deduplicated content
  // Falls back to inline content column for rows not yet migrated
  const rows = await db.execute(sql`
    SELECT d.id, d.company_id, d.url, d.title, d.type, d.gate_verdict,
           d.gate_reason, d.fetch_status, d.fetch_failures, d.fetched_at, d.created_at,
           COALESCE(dc.content, d.content) AS content
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId} AND d.fetch_status = 'ok'
    ORDER BY d.id                             -- 37-A.2: deterministic ordering
  `);
  return rows.rows as Array<{
    id: number;
    company_id: number;
    url: string;
    title: string | null;
    type: string;
    gate_verdict: string | null;
    gate_reason: string | null;
    fetch_status: string;
    fetch_failures: number;
    fetched_at: Date | null;
    created_at: Date;
    content: string | null;
  }>;
}

/**
 * Metadata-only variant of getFetchedDocuments. Returns ONLY {id, url, title}
 * and never reads the (potentially hundreds-of-MB) document content. Used by the
 * batch snapshot builder, which only needs url+title per source document. The
 * content-returning getFetchedDocuments above dragged the full corpus (~16GB for
 * a large batch) into the app process and OOM-crashed it during snapshot/finalise.
 */
export async function getFetchedDocumentsMeta(companyId: number) {
  const rows = await db.execute(sql`
    SELECT d.id, d.url, d.title
    FROM documents d
    WHERE d.company_id = ${companyId} AND d.fetch_status = 'ok'
    ORDER BY d.id
  `);
  return rows.rows as Array<{
    id: number;
    url: string;
    title: string | null;
  }>;
}

/**
 * Total character count of the company's USABLE corpus (all `ok` documents,
 * COALESCE-joined to deduplicated content). This is the decisive signal that
 * lets the auto-reexamination gate distinguish a fetch-coverage artifact (thin
 * corpus because key docs died) from a LEGITIMATE zero (a large real corpus
 * that simply contains no qualifying disclosure). A 3.6M-char corpus is never a
 * fetch failure, regardless of how many ancillary URLs went `dead`.
 */
export async function getCorpusCharCount(companyId: number): Promise<number> {
  const rows = await db.execute(sql`
    SELECT COALESCE(SUM(length(COALESCE(dc.content, d.content))), 0) AS total
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId} AND d.fetch_status = 'ok'
  `);
  return Number((rows.rows[0] as any)?.total || 0);
}

export async function upsertDocument(data: { companyId: number; url: string; title?: string; type: string; gateVerdict: string; gateReason?: string; sourceType?: string }) {
  // B1/WP10: skip genuine no-op upserts. The documents table has no updatedAt/
  // auto-timestamp, and ON CONFLICT updates only {title, gateVerdict, gateReason,
  // sourceType}; re-writing byte-identical values for those four fields is a true
  // no-op on observable DB state. We skip ONLY when THIS process already persisted
  // the exact same fingerprint for this (companyId,url) and nothing has invalidated
  // it since (row deletions and source_type mutations invalidate — see below). On
  // any miss, policy OFF, or doubt, the write proceeds ("when in doubt, write").
  // The off path is the exact pre-B1 code below, unconditionally.
  const fingerprint = documentUpsertFingerprint({
    title: data.title,
    gateVerdict: data.gateVerdict,
    gateReason: data.gateReason,
    sourceType: data.sourceType,
  });
  if (shouldSkipDocumentUpsert(data.companyId, data.url, fingerprint)) {
    return undefined;
  }
  const [doc] = await db
    .insert(schema.documents)
    .values(data)
    .onConflictDoUpdate({
      target: [schema.documents.companyId, schema.documents.url],
      set: { title: data.title, gateVerdict: data.gateVerdict, gateReason: data.gateReason, sourceType: data.sourceType },
    })
    .returning();
  recordDocumentUpsert(data.companyId, data.url, fingerprint, doc?.id);
  return doc;
}

export async function getDocumentByUrl(companyId: number, url: string) {
  const rows = await db.execute(sql`
    SELECT id FROM documents WHERE company_id = ${companyId} AND url = ${url} LIMIT 1
  `);
  return (rows.rows as any[])?.[0] || null;
}

export async function addDiscoveredDocument(companyId: number, url: string, title: string, sourceType: string) {
  await db.execute(sql`
    INSERT INTO documents (company_id, url, title, type, gate_verdict, gate_reason, fetch_status, source_type, fetch_failures)
    VALUES (${companyId}, ${url}, ${title}, 'pdf', 'accepted', 'pdf_harvest', 'pending', ${sourceType}, 0)
    ON CONFLICT (company_id, url) DO NOTHING
  `);
}

/**
 * WP05/Phase0 — pure derivation of the persisted `extraction_state` label.
 *
 * Prefers the REAL classifier label (`classifyExtractionCompleteness`) threaded
 * from the extraction call site: a truncated / timed-out-but-non-empty read
 * classifies 'partial' and MUST persist as such (this is what closes the
 * "small-PDF runtime gap"), NEVER silently 'complete'. Falls back to the legacy
 * binary length derivation ONLY when no classified label is supplied, so unrelated
 * callers are byte-for-byte unaffected. The column is never read by scoring /
 * analyzer, so this is verdict-invariant — it only feeds research-state accounting
 * and EX04 targeted re-retrieval routing.
 */
export type ExtractionStateLabel = "complete" | "partial" | "empty" | "unknown";
export function deriveExtractionState(
  contentLength: number,
  classifiedCompleteness?: ExtractionStateLabel | null,
): ExtractionStateLabel {
  if (classifiedCompleteness) return classifiedCompleteness;
  return contentLength > 0 ? "complete" : "empty";
}

export async function recordFetchSuccess(
  companyId: number,
  url: string,
  content: string,
  classifiedCompleteness?: ExtractionStateLabel | null,
) {
  // Step 1: Upsert content into the deduplicated document_content table
  const urlHash = hashUrl(url);
  const contentLength = content.length;

  const dcResult = await db.execute(sql`
    INSERT INTO document_content (url_hash, url, content, content_length, created_at, updated_at)
    VALUES (${urlHash}, ${url}, ${content}, ${contentLength}, NOW(), NOW())
    ON CONFLICT (url_hash) DO UPDATE SET
      content = EXCLUDED.content,
      content_length = EXCLUDED.content_length,
      updated_at = NOW()
    RETURNING id
  `);
  const contentId = (dcResult.rows[0] as any)?.id;

  // Step 2: Update the documents row to reference the content and mark as fetched
  // WP02/A1 + WP05/Phase0 (additive): record extraction completeness using the REAL
  // classifier label when the extraction call site supplied one. A
  // truncated/timed-out-but-non-empty read now persists 'partial' (closing the
  // small-PDF runtime gap) instead of being mislabelled 'complete'. When no label
  // is supplied we keep the legacy binary derivation (content>0 => 'complete', else
  // 'empty') so unrelated callers are unaffected. Never read by scoring/analyzer, so
  // verdicts/scores are unaffected — it only feeds research-state accounting + EX04.
  const extractionState = deriveExtractionState(contentLength, classifiedCompleteness);
  await db.execute(sql`
    UPDATE documents SET
      fetch_status = 'ok',
      content_id = ${contentId},
      content = NULL,
      extraction_state = ${extractionState},
      fetched_at = NOW()
    WHERE company_id = ${companyId} AND url = ${url}
  `);
}

/**
 * EX04: persist a confirmed extraction completeness onto a document row WITHOUT
 * touching fetch_status or any other field. Used only for a confirmed failed-read
 * ('unknown'/'partial') on the empty-fetch branch, where recordFetchSuccess (which
 * derives 'complete'/'empty' from content length) was never called — so the real
 * completeness would otherwise be lost. The analyze phase reads extraction_state
 * via getAcceptedDocuments to route failed-reads to targeted re-retrieval. Additive
 * and verdict-invariant: 'complete'/'empty' rows are untouched by this path.
 */
export async function recordExtractionState(companyId: number, url: string, state: string) {
  await db.execute(sql`
    UPDATE documents SET extraction_state = ${state}
    WHERE company_id = ${companyId} AND url = ${url}
  `);
}

/**
 * FMP transcript lane (§3.5): persist an executive-only earnings-call transcript
 * as a ready-to-score first-party document in ONE call. Unlike web-discovered
 * documents, transcripts already carry their (speaker-filtered) content, so this
 * both upserts the documents row AND stores the content — bypassing the fetch path.
 *
 * The row is written with:
 *   - type = 'earnings_transcript'  (recognised and kept unconditionally by the
 *     corpus loop; its provenance is the speaker-level gate, not a host match)
 *   - source_type = 'first_party'   (executive-only content; §3.5)
 *   - gate_verdict = 'accept', fetch_status = 'ok'  (so research-state treats it
 *     as eligible, retrieved evidence)
 *   - transcript_attribution = per-turn attribution JSON (audit trail)
 *
 * Idempotent on (company_id, url): re-ingesting the same transcript refreshes
 * content + attribution without duplicating the row. Returns the document id.
 */
export async function storeTranscriptDocument(data: {
  companyId: number;
  url: string;
  title: string;
  content: string;
  attribution: unknown;
  gateReason?: string;
}): Promise<number | null> {
  const urlHash = hashUrl(data.url);
  const contentLength = data.content.length;

  // Step 1: store content in the deduplicated content table.
  const dcResult = await db.execute(sql`
    INSERT INTO document_content (url_hash, url, content, content_length, created_at, updated_at)
    VALUES (${urlHash}, ${data.url}, ${data.content}, ${contentLength}, NOW(), NOW())
    ON CONFLICT (url_hash) DO UPDATE SET
      content = EXCLUDED.content,
      content_length = EXCLUDED.content_length,
      updated_at = NOW()
    RETURNING id
  `);
  const contentId = (dcResult.rows[0] as any)?.id ?? null;

  const attributionJson = JSON.stringify(data.attribution ?? null);
  const gateReason = data.gateReason ?? "fmp_transcript; executive-only speaker gate (§3.5)";

  // Step 2: upsert the documents row with content linked and marked fetched-ok.
  const docResult = await db.execute(sql`
    INSERT INTO documents (
      company_id, url, title, type, gate_verdict, gate_reason,
      fetch_status, fetch_failures, content_id, source_type,
      extraction_state, transcript_attribution, fetched_at, created_at
    )
    VALUES (
      ${data.companyId}, ${data.url}, ${data.title}, 'earnings_transcript', 'accept', ${gateReason},
      'ok', 0, ${contentId}, 'first_party',
      'complete', ${attributionJson}::jsonb, NOW(), NOW()
    )
    ON CONFLICT (company_id, url) DO UPDATE SET
      title = EXCLUDED.title,
      type = 'earnings_transcript',
      gate_verdict = 'accept',
      gate_reason = EXCLUDED.gate_reason,
      fetch_status = 'ok',
      content_id = EXCLUDED.content_id,
      content = NULL,
      source_type = 'first_party',
      extraction_state = 'complete',
      transcript_attribution = EXCLUDED.transcript_attribution,
      fetched_at = NOW()
    RETURNING id
  `);
  return (docResult.rows[0] as any)?.id ?? null;
}

export async function recordFetchFailure(companyId: number, url: string, failureReason?: string) {
  await db.execute(sql`
    UPDATE documents SET fetch_failures = fetch_failures + 1,
    fetch_status = CASE WHEN fetch_failures + 1 >= 3 THEN 'dead' ELSE 'pending' END,
    failure_reason = COALESCE(${failureReason || null}, failure_reason)
    WHERE company_id = ${companyId} AND url = ${url}
  `);
}

/**
 * One-shot terminal failure: mark a URL 'dead' immediately, without waiting for
 * the 3-strike counter. Used for failures that will NOT resolve on retry within
 * the same run (401 paywall, 403 CDN block) and for per-document timeouts (a URL
 * that times out is the single most budget-expensive failure mode and almost
 * never succeeds on a subsequent pass in the same run). This stops the fetch
 * loop from burning multiple passes — and minutes of the fetch budget — on URLs
 * that are effectively unreachable.
 */
export async function recordFetchDead(companyId: number, url: string, failureReason?: string) {
  await db.execute(sql`
    UPDATE documents SET fetch_failures = 3, fetch_status = 'dead',
    failure_reason = COALESCE(${failureReason || null}, failure_reason)
    WHERE company_id = ${companyId} AND url = ${url}
  `);
}

/**
 * Fix 2c: Marks a URL as 'inaccessible': the URL exists and responds but no
 * fetch method could extract text (e.g. SPA that Puppeteer also can't render,
 * WAF that blocks all agents). Unlike 'dead', inaccessible docs on the
 * issuer's own domain are counted in the P3b confidence-downgrade and
 * auto-reexam triggers, signalling a fetch-layer failure rather than
 * absent content. Content-returning queries (getFetchedDocuments,
 * getAllFetchedDocumentsForCompany) already exclude it because they filter on
 * fetch_status = 'ok' / content_id IS NOT NULL, so an inaccessible doc never
 * leaks into the evidence pool; but getAcceptedDocuments returns it (with its
 * fetchStatus) so the dead-doc diagnostics can see it.
 */
export async function recordFetchInaccessible(companyId: number, url: string, failureReason?: string) {
  await db.execute(sql`
    UPDATE documents SET fetch_failures = fetch_failures + 1,
    fetch_status = CASE WHEN fetch_failures + 1 >= 3 THEN 'inaccessible' ELSE 'pending' END,
    failure_reason = COALESCE(${failureReason || null}, failure_reason)
    WHERE company_id = ${companyId} AND url = ${url}
  `);
}

/**
 * Terminal rejection: the post-fetch LLM verifier determined this document
 * belongs to a DIFFERENT company (or is generic/non-disclosure). Mark it
 * 'rejected' so it is (a) excluded from scoring (getAcceptedDocuments only
 * returns 'ok'), (b) never retried (status is terminal, not 'pending'), and
 * (c) purged on the next re-discovery. The reason/issuer is stored in
 * gate_reason for auditability. Any previously linked content reference is
 * cleared so the wrong-company text cannot leak into analysis.
 */
export async function recordVerificationReject(companyId: number, url: string, reason: string, batchId?: number) {
  await db.execute(sql`
    UPDATE documents SET
      fetch_status = 'rejected',
      fetch_failures = 99,
      content_id = NULL,
      content = NULL,
      gate_verdict = 'reject',
      gate_reason = ${reason.slice(0, 500)}
    WHERE company_id = ${companyId} AND url = ${url}
  `);
  if (batchId != null) {
    const [batch] = await db.select({ workspaceId: schema.batchRuns.workspaceId, reliabilityRunId: schema.batchRuns.reliabilityRunId })
      .from(schema.batchRuns).where(eq(schema.batchRuns.id, batchId)).limit(1);
    await recordReliabilityAuditEvent({
      workspaceId: batch?.workspaceId ?? 0,
      runId: batch?.reliabilityRunId ?? null,
      batchId,
      artifactId: url,
      eventType: "rejection",
      reason: `document verification rejected: ${reason}`,
      metadata: { companyId, url },
    });
  }
}

/**
 * Fix 4 (Fetch Stability): Look up previously-fetched content for a URL from the
 * global document_content table. Returns the content string if found, null otherwise.
 * This enables reuse of content that was successfully fetched in a prior run.
 */
export async function getContentByUrl(url: string): Promise<string | null> {
  const urlHash = hashUrl(url);
  const rows = await db.execute(sql`
    SELECT content FROM document_content WHERE url_hash = ${urlHash} AND content_length > 50 LIMIT 1
  `);
  return (rows.rows as any[])?.[0]?.content || null;
}

/**
 * Cross-workspace document reuse: for any pending documents that already have
 * content in the global document_content table (fetched for ANOTHER company),
 * link the cached content to avoid re-fetching the same URL.
 *
 * IMPORTANT (contamination fix): the global document_content cache is keyed only
 * by URL hash and is shared across ALL companies/workspaces. A shared-CDN URL
 * (e.g. s206.q4cdn.com/.../10-K.pdf) fetched once for company A would otherwise
 * be linked to company B and marked 'ok', BYPASSING the post-fetch issuer
 * verifier — which is exactly how a Pfizer 10-K became attached to 3SBio.
 *
 * Therefore reused content is linked but marked 'needs_verify' (NOT 'ok'), so
 * the pipeline still runs the same issuer-verification on it (using the cached
 * content, so no network re-fetch is needed) before it can be scored.
 */
export async function linkExistingContent(companyId: number): Promise<number> {
  // URL normalization must match hashUrl(): lowercase, trim, remove trailing slash
  const result = await db.execute(sql`
    UPDATE documents d
    SET content_id = dc.id,
        fetch_status = 'needs_verify',
        fetched_at = NOW(),
        content = NULL
    FROM document_content dc
    WHERE d.company_id = ${companyId}
      AND d.fetch_status = 'pending'
      AND dc.url_hash = encode(sha256(regexp_replace(lower(trim(d.url)), '/+$', '')::bytea), 'hex')
  `);
  return result.rowCount || 0;
}

/**
 * Return documents that were linked from cached content and still need issuer
 * verification ('needs_verify'), including the cached content text so the
 * pipeline can verify without re-fetching.
 */
export async function getDocumentsNeedingVerification(companyId: number) {
  const rows = await db.execute(sql`
    SELECT d.id, d.url, d.title, d.type,
           COALESCE(dc.content, d.content) AS content
    FROM documents d
    LEFT JOIN document_content dc ON dc.id = d.content_id
    WHERE d.company_id = ${companyId} AND d.fetch_status = 'needs_verify'
  `);
  return rows.rows as Array<{
    id: number;
    url: string;
    title: string | null;
    type: string;
    content: string | null;
  }>;
}

/**
 * Promote a verified, cache-linked document to 'ok' (keeps its existing
 * content_id; no re-fetch). Used after issuer verification of reused content.
 */
export async function markLinkedDocumentVerified(companyId: number, url: string) {
  // WP02/A1 (additive): cache-reused content also carries an extraction outcome.
  // This promote path previously left `extraction_state` NULL, so reused docs
  // (the majority of a corpus once document_content is warm) had no extraction-
  // quality state — breaking A1's "every required source has a traceable outcome"
  // and its coverage denominator. We derive extraction_state via a SCALAR
  // SUBQUERY (not a FROM-join), so the promotion to 'ok' is NEVER gated on the
  // join resolving — behaviour for fetch_status is byte-identical to before.
  // Derivation mirrors recordFetchSuccess: content_length>0 => 'complete', an
  // empty linked body => 'empty', and if somehow no content is linked we leave
  // the column unchanged. Never read by scoring/analyzer => verdicts unaffected.
  //
  // WP05/Phase0 (research-gap correctness): a document whose ORIGINAL extraction was
  // a confirmed failed-read ('partial'/'unknown') must stay a research gap even when
  // its content is later reused via the cache. The cache carries the raw bytes but
  // not a fresh classification, and a partial read still has content_length>0 — so
  // the naive length derivation would silently PROMOTE it to 'complete' and hide the
  // gap. We therefore PRESERVE an existing 'partial'/'unknown' label (first CASE
  // branch) rather than overwrite it; EX04 then routes it to targeted re-retrieval.
  await db.execute(sql`
    UPDATE documents SET
      fetch_status = 'ok',
      fetched_at = NOW(),
      extraction_state = CASE
        WHEN documents.extraction_state IN ('partial', 'unknown') THEN documents.extraction_state
        WHEN (SELECT dc.content_length FROM document_content dc WHERE dc.id = documents.content_id) > 0 THEN 'complete'
        WHEN documents.content_id IS NOT NULL THEN 'empty'
        ELSE extraction_state
      END
    WHERE company_id = ${companyId} AND url = ${url} AND fetch_status = 'needs_verify'
  `);
}

export async function clearDiscoveredDocuments(companyId: number) {
  // Clear PENDING documents (never fetched from prior runs)
  await db.delete(schema.documents).where(
    and(eq(schema.documents.companyId, companyId), eq(schema.documents.fetchStatus, "pending"))
  );
  // Also clear DEAD documents (failed fetches from prior runs) — these are noise
  // that should not persist across re-discovery runs. Successfully fetched docs
  // (status: "ok") are preserved for reuse.
  await db.delete(schema.documents).where(
    and(eq(schema.documents.companyId, companyId), eq(schema.documents.fetchStatus, "dead"))
  );
  // Rejected documents are terminal evidence artifacts. Preserve them with their
  // gate_reason; only an explicit full reset may remove them, and that path audits
  // the deletion. This prevents silent loss of contamination evidence.
  // Clear NEEDS_VERIFY documents (cache-linked but not yet issuer-verified) —
  // these are transient and must be re-evaluated on each re-discovery.
  await db.delete(schema.documents).where(
    and(eq(schema.documents.companyId, companyId), eq(schema.documents.fetchStatus, "needs_verify"))
  );
  // B1/WP10: rows for this company were deleted, so any recorded upsert
  // fingerprints for it are stale — invalidate them so the next upsert really
  // re-writes the row ("never drop a real write").
  invalidateDocumentUpsertForCompany(companyId);
}

// Full reset: purge ALL documents including successfully fetched ones
export async function fullResetCompanyDocuments(companyId: number) {
  const [company] = await db.select({ workspaceId: schema.companies.workspaceId }).from(schema.companies).where(eq(schema.companies.id, companyId)).limit(1);
  const count = await db.execute(sql`SELECT COUNT(*)::int AS n FROM documents WHERE company_id = ${companyId}`);
  await db.delete(schema.documents).where(eq(schema.documents.companyId, companyId));
  // 3.1 — cascade-invalidate the frozen snapshot so the operator's clean reset
  // rebuilds a fresh corpus (gated; off = unchanged behaviour).
  if (frozenCorpusContentHashReuse()) {
    try { await purgeFrozenCorpusForCompany(companyId); } catch { /* non-fatal */ }
  }
  // B1/WP10: all documents for this company deleted — invalidate its fingerprints.
  invalidateDocumentUpsertForCompany(companyId);
  if (company) {
    await recordReliabilityAuditEvent({ workspaceId: company.workspaceId, eventType: "deletion", reason: "explicit company full reset deleted document artifacts", metadata: { companyId, deletedDocumentCount: Number((count.rows[0] as any)?.n || 0) } });
  }
}

// Bulk full reset all companies in a workspace (purge ALL documents)
export async function fullResetAllCompanies(workspaceId: number): Promise<number> {
  // Delete all measure scores for companies in this workspace
  await db.execute(sql`
    DELETE FROM measure_scores WHERE company_id IN (
      SELECT id FROM companies WHERE workspace_id = ${workspaceId}
    )
  `);
  // Delete ALL documents (including ok) for a completely fresh start
    const deletedDocs = await db.execute(sql`SELECT COUNT(*)::int AS n FROM documents WHERE company_id IN (SELECT id FROM companies WHERE workspace_id = ${workspaceId})`);
    await db.execute(sql`
      DELETE FROM documents WHERE company_id IN (
        SELECT id FROM companies WHERE workspace_id = ${workspaceId}
      )
    `);
    await recordReliabilityAuditEvent({ workspaceId, eventType: "deletion", reason: "explicit workspace full reset deleted document artifacts", metadata: { deletedDocumentCount: Number((deletedDocs.rows[0] as any)?.n || 0) } });
  // 3.1 — cascade-invalidate frozen snapshots for the workspace (gated).
  if (frozenCorpusContentHashReuse()) {
    try { await purgeFrozenCorpusForWorkspace(workspaceId); } catch { /* non-fatal */ }
  }
  // B1/WP10: a bulk delete spanning many companies — clear the whole in-process
  // upsert dedupe registry so no stale fingerprint can suppress a later real write.
  clearDocumentUpsertDedupe();
  // Reset all companies (42-C: also clear FIGI + domain caches)
  await db.execute(sql`
    UPDATE companies SET
      analysis_status = 'idle',
      total_score = NULL,
      summary = NULL,
      measures_met_count = NULL,
      measures_total_count = NULL,
      discovery_diagnostics = NULL,
      figi_name = NULL,
      figi_ticker = NULL,
      figi_resolved_at = NULL,
      figi_pipeline_version = NULL,
      related_domains = NULL,
      related_domains_pipeline_version = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId}
  `);
  const countResult = await db.execute(sql`SELECT COUNT(*) as cnt FROM companies WHERE workspace_id = ${workspaceId}`);
  return (countResult.rows[0] as any)?.cnt || 0;
}

// Bulk full reset all companies in a specific list (purge ALL documents)
export async function fullResetListCompanies(listId: number, workspaceId: number): Promise<number> {
  // Delete measure scores for companies in this list
  await db.execute(sql`
    DELETE FROM measure_scores WHERE company_id IN (
      SELECT company_id FROM company_list_members WHERE list_id = ${listId}
    )
  `);
  // Delete ALL documents (including ok)
  const deletedDocs = await db.execute(sql`SELECT COUNT(*)::int AS n FROM documents WHERE company_id IN (SELECT company_id FROM company_list_members WHERE list_id = ${listId})`);
  await db.execute(sql`
      DELETE FROM documents WHERE company_id IN (
        SELECT company_id FROM company_list_members WHERE list_id = ${listId}
      )
    `);
  await recordReliabilityAuditEvent({ workspaceId, eventType: "deletion", reason: "explicit list full reset deleted document artifacts", metadata: { listId, deletedDocumentCount: Number((deletedDocs.rows[0] as any)?.n || 0) } });
  // 3.1 — cascade-invalidate frozen snapshots for the list (gated).
  if (frozenCorpusContentHashReuse()) {
    try { await purgeFrozenCorpusForList(listId); } catch { /* non-fatal */ }
  }
  // B1/WP10: a bulk delete spanning many companies — clear the whole in-process
  // upsert dedupe registry so no stale fingerprint can suppress a later real write.
  clearDocumentUpsertDedupe();
  // Reset companies in this list (42-C: also clear FIGI + domain caches)
  await db.execute(sql`
    UPDATE companies SET
      analysis_status = 'idle',
      total_score = NULL,
      summary = NULL,
      measures_met_count = NULL,
      measures_total_count = NULL,
      discovery_diagnostics = NULL,
      figi_name = NULL,
      figi_ticker = NULL,
      figi_resolved_at = NULL,
      figi_pipeline_version = NULL,
      related_domains = NULL,
      related_domains_pipeline_version = NULL,
      updated_at = NOW()
    WHERE id IN (
      SELECT company_id FROM company_list_members WHERE list_id = ${listId}
    ) AND workspace_id = ${workspaceId}
  `);
  const countResult = await db.execute(sql`SELECT COUNT(*) as cnt FROM company_list_members WHERE list_id = ${listId}`);
  return (countResult.rows[0] as any)?.cnt || 0;
}


// ─── Discovery Cache Reset (42-C) ───────────────────────────────────────────

export async function resetCompanyDiscoveryCache(companyId: number, workspaceId: number) {
  await db.execute(sql`
    UPDATE companies SET
      figi_name = NULL,
      figi_ticker = NULL,
      figi_resolved_at = NULL,
      figi_pipeline_version = NULL,
      related_domains = NULL,
      related_domains_pipeline_version = NULL,
      updated_at = NOW()
    WHERE id = ${companyId} AND workspace_id = ${workspaceId}
  `);
}

export async function resetListDiscoveryCache(listId: number, workspaceId: number): Promise<number> {
  const result = await db.execute(sql`
    UPDATE companies SET
      figi_name = NULL,
      figi_ticker = NULL,
      figi_resolved_at = NULL,
      figi_pipeline_version = NULL,
      related_domains = NULL,
      related_domains_pipeline_version = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId}
      AND id IN (SELECT company_id FROM company_list_members WHERE list_id = ${listId})
  `);
  return (result as any).rowCount ?? 0;
}
// ─── Measure Score Operations ───────────────────────────────────────────────

export async function getMeasureScores(companyId: number, frameworkId?: number) {
  if (frameworkId) {
    return db.select().from(schema.measureScores).where(
      and(eq(schema.measureScores.companyId, companyId), eq(schema.measureScores.frameworkId, frameworkId))
    ).orderBy(asc(schema.measureScores.categoryNumber), asc(schema.measureScores.displayOrder));
  }
  return db.select().from(schema.measureScores).where(eq(schema.measureScores.companyId, companyId))
    .orderBy(asc(schema.measureScores.categoryNumber), asc(schema.measureScores.displayOrder));
}

export async function createMeasureScores(scores: any[]) {
  if (scores.length === 0) return;
  await db.insert(schema.measureScores).values(scores);
}

/**
 * Lifecycle-fenced score persistence for a worker attempt: the framework-scoped
 * clear AND the bulk insert run in ONE short DB-only transaction, after
 * locking the job row (FOR UPDATE) and share-locking the batch row (FOR SHARE)
 * under the permission predicate (owner attempt, claimed, batch running,
 * deadline not elapsed). A stale / cancelled / timed-out attempt therefore can
 * neither delete a newer attempt's scores nor insert its own. Returns false
 * when fenced (fence line logged). Checks the in-process revoke first so a
 * revoked attempt does not even wait for a pool connection.
 */
export async function replaceMeasureScoresFenced(
  ownership: AttemptOwnership,
  companyId: number,
  frameworkId: number,
  scores: any[],
  /** Test seam: defaults to the module pool. Lets a DB test run the real
   *  fenced replacement against its own (e.g. max=1) pool. */
  fenceDb: FenceDb = db,
): Promise<boolean> {
  const early = dispatchRevokedReason();
  if (early) {
    fenceLogScore(ownership, `reason=${early} (pre-acquire)`);
    return false;
  }
  // Rule (i) score persistence: owner ∧ batch running ∧ deadline.
  // Framework-scoped replacement: delete this company+framework's rows, insert
  // the new set (~36 rows), atomically under the canonical job/batch lock.
  return runFencedWrite(fenceDb, ownership, async (tx) => {
    await tx.delete(schema.measureScores).where(
      and(eq(schema.measureScores.companyId, companyId), eq(schema.measureScores.frameworkId, frameworkId))
    );
    if (scores.length > 0) await tx.insert(schema.measureScores).values(scores);
  });
}

export async function clearMeasureScores(companyId: number) {
  await db.delete(schema.measureScores).where(eq(schema.measureScores.companyId, companyId));
}

/**
 * Framework-scoped score clearing: deletes only the scores for a specific
 * framework, preserving scores from other frameworks. This prevents one
 * framework's analysis run from overwriting another framework's results.
 */
export async function clearMeasureScoresForFramework(companyId: number, frameworkId: number) {
  await db.delete(schema.measureScores).where(
    and(eq(schema.measureScores.companyId, companyId), eq(schema.measureScores.frameworkId, frameworkId))
  );
}

// Bulk reset all companies in a workspace (efficient single SQL statements)
export async function resetAllCompanies(workspaceId: number): Promise<number> {
  // Delete all measure scores for companies in this workspace
  await db.execute(sql`
    DELETE FROM measure_scores WHERE company_id IN (
      SELECT id FROM companies WHERE workspace_id = ${workspaceId}
    )
  `);
  // Clear dead and pending documents so fresh discovery can find better sources
  await db.execute(sql`
    DELETE FROM documents WHERE company_id IN (
      SELECT id FROM companies WHERE workspace_id = ${workspaceId}
    ) AND fetch_status IN ('pending', 'dead')
  `);
  // B1/WP10: bulk delete spanning many companies — clear the in-process upsert
  // dedupe registry so no stale fingerprint can suppress a later real write.
  clearDocumentUpsertDedupe();
  // Reset all companies in one UPDATE
  const result = await db.execute(sql`
    UPDATE companies SET
      analysis_status = 'idle',
      total_score = NULL,
      summary = NULL,
      measures_met_count = NULL,
      measures_total_count = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId} AND analysis_status != 'idle'
  `);
  // Also reset idle ones that might have stale scores
  await db.execute(sql`
    UPDATE companies SET
      total_score = NULL,
      summary = NULL,
      measures_met_count = NULL,
      measures_total_count = NULL,
      updated_at = NOW()
    WHERE workspace_id = ${workspaceId} AND total_score IS NOT NULL
  `);
  // Return count of all companies in workspace
  const countResult = await db.execute(sql`SELECT COUNT(*) as cnt FROM companies WHERE workspace_id = ${workspaceId}`);
  return (countResult.rows[0] as any)?.cnt || 0;
}

// Bulk reset all companies in a specific list
export async function resetListCompanies(listId: number, workspaceId: number): Promise<number> {
  // Delete measure scores for companies in this list
  await db.execute(sql`
    DELETE FROM measure_scores WHERE company_id IN (
      SELECT company_id FROM company_list_members WHERE list_id = ${listId}
    )
  `);
  // Clear dead and pending documents so fresh discovery can find better sources
  await db.execute(sql`
    DELETE FROM documents WHERE company_id IN (
      SELECT company_id FROM company_list_members WHERE list_id = ${listId}
    ) AND fetch_status IN ('pending', 'dead')
  `);
  // B1/WP10: bulk delete spanning many companies — clear the in-process upsert
  // dedupe registry so no stale fingerprint can suppress a later real write.
  clearDocumentUpsertDedupe();
  // Reset companies in this list
  await db.execute(sql`
    UPDATE companies SET
      analysis_status = 'idle',
      total_score = NULL,
      summary = NULL,
      measures_met_count = NULL,
      measures_total_count = NULL,
      updated_at = NOW()
    WHERE id IN (
      SELECT company_id FROM company_list_members WHERE list_id = ${listId}
    ) AND workspace_id = ${workspaceId}
  `);
  // Return count of members in the list
  const countResult = await db.execute(sql`SELECT COUNT(*) as cnt FROM company_list_members WHERE list_id = ${listId}`);
  return (countResult.rows[0] as any)?.cnt || 0;
}

// ─── Framework Resolution Helper ────────────────────────────────────────────

export async function getMostRecentFrameworkIdForCompany(companyId: number, workspaceId: number): Promise<number | null> {
  const rows = await db.execute(sql`
    SELECT framework_id
    FROM analysis_jobs
    WHERE company_id = ${companyId} AND workspace_id = ${workspaceId} AND framework_id IS NOT NULL
    ORDER BY created_at DESC LIMIT 1
  `).then((x: any) => x.rows);
  return rows?.[0]?.framework_id ?? null;
}

// ─── Reliability Run Operations ──────────────────────────────────────────────

export type ReliabilityRunCreateInput = RunKeyInput & {
  workspaceId: number;
  commitSha: string;
  deploymentFingerprint: DeploymentFingerprint;
  diagnosticRun?: boolean;
};

export async function getReliabilityRunsForCycle(testCycleId: string, workspaceId: number) {
  return db.select({ batteryLabel: schema.reliabilityRuns.batteryLabel, lifecycleState: schema.reliabilityRuns.lifecycleState, acceptanceState: schema.reliabilityRuns.acceptanceState, runKey: schema.reliabilityRuns.runKey })
    .from(schema.reliabilityRuns)
    .where(and(eq(schema.reliabilityRuns.testCycleId, testCycleId), eq(schema.reliabilityRuns.workspaceId, workspaceId)))
    .orderBy(asc(schema.reliabilityRuns.id));
}

export async function getReliabilityRunByKey(runKey: string, workspaceId?: number) {
  const conditions = workspaceId == null
    ? eq(schema.reliabilityRuns.runKey, runKey)
    : and(eq(schema.reliabilityRuns.runKey, runKey), eq(schema.reliabilityRuns.workspaceId, workspaceId));
  const [run] = await db.select().from(schema.reliabilityRuns).where(conditions).limit(1);
  return run || null;
}

export async function createOrAdoptReliabilityRun(input: ReliabilityRunCreateInput): Promise<{ run: schema.ReliabilityRun; adopted: boolean }> {
  const runKey = buildRunKey(input);
  const existing = await getReliabilityRunByKey(runKey, input.workspaceId);
  if (existing) return { run: existing, adopted: true };
  try {
    const [run] = await db.insert(schema.reliabilityRuns).values({
      workspaceId: input.workspaceId,
      testCycleId: input.testCycleId,
      runKey,
      commitSha: input.commitSha,
      frameworkId: input.frameworkId,
      listId: input.listId ?? null,
      batteryLabel: input.batteryLabel,
      deploymentFingerprint: input.deploymentFingerprint,
      diagnosticRun: input.diagnosticRun ?? false,
      lifecycleState: "created",
      acceptanceState: "pending",
    }).returning();
    if (!run) throw new Error("Reliability run insert returned no row");
    return { run, adopted: false };
  } catch (error: any) {
    if (error?.code !== "23505") throw error;
    const raced = await getReliabilityRunByKey(runKey, input.workspaceId);
    if (!raced) throw error;
    return { run: raced, adopted: true };
  }
}

export async function updateReliabilityRunLifecycle(runId: number, state: RunLifecycleState, fields: {
  acceptanceState?: string;
  artifactId?: string | null;
  rejectionReason?: string | null;
  lastHeartbeatAt?: Date;
  lastProgressAt?: Date;
  terminalAt?: Date;
} = {}) {
  const now = new Date();
  const values: Record<string, unknown> = { lifecycleState: state };
  if (state === "running") values.startedAt = now;
  if (state === "terminal_success" || state === "terminal_failed" || state === "cancelled" || state === "accepted" || state === "rejected") {
    values.terminalAt = fields.terminalAt ?? now;
  }
  if (fields.acceptanceState !== undefined) values.acceptanceState = fields.acceptanceState;
  if (fields.artifactId !== undefined) values.artifactId = fields.artifactId;
  if (fields.rejectionReason !== undefined) values.rejectionReason = fields.rejectionReason;
  if (fields.lastHeartbeatAt !== undefined) values.lastHeartbeatAt = fields.lastHeartbeatAt;
  if (fields.lastProgressAt !== undefined) values.lastProgressAt = fields.lastProgressAt;
  const [run] = await db.update(schema.reliabilityRuns).set(values as any).where(eq(schema.reliabilityRuns.id, runId)).returning();
  return run || null;
}

export async function markReliabilityRunAccepted(runId: number, batchId: number, artifactId: string, reason = "complete evidence snapshot accepted") {
  const [run] = await db.select().from(schema.reliabilityRuns).where(eq(schema.reliabilityRuns.id, runId)).limit(1);
  if (!run) return null;
  // Durable acceptance gate: artifactId must be non-null and the analysis_results
  // snapshot row must already exist before we flip acceptance state. This prevents
  // acceptanceState=accepted with artifactId=None.
  if (!artifactId) {
    console.error(`[markReliabilityRunAccepted] Refusing to accept run ${runId}: artifactId is null/empty`);
    return null;
  }
  // Verify the snapshot row exists in analysis_results before accepting
  const snapshotCheck = await db.execute(sql`
    SELECT id FROM analysis_results
    WHERE batch_id = ${batchId} AND run_key = ${run.runKey} AND immutable_snapshot = TRUE
    LIMIT 1
  `);
  if (snapshotCheck.rows.length === 0) {
    console.error(`[markReliabilityRunAccepted] Refusing to accept run ${runId}: no analysis_results snapshot found for batch ${batchId}, run_key ${run.runKey}`);
    return null;
  }
  const updated = await updateReliabilityRunLifecycle(runId, "accepted", { acceptanceState: "accepted", artifactId, rejectionReason: null });
  await db.execute(sql`UPDATE batch_runs SET acceptance_state = 'accepted', artifact_id = ${artifactId}, rejection_reason = NULL WHERE id = ${batchId}`);
  await db.execute(sql`UPDATE analysis_results SET acceptance_state = 'accepted', accepted_at = NOW(), rejection_reason = NULL WHERE batch_id = ${batchId} AND run_key = ${run.runKey} AND immutable_snapshot = TRUE`);
  await recordReliabilityAuditEvent({ workspaceId: run.workspaceId, runId, batchId, artifactId, eventType: "acceptance", fromState: run.lifecycleState, toState: "accepted", reason });
  return updated;
}

export async function markReliabilityRunRejected(runId: number, batchId: number, reason: string, artifactId?: string | null) {
  const [run] = await db.select().from(schema.reliabilityRuns).where(eq(schema.reliabilityRuns.id, runId)).limit(1);
  if (!run) return null;
  const updated = await updateReliabilityRunLifecycle(runId, "rejected", { acceptanceState: "rejected", artifactId: artifactId ?? null, rejectionReason: reason });
  await db.execute(sql`UPDATE batch_runs SET acceptance_state = 'rejected', artifact_id = ${artifactId ?? null}, rejection_reason = ${reason} WHERE id = ${batchId}`);
  await db.execute(sql`UPDATE analysis_results SET acceptance_state = 'rejected', rejection_reason = ${reason} WHERE batch_id = ${batchId} AND run_key = ${run.runKey} AND immutable_snapshot = TRUE`);
  await recordReliabilityAuditEvent({ workspaceId: run.workspaceId, runId, batchId, artifactId: artifactId ?? null, eventType: "rejection", fromState: run.lifecycleState, toState: "rejected", reason });
  return updated;
}

export async function recordReliabilityAuditEvent(data: {
  workspaceId: number;
  runId?: number | null;
  batchId?: number | null;
  artifactId?: string | null;
  eventType: string;
  fromState?: string | null;
  toState?: string | null;
  reason: string;
  metadata?: unknown;
}) {
  const [event] = await db.insert(schema.reliabilityAuditEvents).values({
    workspaceId: data.workspaceId,
    runId: data.runId ?? null,
    batchId: data.batchId ?? null,
    artifactId: data.artifactId ?? null,
    eventType: data.eventType,
    fromState: data.fromState ?? null,
    toState: data.toState ?? null,
    reason: data.reason,
    metadata: data.metadata ?? null,
  }).returning();
  return event;
}

export async function getBatchRunByRunKey(runKey: string, workspaceId: number) {
  const [batch] = await db.select().from(schema.batchRuns)
    .where(and(eq(schema.batchRuns.runKey, runKey), eq(schema.batchRuns.workspaceId, workspaceId)))
    .orderBy(asc(schema.batchRuns.id))
    .limit(1);
  return batch || null;
}

export async function getBatchRunByReliabilityRunId(runId: number, workspaceId: number) {
  const [batch] = await db.select().from(schema.batchRuns)
    .where(and(eq(schema.batchRuns.reliabilityRunId, runId), eq(schema.batchRuns.workspaceId, workspaceId)))
    .orderBy(asc(schema.batchRuns.id))
    .limit(1);
  return batch || null;
}

export async function getReliabilityRunForBatch(batchId: number) {
  const [run] = await db.select({ run: schema.reliabilityRuns })
    .from(schema.batchRuns)
    .innerJoin(schema.reliabilityRuns, eq(schema.batchRuns.reliabilityRunId, schema.reliabilityRuns.id))
    .where(eq(schema.batchRuns.id, batchId))
    .limit(1);
  return run?.run || null;
}

export async function touchBatchHeartbeat(batchId: number, progress?: { lastProgressAt?: Date; detail?: unknown }) {
  const now = new Date();
  await db.execute(sql`
    UPDATE batch_runs SET last_heartbeat_at = ${now}, last_progress_at = COALESCE(${progress?.lastProgressAt ?? null}, last_progress_at)
    WHERE id = ${batchId}
  `);
  const run = await getReliabilityRunForBatch(batchId);
  if (run) {
    await db.execute(sql`
      UPDATE reliability_runs SET last_heartbeat_at = ${now}, last_progress_at = COALESCE(${progress?.lastProgressAt ?? now}, last_progress_at)
      WHERE id = ${run.id} AND lifecycle_state = 'running'
    `);
  }
}

export async function getBatchProgress(batchId: number) {
  const rows = await db.execute(sql`
    SELECT id, status, last_progress_at, completed_at, claimed_at, progress_detail
    FROM analysis_jobs WHERE batch_id = ${batchId} ORDER BY id ASC
  `);
  const jobs = (rows.rows as any[]).map((row) => ({
    id: Number(row.id),
    status: String(row.status),
    lastProgressAt: row.last_progress_at ?? row.completed_at ?? row.claimed_at ?? null,
  }));
  return computeProgressSnapshot(jobs);
}

export async function recordReliabilityStatusTrace(runId: number, batchId: number | null, progress: ReturnType<typeof computeProgressSnapshot>, classification: string) {
  return db.insert(schema.reliabilityStatusTraces).values({
    runId,
    batchId,
    total: progress.total,
    completed: progress.completed,
    active: progress.active,
    pending: progress.pending,
    failed: progress.failed,
    oldestActiveJobAgeMs: progress.oldestActiveJobAgeMs,
    lastProgressAt: progress.lastProgressAt ? new Date(progress.lastProgressAt) : null,
    classification,
    jobProgress: progress.jobs,
  }).returning();
}

export async function classifyBatchStall(batchId: number, thresholdMs: number) {
  const batch = await db.select().from(schema.batchRuns).where(eq(schema.batchRuns.id, batchId)).limit(1);
  const row = batch[0];
  if (!row) return { stalled: false, progress: computeProgressSnapshot([]), classification: "unknown" };
  const progress = await getBatchProgress(batchId);
  const stalled = isHeartbeatStalled({
    lifecycleState: row.status,
    lastHeartbeatAt: row.lastHeartbeatAt,
    activeJobs: progress.jobs.filter((job) => job.status === "claimed" || job.status === "active"),
    thresholdMs,
  });
  return { stalled, progress, classification: stalled ? "stalled" : "active" };
}

// ─── Batch Run Operations (Workspace-Scoped) ────────────────────────────────

/**
 * Non-authoritative stop notifications for batches superseded in PG: set the
 * Redis cancel flag and purge their queued/delayed BullMQ jobs. Failures are
 * logged and non-fatal — the PG `cancelled` status already fences all writes.
 * Dependencies are injectable for tests; defaults are lazily imported so
 * storage.ts does not open Redis/BullMQ at module load.
 */
export async function notifySupersededBatches(
  ids: number[],
  deps?: { markBatchCancelled?: (id: number) => Promise<void>; removeBatchJobs?: (id: number) => Promise<unknown> },
): Promise<void> {
  for (const id of ids) {
    console.warn(`[LIFECYCLE] batch ${id} superseded -> cancelled (PG); notifying workers + purging queue`);
    try {
      const mark = deps?.markBatchCancelled ?? (await import("./cancellation.js")).markBatchCancelled;
      await mark(id);
    } catch (e: any) {
      console.error(`[LIFECYCLE] superseded batch ${id}: markBatchCancelled failed (non-fatal; PG guard still fences): ${e?.message || e}`);
    }
    try {
      const remove = deps?.removeBatchJobs ?? (await import("./queue.js")).removeBatchJobs;
      await remove(id);
    } catch (e: any) {
      console.error(`[LIFECYCLE] superseded batch ${id}: removeBatchJobs failed (non-fatal; PG guard still fences): ${e?.message || e}`);
    }
  }
}

export async function createBatchRun(workspaceId: number, frameworkId: number, totalJobs: number, listId?: number, offPeakOnly: boolean = false, scoreOnly: boolean = false, reliability?: { runId: number; runKey: string; testCycleId: string; batteryLabel: string; deploymentFingerprint: DeploymentFingerprint }, corpusReplay?: { sourceBatchId: number; sourceRunKey: string; sourceCorpusFingerprint: string }) {
  // Legacy interactive runs retain the existing single-active behaviour. Reliability
  // runs are protected by their immutable run_key and never cancel a concurrent run.
  if (!reliability) {
    // Supersession == cancellation. The PG write is the authoritative terminal
    // state (it alone fences every stale write via the ownership predicate);
    // the Redis flag + queue purge below are best-effort early-stop
    // notifications, exactly like the admin cancel path.
    const superseded = await db.update(schema.batchRuns)
      .set({ status: "cancelled", completedAt: new Date(), terminalAt: new Date(), acceptanceState: "rejected", rejectionReason: "superseded by a newer interactive batch" })
      .where(and(eq(schema.batchRuns.workspaceId, workspaceId), eq(schema.batchRuns.status, "running")))
      .returning({ id: schema.batchRuns.id });
    await notifySupersededBatches(superseded.map((r) => r.id));
  }

  // Always stamp a deployment fingerprint at batch start. Reliability runs carry
  // an explicit fingerprint (captured when the run was created); interactive
  // runs (e.g. a rescore triggered from the UI) previously passed none, so the
  // column was left NULL — which made it impossible to tell which commit actually
  // produced a given run's corpus/scores after the fact. Fall back to the live
  // environment fingerprint (RAILWAY_GIT_COMMIT_SHA / SOURCE_SHA etc.) so every
  // batch is traceable to the deployed commit.
  const effectiveDeploymentFingerprint =
    reliability?.deploymentFingerprint ?? deploymentFingerprintFromEnvironment();

  try {
    const [batch] = await db.insert(schema.batchRuns).values({
      workspaceId,
      reliabilityRunId: reliability?.runId,
      runKey: reliability?.runKey,
      testCycleId: reliability?.testCycleId,
      batteryLabel: reliability?.batteryLabel,
      deploymentFingerprint: effectiveDeploymentFingerprint,
      frameworkId,
      listId,
      totalJobs,
      offPeakOnly,
      scoreOnly,
      sourceBatchId: corpusReplay?.sourceBatchId ?? null,
      corpusReplayProvenance: corpusReplay ? { sourceRunKey: corpusReplay.sourceRunKey, sourceBatchId: corpusReplay.sourceBatchId, sourceCorpusFingerprint: corpusReplay.sourceCorpusFingerprint } : null,
      status: "running",
      lastHeartbeatAt: new Date(),
      lastProgressAt: new Date(),
      acceptanceState: "pending",
    }).returning();
    return batch;
  } catch (error: any) {
    if (error?.code !== "23505" || !reliability?.runKey) throw error;
    const raced = await getBatchRunByRunKey(reliability.runKey, workspaceId);
    if (!raced) throw error;
    return raced;
  }
}

export async function getActiveBatchRun(workspaceId: number) {
  const [batch] = await db
    .select()
    .from(schema.batchRuns)
    .where(and(eq(schema.batchRuns.workspaceId, workspaceId), eq(schema.batchRuns.status, "running")))
    .orderBy(desc(schema.batchRuns.startedAt))
    .limit(1);
  return batch || null;
}

/** Guard: check if any batch is currently running for a given list */
export async function getActiveBatchesForList(listId: number, workspaceId: number) {
  return db
    .select()
    .from(schema.batchRuns)
    .where(and(
      eq(schema.batchRuns.workspaceId, workspaceId),
      eq(schema.batchRuns.listId, listId),
      eq(schema.batchRuns.status, "running")
    ));
}

/**
 * Honest "is anything actually running" summary for the dashboard.
 *
 * The legacy indicator simply checked for any batch_run row in status
 * 'running', which spins forever when stale/orphaned batches linger. Instead we
 * look at the actual in-flight WORK (analysis_jobs in 'claimed' or 'pending'
 * belonging to running batches) and summarise it:
 *   - kind: 'batch' (a multi-company portfolio run) vs 'reexam' (a 1-company
 *           re-examination), chosen from the dominant running batch by total_jobs.
 *   - startedAt: when that dominant run began.
 *   - total / completed / failed: counters for that dominant run.
 *   - inFlight: number of jobs currently claimed across ALL running batches.
 *   - pending: number of jobs still queued across ALL running batches.
 *   - etaSeconds: estimate = remaining_jobs / observed completion rate, where the
 *           rate is derived from how many jobs of the dominant batch completed
 *           since it started. Null when not yet estimable.
 * Returns null when there is genuinely no in-flight work.
 */
export async function getActiveRunSummary(workspaceId: number): Promise<{
  kind: "batch" | "reexam";
  batchId: number;
  startedAt: string | null;
  total: number;
  completed: number;
  failed: number;
  inFlight: number;
  pending: number;
  etaSeconds: number | null;
} | null> {
  // In-flight work across ALL running batches for this workspace.
  const work = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE j.status = 'claimed')::int AS in_flight,
      COUNT(*) FILTER (WHERE j.status = 'pending')::int AS pending
    FROM analysis_jobs j
    JOIN batch_runs b ON b.id = j.batch_id
    WHERE b.workspace_id = ${workspaceId} AND b.status = 'running'
  `);
  const inFlight = Number((work.rows[0] as any)?.in_flight || 0);
  const pending = Number((work.rows[0] as any)?.pending || 0);
  if (inFlight + pending === 0) return null; // nothing genuinely running

  // Dominant running batch = the one with the most total_jobs (the real
  // portfolio run, not a 1-company re-exam that happens to be newer).
  const [dom] = await db
    .select()
    .from(schema.batchRuns)
    .where(and(eq(schema.batchRuns.workspaceId, workspaceId), eq(schema.batchRuns.status, "running")))
    .orderBy(desc(schema.batchRuns.totalJobs), desc(schema.batchRuns.startedAt))
    .limit(1);
  if (!dom) return null;

  const total = Number(dom.totalJobs || 0);
  const completed = Number(dom.completedJobs || 0);
  const failed = Number(dom.failedJobs || 0);
  const startedAt = dom.startedAt ? new Date(dom.startedAt).toISOString() : null;
  const kind: "batch" | "reexam" = total <= 1 ? "reexam" : "batch";

  // ETA: remaining / rate. Rate = done-so-far / elapsed-seconds.
  let etaSeconds: number | null = null;
  const done = completed + failed;
  const remaining = Math.max(0, total - done);
  if (dom.startedAt && done > 0 && remaining > 0) {
    const elapsedSec = Math.max(1, (Date.now() - new Date(dom.startedAt).getTime()) / 1000);
    const ratePerSec = done / elapsedSec;
    if (ratePerSec > 0) etaSeconds = Math.round(remaining / ratePerSec);
  }

  return { kind, batchId: dom.id, startedAt, total, completed, failed, inFlight, pending, etaSeconds };
}

/** Most recent batch awaiting review (status = pending_review) for a workspace. */
export async function getLatestReviewableBatch(workspaceId: number) {
  const [batch] = await db
    .select()
    .from(schema.batchRuns)
    .where(and(
      eq(schema.batchRuns.workspaceId, workspaceId),
      eq(schema.batchRuns.status, "pending_review"),
      // Defensive: reliability/recovery batches must never be surfaced as a
      // reviewable batch even if one somehow reached pending_review — they have
      // their own lifecycle and would otherwise block the interactive flow.
      isNull(schema.batchRuns.reliabilityRunId),
    ))
    .orderBy(desc(schema.batchRuns.startedAt))
    .limit(1);
  return batch || null;
}

/**
 * The most recent TERMINAL batch for this workspace that scored companies but was
 * never snapshotted to the Results page — i.e. a run the user can still "Save
 * results" for. Distinct from getLatestReviewableBatch:
 *   - pending_review batches are the review path's job (handled there), so they
 *     are EXCLUDED here (status IN cancelled/completed/failed only) — no double
 *     banner.
 *   - Once snapshot_saved flips true the batch stops being recoverable.
 *   - Reliability runs (reliability_run_id set) and framework-builder test drives
 *     are excluded.
 *   - "scored company" count uses the SAME source saveAnalysisResultsForBatch
 *     uses: analysis_jobs with status='completed' for the batch_id. If 0, not
 *     surfaced.
 * Returns the recoverable descriptor or null.
 * NOTE: snapshot_saved is a DB column not mapped in the Drizzle schema, so this
 * uses raw SQL.
 */
export async function getLatestRecoverableBatch(workspaceId: number): Promise<
  { batchId: number; frameworkId: number; frameworkName: string; scoredCount: number; status: string; since: Date | null } | null
> {
  const candidates = await db.execute(sql`
    SELECT id, framework_id, status, started_at, completed_at
    FROM batch_runs
    WHERE workspace_id = ${workspaceId}
      AND status IN ('cancelled', 'completed', 'failed')
      AND snapshot_saved = false
      AND reliability_run_id IS NULL
    ORDER BY started_at DESC
    LIMIT 10
  `);
  for (const b of (candidates.rows as any[])) {
    const batchId = Number(b.id);
    // Exclude framework-builder test drives.
    if (await isTestDriveBatch(batchId)) continue;
    // Count scored companies exactly how saveAnalysisResultsForBatch counts them.
    const r = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM analysis_jobs
      WHERE batch_id = ${batchId} AND status = 'completed'
    `);
    const scoredCount = Number((r.rows?.[0] as any)?.n || 0);
    if (scoredCount <= 0) continue;
    const fw = await getFrameworkById(Number(b.framework_id), workspaceId);
    return {
      batchId,
      frameworkId: Number(b.framework_id),
      frameworkName: fw?.name ?? `Framework ${b.framework_id}`,
      scoredCount,
      status: String(b.status),
      since: (b.completed_at ?? b.started_at ?? null) as Date | null,
    };
  }
  return null;
}

/**
 * The most recent TERMINAL batch for this workspace that scored ZERO companies
 * (every job failed) and was never snapshotted — i.e. a run with nothing to save
 * that still surfaces (e.g. in the Universe-Incomplete banner) and should be
 * clearable. Mirrors getLatestRecoverableBatch exactly EXCEPT it requires the
 * scored-company count to be 0. The two are therefore DISJOINT by the scored
 * count: a batch is either recoverable (>=1 scored) or clearable (0 scored),
 * never both.
 *   - status IN cancelled/completed/failed, snapshot_saved = false,
 *     reliability_run_id IS NULL, not a framework-builder test drive.
 *   - scored count uses the SAME source saveAnalysisResultsForBatch uses
 *     (analysis_jobs status='completed' for the batch_id).
 * Returns the clearable descriptor or null.
 */
export async function getLatestClearableBatch(workspaceId: number): Promise<
  { batchId: number; frameworkId: number; frameworkName: string; failedCount: number; total: number; status: string; since: Date | null } | null
> {
  const candidates = await db.execute(sql`
    SELECT id, framework_id, status, total_jobs, started_at, completed_at
    FROM batch_runs
    WHERE workspace_id = ${workspaceId}
      AND status IN ('cancelled', 'completed', 'failed')
      AND snapshot_saved = false
      AND reliability_run_id IS NULL
    ORDER BY started_at DESC
    LIMIT 10
  `);
  for (const b of (candidates.rows as any[])) {
    const batchId = Number(b.id);
    // Exclude framework-builder test drives.
    if (await isTestDriveBatch(batchId)) continue;
    // Scored count — same source saveAnalysisResultsForBatch uses.
    const scoredRes = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM analysis_jobs
      WHERE batch_id = ${batchId} AND status = 'completed'
    `);
    const scoredCount = Number((scoredRes.rows?.[0] as any)?.n || 0);
    // Clearable ONLY when nothing scored (disjoint from recoverable).
    if (scoredCount !== 0) continue;
    const failedRes = await db.execute(sql`
      SELECT COUNT(*)::int AS n FROM analysis_jobs
      WHERE batch_id = ${batchId} AND status = 'failed'
    `);
    const failedCount = Number((failedRes.rows?.[0] as any)?.n || 0);
    let total = Number(b.total_jobs || 0);
    if (!total) {
      const totRes = await db.execute(sql`SELECT COUNT(*)::int AS n FROM analysis_jobs WHERE batch_id = ${batchId}`);
      total = Number((totRes.rows?.[0] as any)?.n || 0);
    }
    const fw = await getFrameworkById(Number(b.framework_id), workspaceId);
    return {
      batchId,
      frameworkId: Number(b.framework_id),
      frameworkName: fw?.name ?? `Framework ${b.framework_id}`,
      failedCount,
      total,
      status: String(b.status),
      since: (b.completed_at ?? b.started_at ?? null) as Date | null,
    };
  }
  return null;
}

/**
 * Error thrown by clearEmptyBatch when the batch has scored work and must not be
 * deleted. The /batch/:batchId/clear endpoint maps `.httpStatus` (409) to the
 * response status.
 */
export class BatchClearBlockedError extends Error {
  httpStatus = 409;
  constructor(message: string) {
    super(message);
    this.name = "BatchClearBlockedError";
  }
}

/**
 * Delete a TERMINAL batch that scored ZERO companies, so it stops surfacing as an
 * incomplete run. Workspace-scoped and defensive.
 *
 * Re-asserts every safety precondition server-side and REFUSES
 * (BatchClearBlockedError -> 409) if any fails:
 *   - snapshot_saved is true (results already saved),
 *   - reliability_run_id is set (reliability run — own lifecycle),
 *   - it is a framework-builder test drive,
 *   - it has >=1 scored company (use Save instead),
 *   - it has any saved analysis_results snapshot row (never delete saved results).
 *
 * Then, in a transaction, deletes every row keyed by batch_id (FK children of
 * batch_runs) and the batch_runs row itself. All deletes are scoped by batch_id,
 * so no other batch's data is touched. FK children verified against prod
 * information_schema: analysis_jobs, provider_failure_events,
 * reliability_audit_events, reliability_status_traces, score_anomalies
 * (analysis_results is refused above, not deleted). measure_scores carries a
 * batch_id column (no FK) — deleted by batch_id defensively (a 0-scored batch has
 * none; rows from other batches have a different batch_id). The self-referential
 * batch_runs.source_batch_id is NULLed so a replay child never dangles.
 */
export async function clearEmptyBatch(batchId: number, workspaceId: number): Promise<void> {
  const b = await getBatchRunById(batchId, workspaceId);
  if (!b) {
    const err: any = new Error("Batch not found in this workspace.");
    err.httpStatus = 404;
    throw err;
  }
  // snapshot_saved is a DB column not mapped in Drizzle — read it raw.
  const metaRes = await db.execute(sql`
    SELECT snapshot_saved, reliability_run_id FROM batch_runs WHERE id = ${batchId} AND workspace_id = ${workspaceId} LIMIT 1
  `);
  const meta = metaRes.rows?.[0] as any;
  if (meta?.snapshot_saved === true) {
    throw new BatchClearBlockedError("Refusing to clear: this run already has saved results.");
  }
  if (meta?.reliability_run_id != null) {
    throw new BatchClearBlockedError("Refusing to clear: this is a reliability run with its own lifecycle.");
  }
  if (await isTestDriveBatch(batchId)) {
    throw new BatchClearBlockedError("Refusing to clear: this is a framework-builder test drive.");
  }
  const scoredRes = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM analysis_jobs WHERE batch_id = ${batchId} AND status = 'completed'
  `);
  const scoredCount = Number((scoredRes.rows?.[0] as any)?.n || 0);
  if (scoredCount > 0) {
    throw new BatchClearBlockedError(`Refusing to clear: this run has ${scoredCount} scored compan${scoredCount === 1 ? "y" : "ies"} — use Save instead.`);
  }
  const arRes = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM analysis_results WHERE batch_id = ${batchId} AND workspace_id = ${workspaceId}
  `);
  if (Number((arRes.rows?.[0] as any)?.n || 0) > 0) {
    throw new BatchClearBlockedError("Refusing to clear: this run has a saved results snapshot — use Save/Results instead.");
  }

  await db.transaction(async (tx) => {
    // Detach any replay child that points at this batch as its source.
    await tx.execute(sql`UPDATE batch_runs SET source_batch_id = NULL WHERE source_batch_id = ${batchId}`);
    // Delete all FK children keyed by batch_id (verified via information_schema).
    await tx.execute(sql`DELETE FROM score_anomalies WHERE batch_id = ${batchId}`);
    await tx.execute(sql`DELETE FROM reliability_status_traces WHERE batch_id = ${batchId}`);
    await tx.execute(sql`DELETE FROM reliability_audit_events WHERE batch_id = ${batchId}`);
    await tx.execute(sql`DELETE FROM provider_failure_events WHERE batch_id = ${batchId}`);
    await tx.execute(sql`DELETE FROM measure_scores WHERE batch_id = ${batchId}`);
    await tx.execute(sql`DELETE FROM analysis_jobs WHERE batch_id = ${batchId}`);
    await tx.execute(sql`DELETE FROM batch_runs WHERE id = ${batchId} AND workspace_id = ${workspaceId}`);
  });

  // Best-effort: deactivate a stale batch_review alert that referenced THIS batch.
  try {
    const alertRes = await db.execute(sql`
      SELECT id FROM system_alerts
      WHERE kind = 'batch_review' AND active = TRUE AND (metadata->>'batchId')::int = ${batchId}
    `);
    for (const row of (alertRes.rows as any[])) {
      await db.execute(sql`UPDATE system_alerts SET active = FALSE, updated_at = NOW() WHERE id = ${row.id}`);
    }
  } catch { /* non-fatal */ }
}

/** How many batches are awaiting review (status = pending_review) for a workspace. */
export async function countReviewableBatches(workspaceId: number): Promise<number> {
  const r = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM batch_runs
    WHERE workspace_id = ${workspaceId} AND status = 'pending_review'
  `);
  return Number((r.rows[0] as any)?.n || 0);
}

/** Get a single batch run by id (workspace-scoped). */
export async function getBatchRunById(batchId: number, workspaceId: number) {
  const [batch] = await db
    .select()
    .from(schema.batchRuns)
    .where(and(eq(schema.batchRuns.id, batchId), eq(schema.batchRuns.workspaceId, workspaceId)))
    .limit(1);
  return batch || null;
}

/**
 * True iff this batch is a framework-builder TEST DRIVE. A test drive is created
 * by POST /v2/test-drive/run, which is the only path that writes
 * `company_lists.test_drive_labels`. Normal analysis lists leave that column
 * NULL, so this returns false for them. Used by the batch-completion gate to
 * auto-complete (drop failed) test drives while leaving normal batches to route
 * to pending_review. Generic: keyed only on the structured flag, never on any
 * company/topic/framework identity.
 */
export async function isTestDriveBatch(batchId: number): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT (cl.test_drive_labels IS NOT NULL) AS is_test_drive
    FROM batch_runs b
    LEFT JOIN company_lists cl ON cl.id = b.list_id
    WHERE b.id = ${batchId}
    LIMIT 1
  `);
  return (res.rows?.[0] as any)?.is_test_drive === true;
}

export async function incrementBatchCompleted(batchId: number) {
  const now = new Date();
  const [batch] = await db.execute(sql`
    UPDATE batch_runs SET completed_jobs = completed_jobs + 1, last_heartbeat_at = ${now}, last_progress_at = ${now}
    WHERE id = ${batchId}
    RETURNING id, completed_jobs, failed_jobs, total_jobs
  `).then(r => r.rows);
  await touchBatchHeartbeat(batchId, { lastProgressAt: now });
  return batch;
}

export async function incrementBatchFailed(batchId: number) {
  const now = new Date();
  const [batch] = await db.execute(sql`
    UPDATE batch_runs SET failed_jobs = failed_jobs + 1, last_heartbeat_at = ${now}, last_progress_at = ${now}
    WHERE id = ${batchId}
    RETURNING id, completed_jobs, failed_jobs, total_jobs
  `).then(r => r.rows);
  await touchBatchHeartbeat(batchId, { lastProgressAt: now });
  return batch;
}

/**
 * Conditional terminal transition to `completed`. Allowed only from `running`
 * (auto-finalise) or `pending_review` (operator "discard & finalise" review
 * path). A `cancelled` (admin-cancel OR supersession), `failed` or already
 * `completed` batch is refused atomically in the same statement — a cancelled
 * batch can never become completed. Returns true when the row transitioned.
 */
export async function completeBatchRun(batchId: number): Promise<boolean> {
  const now = new Date();
  const updated = await db.update(schema.batchRuns)
    .set({ status: "completed", completedAt: now, terminalAt: now, lastHeartbeatAt: now, lastProgressAt: now })
    .where(and(eq(schema.batchRuns.id, batchId), sql`${schema.batchRuns.status} NOT IN ('cancelled', 'failed', 'completed')`))
    .returning({ id: schema.batchRuns.id });
  const rowCount = updated.length;
  console.log(`[LIFECYCLE] completeBatchRun batch=${batchId} rowCount=${rowCount}${rowCount === 0 ? " (REFUSED: batch is cancelled/failed/completed or missing)" : ""}`);
  if (rowCount === 0) return false;
  const run = await getReliabilityRunForBatch(batchId);
  if (run) await updateReliabilityRunLifecycle(run.id, "terminal_success", { lastHeartbeatAt: now, lastProgressAt: now, terminalAt: now });
  return true;
}

/**
 * Set an arbitrary batch status (e.g. "pending_review", "running").
 * Lifecycle fence: a `cancelled` batch (admin cancel or supersession) is
 * terminal — no non-cancel status may overwrite it. Enforced atomically in the
 * UPDATE's WHERE clause; returns false (and logs) when refused.
 */
export async function setBatchRunStatus(batchId: number, status: string, reason?: string): Promise<boolean> {
  const previous = await db.select({ status: schema.batchRuns.status, workspaceId: schema.batchRuns.workspaceId, reliabilityRunId: schema.batchRuns.reliabilityRunId })
    .from(schema.batchRuns).where(eq(schema.batchRuns.id, batchId)).limit(1);
  const upd = status === "cancelled"
    ? await db.execute(sql`UPDATE batch_runs SET status = ${status}, last_heartbeat_at = NOW() WHERE id = ${batchId} RETURNING id`)
    : await db.execute(sql`UPDATE batch_runs SET status = ${status}, last_heartbeat_at = NOW() WHERE id = ${batchId} AND status <> 'cancelled' RETURNING id`);
  if (upd.rows.length === 0) {
    console.warn(`[LIFECYCLE] setBatchRunStatus batch=${batchId} -> ${status} REFUSED rowCount=0 (batch is cancelled or missing)`);
    return false;
  }
  const prior = previous[0];
  if (prior?.reliabilityRunId) {
    if (status === "running") {
      await updateReliabilityRunLifecycle(prior.reliabilityRunId, "running", { acceptanceState: "pending", rejectionReason: null, lastHeartbeatAt: new Date(), lastProgressAt: new Date() });
    } else if (["completed", "pending_review", "cancelled"].includes(status)) {
      const lifecycle: RunLifecycleState = status === "cancelled" ? "cancelled" : status === "completed" ? "terminal_success" : "terminal_failed";
      await updateReliabilityRunLifecycle(prior.reliabilityRunId, lifecycle, { acceptanceState: status === "completed" ? "pending" : "rejected", rejectionReason: reason ?? null });
    }
  }
  if (prior && prior.status !== status) {
    await recordReliabilityAuditEvent({
      workspaceId: prior.workspaceId,
      runId: prior.reliabilityRunId,
      batchId,
      eventType: "lifecycle_transition",
      fromState: prior.status,
      toState: status,
      reason: reason ?? `batch transitioned from ${prior.status} to ${status}`,
    });
  }
  return true;
}

/**
 * Record that a batch's finalise has run.
 *
 * Semantics (deliberately NOT strict — see PR superseding #72):
 *   - `snapshot_saved = TRUE` means "finalise ran for this batch". It is flipped
 *     UNCONDITIONALLY, regardless of how many result rows were written. This is
 *     what lets an empty / zero-scored terminal batch settle: it stops
 *     getCompletedBatchesMissingSnapshot retrying it forever (and crowding out
 *     its LIMIT 20), and lets the recoverable / clearable banners clear.
 *   - `snapshot_rows` records how many analysis_results rows actually exist for
 *     the batch. 0 is a LEGITIMATE "finalise ran, nothing to save" outcome, not
 *     a failure. This is the signal that replaces the rejected strict-flag
 *     approach: the "did any row get written?" question is answered here, without
 *     corrupting snapshot_saved's meaning.
 *
 * Both are set in a single UPDATE; the written row count is read back via
 * RETURNING so callers/tests can see it. A 0 row count is logged informationally.
 *
 * `deps.execute` is a test seam (defaults to the real db.execute). Returns
 * `{ flipped, rows }` — `flipped` is whether the batch row was updated at all
 * (false only if the id does not exist); `rows` is the recorded snapshot_rows.
 * The richer return is backward-compatible: existing callers ignore it.
 */
export async function markBatchSnapshotSaved(
  batchId: number,
  deps: { execute?: (query: any) => Promise<any> } = {},
): Promise<{ flipped: boolean; rows: number }> {
  const execute = deps.execute ?? ((query: any) => db.execute(query));
  const res = await execute(sql`
    UPDATE batch_runs
    SET snapshot_saved = TRUE,
        snapshot_rows = (SELECT COUNT(*)::int FROM analysis_results WHERE batch_id = ${batchId})
    WHERE id = ${batchId}
    RETURNING snapshot_rows
  `);
  const rowsArr = (res as any)?.rows ?? [];
  const flipped = (((res as any)?.rowCount ?? rowsArr.length) ?? 0) > 0;
  const rows = Number(rowsArr[0]?.snapshot_rows ?? 0);
  if (flipped && rows === 0) {
    console.warn(
      "[Storage] markBatchSnapshotSaved: batch " + batchId +
      " finalised with 0 analysis_results rows — snapshot_saved=TRUE, snapshot_rows=0 " +
      "(legitimate 'finalise ran, nothing to save' state, NOT a failure)",
    );
  }
  return { flipped, rows };
}

/** Mark a batch as needing a snapshot save (failed on first attempt). */
export async function markBatchSnapshotPending(batchId: number) {
  await db.execute(sql`UPDATE batch_runs SET snapshot_saved = FALSE WHERE id = ${batchId}`);
}

/** Find completed batches that never got their snapshot saved (for self-heal on startup). */
export async function getCompletedBatchesMissingSnapshot(): Promise<Array<{ id: number; framework_id: number; workspace_id: number; list_id: number | null }>> {
  const rows = await db.execute(sql`
    SELECT id, framework_id, workspace_id, list_id FROM batch_runs
    WHERE status = 'completed' AND snapshot_saved = FALSE
      AND total_jobs > 1
    ORDER BY id DESC LIMIT 20
  `);
  return (rows.rows as any[]).map(r => ({
    id: Number(r.id),
    framework_id: Number(r.framework_id),
    workspace_id: Number(r.workspace_id),
    list_id: r.list_id ? Number(r.list_id) : null,
  }));
}

/** Return the terminal-failed jobs (company + error) for a batch. */
export async function getFailedJobsForBatch(
  batchId: number,
): Promise<Array<{ companyId: number; companyName: string; error: string }>> {
  const r = await db.execute(sql`
    SELECT company_id, company_name, last_error
    FROM analysis_jobs
    WHERE batch_id = ${batchId} AND status = 'failed'
    ORDER BY company_name ASC
  `);
  return (r.rows as any[]).map(row => ({
    companyId: Number(row.company_id),
    companyName: String(row.company_name || ""),
    error: String(row.last_error || ""),
  }));
}

/** Return all jobs for a batch (any status). Used by anomaly detection to identify completed companies. */
export async function getJobsForBatch(
  batchId: number,
): Promise<Array<{ id: number; companyId: number; companyName: string; status: string }>> {
  const r = await db.execute(sql`
    SELECT id, company_id, company_name, framework_id, workspace_id, status
    FROM analysis_jobs
    WHERE batch_id = ${batchId}
    ORDER BY id ASC
  `);
  return (r.rows as any[]).map(row => ({
    id: Number(row.id),
    companyId: Number(row.company_id),
    companyName: String(row.company_name || ""),
    frameworkId: Number(row.framework_id),
    workspaceId: Number(row.workspace_id),
    status: String(row.status || ""),
  }));
}

/**
 * Reset the terminal-failed jobs of a batch back to `pending` (attempts=0,
 * cleared error/worker/claim) so they can be re-enqueued. Also resets the
 * affected companies' analysisStatus to idle and decrements the batch's
 * failed_jobs counter by the number reset. Returns the jobs to re-enqueue.
 */
export async function requeueFailedJobsForBatch(
  batchId: number,
): Promise<Array<{ id: number; companyId: number; companyName: string; frameworkId: number; workspaceId: number }>> {
  // Capture the failed jobs first (with all fields needed to re-enqueue).
  // We also pick up jobs already left in `pending` for a batch awaiting review:
  // a previously-interrupted re-examine may have flipped a job to `pending`
  // without re-enqueueing it (so it is stuck out-of-queue). Including them here
  // makes the operation safely idempotent/retryable.
  const failed = await db.execute(sql`
    SELECT id, company_id, company_name, framework_id, workspace_id
    FROM analysis_jobs
    WHERE batch_id = ${batchId} AND status IN ('failed', 'pending')
  `);
  const rows = failed.rows as any[];
  if (rows.length === 0) return [];

  // Reset those jobs to a clean pending state.
  await db.execute(sql`
    UPDATE analysis_jobs SET
      status = 'pending',
      attempts = 0,
      last_error = NULL,
      worker_id = NULL,
      claimed_at = NULL
    WHERE batch_id = ${batchId} AND status IN ('failed', 'pending')
  `);

  // Reset affected companies to idle so the UI reflects re-processing.
  // Use Drizzle's inArray() so the IN-list is built correctly regardless of
  // length. (A raw `id = ANY(${companyIds})` mis-binds a single-element JS
  // array as a scalar in Postgres -> "malformed array literal".)
  const companyIds = rows.map(r => Number(r.company_id)).filter(n => Number.isFinite(n));
  if (companyIds.length > 0) {
    await db
      .update(schema.companies)
      .set({ analysisStatus: "idle" })
      .where(inArray(schema.companies.id, companyIds));
  }

  // Decrement the batch failed counter by the number we just reset.
  await db.execute(sql`
    UPDATE batch_runs SET failed_jobs = GREATEST(0, failed_jobs - ${rows.length})
    WHERE id = ${batchId}
  `);

  return rows.map(r => ({
    id: Number(r.id),
    companyId: Number(r.company_id),
    companyName: String(r.company_name || ""),
    frameworkId: Number(r.framework_id),
    workspaceId: Number(r.workspace_id),
  }));
}

/** Returns true when this call transitioned the batch to cancelled, false on the idempotent no-op. */
export async function cancelBatchRun(batchId: number, reason = "cancelled by user"): Promise<boolean> {
  const [batch] = await db.select().from(schema.batchRuns).where(eq(schema.batchRuns.id, batchId)).limit(1);
  const now = new Date();
  // Rule (iv) cancellation cleanup — authoritative PG write, idempotent: a
  // repeat cancel of an already-cancelled batch matches 0 rows, so it neither
  // rewrites the original completedAt/terminalAt/reason nor re-emits the
  // reliability side-effects below. Batch-side lock only (single autocommit
  // UPDATE on batch_runs; never touches analysis_jobs) — see LOCK ORDER in
  // lifecycle-fence.ts. Redis flag + queue purge are done by the caller,
  // best-effort.
  const transitioned = await db.update(schema.batchRuns)
    .set({ status: "cancelled", completedAt: now, terminalAt: now, acceptanceState: "rejected", rejectionReason: reason })
    .where(and(eq(schema.batchRuns.id, batchId), sql`${schema.batchRuns.status} <> 'cancelled'`))
    .returning({ id: schema.batchRuns.id });
  console.warn(`[LIFECYCLE] cancelBatchRun batch=${batchId} transitioned=${transitioned.length > 0}${transitioned.length === 0 ? " (already cancelled or missing — idempotent no-op)" : ""}`);
  if (transitioned.length === 0) return false;
  const run = await getReliabilityRunForBatch(batchId);
  if (run) {
    await db.execute(sql`UPDATE analysis_results SET acceptance_state = 'rejected', rejection_reason = ${reason} WHERE batch_id = ${batchId} AND immutable_snapshot = TRUE`);
    await updateReliabilityRunLifecycle(run.id, "cancelled", { acceptanceState: "rejected", rejectionReason: reason, terminalAt: now });
    await recordReliabilityAuditEvent({
      workspaceId: batch?.workspaceId ?? run.workspaceId,
      runId: run.id,
      batchId,
      artifactId: run.artifactId,
      eventType: "cancellation",
      fromState: batch?.status ?? null,
      toState: "cancelled",
      reason,
    });
  }
  return true;
}

// ─── Job Queue Operations ───────────────────────────────────────────────────

export async function createAnalysisJobs(jobs: Array<{ workspaceId: number; batchId: number; companyId: number; companyName: string; frameworkId: number }>) {
  if (jobs.length === 0) return [];
  const now = new Date();
  const rows = await db.insert(schema.analysisJobs).values(jobs.map((job) => ({ ...job, lastProgressAt: now }))).onConflictDoNothing({ target: [schema.analysisJobs.batchId, schema.analysisJobs.companyId] }).returning();
  await touchBatchHeartbeat(jobs[0].batchId, { lastProgressAt: now });
  return rows;
}

/**
 * Auto-reexamination enqueue (v3k-r15).
 *
 * Triggered by the pipeline's corpus-health gate when a company completed with a
 * fetch-coverage-DEGRADED corpus (most key docs `dead`, thin retrieval) rather
 * than a legitimate no-disclosure zero. It schedules a FRESH, self-contained
 * single-job batch that forces a full re-discovery + re-fetch (skipFetch=false)
 * so the previously-`dead` documents are re-attempted.
 *
 * Design notes that keep this safe alongside the in-flight portfolio run:
 *  - It creates its OWN batch_runs row (totalJobs=1), so it never perturbs the
 *    counters of the large portfolio batch the company originally belonged to.
 *  - It clears pending/dead/rejected docs (clearDiscoveredDocuments) so the next
 *    fetch phase genuinely re-discovers, instead of reusing the empty corpus.
 *  - The caller is responsible for the bounded-retry accounting in
 *    discoveryDiagnostics.autoReexam; this function only does the enqueue.
 */
export async function enqueueReexamination(opts: {
  companyId: number;
  companyName: string;
  frameworkId: number;
  workspaceId: number;
  recoveryReason?: string;
}): Promise<{ batchId: number; jobId: number } | null> {
  const { companyId, companyName, frameworkId, workspaceId } = opts;

  // ── Idempotency guard ──────────────────────────────────────────────────────
  // Do NOT create a new re-exam batch if this company already has an active
  // (pending/claimed) job in ANY still-active batch. Without this, repeated
  // triggers (reconciler passes, double-clicks, overlapping recovery paths)
  // spawn parallel single-company batches for the SAME company (observed in
  // production: Oriental Land had batches 729 AND 743). Returning the existing
  // batch/job makes the operation safely repeatable.
  try {
    const existing = await db.execute(sql`
      SELECT j.id AS job_id, j.batch_id
      FROM analysis_jobs j
      JOIN batch_runs b ON b.id = j.batch_id
      WHERE j.company_id = ${companyId}
        AND j.status IN ('pending','claimed')
        AND b.status IN ('running','pending_review')
      ORDER BY j.id DESC
      LIMIT 1
    `);
    if (existing.rows.length > 0) {
      const r = existing.rows[0] as any;
      console.log(`[enqueueReexamination] Company ${companyId} already has active job ${r.job_id} in batch ${r.batch_id}; skipping duplicate batch creation`);
      return { batchId: Number(r.batch_id), jobId: Number(r.job_id) };
    }
  } catch (e: any) {
    console.warn(`[enqueueReexamination] Dedup check failed (proceeding): ${e?.message}`);
  }

  // Dedicated single-job batch so portfolio batch counters are untouched. Every
  // recovery is a replacement run with a fresh immutable run_key.
  const recoveryLabel = `recovery-${companyId}-${Date.now()}`;
  const recoveryRun = await createOrAdoptReliabilityRun({
    workspaceId,
    testCycleId: "recovery",
    commitSha: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_SHA || "unknown",
    frameworkId,
    listId: null,
    batteryLabel: recoveryLabel,
    deploymentFingerprint: deploymentFingerprintFromEnvironment(),
    diagnosticRun: true,
  });
  const batch = await createBatchRun(workspaceId, frameworkId, 1, undefined, false, false, {
    runId: recoveryRun.run.id,
    runKey: recoveryRun.run.runKey,
    testCycleId: "recovery",
    batteryLabel: recoveryLabel,
    deploymentFingerprint: recoveryRun.run.deploymentFingerprint as DeploymentFingerprint,
  });
  if (!batch) return null;

  const [job] = await db
    .insert(schema.analysisJobs)
    .values({ workspaceId, batchId: batch.id, companyId, companyName, frameworkId, lastProgressAt: new Date() })
    .onConflictDoNothing({ target: [schema.analysisJobs.batchId, schema.analysisJobs.companyId] })
    .returning();
  if (!job) {
    const existingJobs = await db.select().from(schema.analysisJobs).where(and(eq(schema.analysisJobs.batchId, batch.id), eq(schema.analysisJobs.companyId, companyId))).limit(1);
    if (!existingJobs[0]) return null;
    return { batchId: batch.id, jobId: existingJobs[0].id };
  }
  await updateReliabilityRunLifecycle(recoveryRun.run.id, "running", { lastHeartbeatAt: new Date(), lastProgressAt: new Date() });
  await recordReliabilityAuditEvent({ workspaceId, runId: recoveryRun.run.id, batchId: batch.id, eventType: "replacement", fromState: "created", toState: "running", reason: opts.recoveryReason || "resumable recovery created a fresh run_key" });

  // Force a genuine re-fetch: purge prior pending/dead/rejected docs so the next
  // fetch phase re-discovers and re-attempts the previously-dead URLs. Successful
  // (`ok`) docs are preserved by clearDiscoveredDocuments.
  await clearDiscoveredDocuments(companyId);
  // Framework-scoped clearing: only remove scores for the framework being re-examined,
  // preserving scores from other frameworks.
  await clearMeasureScoresForFramework(companyId, frameworkId);
  await updateCompany(companyId, workspaceId, { analysisStatus: "idle" });

  // Push onto the BullMQ queue with skipFetch=false. Dynamic import avoids a
  // circular module dependency (queue -> worker type) at load time.
  const { getQueue } = await import("./queue.js");
  const q = getQueue();
  await q.add(
    `reexam-${batch.id}-${companyId}`,
    // recheck:true → the re-examine/re-run runs with the longer FETCH_PHASE_BUDGET_RECHECK_MS
    // (every recovery path — dashboard re-examine, low-discovery rerun, reconciler,
    // worker self-heal — funnels through enqueueReexamination, so all get the extra budget).
    // rerunBoost:true (F1) → every recovery path is a re-run, so boost the scoring
    // token budget and pair a longer watchdog budget for this attempt.
    { jobId: job.id, companyId, frameworkId, batchId: batch.id, workspaceId, skipFetch: false, recheck: true, rerunBoost: true },
    { priority: 1, jobId: `reexam-company-${companyId}-batch-${batch.id}` }
  );

  return { batchId: batch.id, jobId: job.id };
}

export async function claimJob(jobId: number) {
  const now = new Date();
  // Fresh ownership identity for THIS claim (lifecycle-fence.ts ownerPredicate).
  // Minted on every claim and never reset, so it stays unique even when
  // requeueFailedJobsForBatch resets `attempts` (the retry counter) to 0.
  const attemptToken = crypto.randomUUID();
  // Canonical job-side lock (LOCK ORDER, lifecycle-fence.ts): lock j FOR UPDATE
  // + b FOR SHARE under claimPredicate (claimable ∧ batch running), then
  // increment attempts. Lifecycle fence: never claim (or retry) a job whose
  // batch is cancelled, superseded or otherwise terminal — durable PG check
  // that holds even when the Redis cancel flag or the BullMQ purge was lost,
  // and that linearises against a concurrent cancel/supersede UPDATE.
  const row = await db.transaction(async (tx) => {
    const locked = await lockJobAndBatch(tx, jobId, claimPredicate(jobId));
    if (!locked) return null;
    const result = await tx.execute(sql`
      UPDATE analysis_jobs SET
        status = 'claimed',
        claimed_at = ${now},
        last_progress_at = ${now},
        attempts = attempts + 1,
        attempt_token = ${attemptToken}::uuid
      WHERE id = ${jobId}
      RETURNING *
    `);
    return (result.rows[0] as any) ?? null;
  });
  // Progress heartbeat strictly AFTER commit (never inside the lock txn).
  if (row?.batch_id) await touchBatchHeartbeat(Number(row.batch_id), { lastProgressAt: now, detail: { jobId, status: "claimed" } });
  return row || null;
}

/**
 * Read-only ownership snapshot for lifecycle-fence startOwnershipWatch: the
 * row's current attempt_token + status. Single indexed PK lookup, no lock.
 * Returns null when the row does not exist (watch treats null as fail-open).
 */
export async function getJobOwnershipSnapshot(jobId: number): Promise<{ attemptToken: string | null; status: string } | null> {
  const result = await db.execute(sql`SELECT attempt_token::text AS attempt_token, status FROM analysis_jobs WHERE id = ${jobId}`);
  const r = result.rows[0] as any;
  if (!r) return null;
  return { attemptToken: r.attempt_token ?? null, status: String(r.status) };
}

export async function completeJob(jobId: number, ownership?: AttemptOwnership | null): Promise<{ transitioned: boolean; batchId: number | null }> {
  const now = new Date();
  // Atomic terminal transition: the `AND status <> 'completed'` guard means a duplicate
  // success execution of an already-completed job (BullMQ at-least-once redelivery, worker
  // lock-expiry/redeploy mid-job, reconciler resurrection) matches 0 rows -> transitioned=false,
  // so the caller can skip the completed_jobs increment and avoid a double-count.
  // Rule (ii) success completion (when `ownership` is given): canonical job-side
  // lock under successCompletionPredicate (owner ∧ batch running ∧ deadline),
  // then the transition, in one short txn. A stale/cancelled/timed-out attempt
  // matches 0 rows. Without ownership (legacy/admin callers) the plain
  // idempotent single-statement guard is used.
  if (ownership) {
    const o = { ...ownership, jobId };
    let batchIdOwned: number | null = null;
    const ok = await runFencedWrite(db, o, async (tx) => {
      const r = await tx.execute(sql`UPDATE analysis_jobs SET status = 'completed', completed_at = ${now}, last_progress_at = ${now}
        WHERE id = ${jobId} AND status <> 'completed' RETURNING batch_id`);
      batchIdOwned = (r.rows[0] as any)?.batch_id != null ? Number((r.rows[0] as any).batch_id) : null;
    }, { predicate: successCompletionPredicate(o), onFenced: (why) => fenceLogTerminal(jobId, ownership.attemptNumber, `completeJob ${why}`) });
    const transitionedOwned = ok && batchIdOwned != null;
    console.log(`[DIAG][job-transition] job=${jobId} -> completed transitioned=${transitionedOwned} ${diagTags()}`);
    if (batchIdOwned != null) await touchBatchHeartbeat(batchIdOwned, { lastProgressAt: now, detail: { jobId, status: "completed" } });
    return { transitioned: transitionedOwned, batchId: batchIdOwned };
  }
  const result = await db.execute(sql`UPDATE analysis_jobs SET status = 'completed', completed_at = ${now}, last_progress_at = ${now} WHERE id = ${jobId} AND status <> 'completed' RETURNING batch_id`);
  const row = result.rows[0] as any;
  const batchId = row?.batch_id != null ? Number(row.batch_id) : null;
  const transitioned = !!row;
  console.log(`[DIAG][job-transition] job=${jobId} -> completed transitioned=${transitioned} ${diagTags()}`);
  if (batchId != null) await touchBatchHeartbeat(batchId, { lastProgressAt: now, detail: { jobId, status: "completed" } });
  return { transitioned, batchId };
}

/**
 * Rule (iii) failure recording. Writes ONLY analysis_jobs — never batch_runs.
 *
 * With `ownership`: canonical job-side lock (j FOR UPDATE, b FOR SHARE) under
 * failureRecordPredicate (owner only: `attempts = N AND status = 'claimed'`);
 * deliberately NOT gated on the deadline or batch status, so the owning
 * attempt ALWAYS records its failure / releases its claim after a timeout or
 * cancel. A stale attempt (superseded by a newer claim, or already released)
 * matches 0 rows: logged, transitioned=false, caller must not count/retry.
 *
 * What it writes, by batch state (read under the FOR SHARE lock, so a
 * concurrent cancel linearises strictly before or after):
 *   • batch 'running'      → job 'pending' (retry) or 'failed' (attempts >= 3),
 *                            exactly as before; batchTerminal=false.
 *   • batch NOT 'running'  → job 'failed' (released, NOT requeued);
 *     (cancelled/superseded/  batchTerminal=true → caller must not requeue and
 *      completed/failed/      must not increment failed_jobs. batch_runs.status
 *      pending_review)        is never written, so a cancelled batch cannot be
 *                            resurrected to running/completed.
 * Without ownership (legacy/admin/reconciler callers) the same state mapping
 * is applied in a single statement without the ownership clause.
 */
export async function failJob(jobId: number, error: string, ownership?: AttemptOwnership | null): Promise<{ transitioned: boolean; finalFailed: boolean; batchTerminal: boolean }> {
  const now = new Date();
  const detail = JSON.stringify(withDiagAttempt({ error: String(error).slice(0, 500) }));
  const doUpdate = (exec: { execute: (q: any) => Promise<any> }, batchRunning: boolean) => exec.execute(sql`
    UPDATE analysis_jobs SET
      status = CASE WHEN ${batchRunning} = FALSE OR attempts >= 3 THEN 'failed' ELSE 'pending' END,
      last_error = ${error},
      worker_id = NULL,
      claimed_at = NULL,
      last_progress_at = ${now},
      progress_detail = ${detail}::jsonb
    WHERE id = ${jobId}
    RETURNING batch_id, status, company_id, framework_id
  `);
  let row: any = null;
  let batchTerminal = false;
  if (ownership) {
    row = await db.transaction(async (tx) => {
      const locked = await lockJobAndBatch(tx, jobId, failureRecordPredicate({ ...ownership, jobId }));
      if (!locked) return null;
      batchTerminal = locked.batchStatus !== "running";
      const r = await doUpdate(tx, !batchTerminal);
      return (r.rows[0] as any) ?? null;
    });
  } else {
    const st = await db.execute(sql`SELECT b.status FROM analysis_jobs j JOIN batch_runs b ON b.id = j.batch_id WHERE j.id = ${jobId}`);
    const bs = (st.rows[0] as any)?.status;
    batchTerminal = bs != null && bs !== "running";
    const r = await doUpdate(db, !batchTerminal);
    row = (r.rows[0] as any) ?? null;
  }
  const transitioned = !!row;
  console.warn(`[DIAG][job-transition] job=${jobId} -> failJob transitioned=${transitioned} batchTerminal=${batchTerminal} error=${JSON.stringify(String(error).slice(0, 200))} ${diagTags()}`);
  if (!transitioned && ownership) fenceLogTerminal(jobId, ownership.attemptNumber, "failJob");
  const batchId = row?.batch_id;
  // Progress heartbeat strictly AFTER commit (never inside the lock txn).
  if (batchId) await touchBatchHeartbeat(Number(batchId), { lastProgressAt: now, detail: { jobId, status: "failed", error } });
  const finalFailed = row?.status === "failed";
  // FIX 2 — roll the company out of a frozen transient status when the job is
  // FINALLY failed (attempts exhausted / batch terminal), so it shows as 'failed'
  // instead of looking "in progress" forever. This was the silent-failure root
  // cause: failJob only touched analysis_jobs, never companies.analysis_status.
  //   • Only on finalFailed — never on a transient retry that goes back to 'pending'.
  //   • Additive & conditional — only flips transient statuses; NEVER overwrites
  //     'completed' or 'insufficient_corpus' (so an evidence-gap outcome stays put).
  //   • Best-effort, OUTSIDE the job-lock transaction; must never throw out of failJob.
  const companyId = row?.company_id;
  if (finalFailed && companyId != null) {
    try {
      if (batchTerminal) {
        // The job is only "failed" because its BATCH is terminal (cancelled /
        // superseded) — NOT a genuine per-company analysis failure. Never let a
        // cancel degrade a company that already has a COMPLETED result from an
        // earlier run (MICHELIN company 145 regression): restore its last good
        // completed state (status + score + measures) when one exists. A company
        // with no prior completed run still rolls out of its transient status to
        // 'failed', exactly as before. Only touches transient statuses, so an
        // already-settled company (e.g. 'idle'/'completed') is never overwritten.
        // Scope to the cancelled job's framework so a completed run under a
        // DIFFERENT framework can never leak its score onto this company.
        await restoreCompanyToLastCompleted(Number(companyId), {
          onlyIfStatusIn: INTERMEDIATE_STATUSES,
          fallbackStatus: "failed",
          frameworkId: row?.framework_id != null ? Number(row.framework_id) : undefined,
        });
      } else {
        // Genuine final failure (retries exhausted on a still-running batch): roll
        // the company out of its frozen transient status to 'failed' as before.
        await db.execute(sql`
          UPDATE companies
          SET analysis_status = 'failed'
          WHERE id = ${Number(companyId)}
            AND analysis_status IN ('fetching','fetched','analyzing','queued','processing')
        `);
      }
    } catch (e) {
      console.warn(`[DIAG][failJob] best-effort company transient-status reset failed company=${companyId} job=${jobId}: ${String((e as any)?.message ?? e)}`);
    }
  }
  return { transitioned, finalFailed, batchTerminal: transitioned && batchTerminal };
}

/**
 * F2 — operator "Mark stalled". Force-fail ONE specific job that is wedged in a
 * non-terminal state (pending/claimed) with no live worker making progress —
 * e.g. an orphaned pending job left behind when a watchdog-timeout attempt was
 * released but never retried, which otherwise keeps its batch stuck in
 * `running` forever. Generic and identity-agnostic: operates purely on jobId +
 * workspace, never on any company/framework/topic identity.
 *
 * Unlike failJob (the retry-aware worker path) this is an UNCONDITIONAL terminal
 * transition: it ignores the retry counter and always sets `failed` — the
 * operator has explicitly decided to abandon this job. It NEVER touches a job
 * that is already terminal (`completed`/`failed`): a completed job stays
 * completed (no result is lost, no miscount), and re-marking an already-failed
 * job is a no-op. Writes ONLY analysis_jobs (+ a best-effort company transient
 * reset); the caller owns the batch failed_jobs increment and completion check,
 * exactly mirroring the worker's own failure path.
 *
 * Returns `found:false` when the job does not exist in this workspace.
 * `transitioned:false` with a `previousStatus` means the job was already
 * terminal (caller must NOT increment failed_jobs).
 */
export async function markJobStalled(
  jobId: number,
  workspaceId: number,
): Promise<{
  found: boolean;
  transitioned: boolean;
  previousStatus?: string;
  batchId?: number;
  companyId?: number;
  frameworkId?: number;
}> {
  const now = new Date();
  const [existing] = await db
    .select({
      status: schema.analysisJobs.status,
      batchId: schema.analysisJobs.batchId,
      companyId: schema.analysisJobs.companyId,
      frameworkId: schema.analysisJobs.frameworkId,
    })
    .from(schema.analysisJobs)
    .where(and(eq(schema.analysisJobs.id, jobId), eq(schema.analysisJobs.workspaceId, workspaceId)))
    .limit(1);
  if (!existing) return { found: false, transitioned: false };

  const detail = JSON.stringify({ markedStalledBy: "operator", at: now.toISOString() });
  const result = await db.execute(sql`
    UPDATE analysis_jobs SET
      status = 'failed',
      last_error = 'Manually marked stalled by operator',
      worker_id = NULL,
      claimed_at = NULL,
      last_progress_at = ${now},
      progress_detail = ${detail}::jsonb
    WHERE id = ${jobId} AND status NOT IN ('completed', 'failed')
    RETURNING batch_id, company_id, framework_id
  `);
  const row = result.rows[0] as any;
  const transitioned = !!row;
  console.warn(
    `[DIAG][job-transition] job=${jobId} -> markJobStalled transitioned=${transitioned} previousStatus=${existing.status}`,
  );
  if (!transitioned) {
    // Already terminal — nothing changed; caller must not count it again.
    return {
      found: true,
      transitioned: false,
      previousStatus: existing.status,
      batchId: existing.batchId,
      companyId: existing.companyId,
      frameworkId: existing.frameworkId,
    };
  }
  const batchId = Number(row.batch_id);
  const companyId = Number(row.company_id);
  const frameworkId = Number(row.framework_id);
  await touchBatchHeartbeat(batchId, { lastProgressAt: now, detail: { jobId, status: "failed", error: "marked stalled" } });
  // Roll the company out of any frozen transient status so it shows as 'failed'
  // rather than looking "in progress" forever (same best-effort reset as failJob).
  try {
    await db.execute(sql`
      UPDATE companies
      SET analysis_status = 'failed'
      WHERE id = ${companyId}
        AND analysis_status IN ('fetching','fetched','analyzing','queued','processing')
    `);
  } catch (e) {
    console.warn(`[DIAG][markJobStalled] best-effort company transient-status reset failed company=${companyId} job=${jobId}: ${String((e as any)?.message ?? e)}`);
  }
  return { found: true, transitioned: true, previousStatus: existing.status, batchId, companyId, frameworkId };
}

// F3 (abort-flush): read-only, workspace-scoped lookup of a job's identity and
// current status. Used by the abort endpoint to verify ownership and whether the
// job is still in-flight before raising the abort signal. No mutation.
export async function getJobForWorkspace(
  jobId: number,
  workspaceId: number,
): Promise<{ status: string; batchId: number | null; companyId: number | null; frameworkId: number | null } | null> {
  const [row] = await db
    .select({
      status: schema.analysisJobs.status,
      batchId: schema.analysisJobs.batchId,
      companyId: schema.analysisJobs.companyId,
      frameworkId: schema.analysisJobs.frameworkId,
    })
    .from(schema.analysisJobs)
    .where(and(eq(schema.analysisJobs.id, jobId), eq(schema.analysisJobs.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

// DIAGNOSTIC-ONLY (batch-1255 §6.2): additively stamp the current attempt_id
// into a plain-object progress_detail (jsonb; no reader depends on its exact
// key set). Non-objects / no active job context pass through unchanged.
function withDiagAttempt<T>(detail: T): T {
  const attemptId = getDiagContext()?.attemptId;
  if (!attemptId || detail == null || typeof detail !== "object" || Array.isArray(detail)) return detail;
  if ("attemptId" in (detail as any)) return detail;
  return { ...(detail as any), attemptId };
}

/**
 * Job progress heartbeat. With `ownership` (worker attempts — explicit, or the
 * current attempt context) the write is ownership-conditional in ONE short
 * DB-only statement: `id ∧ attempts ∧ attempt_token ∧ status='claimed'`.
 * A stale attempt (released by watchdog/reaper/failJob, or superseded by a
 * newer claim) matches 0 rows → "stale progress ignored", no batch heartbeat,
 * so it can never refresh last_progress_at on behalf of the current owner.
 * Without any ownership (no worker context: admin/scripts) the legacy
 * unconditional write is used.
 */
export async function updateJobProgress(jobId: number, detail: unknown = null, ownership?: AttemptOwnership | null): Promise<{ applied: boolean }> {
  detail = withDiagAttempt(detail);
  const now = new Date();
  const ctxOwner = ownershipFromContext();
  const o = ownership ?? (ctxOwner && ctxOwner.jobId === jobId ? ctxOwner : null);
  const ownerClause = o
    ? sql` AND attempts = ${o.attemptNumber} AND status = 'claimed' AND attempt_token IS NOT DISTINCT FROM ${o.attemptToken ?? null}::uuid`
    : sql``;
  const result = await db.execute(sql`UPDATE analysis_jobs SET last_progress_at = ${now}, progress_detail = ${detail == null ? null : JSON.stringify(detail)}::jsonb WHERE id = ${jobId}${ownerClause} RETURNING batch_id`);
  if (o && (result.rowCount ?? result.rows.length) === 0) {
    console.warn(`[LIFECYCLE-FENCE] stale progress ignored (job=${jobId} attempt=${o.attemptNumber}${o.attemptId ? `/${o.attemptId}` : ""})`);
    return { applied: false };
  }
  const batchId = (result.rows[0] as any)?.batch_id;
  if (batchId) await touchBatchHeartbeat(Number(batchId), { lastProgressAt: now, detail });
  return { applied: result.rows.length > 0 };
}

// ─── Summary Cache ──────────────────────────────────────────────────────────

export async function getCachedSummary(companyId: number, documentHash: string) {
  const [cached] = await db
    .select()
    .from(schema.summaryCache)
    .where(and(eq(schema.summaryCache.companyId, companyId), eq(schema.summaryCache.documentHash, documentHash)));
  return cached?.summary || null;
}

export async function cacheSummary(data: { companyId: number; documentHash: string; summary: string; summarizerModel?: string }) {
  await db
    .insert(schema.summaryCache)
    .values(data)
    .onConflictDoUpdate({
      target: [schema.summaryCache.companyId, schema.summaryCache.documentHash],
      set: { summary: data.summary, summarizerModel: data.summarizerModel },
    });
}

// ─── Trusted Sources (GLOBAL) ─────────────────────────────────────────────────
// Source lists are now GLOBAL: every workspace shares one list. The
// `workspaceId` parameters are retained for call-site compatibility but the
// queries intentionally ignore them so all workspaces see/share the same rows.

export async function getTrustedSources(_workspaceId?: number) {
  return db.select().from(schema.trustedSources);
}

export async function addTrustedSource(workspaceId: number, name: string, domain: string, description?: string | null) {
  const [source] = await db.insert(schema.trustedSources).values({ workspaceId, name, domain, description: description || null }).returning();
  return source;
}

export async function updateTrustedSource(id: number, _workspaceId: number, updates: { name?: string; domain?: string; description?: string | null; isActive?: boolean }) {
  await db.update(schema.trustedSources).set(updates as any).where(eq(schema.trustedSources.id, id));
}

export async function deleteTrustedSource(id: number, _workspaceId: number) {
  await db.delete(schema.trustedSources).where(eq(schema.trustedSources.id, id));
}

// ─── Excluded Sources (GLOBAL) ────────────────────────────────────────────────

export async function getExcludedSources(_workspaceId?: number) {
  return db.select().from(schema.excludedSources);
}

export async function addExcludedSource(workspaceId: number, domain: string, reason?: string | null) {
  const [source] = await db.insert(schema.excludedSources).values({ workspaceId, domain, reason: reason || null }).returning();
  return source;
}

export async function updateExcludedSource(id: number, _workspaceId: number, updates: { domain?: string; reason?: string | null; isActive?: boolean }) {
  await db.update(schema.excludedSources).set(updates as any).where(eq(schema.excludedSources.id, id));
}

export async function deleteExcludedSource(id: number, _workspaceId: number) {
  await db.delete(schema.excludedSources).where(eq(schema.excludedSources.id, id));
}

// ─── Platform Sources (GLOBAL — shared multi-tenant hosts) ────────────────────
// Documents hosted on these domains are ALWAYS issuer-verified by the LLM,
// overriding the own-domain fast-path. The list is global across all workspaces.

export async function getPlatformSources() {
  return db.select().from(schema.platformSources);
}

/** Active platform host domains (normalized) for the verification gate. */
export async function getActivePlatformHosts(): Promise<string[]> {
  const rows = await db.select().from(schema.platformSources)
    .where(and(eq(schema.platformSources.isActive, true), eq(schema.platformSources.suppressed, false)));
  return rows
    .map(r => (r.domain || "").trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, ""))
    .filter(Boolean);
}

export async function addPlatformSource(domain: string, reason?: string | null, autoDetected = false, companyCount?: number | null) {
  const norm = (domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!norm) throw new Error("Invalid domain");
  const [source] = await db
    .insert(schema.platformSources)
    .values({ workspaceId: null as any, domain: norm, reason: reason || null, autoDetected, companyCount: companyCount ?? null })
    .onConflictDoNothing({ target: schema.platformSources.domain })
    .returning();
  if (source) return source;
  // Already exists — return the existing row.
  const [existing] = await db.select().from(schema.platformSources).where(eq(schema.platformSources.domain, norm));
  return existing;
}

export async function updatePlatformSource(id: number, updates: { domain?: string; reason?: string | null; isActive?: boolean }) {
  await db.update(schema.platformSources).set(updates as any).where(eq(schema.platformSources.id, id));
}

export async function deletePlatformSource(id: number) {
  await db.delete(schema.platformSources).where(eq(schema.platformSources.id, id));
}

/**
 * Delete-and-suppress: instead of removing the row, mark it suppressed and
 * inactive so it (a) stops force-verifying immediately and (b) will NOT be
 * re-added by the >=3-companies auto-detection even if it keeps qualifying.
 * If the row no longer exists (was hard-deleted), insert a suppressed tombstone
 * keyed on the domain so future auto-detect runs still skip it.
 */
export async function suppressPlatformSource(id: number) {
  const [row] = await db.select().from(schema.platformSources).where(eq(schema.platformSources.id, id));
  if (row) {
    await db.update(schema.platformSources)
      .set({ suppressed: true, isActive: false })
      .where(eq(schema.platformSources.id, id));
    return row.domain;
  }
  return null;
}

/** Suppress by domain (used when re-adding a tombstone for a hard-deleted row). */
export async function suppressPlatformDomain(domain: string) {
  const norm = (domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!norm) throw new Error("Invalid domain");
  const [existing] = await db.select().from(schema.platformSources).where(eq(schema.platformSources.domain, norm));
  if (existing) {
    await db.update(schema.platformSources).set({ suppressed: true, isActive: false }).where(eq(schema.platformSources.domain, norm));
  } else {
    await db.insert(schema.platformSources)
      .values({ workspaceId: null as any, domain: norm, reason: "Suppressed: will not auto-re-add", autoDetected: true, suppressed: true, isActive: false })
      .onConflictDoNothing({ target: schema.platformSources.domain });
  }
  return norm;
}

/** Lift suppression so a domain can be auto-detected / re-activated again. */
export async function unsuppressPlatformSource(id: number) {
  await db.update(schema.platformSources).set({ suppressed: false }).where(eq(schema.platformSources.id, id));
}

// ─── Domain Policies (Workspace-Scoped, framework-agnostic) ───────────────────
// Human-in-the-loop provenance overrides. See shared/schema.ts `domainPolicies`.

export type DomainPolicyDecision = "primary" | "third_party";

/** Raw policy rows for a workspace. */
export async function getDomainPolicies(workspaceId: number) {
  return db.select().from(schema.domainPolicies)
    .where(eq(schema.domainPolicies.workspaceId, workspaceId))
    .orderBy(desc(schema.domainPolicies.decidedAt));
}

/**
 * Policy map for the pipeline/classifier, keyed by registrable domain (eTLD+1,
 * lowercase). Only entries actually present are included; the classifier treats
 * an absent key as the third_party default.
 */
export async function getDomainPolicyMap(
  workspaceId: number,
): Promise<Map<string, { decision: DomainPolicyDecision; scope: string }>> {
  const rows = await db.select().from(schema.domainPolicies)
    .where(eq(schema.domainPolicies.workspaceId, workspaceId));
  const map = new Map<string, { decision: DomainPolicyDecision; scope: string }>();
  for (const r of rows) {
    const key = (r.registrableDomain || "").toLowerCase().trim();
    if (!key) continue;
    map.set(key, { decision: (r.decision as DomainPolicyDecision), scope: r.scope || "issuer_if_identity" });
  }
  return map;
}

/**
 * Upsert a decision for a (workspace, registrable domain). Normalises the
 * domain to eTLD+1 lowercase. `scope` is always 'issuer_if_identity' — the
 * column exists for forward-compat only; 'always_primary' is never written.
 */
export async function upsertDomainPolicy(
  workspaceId: number,
  registrableDomain: string,
  decision: DomainPolicyDecision,
  note?: string | null,
  decidedBy?: string | null,
) {
  const norm = registrableDomainOf(registrableDomain) || (registrableDomain || "").toLowerCase().trim();
  if (!norm) throw new Error("Invalid domain");
  if (decision !== "primary" && decision !== "third_party") {
    throw new Error("Invalid decision");
  }
  const [row] = await db.insert(schema.domainPolicies)
    .values({
      workspaceId,
      registrableDomain: norm,
      decision,
      scope: "issuer_if_identity",
      note: note ?? null,
      decidedBy: decidedBy ?? null,
      decidedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [schema.domainPolicies.workspaceId, schema.domainPolicies.registrableDomain],
      set: {
        decision,
        scope: "issuer_if_identity",
        note: note ?? null,
        decidedBy: decidedBy ?? null,
        decidedAt: new Date(),
      },
    })
    .returning();
  return row;
}

export interface DomainPolicyCandidate {
  registrableDomain: string;
  docCount: number;
  companyCount: number;
  exampleUrls: string[];
  suggestedBucket: SuggestedBucket;
  currentDecision: DomainPolicyDecision;
  /**
   * True when this registrable domain is the registered own-domain (or a
   * related/manual related domain) of SOME company in the workspace. Such a
   * domain is already first_party for its owner; it only appears in this
   * third_party review list because OTHER companies cross-reference it. These
   * are usually red herrings — approving them as "primary" would wrongly treat
   * another issuer's own site as a primary source for everyone who cites it.
   */
  isCompanyOwnedDomain: boolean;
}

/**
 * Aggregate the third_party document corpus by registrable domain for the
 * Source Domains review page. Host extraction + per-host aggregation happens in
 * SQL (bounded by the number of distinct hosts); registrable-domain folding and
 * bucket classification happen in JS (reusing the same eTLD+1 helper and the
 * classifier's regulator/IR-platform matching). Sorted by docCount desc.
 */
export async function getDomainPolicyCandidates(
  workspaceId: number,
  limit = 200,
): Promise<{ candidates: DomainPolicyCandidate[]; total: number }> {
  const res: any = await db.execute(sql`
    SELECT host,
           COUNT(*)::int AS doc_count,
           array_agg(DISTINCT company_id) AS company_ids,
           (array_agg(url ORDER BY url))[1:3] AS example_urls
    FROM (
      SELECT d.company_id,
             d.url,
             lower(regexp_replace(substring(d.url from '^https?://([^/:?#]+)'), '^www\\.', '')) AS host
      FROM documents d
      JOIN companies c ON c.id = d.company_id
      WHERE c.workspace_id = ${workspaceId} AND d.source_type = 'third_party'
    ) sub
    WHERE host IS NOT NULL AND host <> ''
    GROUP BY host
  `);
  const hostRows = (res.rows as any[]) || [];

  // Fold hosts into their registrable domain (eTLD+1).
  const byDomain = new Map<string, { docCount: number; companies: Set<number>; examples: string[] }>();
  for (const r of hostRows) {
    const reg = registrableDomainOf(String(r.host || ""));
    if (!reg) continue;
    let agg = byDomain.get(reg);
    if (!agg) { agg = { docCount: 0, companies: new Set<number>(), examples: [] }; byDomain.set(reg, agg); }
    agg.docCount += Number(r.doc_count || 0);
    for (const cid of (r.company_ids || [])) { if (cid != null) agg.companies.add(Number(cid)); }
    for (const u of (r.example_urls || [])) { if (u && agg.examples.length < 3) agg.examples.push(String(u)); }
  }

  // Current decisions (absent => 'third_party' default).
  const policyMap = await getDomainPolicyMap(workspaceId);

  // Build the set of registrable domains that are the OWN domain (or a
  // related / manual-related domain) of some company in this workspace. A
  // candidate whose registrable domain is in this set is already first_party
  // for its owner and is flagged as such in the UI.
  const ownedDomains = await getWorkspaceOwnedRegistrableDomains(workspaceId);

  const all: DomainPolicyCandidate[] = [...byDomain.entries()].map(([registrableDomain, agg]) => ({
    registrableDomain,
    docCount: agg.docCount,
    companyCount: agg.companies.size,
    exampleUrls: agg.examples,
    suggestedBucket: classifySuggestedBucket(registrableDomain),
    currentDecision: (policyMap.get(registrableDomain)?.decision ?? "third_party") as DomainPolicyDecision,
    isCompanyOwnedDomain: ownedDomains.has(registrableDomain),
  }));
  // Primary sort by doc volume (most-cited first); company-owned domains are
  // red herrings so they are pushed below non-owned domains of equal priority.
  all.sort((a, b) => {
    if (a.isCompanyOwnedDomain !== b.isCompanyOwnedDomain) return a.isCompanyOwnedDomain ? 1 : -1;
    return b.docCount - a.docCount;
  });
  return { candidates: all.slice(0, Math.max(0, limit)), total: all.length };
}

/**
 * Returns the set of registrable domains (eTLD+1) owned by companies in the
 * workspace — folded from each company's `domain`, `related_domains`, and
 * `related_domains_manual`. Used to flag Source-Domain candidates that are a
 * company's own site (already first_party for that owner).
 */
export async function getWorkspaceOwnedRegistrableDomains(workspaceId: number): Promise<Set<string>> {
  const res: any = await db.execute(sql`
    SELECT domain, related_domains, related_domains_manual
    FROM companies
    WHERE workspace_id = ${workspaceId}
  `);
  const owned = new Set<string>();
  const add = (v: unknown) => {
    if (!v) return;
    const reg = registrableDomainOf(String(v));
    if (reg) owned.add(reg);
  };
  for (const r of ((res.rows as any[]) || [])) {
    add(r.domain);
    for (const key of ["related_domains", "related_domains_manual"]) {
      const raw = r[key];
      if (Array.isArray(raw)) { for (const d of raw) add(d); }
      else if (typeof raw === "string" && raw.trim().startsWith("[")) {
        try { const arr = JSON.parse(raw); if (Array.isArray(arr)) for (const d of arr) add(d); } catch { /* ignore */ }
      }
    }
  }
  return owned;
}

export interface AffectedCompany {
  companyId: number;
  name: string;
  sector: string | null;
  country: string | null;
  affectedDocCount: number;
  totalScore: number | null;
  lastAnalyzedAt: string | null;
  policyDecidedAt: string | null;
  pendingReRun: boolean;
}

/**
 * Companies with >=1 third_party doc whose registrable domain has a 'primary'
 * policy. Computed from LIVE data (does not rely on source_type having been
 * flipped yet). `pendingReRun` is true when the company's last analysis predates
 * the newest matching policy decision (so a scoreOnly re-run would pick it up).
 */
export async function getAffectedCompanies(workspaceId: number): Promise<AffectedCompany[]> {
  // Primary-policy registrable domains for this workspace.
  const policyRows = await db.select().from(schema.domainPolicies)
    .where(and(eq(schema.domainPolicies.workspaceId, workspaceId), eq(schema.domainPolicies.decision, "primary")));
  if (policyRows.length === 0) return [];
  const primaryDecidedAt = new Map<string, number>();
  for (const r of policyRows) {
    const key = (r.registrableDomain || "").toLowerCase().trim();
    if (!key) continue;
    const t = r.decidedAt ? new Date(r.decidedAt as any).getTime() : 0;
    primaryDecidedAt.set(key, Math.max(primaryDecidedAt.get(key) ?? 0, t));
  }
  const primarySet = new Set(primaryDecidedAt.keys());

  // Per (company, host) third_party doc counts — host extracted in SQL.
  const res: any = await db.execute(sql`
    SELECT company_id, host, COUNT(*)::int AS doc_count
    FROM (
      SELECT d.company_id,
             lower(regexp_replace(substring(d.url from '^https?://([^/:?#]+)'), '^www\\.', '')) AS host
      FROM documents d
      JOIN companies c ON c.id = d.company_id
      WHERE c.workspace_id = ${workspaceId} AND d.source_type = 'third_party'
    ) sub
    WHERE host IS NOT NULL AND host <> ''
    GROUP BY company_id, host
  `);
  const rows = (res.rows as any[]) || [];

  // Fold to per-company affected doc counts + the newest matching policy decided_at.
  const perCompany = new Map<number, { affected: number; newestPolicyAt: number }>();
  for (const r of rows) {
    const reg = registrableDomainOf(String(r.host || ""));
    if (!reg || !primarySet.has(reg)) continue;
    const cid = Number(r.company_id);
    let agg = perCompany.get(cid);
    if (!agg) { agg = { affected: 0, newestPolicyAt: 0 }; perCompany.set(cid, agg); }
    agg.affected += Number(r.doc_count || 0);
    agg.newestPolicyAt = Math.max(agg.newestPolicyAt, primaryDecidedAt.get(reg) ?? 0);
  }
  if (perCompany.size === 0) return [];

  const companyIds = [...perCompany.keys()];

  // Company metadata.
  const companyRows = await db.select().from(schema.companies)
    .where(and(eq(schema.companies.workspaceId, workspaceId), inArray(schema.companies.id, companyIds)));
  const companyById = new Map(companyRows.map(c => [c.id, c]));

  // Last analysis time per company = max measure_scores.created_at.
  const scoreRes: any = await db.execute(sql`
    SELECT company_id, MAX(created_at) AS last_scored
    FROM measure_scores
    WHERE company_id = ANY(${companyIds})
    GROUP BY company_id
  `);
  const lastScored = new Map<number, number>();
  for (const r of (scoreRes.rows as any[]) || []) {
    lastScored.set(Number(r.company_id), r.last_scored ? new Date(r.last_scored).getTime() : 0);
  }

  const out: AffectedCompany[] = [];
  for (const [cid, agg] of perCompany.entries()) {
    const c = companyById.get(cid);
    if (!c) continue; // company removed; skip
    const lastAt = lastScored.get(cid) ?? 0;
    const pendingReRun = lastAt < agg.newestPolicyAt; // analysis older than the policy decision
    out.push({
      companyId: cid,
      name: c.name,
      sector: c.sector ?? null,
      country: c.country ?? null,
      affectedDocCount: agg.affected,
      totalScore: c.totalScore ?? null,
      lastAnalyzedAt: lastAt ? new Date(lastAt).toISOString() : null,
      policyDecidedAt: agg.newestPolicyAt ? new Date(agg.newestPolicyAt).toISOString() : null,
      pendingReRun,
    });
  }
  // Pending re-runs first, then by affected doc count desc.
  out.sort((a, b) => (Number(b.pendingReRun) - Number(a.pendingReRun)) || (b.affectedDocCount - a.affectedDocCount));
  return out;
}

/**
 * AUTO-ENFORCE the >=3-companies rule. Scans the documents table for the
 * registrable domain of every accepted/fetched URL, counts how many DISTINCT
 * companies each domain appears on, and upserts any domain meeting the
 * threshold as an auto-detected platform source. Returns the list of domains
 * added/updated. Idempotent.
 */
export async function detectAndUpsertPlatformSources(minCompanies = 3): Promise<{ domain: string; companyCount: number; added: boolean }[]> {
  // Compute registrable-ish domain (last two labels, or three for known
  // two-part TLDs) from each document URL, then count distinct companies.
  const rows: any[] = (await db.execute(sql`
    WITH hosts AS (
      SELECT
        d.company_id AS company_id,
        lower(
          regexp_replace(
            regexp_replace(split_part(split_part(d.url, '://', 2), '/', 1), '^www\\.', ''),
            ':\\d+$', ''
          )
        ) AS host
      FROM documents d
      WHERE d.url ~ '://'
    ),
    regdom AS (
      SELECT
        company_id,
        CASE
          WHEN host ~ '\\.(co|com|org|net|gov|edu|ac)\\.[a-z]{2}$'
            THEN (regexp_match(host, '([^.]+\\.[^.]+\\.[a-z]{2})$'))[1]
          ELSE (regexp_match(host, '([^.]+\\.[^.]+)$'))[1]
        END AS domain
      FROM hosts
      WHERE host IS NOT NULL AND host <> ''
    )
    SELECT domain, COUNT(DISTINCT company_id)::int AS company_count
    FROM regdom
    WHERE domain IS NOT NULL
    GROUP BY domain
    HAVING COUNT(DISTINCT company_id) >= ${minCompanies}
    ORDER BY company_count DESC
  `)).rows as any[];

  const results: { domain: string; companyCount: number; added: boolean }[] = [];
  for (const r of rows) {
    const domain = (r.domain || "").toLowerCase();
    const companyCount = parseInt(r.company_count, 10) || 0;
    if (!domain) continue;
    // Upsert: insert if new, otherwise refresh company_count for existing rows.
    const [inserted] = await db
      .insert(schema.platformSources)
      .values({ workspaceId: null as any, domain, reason: `Auto-detected: appears across ${companyCount} companies`, autoDetected: true, companyCount })
      .onConflictDoNothing({ target: schema.platformSources.domain })
      .returning();
    if (inserted) {
      results.push({ domain, companyCount, added: true });
    } else {
      // Keep company_count fresh on existing auto-detected rows, but NEVER
      // touch suppressed rows (they were deliberately removed and must not be
      // re-activated or re-counted into the active set).
      await db.update(schema.platformSources)
        .set({ companyCount })
        .where(and(
          eq(schema.platformSources.domain, domain),
          eq(schema.platformSources.autoDetected, true),
          eq(schema.platformSources.suppressed, false),
        ));
      results.push({ domain, companyCount, added: false });
    }
  }
  return results;
}

// ─── Workspace Settings ─────────────────────────────────────────────────────

export async function getSettings(workspaceId: number): Promise<Record<string, string>> {
  const rows = await db.select().from(schema.workspaceSettings).where(eq(schema.workspaceSettings.workspaceId, workspaceId));
  const settings: Record<string, string> = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  return settings;
}

export async function setSetting(workspaceId: number, key: string, value: string) {
  await db
    .insert(schema.workspaceSettings)
    .values({ workspaceId, key, value })
    .onConflictDoUpdate({
      target: [schema.workspaceSettings.workspaceId, schema.workspaceSettings.key],
      set: { value },
    });
}

// ─── System Alerts (cross-process; e.g. API credit exhaustion) ───────────────

export interface SystemAlert {
  id: number;
  kind: string;
  provider: string | null;
  message: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Raise (or refresh) an active alert of a given kind. Idempotent: if an active
 * alert of the same kind already exists, its message/provider/updated_at are
 * refreshed rather than inserting a duplicate.
 */
export async function setSystemAlert(opts: { kind: string; provider?: string; message: string; active?: boolean }): Promise<void> {
  const { kind, provider = null, message } = opts;
  const existing = await db.execute(sql`
    SELECT id FROM system_alerts WHERE kind = ${kind} AND active = TRUE ORDER BY id DESC LIMIT 1
  `);
  if (existing.rows.length > 0) {
    const id = (existing.rows[0] as any).id;
    await db.execute(sql`
      UPDATE system_alerts SET message = ${message}, provider = ${provider}, updated_at = NOW() WHERE id = ${id}
    `);
  } else {
    await db.execute(sql`
      INSERT INTO system_alerts (kind, provider, message, active) VALUES (${kind}, ${provider}, ${message}, TRUE)
    `);
  }
}

/** Clear (deactivate) active alerts of a kind, optionally scoped to a provider. */
export async function clearSystemAlert(kind: string, provider?: string): Promise<void> {
  if (provider) {
    await db.execute(sql`
      UPDATE system_alerts SET active = FALSE, updated_at = NOW() WHERE kind = ${kind} AND active = TRUE AND (provider = ${provider} OR provider IS NULL)
    `);
  } else {
    await db.execute(sql`
      UPDATE system_alerts SET active = FALSE, updated_at = NOW() WHERE kind = ${kind} AND active = TRUE
    `);
  }
}

/** Return the most recent active alert of a kind, or null. */
export async function getActiveSystemAlert(kind: string): Promise<SystemAlert | null> {
  const r = await db.execute(sql`
    SELECT id, kind, provider, message, active, created_at, updated_at
    FROM system_alerts WHERE kind = ${kind} AND active = TRUE ORDER BY id DESC LIMIT 1
  `);
  return (r.rows[0] as any) || null;
}

/** Return all active alerts (any kind). */
export async function getActiveSystemAlerts(): Promise<SystemAlert[]> {
  const r = await db.execute(sql`
    SELECT id, kind, provider, message, active, created_at, updated_at
    FROM system_alerts WHERE active = TRUE ORDER BY id DESC
  `);
  return r.rows as any[];
}

// ─── Processing Errors ──────────────────────────────────────────────────────

export async function logProcessingError(data: { workspaceId?: number; companyId?: number; companyName?: string; stage?: string; error?: string }) {
  await db.insert(schema.processingErrors).values(data);
}

// ─── Analysis Results ───────────────────────────────────────────────────────

// Per-company snapshot storage.
//
// A large batch snapshot (e.g. 1,700+ companies, each carrying decisionTrace,
// quotes and evidenceSummary per measure) exceeds BOTH the Postgres jsonb hard
// limit (~256MB) and V8's max single-string length (~512MB) when stored as one
// giant results_data jsonb value. To avoid that, we store:
//   • results_data (jsonb)  -> only a SLIM per-company summary (a few KB each),
//     exactly the light fields the SQL summary projections read directly.
//   • analysis_result_companies -> one gzipped row per company holding the FULL
//     per-company object, so nothing is ever serialised as one giant value/string.
// Readers rehydrate the full array from the detail rows. Legacy snapshots (no
// detail rows) keep the full array in results_data and work unchanged.

// Build the slim per-company summary stored in results_data jsonb. MUST include
// every key the SQL summary projections read via jsonb_array_elements
// (server/routes/api.ts and server/index.ts). Values are copied verbatim so the
// projections produce the SAME output as when the full object lived in jsonb.
function buildSlimCompanySummary(company: any): any {
  return {
    companyId: company?.companyId ?? company?.company_id,
    companyName: company?.companyName,
    isin: company?.isin,
    sector: company?.sector,
    country: company?.country,
    totalScore: company?.totalScore,
    measuresMetCount: company?.measuresMetCount,
    measuresTotalCount: company?.measuresTotalCount,
    coverageLevel: company?.coverageLevel,
    corpusValidityWarning: company?.corpusValidityWarning,
    hasRequiredDataDoc: company?.hasRequiredDataDoc,
    corpusHash: company?.corpusHash,
    researchStatus: company?.researchStatus,
  };
}

// Delete any existing detail rows for this result and (re)write one gzipped row
// per company, in batches, within the provided transaction. Never serialises the
// whole array; each company is gzipped individually.
async function writeAnalysisResultCompanies(tx: any, resultId: number, companies: any[]): Promise<void> {
  await tx.execute(sql`DELETE FROM analysis_result_companies WHERE result_id = ${resultId}`);
  const BATCH = 100;
  for (let i = 0; i < companies.length; i += BATCH) {
    const chunk = companies.slice(i, i + BATCH);
    const tuples = chunk.map((company, j) => {
      const seq = i + j;
      const rawId = company?.companyId ?? company?.company_id;
      const companyId = Number.isFinite(Number(rawId)) ? Number(rawId) : null;
      const gz = gzipSync(Buffer.from(JSON.stringify(company)));
      return sql`(${resultId}, ${companyId}, ${seq}, ${gz})`;
    });
    await tx.execute(sql`INSERT INTO analysis_result_companies (result_id, company_id, seq, detail_gz) VALUES ${sql.join(tuples, sql`, `)}`);
  }
}

// Rehydrate the full per-company results array from the gzipped detail rows,
// ordered by seq. Returns null when no detail rows exist (legacy snapshot), so
// callers can fall back to the full array stored in the results_data column.
export async function rehydrateAnalysisResultsData(resultId: number): Promise<any[] | null> {
  const res: any = await db.execute(sql`SELECT detail_gz FROM analysis_result_companies WHERE result_id = ${resultId} ORDER BY seq ASC`);
  const rows = (res?.rows ?? res) as any[];
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: any[] = [];
  for (const row of rows) {
    const buf = row.detail_gz as Buffer;
    out.push(JSON.parse(gunzipSync(buf).toString("utf8")));
  }
  return out;
}

export async function getAnalysisResultByRunKey(runKey: string, workspaceId: number) {
  const [row] = await db.select().from(schema.analysisResults)
    .where(and(eq(schema.analysisResults.workspaceId, workspaceId), eq(schema.analysisResults.runKey, runKey)))
    .limit(1);
  return row || null;
}

export async function saveAnalysisResults(data: {
  workspaceId: number;
  batchId: number;
  runId?: number | null;
  runKey?: string | null;
  deploymentFingerprint?: DeploymentFingerprint | null;
  frameworkId: number;
  frameworkName: string;
  listName?: string;
  resultsData: any;
  companiesCount: number;
  averageScore?: number;
  shareToken?: string;
  acceptanceState?: string;
  acceptedAt?: Date | null;
  rejectionReason?: string | null;
}): Promise<{ id: number; batchId: number; companiesCount: number; acceptanceState: string; [key: string]: any } | null> {
  // Validate: reject empty/missing snapshot data
  if (!data.resultsData || (Array.isArray(data.resultsData) && data.resultsData.length === 0)) {
    console.error(`[saveAnalysisResults] Rejecting empty snapshot for batch ${data.batchId}, runKey ${data.runKey}`);
    return null;
  }
  if (data.companiesCount <= 0) {
    console.error(`[saveAnalysisResults] Rejecting zero-company snapshot for batch ${data.batchId}, runKey ${data.runKey}`);
    return null;
  }

  // Per-company snapshot storage: store only a SLIM per-company summary in the
  // results_data jsonb column, and the FULL per-company objects as individually
  // gzipped rows in analysis_result_companies. Nothing is ever serialised as one
  // giant jsonb value or one giant JS string. `fullCompanies` is the full array
  // passed in; `slimSummary` is what goes into results_data.
  const fullCompanies: any[] = Array.isArray(data.resultsData) ? data.resultsData : [];
  const slimSummary = fullCompanies.map(buildSlimCompanySummary);

  if (data.runKey) {
    const existing = await getAnalysisResultByRunKey(data.runKey, data.workspaceId);
    if (existing) {
      // Durable upsert: if the existing row points to a DIFFERENT batch or has
      // fewer companies (stale/partial from a prior attempt), UPDATE it with the
      // new complete data. The runKey uniquely identifies the logical run — a newer
      // batch with the same runKey is a retry of the same logical analysis.
      // Never downgrade: only update if new data is at least as complete.
      // Never overwrite an accepted snapshot.
      const existingBatchMatches = existing.batchId === data.batchId;
      const existingIsAccepted = existing.acceptanceState === "accepted";
      const existingIsIncomplete = (existing.companiesCount || 0) < data.companiesCount;

      if (existingIsAccepted && existingBatchMatches) {
        // True idempotent: same batch, already accepted — return as-is
        return existing;
      }
      if (!existingBatchMatches || existingIsIncomplete) {
        // Stale or incomplete row from prior batch attempt — update with new data
        if (existingIsAccepted) {
          // Edge case: accepted row from a different batch — do not overwrite
          console.warn(`[saveAnalysisResults] Existing accepted row (batch ${existing.batchId}) differs from new batch ${data.batchId} — skipping update`);
          return existing;
        }
        console.log(`[saveAnalysisResults] Updating stale snapshot: existing batch=${existing.batchId} companies=${existing.companiesCount} -> new batch=${data.batchId} companies=${data.companiesCount}`);
        // Atomic: update the parent row (slim summary) + rewrite the per-company
        // detail rows (DELETE existing, then re-insert) in one transaction.
        const updated = await db.transaction(async (tx) => {
          const [row] = await tx.update(schema.analysisResults).set({
            batchId: data.batchId,
            runId: data.runId ?? null,
            frameworkId: data.frameworkId,
            frameworkName: data.frameworkName,
            listName: data.listName ?? null,
            resultsData: slimSummary,
            companiesCount: data.companiesCount,
            averageScore: data.averageScore ?? null,
            deploymentFingerprint: data.deploymentFingerprint ?? null,
            acceptanceState: data.acceptanceState ?? "pending",
            acceptedAt: data.acceptedAt ?? null,
            rejectionReason: data.rejectionReason ?? null,
          }).where(eq(schema.analysisResults.id, existing.id)).returning();
          if (row) await writeAnalysisResultCompanies(tx, row.id, fullCompanies);
          return row;
        });
        if (!updated) return null;
        // Return the full array to callers (return shape identical to before).
        (updated as any).resultsData = data.resultsData;
        return updated;
      }
      // Same batch, same or more companies, not accepted — true idempotent
      return existing;
    }
  }
  try {
    // Atomic: insert the parent row (slim summary) + the per-company detail rows
    // in one transaction.
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.insert(schema.analysisResults).values({
        ...data,
        resultsData: slimSummary,
        runId: data.runId ?? null,
        runKey: data.runKey ?? null,
        deploymentFingerprint: data.deploymentFingerprint ?? null,
        acceptanceState: data.acceptanceState ?? "pending",
        acceptedAt: data.acceptedAt ?? null,
        rejectionReason: data.rejectionReason ?? null,
        immutableSnapshot: true,
      }).returning();
      if (row) await writeAnalysisResultCompanies(tx, row.id, fullCompanies);
      return row;
    });
    if (result) (result as any).resultsData = data.resultsData;
    return result;
  } catch (error: any) {
    if (error?.code !== "23505" || !data.runKey) throw error;
    // Race condition: another process inserted first — retry the upsert logic
    const raced = await getAnalysisResultByRunKey(data.runKey, data.workspaceId);
    if (raced && raced.batchId !== data.batchId && raced.acceptanceState !== "accepted") {
      const updated = await db.transaction(async (tx) => {
        const [row] = await tx.update(schema.analysisResults).set({
          batchId: data.batchId,
          runId: data.runId ?? null,
          frameworkId: data.frameworkId,
          frameworkName: data.frameworkName,
          listName: data.listName ?? null,
          resultsData: slimSummary,
          companiesCount: data.companiesCount,
          averageScore: data.averageScore ?? null,
          deploymentFingerprint: data.deploymentFingerprint ?? null,
          acceptanceState: data.acceptanceState ?? "pending",
          acceptedAt: data.acceptedAt ?? null,
          rejectionReason: data.rejectionReason ?? null,
        }).where(eq(schema.analysisResults.id, raced.id)).returning();
        if (row) await writeAnalysisResultCompanies(tx, row.id, fullCompanies);
        return row;
      });
      if (!updated) return null;
      (updated as any).resultsData = data.resultsData;
      return updated;
    }
    return raced;
  }
}

// Display/export visibility predicate for Results snapshots.
//
// When `visibleOnly` is requested, a snapshot is eligible to be shown (and so to
// be picked as the "latest" for its framework by the Results page / exports) only
// when ALL hold:
//   (a) its own acceptance_state is NOT 'rejected', AND
//   (b) its own acceptance_state is NOT 'recovered' (admin-recovered-from-terminal
//       snapshots are kept distinguishable and are NOT surfaced as if genuinely
//       completed — see the recover-results endpoint), AND
//   (c) it is either not tied to any batch (batch_id IS NULL) OR belongs to a
//       batch_runs row whose status = 'completed'.
// This excludes snapshots written for a batch that never legitimately completed —
// e.g. a CANCELLED batch whose snapshot was later rebuilt via the admin
// recover-results path (the INSERT path does not check batch_runs.status, so such
// rows do land in analysis_results; see batch 2270 → results 864/869).
//
// NULL batch_id semantics: a row with batch_id IS NULL is NOT tied to any batch,
// so it cannot be "a snapshot of a non-completed batch" — the exact thing this
// filter removes. It is therefore kept VISIBLE (legacy / manually-created
// snapshots must not silently vanish). NOTE: a plain `inArray(batch_id, …)`
// compiles to `batch_id IN (…)`, and SQL evaluates `NULL IN (…)` as UNKNOWN →
// the row is dropped. We add an explicit `batch_id IS NULL` disjunct so such
// rows survive. (Current prod has 0 NULL-batch_id rows and the column is NOT
// NULL, so this is a latent-correctness / defensive guard, not a live row-count
// change — but it keeps the predicate correct for legacy/other environments and
// any future nullable state.)
//
// The filter is OPT-IN (default off) so it changes ONLY the display/export
// selection. Internal callers (worker.ts saveBatchSnapshot idempotency check,
// index.ts snapshot self-heal) must still see ALL rows — including cancelled-batch
// rows — or their "does a snapshot already exist for this batch?" guard would
// mis-fire and re-insert duplicates. Backward-compatible: with visibleOnly=false
// the WHERE is exactly the original workspace filter.
function visibleAnalysisResultsWhere(workspaceId: number, visibleOnly: boolean) {
  const base = eq(schema.analysisResults.workspaceId, workspaceId);
  if (!visibleOnly) return base;
  return and(
    base,
    // Hide operator/QA-rejected AND admin-recovered-from-terminal snapshots.
    notInArray(schema.analysisResults.acceptanceState, ["rejected", "recovered"]),
    // Keep NULL-batch_id rows (not tied to any batch) visible; otherwise require a
    // completed batch. `NULL IN (…)` is UNKNOWN in SQL, so the explicit isNull
    // disjunct is required or NULL-batch rows would be wrongly dropped.
    or(
      isNull(schema.analysisResults.batchId),
      inArray(
        schema.analysisResults.batchId,
        db.select({ id: schema.batchRuns.id }).from(schema.batchRuns).where(eq(schema.batchRuns.status, "completed")),
      ),
      // Canonical per-company rule (lib/results-visibility.ts companyResultCounts):
      // batch contains ≥1 company whose OWN analysis job completed — admits a
      // CANCELLED/terminal batch that still produced valid company results, which
      // then stays VISIBLE and is flagged PARTIAL via getAnalysisResultsMeta.
      inArray(
        schema.analysisResults.batchId,
        db.selectDistinct({ id: schema.analysisJobs.batchId }).from(schema.analysisJobs).where(eq(schema.analysisJobs.status, "completed")),
      ),
    ),
  );
}

export async function getAnalysisResults(workspaceId: number, opts: { visibleOnly?: boolean } = {}) {
  return db.select().from(schema.analysisResults).where(visibleAnalysisResultsWhere(workspaceId, opts.visibleOnly ?? false)).orderBy(desc(schema.analysisResults.createdAt));
}

// Mark the analysis_results snapshot(s) of a given batch as 'recovered' — used by
// the admin recover-results endpoint when it rebuilds the snapshot of a terminal,
// non-completed (e.g. CANCELLED) batch. The marker keeps these rows distinguishable
// from genuinely completed results and (via visibleAnalysisResultsWhere) hidden
// from the default display/export selection. Accepted immutable snapshots are left
// alone so a deliberately accepted result is never silently demoted. Returns the
// number of rows updated.
export async function markAnalysisResultsRecovered(batchId: number, workspaceId: number): Promise<number> {
  // Raw SQL (mirrors the accept/reject update sites) to sidestep the drizzle
  // .set() typing quirk affecting analysis_results in this codebase.
  const r = await db.execute(sql`
    UPDATE analysis_results
       SET acceptance_state = 'recovered'
     WHERE batch_id = ${batchId}
       AND workspace_id = ${workspaceId}
       AND acceptance_state <> 'accepted'
    RETURNING id
  `);
  return (r.rows as any[]).length;
}

// Metadata-only list (excludes the potentially huge results_data JSONB) so the
// Results page loads fast and reliably regardless of how large any single saved
// snapshot is. The full results_data is fetched on demand via getAnalysisResultById.
export async function getAnalysisResultsMeta(workspaceId: number, opts: { visibleOnly?: boolean } = {}) {
  // (#83) Each row additionally carries:
  //   • companyCount    — the ACTUAL number of companies in the snapshot, counted
  //                       from analysis_result_companies (the per-company detail
  //                       rows). Falls back to the stored companiesCount for legacy
  //                       snapshots that have no detail rows. companiesCount is kept.
  //   • failedJobCount  — analysis_jobs with status='failed' for the snapshot's
  //                       batch_id (0 when batch_id IS NULL). Same 'failed' status
  //                       definition as computeProgressSnapshot/getBatchProgress.
  //   • isPartial       — true when the snapshot does NOT cover its full intended
  //                       universe (failed jobs, or completed < intended total),
  //                       even if batch_runs.status='completed'. Such a snapshot
  //                       stays VISIBLE but must not pass as the authoritative
  //                       full-universe result (see lib/results-visibility.ts).
  //   • batchTotalJobs / batchCompletedJobs — the counts behind isPartial.
  //
  // Done with two aggregate subqueries + LEFT JOINs (keyed by result_id and by
  // batch_id), NOT an N+1 per-row query.

  // Per-batch job aggregate (reuses the exact completed/failed status definitions
  // used by computeProgressSnapshot in lib/reliability.ts).
  const jobAgg = db
    .select({
      batchId: schema.analysisJobs.batchId,
      totalJobs: sql<number>`count(*)::int`.as("agg_total_jobs"),
      completedJobs: sql<number>`count(*) filter (where ${schema.analysisJobs.status} = 'completed')::int`.as("agg_completed_jobs"),
      failedJobs: sql<number>`count(*) filter (where ${schema.analysisJobs.status} = 'failed')::int`.as("agg_failed_jobs"),
    })
    .from(schema.analysisJobs)
    .groupBy(schema.analysisJobs.batchId)
    .as("job_agg");

  // Per-snapshot actual company membership (accurate count from detail rows).
  const companyAgg = db
    .select({
      resultId: schema.analysisResultCompanies.resultId,
      companyCount: sql<number>`count(*)::int`.as("agg_company_count"),
    })
    .from(schema.analysisResultCompanies)
    .groupBy(schema.analysisResultCompanies.resultId)
    .as("company_agg");

  const rows = await db
    .select({
      id: schema.analysisResults.id,
      workspaceId: schema.analysisResults.workspaceId,
      batchId: schema.analysisResults.batchId,
      frameworkId: schema.analysisResults.frameworkId,
      frameworkName: schema.analysisResults.frameworkName,
      listName: schema.analysisResults.listName,
      companiesCount: schema.analysisResults.companiesCount,
      averageScore: schema.analysisResults.averageScore,
      shareToken: schema.analysisResults.shareToken,
      createdAt: schema.analysisResults.createdAt,
      arcCompanyCount: companyAgg.companyCount,
      batchTotalJobs: jobAgg.totalJobs,
      batchCompletedJobs: jobAgg.completedJobs,
      batchFailedJobs: jobAgg.failedJobs,
      // Parent batch lifecycle status (running | completed | cancelled). NULL for
      // NULL-batch snapshots. Used by the Results page to label a visible-but-
      // cancelled snapshot; does NOT by itself hide the row (see the canonical rule).
      batchStatus: schema.batchRuns.status,
    })
    .from(schema.analysisResults)
    .leftJoin(companyAgg, eq(companyAgg.resultId, schema.analysisResults.id))
    .leftJoin(jobAgg, eq(jobAgg.batchId, schema.analysisResults.batchId))
    .leftJoin(schema.batchRuns, eq(schema.batchRuns.id, schema.analysisResults.batchId))
    .where(visibleAnalysisResultsWhere(workspaceId, opts.visibleOnly ?? false))
    .orderBy(desc(schema.analysisResults.createdAt));

  return rows.map((r) => {
    // failed-job count is meaningless for a NULL-batch snapshot → 0.
    const failedJobCount = r.batchId == null ? 0 : (r.batchFailedJobs ?? 0);
    const batchTotalJobs = r.batchId == null ? null : (r.batchTotalJobs ?? 0);
    const batchCompletedJobs = r.batchId == null ? null : (r.batchCompletedJobs ?? 0);
    // Prefer the accurate per-snapshot membership count; fall back to the stored
    // companiesCount for legacy snapshots without detail rows.
    const companyCount = (r.arcCompanyCount ?? 0) > 0 ? r.arcCompanyCount : r.companiesCount;
    const isPartial = isPartialBatch({
      batchId: r.batchId,
      failedJobCount,
      completedCompanyCount: batchCompletedJobs,
      totalCompanyCount: batchTotalJobs,
      // A known non-'completed' batch (e.g. cancelled) is never full-universe, so it
      // is flagged PARTIAL even if its job counts happen to look complete.
      batchStatus: r.batchStatus,
    });
    // Drop the internal raw aggregate alias; expose the derived fields.
    const { arcCompanyCount: _arc, batchFailedJobs: _bf, ...rest } = r;
    return { ...rest, companyCount, companiesCount: r.companiesCount, failedJobCount, batchTotalJobs, batchCompletedJobs, isPartial };
  });
}

// Full single result including results_data, fetched on demand (e.g. CSV export).
export async function getAnalysisResultById(id: number, workspaceId: number) {
  const [row] = await db
    .select()
    .from(schema.analysisResults)
    .where(and(eq(schema.analysisResults.id, id), eq(schema.analysisResults.workspaceId, workspaceId)));
  if (!row) return null;
  // Per-company storage: rehydrate the full results array from the gzipped detail
  // rows so callers see the SAME full resultsData they always did. Legacy
  // snapshots (no detail rows) keep the full array already in results_data.
  const rehydrated = await rehydrateAnalysisResultsData(row.id);
  if (rehydrated) (row as any).resultsData = rehydrated;
  return row;
}

export async function deleteAnalysisResult(id: number, workspaceId: number) {
  const [row] = await db.select().from(schema.analysisResults)
    .where(and(eq(schema.analysisResults.id, id), eq(schema.analysisResults.workspaceId, workspaceId))).limit(1);
  if (row?.acceptanceState === "accepted" && row.immutableSnapshot) {
    await recordReliabilityAuditEvent({ workspaceId, runId: row.runId, batchId: row.batchId, artifactId: row.runKey, eventType: "deletion", reason: "deletion refused: accepted snapshot is immutable", metadata: { resultId: id } });
    throw new Error("Accepted reliability snapshots are immutable and cannot be deleted");
  }
  await db.delete(schema.analysisResults).where(and(eq(schema.analysisResults.id, id), eq(schema.analysisResults.workspaceId, workspaceId)));
  if (row) {
    await recordReliabilityAuditEvent({
      workspaceId,
      runId: row.runId,
      batchId: row.batchId,
      artifactId: row.runKey,
      eventType: "deletion",
      reason: "result artifact deleted by user",
      metadata: { resultId: id, immutableSnapshot: row.immutableSnapshot },
    });
  }
}

// Bulk-delete multiple saved results in a single query, scoped to the workspace
// so a user can only ever delete their own results. Returns the count removed.
export async function deleteAnalysisResults(ids: number[], workspaceId: number): Promise<number> {
  const validIds = (ids || []).filter((n) => Number.isFinite(n));
  if (validIds.length === 0) return 0;
  const rows = await db.select({ id: schema.analysisResults.id, runId: schema.analysisResults.runId, batchId: schema.analysisResults.batchId, runKey: schema.analysisResults.runKey, acceptanceState: schema.analysisResults.acceptanceState, immutableSnapshot: schema.analysisResults.immutableSnapshot })
    .from(schema.analysisResults)
    .where(and(inArray(schema.analysisResults.id, validIds), eq(schema.analysisResults.workspaceId, workspaceId)));
  const deletableIds = rows.filter((row) => !(row.acceptanceState === "accepted" && row.immutableSnapshot)).map((row) => row.id);
  const deleted = deletableIds.length > 0
    ? await db.delete(schema.analysisResults)
      .where(and(inArray(schema.analysisResults.id, deletableIds), eq(schema.analysisResults.workspaceId, workspaceId)))
      .returning({ id: schema.analysisResults.id })
    : [];
  for (const row of rows) {
    const immutable = row.acceptanceState === "accepted" && row.immutableSnapshot;
    await recordReliabilityAuditEvent({
      workspaceId,
      runId: row.runId,
      batchId: row.batchId,
      artifactId: row.runKey,
      eventType: "deletion",
      reason: immutable ? "deletion refused: accepted snapshot is immutable" : "result artifact deleted by user",
      metadata: { resultId: row.id, bulk: true, deleted: !immutable },
    });
  }
  return deleted.length;
}

// ─── Durable Gate Reports ───────────────────────────────────────────────────

export async function getAcceptedEvidenceSnapshots(testCycleId: string, workspaceId: number) {
  const result = await db.execute(sql`
    SELECT ar.id, ar.batch_id, ar.run_key, ar.acceptance_state,
           ar.results_data, ar.companies_count, b.total_jobs,
           rr.lifecycle_state, rr.battery_label, rr.deployment_fingerprint
    FROM analysis_results ar
    JOIN reliability_runs rr ON rr.id = ar.run_id
    JOIN batch_runs b ON b.id = ar.batch_id
    WHERE ar.workspace_id = ${workspaceId}
      AND rr.test_cycle_id = ${testCycleId}
      AND ar.acceptance_state = 'accepted'
      AND rr.lifecycle_state = 'accepted'
    ORDER BY ar.run_key ASC, ar.id ASC
  `);
  return (result.rows as any[]).map((row) => ({
    id: Number(row.id),
    batchId: Number(row.batch_id),
    runKey: String(row.run_key || ""),
    lifecycleState: String(row.lifecycle_state || ""),
    acceptanceState: String(row.acceptance_state || ""),
    deploymentFingerprint: row.deployment_fingerprint as DeploymentFingerprint | null,
    totalJobs: Number(row.total_jobs || 0),
    companiesCount: Number(row.companies_count || 0),
    batteryLabel: row.battery_label ? String(row.battery_label) : null,
    resultsData: row.results_data,
  }));
}

export async function getGateReport(testCycleId: string, workspaceId: number) {
  const [report] = await db.select().from(schema.gateReports)
    .where(and(eq(schema.gateReports.workspaceId, workspaceId), eq(schema.gateReports.testCycleId, testCycleId)))
    .limit(1);
  return report || null;
}

export async function saveGateReportIdempotent(data: {
  workspaceId: number;
  testCycleId: string;
  deploymentFingerprint: DeploymentFingerprint;
  sourceRunKeys: string[];
  reportData: unknown;
  reportMarkdown: string;
}) {
  const existing = await getGateReport(data.testCycleId, data.workspaceId);
  if (existing) return existing;
  try {
    const [report] = await db.insert(schema.gateReports).values({
      workspaceId: data.workspaceId,
      testCycleId: data.testCycleId,
      deploymentFingerprint: data.deploymentFingerprint,
      sourceRunKeys: data.sourceRunKeys,
      reportData: data.reportData,
      reportMarkdown: data.reportMarkdown,
      schemaVersion: "1",
    }).returning();
    return report;
  } catch (error: any) {
    if (error?.code !== "23505") throw error;
    return getGateReport(data.testCycleId, data.workspaceId);
  }
}

// ─── Terminology Cache ──────────────────────────────────────────────────────

export async function getCachedTerminology(companyId: number, frameworkId: number) {
  const [cached] = await db
    .select()
    .from(schema.terminologyCache)
    .where(and(eq(schema.terminologyCache.companyId, companyId), eq(schema.terminologyCache.frameworkId, frameworkId)));
  return cached?.terms || null;
}

export async function cacheTerminology(companyId: number, frameworkId: number, terms: any) {
  await db
    .insert(schema.terminologyCache)
    .values({ companyId, frameworkId, terms })
    .onConflictDoUpdate({
      target: [schema.terminologyCache.companyId, schema.terminologyCache.frameworkId],
      set: { terms },
    });
}

// Aliases for terminology-discovery.ts compatibility
export async function getCompanyTerminology(companyId: number, frameworkId: number) {
  const terms = await getCachedTerminology(companyId, frameworkId);
  if (!terms) return null;
  return { terms };
}

export async function upsertCompanyTerminology(data: { companyId: number; frameworkId: number; terms: any; sourceDocCount?: number; status?: string }) {
  return cacheTerminology(data.companyId, data.frameworkId, data.terms);
}

// ─── List Members ───────────────────────────────────────────────────────────
export async function getListById(listId: number, workspaceId: number) {
  const result = await db.execute(sql`
    SELECT * FROM company_lists WHERE id = ${listId} AND workspace_id = ${workspaceId}
  `);
  return result.rows[0] || null;
}

export async function getListMembers(listId: number, workspaceId: number) {
  const result = await db.execute(sql`
    SELECT c.* FROM companies c
    JOIN company_list_members clm ON clm.company_id = c.id
    WHERE clm.list_id = ${listId} AND c.workspace_id = ${workspaceId}
    ORDER BY c.name ASC
  `);
  return result.rows;
}

export async function addListMember(listId: number, companyId: number, workspaceId: number) {
  await db.execute(sql`
    INSERT INTO company_list_members (list_id, company_id)
    VALUES (${listId}, ${companyId})
    ON CONFLICT DO NOTHING
  `);
}

export async function removeListMember(listId: number, companyId: number, workspaceId: number) {
  await db.execute(sql`
    DELETE FROM company_list_members WHERE list_id = ${listId} AND company_id = ${companyId}
  `);
}

export async function deleteList(listId: number, workspaceId: number) {
  // Detach — do NOT delete — the analysis run rows that reference this list via a
  // NULLABLE FK, so the DELETE on company_lists no longer trips
  // batch_runs_list_id_fkey / reliability_runs_list_id_fkey while the run
  // HISTORY is preserved. company_list_members has a NOT NULL list_id, so those
  // rows are still removed outright.
  await db.execute(sql`UPDATE batch_runs SET list_id = NULL WHERE list_id = ${listId}`);
  await db.execute(sql`UPDATE reliability_runs SET list_id = NULL WHERE list_id = ${listId}`);
  await db.execute(sql`DELETE FROM company_list_members WHERE list_id = ${listId}`);
  await db.execute(sql`DELETE FROM company_lists WHERE id = ${listId} AND workspace_id = ${workspaceId}`);
}

// ─── Framework & Measure Deletion ───────────────────────────────────────────
/**
 * Error thrown by deleteFramework when deletion is refused (saved results exist,
 * or the framework is active). The DELETE endpoint maps `.httpStatus` to the
 * response status (409) and surfaces `.message` to the user.
 */
export class FrameworkDeleteBlockedError extends Error {
  httpStatus = 409;
  constructor(message: string) {
    super(message);
    this.name = "FrameworkDeleteBlockedError";
  }
}

/**
 * Delete a framework and all of its dependent OPERATIONAL rows in FK-safe order,
 * inside a transaction. Workspace-scoped and defensive.
 *
 * Refuses (FrameworkDeleteBlockedError → 409) when:
 *   1. the framework has any saved Results-page snapshot (analysis_results); or
 *   2. the framework is the active framework.
 * Saved analysis_results are NEVER deleted here — they are user-facing results on
 * the Results page and must be removed from there first.
 *
 * FK-safe delete order verified against prod information_schema:
 *   batch_runs.reliability_run_id -> reliability_runs (batch_runs is a CHILD of
 *   reliability_runs), and analysis_jobs.batch_id / score_anomalies.batch_id ->
 *   batch_runs. So children of batch_runs (score_anomalies, analysis_jobs) are
 *   deleted first, THEN batch_runs, THEN reliability_runs. (framework_v2_iterations
 *   / framework_v2_truth_findings cascade automatically.)
 */
export async function deleteFramework(frameworkId: number, workspaceId: number) {
  // Framework must belong to this workspace.
  const fwRes = await db.execute(sql`
    SELECT id, name, is_active FROM frameworks
    WHERE id = ${frameworkId} AND workspace_id = ${workspaceId}
    LIMIT 1
  `);
  const fw = fwRes.rows?.[0] as any;
  if (!fw) {
    const err: any = new Error("Framework not found in this workspace.");
    err.httpStatus = 404;
    throw err;
  }
  const name = fw.name || `Framework ${frameworkId}`;

  // 1. Refuse if the framework has saved Results-page snapshots.
  const arRes = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM analysis_results
    WHERE framework_id = ${frameworkId} AND workspace_id = ${workspaceId}
  `);
  const savedCount = Number((arRes.rows?.[0] as any)?.n || 0);
  if (savedCount > 0) {
    throw new FrameworkDeleteBlockedError(
      `Cannot delete "${name}": it has ${savedCount} saved result set(s) on the Results page. Delete those from Results first.`,
    );
  }

  // 2. Refuse to delete the active framework.
  if (fw.is_active === true) {
    throw new FrameworkDeleteBlockedError(
      `Cannot delete "${name}": it is the active framework. Activate another framework first.`,
    );
  }

  // 3. Delete dependent operational rows in FK-safe order, then the framework.
  await db.transaction(async (tx) => {
    // Children of batch_runs must go before batch_runs.
    await tx.execute(sql`DELETE FROM score_anomalies WHERE framework_id = ${frameworkId}`);
    await tx.execute(sql`DELETE FROM terminology_cache WHERE framework_id = ${frameworkId}`);
    await tx.execute(sql`DELETE FROM analysis_jobs WHERE framework_id = ${frameworkId}`);
    await tx.execute(sql`DELETE FROM measure_scores WHERE framework_id = ${frameworkId}`);
    // batch_runs BEFORE reliability_runs (batch_runs.reliability_run_id FK).
    await tx.execute(sql`DELETE FROM batch_runs WHERE framework_id = ${frameworkId}`);
    await tx.execute(sql`DELETE FROM reliability_runs WHERE framework_id = ${frameworkId}`);
    await tx.execute(sql`DELETE FROM framework_measures WHERE framework_id = ${frameworkId}`);
    await tx.execute(sql`DELETE FROM frameworks WHERE id = ${frameworkId} AND workspace_id = ${workspaceId}`);
  });
}

export async function deleteFrameworkMeasure(measureId: number, workspaceId: number) {
  await db.execute(sql`DELETE FROM framework_measures WHERE id = ${measureId}`);
}

// ─── Diagnostics Queries ───────────────────────────────────────────────────
export async function getBatchRuns(workspaceId: number) {
  return db
    .select()
    .from(schema.batchRuns)
    .where(eq(schema.batchRuns.workspaceId, workspaceId))
    .orderBy(desc(schema.batchRuns.startedAt))
    .limit(50);
}

export async function getRecentErrors(workspaceId: number) {
  return db
    .select()
    .from(schema.processingErrors)
    .where(eq(schema.processingErrors.workspaceId, workspaceId))
    .orderBy(desc(schema.processingErrors.createdAt))
    .limit(100);
}

// ─── Company Lookup by Name ────────────────────────────────────────────────
export async function getCompanyByName(name: string, workspaceId: number) {
  const [company] = await db
    .select()
    .from(schema.companies)
    .where(and(eq(schema.companies.workspaceId, workspaceId), eq(schema.companies.name, name)))
    .limit(1);
  return company || null;
}

// ─── Company Lookup by ISIN (normalized) ───────────────────────────────────
// Finding 1 fix: the prior ingest dedup matched only on an exact, case-sensitive
// company NAME, so the same security re-uploaded under a different casing
// ("Citigroup Inc." vs "CITIGROUP INC") was inserted as a brand-new row, creating
// duplicate ISINs with divergent scores. Identity is the ISIN, so we match on the
// normalized ISIN (UPPER(TRIM(isin))) within the workspace. Returns the oldest
// matching row (lowest id) so dedup is stable when historical duplicates exist.
export async function getCompanyByIsin(isin: string, workspaceId: number) {
  const norm = (isin || "").trim().toUpperCase();
  if (!norm) return null;
  const [company] = await db
    .select()
    .from(schema.companies)
    .where(
      and(
        eq(schema.companies.workspaceId, workspaceId),
        sql`upper(trim(${schema.companies.isin})) = ${norm}`
      )
    )
    .orderBy(asc(schema.companies.id))
    .limit(1);
  return company || null;
}

// ─── Framework Editor Operations ───────────────────────────────────────────
export async function updateFramework(frameworkId: number, updates: Partial<{ name: string; topicDescription: string; trustedSourceIds: number[]; searchTemplates: string[]; negativeKeywords: string[]; negativeDomains: string[]; knownDisclosureUrls: string[]; requiredDocTypes: string[]; dataPatterns: string[]; isShared: boolean; legacyQueryTemplates: string[]; multiDocumentQueryTemplates: string[]; authoritativeRegistries: string[]; authoritativeFilingTypes: any[]; scoringExamples: string[]; antiInferenceRules: string[]; documentPriorityUrlPatterns: string[]; completenessReport: any; synonymAdjudications: any[]; synonymGateReport: any; topicSynonyms: string[]; frozenCorpus: any; varianceReport: any; frameworkLineageId: number | null; scoringFlags: Record<string, boolean>; requiredForTracks: string[]; perCompanyDocCap: number | null; recencyWindowYears: number | null; subsidiaryDomains: string[] | Record<string, string[]>; relatedListedCompanies: string[] | Record<string, string[]>; parentEntities: any; subsidiaryEntities: any }>) {
  // Defensive promotion: when an update carries a fresh intake artefact but no
  // explicit top-level hardening fields, promote them from the intake so an
  // update path can't silently null-out the scorer's hardening. No-op for the
  // common case (updates without an intakeArtefact). Non-destructive.
  let toSet: any = updates;
  if ((updates as any)?.intakeArtefact) {
    const { framework: promoted, changed, promoted: fields } = promoteHardeningFields(updates as any);
    if (changed) {
      console.log(`[storage.updateFramework] promoted hardening field(s) from intake: ${fields.join(", ")}`);
      toSet = promoted;
    }
  }
  await db.update(schema.frameworks).set(toSet as any).where(eq(schema.frameworks.id, frameworkId));
}

export async function deleteMeasure(frameworkId: number, measureId: string) {
  await db.execute(sql`
    DELETE FROM framework_measures WHERE framework_id = ${frameworkId} AND measure_id = ${measureId}
  `);
}

export async function createMeasure(data: {
  frameworkId: number;
  measureId: string;
  title: string;
  definition?: string;
  category: string;
  categoryNumber: number;
  displayOrder: number;
  scoringGuidance?: any;
  evidenceKeywords?: string[];
}) {
  const scoringGuidanceStr = typeof data.scoringGuidance === 'object'
    ? JSON.stringify(data.scoringGuidance)
    : data.scoringGuidance || '';
  await db.insert(schema.frameworkMeasures).values({
    frameworkId: data.frameworkId,
    measureId: data.measureId,
    title: data.title,
    definition: data.definition || '',
    category: data.category,
    categoryNumber: data.categoryNumber,
    displayOrder: data.displayOrder,
    scoringGuidance: scoringGuidanceStr,
    evidenceKeywords: data.evidenceKeywords || [],
  });
}

export async function updateMeasure(
  frameworkId: number,
  measureId: string,
  updates: Partial<{ title: string; definition: string; scoringGuidance: any; evidenceKeywords: string[]; category: string; requiredSourceTypes: string[] }>,
) {
  // I76: switched to Drizzle typed update so jsonb (evidenceKeywords,
  // requiredSourceTypes) columns are serialised correctly. The prior manual
  // SQL-raw string interpolation would have coerced an array via String(v),
  // producing broken values for jsonb; that path is now unused via this helper.
  const setObj: any = {};
  if (updates.title !== undefined) setObj.title = updates.title;
  if (updates.definition !== undefined) setObj.definition = updates.definition;
  if (updates.category !== undefined) setObj.category = updates.category;
  if (updates.evidenceKeywords !== undefined) setObj.evidenceKeywords = updates.evidenceKeywords;
  if (updates.requiredSourceTypes !== undefined) setObj.requiredSourceTypes = updates.requiredSourceTypes;
  if (updates.scoringGuidance !== undefined) {
    setObj.scoringGuidance = typeof updates.scoringGuidance === "object"
      ? JSON.stringify(updates.scoringGuidance)
      : updates.scoringGuidance;
  }
  if (Object.keys(setObj).length === 0) return;
  await db
    .update(schema.frameworkMeasures)
    .set(setObj)
    .where(sql`framework_id = ${frameworkId} AND measure_id = ${measureId}`);
}

// ─── Trusted Source Creation (for AI editor) ───────────────────────────────
export async function createTrustedSource(data: { domain: string; description?: string; workspaceId?: number }) {
  const [source] = await db.insert(schema.trustedSources).values({
    workspaceId: data.workspaceId || 0,
    name: data.description || data.domain,
    domain: data.domain,
    description: data.description || null,
  }).returning();
  return source;
}

// ─── Score Anomalies Storage ──────────────────────────────────────────────

export async function getScoreAnomalies(
  workspaceId: number,
  status: string = "pending",
  frameworkId?: number
) {
  const conditions = [
    eq(schema.scoreAnomalies.workspaceId, workspaceId),
    eq(schema.scoreAnomalies.status, status),
  ];
  // Optional framework scope: anomalies carry the framework they were raised
  // under. When the dashboard passes the framework it is viewing, only that
  // framework's anomalies are returned so another framework's pending rows never
  // show up (no reset deletes anomalies, so unscoped they linger forever).
  if (typeof frameworkId === "number" && frameworkId > 0) {
    conditions.push(eq(schema.scoreAnomalies.frameworkId, frameworkId));
  }
  return db
    .select()
    .from(schema.scoreAnomalies)
    .where(and(...conditions))
    .orderBy(sql`abs(${schema.scoreAnomalies.residual}) DESC`);
}

export async function countPendingAnomalies(workspaceId: number): Promise<number> {
  const r = await db.execute(sql`
    SELECT count(*)::int AS cnt FROM score_anomalies
    WHERE workspace_id = ${workspaceId} AND status = 'pending'
  `);
  return Number((r.rows as any[])[0]?.cnt || 0);
}

export async function getAnomalyById(id: number, workspaceId: number) {
  const [row] = await db
    .select()
    .from(schema.scoreAnomalies)
    .where(
      and(
        eq(schema.scoreAnomalies.id, id),
        eq(schema.scoreAnomalies.workspaceId, workspaceId)
      )
    )
    .limit(1);
  return row || null;
}

export async function getAnomaliesByIds(ids: number[], workspaceId: number) {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(schema.scoreAnomalies)
    .where(
      and(
        inArray(schema.scoreAnomalies.id, ids),
        eq(schema.scoreAnomalies.workspaceId, workspaceId)
      )
    );
}

export async function dismissAnomaly(id: number, workspaceId: number) {
  await db
    .update(schema.scoreAnomalies)
    .set({ status: "dismissed", reviewedAt: new Date() })
    .where(
      and(
        eq(schema.scoreAnomalies.id, id),
        eq(schema.scoreAnomalies.workspaceId, workspaceId)
      )
    );
}

export async function markAnomalyReexamined(id: number, workspaceId: number) {
  await db
    .update(schema.scoreAnomalies)
    .set({ status: "re_examined", reviewedAt: new Date() })
    .where(
      and(
        eq(schema.scoreAnomalies.id, id),
        eq(schema.scoreAnomalies.workspaceId, workspaceId)
      )
    );
}

export async function bulkDismissAnomalies(ids: number[], workspaceId: number) {
  if (ids.length === 0) return;
  await db
    .update(schema.scoreAnomalies)
    .set({ status: "dismissed", reviewedAt: new Date() })
    .where(
      and(
        inArray(schema.scoreAnomalies.id, ids),
        eq(schema.scoreAnomalies.workspaceId, workspaceId)
      )
    );
}

export async function bulkMarkAnomaliesReexamined(ids: number[], workspaceId: number) {
  if (ids.length === 0) return;
  await db
    .update(schema.scoreAnomalies)
    .set({ status: "re_examined", reviewedAt: new Date() })
    .where(
      and(
        inArray(schema.scoreAnomalies.id, ids),
        eq(schema.scoreAnomalies.workspaceId, workspaceId)
      )
    );
}

export async function getCompletedCompanyIds(workspaceId: number): Promise<number[]> {
  const rows = await db
    .select({ id: schema.companies.id })
    .from(schema.companies)
    .where(
      and(
        eq(schema.companies.workspaceId, workspaceId),
        eq(schema.companies.analysisStatus, "completed")
      )
    );
  return rows.map(r => r.id);
}

export async function getLatestCompletedBatch(workspaceId: number, frameworkId: number) {
  const [batch] = await db
    .select({ id: schema.batchRuns.id })
    .from(schema.batchRuns)
    .where(
      and(
        eq(schema.batchRuns.workspaceId, workspaceId),
        eq(schema.batchRuns.frameworkId, frameworkId),
        eq(schema.batchRuns.status, "completed")
      )
    )
    .orderBy(desc(schema.batchRuns.completedAt))
    .limit(1);
  return batch || null;
}


// ─── Provider Failure Event Persistence ─────────────────────────────────────
// Durable record of provider failures for auditability and status reporting.
// Writes to the provider_failure_events table created in db.ts.

export interface ProviderFailureEventInput {
  provider: string;
  model: string;
  failureClass: string;
  httpStatus: number | null;
  errorMessage: string;
  jobId: number | null;
  batchId: number | null;
  measureId: string | null;
}

/**
 * Persist a provider failure event to the database. Non-fatal: callers should
 * catch and log errors rather than letting persistence failures block the
 * worker hot path.
 */
export async function recordProviderFailureEvent(event: ProviderFailureEventInput): Promise<void> {
  await db.execute(sql`
    INSERT INTO provider_failure_events (provider, model, failure_class, http_status, error_message, job_id, batch_id, measure_id)
    VALUES (${event.provider}, ${event.model}, ${event.failureClass}, ${event.httpStatus}, ${event.errorMessage}, ${event.jobId}, ${event.batchId}, ${event.measureId})
  `);
}

/**
 * Retrieve recent provider failure events, optionally filtered by provider
 * and/or batch. Returns newest-first, capped at `limit`.
 */
export async function getRecentProviderFailures(opts?: {
  provider?: string;
  batchId?: number;
  limit?: number;
}): Promise<Array<{
  id: number;
  provider: string;
  model: string;
  failureClass: string;
  httpStatus: number | null;
  errorMessage: string;
  jobId: number | null;
  batchId: number | null;
  measureId: string | null;
  createdAt: string;
}>> {
  const limit = opts?.limit ?? 50;
  if (opts?.provider && opts?.batchId) {
    const r = await db.execute(sql`
      SELECT id, provider, model, failure_class, http_status, error_message, job_id, batch_id, measure_id, created_at
      FROM provider_failure_events
      WHERE provider = ${opts.provider} AND batch_id = ${opts.batchId}
      ORDER BY id DESC LIMIT ${limit}
    `);
    return r.rows as any[];
  }
  if (opts?.provider) {
    const r = await db.execute(sql`
      SELECT id, provider, model, failure_class, http_status, error_message, job_id, batch_id, measure_id, created_at
      FROM provider_failure_events
      WHERE provider = ${opts.provider}
      ORDER BY id DESC LIMIT ${limit}
    `);
    return r.rows as any[];
  }
  if (opts?.batchId) {
    const r = await db.execute(sql`
      SELECT id, provider, model, failure_class, http_status, error_message, job_id, batch_id, measure_id, created_at
      FROM provider_failure_events
      WHERE batch_id = ${opts.batchId}
      ORDER BY id DESC LIMIT ${limit}
    `);
    return r.rows as any[];
  }
  const r = await db.execute(sql`
    SELECT id, provider, model, failure_class, http_status, error_message, job_id, batch_id, measure_id, created_at
    FROM provider_failure_events
    ORDER BY id DESC LIMIT ${limit}
  `);
  return r.rows as any[];
}
