// P1.3 — characterisation-test harness (the real fix for the "circular tail" critique).
//
// The live equivalence refs (equivalence-refs.ts) derive their type+default from
// the SAME registry the loader reads, so loader↔refs agreement only proves
// loader↔registry+env consistency — NOT that the loader reproduces the ORIGINAL
// pre-profile call-site expression. A characterisation test closes that gap: it
// runs the ORIGINAL expression VERBATIM (copied from the call site, reading its own
// env) and asserts the v3-current ScoringProfile field returns the IDENTICAL value
// and type, across representative / real environments.
//
// THE RULE: a setting is "NOT migrated until its characterisation test passes."
// Every id listed in ci/migrated-settings.txt must have a passing
// `characterisation[<id>]` test here (enforced by ci/check-characterisation.py).
//
// Usage — one worked example (see characterisation.test.ts):
//
//   characterise<number>({
//     settingId: "selfConsistencyPasses",
//     oldExpr: (env) => Math.max(1, parseInt(env.SCORING_SELF_CONSISTENCY || "3", 10)),
//     scenarios: [{ env: {} }, { env: { SCORING_SELF_CONSISTENCY: "5" } }],
//   });

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveProfile } from "./profile.js";

export interface CharacterisationScenario {
  /** The environment the ORIGINAL call site would have read. */
  env: Record<string, string | undefined>;
  /** The raw workspace_settings map, when the migrated setting is per-workspace. */
  wsSettings?: Record<string, string>;
  /** Optional human label for assertion messages. */
  label?: string;
}

export interface CharacterisationSpec<T> {
  /** The MIGRATED setting id. MUST match an entry in ci/migrated-settings.txt and
   *  is used as the test name `characterisation[<settingId>]`. */
  settingId: string;
  /** The ScoringProfile field to read; defaults to `settingId`. */
  profileField?: string;
  /** The ORIGINAL pre-profile expression, copied VERBATIM from the call site. Given
   *  the same inputs the old code saw, it returns exactly what the old code produced.
   *  It must NOT call into the profile/registry — that would re-introduce the
   *  circularity this test exists to avoid. */
  oldExpr: (
    env: Record<string, string | undefined>,
    wsSettings: Record<string, string>,
  ) => T;
  /** Representative / real environments to characterise against (≥1 required). */
  scenarios: CharacterisationScenario[];
}

/**
 * Register a characterisation test `characterisation[<settingId>]` asserting the
 * v3-current ScoringProfile reproduces the ORIGINAL expression verbatim — on VALUE
 * and TYPE — for every scenario. ci/check-characterisation.py runs these and fails
 * if any migrated setting lacks a PASSING characterisation test.
 */
export function characterise<T>(spec: CharacterisationSpec<T>): void {
  const field = spec.profileField ?? spec.settingId;
  test(`characterisation[${spec.settingId}]`, () => {
    assert.ok(
      spec.scenarios.length > 0,
      `characterisation[${spec.settingId}] must have at least one scenario`,
    );
    for (const sc of spec.scenarios) {
      const wsSettings = sc.wsSettings ?? {};
      const profile = resolveProfile({
        workspaceId: 1,
        wsSettings,
        env: sc.env,
        forceProfileId: "v3-current",
      });
      const got = profile.get(field);
      const want = spec.oldExpr(sc.env, wsSettings);
      const tag = sc.label ? ` [${sc.label}]` : "";
      assert.deepStrictEqual(
        got,
        want,
        `characterisation[${spec.settingId}]${tag}: profile.get(${JSON.stringify(field)})=${JSON.stringify(got)} oldExpr=${JSON.stringify(want)}`,
      );
      assert.equal(
        typeof got,
        typeof want,
        `characterisation[${spec.settingId}]${tag}: type mismatch — profile=${typeof got} oldExpr=${typeof want}`,
      );
    }
  });
}
