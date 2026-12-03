#!/usr/bin/env bash
# Evidence-deletion guard.
#
# WHY: release / regression evidence logs under the protected paths below are
# durable audit artefacts. A PR must never silently DELETE them (as happened once
# in commit e9dba02, which removed 41 tracked evidence .log files). This gate
# fails the build when the PR's diff vs the base branch deletes any tracked file
# under a protected evidence path, naming the offending files.
#
# SCOPE (deliberately narrow — only these trees are guarded, so ordinary source /
# doc deletions elsewhere are never blocked):
#   - deliverables/release-evidence/     (release-evidence, incl. release-items/
#                                         and regression-*/ evidence subtrees)
#   - docs/worker-isolation/evidence/    (worker-isolation regression evidence)
# These are exactly the directories the 41 restored evidence files live in.
#
# RANGE: deletions are detected on the PR's own changes vs the base branch using a
# three-dot diff (merge-base..HEAD), so only files THIS branch deletes count — a
# file already absent on the base branch does not trip the gate. Robust on GitHub
# `pull_request` events (fetches the base ref) and locally (defaults to origin/main).
set -euo pipefail

cd "$(dirname "$0")/.."

# Protected path prefixes (POSIX ERE, anchored at repo root).
PROTECTED_RE='^(deliverables/release-evidence/|docs/worker-isolation/evidence/)'

# ─── Resolve the base ref to diff against ────────────────────────────────────
# On GitHub PR events GITHUB_BASE_REF is the target branch name (e.g. "main").
# Elsewhere (local runs, branch pushes) fall back to origin/main.
BASE_REF=""
if [[ -n "${GITHUB_BASE_REF:-}" ]]; then
  # PR event: make sure the base branch tip is available, then use it.
  git fetch --no-tags --depth=0 origin "${GITHUB_BASE_REF}" 2>/dev/null \
    || git fetch --no-tags origin "${GITHUB_BASE_REF}" 2>/dev/null || true
  BASE_REF="origin/${GITHUB_BASE_REF}"
else
  git fetch --no-tags origin main 2>/dev/null || true
  BASE_REF="origin/main"
fi

# Verify the base ref resolves; if not, try a plain fetch of main as a last resort.
if ! git rev-parse --verify --quiet "${BASE_REF}^{commit}" >/dev/null; then
  git fetch --no-tags origin main 2>/dev/null || true
  BASE_REF="origin/main"
fi
if ! git rev-parse --verify --quiet "${BASE_REF}^{commit}" >/dev/null; then
  echo "::error::evidence-deletion guard could not resolve base ref '${BASE_REF}'." >&2
  exit 2
fi

echo "evidence-deletion guard: diffing HEAD against ${BASE_REF} (merge-base..HEAD)"

# ─── Collect files DELETED by this branch, restricted to protected paths ──────
# --diff-filter=D => deletions only. Three-dot => changes since the merge base.
DELETED="$(git diff --diff-filter=D --name-only "${BASE_REF}...HEAD" -- \
            'deliverables/release-evidence/' 'docs/worker-isolation/evidence/' \
            2>/dev/null || true)"

# Defensive second filter via the regex (in case the pathspec is ever widened).
OFFENDING="$(printf '%s\n' "${DELETED}" | grep -E "${PROTECTED_RE}" || true)"

if [[ -n "${OFFENDING}" ]]; then
  COUNT="$(printf '%s\n' "${OFFENDING}" | grep -cE . || true)"
  echo "::error::This PR deletes ${COUNT} protected evidence file(s). Evidence logs must not be removed." >&2
  echo "Deleted protected evidence files:" >&2
  printf '%s\n' "${OFFENDING}" | sed 's/^/  - /' >&2
  echo "" >&2
  echo "If a file genuinely must be removed, restore it and raise the change with the owner;" >&2
  echo "evidence under these paths is a durable audit artefact and is not deletable via CI." >&2
  exit 1
fi

echo "evidence-deletion guard: PASS (no protected evidence files deleted by this branch)"
