#!/usr/bin/env bash
# P0.1 — tsc diagnostic baseline gate.
#
# The repo currently carries a standing backlog of TypeScript diagnostics. We do
# NOT want the CI gate to block every PR on that pre-existing backlog, but we DO
# want to stop the backlog from growing. So: count `error TS` diagnostics from
# `tsc --noEmit` and compare against the frozen baseline in ci/tsc-baseline.txt.
#
#   - count <= baseline  -> PASS (backlog frozen or improved)
#   - count  > baseline  -> FAIL (a new diagnostic was introduced)
#
# If you legitimately reduce the count, lower ci/tsc-baseline.txt to match so the
# improvement is locked in.
set -euo pipefail

cd "$(dirname "$0")/.."

BASELINE_FILE="ci/tsc-baseline.txt"
if [[ ! -f "$BASELINE_FILE" ]]; then
  echo "ERROR: $BASELINE_FILE not found" >&2
  exit 2
fi
BASELINE="$(tr -dc '0-9' < "$BASELINE_FILE")"
if [[ -z "$BASELINE" ]]; then
  echo "ERROR: $BASELINE_FILE does not contain a number" >&2
  exit 2
fi

# `tsc --noEmit` exits non-zero when diagnostics exist; we only care about the
# count, so capture output without letting set -e abort us.
TSC_OUTPUT="$(npx tsc --noEmit 2>&1 || true)"
COUNT="$(printf '%s\n' "$TSC_OUTPUT" | grep -cE 'error TS' || true)"

echo "tsc diagnostics: $COUNT (baseline: $BASELINE)"

if (( COUNT > BASELINE )); then
  echo "::error::tsc diagnostic count rose above baseline ($COUNT > $BASELINE)."
  echo "New type errors introduced by this change. Diagnostics follow:" >&2
  printf '%s\n' "$TSC_OUTPUT" | grep -E 'error TS' >&2 || true
  exit 1
fi

if (( COUNT < BASELINE )); then
  echo "Note: diagnostics ($COUNT) are below baseline ($BASELINE). Consider lowering ci/tsc-baseline.txt to lock in the improvement."
fi

echo "tsc baseline gate: PASS"
