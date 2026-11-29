#!/usr/bin/env python3
"""P1.3 — characterisation coverage gate ("not migrated until it passes").

Every setting listed as MIGRATED in ci/migrated-settings.txt MUST have a PASSING
characterisation test named `characterisation[<id>]` (registered via
server/lib/scoring-profile/characterisation.ts::characterise). This gate:

  1. runs the characterisation test file(s) with `node --import tsx --test`,
  2. parses the TAP output for `characterisation[<id>]` results, and
  3. FAILS if any manifest id has NO characterisation test, or a FAILING one.

It also runs as part of the normal non-quarantined suite (the *.test.ts files run
under ci/run-tests.sh), so the tests themselves gate CI; this gate adds the
manifest-COVERAGE guarantee — you cannot mark a setting migrated and forget (or
break) its characterisation test.

  Run:   python3 ci/check-characterisation.py                         # gate (CI)
         python3 ci/check-characterisation.py --manifest F --root DIR # tests

--root DIR scans DIR for characterisation test files (characterisation.test.ts and
*.characterisation.test.ts); default scans server/ and shared/.
"""
import os
import re
import sys
import glob
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.dirname(HERE)
DEFAULT_MANIFEST = os.path.join(HERE, "migrated-settings.txt")

# node:test TAP line, e.g. "ok 1 - characterisation[selfConsistencyPasses]" or
# "not ok 2 - characterisation[foo]". Leading indentation = nested subtest.
TAP_RE = re.compile(r"^\s*(not ok|ok)\s+\d+\s+-\s+characterisation\[(.+?)\]\s*$")


def read_manifest(path):
    ids = []
    if not os.path.exists(path):
        print("::error::manifest %s not found" % path, file=sys.stderr)
        sys.exit(2)
    with open(path) as fh:
        for ln in fh:
            ln = ln.strip()
            if not ln or ln.startswith("#"):
                continue
            ids.append(ln)
    return ids


def find_char_tests(root):
    files = set()
    for base in ("server", "shared"):
        bdir = os.path.join(root, base)
        files.update(glob.glob(os.path.join(bdir, "**", "characterisation.test.ts"), recursive=True))
        files.update(glob.glob(os.path.join(bdir, "**", "*.characterisation.test.ts"), recursive=True))
    # Also allow char tests placed directly under the root (fixtures).
    files.update(glob.glob(os.path.join(root, "**", "characterisation.test.ts"), recursive=True))
    files.update(glob.glob(os.path.join(root, "**", "*.characterisation.test.ts"), recursive=True))
    return sorted(files)


def run_char_tests(files):
    """Return (passing_ids, failing_ids) parsed from the TAP output."""
    if not files:
        return set(), set()
    # Scrub NODE_TEST_CONTEXT so the nested `node --test` always emits TAP. When
    # this gate is itself invoked from within a `node:test` process (e.g. the
    # characterisation-check fixture test), node sets NODE_TEST_CONTEXT in the
    # child environment, which switches the nested runner to the V8-serialised
    # child reporter instead of TAP — yielding 0 parseable results. Removing it
    # forces the default TAP reporter regardless of caller.
    child_env = dict(os.environ)
    child_env.pop("NODE_TEST_CONTEXT", None)
    try:
        proc = subprocess.run(
            ["node", "--import", "tsx", "--test", *files],
            cwd=DEFAULT_ROOT, capture_output=True, text=True, env=child_env,
        )
    except FileNotFoundError:
        print("::error::node not found — characterisation tests require Node + tsx",
              file=sys.stderr)
        sys.exit(2)
    out = proc.stdout + "\n" + proc.stderr
    passing, failing = set(), set()
    for ln in out.splitlines():
        m = TAP_RE.match(ln)
        if not m:
            continue
        status, sid = m.group(1), m.group(2)
        if status == "ok":
            passing.add(sid)
        else:
            failing.add(sid)
    # A test runner crash with no parseable results is a hard fail (surface logs).
    if proc.returncode != 0 and not failing and not passing:
        sys.stderr.write(out)
        print("::error::characterisation test run failed (exit %d) with no parseable results"
              % proc.returncode, file=sys.stderr)
        sys.exit(2)
    return passing, failing


def main(argv):
    manifest = DEFAULT_MANIFEST
    root = DEFAULT_ROOT
    i = 1
    while i < len(argv):
        a = argv[i]
        if a == "--manifest":
            i += 1; manifest = os.path.abspath(argv[i])
        elif a == "--root":
            i += 1; root = os.path.abspath(argv[i])
        else:
            print("unknown arg: %s" % a, file=sys.stderr)
            return 2
        i += 1

    migrated = read_manifest(manifest)
    files = find_char_tests(root)
    passing, failing = run_char_tests(files)

    print("characterisation gate: %d migrated setting(s); %d char test file(s); "
          "%d passing, %d failing characterisation[...] test(s)."
          % (len(migrated), len(files), len(passing), len(failing)))

    missing = [s for s in migrated if s not in passing]
    broken = [s for s in migrated if s in failing]

    problems = []
    for s in migrated:
        if s in failing:
            problems.append((s, "characterisation test FAILING"))
        elif s not in passing:
            problems.append((s, "NO passing characterisation test"))

    if problems:
        print("::error::migrated setting(s) without a passing characterisation test "
              "(\"not migrated until it passes\"):")
        for s, why in problems:
            print("  + %s — %s" % (s, why))
        print("Add/fix a characterise({ settingId: \"<id>\", ... }) test in a")
        print("characterisation test file, or remove the id from %s."
              % os.path.relpath(manifest, DEFAULT_ROOT))
        return 1

    print("characterisation gate: PASS (every migrated setting has a passing "
          "characterisation test).")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
