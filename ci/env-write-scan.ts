#!/usr/bin/env node --import tsx
/**
 * P1.3 — environment-WRITE gate (TypeScript compiler API).
 *
 * The read ratchet (ci/profile-read-scan.ts + ci/count-profile-reads.py) tracks
 * READS of process.env. This gate is its complement: it fails CI on any NEW WRITE
 * to process.env in PRODUCTION code — mutating the global environment at runtime is
 * exactly the anti-pattern the ScoringProfile work is removing (e.g. the concurrent
 * scoring path formerly set `process.env.SCORING_SELF_CONSISTENCY` per call). A
 * profile is passed explicitly; it must never be smuggled through process.env.
 *
 * WRITE FORMS DETECTED (type-aware AND binding-aware): a write is flagged ONLY when
 * the written object RESOLVES to the GLOBAL `process.env` (ts-env-ast.ts::
 * isGlobalProcessEnv). A write to a LOCAL copy that merely has type NodeJS.ProcessEnv
 * (`const e = { ...process.env }; e.X = ...`, the env built for fork()/spawn()) is
 * NOT flagged; an aliased binding of the global itself (`const e = process.env;
 * e.X = ...`) IS flagged (its declaration chains back to the global):
 *   process.env.X = ...          -> token `process.env.X =`
 *   process.env["X"] = ...       -> token `process.env.X =`
 *   process.env[CONST] = ...     -> const resolved to its literal
 *   process.env[expr] = ...      -> token `process.env.<dynamic> =`
 *   delete process.env.X         -> token `delete process.env.X`
 *   Object.assign(process.env,…) -> token `Object.assign(process.env)` (per call site)
 *
 * SCOPE (the "tests and scripts" carve-out the gate requires): server/ and shared/
 * *.ts, EXCLUDING
 *   - *.test.ts                      (tests may set env freely)
 *   - __fixtures__/                  (test fixtures)
 *   - any `scripts/` path segment    (one-off scripts, e.g. server/scripts/*)
 *   - ci/                            (CI tooling; not under server/shared anyway)
 *   - server/lib/scoring-profile/    (the loader package)
 *   - EXCLUDE_FILES (below)          (script-like harness kept under server/lib/)
 * Mirrors the read ratchet's exclusion philosophy, plus the explicit tests/scripts
 * carve-out for env writes.
 *
 * OUTPUT: one `<relative file>\t<token>` signature per unique write, sorted. This
 * file only PRINTS signatures; the baseline diff / gate lives in
 * ci/check-env-writes.py (which shells out to this scanner), mirroring how
 * count-profile-reads.py drives profile-read-scan.ts.
 *
 *   node --import tsx ci/env-write-scan.ts            # scan the repo
 *   node --import tsx ci/env-write-scan.ts --root DIR # scan a fixture tree
 */
import ts from "typescript";
import path from "path";
import fs from "fs";
import { isWrite, resolveKey, isGlobalProcessEnv } from "./ts-env-ast.js";

const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const EXCLUDE_DIR = path.join("server", "lib", "scoring-profile");
const SCAN_BASES = ["server", "shared"];

/**
 * Manually-run trial harness that lives under server/lib/ for historical reasons
 * but is script-like: it is invoked directly (`npx tsx server/lib/trial-railway-driver.ts`)
 * and never imported by production code, so its global-process.env mutations
 * (Object.assign(process.env, …) + process.env.INT_PDF_URL = …) are the same kind
 * of one-off setup the `scripts/` carve-out already permits. It is excluded here by
 * path rather than moved to server/scripts/, because the move would relocate its 10
 * baselined profile-READ signatures to a new path and break the frozen read ratchet
 * (ci/profile-read-baseline.txt). Same scope effect, no read-baseline churn.
 */
const EXCLUDE_FILES = new Set([path.join("server", "lib", "trial-railway-driver.ts")]);

function parseArgs(argv: string[]): { root: string } {
  let root = REPO_ROOT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") {
      root = path.resolve(argv[++i]);
    } else {
      process.stderr.write(`unknown arg: ${argv[i]}\n`);
      process.exit(2);
    }
  }
  return { root };
}

/** .ts files under server/ and shared/, excluding tests, fixtures, scripts, ci
 *  and the loader package. */
function scanFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules") continue;
        walk(p);
      } else if (p.endsWith(".ts")) {
        const rel = path.relative(root, p);
        const segs = rel.split(path.sep);
        if (p.endsWith(".test.ts")) continue;
        if (segs.includes("__fixtures__")) continue;
        if (segs.includes("scripts")) continue; // one-off scripts carve-out
        if (segs[0] === "ci") continue;
        if (rel.startsWith(EXCLUDE_DIR + path.sep)) continue;
        if (EXCLUDE_FILES.has(rel)) continue; // explicit script-like harness carve-out
        out.push(p);
      }
    }
  };
  for (const base of SCAN_BASES) walk(path.join(root, base));
  return out.sort();
}

/** Is this call `Object.assign(<arg0>, ...)`? Returns the first argument if so. */
function objectAssignTarget(n: ts.CallExpression): ts.Expression | undefined {
  const callee = n.expression;
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Object" &&
    callee.name.text === "assign" &&
    n.arguments.length >= 1
  ) {
    return n.arguments[0];
  }
  return undefined;
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const cfgPath = ts.findConfigFile(REPO_ROOT, ts.sys.fileExists, "tsconfig.json");
  if (!cfgPath) {
    process.stderr.write("tsconfig.json not found\n");
    process.exit(2);
  }
  const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile).config;
  const parsed = ts.parseJsonConfigFileContent(cfg, ts.sys, REPO_ROOT);

  const toScan = scanFiles(root);
  const scanSet = new Set(toScan.map((f) => path.resolve(f)));

  const isRepoRoot = path.resolve(root) === REPO_ROOT;
  const programFiles = isRepoRoot ? parsed.fileNames : toScan;

  const program = ts.createProgram(programFiles, { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();

  const sigs = new Set<string>();
  for (const abs of scanSet) {
    const sf = program.getSourceFile(abs);
    if (!sf) continue;
    const rel = path.relative(root, abs);
    const visit = (n: ts.Node) => {
      // assignment / delete writes: process.env.X = ... , delete process.env.X
      if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        if (isWrite(n) && isGlobalProcessEnv(checker, n.expression)) {
          const key = resolveKey(n, checker);
          const isDelete = n.parent && ts.isDeleteExpression(n.parent);
          sigs.add(
            isDelete
              ? `${rel}\tdelete process.env.${key}`
              : `${rel}\tprocess.env.${key} =`,
          );
        }
      }
      // Object.assign(process.env, {...}) — a bulk write.
      if (ts.isCallExpression(n)) {
        const target = objectAssignTarget(n);
        if (target && isGlobalProcessEnv(checker, target)) {
          sigs.add(`${rel}\tObject.assign(process.env)`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  const lines = Array.from(sigs).sort();
  process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
}

main();
