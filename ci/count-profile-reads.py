#!/usr/bin/env python3
"""P1.3 — ScoringProfile read SIGNATURE gate (a LIST gate, not a count gate).

Finds setting reads that still happen OUTSIDE the ScoringProfile loader — every
`process.env.*` read and every per-workspace `settings.<key>` read in server/
and shared/ (excluding tests, fixtures and the loader package itself) — and
compares the SET of their SIGNATURES against a committed baseline.

A signature is  `<relative file>\t<canonical token>`, e.g.
    server/lib/analyzer.ts\tprocess.env.SCORING_SELF_CONSISTENCY
    server/lib/ai-providers.ts\tsettings.mistral_model

WHY A LIST GATE (not a count gate) — mirrors ci/check-tsc-baseline.sh:
  A bare count let one read be silently SWAPPED for another (remove one, add
  one -> count unchanged -> PASS), so a genuinely new un-migrated read slipped
  in undetected. This gate instead:
    - PASS  if the current signature set is a SUBSET of the baseline
            (reads removed = migration progress, always fine — even if a
             different read is added in the same change the NEW one still fails).
    - FAIL  if ANY signature is present now that is NOT in the baseline,
            printing exactly the new signature(s).

WHAT IS NOT A VIOLATION (excluded from the signature set):
  - `settings.scoringProfile` — reading the RESOLVED profile is the TARGET
    pattern we are migrating code TOWARDS, not a raw setting read.
  - profile accessor CALLS — `resolveProfile(...)`, `resolveScoringKnobs(...)`,
    `resolveSetting(...)`, `resolveProfileId(...)`, `resolveCascadeV2On(...)`.
    These are function calls, not `process.env.*` / `settings.*` member reads,
    so the read regexes never match them; they are listed here for clarity.

COMMENTS ARE IGNORED: // line comments and /* block */ comments are stripped
(string literals are preserved) before matching, so a read mentioned in a
comment is never counted.

The goal is to drive the signature set to empty over later PRs as call sites
migrate to `resolveProfile(...)`; when a signature is resolved, drop it from the
baseline to lock the win.

  Run:    python3 ci/count-profile-reads.py                 # gate (CI)
          python3 ci/count-profile-reads.py --write-baseline
          python3 ci/count-profile-reads.py --root DIR --baseline FILE  # tests

── BASELINE GOVERNANCE (stop-and-ask) ───────────────────────────────────────
  ci/profile-read-baseline.txt is a BASELINE file. Per the project rule, any
  change to a baseline file (profile-read-baseline.txt, tsc-baseline-errors.txt,
  quarantine.txt) is STOP-AND-ASK: it is listed in the PR description for the
  maintainer's explicit approval and is NOT raised autonomously. This script
  therefore never rewrites the baseline on a normal run — only `--write-baseline`
  does, and that output must be reviewed and approved before merge.
"""
import re
import os
import sys
import glob
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.dirname(HERE)
DEFAULT_BASELINE = os.path.join(HERE, "profile-read-baseline.txt")

# The loader package is the ONE place setting reads are allowed — exclude it.
EXCLUDE_DIR = os.path.join("server", "lib", "scoring-profile")

# Reading the resolved profile is the migration TARGET, not a violation.
EXCLUDED_TOKENS = {"settings.scoringProfile"}

# ── ENV READS are now TYPE-AWARE ──────────────────────────────────────────────
# The `process.env.*` signatures are produced by ci/profile-read-scan.ts (the
# TypeScript compiler API), NOT by regex here. The checker flags every property
# read on a value typed NodeJS.ProcessEnv — including aliased bindings
# (`const e = process.env; e.X`), defaulted params
# (`function f(env = process.env) { env.X }`), constant keys
# (`process.env[CONST]`, resolved to the literal) and fully dynamic keys
# (`process.env[name]`, recorded once per file as `process.env.<dynamic>`).
# This file shells out to that scanner and unions its env signatures with the
# per-workspace `settings.<key>` signatures below. See env_signatures().
ENV_SCAN = os.path.join(HERE, "profile-read-scan.ts")

# per-workspace settings map reads: settings.foo_bar / settings["foo_bar"]
WS_RE = re.compile(r"\bsettings\.([a-z][a-zA-Z0-9_]*)")
WS_BR_RE = re.compile(r"\bsettings\[\s*['\"]([a-z_][a-zA-Z0-9_]*)['\"]\s*\]")


