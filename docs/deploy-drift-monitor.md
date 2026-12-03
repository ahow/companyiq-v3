# Deploy-drift monitor (GITHUB_TOKEN-only)

A scheduled GitHub Action that checks whether the tip of `main` has actually been
deployed, and raises an alert when it has not — using **only the built-in
`GITHUB_TOKEN`**. No Railway token, no database URL, no secret of any kind to
configure. Safe for a public repository.

## Why this exists

On **2026-12-02**, two merges to `main` (#90 at 17:18 UTC, #88 at 17:22 UTC) were
**not** auto-deployed by Railway's GitHub app; the next deploy fired ~77 min later
on a stale commit, and nobody noticed. This monitor catches that class of drift
automatically.

## How it detects drift without any Railway/DB secret

Railway reports each service's deployment result back to GitHub as a **commit
status** on the deployed commit. The two production services publish the status
contexts:

- `companyiq-v3 - worker`
- `companyiq-v3 - app`

So "main is deployed" simply means the tip of `main` has **both** of those
contexts in state `success`. The monitor:

1. Reads the tip commit of `main` and its commit timestamp (GitHub REST
   `GET /repos/{repo}/commits/main`).
2. Reads that commit's combined statuses (`GET /repos/{repo}/commits/{sha}/status`)
   and reduces them to a context→state map.
3. If the commit is older than the grace window (**20 min**) and either required
   context is **missing** or **not `success`** → it alerts.

All reads use `GITHUB_TOKEN`. The decision is stateless (the commit timestamp from
the API drives the 20-minute threshold), so it is safe to run from a cron with no
stored state.

## Alerting (public-repo, GITHUB_TOKEN-only)

When drift is detected the monitor does two things, both with `GITHUB_TOKEN`:

- **Fails the workflow run** (exits non-zero) so it shows red in Actions.
- **Opens or updates a GitHub Issue** titled `Deploy drift: main <shortsha> not
  deployed`, whose body names each missing/failed status context, the main short
  SHA, and the minutes since the commit. If an open drift issue already exists it
  is **updated in place** (never duplicated). When all required contexts return to
  `success`, the monitor **comments and closes** the issue (self-heal, best
  effort).

There is no longer any `storage.setSystemAlert` / `system_alerts` coupling, and
no Railway API call — the previous design used `RAILWAY_API_TOKEN` and
`DATABASE_URL`, which are inappropriate for a public repo. Those are gone.

## Cadence and threshold rationale

- **20-minute grace window.** A normal Railway deploy posts its success status
  well inside 20 minutes, so a healthy deploy never trips the alert; only a commit
  still lacking a success status after the window (the anomaly) does. The
  comparison is strictly greater-than, so a deploy finishing right at the boundary
  is fine.
- **15-minute cadence (`cron: '*/15 * * * *'`).** Adds up to ~15 min of detection
  latency on top of the grace window — fast enough to catch a missed deploy within
  the same operator shift, cheap enough to run indefinitely. `workflow_dispatch`
  is also enabled for on-demand runs.

Both are overridable: `DEPLOY_DRIFT_THRESHOLD_MINUTES` (env) and the cron in the
workflow; `DEPLOY_DRIFT_REQUIRED_CONTEXTS` overrides the status context names if
Railway's status naming changes.

## Required secrets

**None.** The workflow uses the automatically-provided `GITHUB_TOKEN` with
`permissions: { contents: read, issues: write }`. Nothing to add under repo
secrets.

## Local run / tests

```bash
# GITHUB_TOKEN must be in the env to actually hit the API:
GITHUB_TOKEN=... npm run monitor:deploy-drift
# pure decision-logic tests (no network):
npm run test:deploy-drift
```

## Installing the GitHub Actions workflow (one step)

The workflow file `.github/workflows/deploy-drift-monitor.yml` **cannot be pushed
by the Abacus GitHub App** — it lacks the `workflows` permission, so any push that
touches `.github/workflows/*` is rejected. It is therefore delivered as a patch
file in the repo root. A maintainer with `workflows` permission applies it with:

```bash
git am 0001-deploy-drift-monitor-workflow.patch
git push
```

Everything else (the checker in `server/lib/deploy-drift.ts`, the runner in
`server/scripts/deploy-drift-monitor.ts`, the tests, this doc, the `package.json`
entries) is already on the branch.
