// P1.3 — behavioural tests for the ScoringProfile read SIGNATURE gate
// (ci/count-profile-reads.py). These run in the non-quarantined CI suite and
// genuinely gate CI, exercising the gate against throwaway fixture trees so the
// real repo baseline is never touched.
//
// Required behaviours (from the maintainer):
//   1. A change that adds one NEW process.env.X read while REMOVING a different
//      one must FAIL — a bare count would pass (net 0); the signature gate must
//      catch the new signature.
//   2. A change that adds ONLY settings.scoringProfile reads must PASS — reading
//      the resolved profile is the migration target, not a violation.
//   3. Reads mentioned only in comments are ignored.
//   4. A genuinely new per-workspace settings.<key> read still FAILS.
//
// TYPE-AWARE env detection (ci/profile-read-scan.ts, TypeScript compiler API).
// The gate no longer matches only the literal `process.env.X`; it flags every
// property read on a value TYPED NodeJS.ProcessEnv, however it is reached:
//   5. An aliased binding `const e = process.env; e.NEW_FLAG` must FAIL.
//   6. A defaulted param `function f(env = process.env) { env.NEW_FLAG }`
//      must FAIL.
//   7. A constant key `process.env[SOME_CONST]` is resolved to the literal and
//      must FAIL when that constant is new.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // server/lib/<file> -> repo root
const SCRIPT = join(REPO_ROOT, "ci", "count-profile-reads.py");

/** Create a fixture repo root with server/lib/ and the given source + baseline. */
function fixture(files: Record<string, string>, baselineLines: string[]) {
  const root = mkdtempSync(join(tmpdir(), "prr-"));
  mkdirSync(join(root, "server", "lib"), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  const baseline = join(root, "baseline.txt");
  writeFileSync(baseline, baselineLines.join("\n") + (baselineLines.length ? "\n" : ""));
  return { root, baseline };
}

function runGate(root: string, baseline: string) {
  const res = spawnSync("python3", [SCRIPT, "--root", root, "--baseline", baseline], {
    encoding: "utf8",
  });
  return { status: res.status, out: (res.stdout || "") + (res.stderr || "") };
}

test("FAILS when a new process.env read is swapped in for a removed one (count unchanged)", () => {
  // Baseline knows server/lib/a.ts reads OLD_KEY. The fixture now reads NEW_KEY
  // instead (OLD removed, NEW added) — a count gate sees no change; the
  // signature gate must flag the new signature.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const x = process.env.NEW_KEY;\n" },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_KEY/);
});

test("PASSES when only settings.scoringProfile reads are added", () => {
  // Baseline knows a.ts reads KEEP. The fixture keeps KEEP and adds two reads of
  // settings.scoringProfile (the migration target) — must be a subset -> PASS.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export const k = process.env.KEEP;\n" +
        "export const p = settings.scoringProfile;\n" +
        "export const q = settings.scoringProfile?.id;\n",
    },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
});

test("ignores reads that appear only in comments", () => {
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export const k = process.env.KEEP; // process.env.SNEAKY_LINE\n" +
        "/* process.env.SNEAKY_BLOCK and settings.sneaky_block */\n",
    },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.doesNotMatch(out, /SNEAKY/);
});

test("FAILS when a genuinely new settings.<key> read is added", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const t = settings.new_thing;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /settings\.new_thing/);
});

test("PASSES when a read is removed (subset of baseline)", () => {
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP", "server/lib/a.ts\tprocess.env.GONE"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
});


test("FAILS when a new env read reaches env through an aliased binding", () => {
  // `const e = process.env; e.NEW_FLAG` — the literal `process.env.NEW_FLAG`
  // never appears, but `e` is typed NodeJS.ProcessEnv so the read must be caught.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "const e = process.env;\nexport const x = e.NEW_FLAG;\n" },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_FLAG/);
});

test("FAILS when a new env read reaches env through a defaulted parameter", () => {
  // `function f(env = process.env) { return env.NEW_FLAG }` — `env` defaults to
  // process.env, so it is typed NodeJS.ProcessEnv and the read must be caught.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export function f(env = process.env) {\n  return env.NEW_FLAG;\n}\n",
    },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_FLAG/);
});

