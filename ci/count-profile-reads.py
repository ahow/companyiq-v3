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

── BASELINE GOVERNANCE — CATEGORY-AWARE STOP-AND-ASK (P1.3 follow-up 1) ──────
  The ratchet protects scoring DETERMINISM/METHODOLOGY, so a new read's
  governance now depends on WHAT it reads. Every setting is classified
  scoring_retrieval vs operational by ci/setting_classification.py (the same
  module gen-profile-registry.py uses to stamp each registry entry's `category`):

    scoring_retrieval — can change scoring math / measures / weights / model &
                        provider selection / prompts / retrieval behaviour /
                        verdict thresholds. A NEW such read FAILS the gate and is
                        STOP-AND-ASK: it must be listed in the PR for the
                        maintainer's explicit approval (as before, never raised
                        autonomously).
    operational       — pure infra/runtime (timeouts, pool sizes, drain/deadline
                        caps, concurrency, logging, proxy/credential plumbing,
                        build identity). A NEW such read is STILL TRACKED and
                        reported (never silently ignored) but PASSES the gate —
                        the baseline may be raised AUTONOMOUSLY (no maintainer
                        stop-and-ask). Update it with `--write-baseline`.

  A signature's bucket is looked up from registry.generated.ts's `category`
  (regenerated earlier in CI, so always fresh) and falls back to classify_name()
  for any read not in the registry (e.g. a brand-new read / settings.<key> /
  <dynamic>). The fallback default is scoring_retrieval (STRICT), so an
  unrecognised new read still trips stop-and-ask — mis-classification can only
  ever ask for MORE review, never less. Concretely: the two sink-drain.ts infra
  timeouts (SINK_DRAIN_DEADLINE_MS, SINK_POOL_END_CAP_MS) are operational, so a
  future operational-only increase passes; a new scoring/retrieval read still
  demands maintainer approval.

  `--write-baseline` still rewrites the WHOLE baseline (both buckets); for
  scoring/retrieval additions that write must be reviewed and approved before
  merge, for operational-only additions it may be committed autonomously.
