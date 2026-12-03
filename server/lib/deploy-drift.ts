/**
 * Deploy-drift monitor — GITHUB_TOKEN-only, public-repo safe
 * ──────────────────────────────────────────────────────────────────────────────
 * Catches the failure class seen on 2026-12-02: two merges to `main` (#90, #88)
 * were NOT auto-deployed by Railway's GitHub app, and the next deploy fired ~77
 * min later on a stale commit. Nobody noticed until much later.
 *
 * How it detects drift WITHOUT any Railway token or DB access: Railway reports
 * each service's deployment result back to GitHub as a **commit status** on the
 * deployed commit, with contexts "companyiq-v3 - worker" and "companyiq-v3 - app".
 * So "main is deployed" == the tip of main has BOTH of those status contexts in
 * state `success`. We read the tip of main and its commit time, read that
 * commit's combined statuses — both via the GitHub REST API using the built-in
 * GITHUB_TOKEN — and, once the commit is older than a grace window, alert if
 * either required context is missing or not `success`.
 *
 * Why 15-min cadence + 20-min grace: a normal Railway deploy posts its success
 * status well inside 20 minutes, so a healthy deploy never trips the alert; a
 * commit still missing a success status after the grace window is the anomaly.
 * A 15-min cron adds up to ~15 min detection latency — fast enough to catch a
 * missed deploy the same operator shift, cheap enough to run forever.
 *
 * Alerting (public-repo, GITHUB_TOKEN-only): the workflow run exits non-zero
 * (visibly red) AND a GitHub Issue is opened/updated describing the drift. Both
 * use GITHUB_TOKEN only — NO RAILWAY_API_TOKEN, NO DATABASE_URL, no other secret.
 *
 * The decision logic is pure and unit-tested with no network; the GitHub reads
 * and the issue write are injected so tests never touch the network.
 */

// ─── Config (env-overridable, sensible defaults) ──────────────────────────────

/** Grace window (minutes): alert only once the main tip is older than this and a
 *  required status context is still missing / not success. Default 20. */
export const DEPLOY_DRIFT_THRESHOLD_MINUTES = (() => {
  const v = parseInt(process.env.DEPLOY_DRIFT_THRESHOLD_MINUTES || "20", 10);
  return Number.isFinite(v) && v > 0 ? v : 20;
})();

/** The Railway → GitHub commit-status contexts that must be `success` on the tip
 *  of main for it to count as deployed. Override via DEPLOY_DRIFT_REQUIRED_CONTEXTS
 *  (comma-separated) if the Railway status names change. */
