// P1.3 — ScoringProfile setting registry.
//
// A single declarative catalogue of EVERY scoring/retrieval setting the pipeline
// reads today — the `process.env.*` reads across the scoring/retrieval/pipeline
// code paths, plus the per-workspace overrides resolved through the
// `workspace_settings` table (see `server/lib/analyzer.ts::resolveAnalysisSettings`).
//
// The catalogue is the single source of truth the ScoringProfile loader resolves
// from. Each entry records the exact resolution contract the legacy code uses so
// that:
//   (a) the loader can reproduce today's value field-by-field (`v3-current`), and
//   (b) the equivalence test can prove it does — see `equivalence.test.ts`.
//
// Entry data (`registry.generated.ts`) is produced by `ci/gen-profile-registry.py`
// scanning the real source tree; this module only adds the resolution semantics.

import { GENERATED_SETTINGS } from "./registry.generated.js";

/** How a setting's effective value is computed from its sources. The tag encodes
 *  BOTH the type and the exact precedence/parse rule the legacy code uses, so the
 *  loader is a faithful reproduction rather than a re-interpretation. */
export type SettingType =
  // ── per-workspace (workspace_settings → env → default) : analyzer core ──
  | "bool-eq-true" // ws === "true"                              (default-OFF)
  | "bool-ne-false" // ws !== "false"                            (default-ON)
  | "int-parse" // parseInt(ws || "<default>")
  | "str-or" // ws || "<default>"
  | "str-or3" // ws || env || "<default>"
  | "str-nullish3" // ws ?? env ?? "<default>"
  | "tri-default-on" // ws==="false"?off : ws==="true"?on : (env ?? "1")!=="0"
  | "int-parse-max0" // Math.max(0, parseInt(env || "<d>", 10) || 0)
  | "int-parse-max1-3" // Math.max(1, parseInt(ws || env || "<d>", 10) || <d>)
  | "arbiter-special" // ws || (cascadeV2On ? "gpt5-arbiter" : "claude-arbiter")
  // ── scoring-fix-flags.ts helpers (env → default) ──
  | "sff-bool-on" // (env || "true").toLowerCase() !== "false"
  | "sff-bool-off" // (env || "").toLowerCase() ∈ {1,true,on,yes}
  | "sff-int" // raw==null|"" ? d : Number.isFinite(Number(raw)) ? Number(raw) : d
  | "sff-float"
  // ── long-tail env reads (contract-level coverage, ratchet-tracked) ──
  | "int" // parseInt(env || "<default>", 10)
  | "float" // parseFloat(env || "<default>")
  | "str" // env || "<default>"
  | "str-raw" // env (may be undefined; no default)
  | "bool-eq" // env === "<default-string>"
  | "bool-ne"; // env !== "<default-string>"

export interface SettingSpec {
  /** Stable identifier. For core-ws this is the camelCase AnalysisSettings field;
   *  for every env-backed setting it is the ENV var name. */
  readonly id: string;
  /** The environment variable this setting reads, or null if workspace-key only. */
  readonly env: string | null;
  /** The per-workspace `workspace_settings` key, or null if env/default only. */
  readonly wsKey: string | null;
  readonly type: SettingType;
  /** The hardcoded default used when neither override is present. */
  readonly default: unknown;
  /** Human-readable precedence note (for the inventory / debugging). */
  readonly precedence: string;
  /** Where the legacy read lives (file:line or module). */
  readonly source: string;
  /** Migration class: "core-ws" | "core-sff" | "tail". */
  readonly klass: string;
  /** Coarse bucket for the read-ratchet stop-and-ask split:
   *  "scoring_retrieval" — affects scoring math / model & provider selection /
   *    prompts / retrieval & discovery behaviour / verdict-moving thresholds; a
   *    NEW read is a methodology change -> STOP-AND-ASK (maintainer approval).
   *  "capacity" — concurrency/throughput knob that is NOT verdict-neutral while
   *    fixed per-job deadlines exist (under high concurrency heavy jobs are
   *    watchdog-killed before producing/saving a score, changing WHICH verdicts
   *    are produced — batch 2780). Approval-required: a NEW read -> STOP-AND-ASK,
   *    exactly like scoring_retrieval; see ci/capacity-settings.md.
   *  "operational" — pure infra/runtime knob (timeouts, pool sizes, drain/
   *    deadline caps, buffers, diagnostics, worker orchestration, proxy/
   *    credential plumbing) that cannot move a verdict; a NEW read may be
   *    baselined autonomously. Derived from `klass`+name by
   *    ci/setting_classification.py (core-ws/core-sff are always
   *    scoring_retrieval; tail is classified by name). */
  readonly category: "scoring_retrieval" | "operational" | "capacity";
  /** Name of the real exported function the equivalence test cross-checks against
   *  (scoring-fix-flags.ts), when a clean 1:1 accessor exists. */
  readonly realFn: string | null;
}

