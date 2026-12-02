/**
 * Scheduled deploy-drift monitor (runner).
 *
 * Compares the tip of origin/main against the commit each production Railway
 * service (worker, app) is running, and raises a persisted system alert for any
 * service that has drifted for longer than the grace threshold (default 20 min).
 * Intended to run every 15 minutes from GitHub Actions
 * (.github/workflows/deploy-drift-monitor.yml — delivered as a patch, see
 * docs/deploy-drift-monitor.md).
 *
 * Env:
 *   RAILWAY_API_TOKEN  (required) — Railway API token, read from a repo secret.
 *   DATABASE_URL       (required to raise/clear alerts) — the system_alerts DB.
 *   DEPLOY_DRIFT_THRESHOLD_MINUTES (optional, default 20)
 *
 * Exit codes:
 *   0 — all services in sync (or drift still within grace); no action needed.
 *   1 — at least one service is alerting (drift past threshold) OR the monitor
 *       itself failed (git/Railway unreachable). Either way the CI run is red.
 *
 * Run directly:  tsx server/scripts/deploy-drift-monitor.ts
 */

import { runDeployDriftMonitor, DEPLOY_DRIFT_THRESHOLD_MINUTES } from "../lib/deploy-drift.js";

async function main(): Promise<void> {
  console.log(
    `[deploy-drift] checking Railway services against origin/main ` +
      `(threshold ${DEPLOY_DRIFT_THRESHOLD_MINUTES} min)…`,
  );

  const result = await runDeployDriftMonitor();

  if (result.mainRef) {
    console.log(
      `[deploy-drift] origin/main tip = ${result.mainRef.sha.slice(0, 7)} ` +
        `(committed ${new Date(result.mainRef.committedAtMs).toISOString()})`,
    );
  }

  for (const ev of result.evaluations) {
    const tag = ev.error ? "ERROR" : ev.shouldAlert ? "ALERT" : ev.drifted ? "WAIT " : "OK   ";
    console.log(`[deploy-drift] ${tag} ${ev.message}`);
  }

  if (result.errors.length > 0) {
    console.error(`[deploy-drift] ${result.errors.length} error(s):`);
    for (const e of result.errors) console.error(`  - ${e}`);
  }

  if (result.alertsActive > 0) {
    console.error(
      `[deploy-drift] FAIL — ${result.alertsActive} service(s) drifting past the ` +
        `${DEPLOY_DRIFT_THRESHOLD_MINUTES}-min threshold; system alert(s) raised.`,
    );
    process.exit(1);
  }

  if (result.hadError) {
    console.error(`[deploy-drift] FAIL — monitor could not complete its checks (see errors above).`);
    process.exit(1);
  }

  console.log(`[deploy-drift] OK — all checked services are in sync with origin/main.`);
  process.exit(0);
}

main().catch((e) => {
  console.error(`[deploy-drift] unexpected failure: ${e?.stack || e}`);
  process.exit(1);
});
