/**
 * Scheduled deploy-drift monitor (runner) — GITHUB_TOKEN-only, public-repo safe.
 *
 * Checks that the tip of `main` has BOTH Railway deploy status contexts
 * ("companyiq-v3 - worker", "companyiq-v3 - app") in state `success`. If the
 * commit is older than the grace window (default 20 min) and either context is
 * missing or not success, it opens/updates a GitHub Issue describing the drift
 * and exits non-zero (so the Actions run is visibly red). Self-heals: closes the
 * issue when all contexts return to success.
 *
 * The ONLY secret used is the built-in GITHUB_TOKEN (contents:read, issues:write).
 * No RAILWAY_API_TOKEN, no DATABASE_URL.
 *
 * Env: GITHUB_TOKEN (required), GITHUB_REPOSITORY (set by Actions),
 *      DEPLOY_DRIFT_THRESHOLD_MINUTES (optional, default 20),
 *      DEPLOY_DRIFT_REQUIRED_CONTEXTS (optional override).
 *
 * Exit: 0 = deployed or within grace; 1 = drift alert raised or a read failed.
 */

import { runDeployDriftMonitor, DEPLOY_DRIFT_THRESHOLD_MINUTES, DEPLOY_DRIFT_REQUIRED_CONTEXTS } from "../lib/deploy-drift.js";

async function main(): Promise<void> {
  console.log(
    `[deploy-drift] checking tip of main for deploy status contexts ` +
      `[${DEPLOY_DRIFT_REQUIRED_CONTEXTS.join(", ")}] (grace ${DEPLOY_DRIFT_THRESHOLD_MINUTES} min)…`,
  );

  const result = await runDeployDriftMonitor();

  if (result.decision) {
    const d = result.decision;
    console.log(`[deploy-drift] main ${d.shortSha}, ${d.ageMinutes} min old`);
    for (const c of d.contexts) console.log(`[deploy-drift]   ${c.context}: ${c.state}`);
    console.log(`[deploy-drift] ${d.message}`);
  }
  if (result.errors.length) for (const e of result.errors) console.error(`[deploy-drift] ERROR: ${e}`);

  if (result.alerted) {
    console.error(`[deploy-drift] FAIL — drift alert raised (issue #${result.issueNumber}).`);
    process.exit(1);
  }
  if (result.hadError) {
    console.error(`[deploy-drift] FAIL — monitor could not complete its checks.`);
    process.exit(1);
  }
  if (result.issueNumber) console.log(`[deploy-drift] resolved — closed drift issue #${result.issueNumber}.`);
  console.log(`[deploy-drift] OK.`);
  process.exit(0);
}

main().catch((e) => {
  console.error(`[deploy-drift] unexpected failure: ${e?.stack || e}`);
  process.exit(1);
});
