#!/usr/bin/env bash
# P0.1 — non-quarantined test runner.
#
# Discovers every *.test.ts under server/ and shared/, EXCLUDES the paths listed
# in ci/quarantine.txt (already-failing files frozen at gate introduction), and
# runs the remainder with the project's test runner: `node --import tsx --test`.
#
# Requires (set by the CI workflow / local triage env):
#   DATABASE_URL     - Postgres connection string (integration tests import it)
#   REDIS_URL        - Redis connection string
#   AI_PROVIDER_MODE=mock (and/or MOCK_PROVIDERS=1 / LLM_MOCK=1)
#                    - forces the mock provider so NO test makes a paid call.
set -euo pipefail

cd "$(dirname "$0")/.."

QUARANTINE_FILE="ci/quarantine.txt"

# Build the exclusion set (strip comments / blanks).
declare -A QUARANTINED=()
if [[ -f "$QUARANTINE_FILE" ]]; then
  while IFS= read -r line; do
    line="${line%%#*}"
    line="$(echo "$line" | xargs || true)"
    [[ -z "$line" ]] && continue
    QUARANTINED["$line"]=1
  done < "$QUARANTINE_FILE"
fi

# Collect candidate test files.
mapfile -t ALL_TESTS < <(find server shared -name '*.test.ts' -type f 2>/dev/null | sort)

RUN_SET=()
SKIPPED=()
for f in "${ALL_TESTS[@]}"; do
  if [[ -n "${QUARANTINED[$f]:-}" ]]; then
    SKIPPED+=("$f")
  else
    RUN_SET+=("$f")
  fi
done

echo "Discovered ${#ALL_TESTS[@]} test files; quarantined ${#SKIPPED[@]}; running ${#RUN_SET[@]}."
if (( ${#SKIPPED[@]} > 0 )); then
  printf '  quarantined (skipped): %s\n' "${SKIPPED[@]}"
fi

if (( ${#RUN_SET[@]} == 0 )); then
  echo "ERROR: no test files to run" >&2
  exit 2
fi

# Run the whole non-quarantined set in one node:test invocation so a single
# non-zero exit fails CI.
exec node --import tsx --test "${RUN_SET[@]}"
