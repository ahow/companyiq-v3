// P1.3 — ScoringProfile loader.
//
// Resolves EVERY scoring/retrieval setting ONCE, at job start, into a typed,
// immutable profile object that is passed explicitly to each pipeline stage. The
// design proves that building the profile changes nothing:
//
//   • The live profile ID is resolved PER WORKSPACE (workspace_settings
//     `scoring_profile_id` → env `SCORING_PROFILE_ID` → "v3-current"). A test
//     workspace can therefore run a different profile from production.
//   • `v3-current` carries NO overrides, so every field resolves from the legacy
//     sources (env + workspace_settings) exactly as the old code reads them —
//     deploying this module is inert.
//   • `env vars may ONLY select a profile ID` — once a non-current profile is
//     selected, its fields come from the profile DEFINITION, never from a scoring
//     env var. (For `v3-current` the env still feeds values, which is precisely
//     what reproduces today's behaviour.)
//   • The fully-resolved profile is hashed; the hash is intended for the run
//     manifest and every cache key, so a profile change invalidates caches.

import { createHash } from "node:crypto";
import {
  SETTINGS_REGISTRY,
  resolveSetting,
  resolveCascadeV2On,
  type ResolutionSources,
  type SettingSpec,
} from "./registry.js";
import {
  PROFILE_DEFINITIONS,
  VIRTUAL_FIELDS,
  DEFAULT_PROFILE_ID,
  type ProfileDefinition,
} from "./profiles.js";

export interface ScoringProfile {
  /** The profile version ID in force for this workspace (e.g. "v3-current"). */
  readonly id: string;
  readonly workspaceId: number;
  /** Every resolved setting, keyed by SettingSpec.id (+ the virtual switch-group
   *  fields). Immutable. */
  readonly values: Readonly<Record<string, unknown>>;
  /** sha256 over { id, sorted(values) } — stable for identical inputs, different
   *  the moment any field or the ID changes. */
  readonly hash: string;
  /** Typed accessor for any setting by id. Throws on an unknown id (catches typos
   *  at call sites, unlike a silent env read). */
  get<T = unknown>(id: string): T;
}

export interface ResolveProfileOptions {
  workspaceId: number;
  /** Raw workspace_settings map (key → string). Defaults to {} (no overrides). */
  wsSettings?: Record<string, string>;
  /** Environment. Defaults to process.env. Used ONLY to select the profile ID and
   *  to feed `v3-current`'s legacy resolution — never as a scoring value source
   *  for a non-current profile. */
  env?: Record<string, string | undefined>;
  /** Override the profile catalogue (tests). Defaults to PROFILE_DEFINITIONS. */
  definitions?: Record<string, ProfileDefinition>;
  /** Force a profile ID, bypassing per-workspace selection (tests). */
  forceProfileId?: string;
}

/** Resolve the live profile ID for a workspace. Per-workspace:
 *    workspace_settings.scoring_profile_id → env SCORING_PROFILE_ID → default. */
export function resolveProfileId(
  wsSettings: Record<string, string>,
  env: Record<string, string | undefined>,
): string {
  return wsSettings.scoring_profile_id || env.SCORING_PROFILE_ID || DEFAULT_PROFILE_ID;
}

/** Flatten a profile definition and all its parents into one override map
 *  (child wins — accumulation: v3-4 ⊇ v3-3 ⊇ v3-2). */
function flattenOverrides(
  id: string,
  defs: Record<string, ProfileDefinition>,
  seen: Set<string> = new Set(),
): Record<string, unknown> {
  const def = defs[id];
  if (!def) throw new Error(`[scoring-profile] unknown profile id: ${id}`);
  if (seen.has(id)) throw new Error(`[scoring-profile] cyclic profile base: ${id}`);
  seen.add(id);
  const parent = def.base ? flattenOverrides(def.base, defs, seen) : {};
  return { ...parent, ...(def.overrides ?? {}) };
}

function stableStringify(values: Record<string, unknown>): string {
  const keys = Object.keys(values).sort();
  const obj: Record<string, unknown> = {};
  for (const k of keys) obj[k] = values[k];
  return JSON.stringify(obj);
}

/**
 * Resolve the immutable ScoringProfile for a workspace. Call ONCE at job start.
 */
export function resolveProfile(opts: ResolveProfileOptions): ScoringProfile {
  const env = opts.env ?? process.env;
  const wsSettings = opts.wsSettings ?? {};
  const defs = opts.definitions ?? PROFILE_DEFINITIONS;
  const id = opts.forceProfileId ?? resolveProfileId(wsSettings, env);
  const overrides = flattenOverrides(id, defs);

  const sources: ResolutionSources = { env, wsSettings };
  const ctx = { cascadeV2On: resolveCascadeV2On(sources) };

  const values: Record<string, unknown> = {};

  // 1) Resolve every registered setting. A profile override (if present) REPLACES
  //    the legacy-resolved value — this is how a non-current profile stops reading
  //    scoring env vars and takes its value from the pinned profile instead.
  for (const spec of SETTINGS_REGISTRY as SettingSpec[]) {
    if (Object.prototype.hasOwnProperty.call(overrides, spec.id)) {
      values[spec.id] = overrides[spec.id];
    } else {
      values[spec.id] = resolveSetting(spec, sources, ctx);
    }
  }

  // 2) Virtual switch-group fields (new ScoringProfile-only fields introduced by
  //    v3-2: P0.6/P2.1/P2.3/P2.4/P2.5). For v3-current these take their legacy /
  //    pre-fix value (so behaviour is unchanged); a profile override replaces them.
  for (const vf of VIRTUAL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(overrides, vf.id)) {
      values[vf.id] = overrides[vf.id];
    } else if (vf.resolveLegacy) {
      values[vf.id] = vf.resolveLegacy(sources);
    } else {
      values[vf.id] = vf.current;
    }
  }

  const frozen = Object.freeze({ ...values });
  const hash = createHash("sha256")
    .update(id + "\n" + stableStringify(frozen))
    .digest("hex");

  return Object.freeze({
    id,
    workspaceId: opts.workspaceId,
    values: frozen,
    hash,
    get<T = unknown>(fieldId: string): T {
      if (!Object.prototype.hasOwnProperty.call(frozen, fieldId)) {
        throw new Error(`[scoring-profile] unknown setting id: ${fieldId}`);
      }
      return frozen[fieldId] as T;
    },
  });
}
