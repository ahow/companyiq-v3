#!/usr/bin/env node --import tsx
/**
 * P1.3 — TYPE-AWARE environment-read scanner (TypeScript compiler API).
 *
 * The previous ratchet matched only the LITERAL text `process.env.X` and
 * `process.env["X"]`. It missed every read that reaches the env through a
 * differently-named binding or a computed key:
 *
 *   const e = process.env;        e.NEW_FLAG                 // aliased binding
 *   function f(env = process.env) { return env.NEW_FLAG }    // defaulted param
 *   process.env[SOME_CONST]                                  // key via a const
 *   process.env[name]                                        // fully dynamic key
 *
 * (That blind spot hid the 12 analyzer reads that moved into
 * resolveAnalysisSettings(settings, env: NodeJS.ProcessEnv = process.env).)
 *
 * This scanner instead asks the TYPE CHECKER: for every property/element read
 * `obj.KEY` / `obj[expr]`, is the TYPE of `obj` `NodeJS.ProcessEnv`? If so it is
 * an env read, wherever `obj` came from. It then resolves the key:
 *
 *   - `obj.KEY`                      -> KEY
 *   - `obj["KEY"]`                   -> KEY
 *   - `obj[CONST]` where CONST is a string-literal-typed constant -> that string
 *   - anything else (param, expr)    -> a single per-file `<dynamic>` signature
 *
 * Output: one `  <relative file>\t<token>  ` line per unique signature, where
 * token is `process.env.<KEY>` for a resolved key or `process.env.<dynamic>`
 * for a fully dynamic read. The object's binding name (process.env, env, e, ...)
 * is deliberately NOT part of the token: the same env var read in the same file
 * is one signature however it is reached, so existing signatures stay stable.
 *
 * SCOPE (matches ci/count-profile-reads.py): server/ and shared/ *.ts, excluding
 * *.test.ts, __fixtures__ and the loader package server/lib/scoring-profile/
 * (the ONE place reads are allowed). WRITES (`process.env.X = ...`,
 * `delete process.env.X`) are NOT reads and are skipped.
 *
 * This file only PRINTS env signatures; the settings side and the baseline diff
 * live in ci/count-profile-reads.py, which shells out to this scanner and unions
 * the two signature sets. Baseline changes remain stop-and-ask (see that file).
 *
 *   node --import tsx ci/profile-read-scan.ts            # scan the repo
 *   node --import tsx ci/profile-read-scan.ts --root DIR # scan a fixture tree
 */
import ts from "typescript";
import path from "path";
import fs from "fs";

const SCRIPT_DIR = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

// The loader package is the ONE place env/setting reads are allowed.
const EXCLUDE_DIR = path.join("server", "lib", "scoring-profile");
const SCAN_BASES = ["server", "shared"];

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

/** .ts files under server/ and shared/, excluding tests, fixtures and the loader. */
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
        if (p.endsWith(".test.ts")) continue;
        if (rel.split(path.sep).includes("__fixtures__")) continue;
        if (rel.startsWith(EXCLUDE_DIR + path.sep)) continue;
        out.push(p);
      }
    }
  };
  for (const base of SCAN_BASES) walk(path.join(root, base));
  return out.sort();
}

/** Is this access node a WRITE (assignment target / delete operand), not a read? */
function isWrite(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
  const p = node.parent;
  if (
    p &&
    ts.isBinaryExpression(p) &&
    p.left === node &&
    p.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    return true;
  }
  if (p && ts.isDeleteExpression(p)) return true;
  return false;
}

function resolveKey(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  checker: ts.TypeChecker,
): string {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const arg = node.argumentExpression;
  if (arg && ts.isStringLiteralLike(arg)) return arg.text;
  if (arg) {
    // Try to resolve a constant key (e.g. const X = "FOO"; process.env[X]).
    const t = checker.getTypeAtLocation(arg);
    if (t.isStringLiteral && t.isStringLiteral()) return t.value;
  }
  return "<dynamic>";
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

  // Real run (root == repo): build over the FULL program for accurate types.
  // Fixture run (custom root): build over just the fixture files (fast; the
  // `process`/NodeJS.ProcessEnv globals still resolve from the repo node_modules).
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
      if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        if (!isWrite(n)) {
          let typeStr = "";
          try {
            typeStr = checker.typeToString(checker.getTypeAtLocation(n.expression));
          } catch {
            typeStr = "";
          }
          if (typeStr === "ProcessEnv" || typeStr === "NodeJS.ProcessEnv") {
            const key = resolveKey(n, checker);
            sigs.add(`${rel}\tprocess.env.${key}`);
          }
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
