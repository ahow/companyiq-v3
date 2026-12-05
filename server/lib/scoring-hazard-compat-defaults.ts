// ─────────────────────────────────────────────────────────────────────────────
// COMPATIBILITY SHIM — hardcoded physical-hazard vocabulary (q4).
//
// This file is the ONE AND ONLY place in the engine where physical-hazard topic
// words are allowed to live as literals. It exists purely as a fall-back for
// frameworks that declare NO physical-hazard vocabulary of their own. The engine
// (scoring-fix-flags.ts) reads a framework's declared vocabulary from DB config
// FIRST and only drops back to these lists when the framework declares none, so
// behaviour is byte-for-byte identical for every framework that has no config
// (q4 no-op requirement).
//
// DO NOT add new topic words here, and DO NOT reference these lists from anywhere
// other than scoring-fix-flags.ts. New per-framework vocabulary belongs in that
// framework's configuration (topic_term / topic_synonyms), never in engine code.
// The CI guard scoring-fix-flags-no-hardcoded-topic-tokens.test.ts asserts the
// hazard tokens appear in NO engine source file except this shim.
// ─────────────────────────────────────────────────────────────────────────────

/** Fallback physical-hazard vocabulary. Used only when a framework declares no
 *  hazard vocabulary of its own (see physicalHazardTerms). None of these is a
 *  substring of "climate-related". Not a company/framework/measure name. */
export const DEFAULT_PHYSICAL_HAZARD_TERMS: readonly string[] = [
  "flood",
  "heat",
  "heatwave",
  "storm",
  "cyclone",
  "hurricane",
  "typhoon",
  "drought",
  "wildfire",
  "sea-level",
  "sea level",
  "water stress",
  "water scarcity",
  "acute",
  "chronic",
  "extreme weather",
  "physical risk",
  "physical climate risk",
  "landslide",
  "subsidence",
  "precipitation",
];

/** Fallback tokens that identify a physical-climate / physical-resilience track.
 *  Used only when a framework declares no track vocabulary of its own (see
 *  physicalHazardTrackTokens). */
export const DEFAULT_PHYSICAL_HAZARD_TRACK_TOKENS: readonly string[] = [
  "physical_climate",
  "physical climate",
  "physical risk",
  "physical resilience",
  "business continuity",
];
