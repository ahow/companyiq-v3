# Deploy-drift monitor

A scheduled check that compares the tip of `main` with the commit each production
Railway service is actually running, and raises a **system alert** when a service
has been drifting for too long.

## Why this exists

On **2026-12-02**, two merges to `main` (#90 at 17:18 UTC, #88 at 17:22 UTC) were
**not** auto-deployed by Railway's GitHub app. The next deploy only fired ~77 min
later and picked up a stale commit. Nobody noticed until well after the fact. This
monitor catches that class of drift automatically: if a GitHub-repo-backed service
is still running an old commit 20+ minutes after `main` moved, an operator sees an
alert instead of finding out by accident.

## What it checks

- Reads the tip of `origin/main` and its commit timestamp (`git log -1
  --format='%H %cI' origin/main`).
- Reads each production Railway service's currently-running commit via the Railway
  GraphQL API — the **newest `SUCCESS` deployment's `meta.commitHash`** for the
  service in the `production` environment.
- Services checked: **worker** and **app** (the two GitHub-repo-backed services).
  The `redis` / `postgres` / `pgbouncer` services are image-based with no repo
  trigger, so they are intentionally **not** checked.
- For each service: if `running_commit != main_tip` **and** the main tip has been
  out for **> 20 minutes**, it raises a system alert naming the service, the main
  tip (short SHA), the running commit (short SHA) and the drift age in minutes.
  Within the 20-minute grace window it does **not** alert. When a service is back
  in sync the alert is cleared, so the monitor self-heals.

## Cadence and threshold rationale

- **20-minute threshold (grace window).** A normal Railway deploy completes well
  inside 20 minutes, so a healthy deploy never trips the alert — only drift that
  outlasts the window (the anomaly we care about) does. The comparison is strictly
  greater-than, so a deploy finishing right at the boundary is still fine.
- **15-minute cadence (`cron: '*/15 * * * *'`).** Running every 15 minutes adds up
  to ~15 min of detection latency on top of the threshold — fast enough to catch a
  missed deploy within the same operator shift, cheap enough to run indefinitely.
  `workflow_dispatch` is also enabled so you can run it on demand.

Both values are env-overridable (`DEPLOY_DRIFT_THRESHOLD_MINUTES`; change the cron
in the workflow) if the deploy profile changes.

## Alert channel

Alerts go through the **same persisted-alert channel** the openrouter / credit
breaker alerts use: `storage.setSystemAlert` → the `system_alerts` table, deduped
on `kind`. The alert kind is namespaced per service (`deploy_drift:worker`,
`deploy_drift:app`), so per-service dedup and self-heal come for free. No new
notification path is introduced. The script also exits non-zero when any service
is alerting (or the monitor itself fails), so the GitHub Actions run is visibly
red in addition to the DB alert.

## Required repo secrets

Set these under **Settings → Secrets and variables → Actions** (Andy):

| Secret | Purpose | Notes |
| --- | --- | --- |
| `RAILWAY_API_TOKEN` | Read each service's running deployment via Railway GraphQL | Railway account/team API token with read access to the `companyiq-v3` project. Never commit the value. |
| `DATABASE_URL` | Connect to the Postgres that holds `system_alerts` so alerts can be raised/cleared | Same connection string the app/worker use for the production DB. The monitor only writes to the `system_alerts` table (insert/refresh/deactivate). |

No secret values are embedded anywhere in this repo; the workflow references them
as `${{ secrets.* }}` only.

## Local run / manual test

```bash
# requires RAILWAY_API_TOKEN (and DATABASE_URL to actually raise/clear alerts)
npm run monitor:deploy-drift
# unit tests (pure logic, no network/DB):
npm run test:deploy-drift
```

## Installing the GitHub Actions workflow (one step for Andy)

The workflow file `.github/workflows/deploy-drift-monitor.yml` **cannot be pushed
by the Abacus GitHub App** — it lacks the `workflows` permission, so any push that
touches `.github/workflows/*` is rejected. The workflow is therefore delivered as
a patch file in the repo root. After checking out this branch, apply it with:

```bash
git am 0001-deploy-drift-monitor-workflow.patch
git push
```

`git am` recreates the `.github/workflows/deploy-drift-monitor.yml` commit; Andy
(who has `workflows` permission) can then push it. Everything else in this PR
(the monitor script, its library + tests, this doc, the `package.json` entries) is
already on the branch.
