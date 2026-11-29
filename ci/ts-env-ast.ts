// P1.3 — shared TypeScript-compiler-API primitives for the env scanners.
//
// Extracted from ci/profile-read-scan.ts so BOTH the READ ratchet
// (ci/profile-read-scan.ts) and the WRITE gate (ci/env-write-scan.ts) share one
// implementation of "is this a write?", "what key?", and "is the object typed
// NodeJS.ProcessEnv?". A single source of truth means the two gates are exact
// complements — a member access on process.env is either a read (ratchet) or a
// write (gate), never both, decided by the same `isWrite` predicate.

import ts from "typescript";

/** Is this member access a WRITE (assignment target / delete operand), not a read?
 *
 *   process.env.X = ...        -> true  (left of an `=` binary expression)
 *   process.env["X"] = ...     -> true
 *   delete process.env.X       -> true  (operand of a delete expression)
 *   process.env.X              -> false (plain read)
 */
export function isWrite(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean {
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

/** Resolve the env key named by a member access:
 *   obj.KEY                      -> "KEY"
 *   obj["KEY"]                   -> "KEY"
 *   obj[CONST] (string-literal-typed const) -> that literal
 *   anything else (param / expr) -> "<dynamic>"
 */
export function resolveKey(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  checker: ts.TypeChecker,
): string {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const arg = node.argumentExpression;
  if (arg && ts.isStringLiteralLike(arg)) return arg.text;
  if (arg) {
    const t = checker.getTypeAtLocation(arg);
    if (t.isStringLiteral && t.isStringLiteral()) return t.value;
  }
  return "<dynamic>";
}

/** Is the TYPE of `expr` `NodeJS.ProcessEnv`? This is what makes the scanners
 *  type-aware: it is true for `process.env`, for an aliased binding
 *  (`const e = process.env`), and for a defaulted param
 *  (`function f(env = process.env)`), wherever the value flows. */
export function isProcessEnvType(checker: ts.TypeChecker, expr: ts.Expression): boolean {
  let s = "";
  try {
    s = checker.typeToString(checker.getTypeAtLocation(expr));
  } catch {
    s = "";
  }
  return s === "ProcessEnv" || s === "NodeJS.ProcessEnv";
}

/** Is `expr` the GLOBAL Node `process` object (as in `process.env`)?
 *  Accepts the bare global `process` (type `Process` / `NodeJS.Process`) and
 *  `globalThis.process`. Rejects a local variable that merely shadows the name. */
function isNodeProcessObject(checker: ts.TypeChecker, expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "process") {
    let s = "";
    try {
      s = checker.typeToString(checker.getTypeAtLocation(expr));
    } catch {
      s = "";
    }
    return s === "Process" || s === "NodeJS.Process";
  }
  // globalThis.process / global.process
  if (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "process" &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "globalThis" || expr.expression.text === "global")
  ) {
    return true;
  }
  return false;
}

/** Does `expr` resolve to the GLOBAL `process.env` binding — as opposed to a LOCAL
 *  copy/variable that merely has type `NodeJS.ProcessEnv`?
 *
 *  Used by the WRITE gate: a write to the global environment is the anti-pattern we
 *  police, but a write to a fresh copy (`const e = { ...process.env }; e.X = ...`,
 *  the env object built for `fork()`/`spawn()`) is harmless and must NOT be flagged.
 *  Type alone cannot tell them apart (both are `ProcessEnv`), so we resolve the
 *  written object through its symbol/declaration:
 *
 *    process.env.X = ...                          -> true  (direct global access)
 *    const e = process.env;      e.X = ...        -> true  (alias of the global)
 *    const e = { ...process.env }; e.X = ...      -> FALSE (fresh copy)
 *    const e = structuredClone(process.env); ...  -> FALSE (fresh copy)
 *    function f(env = process.env) { env.X = ... } -> FALSE (parameter: a caller may
 *                                                     pass a copy, so a write to the
 *                                                     binding is not *definitely* global)
 */
export function isGlobalProcessEnv(
  checker: ts.TypeChecker,
  expr: ts.Expression,
  depth = 0,
): boolean {
  if (depth > 16) return false;
  // Direct: process.env  (or process["env"], globalThis.process.env)
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "env") {
    return isNodeProcessObject(checker, expr.expression);
  }
  if (
    ts.isElementAccessExpression(expr) &&
    expr.argumentExpression &&
    ts.isStringLiteralLike(expr.argumentExpression) &&
    expr.argumentExpression.text === "env"
  ) {
    return isNodeProcessObject(checker, expr.expression);
  }
  // Aliased binding: `const e = process.env; e.X = ...` — resolve the declaration
  // and recurse into its initializer. A fresh object literal / spread / call result
  // is NOT the global, so the recursion returns false for copies.
  if (ts.isIdentifier(expr)) {
    const sym = checker.getSymbolAtLocation(expr);
    const decls = sym?.getDeclarations() ?? [];
    for (const d of decls) {
      // A `const e = <init>` alias chains to its initializer; a parameter binding
      // (even one defaulting to process.env) is treated as NOT global — see doc above.
      if (ts.isVariableDeclaration(d) && d.initializer && !ts.isParameter(d)) {
        return isGlobalProcessEnv(checker, d.initializer, depth + 1);
      }
    }
    return false;
  }
  return false;
}
