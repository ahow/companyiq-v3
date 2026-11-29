#!/usr/bin/env bash
# ItemC — secret scanning gate.
#
# Runs three gitleaks passes with a PINNED gitleaks version so the behaviour of
# .gitleaks.toml (which relies on multiple scoped [[allowlists]], honoured only by
# gitleaks >= 8.22) is reproduced identically in CI and locally:
#
#   1. working-tree scan   (--no-git)              BLOCKING  — secrets in the tree now.
#   2. commit-range scan   (origin/main..HEAD)     BLOCKING  — secrets INTRODUCED by
#                                                              the commits on this branch.
#   3. full-history scan   (all commits)           NON-BLOCKING — pre-existing history
#                                                              findings are a manual
#                                                              purge decision (see
#                                                              ci/p0.2-provider-usage.md).
#
# Exit status is non-zero if EITHER blocking pass finds a leak.
#
# Env overrides:
#   GITLEAKS_VERSION   pinned version to use/install (default below)
#   BASE_REF           base ref for the commit-range pass (default origin/main)
set -euo pipefail

cd "$(dirname "$0")/.."

GITLEAKS_VERSION="${GITLEAKS_VERSION:-8.28.0}"
BASE_REF="${BASE_REF:-origin/main}"
CONFIG=".gitleaks.toml"

# ─── Expected SHA-256 of the pinned release tarballs ─────────────────────────
# Pinned alongside GITLEAKS_VERSION above. A tampered/corrupted download is
# rejected before extraction. When bumping GITLEAKS_VERSION, update both hashes
# from the release's gitleaks_<ver>_checksums.txt.
declare -A GITLEAKS_SHA256=(
  [x64]="a65b5253807a68ac0cafa4414031fd740aeb55f54fb7e55f386acb52e6a840eb"
  [arm64]="eff65261156100e5d94a6b3dec313d532fddfe19ae1590bf7a2b4f2699128356"
)

# ─── Ensure the pinned gitleaks is available ─────────────────────────────────
# If the installed gitleaks is missing or a different version, fetch the pinned
# release into the runner's temporary directory (outside the repo working tree,
# so the working-tree scan never reads it) so the config's allowlist semantics
# are exact.
need_install=1
if command -v gitleaks >/dev/null 2>&1; then
  have="$(gitleaks version 2>/dev/null | tr -d 'v[:space:]')"
  [ "$have" = "$GITLEAKS_VERSION" ] && need_install=0
fi

GITLEAKS_BIN="gitleaks"
if [ "$need_install" -eq 1 ]; then
  echo "[gitleaks-scan] installing pinned gitleaks v${GITLEAKS_VERSION}"
  bindir="${RUNNER_TEMP:-$(mktemp -d)}/gitleaks-${GITLEAKS_VERSION}"
  mkdir -p "$bindir"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) gl_arch="x64" ;;
    aarch64|arm64) gl_arch="arm64" ;;
    *) echo "[gitleaks-scan] unsupported arch: $arch" >&2; exit 2 ;;
  esac
  expected_sha="${GITLEAKS_SHA256[$gl_arch]:-}"
  if [ -z "$expected_sha" ]; then
    echo "[gitleaks-scan] no pinned SHA-256 for arch ${gl_arch}" >&2; exit 2
  fi
  url="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${gl_arch}.tar.gz"
  curl -sSL "$url" -o "$bindir/gitleaks.tar.gz"
  echo "${expected_sha}  ${bindir}/gitleaks.tar.gz" | sha256sum -c - \
    || { echo "[gitleaks-scan] FAIL: checksum mismatch for gitleaks tarball." >&2; exit 2; }
  tar xzf "$bindir/gitleaks.tar.gz" -C "$bindir" gitleaks
  rm -f "$bindir/gitleaks.tar.gz"
  GITLEAKS_BIN="$bindir/gitleaks"
fi

echo "[gitleaks-scan] using $("$GITLEAKS_BIN" version) with $CONFIG"

rc=0

# ─── Pass 1: working tree (BLOCKING) ─────────────────────────────────────────
echo "::group::gitleaks working-tree scan (blocking)"
if ! "$GITLEAKS_BIN" detect --no-git --source . --config "$CONFIG" --redact --verbose; then
  echo "[gitleaks-scan] FAIL: secret(s) found in the working tree." >&2
  rc=1
fi
echo "::endgroup::"

# ─── Pass 2: commit range origin/main..HEAD (BLOCKING) ───────────────────────
# Only the commits this branch introduces over main. Fails the build if any of
# those commits added a secret, even if it was later removed from the tree.
if git rev-parse --verify "$BASE_REF" >/dev/null 2>&1; then
  range="${BASE_REF}..HEAD"
  echo "::group::gitleaks commit-range scan ${range} (blocking)"
  if ! "$GITLEAKS_BIN" detect --config "$CONFIG" --redact --verbose \
        --log-opts="${range}"; then
    echo "[gitleaks-scan] FAIL: secret(s) introduced by commits in ${range}." >&2
    rc=1
  fi
  echo "::endgroup::"
else
  echo "[gitleaks-scan] NOTE: ${BASE_REF} not available; skipping commit-range scan." >&2
fi

# ─── Pass 3: full history (NON-BLOCKING) ─────────────────────────────────────
echo "::group::gitleaks full-history scan (non-blocking)"
if ! "$GITLEAKS_BIN" detect --config "$CONFIG" --redact --verbose; then
  echo "[gitleaks-scan] NOTE: pre-existing findings in full history (non-blocking)." \
       "See ci/p0.2-provider-usage.md for the purge decision." >&2
fi
echo "::endgroup::"

exit "$rc"
