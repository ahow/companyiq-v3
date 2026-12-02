/**
 * Deploy-drift monitor
 * ──────────────────────────────────────────────────────────────────────────────
 * Catches the failure class seen on 2026-12-02: two merges to `main` (#90, #88)
 * were NOT auto-deployed by Railway's GitHub app, and the next deploy fired ~77
 * min later on a stale commit. Nobody noticed until much later.
 *
 * This module compares the tip of `origin/main` against the commit each
 * production Railway service is actually running, and raises a persisted system
 * alert when a service has been drifting for longer than a grace threshold.
 *
 * Design (stateless — safe to run from a cron every 15 minutes with no state):
 *   - Read the tip of origin/main AND its commit timestamp (default: `git log`).
 *   - Read each production Railway service's currently-running commit (default:
 *     Railway GraphQL — newest SUCCESS deployment's meta.commitHash).
 *   - For each service: if running_commit != main_tip AND the main tip has been
 *     out for longer than DEPLOY_DRIFT_THRESHOLD_MINUTES, raise a system alert
 *     naming the service, the main tip (short SHA), the running commit (short
 *     SHA) and the drift age in minutes. Within the grace window, do NOT alert
 *     (Railway is given time to deploy normally); when a service is back in sync
 *     the alert is cleared so the monitor self-heals.
 *
 * Why 15-min cadence + 20-min threshold: a normal Railway deploy completes well
 * inside 20 minutes, so the grace window means a healthy deploy never alerts;
 * drift longer than that is the anomaly we want to see. A 15-min cron gives up
 * to ~15 min of detection latency on top of the threshold — fast enough to catch
 * a missed deploy the same operator shift, cheap enough to run forever.
 *
 * Alerts are raised through the SAME persisted-alert channel the openrouter /
 * credit-breaker alerts use: storage.setSystemAlert → the `system_alerts` table,
 * deduped on `kind`. The alert kind is namespaced per service
 * (`deploy_drift:worker`, `deploy_drift:app`) so setSystemAlert's per-kind dedup
 * gives per-service dedup for free, and clearSystemAlert self-heals each service
 * independently.
 *
 * The core logic is DB/Railway/git-free and unit-testable: the main-ref reader,
 * the running-commit reader and the alert sender/clearer are injected via an
 * optional deps object; production defaults wire them to git + Railway GraphQL +
 * storage.
 */

import { execFileSync } from "node:child_process";

// ─── Config (env-overridable, sensible defaults) ──────────────────────────────

/** Master switch. */
export const DEPLOY_DRIFT_ALERT_ENABLED =
  (process.env.DEPLOY_DRIFT_ALERT_ENABLED || "true").toLowerCase() !== "false";

/** Grace window (minutes): alert only once the main tip has been out longer than
 *  this and a service is still not running it. Default 20. */
export const DEPLOY_DRIFT_THRESHOLD_MINUTES = (() => {
  const v = parseInt(process.env.DEPLOY_DRIFT_THRESHOLD_MINUTES || "20", 10);
  return Number.isFinite(v) && v > 0 ? v : 20;
})();

export const DEPLOY_DRIFT_ALERT_PREFIX = "deploy_drift";
/** Alert kind for a drifting service, namespaced per service so setSystemAlert's
 *  per-kind dedup gives us per-service dedup for free. */
export function deployDriftAlertKind(service: string): string {
  return `${DEPLOY_DRIFT_ALERT_PREFIX}:${service.toLowerCase()}`;
}

// ─── Railway specifics ────────────────────────────────────────────────────────

export const RAILWAY_GRAPHQL_ENDPOINT =
  process.env.RAILWAY_GRAPHQL_ENDPOINT || "https://backboard.railway.app/graphql/v2";
export const RAILWAY_PROJECT_ID =
  process.env.RAILWAY_PROJECT_ID || "db04e5b1-416b-4335-b3bc-056dd81e5bbf";
