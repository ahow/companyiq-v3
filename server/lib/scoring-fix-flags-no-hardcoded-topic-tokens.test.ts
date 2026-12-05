// CI GUARD (q4): the physical-hazard / topic vocabulary must NOT be hardcoded in
// engine source. The only place a literal topic word is allowed to appear is the
// isolated compatibility shim scoring-hazard-compat-defaults.ts (the fail-open
// fallback used when a framework declares no vocabulary of its own). This test
// greps the engine source tree for the known topic tokens and asserts every hit
// lives in the shim — a new hardcoded token anywhere else fails the build.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url)); // server/lib
const ENGINE_ROOTS = [HERE, join(HERE, "..", "routes")];

// The ONE file allowed to hold these literals (the compat shim) and anything
// that is not engine source (tests, this guard itself).
const SHIM_BASENAME = "scoring-hazard-compat-defaults.ts";
function isExcluded(path: string): boolean {
  const b = basename(path);
  return b === SHIM_BASENAME || b.endsWith(".test.ts");
}

// Known topic tokens that previously lived hardcoded in the engine. Matched as
// case-insensitive whole-ish substrings. Kept deliberately specific (climate
// hazard vocabulary) so ordinary English words do not trip the guard.
const FORBIDDEN_TOKENS = [
  "heatwave",
  "wildfire",
  "cyclone",
  "typhoon",
  "hurricane",
  "landslide",
  "subsidence",
  "sea-level",
  "drought",
  "water scarcity",
  "water stress",
  "physical_climate",
  "physical resilience",
  "business continuity",
];

function walk(dir: string): string[] {
  let out: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (e === "node_modules" || e === ".git") continue;
      out = out.concat(walk(full));
    } else if (full.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

test("no physical-hazard topic tokens are hardcoded in engine source (except the compat shim)", () => {
  const files: string[] = [];
  for (const root of ENGINE_ROOTS) files.push(...walk(root));

  const violations: string[] = [];
  for (const file of files) {
    if (isExcluded(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // Scan line-by-line so a single, explicitly-justified occurrence (e.g. an
    // illustrative example inside a user-facing diagnostic string) can be
    // whitelisted with an inline `q4-allow-token` marker without weakening the
    // guard for every other line. A new hardcoded token on an un-marked line
    // still fails the build.
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes("q4-allow-token")) continue;
      const lower = line.toLowerCase();
      for (const tok of FORBIDDEN_TOKENS) {
        if (lower.includes(tok.toLowerCase())) {
          violations.push(`${file}:${i + 1}: contains hardcoded topic token "${tok}"`);
        }
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    `Hardcoded topic tokens found outside ${SHIM_BASENAME}:\n` + violations.join("\n"),
  );
});

test("the compat shim is reachable and actually contains the fallback vocabulary", async () => {
  const mod = await import("./scoring-hazard-compat-defaults.js");
  assert.ok(Array.isArray(mod.DEFAULT_PHYSICAL_HAZARD_TERMS));
  assert.ok(mod.DEFAULT_PHYSICAL_HAZARD_TERMS.length > 0);
  assert.ok(Array.isArray(mod.DEFAULT_PHYSICAL_HAZARD_TRACK_TOKENS));
  assert.ok(mod.DEFAULT_PHYSICAL_HAZARD_TRACK_TOKENS.length > 0);
  // The shim must contain the hazard literals (it is the allowed location).
  assert.ok(mod.DEFAULT_PHYSICAL_HAZARD_TERMS.includes("wildfire"));
});
