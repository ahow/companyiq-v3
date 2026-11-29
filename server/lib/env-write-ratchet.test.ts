// P1.3 — behavioural tests for the process.env WRITE gate
// (ci/check-env-writes.py + ci/env-write-scan.ts). These run in the
// non-quarantined CI suite and genuinely gate CI, exercising the gate against
// throwaway fixture trees so the real repo baseline is never touched.
//
// Required behaviours:
//   1. A brand-new write (process.env.X = ...) not in the baseline must FAIL,
//      naming the new signature.
//   2. A write already in the baseline must PASS (subset).
//   3. `delete process.env.X` is detected as a write.
//   4. `Object.assign(process.env, {...})` is detected as a write.
//   5. An aliased binding `const e = process.env; e.X = ...` is detected
//      (binding-aware — the alias resolves to the global; the literal
//      `process.env.X =` never appears).
//   6. A LOCAL copy `const e = { ...process.env }; e.X = ...` (and a parameter
//      typed NodeJS.ProcessEnv) is NOT flagged — it does not resolve to the
//      global process.env, so mutating it is harmless (global-vs-local).
//   7. Files under a `scripts/` segment and `*.test.ts` files are EXCLUDED
//      (the tests/scripts carve-out) — a write there does NOT fail the gate.
//   8. A READ (process.env.X) is NOT a write — reads never fail this gate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // server/lib/<file> -> repo root
const SCRIPT = join(REPO_ROOT, "ci", "check-env-writes.py");

/** Create a fixture repo root with the given source files + baseline. */
function fixture(files: Record<string, string>, baselineLines: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ewr-"));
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

test("FAILS when a brand-new process.env write is added (not in baseline)", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "process.env.NEW_WRITE = 'x';\n" },
    [], // empty baseline
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_WRITE =/);
});

test("PASSES when the only write is already in the baseline", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "process.env.ALLOWED = 'x';\n" },
    ["server/lib/a.ts\tprocess.env.ALLOWED ="],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
});

test("detects `delete process.env.X` as a write", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "delete process.env.GONE_FLAG;\n" },
    [],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /delete process\.env\.GONE_FLAG/);
});

test("detects `Object.assign(process.env, {...})` as a write", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "Object.assign(process.env, { FOO: '1' });\n" },
    [],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /Object\.assign\(process\.env\)/);
});

test("detects a write through an aliased binding (type-aware)", () => {
  // `const e = process.env; e.NEW_FLAG = ...` — the literal `process.env.NEW_FLAG`
  // never appears, but `e` is typed NodeJS.ProcessEnv so the write is caught.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "const e = process.env;\ne.NEW_FLAG = 'x';\n" },
    [],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_FLAG =/);
});

test("does NOT flag a write to a LOCAL {...process.env} copy (global vs local)", () => {
  // The env object built for fork()/spawn(): `const e = { ...process.env }; e.X = ...`.
  // `e` has type NodeJS.ProcessEnv but is a fresh object, NOT the global process.env,
  // so mutating it is harmless and must NOT fail the gate. This is the core
  // global-vs-local distinction (isGlobalProcessEnv) that type alone cannot make —
  // contrast with the aliased-binding test above, which IS caught.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "const e: NodeJS.ProcessEnv = { ...process.env };\n" +
        "e.CHILD_FLAG = 'x';\n" +
        "e['CHILD_FLAG2'] = 'y';\n" +
        "export const child = e;\n",
    },
    [], // empty baseline — if either write were flagged the gate would fail
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /CHILD_FLAG/);
});

test("does NOT flag a write to a parameter typed NodeJS.ProcessEnv (local, not global)", () => {
  // A helper that receives an env map and mutates it is operating on the caller's
  // object, not necessarily the global — the parameter does not resolve to the
  // global process.env, so it must NOT be flagged.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export function withFlag(e: NodeJS.ProcessEnv) {\n" +
        "  e.PARAM_FLAG = 'x';\n" +
        "  return e;\n" +
        "}\n",
    },
    [],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /PARAM_FLAG/);
});

test("EXCLUDES writes under a scripts/ segment and in *.test.ts (tests/scripts carve-out)", () => {
  const { root, baseline } = fixture(
    {
      "server/scripts/one-off.ts": "process.env.SCRIPT_WRITE = 'x';\n",
      "server/lib/a.test.ts": "process.env.TEST_WRITE = 'x';\n",
    },
    [], // nothing baselined; both writes must be ignored
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /SCRIPT_WRITE|TEST_WRITE/);
});

test("a plain READ of process.env is NOT a write (never fails the gate)", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const v = process.env.SOME_READ;\n" },
    [],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /SOME_READ/);
});