export const DEPLOY_DRIFT_REQUIRED_CONTEXTS = (
  process.env.DEPLOY_DRIFT_REQUIRED_CONTEXTS ||
  "companyiq-v3 - worker,companyiq-v3 - app"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/** owner/repo — defaults to the public repo; GitHub Actions sets GITHUB_REPOSITORY. */
export const DEPLOY_DRIFT_REPO = process.env.GITHUB_REPOSITORY || "ahow/companyiq-v3";

/** Distinctive issue title marker so we can find/update an existing drift issue. */
export const DEPLOY_DRIFT_ISSUE_MARKER = "Deploy drift:";
export const DEPLOY_DRIFT_ISSUE_LABEL = "deploy-drift";

// ─── Types ────────────────────────────────────────────────────────────────────

export type MainRef = {
  /** Full 40-char commit SHA at the tip of main. */
  sha: string;
  /** Commit timestamp (committer date), epoch ms. */
  committedAtMs: number;
};

/** A commit status context's resolved state (from the combined-status API). */
export type ContextState = "success" | "pending" | "failure" | "error" | "missing";

export type DriftDecision = {
  sha: string;
  shortSha: string;
  ageMinutes: number;
  /** Per-required-context state. */
  contexts: Array<{ context: string; state: ContextState }>;
  /** Required contexts that are not `success`. */
  problemContexts: Array<{ context: string; state: ContextState }>;
  /** Past the grace window AND at least one required context not success. */
  shouldAlert: boolean;
  /** Within grace but not yet all-success (informational; no alert yet). */
  waiting: boolean;
  /** All required contexts are success. */
  deployed: boolean;
  message: string;
};

function short(sha: string): string {
  return sha.slice(0, 7);
}

// ─── Pure decision core (no network) ────────────────────────────────────────────

/**
 * Decide whether the tip of main has drifted. Pure: given the commit, its age,
 * the required context names and the combined-status state map, return the
 * decision. `nowMs`, grace and required contexts are injected for deterministic
 * tests.
 *
 * @param stateByContext map from status context → its state (success/pending/
 *        failure/error). A required context absent from the map is "missing".
 */
export function decideDrift(
  main: MainRef,
  stateByContext: Record<string, ContextState>,
  nowMs: number,
  requiredContexts: string[] = DEPLOY_DRIFT_REQUIRED_CONTEXTS,
  thresholdMinutes: number = DEPLOY_DRIFT_THRESHOLD_MINUTES,
): DriftDecision {
  const ageMinutes = Math.max(0, Math.floor((nowMs - main.committedAtMs) / 60000));
  const contexts = requiredContexts.map((context) => ({
    context,
    state: (stateByContext[context] || "missing") as ContextState,
  }));
  const problemContexts = contexts.filter((c) => c.state !== "success");
  const deployed = problemContexts.length === 0;
  const overThreshold = ageMinutes > thresholdMinutes;
  const shouldAlert = !deployed && overThreshold;
  const waiting = !deployed && !overThreshold;

  let message: string;
  if (deployed) {
    message = `main ${short(main.sha)} is deployed — all ${contexts.length} required status contexts are success.`;
  } else if (waiting) {
    const probs = problemContexts.map((c) => `"${c.context}"=${c.state}`).join(", ");
    message =
      `main ${short(main.sha)} is ${ageMinutes} min old (within ${thresholdMinutes}-min grace); ` +
      `still waiting on: ${probs}. Not alerting yet.`;
  } else {
    const probs = problemContexts.map((c) => `"${c.context}"=${c.state}`).join(", ");
    message =
      `Deploy drift: tip of main ${short(main.sha)} has been un-deployed for ${ageMinutes} min ` +
      `(> ${thresholdMinutes}-min threshold). Missing/failed deploy status: ${probs}. ` +
      `Railway likely missed an auto-deploy — redeploy main.`;
  }

  return { sha: main.sha, shortSha: short(main.sha), ageMinutes, contexts, problemContexts, shouldAlert, waiting, deployed, message };
}

/** Build the issue title for a drift on a given commit (distinctive + sha-scoped). */
export function driftIssueTitle(shortSha: string): string {
  return `${DEPLOY_DRIFT_ISSUE_MARKER} main ${shortSha} not deployed`;
}

/** Build the issue body from a decision. */
export function driftIssueBody(decision: DriftDecision): string {
  const lines = [
    `**Deploy drift detected on the tip of \`main\`.**`,
    ``,
    `- Commit: \`${decision.sha}\` (\`${decision.shortSha}\`)`,
    `- Age: ${decision.ageMinutes} minutes since commit (threshold ${DEPLOY_DRIFT_THRESHOLD_MINUTES} min)`,
    ``,
    `Required deploy status contexts:`,
    ...decision.contexts.map((c) => `- \`${c.context}\`: **${c.state}**`),
    ``,
    `Railway reports a successful deployment back to GitHub as a commit status; a`,
    `missing or non-success context means that service has not deployed this commit.`,
    `Redeploy \`main\` to the affected service(s).`,
    ``,
    `_Raised automatically by the deploy-drift monitor (GITHUB_TOKEN-only). This`,
    `issue is updated in place while drift persists and closed when all contexts`,
    `return to success._`,
  ];
  return lines.join("\n");
}

// ─── GitHub REST wiring (GITHUB_TOKEN only) ─────────────────────────────────────

const GH_API = process.env.GITHUB_API_URL || "https://api.github.com";

function ghHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ciq-deploy-drift-monitor",
  };
}