test("FAILS when a new env read uses a constant key (resolved to the literal)", () => {
  // `process.env[SOME_CONST]` with SOME_CONST a string-literal constant — the
  // key is resolved to its literal value, so a NEW constant key is flagged.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        'const SOME_CONST = "NEW_RESOLVED";\nexport const y = process.env[SOME_CONST];\n',
    },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.NEW_RESOLVED/);
});

test("records a fully dynamic key once per file as process.env.<dynamic>", () => {
  // `process.env[name]` where `name` is a parameter cannot be resolved — it is
  // recorded as a single per-file `<dynamic>` signature, and a new one FAILS.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export function g(name: string) {\n  return process.env[name];\n}\n",
    },
    ["server/lib/a.ts\tprocess.env.OLD_KEY"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /process\.env\.<dynamic>/);
});

// ── P1.3 follow-up (1): category-aware stop-and-ask split ─────────────────────
// A NEW read's governance depends on WHAT it reads (ci/setting_classification.py):
//   operational (infra/runtime: timeouts, pool sizes, drains, concurrency) →
//     tracked + reported but ALLOWED AUTONOMOUSLY (gate PASSES);
//   scoring_retrieval (anything that can move a verdict) → STOP-AND-ASK (FAILS).
// A new read's bucket is looked up from the real registry's `category` when the
// name is present there, else from classify_name() (the strict allowlist rule) —
// the same path real CI uses. Operational fixtures below use allowlisted keys
// that resolve operational either way; scoring fixtures use names that are absent
// from the registry AND off the allowlist, so classify_name() -> scoring_retrieval.

test("PASSES autonomously when the only new read is OPERATIONAL (infra timeout)", () => {
  // PG_CONNECTION_TIMEOUT_MS is on the reviewed operational allowlist (a db
  // connection-acquire timeout — pure transport, cannot move a verdict) ->
  // operational -> autonomous pass. NB: a generic `*_TIMEOUT_MS` is NO LONGER
  // auto-operational; only allowlisted keys are.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const t = process.env.PG_CONNECTION_TIMEOUT_MS;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  // Still tracked/reported, not silently ignored:
  assert.match(out, /NEW OPERATIONAL/);
  assert.match(out, /PG_CONNECTION_TIMEOUT_MS/);
});

test("PASSES autonomously for a new operational sink-drain read", () => {
  // SINK_DRAIN_DEADLINE_MS is explicitly allowlisted (sink drain deadline on
  // shutdown — pure plumbing, the real sink-drain.ts case) -> operational.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const d = process.env.SINK_DRAIN_DEADLINE_MS;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 0, out);
  assert.match(out, /SINK_DRAIN_DEADLINE_MS/);
});

test("FAILS (stop-and-ask) when a new SCORING/RETRIEVAL read is added", () => {
  // No operational pattern matches -> scoring_retrieval (strict default) -> the
  // gate must FAIL and demand maintainer approval, exactly as before the split.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const s = process.env.NEW_SCORING_KNOB;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /SCORING\/RETRIEVAL/);
  assert.match(out, /NEW_SCORING_KNOB/);
  assert.match(out, /maintainer approval/);
});

test("FAILS when new reads mix operational and scoring/retrieval (scoring dominates)", () => {
  // An operational read alone would pass, but any new scoring/retrieval read in
  // the same change still trips stop-and-ask — the operational one is reported too.
  const { root, baseline } = fixture(
    {
      "server/lib/a.ts":
        "export const k = process.env.KEEP;\n" +
        "export const t = process.env.PG_POOL_MAX;\n" +          // operational (allowlisted)
        "export const s = process.env.RETRIEVAL_FUDGE_FACTOR;\n", // scoring_retrieval (RETRIEVAL_ forced)
    },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /RETRIEVAL_FUDGE_FACTOR/);
  assert.match(out, /NEW OPERATIONAL/);          // operational one still tracked
  assert.match(out, /PG_POOL_MAX/);
});

test("new scoring/retrieval settings.<key> read still trips stop-and-ask", () => {
  // A per-workspace settings.<key> not in the registry -> scoring_retrieval -> FAIL.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const t = settings.new_scoring_thing;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /settings\.new_scoring_thing/);
  assert.match(out, /SCORING\/RETRIEVAL/);
});

