#!/usr/bin/env python3
"""P1.3 — ScoringProfile read ratchet.

Counts setting reads that still happen OUTSIDE the ScoringProfile loader, i.e.
every `process.env.*` read and every per-workspace `settings.<key>` read in
server/ and shared/ (excluding tests and the loader package itself).

This is a RATCHET, not a hard lint:
  - compares the count against the committed baseline in ci/profile-read-baseline.txt
  - FAILS only if the count RISES above baseline (a new un-migrated read sneaked in)
  - PASSES if it holds or falls; when it falls, lower the baseline to lock the win

The goal is to drive this number to zero over later PRs as call sites migrate to
`resolveProfile(...)`. Run:  python3 ci/count-profile-reads.py [--write-baseline]
"""
import re
import os
import sys
import glob

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASELINE_FILE = os.path.join(ROOT, "ci", "profile-read-baseline.txt")

# The loader package is the ONE place setting reads are allowed — exclude it.
EXCLUDE_DIR = os.path.join("server", "lib", "scoring-profile")

ENV_RE = re.compile(r"process\.env\.[A-Z][A-Z0-9_]*")
ENV_BR_RE = re.compile(r"process\.env\[\s*['\"][A-Z][A-Z0-9_]*['\"]\s*\]")
# per-workspace settings map reads: settings.foo_bar / settings["foo_bar"]
WS_RE = re.compile(r"\bsettings\.[a-z][a-zA-Z0-9_]*")
WS_BR_RE = re.compile(r"\bsettings\[\s*['\"][a-z_][a-zA-Z0-9_]*['\"]\s*\]")


def source_files():
    files = []
    for base in ("server", "shared"):
        for f in glob.glob(os.path.join(ROOT, base, "**", "*.ts"), recursive=True):
            rel = os.path.relpath(f, ROOT)
            if f.endswith(".test.ts") or "__fixtures__" in f:
                continue
            if rel.startswith(EXCLUDE_DIR):
                continue
            files.append(f)
    return files


def count_reads():
    total = 0
    for f in source_files():
        with open(f) as fh:
            for line in fh:
                total += len(ENV_RE.findall(line))
                total += len(ENV_BR_RE.findall(line))
                total += len(WS_RE.findall(line))
                total += len(WS_BR_RE.findall(line))
    return total


def read_baseline():
    if not os.path.exists(BASELINE_FILE):
        return None
    with open(BASELINE_FILE) as fh:
        digits = "".join(c for c in fh.read() if c.isdigit())
    return int(digits) if digits else None


def main():
    count = count_reads()
    if "--write-baseline" in sys.argv:
        with open(BASELINE_FILE, "w") as fh:
            fh.write(str(count) + "\n")
        print("wrote baseline:", count)
        return 0

    baseline = read_baseline()
    print("profile reads outside loader: %d (baseline: %s)" % (count, baseline))
    if baseline is None:
        print("::error::%s missing — run: python3 ci/count-profile-reads.py --write-baseline" % BASELINE_FILE)
        return 2
    if count > baseline:
        print("::error::profile-read count rose above baseline (%d > %d)." % (count, baseline))
        print("A new setting read was added outside the ScoringProfile loader.")
        print("Migrate it to resolveProfile(...), or if intentional, raise the baseline.")
        return 1
    if count < baseline:
        print("profile-read count FELL below baseline (%d < %d) — lower the baseline to lock it in." % (count, baseline))
    print("profile-read ratchet: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
