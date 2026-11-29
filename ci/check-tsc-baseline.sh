#!/usr/bin/env bash
# P0.1 / ItemA — tsc diagnostic baseline gate (LIST / signature gate).
#
# WHY A LIST GATE (not a count gate):
#   The repo carries a standing backlog of pre-existing TypeScript diagnostics.
#   A COUNT gate (the old behaviour) had two defects:
#     1. The stored count (65) was captured on a developer machine with a warm /
#        edited node_modules. A CLEAN `npm ci` install produces 66 `error TS`
#        diagnostics, so the count gate FAILED on GitHub for every PR even though
#        no new error was introduced — a false merge blocker.
#     2. A count gate lets one error be silently SWAPPED for another (remove one,
#        add one → count unchanged → PASS) so a genuinely new type error slips in.
#
#   This gate instead compares the SET of error SIGNATURES against a committed
#   baseline captured from a CLEAN install:
#     - PASS  if the current signature set is a SUBSET of the baseline
#             (errors removed = improvement, always fine).
#     - FAIL  if ANY signature is present now that is NOT in the baseline,
#             printing exactly the new signature(s).
#
# SIGNATURE normalization (must match how the baseline was generated):
#   A tsc diagnostic line looks like:
#       path/to/file.ts(LINE,COL): error TS1234: message
#   The signature strips the volatile parts so it is stable across machines and
#   across unrelated line-number churn:
#     - drop the (LINE,COL)             -> line/column numbers are not part of the signature
#     - strip the absolute repo-root prefix -> keep the file-RELATIVE path
#     - keep: relative path + TS error code + message
#     - sort -u                         -> deterministic, de-duplicated set
#
# ─── HOW TO RE-BASELINE (legitimate tsc / dependency-version drift) ───────────
#   If a TypeScript or @types upgrade changes the standing backlog, regenerate the
#   baseline FROM A CLEAN INSTALL so it reflects what CI actually sees:
#
#     rm -rf node_modules && npm ci
#     bash ci/check-tsc-baseline.sh --write-baseline
#
#   (or regenerate from a CI Actions log: copy the "tsc diagnostics" block the
#    gate prints on failure into the normaliser — the --write-baseline path runs
#    `tsc` itself, so the simplest route is to re-run it on a clean install.)
#   Review the diff to ci/tsc-baseline-errors.txt, confirm every added signature
#   is genuinely a pre-existing/tooling diagnostic (NOT a real new error from the
#   change), and commit it in its own clearly-described commit.
#
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

BASELINE_FILE="ci/tsc-baseline-errors.txt"      # the LIST gate (authoritative)
COUNT_FILE="ci/tsc-baseline.txt"                # legacy count, informational only

# Normalize raw tsc output into a sorted, de-duplicated set of signatures.
# Reads raw tsc text on stdin, writes signatures on stdout.
normalise_signatures() {
  grep -E ': error TS' \
    | sed -E 's/\(([0-9]+),([0-9]+)\)//' \
    | sed "s#${ROOT}/##g" \
    | sort -u
}

# `tsc --noEmit` exits non-zero when diagnostics exist; capture output without
# letting set -e abort us.
TSC_OUTPUT="$(npx tsc --noEmit 2>&1 || true)"

# --- re-baseline mode ---------------------------------------------------------
if [[ "${1:-}" == "--write-baseline" ]]; then
  printf '%s\n' "$TSC_OUTPUT" | normalise_signatures > "$BASELINE_FILE"
  COUNT="$(printf '%s\n' "$TSC_OUTPUT" | grep -cE 'error TS' || true)"
  printf '%s\n' "$COUNT" > "$COUNT_FILE"
  echo "Wrote $(wc -l < "$BASELINE_FILE" | tr -d ' ') signatures to $BASELINE_FILE (raw count: $COUNT)."
  echo "Review the diff and commit it in its own re-baseline commit."
  exit 0
fi

if [[ ! -f "$BASELINE_FILE" ]]; then
  echo "ERROR: $BASELINE_FILE not found. Generate it with: bash ci/check-tsc-baseline.sh --write-baseline" >&2
  exit 2
fi

CURRENT_SIGS="$(printf '%s\n' "$TSC_OUTPUT" | normalise_signatures)"
RAW_COUNT="$(printf '%s\n' "$TSC_OUTPUT" | grep -cE 'error TS' || true)"
BASELINE_COUNT="$(wc -l < "$BASELINE_FILE" | tr -d ' ')"
CURRENT_COUNT="$(printf '%s\n' "$CURRENT_SIGS" | grep -cE ': error TS' || true)"

echo "tsc signatures: current=$CURRENT_COUNT baseline=$BASELINE_COUNT (raw error lines: $RAW_COUNT)"

# NEW signatures = current signatures NOT present in the baseline.
# `comm -13 baseline current` prints lines unique to the current set (both sorted).
NEW_SIGS="$(comm -13 "$BASELINE_FILE" <(printf '%s\n' "$CURRENT_SIGS"))"

if [[ -n "$NEW_SIGS" ]]; then
  echo "::error::tsc introduced NEW type-error signature(s) not in the baseline."
  echo "New type errors introduced by this change:" >&2
  printf '%s\n' "$NEW_SIGS" | sed 's/^/  + /' >&2
  echo "" >&2
  echo "If this is a legitimate tooling/version drift (not a real new error), re-baseline:" >&2
  echo "  rm -rf node_modules && npm ci && bash ci/check-tsc-baseline.sh --write-baseline" >&2
  exit 1
fi

# Report any REMOVED signatures (informational — an improvement to lock in).
REMOVED_SIGS="$(comm -23 "$BASELINE_FILE" <(printf '%s\n' "$CURRENT_SIGS"))"
if [[ -n "$REMOVED_SIGS" ]]; then
  echo "Note: the following baseline signature(s) are now resolved — consider re-baselining to lock in the improvement:"
  printf '%s\n' "$REMOVED_SIGS" | sed 's/^/  - /'
fi

echo "tsc baseline gate: PASS (current signature set is a subset of the baseline)"