export const RAILWAY_ENVIRONMENT_ID =
  process.env.RAILWAY_ENVIRONMENT_ID || "c1166ef6-9f48-4397-9f16-3cd7ff0d6f3b";

/** The two GitHub-repo-backed production services. The redis/postgres/pgbouncer
 *  services are image-based with no repo trigger, so they are NOT checked. */
export type RailwayService = { name: string; id: string };
export const RAILWAY_SERVICES: RailwayService[] = [
  { name: "worker", id: process.env.RAILWAY_WORKER_SERVICE_ID || "27920e1f-3835-44be-98ac-2a40a43678cf" },
  { name: "app", id: process.env.RAILWAY_APP_SERVICE_ID || "66371757-60e9-4da3-bdf1-b3d2ea96544f" },
];

/** Railway 400s a request with no User-Agent; send a non-empty one. */
export const RAILWAY_USER_AGENT = process.env.RAILWAY_USER_AGENT || "ciq-deploy-drift-monitor/1.0";

// ─── Types ────────────────────────────────────────────────────────────────────

export type MainRef = {
  /** Full 40-char commit SHA at the tip of origin/main. */
  sha: string;
  /** Commit timestamp of that commit, epoch ms. */
  committedAtMs: number;
};

export type DriftEvaluation = {
  service: string;
  mainSha: string | null;
  mainShort: string | null;
  runningSha: string | null;
  runningShort: string | null;
  /** running != main (only meaningful when both are known). */
  drifted: boolean;
  /** Minutes since the main tip's commit timestamp. */
  driftAgeMin: number;
  /** drifted AND driftAgeMin > threshold. */
  shouldAlert: boolean;
  /** An error reading this service's running commit (then we neither alert nor clear). */
  error?: string;
  /** Human-readable alert/decision message. */
  message: string;
};

function short(sha: string | null | undefined): string | null {
  return sha ? sha.slice(0, 7) : null;
}

// ─── Pure core (no I/O) ───────────────────────────────────────────────────────

/**
 * Decide, for one service, whether its running commit has drifted from the main
 * tip long enough to alert. Pure — no git, no Railway, no DB. `nowMs` and the
 * threshold are injected so this is fully deterministic in tests.
 */
export function evaluateDrift(
  service: string,
  main: MainRef,
  runningCommit: string | null,
  nowMs: number,
  thresholdMinutes: number = DEPLOY_DRIFT_THRESHOLD_MINUTES,
): DriftEvaluation {
  const driftAgeMin = Math.max(0, Math.floor((nowMs - main.committedAtMs) / 60000));
  const mainShort = short(main.sha);

  if (runningCommit == null) {
    return {
      service,
      mainSha: main.sha, mainShort,
      runningSha: null, runningShort: null,
      drifted: false, driftAgeMin, shouldAlert: false,
      error: "running commit unknown",
      message: `${service}: could not determine running commit from Railway`,
    };
  }

  const runningShort = short(runningCommit);
  const drifted = runningCommit !== main.sha;
  const overThreshold = driftAgeMin > thresholdMinutes;
  const shouldAlert = drifted && overThreshold;

  let message: string;
  if (!drifted) {
    message = `${service}: in sync at ${mainShort} (main tip)`;
  } else if (!overThreshold) {
    message =
      `${service}: running ${runningShort}, main tip is ${mainShort} ` +
      `(${driftAgeMin} min old, within ${thresholdMinutes}-min grace — not alerting yet)`;
  } else {
    message =
      `Deploy drift: Railway "${service}" service is running ${runningShort} but the tip of main ` +
      `is ${mainShort}, which has been un-deployed for ${driftAgeMin} min ` +
      `(> ${thresholdMinutes}-min threshold). Railway likely missed an auto-deploy — deploy main to ${service}.`;
  }

  return {
    service,
    mainSha: main.sha, mainShort,
    runningSha: runningCommit, runningShort,
    drifted, driftAgeMin, shouldAlert, message,
  };
}

// ─── Default I/O wiring ───────────────────────────────────────────────────────

