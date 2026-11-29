<!-- CompanyIQ v3 — PR template. Keep every existing CI gate green (tsc baseline,
     registry up-to-date, read ratchet, env-write gate, non-quarantined tests,
     hardcoded-keys guard, gitleaks). See ci/README.md. -->

## Summary

<!-- What this PR changes and why. Bottom-line first. -->

## Checklist

- [ ] CI is green (or every failing gate is explained below).
- [ ] No baseline file was raised to make a gate pass. Baseline changes
      (`ci/profile-read-baseline.txt`, `ci/tsc-baseline-errors.txt`,
      `ci/quarantine.txt`, `ci/env-write-baseline.txt`) are **stop-and-ask**:
      list the exact change here for explicit maintainer approval.
- [ ] Any new CI gate that needs a `.github/workflows/*` edit ships as an
      additive `ci/*.patch` (the GitHub App token cannot push workflow files),
      and is documented in `ci/README.md`.

## ScoringProfile migrations — "not migrated until it passes"

If this PR routes any setting off a direct `process.env` / `workspace_settings`
read and onto the ScoringProfile:

- [ ] Each migrated setting has a **characterisation test** (`characterise({...})`
      in a `*.characterisation.test.ts` / `characterisation.test.ts` file) that
      pins the profile value to the **verbatim old expression**, on value and type,
      across representative env/workspace scenarios.
- [ ] Each migrated setting id is added to `ci/migrated-settings.txt` **in this PR**
      (the id is "not migrated until its characterisation test passes" —
      `ci/check-characterisation.py` enforces this).
- [ ] The read ratchet (`python3 ci/count-profile-reads.py`) is still green (reads
      did not rise above the approved baseline).

<!-- See ci/README.md § "Characterisation tests" for the helper and worked examples. -->
