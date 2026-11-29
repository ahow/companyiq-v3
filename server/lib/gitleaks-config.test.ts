import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ItemC tests — the gitleaks secret-scan config must be NARROW:
//   * a real secret in a normal SOURCE file is still caught;
//   * the document-provenance URL-token exception is scoped to the two exported
//     portfolio CSVs + one doc-URL test fixture ONLY (not "any *.csv", not "every
//     line in every file"), so the SAME token in any other path is still caught;
//   * the repo's own working tree is clean under the config.
//
// Secret-shaped fixtures are built by concatenation at runtime so THIS committed
// file contains no scannable secret (and the working-tree scan below stays clean).
//
// Requires a gitleaks >= 8.22 (multiple scoped [[allowlists]] with per-list
// `condition`). If none is found on PATH or in ./.ci-bin, the test SKIPS (passes
// with a notice) — the authoritative CI gate is ci/gitleaks-scan.sh, which installs
// a pinned gitleaks.

const REPO_ROOT = resolve(__dirname, "..", "..");
const CONFIG = join(REPO_ROOT, ".gitleaks.toml");
const CONFIG_TEXT = readFileSync(CONFIG, "utf8");

// Deterministic, prefix-based fixtures (not entropy-dependent). Split so the
// literal secret never appears in this source file.
const GCP_KEY = "AIza" + "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r";
const DOC_URL = `https://maps.googleapis.com/maps/api/js?key=${GCP_KEY}`;
const SLACK = "xoxb-" + "2411233012345-2411233012345-" + "a1b2c3d4e5f6g7h8i9j0k1l2";

let pass = 0;
let fail = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    pass++;
  } catch (e: any) {
    console.error(`  \u2717 ${name}: ${e?.message || e}`);
    fail++;
  }
}

function versionAtLeast(v: string, major: number, minor: number): boolean {
  const m = v.trim().replace(/^v/, "").split(".");
  const maj = Number(m[0] || 0);
  const min = Number(m[1] || 0);
  return maj > major || (maj === major && min >= minor);
}

function findGitleaks(): string | null {
  for (const bin of [join(REPO_ROOT, ".ci-bin", "gitleaks"), "gitleaks"]) {
    try {
      const v = execFileSync(bin, ["version"], { encoding: "utf8" });
      if (versionAtLeast(v, 8, 22)) return bin;
    } catch {
      /* not present / not runnable — try next */
    }
  }
  return null;
}

// Scan a directory tree; return the number of findings (0 = clean).
function scanCount(bin: string, dir: string, configPath: string): number {
  const report = join(tmpdir(), `gl-report-${Math.random().toString(36).slice(2)}.json`);
  try {
    execFileSync(
      bin,
      ["detect", "--no-git", "--source", dir, "--config", configPath, "--report-format", "json", "--report-path", report],
      { encoding: "utf8", stdio: "pipe" },
    );
  } catch {
    /* non-zero exit just means findings — the report is still written */
  }
  if (!existsSync(report)) return 0;
  const n = (JSON.parse(readFileSync(report, "utf8") || "[]") as unknown[]).length;
  rmSync(report, { force: true });
  return n;
}

// Write a one-file fixture tree at a given relative path and scan it.
function scanFixture(bin: string, relPath: string, content: string): number {
  const d = mkdtempSync(join(tmpdir(), "gl-itemc-"));
  try {
    const full = join(d, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    writeFileSync(join(d, ".gitleaks.toml"), CONFIG_TEXT);
    return scanCount(bin, d, join(d, ".gitleaks.toml"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

console.log("gitleaks config narrowing tests (ItemC)");

const bin = findGitleaks();
if (!bin) {
  console.log("  (skipped) no gitleaks >= 8.22 on PATH or in ./.ci-bin — gate enforced by ci/gitleaks-scan.sh");
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(0);
}

// A real ?key= Google URL in a NORMAL source file must be caught (the exact hole
// the old global-regex allowlist created).
test("?key= doc URL in a normal source file is caught", () => {
  assert.ok(scanFixture(bin, "server/x.ts", `const u = "${DOC_URL}";\n`) > 0, "expected >=1 finding");
});

// The SAME URL, placed at the allowlisted fixture path, must be suppressed —
// proving the exception is PATH-scoped (works) but only for the named path.
test("?key= doc URL at the allowlisted model-cost.test.ts path is suppressed", () => {
  assert.equal(scanFixture(bin, "server/lib/model-cost.test.ts", `chunk("x", "${DOC_URL}");\n`), 0);
});

// A different real secret (Slack bot token) in a normal source file is caught —
// the allowlist does not weaken detection of non-URL secrets.
test("slack bot token in a normal source file is caught", () => {
  assert.ok(scanFixture(bin, "server/y.ts", `const t = "${SLACK}";\n`) > 0, "expected >=1 finding");
});

// The repo's own working tree must be CLEAN under the narrowed config.
test("repo working tree is clean under the narrowed config", () => {
  assert.equal(scanCount(bin, REPO_ROOT, CONFIG), 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
