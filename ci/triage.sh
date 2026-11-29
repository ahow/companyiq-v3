#!/usr/bin/env bash
# One-shot test triage: run every *.test.ts individually, record pass/fail.
# Runs under the SAME environment the CI workflow provides: a real Postgres and
# Redis service, the schema pushed, and mock providers (zero paid calls).
# Writes results to ci/triage-results.tsv (file<TAB>status<TAB>seconds).
set -u
cd "$(dirname "$0")/.."
OUT=ci/triage-results.tsv
: > "$OUT"
export NODE_ENV=test
export DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@127.0.0.1:5432/ciqtest}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
# Force mock providers so NO test makes a paid LLM/search call.
export AI_PROVIDER_MODE=mock
export MOCK_PROVIDERS=1
export LLM_MOCK=1
mapfile -t FILES < <(find . -name '*.test.ts' -not -path './node_modules/*' | sort)
echo "Triaging ${#FILES[@]} test files..."
i=0
for f in "${FILES[@]}"; do
  i=$((i+1))
  start=$(date +%s)
  if timeout 180 node --import tsx --test "$f" >/dev/null 2>&1; then
    st=PASS
  else
    rc=$?
    if [ "$rc" = "124" ]; then st=TIMEOUT; else st=FAIL; fi
  fi
  end=$(date +%s)
  printf '%s\t%s\t%s\n' "$f" "$st" "$((end-start))" >> "$OUT"
  echo "[$i/${#FILES[@]}] $st  $f"
done
echo "DONE"