/** Read the tip commit of `main` (sha + committer timestamp) via the REST API. */
export async function fetchMainRef(repo: string, token: string): Promise<MainRef> {
  const resp = await fetch(`${GH_API}/repos/${repo}/commits/main`, { headers: ghHeaders(token) });
  if (!resp.ok) throw new Error(`GitHub commits/main HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const json: any = await resp.json();
  const sha: string = json.sha;
  const iso: string = json.commit?.committer?.date || json.commit?.author?.date;
  const committedAtMs = Date.parse(iso);
  if (!/^[0-9a-f]{40}$/.test(sha || "") || !Number.isFinite(committedAtMs)) {
    throw new Error(`could not parse main ref: sha=${sha} date=${iso}`);
  }
  return { sha, committedAtMs };
}

/** Read the combined commit status for a sha and reduce to context→state. */
export async function fetchContextStates(repo: string, sha: string, token: string): Promise<Record<string, ContextState>> {
  const resp = await fetch(`${GH_API}/repos/${repo}/commits/${sha}/status?per_page=100`, { headers: ghHeaders(token) });
  if (!resp.ok) throw new Error(`GitHub combined-status HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const json: any = await resp.json();
  const out: Record<string, ContextState> = {};
  for (const s of json.statuses || []) {
    // Statuses are returned newest-first per context; keep the first seen.
    if (s.context && !(s.context in out)) out[s.context] = String(s.state) as ContextState;
  }
  return out;
}

export type IssueApi = {
  /** Return the open drift issue number (by title marker), or null. */
  findOpenDriftIssue: () => Promise<number | null>;
  createIssue: (title: string, body: string) => Promise<number>;
  updateIssue: (num: number, title: string, body: string) => Promise<void>;
  commentIssue: (num: number, body: string) => Promise<void>;
  closeIssue: (num: number) => Promise<void>;
};

/** Default GitHub-REST-backed issue API (GITHUB_TOKEN only). */
export function defaultIssueApi(repo: string, token: string): IssueApi {
  const h = ghHeaders(token);
  return {
    async findOpenDriftIssue() {
      const resp = await fetch(`${GH_API}/repos/${repo}/issues?state=open&per_page=100`, { headers: h });
      if (!resp.ok) throw new Error(`GitHub list-issues HTTP ${resp.status}`);
      const arr: any[] = await resp.json();
      const hit = arr.find((i) => !i.pull_request && typeof i.title === "string" && i.title.startsWith(DEPLOY_DRIFT_ISSUE_MARKER));
      return hit ? hit.number : null;
    },
    async createIssue(title, body) {
      const resp = await fetch(`${GH_API}/repos/${repo}/issues`, {
        method: "POST", headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ title, body, labels: [DEPLOY_DRIFT_ISSUE_LABEL] }),
      });
      if (!resp.ok) throw new Error(`GitHub create-issue HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
      return (await resp.json()).number;
    },
    async updateIssue(num, title, body) {
      const resp = await fetch(`${GH_API}/repos/${repo}/issues/${num}`, {
        method: "PATCH", headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ title, body, state: "open" }),
      });
      if (!resp.ok) throw new Error(`GitHub update-issue HTTP ${resp.status}`);
    },
    async commentIssue(num, body) {
      const resp = await fetch(`${GH_API}/repos/${repo}/issues/${num}/comments`, {
        method: "POST", headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
      if (!resp.ok) throw new Error(`GitHub comment-issue HTTP ${resp.status}`);
    },
    async closeIssue(num) {
      const resp = await fetch(`${GH_API}/repos/${repo}/issues/${num}`, {
        method: "PATCH", headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ state: "closed" }),
      });
      if (!resp.ok) throw new Error(`GitHub close-issue HTTP ${resp.status}`);
    },
  };
}

// ─── Orchestration ──────────────────────────────────────────────────────────────

export type MonitorDeps = {
  repo?: string;
  token?: string;
  getMainRef?: (repo: string, token: string) => Promise<MainRef>;
  getContextStates?: (repo: string, sha: string, token: string) => Promise<Record<string, ContextState>>;
  issueApi?: IssueApi;
  now?: () => number;
  requiredContexts?: string[];
  thresholdMinutes?: number;
};

export type MonitorResult = {
  decision: DriftDecision | null;
  alerted: boolean;
  issueNumber: number | null;
  hadError: boolean;
  errors: string[];
};

/**
 * Run the deploy-drift check. On drift past the grace window: opens or updates a
 * distinctive GitHub Issue and reports `alerted=true` (the runner then exits
 * non-zero). When all required contexts are success: closes any open drift issue
 * (best effort, self-heal). Never throws for an issue-write failure — it records
 * it; a read failure sets `hadError` so the run goes red.
 */
export async function runDeployDriftMonitor(deps: MonitorDeps = {}): Promise<MonitorResult> {
  const now = (deps.now || Date.now)();
  const repo = deps.repo || DEPLOY_DRIFT_REPO;
  const token = deps.token ?? process.env.GITHUB_TOKEN ?? "";
  const requiredContexts = deps.requiredContexts ?? DEPLOY_DRIFT_REQUIRED_CONTEXTS;
  const thresholdMinutes = deps.thresholdMinutes ?? DEPLOY_DRIFT_THRESHOLD_MINUTES;
  const errors: string[] = [];

  if (!token) {
    return { decision: null, alerted: false, issueNumber: null, hadError: true, errors: ["GITHUB_TOKEN is not set"] };
  }

  const getMainRef = deps.getMainRef || fetchMainRef;
  const getContextStates = deps.getContextStates || fetchContextStates;
  const issues = deps.issueApi || defaultIssueApi(repo, token);

  let main: MainRef;
  let states: Record<string, ContextState>;
  try {
    main = await getMainRef(repo, token);
    states = await getContextStates(repo, main.sha, token);
  } catch (e: any) {
    return { decision: null, alerted: false, issueNumber: null, hadError: true, errors: [`GitHub read failed: ${e?.message || e}`] };
  }

  const decision = decideDrift(main, states, now, requiredContexts, thresholdMinutes);

  let alerted = false;
  let issueNumber: number | null = null;
  try {
    if (decision.shouldAlert) {
      const title = driftIssueTitle(decision.shortSha);
      const body = driftIssueBody(decision);
      const existing = await issues.findOpenDriftIssue();
      if (existing != null) {
        await issues.updateIssue(existing, title, body);
        issueNumber = existing;
      } else {
        issueNumber = await issues.createIssue(title, body);
      }
      alerted = true;
    } else if (decision.deployed) {
      // self-heal: close any open drift issue
      const existing = await issues.findOpenDriftIssue();
      if (existing != null) {
        await issues.commentIssue(existing, `Resolved: main ${decision.shortSha} is now deployed (all required status contexts success). Closing.`);
        await issues.closeIssue(existing);
        issueNumber = existing;
      }
    }
    // waiting (within grace) → do nothing
  } catch (e: any) {
    errors.push(`issue update failed: ${e?.message || e}`);
  }

  return { decision, alerted, issueNumber, hadError: errors.length > 0, errors };
}
