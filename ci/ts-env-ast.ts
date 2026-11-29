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
