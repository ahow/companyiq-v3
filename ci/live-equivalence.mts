#!/usr/bin/env node --import tsx
/**
 * P1.3 — LIVE ScoringProfile equivalence gate (read-only, reusable).
 *
 * Recreates (as a committed, reusable tool) the throwaway `_live_equiv_real.mts`
 * that produced `ci/p1.3-live-equivalence-result.md`. Run it BEFORE switching the
 * live ScoringProfile to prove `v3-current` still reproduces today's production
 * resolution — field-by-field, on VALUE and TYPE — against the REAL production env
 * of every service that LOADS the scoring code, and the REAL workspace_settings
 * rows. On any mismatch it exits non-zero, so it can gate a pre-switch check.
 *
 * It proves loader ↔ registry+env consistency under live inputs. It does NOT prove
 * loader ↔ original-call-site behaviour — that is the job of the characterisation
 * tests (see server/lib/scoring-profile/characterisation.ts). Keep both.
 *
 * ── REQUIRED ENV (ALL secrets come from the ENVIRONMENT — nothing is hardcoded) ──
 *   DATABASE_URL        read-only Postgres connection string (a single SELECT is
 *                       issued; no INSERT/UPDATE/DELETE/DDL ever).
 *   RAILWAY_TOKEN       Railway API token (project/env-scoped is fine).
 *   RAILWAY_PROJECT_ID  Railway project id.
 *   RAILWAY_ENV_ID      Railway environment id (e.g. production).
 *   RAILWAY_SERVICE_IDS comma-separated service id(s) to check. Supply EVERY
 *                       service that loads analyzer/pipeline/ai-providers (see
 *                       ci/p1.3-live-equivalence-result.md "Service coverage":
 *                       today that is `worker` AND `app`). Optional
 *                       `id=label` syntax gives each a readable label in output,
 *                       e.g. "27920...=worker,66371...=app".
 *   RAILWAY_API_URL     optional; defaults to https://backboard.railway.com/graphql/v2
 *
 * ── OUTPUT CONTRACT ──
 *   Prints ONLY: per-service/per-tier CHECK and MISMATCH counts, the NAMES of any
 *   mismatched settings, and a final JSON summary. It NEVER prints any env var
 *   value, any secret, or any workspace_settings value — only setting NAMES.
 *
 *   Invocation (see ci/README.md):
 *     DATABASE_URL=... RAILWAY_TOKEN=... RAILWAY_PROJECT_ID=... RAILWAY_ENV_ID=... \
 *     RAILWAY_SERVICE_IDS="<worker-id>=worker,<app-id>=app" \
 *     node --import tsx ci/live-equivalence.mts
 */
import pg from "pg";
import { SETTINGS_REGISTRY, type SettingSpec } from "../server/lib/scoring-profile/registry.js";
import { resolveProfile } from "../server/lib/scoring-profile/profile.js";
import { refTail, refSff } from "../server/lib/scoring-profile/equivalence-refs.js";
import { resolveAnalysisSettings } from "../server/lib/analyzer.js";
import * as sff from "../server/lib/scoring-fix-flags.js";

const RAILWAY_API_URL =
  process.env.RAILWAY_API_URL || "https://backboard.railway.com/graphql/v2";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    console.error(`::error::missing required env var ${name} (see header comment / ci/README.md)`);
    process.exit(2);
  }
  return v;
}

interface ServiceTarget {
  id: string;
  label: string;
}

function parseServiceTargets(raw: string): ServiceTarget[] {
  const out: ServiceTarget[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq >= 0) out.push({ id: part.slice(0, eq).trim(), label: part.slice(eq + 1).trim() });
    else out.push({ id: part, label: part.slice(0, 8) });
  }
  return out;
}

/** Read-only Railway GraphQL call. urllib/native fetch default UA is 403'd by the
 *  API firewall, so send an explicit User-Agent. */