test("FAILS (stop-and-ask) when a NEW FETCH_X_TIMEOUT_MS read is added", () => {
  // Regression guard for the allowlist reclassification: a fetch-phase timeout is
  // verdict-affecting (it changes which evidence is gathered), so the `FETCH_`
  // forced-scoring prefix MUST classify it scoring_retrieval and trip stop-and-ask
  // — even though it looks like an infra `*_TIMEOUT_MS` knob. The old name-pattern
  // heuristic wrongly let `_TIMEOUT_MS` pass as operational; this asserts it no
  // longer can. Complements the operational-pass test above.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const t = process.env.FETCH_WIDGET_TIMEOUT_MS;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /FETCH_WIDGET_TIMEOUT_MS/);
  assert.match(out, /SCORING\/RETRIEVAL/);
  assert.match(out, /maintainer approval/);
});

// ── CAPACITY (approval-required) ─────────────────────────────────────────────
// The four concurrency knobs WORKER_CONCURRENCY / MAX_CONCURRENT_BROWSER /
// LLM_MAX_CONCURRENCY / MEASURE_CONCURRENCY were moved OFF the operational
// allowlist into a new `capacity` class (batch 2780: concurrency is not
// verdict-neutral while fixed per-job deadlines exist). They must now be gated
// exactly like scoring_retrieval — a NEW capacity read trips stop-and-ask and is
// NOT autonomously baselineable the way operational reads are.

test("FAILS (stop-and-ask) when a NEW capacity (concurrency) read is added", () => {
  // MEASURE_CONCURRENCY is a real registry key now classified `capacity`. A new
  // read of it (absent from the baseline) must TRIP the gate with capacity
  // messaging + a demand for maintainer approval — mirroring the FETCH_ scoring
  // case, but proving the distinct capacity branch. The gate resolves its
  // category from the real repo registry (default --registry), where the four
  // concurrency keys now carry category "capacity".
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const c = process.env.MEASURE_CONCURRENCY;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.equal(status, 1, out);
  assert.match(out, /MEASURE_CONCURRENCY/);
  assert.match(out, /CAPACITY/);
  assert.match(out, /maintainer approval/);
  // A capacity read must NOT be reported as autonomously-allowed operational.
  assert.doesNotMatch(out, /NEW OPERATIONAL/);
});

test("a capacity read is NOT autonomously baselineable (unlike operational)", () => {
  // Contrast with the operational pass-through tests above: a new operational
  // read exits 0 ("NEW OPERATIONAL ... allowed autonomously"); a new capacity
  // read must exit non-zero. WORKER_CONCURRENCY is one of the four capacity keys.
  const { root, baseline } = fixture(
    { "server/lib/a.ts": "export const k = process.env.KEEP;\nexport const w = process.env.WORKER_CONCURRENCY;\n" },
    ["server/lib/a.ts\tprocess.env.KEEP"],
  );
  const { status, out } = runGate(root, baseline);
  assert.notEqual(status, 0, out);
  assert.match(out, /WORKER_CONCURRENCY/);
  assert.match(out, /CAPACITY/);
});

test("the four concurrency keys classify as `capacity` (not operational)", () => {
  // Assert the classifier itself: the four moved keys resolve to `capacity`,
  // while a sibling concurrency knob kept as infra (MAX_CONCURRENT_SUBPROC —
  // subprocess fan-out, no verdict interaction) stays `operational`.
  const CI_DIR = join(REPO_ROOT, "ci");
  const py =
    "import sys; sys.path.insert(0, r'" + CI_DIR + "'); " +
    "import setting_classification as sc; " +
    "print(sc.classify_name('WORKER_CONCURRENCY'), sc.classify_name('MAX_CONCURRENT_BROWSER'), " +
    "sc.classify_name('LLM_MAX_CONCURRENCY'), sc.classify_name('MEASURE_CONCURRENCY'), " +
    "sc.classify_name('MAX_CONCURRENT_SUBPROC'))";
  const res = spawnSync("python3", ["-c", py], { encoding: "utf8" });
  assert.equal(res.status, 0, (res.stdout || "") + (res.stderr || ""));
  assert.equal(
    (res.stdout || "").trim(),
    "capacity capacity capacity capacity operational",
  );
});
