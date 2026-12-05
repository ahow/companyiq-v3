// ─── Fetch host policy (item11e download-resilience) ─────────────────────────
// Loads the DATA-DRIVEN host policy (regulator hosts, paywall/aggregator hosts,
// per-host rate limits, budget multipliers, SEC User-Agent) from
// server/config/fetch-host-policy.json.
//
// Andy's engineering principle: host lists must live in CONFIG/DATA, not buried
// in fetch logic, and the engine must FAIL OPEN when a list is absent — i.e.
// behave exactly as it did before any policy existed (normal retries, no pacing,
// base budget, no special provenance treatment). This module enforces that: a
// missing / unreadable / malformed config yields an EMPTY policy, and every
// consumer treats an empty list as "no special handling".
//
// Pure except for a single lazily-cached file read. `loadFetchHostPolicyFrom`
// takes an injectable raw object so the policy logic is unit-testable without the
// filesystem.

import { readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

export interface SecUserAgentConfig {
  app: string;
  contact: string;
}

export interface FetchHostPolicy {
  secUserAgent: SecUserAgentConfig;
  regulatorHosts: string[];
  paywallAggregatorHosts: string[];
  rateLimitMsPerHost: Record<string, number>;
  budgetMultipliers: Record<string, number>;
}

export const EMPTY_FETCH_HOST_POLICY: FetchHostPolicy = {
  secUserAgent: { app: "", contact: "" },
  regulatorHosts: [],
  paywallAggregatorHosts: [],
  rateLimitMsPerHost: {},
  budgetMultipliers: {},
};

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x) => typeof x === "string")
    .map((x) => (x as string).trim().toLowerCase())
    .filter((x) => x.length > 0 && !x.startsWith("_"));
}

function asNumberMap(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (k.startsWith("_")) continue; // skip _comment keys
    const n = typeof val === "number" ? val : Number(val);
    if (Number.isFinite(n)) out[k.trim().toLowerCase()] = n;
  }
  return out;
}

/**
 * Build a validated policy from an already-parsed raw object. Never throws:
 * anything missing or of the wrong type degrades to the empty default for that
 * field (fail open). Exposed for unit testing.
 */
export function loadFetchHostPolicyFrom(raw: unknown): FetchHostPolicy {
  if (!raw || typeof raw !== "object") return { ...EMPTY_FETCH_HOST_POLICY };
  const r = raw as Record<string, unknown>;
  const ua = (r.secUserAgent && typeof r.secUserAgent === "object"
    ? (r.secUserAgent as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  return {
    secUserAgent: {
      app: typeof ua.app === "string" ? ua.app.trim() : "",
      contact: typeof ua.contact === "string" ? ua.contact.trim() : "",
    },
    regulatorHosts: asStringArray(r.regulatorHosts),
    paywallAggregatorHosts: asStringArray(r.paywallAggregatorHosts),
    rateLimitMsPerHost: asNumberMap(r.rateLimitMsPerHost),
    budgetMultipliers: asNumberMap(r.budgetMultipliers),
  };
}

// Lazily cached file-backed policy (loaded once per process).
let _cached: FetchHostPolicy | null = null;

/**
 * Load the process-wide host policy from server/config/fetch-host-policy.json.
 * Fail open: any read/parse error yields the empty policy (engine behaves as if
 * no policy existed). Result is cached; `resetFetchHostPolicyCache` clears it
 * (used in tests).
 */
export function getFetchHostPolicy(): FetchHostPolicy {
  if (_cached) return _cached;
  try {
    // Resolve relative to this module so it works from both src and dist.
    const here = path.dirname(fileURLToPath(import.meta.url));
    // from server/lib -> server/config
    const configPath = path.resolve(here, "../config/fetch-host-policy.json");
    const text = readFileSync(configPath, "utf8");
    _cached = loadFetchHostPolicyFrom(JSON.parse(text));
  } catch {
    _cached = { ...EMPTY_FETCH_HOST_POLICY };
  }
  return _cached;
}

export function resetFetchHostPolicyCache(): void {
  _cached = null;
}

/**
 * Resolve the SEC/EDGAR Fair-Access User-Agent. Precedence:
 *   1. env SEC_USER_AGENT (whole string) — backward compatible.
 *   2. env SEC_UA_APP / SEC_UA_CONTACT overriding the config parts.
 *   3. the config parts.
 *   4. a safe generic fallback (no person's email).
 * Never returns empty.
 */
export function resolveSecUserAgent(
  policy: FetchHostPolicy = getFetchHostPolicy(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const whole = (env.SEC_USER_AGENT || "").trim();
  if (whole) return whole;
  const app = (env.SEC_UA_APP || policy.secUserAgent.app || "CompanyIQ Research").trim();
  const contact = (env.SEC_UA_CONTACT || policy.secUserAgent.contact || "research@example.com").trim();
  return `${app} ${contact}`.trim();
}
