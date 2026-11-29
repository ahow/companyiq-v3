// P1.3 — behavioural tests for the characterisation COVERAGE gate
// (ci/check-characterisation.py). Runs the gate against throwaway fixture
// manifests + char-test files so the real manifest/tests are never touched.
//
// Required behaviours:
//   1. A migrated id WITH a passing characterisation[<id>] test -> PASS.
//   2. A migrated id with NO characterisation test -> FAIL (named).
//   3. A migrated id whose characterisation[<id>] test FAILS -> FAIL (named).
//
// The fixture char-test files emit `characterisation[<id>]` node:test cases
// directly (passing or throwing) — they exercise the gate's TAP parsing + manifest
// cross-check without depending on the real characterise() helper.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // server/lib/<file> -> repo root
const SCRIPT = join(REPO_ROOT, "ci", "check-characterisation.py");

function fixture(charTestBody: string, manifestLines: string[]) {
  const root = mkdtempSync(join(tmpdir(), "chk-"));
  const testFile = join(root, "characterisation.test.ts");
  writeFileSync(testFile, charTestBody);
  const manifest = join(root, "migrated.txt");
  writeFileSync(manifest, manifestLines.join("\n") + "\n");
  return { root, manifest };
}

function runGate(root: string, manifest: string) {
  const res = spawnSync("python3", [SCRIPT, "--manifest", manifest, "--root", root], {
    encoding: "utf8",
  });
  return { status: res.status, out: (res.stdout || "") + (res.stderr || "") };
}

const PASS_AND_FAIL =
  'import { test } from "node:test";\n' +
  'test("characterisation[good_setting]", () => {});\n' +
  'test("characterisation[broken_setting]", () => { throw new Error("boom"); });\n';

test("PASSES when a migrated id has a passing characterisation test", () => {
  const { root, manifest } = fixture(PASS_AND_FAIL, ["good_setting"]);
  const { status, out } = runGate(root, manifest);
  assert.equal(status, 0, out);
});

test("FAILS when a migrated id has NO characterisation test", () => {
  const { root, manifest } = fixture(PASS_AND_FAIL, ["good_setting", "absent_setting"]);
  const { status, out } = runGate(root, manifest);
  assert.equal(status, 1, out);
  assert.match(out, /absent_setting/);
  assert.match(out, /NO passing characterisation test/);
});

test("FAILS when a migrated id's characterisation test FAILS", () => {
  const { root, manifest } = fixture(PASS_AND_FAIL, ["broken_setting"]);
  const { status, out } = runGate(root, manifest);
  assert.equal(status, 1, out);
  assert.match(out, /broken_setting/);
  assert.match(out, /FAILING/);
});