def strip_comments(s):
    """Remove // and /* */ comments while preserving string literals.

    String contents are kept so bracket reads like process.env["FOO"] and
    settings["bar"] still match; a `//` inside a string is NOT a comment.
    """
    out = []
    i, n = 0, len(s)
    state = "code"  # code | line | block | squote | dquote | backtick
    while i < n:
        c = s[i]
        nxt = s[i + 1] if i + 1 < n else ""
        if state == "code":
            if c == "/" and nxt == "/":
                state = "line"; i += 2; continue
            if c == "/" and nxt == "*":
                state = "block"; i += 2; continue
            if c == "'":
                state = "squote"; out.append(c); i += 1; continue
            if c == '"':
                state = "dquote"; out.append(c); i += 1; continue
            if c == "`":
                state = "backtick"; out.append(c); i += 1; continue
            out.append(c); i += 1; continue
        if state == "line":
            if c == "\n":
                state = "code"; out.append(c)
            i += 1; continue
        if state == "block":
            if c == "*" and nxt == "/":
                state = "code"; i += 2; continue
            if c == "\n":
                out.append(c)  # keep line structure
            i += 1; continue
        # inside a string literal
        out.append(c)
        if c == "\\":
            if i + 1 < n:
                out.append(s[i + 1]); i += 2; continue
        if (state == "squote" and c == "'") or \
           (state == "dquote" and c == '"') or \
           (state == "backtick" and c == "`"):
            state = "code"
        i += 1
    return "".join(out)


def source_files(root):
    files = []
    for base in ("server", "shared"):
        for f in glob.glob(os.path.join(root, base, "**", "*.ts"), recursive=True):
            rel = os.path.relpath(f, root)
            if f.endswith(".test.ts") or "__fixtures__" in f:
                continue
            if rel.startswith(EXCLUDE_DIR):
                continue
            files.append(f)
    # sorted -> deterministic across machines
    return sorted(files)


def env_signatures(root):
    """Type-aware `process.env.*` signatures from ci/profile-read-scan.ts.

    The TypeScript compiler API resolves the true type of every member read, so
    aliased bindings / defaulted params / constant & dynamic keys are all caught
    (regex could only see the literal `process.env.X`). Each line is already a
    `relpath\\ttoken` signature. A non-zero exit here is a HARD FAIL (exit 2) —
    we must never silently drop env coverage.
    """
    try:
        proc = subprocess.run(
            ["node", "--import", "tsx", ENV_SCAN, "--root", root],
            cwd=DEFAULT_ROOT, capture_output=True, text=True,
        )
    except FileNotFoundError:
        print("::error::node not found — the type-aware env scanner requires Node + tsx",
              file=sys.stderr)
        sys.exit(2)
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr)
        print("::error::ci/profile-read-scan.ts failed (exit %d)" % proc.returncode,
              file=sys.stderr)
        sys.exit(2)
    return {ln for ln in proc.stdout.splitlines() if ln.strip()}


def settings_signatures(root):
    """Textual per-workspace `settings.<key>` signatures (comments stripped)."""
    sigs = set()
    for f in source_files(root):
        rel = os.path.relpath(f, root)
        with open(f) as fh:
            text = strip_comments(fh.read())
        tokens = set()
        for name in WS_RE.findall(text) + WS_BR_RE.findall(text):
            tokens.add("settings." + name)
        for tok in tokens:
            if tok in EXCLUDED_TOKENS:
                continue
            sigs.add("%s\t%s" % (rel, tok))
    return sigs


def signatures(root):
    """Sorted, de-duplicated `relpath\\ttoken` set: type-aware env ∪ settings."""
    return sorted(env_signatures(root) | settings_signatures(root))


def read_baseline(path):
    if not os.path.exists(path):
        return None
    with open(path) as fh:
        return sorted({ln.rstrip("\n") for ln in fh if ln.strip() and not ln.lstrip().startswith("#")})


def main(argv):
    root = DEFAULT_ROOT
    baseline_file = DEFAULT_BASELINE
    write = False
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--write-baseline":
            write = True
        elif a == "--root":
            i += 1; root = os.path.abspath(argv[i])
        elif a == "--baseline":
            i += 1; baseline_file = os.path.abspath(argv[i])
        else:
            print("unknown arg: %s" % a, file=sys.stderr)
            return 2
        i += 1

    current = signatures(root)

    if write:
        with open(baseline_file, "w") as fh:
            fh.write("\n".join(current) + ("\n" if current else ""))
        print("wrote %d signatures to %s" % (len(current), baseline_file))
        return 0

    baseline = read_baseline(baseline_file)
    print("profile-read signatures: current=%d baseline=%s"
          % (len(current), "missing" if baseline is None else len(baseline)))
    if baseline is None:
        print("::error::%s missing — run: python3 ci/count-profile-reads.py --write-baseline"
              % baseline_file)
        return 2

    baseline_set = set(baseline)
    current_set = set(current)
    new = sorted(current_set - baseline_set)
    removed = sorted(baseline_set - current_set)

    if new:
        print("::error::new profile-read signature(s) not in the baseline:")
        for s in new:
            print("  + " + s.replace("\t", "  "))
        print("A setting read was added outside the ScoringProfile loader.")
        print("Migrate it to resolveProfile(...). If intentional, the baseline must")
        print("change — baseline changes are STOP-AND-ASK: list it in the PR")
        print("description for maintainer approval (do not raise it autonomously).")
        return 1

    if removed:
        print("profile-read signature(s) resolved (consider dropping from baseline):")
        for s in removed:
            print("  - " + s.replace("\t", "  "))

    print("profile-read ratchet: PASS (current signature set is a subset of the baseline)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