async function railwayGraphQL(
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<any> {
  const res = await fetch(RAILWAY_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "ciq-live-equivalence/1.0",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Railway API HTTP ${res.status}`);
  const json = (await res.json()) as any;
  if (json.errors) throw new Error(`Railway API error: ${JSON.stringify(json.errors)}`);
  return json.data;
}

/** Fetch a single service's env var map (read-only `variables(...)` query). */
async function fetchServiceEnv(
  token: string,
  projectId: string,
  environmentId: string,
  serviceId: string,
): Promise<Record<string, string>> {
  const q =
    "query($p:String!,$e:String!,$s:String!){variables(projectId:$p,environmentId:$e,serviceId:$s)}";
  const data = await railwayGraphQL(token, q, { p: projectId, e: environmentId, s: serviceId });
  return (data.variables ?? {}) as Record<string, string>;
}

interface WorkspaceRows {
  workspaceId: number;
  rows: Record<string, string>;
}

/** Read-only SELECT of the real workspace_settings rows, grouped by workspace. */
async function fetchWorkspaceSettings(databaseUrl: string): Promise<WorkspaceRows[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const res = await client.query(
      "SELECT workspace_id, key, value FROM workspace_settings ORDER BY workspace_id, key",
    );
    const byWs = new Map<number, Record<string, string>>();
    for (const r of res.rows as Array<{ workspace_id: number; key: string; value: string }>) {
      if (!byWs.has(r.workspace_id)) byWs.set(r.workspace_id, {});
      byWs.get(r.workspace_id)![r.key] = r.value;
    }
    return Array.from(byWs.entries()).map(([workspaceId, rows]) => ({ workspaceId, rows }));
  } finally {
    await client.end();
  }
}

interface TierResult {
  checks: number;
  mismatches: string[]; // NAMES only, never values
}

function emptyTier(): TierResult {
  return { checks: 0, mismatches: [] };
}

/** Deep structural equality sufficient for scalar setting values (handles NaN). */
function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return a === b;
  }
  return Object.is(a, b);
}

/** Record one (value+type) comparison into a tier, logging NAME only on mismatch. */
function compare(tier: TierResult, name: string, got: unknown, want: unknown): void {
  tier.checks++;
  if (!sameValue(got, want) || typeof got !== typeof want) {
    tier.mismatches.push(name);
  }
}

/**
 * Run all three tiers for ONE service env against the real workspace rows.
 * Mirrors equivalence.test.ts exactly, but fed the service's live env.
 */
function runForService(
  serviceEnv: Record<string, string>,
  workspaces: WorkspaceRows[],
): { coreWs: TierResult; coreSff: TierResult; tail: TierResult } {
  const coreWs = emptyTier();
  const coreSff = emptyTier();
  const tail = emptyTier();

  const specs = SETTINGS_REGISTRY as readonly SettingSpec[];
  const coreWsSpecs = specs.filter((s) => s.klass === "core-ws");
  const coreSffSpecs = specs.filter((s) => s.klass === "core-sff");
  const tailSpecs = specs.filter((s) => s.klass === "tail");

  // ── Tier 1: core-ws vs real resolveAnalysisSettings, per real workspace. ──
  for (const ws of workspaces) {
    const legacy = resolveAnalysisSettings(ws.rows, serviceEnv as NodeJS.ProcessEnv);
    const profile = resolveProfile({
      workspaceId: ws.workspaceId,
      wsSettings: ws.rows,
      env: serviceEnv,
      forceProfileId: "v3-current",
    });
    for (const spec of coreWsSpecs) {
      const got = profile.get(spec.id);
      const want = (legacy as unknown as Record<string, unknown>)[spec.id];
      compare(coreWs, `ws${ws.workspaceId}:${spec.id}`, got, want);
    }
  }

  // ── Tier 2: core-sff vs refSff contract AND the REAL scoring-fix-flags fn. ──
  // The real accessors read process.env directly, so temporarily install the
  // service env for the cross-check, then restore (same technique as the test).
  {
    const profile = resolveProfile({
      workspaceId: 1,
      wsSettings: {},
      env: serviceEnv,
      forceProfileId: "v3-current",
    });
    const saved = process.env;
    try {
      process.env = { ...serviceEnv } as NodeJS.ProcessEnv;
      for (const spec of coreSffSpecs) {
        const got = profile.get(spec.id);
        compare(coreSff, `${spec.id}:contract`, got, refSff(spec, serviceEnv));
        if (spec.realFn) {
          const fn = (sff as unknown as Record<string, unknown>)[spec.realFn];
          if (typeof fn === "function") {
            compare(coreSff, `${spec.id}:realFn`, got, (fn as () => unknown)());
          }
        }
      }
    } finally {
      process.env = saved;
    }
  }

  // ── Tier 3: tail vs independent env-contract reference. ──
  {
    const profile = resolveProfile({
      workspaceId: 1,
      wsSettings: {},
      env: serviceEnv,
      forceProfileId: "v3-current",
    });
    for (const spec of tailSpecs) {
      compare(tail, spec.id, profile.get(spec.id), refTail(spec, serviceEnv));
    }
  }

  return { coreWs, coreSff, tail };
}

async function main(): Promise<void> {
  const databaseUrl = requireEnv("DATABASE_URL");
  const token = requireEnv("RAILWAY_TOKEN");
  const projectId = requireEnv("RAILWAY_PROJECT_ID");
  const environmentId = requireEnv("RAILWAY_ENV_ID");
  const targets = parseServiceTargets(requireEnv("RAILWAY_SERVICE_IDS"));
  if (targets.length === 0) {
    console.error("::error::RAILWAY_SERVICE_IDS parsed to zero services");
    process.exit(2);
  }

  const registryTotal = SETTINGS_REGISTRY.length;
  console.log(`[live-equivalence] registry total: ${registryTotal} settings`);

  const workspaces = await fetchWorkspaceSettings(databaseUrl);
  console.log(
    `[live-equivalence] workspace_settings: ${workspaces.length} workspaces, ` +
      `${workspaces.reduce((n, w) => n + Object.keys(w.rows).length, 0)} rows (read-only SELECT)`,
  );

  const summary: Record<string, unknown> = {
    registryTotal,
    workspaces: workspaces.map((w) => w.workspaceId),
    services: {},
    totalChecks: 0,
    totalMismatches: 0,
  };
  let totalChecks = 0;
  let totalMismatches = 0;

  for (const t of targets) {
    const serviceEnv = await fetchServiceEnv(token, projectId, environmentId, t.id);
    const setCount = Object.keys(serviceEnv).length;
    // How many registry env vars are actually set in this service (names only).
    const registryEnvVars = new Set(
      (SETTINGS_REGISTRY as readonly SettingSpec[]).map((s) => s.env).filter(Boolean) as string[],
    );
    const registryEnvSet = Array.from(registryEnvVars).filter((k) => serviceEnv[k] !== undefined).length;

    const { coreWs, coreSff, tail } = runForService(serviceEnv, workspaces);
    const svcChecks = coreWs.checks + coreSff.checks + tail.checks;
    const svcMismatchNames = [...coreWs.mismatches, ...coreSff.mismatches, ...tail.mismatches];
    totalChecks += svcChecks;
    totalMismatches += svcMismatchNames.length;

    console.log(`\n── service '${t.label}' (${t.id.slice(0, 8)}) ──`);
    console.log(
      `   env vars present: ${setCount}; registry env vars set: ${registryEnvSet}/${registryEnvVars.size}`,
    );
    console.log(`   core-ws : checks=${coreWs.checks}  mismatches=${coreWs.mismatches.length}`);
    console.log(`   core-sff: checks=${coreSff.checks}  mismatches=${coreSff.mismatches.length}`);
    console.log(`   tail    : checks=${tail.checks}  mismatches=${tail.mismatches.length}`);
    if (svcMismatchNames.length) {
      console.log(`   MISMATCH NAMES: ${svcMismatchNames.join(", ")}`);
    }

    (summary.services as Record<string, unknown>)[t.label] = {
      serviceIdPrefix: t.id.slice(0, 8),
      registryEnvSet,
      registryEnvTotal: registryEnvVars.size,
      coreWs: { checks: coreWs.checks, mismatches: coreWs.mismatches },
      coreSff: { checks: coreSff.checks, mismatches: coreSff.mismatches },
      tail: { checks: tail.checks, mismatches: tail.mismatches },
      checks: svcChecks,
      mismatches: svcMismatchNames,
    };
  }

  summary.totalChecks = totalChecks;
  summary.totalMismatches = totalMismatches;

  console.log("\n[live-equivalence] JSON summary:");
  console.log(JSON.stringify(summary, null, 2));

  if (totalMismatches > 0) {
    console.error(
      `\n::error::live-equivalence FAILED — ${totalMismatches} mismatch(es) across ${targets.length} service(s).`,
    );
    process.exit(1);
  }
  console.log(
    `\n[live-equivalence] PASS — 0 mismatches / ${totalChecks} checks across ${targets.length} service(s).`,
  );
}

main().catch((err) => {
  // Never print secret values; print only the error message.
  console.error(`::error::live-equivalence crashed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});
