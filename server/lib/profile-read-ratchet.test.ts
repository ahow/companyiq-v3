// P1.3 — behavioural tests for the ScoringProfile read SIGNATURE gate
// (ci/count-profile-reads.py). These run in the non-quarantined CI suite and
// genuinely gate CI, exercising the gate against throwaway fixture trees so the
// real repo baseline is never touched.
//
// Required behaviours (from the maintainer):
//   1. A change that adds one NEW process.env.X read while REMOVING a different
//      one must FAIL — a bare count would pass (net 0); the signature gate must
//      catch the new signature.
//   2. A change that adds ONLY settings.scoringProfile reads must PASS — reading
//      the resolved profile is the migration target, not a violation.
//   3. Reads mentioned only in comments are ignored.
//   4. A genuinely new per-workspace settings.<key> read still FAILS.
//
// TYPE-AWARE env detection (ci/profile-read-scan.ts, TypeScript compiler API).
// The gate no longer matches only the literal `process.env.X`; it flags every
// property read on a value TYPED NodeJS.ProcessEnv, however it is reached:
//   5. An aliased binding `const e = process.env; e.NEW_FLAG` must FAIL.
//   6. A defaulted param `function f(env = process.env) { env.NEW_FLAG }`
//      must FAIL.
//   7. A constant key `process.env[SOME_CONST]` is resolved to the literal and
//      must FAIL when that constant is new.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // server/lib/<file> -> repo root
const SCRIPT = join(REPO_ROOT, "ci", "count-profile-reads.py");

/** Create a fixture repo root with server/lib/ and the given source + baseline. */
function fixture(files: Record<string, string>, baselineLines: string[]) {
  const root = mkdtempSync(join(tmpdir(), "prr-"));
  mkdirSync(join(root, "server", "lib"), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  const baseline = join(root, "baseline.txt");
  writeFileSync(baseline, baselineLines.join("\n") + (baselineLines.length ? "\n" : ""));
  return { root, baseline };
}

function runGate(root: string, baseline: string) {
  const res = spawnSync("python3", [SCRIPT, "--root", root, "--baseline", baseline], {
    encoding: "utf8",
  });
  return { status: res.status, out: (res.stdout || "") + (res.stderr || "") };
}

test("FAILS when a new process.env read is swapped in for a removed one (count unchanged)", () => {
  // Baseline knows server/lib/a.ts reads OLD_KEY. The fixture now reads NEW_KEY
  // instead (OLD removed, NEW added) — a count gate sees no change; the
  // signature gate must flag the new signature.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const x = process.env.NEW_KEY;\n" },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_KEY/);
});

test("PASSES when only settings.scoringProfile reads are added", () => {
  // Baseline knows a.ts reads KEEP. The fixture keeps KEEP and adds two reads of
  // settings.scoringProfile (the migration target) — must be a subset -> PASS.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export const k = process.env.KEEP;\n" +
        "export const p = settings.scoringProfile;\n" +
        "export const q = settings.scoringProfile?.id;\n",
    },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
});

test("ignores reads that appear only in comments", () => {
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export const k = process.env.KEEP; // process.env.SNEAKY_LINE\n" +
        "/* process.env.SNEAKY_BLOCK and settings.sneaky_block */\n",
    },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /SNEAKY/);
});

test("FAILS when a genuinely new settings.<key> read is added", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const t = settings.new_thing;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /settings\.new_thing/);
});

test("PASSES when a read is removed (subset of baseline)", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP", "server/lib/a.ts\tprocess.env.GONE"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
});


test("FAILS when a new env read reaches env through an aliased binding", () => {
  // `const e = process.env; e.NEW_FLAG` — the literal `process.env.NEW_FLAG`
  // never appears, but `e` is typed NodeJS.ProcessEnv so the read must be caught.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "const e = process.env;\nexport const x = e.NEW_FLAG;\n" },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_FLAG/);
});

test("FAILS when a new env read reaches env through a defaulted parameter", () => {
  // `function f(env = process.env) { return env.NEW_FLAG }` — `env` defaults to
  // process.env, so it is typed NodeJS.ProcessEnv and the read must be caught.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export function f(env = process.env) {\n  return env.NEW_FLAG;\n}\n",
    },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_FLAG/);
});

test("FAILS when a new env read uses a constant key (resolved to the literal)", () => {
  // `process.env[SOME_CONST]` with SOME_CONST a string-literal constant — the
  // key is resolved to its literal value, so a NEW constant key is flagged.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        'const SOME_CONST = "NEW_RESOLVED";\nexport const y = process.env[SOME_CONST];\n',
    },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_RESOLVED/);
});

test("records a fully dynamic key once per file as process.env.<dynamic>", () => {
  // `process.env[name]` where `name` is a parameter cannot be resolved — it is
  // recorded as a single per-file `<dynamic>` signature, and a new one FAILS.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export function g(name: string) {\n  return process.env[name];\n}\n",
    },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.<dynamic>/);
});
