// P1.3 — shared, independent reference resolvers for the equivalence checks.
//
// These two functions re-implement the DOCUMENTED env contract for the long-tail
// and scoring-fix-flags settings WITHOUT reference to the loader's switch, so that
// agreement between the loader and these references is evidence of correctness,
// not a tautology.
//
// They were originally defined inline in `equivalence.test.ts`. They are extracted
// here so the OFFLINE fixture gate (`equivalence.test.ts`) and the ONLINE live
// gate (`ci/live-equivalence.mts`) resolve against the *identical* reference —
// a single source of truth, so the two can never silently drift apart.
//
// NOTE on circularity (the maintainer's valid critique): `refTail` derives its
// type+default from the SAME registry the loader reads, so tier-3 agreement only
// proves loader↔registry+env consistency, NOT loader↔original-call-site behaviour.
// Closing that gap is the job of the characterisation-test rule (see
// `characterisation.ts`), which runs the ORIGINAL pre-profile expression verbatim.
// `refTail`/`refSff` deliberately stay as the env-contract reference for the live
// consistency run; they are not a substitute for characterisation.

import type { SettingSpec } from "./registry.js";

/** Independent reference resolver for the long tail (contract-level). */
export function refTail(spec: SettingSpec, env: Record<string, string | undefined>): unknown {
  const raw = spec.env ? env[spec.env] : undefined;
  const d = spec.default;
  const present = raw !== undefined && raw !== "";
  switch (spec.type) {
    case "int":
      return parseInt(present ? (raw as string) : String(d), 10);
    case "float":
      return parseFloat(present ? (raw as string) : String(d));
    case "str":
      return raw ? raw : (d as string);
    case "str-raw":
      return raw;
    case "bool-eq":
      return raw === (d as string);
    case "bool-ne":
      return raw !== (d as string);
    default:
      throw new Error(`refTail: unexpected tail type ${spec.type} for ${spec.id}`);
  }
}

/** Independent reference for the scoring-fix-flags helper contract. */
export function refSff(spec: SettingSpec, env: Record<string, string | undefined>): unknown {
  const raw = spec.env ? env[spec.env] : undefined;
  const d = spec.default;
  switch (spec.type) {
    case "sff-bool-on":
      return (raw || "true").toLowerCase() !== "false";
    case "sff-bool-off": {
      const v = (raw || "").toLowerCase();
      return v === "1" || v === "true" || v === "on" || v === "yes";
    }
    case "sff-int":
    case "sff-float": {
      if (raw == null || raw.trim() === "") return d;
      const n = Number(raw);
      return Number.isFinite(n) ? n : d;
    }
    default:
      throw new Error(`refSff: unexpected sff type ${spec.type} for ${spec.id}`);
  }
}