"""
import re
import os
import sys
import glob
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
# Shared classification rule — the SAME module ci/gen-profile-registry.py uses to
# stamp each registry entry's `category`, so the registry and this gate can never
# disagree about what is operational vs scoring/retrieval.
from setting_classification import classify_name, SCORING_RETRIEVAL, OPERATIONAL, CAPACITY  # noqa: E402

DEFAULT_ROOT = os.path.dirname(HERE)
DEFAULT_BASELINE = os.path.join(HERE, "profile-read-baseline.txt")
# Generated registry carries the authoritative per-setting `category`. Loaded as
# the primary lookup for a signature's bucket; classify_name() is the fallback for
# any read not present in it (e.g. a brand-new read, a settings.<key>, <dynamic>).
DEFAULT_REGISTRY = os.path.join(DEFAULT_ROOT, "server", "lib", "scoring-profile",
                                "registry.generated.ts")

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


# ── Registry-backed category lookup ──────────────────────────────────────────
# Parse the AUTHORITATIVE per-setting `category` off registry.generated.ts so this
# gate and the generated registry can never disagree. CI regenerates the registry
# (deterministic-regen step) BEFORE this gate runs, so the map is always fresh.
_ENTRY_ENV_RE = re.compile(r'\benv:\s*"([^"]+)"')
_ENTRY_WSKEY_RE = re.compile(r'\bwsKey:\s*"([^"]+)"')
_ENTRY_CAT_RE = re.compile(r'\bcategory:\s*"([^"]+)"')


def load_registry_categories(path):
    """Return (env_cat, ws_cat): {ENV_NAME: category}, {ws_key: category}.

    Missing or unparsable registry -> two empty maps (classify_name() then governs
    every signature, i.e. the fixtures in the test-suite work with no registry).
    """
    env_cat, ws_cat = {}, {}
    if not path or not os.path.exists(path):
        return env_cat, ws_cat
    with open(path) as fh:
        for line in fh:
            cat = _ENTRY_CAT_RE.search(line)
            if not cat:
                continue
            cat = cat.group(1)
            m = _ENTRY_ENV_RE.search(line)
            if m:
                env_cat[m.group(1)] = cat
            m = _ENTRY_WSKEY_RE.search(line)
            if m:
                ws_cat[m.group(1)] = cat
    return env_cat, ws_cat


def signature_category(sig, env_cat, ws_cat):
    """Bucket a `relpath\\ttoken` signature into scoring_retrieval | operational | capacity.

      settings.<key>        -> registry ws category, else scoring_retrieval (strict:
                               per-workspace settings are the scoring/retrieval knobs)
      process.env.<dynamic> -> scoring_retrieval (unknowable key -> strict)
      process.env.NAME      -> registry env category, else classify_name(NAME)
    """
    token = sig.split("\t", 1)[1] if "\t" in sig else sig
    if token.startswith("settings."):
        key = token[len("settings."):]
        return ws_cat.get(key, SCORING_RETRIEVAL)
    if token.startswith("process.env."):
        name = token[len("process.env."):]
        if name == "<dynamic>":
            return SCORING_RETRIEVAL
        if name in env_cat:
            return env_cat[name]
        return classify_name(name)
    # Unknown token shape -> strict.
    return SCORING_RETRIEVAL


def main(argv):
    root = DEFAULT_ROOT
    baseline_file = DEFAULT_BASELINE
    registry_file = DEFAULT_REGISTRY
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
        elif a == "--registry":
            i += 1; registry_file = os.path.abspath(argv[i])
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

    # Split NEW signatures by category (registry-backed, classify_name fallback).
    env_cat, ws_cat = load_registry_categories(registry_file)
    new_scoring = [s for s in new if signature_category(s, env_cat, ws_cat) == SCORING_RETRIEVAL]
    new_operational = [s for s in new if signature_category(s, env_cat, ws_cat) == OPERATIONAL]
    new_capacity = [s for s in new if signature_category(s, env_cat, ws_cat) == CAPACITY]

    # Operational-only new reads are STILL tracked/reported (nothing silently
    # ignored) but are allowed AUTONOMOUSLY — no maintainer stop-and-ask. The
    # baseline must still be updated (--write-baseline) so the ratchet stays tight.
    if new_operational:
        print("profile-read ratchet: %d NEW OPERATIONAL signature(s) "
              "(infra/runtime — allowed autonomously, no maintainer approval):"
              % len(new_operational))
        for s in new_operational:
            print("  + " + s.replace("\t", "  "))
        print("These are tracked, not ignored: update the baseline to lock them in")
        print("with  python3 ci/count-profile-reads.py --write-baseline")

    # A NEW CAPACITY read is approval-required EXACTLY like scoring_retrieval:
    # concurrency/throughput knobs are not verdict-neutral while fixed per-job
    # deadlines exist (batch 2780), so a new one — or a key newly landing in the
    # capacity set — must STOP-AND-ASK and may NOT be baselined autonomously.
    if new_capacity:
        print("::error::new CAPACITY profile-read signature(s) not in the baseline:")
        for s in new_capacity:
            print("  + " + s.replace("\t", "  "))
        print("A capacity/concurrency setting read was added outside the ScoringProfile loader.")
        print("Concurrency is NOT verdict-neutral while fixed per-job deadlines exist: under")
        print("high concurrency heavy jobs can be watchdog-killed before producing/saving a")
        print("score, so this can change WHICH verdicts are produced. Migrate it to")
        print("resolveProfile(...). If intentional, the baseline must change — a capacity")
        print("baseline change is STOP-AND-ASK: list it in the PR description for explicit")
        print("maintainer approval (do NOT raise it autonomously).")
        return 1

    # A NEW SCORING/RETRIEVAL read can move a verdict -> STOP-AND-ASK as before.
    if new_scoring:
        print("::error::new SCORING/RETRIEVAL profile-read signature(s) not in the baseline:")
        for s in new_scoring:
            print("  + " + s.replace("\t", "  "))
        print("A scoring/retrieval setting read was added outside the ScoringProfile loader.")
        print("This can change scoring results or retrieval behaviour. Migrate it to")
        print("resolveProfile(...). If intentional, the baseline must change — a scoring/")
        print("retrieval baseline change is STOP-AND-ASK: list it in the PR description")
        print("for explicit maintainer approval (do NOT raise it autonomously).")
        return 1

    if removed:
        print("profile-read signature(s) resolved (consider dropping from baseline):")
        for s in removed:
            print("  - " + s.replace("\t", "  "))

    if new_operational:
        print("profile-read ratchet: PASS (only new reads are OPERATIONAL — "
              "autonomously allowed; no new scoring/retrieval or capacity reads)")
    else:
        print("profile-read ratchet: PASS (current signature set is a subset of the baseline)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