/** Read the tip of origin/main and its commit timestamp via git. Requires a
 *  checkout with origin/main fetched (the CI workflow does fetch-depth:0). */
export function defaultGetMainRef(): MainRef {
  const out = execFileSync("git", ["log", "-1", "--format=%H %cI", "origin/main"], {
    encoding: "utf8",
  }).trim();
  const sp = out.indexOf(" ");
  const sha = out.slice(0, sp);
  const iso = out.slice(sp + 1).trim();
  const committedAtMs = Date.parse(iso);
  if (!/^[0-9a-f]{40}$/.test(sha) || !Number.isFinite(committedAtMs)) {
    throw new Error(`could not parse main ref from git: "${out}"`);
  }
  return { sha, committedAtMs };
}

/** GraphQL query for a service's deployments in the production environment,
 *  newest first. We pick the newest SUCCESS deployment's meta.commitHash. */
const DEPLOYMENTS_QUERY = `
  query deploys($input: DeploymentListInput!) {
    deployments(first: 5, input: $input) {
      edges { node { id status createdAt meta } }
    }
  }
`;

/**
 * Read a service's currently-running commit from Railway: the newest deployment
 * with status SUCCESS, field path `deployments.edges[].node.meta.commitHash`.
 * Returns null if no successful deployment / no commit hash is found. Throws on
 * transport / GraphQL errors (the caller treats that as a monitor error, not as
 * "in sync").
 */
