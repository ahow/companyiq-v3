#!/usr/bin/env python3
"""P1.3 — process.env WRITE gate (a LIST gate, complement of the read ratchet).

Fails CI on any NEW write to `process.env` in PRODUCTION code — the anti-pattern
the ScoringProfile work removes (a resolved profile is passed explicitly, never
smuggled through a runtime env mutation).

A signature is  `<relative file>\\t<token>`, e.g.
    server/lib/process-role.ts\\tprocess.env.CIQ_PROCESS_ROLE =
    server/scripts/foo.ts        (excluded — scripts carve-out)

The `process.env.*` write signatures are produced by ci/env-write-scan.ts (the
TypeScript compiler API), which detects assignment (`process.env.X = ...`),
delete (`delete process.env.X`) and `Object.assign(process.env, ...)` write forms
on any value typed NodeJS.ProcessEnv. SCOPE and the tests/scripts carve-out are
defined there.

GATE SEMANTICS (mirrors ci/count-profile-reads.py):
  - PASS  if the current write-signature set is a SUBSET of the baseline
          (writes removed = progress; even if a different write is added in the
           same change the NEW one still fails).
  - FAIL  if ANY write signature is present now that is NOT in the baseline,
          printing exactly the new signature(s).

  Run:    python3 ci/check-env-writes.py                        # gate (CI)
          python3 ci/check-env-writes.py --write-baseline       # (re)baseline
          python3 ci/check-env-writes.py --root DIR --baseline FILE  # tests

── BASELINE NOTE ────────────────────────────────────────────────────────────
  ci/env-write-baseline.txt was created WITH the existing production writes as its
  allowed set (explicitly authorised when this gate was introduced). Its contents
  are listed in the P1.3 completion report. Growing it later (a genuinely new,
  reviewed env write) is a deliberate decision — add it in its own clearly
  described commit, never to silence a red build.
"""
import os
import sys
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.dirname(HERE)
DEFAULT_BASELINE = os.path.join(HERE, "env-write-baseline.txt")
WRITE_SCAN = os.path.join(HERE, "env-write-scan.ts")


def write_signatures(root):
    """Type-aware `process.env` write signatures from ci/env-write-scan.ts.

    A non-zero exit here is a HARD FAIL (exit 2) — we must never silently drop
    write coverage.
    """
    try:
        proc = subprocess.run(
            ["node", "--import", "tsx", WRITE_SCAN, "--root", root],
            cwd=DEFAULT_ROOT, capture_output=True, text=True,
        )
    except FileNotFoundError:
        print("::error::node not found — the env-write scanner requires Node + tsx",
              file=sys.stderr)
        sys.exit(2)
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr)
        print("::error::ci/env-write-scan.ts failed (exit %d)" % proc.returncode,
              file=sys.stderr)
        sys.exit(2)
    return {ln for ln in proc.stdout.splitlines() if ln.strip()}


def signatures(root):
    return sorted(write_signatures(root))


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
        print("wrote %d env-write signatures to %s" % (len(current), baseline_file))
        return 0

    baseline = read_baseline(baseline_file)
    print("env-write signatures: current=%d baseline=%s"
          % (len(current), "missing" if baseline is None else len(baseline)))
    if baseline is None:
        print("::error::%s missing — run: python3 ci/check-env-writes.py --write-baseline"
              % baseline_file)
        return 2

    baseline_set = set(baseline)
    current_set = set(current)
    new = sorted(current_set - baseline_set)
    removed = sorted(baseline_set - current_set)

    if new:
        print("::error::new process.env WRITE(s) not in the baseline:")
        for s in new:
            print("  + " + s.replace("\t", "  "))
        print("Production code must not introduce new writes to process.env — pass")
        print("the resolved ScoringProfile (or config) explicitly instead. If this")
        print("write is genuinely intended, add it to ci/env-write-baseline.txt in")
        print("its own clearly-described commit.")
        return 1

    if removed:
        print("env-write signature(s) removed (consider dropping from baseline):")
        for s in removed:
            print("  - " + s.replace("\t", "  "))

    print("env-write gate: PASS (current write set is a subset of the baseline)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