export const SETTINGS_REGISTRY: readonly SettingSpec[] = GENERATED_SETTINGS;

/** Sources a profile resolves from. `env` and `wsSettings` are injected so the
 *  loader and the equivalence harness can resolve against controlled inputs. */
export interface ResolutionSources {
  readonly env: Record<string, string | undefined>;
  /** The raw `workspace_settings` map for the workspace (key → string value). */
  readonly wsSettings: Record<string, string>;
}

/** Context for settings whose value depends on another resolved setting. */
interface ResolveContext {
  cascadeV2On: boolean;
}

function num(raw: string | undefined, dflt: number): number {
  // Mirrors scoring-fix-flags.ts envInt/envFloat EXACTLY.
  if (raw == null || raw.trim() === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) ? n : dflt;
}

/**
 * Resolve a single setting to its effective value, reproducing the legacy
 * precedence and parse rule encoded in its `type`. Pure; never reads process.env
 * or the DB directly — everything comes from `sources`.
 */
export function resolveSetting(
  spec: SettingSpec,
  sources: ResolutionSources,
  ctx: ResolveContext,
): unknown {
  const env = spec.env ? sources.env[spec.env] : undefined;
  const ws = spec.wsKey ? sources.wsSettings[spec.wsKey] : undefined;
  const d = spec.default;

  switch (spec.type) {
    // ── per-workspace core ──
    case "bool-eq-true":
      return ws === "true";
    case "bool-ne-false":
      return ws !== "false";
    case "int-parse":
      return parseInt((ws && ws !== "" ? ws : String(d)) as string);
    case "str-or":
      return ws || (d as string);
    case "str-or3":
      return ws || env || (d as string);
    case "str-nullish3":
      return ws ?? env ?? (d as string);
    case "tri-default-on":
      return ws === "false" ? false : ws === "true" ? true : (env ?? "1") !== "0";
    case "int-parse-max0":
      return Math.max(0, parseInt(env || String(d), 10) || 0);
    case "int-parse-max1-3":
      return Math.max(1, parseInt(ws || env || String(d), 10) || (d as number));
    case "arbiter-special":
      return ws || (ctx.cascadeV2On ? "gpt5-arbiter" : "claude-arbiter");

    // ── scoring-fix-flags helpers ──
    case "sff-bool-on":
      return (env || "true").toLowerCase() !== "false";
    case "sff-bool-off": {
      const v = (env || "").toLowerCase();
      return v === "1" || v === "true" || v === "on" || v === "yes";
    }
    case "sff-int":
    case "sff-float":
      return num(env, d as number);

    // ── long-tail env reads ──
    case "int":
      return parseInt((env && env !== "" ? env : String(d)) as string, 10);
    case "float":
      return parseFloat((env && env !== "" ? env : String(d)) as string);
    case "str":
      return env || (d as string);
    case "str-raw":
      return env;
    case "bool-eq":
      return env === (d as string);
    case "bool-ne":
      return env !== (d as string);
    default: {
      // Exhaustiveness guard.
      const _never: never = spec.type;
      return _never;
    }
  }
}

/** Resolve the `cascadeV2On` sub-expression used by the arbiter default. Mirrors
 *  analyzer.ts exactly: ws "false"→off, "true"→on, else env CASCADE_V2 (def "1"). */
export function resolveCascadeV2On(sources: ResolutionSources): boolean {
  const ws = sources.wsSettings["cascade_v2"];
  return ws === "false" ? false : ws === "true" ? true : (sources.env.CASCADE_V2 ?? "1") !== "0";
}