export async function defaultGetRunningCommit(serviceId: string): Promise<string | null> {
  const token = process.env.RAILWAY_API_TOKEN;
  if (!token) throw new Error("RAILWAY_API_TOKEN is not set");

  const resp = await fetch(RAILWAY_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": RAILWAY_USER_AGENT,
    },
    body: JSON.stringify({
      query: DEPLOYMENTS_QUERY,
      variables: {
        input: {
          projectId: RAILWAY_PROJECT_ID,
          environmentId: RAILWAY_ENVIRONMENT_ID,
          serviceId,
        },
      },
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Railway HTTP ${resp.status}: ${body.slice(0, 300)}`);
  }

  const json: any = await resp.json();
  if (json?.errors?.length) {
    throw new Error(`Railway GraphQL error: ${JSON.stringify(json.errors).slice(0, 300)}`);
  }

  const edges: any[] = json?.data?.deployments?.edges || [];
  // Edges are newest-first by createdAt; take the newest SUCCESS deployment.
  const success = edges
    .map((e) => e?.node)
    .filter(Boolean)
    .find((n) => String(n.status).toUpperCase() === "SUCCESS");
  const commit = success?.meta?.commitHash;
  return typeof commit === "string" && commit.length > 0 ? commit : null;
}

/** Default alert sender — the SAME channel openrouter/credit-breaker alerts use. */
async function defaultSetAlert(opts: { kind: string; provider?: string; message: string }): Promise<void> {
  const storage = await import("../storage.js");
  if (typeof (storage as any).setSystemAlert === "function") {
    await (storage as any).setSystemAlert({ kind: opts.kind, provider: opts.provider, message: opts.message, active: true });
  }
}

/** Default alert clearer — self-heal via storage.clearSystemAlert. */
async function defaultClearAlert(kind: string, provider?: string): Promise<void> {
  const storage = await import("../storage.js");
  if (typeof (storage as any).clearSystemAlert === "function") {
    await (storage as any).clearSystemAlert(kind, provider);
  }
}

// ─── Orchestration ────────────────────────────────────────────────────────────

export type AlertSender = (opts: { kind: string; provider?: string; message: string }) => Promise<void> | void;
export type AlertClearer = (kind: string, provider?: string) => Promise<void> | void;

export type MonitorDeps = {
  /** Read tip of origin/main + commit time. Defaults to `git log`. */
  getMainRef?: () => Promise<MainRef> | MainRef;
  /** Read a service's running commit. Defaults to Railway GraphQL. */
  getRunningCommit?: (serviceId: string) => Promise<string | null>;
  /** Persist/raise an alert. Defaults to storage.setSystemAlert. */
  setAlert?: AlertSender;
  /** Clear an alert. Defaults to storage.clearSystemAlert. */
  clearAlert?: AlertClearer;
  now?: () => number;
  thresholdMinutes?: number;
  services?: RailwayService[];
  enabled?: boolean;
};

export type MonitorResult = {
  mainRef: MainRef | null;
  evaluations: DriftEvaluation[];
  /** Number of services for which an alert is currently active (raised this run). */
  alertsActive: number;
  /** A monitor-level error occurred (git/Railway unreachable). */
  hadError: boolean;
  errors: string[];
};

/**
 * Run the deploy-drift check across all configured services. Raises an alert for
 * each service past the drift threshold, clears the alert for each service in
 * sync (self-heal), and returns a structured result. Never throws for a
 * per-service Railway error — it records the error and leaves that service's
 * alert state untouched (we don't clear what we couldn't verify).
 *
 * `hadError` is true if the main ref could not be read or any service lookup
 * failed; the runner should exit non-zero in that case so a broken monitor is
 * visibly red in CI.
 */
export async function runDeployDriftMonitor(deps: MonitorDeps = {}): Promise<MonitorResult> {
  const now = (deps.now || Date.now)();
  const thresholdMinutes = deps.thresholdMinutes ?? DEPLOY_DRIFT_THRESHOLD_MINUTES;
  const services = deps.services ?? RAILWAY_SERVICES;
  const enabled = deps.enabled ?? DEPLOY_DRIFT_ALERT_ENABLED;
  const getMainRef = deps.getMainRef || defaultGetMainRef;
  const getRunningCommit = deps.getRunningCommit || defaultGetRunningCommit;
  const setAlert = deps.setAlert || defaultSetAlert;
  const clearAlert = deps.clearAlert || defaultClearAlert;

  const errors: string[] = [];

  let mainRef: MainRef;
  try {
    mainRef = await getMainRef();
  } catch (e: any) {
    const msg = `failed to read tip of origin/main: ${e?.message || e}`;
    errors.push(msg);
    return { mainRef: null, evaluations: [], alertsActive: 0, hadError: true, errors };
  }

  const evaluations: DriftEvaluation[] = [];
  let alertsActive = 0;

  for (const svc of services) {
    let running: string | null;
    try {
      running = await getRunningCommit(svc.id);
    } catch (e: any) {
      const msg = `${svc.name}: failed to read running commit from Railway: ${e?.message || e}`;
      errors.push(msg);
      evaluations.push({
        service: svc.name,
        mainSha: mainRef.sha, mainShort: short(mainRef.sha),
        runningSha: null, runningShort: null,
        drifted: false,
        driftAgeMin: Math.max(0, Math.floor((now - mainRef.committedAtMs) / 60000)),
        shouldAlert: false,
        error: String(e?.message || e),
        message: msg,
      });
      continue;
    }

    const evaluation = evaluateDrift(svc.name, mainRef, running, now, thresholdMinutes);
    evaluations.push(evaluation);

    if (evaluation.error) {
      // Running commit unknown (no SUCCESS deployment). Don't alert, don't clear.
      errors.push(evaluation.message);
      continue;
    }

    const kind = deployDriftAlertKind(svc.name);
    try {
      if (enabled && evaluation.shouldAlert) {
        await setAlert({ kind, provider: svc.name, message: evaluation.message });
        alertsActive++;
      } else if (!evaluation.drifted) {
        // In sync → clear any prior drift alert for this service (self-heal).
        await clearAlert(kind, svc.name);
      }
      // Drifted but within grace → leave existing alert state as-is.
    } catch (e: any) {
      errors.push(`${svc.name}: failed to update system alert: ${e?.message || e}`);
    }
  }

  return { mainRef, evaluations, alertsActive, hadError: errors.length > 0, errors };
}
