# CI gate (`ci/`) — Phase 0 safety scaffolding

This directory holds the CI gate for the auto-deploying `main` branch (plan item
**P0.1**) plus supporting artefacts for **P0.2** (hardcoded-key removal). The
GitHub Actions workflow is `.github/workflows/ci.yml`.

## What runs in CI (every PR + pushes to non-main branches)

The workflow spins up **Postgres 16** and **Redis 7** service containers, pushes
the Drizzle schema, then runs — each step mirrors a command validated locally:

| Step | Script / command | Purpose |
|------|------------------|---------|
| tsc baseline gate | `ci/check-tsc-baseline.sh` | **LIST/signature gate.** Fails only if a `tsc --noEmit` diagnostic **signature** appears that is not in `ci/tsc-baseline-errors.txt` (captured from a clean `npm ci` install). Subset = PASS (removals = improvement); a new signature = FAIL and is named. Catches error-swaps a count gate would miss. |
| ScoringProfile read ratchet | `ci/count-profile-reads.py` (+ `ci/profile-read-scan.ts`) | **LIST/signature gate** (p1.3 branch). Fails only if a `(file, setting)` read **signature** appears that is not in `ci/profile-read-baseline.txt`. **Env reads are TYPE-AWARE**: `ci/profile-read-scan.ts` (TypeScript compiler API) flags every property read on a value typed `NodeJS.ProcessEnv` outside the loader — including aliased bindings (`const e = process.env; e.X`), defaulted params (`function f(env = process.env) { env.X }`), constant keys (`process.env[CONST]`, resolved to the literal) and fully dynamic keys (`process.env[name]`, recorded once per file as `process.env.<dynamic>`); env **writes** (`process.env.X = …`, `delete`) are excluded. Per-workspace `settings.<key>` reads are matched textually (comments stripped). **Excludes `settings.scoringProfile`** (reading the resolved profile is the target pattern). Subset = PASS (migrations = improvement); a new signature = FAIL and is named — catches read-swaps a count gate would miss. |
| Test suite | `ci/run-tests.sh` | `node --import tsx --test` over all `*.test.ts` **except** those in `ci/quarantine.txt`. |
| Hardcoded-key guard | `ci/check-no-hardcoded-keys.py` | Fails if key-shaped literals appear in `server/lib/ai-providers.ts`. |
| Secret scan | `ci/gitleaks-scan.sh` | Pins the gitleaks version and runs 3 passes against `.gitleaks.toml`: **(1) working tree — blocking**, **(2) commit range `origin/main..HEAD` — blocking** (a secret introduced by this branch's commits fails the build even if later removed from the tree), **(3) full history — non-blocking** (pre-existing backlog, a manual purge decision — see `p0.2-provider-usage.md`). |

**No paid provider calls:** the workflow sets `AI_PROVIDER_MODE=mock`,
`MOCK_PROVIDERS=1`, `LLM_MOCK=1`. `server/lib/ai-providers.ts` replaces all real
providers with a network-free `MockProvider` when any of those is set.

## Files in this directory

- `quarantine.txt` — test files EXCLUDED by the gate (one path per line).
- `quarantine-issues.md` — per-file tracking note + failure reason + fix ordering.
- `tsc-baseline-errors.txt` — frozen diagnostic **signature set** (the gate; 17 unique signatures from a clean install's 66 `error TS` lines).
- `tsc-baseline.txt` — legacy raw count (**66** from a clean install), informational only; the gate uses the signature list.
- `check-tsc-baseline.sh` — the LIST/signature gate. Re-baseline with `bash ci/check-tsc-baseline.sh --write-baseline` after a clean `npm ci` when a legitimate tooling/version drift changes the backlog.
- `count-profile-reads.py` — the ScoringProfile read **signature** gate (p1.3). Unions TYPE-AWARE `process.env.*` signatures (from `ci/profile-read-scan.ts`) with textual `settings.<key>` signatures, both outside `server/lib/scoring-profile/`; excludes `settings.scoringProfile` and comment text, and fails on any `(file, setting)` signature not in the baseline. A non-zero exit from the env scanner is a HARD FAIL (never silently drops env coverage). Behaviour is covered by `server/lib/profile-read-ratchet.test.ts`.
- `profile-read-scan.ts` — TYPE-AWARE env-read scanner (TypeScript compiler API). Flags every property read on a value typed `NodeJS.ProcessEnv` (aliased bindings, defaulted params, constant keys resolved to their literal, dynamic keys as `process.env.<dynamic>`), excluding env writes. Shelled out to by `count-profile-reads.py`; emits `relpath\tprocess.env.<KEY>` lines.
- `ts-env-ast.ts` — shared TypeScript-compiler-API primitives (`isWrite`, `resolveKey`, `isProcessEnvType`) used by BOTH `profile-read-scan.ts` (read ratchet) and `env-write-scan.ts` (write gate), so the two gates agree on what a write/read/key is — a `process.env` member access is either a read or a write, never both, decided by one `isWrite`.
- `env-write-scan.ts` — TYPE-AWARE env-**write** scanner (TypeScript compiler API). Detects assignment (`process.env.X = …`), delete (`delete process.env.X`) and `Object.assign(process.env, …)` writes on any value typed `NodeJS.ProcessEnv` (so aliased bindings are caught), in `server/`+`shared/` *.ts EXCLUDING `*.test.ts`, `__fixtures__`, any `scripts/` segment, `ci/` and the loader package. Emits `relpath\t<token>` signatures; shelled out to by `check-env-writes.py`.
- `check-env-writes.py` — the process.env **write** gate (complement of the read ratchet). Fails CI on any NEW write signature not in `env-write-baseline.txt` (subset = PASS). A non-zero exit from the scanner is a HARD FAIL. Behaviour is covered by `server/lib/env-write-ratchet.test.ts`. **Not yet wired into the live workflow** — ship via `env-write-gate-ci-wiring.patch` (see below).
- `env-write-baseline.txt` — frozen env-**write** signature set (the gate; **4** current writes, listed in the P1.3 report). Created WITH the existing production writes as its allowed set (explicitly authorised when the gate was introduced). Re-baseline with `python3 ci/check-env-writes.py --write-baseline` in its own reviewed commit.
- `env-write-gate-ci-wiring.patch` — **apply-by-hand patch** that adds the `python3 ci/check-env-writes.py` step to `.github/workflows/ci.yml` (after the read-ratchet step). Same `workflows`-permission caveat as the other wiring patches; apply with `git apply ci/env-write-gate-ci-wiring.patch`. **Until applied, the write gate does NOT run in CI** (the script + baseline + fixture test are committed and runnable locally / via `bash ci/run-tests.sh`).
- `profile-read-baseline.txt` — frozen read **signature set** (the gate; **636** `(file, setting)` signatures: 571 type-aware `process.env.*` + 65 `settings.<key>`). Superseded the earlier regex-based 583 set: +60 env reads the regex missed (reads reached through an aliased binding / defaulted param / constant key — e.g. the 12 analyzer reads in `resolveAnalysisSettings(settings, env = process.env)`), −7 env **writes** the regex wrongly counted as reads. Re-baseline with `python3 ci/count-profile-reads.py --write-baseline` — **but see "Baseline governance" below: a baseline change is stop-and-ask.**
- `run-tests.sh` — the non-quarantined test runner.
- `check-no-hardcoded-keys.py` — the ai-providers.ts key-literal guard.
- `gitleaks-scan.sh` — the 3-pass secret scan (pins gitleaks; working-tree + commit-range blocking, full-history non-blocking).
- `itemc-gitleaks-ci-wiring.patch` — **apply-by-hand patch** that rewires `.github/workflows/ci.yml` to call `ci/gitleaks-scan.sh` instead of the two inline `gitleaks detect` steps. Kept as a committed `.patch` because the GitHub App token lacks `workflows` permission, so workflow files cannot be pushed from here. Apply with `git apply ci/itemc-gitleaks-ci-wiring.patch` and commit `.github/workflows/ci.yml` with a token that has the `workflows` scope.
- `extraction-deps-ci-wiring.patch` — **apply-by-hand patch** that adds an `apt-get install` step (weasyprint, tesseract-ocr, poppler-utils, imagemagick) to the workflow's install phase. `server/lib/extraction-fidelity.test.ts` (EX01–EX07) builds real fixture PDFs with `weasyprint` and exercises OCR/PDF extraction with `tesseract`/poppler; when `weasyprint` is absent those tests now **SKIP GRACEFULLY** (they never fail), which reduces coverage in a bare CI container. Applying this patch installs the binaries so the EX tests genuinely **RUN** in CI. Kept as a committed `.patch` for the same reason as above — the GitHub App token lacks `workflows` permission. Apply with `git apply ci/extraction-deps-ci-wiring.patch` and commit `.github/workflows/ci.yml` with a token that has the `workflows` scope.
- `profile-ci-wiring.patch` — **apply-by-hand patch** (on the `p1.3-scoring-profile` branch) that adds the ScoringProfile registry-freshness and read-ratchet gate steps to the workflow. Same `workflows`-permission caveat; apply with `git apply ci/profile-ci-wiring.patch`.

> **All three `*-ci-wiring.patch` files must be applied from an account/token that holds the `workflows` permission.** The GitHub App token available in this environment (via `git credential fill`) cannot push changes to any `.github/workflows/*.yml` file, so these workflow edits are delivered as committed patches rather than pushed directly. Apply them with `git apply ci/<name>.patch`, then commit `.github/workflows/ci.yml` using a token/account with the `workflows` scope.
- `live-equivalence.mts` — **committed, reusable, read-only LIVE equivalence tool** (p1.3). Recreates the throwaway `_live_equiv_real.mts` that produced `p1.3-live-equivalence-result.md`. Fetches each target Railway service's REAL production env (read-only `variables(...)` GraphQL) and the REAL `workspace_settings` rows (a single `SELECT`), and compares the `v3-current` ScoringProfile field-by-field — on VALUE and TYPE — against the SAME references used by `equivalence.test.ts` (shared via `server/lib/scoring-profile/equivalence-refs.ts`). Exits non-zero on any mismatch, so it can gate a pre-switch check. **All secrets come from the ENVIRONMENT — nothing is hardcoded; it prints only counts, tier breakdowns, mismatch NAMES and a JSON summary — never any env/secret/workspace value.** See "Live ScoringProfile equivalence" below.
- `equivalence-refs.ts` (`server/lib/scoring-profile/`) — the shared `refTail`/`refSff` independent env-contract references, imported by BOTH the offline `equivalence.test.ts` and the online `live-equivalence.mts`, so the two gates resolve against an identical reference and cannot silently drift.
- `p1.3-live-equivalence-result.md` — the latest live-equivalence run (PASS; 1264 checks, 0 mismatches across the `worker` and `app` services) + the item-3 service-coverage conclusion.
- `migrated-settings.txt` — the **characterisation manifest**: the list of setting ids that have been migrated onto the ScoringProfile. Every id here MUST have a PASSING `characterisation[<id>]` test ("not migrated until it passes"). Append an id only in the same commit that adds its characterisation test.
- `check-characterisation.py` — the **characterisation-coverage gate**. Runs the characterisation test file(s) (`node --import tsx --test`), parses the `characterisation[<id>]` TAP results, and FAILS if any id in `migrated-settings.txt` has no passing characterisation test (missing or broken). Behaviour is covered by `server/lib/characterisation-check.test.ts`. **Not yet wired into the live workflow** — ship via `characterisation-gate-ci-wiring.patch` (see below). The characterisation tests themselves already run inside `bash ci/run-tests.sh`; this gate adds the manifest-COVERAGE guarantee on top.
- `characterisation-gate-ci-wiring.patch` — **apply-by-hand patch** that adds the `python3 ci/check-characterisation.py` step to `.github/workflows/ci.yml`. Same `workflows`-permission caveat as the other wiring patches; apply with `git apply ci/characterisation-gate-ci-wiring.patch`. **Until applied, the coverage gate does NOT run in CI** (the manifest + helper + tests are committed and runnable locally).
- `p0.2-provider-usage.md` — Mistral/MiniMax usage finding + key-removal notes.
- `triage-results.tsv` / `triage.sh` — the one-time triage evidence + script.
  (The raw `triage.log` is produced locally but gitignored via `*.log`.)

## Running the checks locally

```bash
# Start Postgres + Redis locally, create ciqtest, then:
export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/ciqtest"
export REDIS_URL="redis://127.0.0.1:6379"
export AI_PROVIDER_MODE=mock MOCK_PROVIDERS=1 LLM_MOCK=1
npx drizzle-kit push --force

bash ci/check-tsc-baseline.sh
bash ci/run-tests.sh
python3 ci/check-no-hardcoded-keys.py
bash ci/gitleaks-scan.sh          # pins gitleaks; working-tree + origin/main..HEAD blocking, full history non-blocking
```

## Live ScoringProfile equivalence (`ci/live-equivalence.mts`)

A committed, reusable, **read-only** tool that proves the `v3-current` ScoringProfile
still reproduces today's production resolution — field-by-field, on **value and
type** — against the **real production env of every service that loads the scoring
code** and the **real `workspace_settings` rows**. Run it BEFORE switching the live
profile; it exits non-zero on any mismatch so it can gate a pre-switch check.
The latest run is recorded in `p1.3-live-equivalence-result.md`.

**It reads EVERY secret from the environment — nothing is hardcoded** — and prints
only counts, tier breakdowns, mismatch NAMES and a JSON summary (never an env var
value, a secret, or a workspace_settings value).

Required environment variables:

| Var | Meaning |
|-----|---------|
| `DATABASE_URL` | read-only Postgres connection string (one `SELECT` is issued; never any write/DDL). |
| `RAILWAY_TOKEN` | Railway API token (project/env-scoped is fine). |
| `RAILWAY_PROJECT_ID` | Railway project id. |
| `RAILWAY_ENV_ID` | Railway environment id (e.g. production). |
| `RAILWAY_SERVICE_IDS` | comma-separated service id(s) to check — supply EVERY service that loads `analyzer`/`pipeline`/`ai-providers` (see the result doc's "Service coverage": today `worker` AND `app`). Optional `id=label` syntax labels each service in the output, e.g. `"<worker-id>=worker,<app-id>=app"`. |
| `RAILWAY_API_URL` | optional; defaults to `https://backboard.railway.com/graphql/v2`. |

One-line invocation (do **not** set the mock-provider flags — the tool makes zero
provider calls, and mock flags alongside the Railway markers would trip the
production mock-mode guard):

```bash
DATABASE_URL=... RAILWAY_TOKEN=... RAILWAY_PROJECT_ID=... RAILWAY_ENV_ID=... \
RAILWAY_SERVICE_IDS="<worker-id>=worker,<app-id>=app" \
node --import tsx ci/live-equivalence.mts
```

It is a **loader ↔ registry+env** consistency proof (complementary to, not a
substitute for, the characterisation tests — see "Characterisation tests" below).
It is **not** wired into `.github/workflows/ci.yml` (it needs live prod
credentials); run it manually before a profile switch.

## Characterisation tests (the "not migrated until it passes" rule)

Migrating a setting off a direct `process.env`/`workspace_settings` read and onto
the ScoringProfile changes *how* a value is resolved. A **characterisation test**
pins down that it does **not** change *what* value is resolved: it asserts the new
profile value equals the verbatim OLD expression, on **value and type**, across a
set of representative env/workspace scenarios.

### The rule

**A setting is not "migrated" until its characterisation test passes.** Concretely:

1. When you route a setting through the profile, add a `characterise({ ... })` test
   for it (see below), capturing the **old expression verbatim** as the oracle.
2. Add the setting's id to `ci/migrated-settings.txt` **in the same commit**.
3. `ci/check-characterisation.py` then enforces that every id in the manifest has a
   PASSING `characterisation[<id>]` test — a migrated setting with a missing or
   broken characterisation test fails CI.

This makes the migration safe-by-construction: you cannot silently land a migration
whose resolved value drifts from the pre-migration behaviour.

### Writing one

`server/lib/scoring-profile/characterisation.ts` exports the `characterise()`
helper. It registers a `node:test` case named `characterisation[<settingId>]` that,
for each scenario, resolves the profile (forced to `v3-current`) and asserts
`profile.get(field)` `deepStrictEqual`s — and has the same `typeof` as — the old
expression evaluated against the same `(env, workspaceSettings)`:

```ts
import { characterise } from "./characterisation.js";

characterise({
  settingId: "selfConsistencyPasses",      // -> test "characterisation[selfConsistencyPasses]"
  profileField: "selfConsistencyPasses",   // defaults to settingId when omitted
  oldExpr: (env) => Math.max(1, parseInt(env.SCORING_SELF_CONSISTENCY || "3", 10)),
  scenarios: [
    { env: {} },                            // unset
    { env: { SCORING_SELF_CONSISTENCY: "5" } },
    { env: { SCORING_SELF_CONSISTENCY: "1" } },
  ],
});
```

Worked examples live in `server/lib/scoring-profile/characterisation.test.ts`
(the Fix-3 `selfConsistencyPasses` diagnostics migration, plus `retryBudgetPerStage`
and `glmThinkingDisabled`). Keep `oldExpr` byte-for-byte faithful to the code being
replaced, and choose scenarios from the **valid/representative** input space the
production env actually uses (don't contrive invalid inputs where the old and new
expressions were never intended to agree).

The characterisation test files run as part of `bash ci/run-tests.sh` (so the
assertions gate CI directly); `ci/check-characterisation.py` adds the manifest
coverage guarantee on top. The coverage gate is shipped as
`ci/characterisation-gate-ci-wiring.patch` (token cannot push workflow files).

## Branch protection on `main`

**Status: APPLIED by this change via the GitHub API** (the token used had admin
rights on `ahow/companyiq-v3`). The protection on `main` now requires:

- the **`ci`** status check to pass before merging (`required_status_checks`,
  strict = branch must be up to date first);
- pull requests (direct pushes blocked), with `required_approving_review_count: 0`
  so a solo maintainer isn't blocked on a second reviewer — change this to `1`+
  if you want mandatory human review;
- `enforce_admins: false` — admins can bypass in a genuine emergency;
- force-pushes and deletions disabled; conversation resolution required.

### If you need to re-apply or adjust it manually

GitHub → repo **Settings → Branches → Branch protection rules → `main`**:

1. **Require a pull request before merging** (set approvals to taste).
2. **Require status checks to pass before merging** → search and select **`ci`**
   → tick **Require branches to be up to date before merging**.
3. (Optional) Require conversation resolution; disable force-push & deletion.

Equivalent API call:

```bash
curl -X PUT \
  -H "Authorization: Bearer <TOKEN_WITH_ADMIN>" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/ahow/companyiq-v3/branches/main/protection \
  -d '{
    "required_status_checks": { "strict": true, "checks": [ { "context": "ci" } ] },
    "enforce_admins": false,
    "required_pull_request_reviews": { "required_approving_review_count": 0 },
    "restrictions": null,
    "allow_force_pushes": false,
    "allow_deletions": false
  }'
```

> Note: the `ci` check only appears in the GitHub UI dropdown after the workflow
> has run at least once. It was added by context name regardless; if the UI shows
> it as "expected", it resolves once the first CI run completes on a PR.

## Baseline governance (stop-and-ask)

The gate baselines are deliberate, reviewed artifacts — not numbers to bump away
a red build. **Any change to a baseline file is STOP-AND-ASK:**

- `ci/profile-read-baseline.txt` (ScoringProfile read signatures)
- `ci/tsc-baseline-errors.txt` (tsc diagnostic signatures)
- `ci/quarantine.txt` (quarantined test files)

A baseline change must be **listed in the PR description for the maintainer's
explicit approval** — it is never raised autonomously to make CI pass. When a
gate fails, the default is to *fix the cause* (migrate the read, fix the type
error, de-quarantine the test). Only when the maintainer agrees the new state is
legitimate (e.g. an intentional, reviewed read migration) is the baseline
regenerated, in its own clearly-described commit, and called out in the PR.

The scripts enforce this by construction: a normal run never rewrites a baseline;
only the explicit `--write-baseline` flag does, and its output is meant to be
reviewed and approved before merge.

## Interaction with Railway auto-deploy

`main` auto-deploys to production on Railway. This gate does **not** run
deploy-blocking jobs on `main` itself; it gates the *path into* `main` by
requiring the `ci` check on pull requests. Keep merging to `main` via PRs so the
gate is effective.
