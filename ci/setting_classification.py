#!/usr/bin/env python3
"""P1.3 follow-up (2) — ScoringProfile setting CLASSIFICATION (explicit allowlist).

Single source of truth that sorts every registry setting into one of two coarse
buckets, consumed by BOTH:
  - ci/gen-profile-registry.py  (emits the `category` field on every registry entry)
  - ci/count-profile-reads.py   (splits the read-ratchet's stop-and-ask behaviour)

────────────────────────────────────────────────────────────────────────────────
TWO BUCKETS
  scoring_retrieval — anything that can change WHAT we score, HOW we score it, or
                      WHAT evidence we retrieve: scoring math / measure / weight
                      logic, model & provider selection, prompts, retrieval /
                      search / discovery / fetch behaviour (incl. the timeouts &
                      budgets that decide which evidence is gathered), provider
                      credentials & endpoints, thresholds that move verdicts. A
                      NEW read here is a methodology change -> STOP-AND-ASK
                      (maintainer approval).
  operational       — pure infra / runtime knobs that cannot move a verdict:
                      db pools / connection knobs, sink drain/flush, diagnostics /
                      logging, server bind / build identity, worker-job
                      orchestration & isolation that does not change evidence or
                      scoring, billing guardrails. A NEW read here is tracked by
                      the ratchet but may be baselined AUTONOMOUSLY (no maintainer
                      stop-and-ask).

────────────────────────────────────────────────────────────────────────────────
HOW A SETTING IS CLASSIFIED  (replaces the old NAME-PATTERN heuristic)
  1. If its name matches a FORCED-SCORING pattern (see _FORCED_SCORING_* below)
     -> scoring_retrieval, ALWAYS. These prefixes/suffixes mark families that
     change which evidence is gathered or which provider responds, so they can
     NEVER be operational — not even by an allowlist entry (guarded at import).
  2. Else if it is on the EXPLICIT, hand-reviewed OPERATIONAL ALLOWLIST
     (_OPERATIONAL_ALLOWLIST) -> operational. Every entry carries a one-line
     reason it cannot affect a scoring verdict.
  3. Else -> scoring_retrieval (STRICT DEFAULT). Anything not explicitly reviewed
     as infra is treated as verdict-affecting, so a NEW unrecognised read always
     trips stop-and-ask. Mis-classification can only ask for MORE review, never
     less.

MAPPING FROM THE EXISTING `klass` TAXONOMY (registry.generated.ts)
  core-ws   -> scoring_retrieval ALWAYS (per-workspace analyzer knobs: ensemble,
              cascade models, retrieval_v2, scoring_max_tokens, ...).
  core-sff  -> scoring_retrieval ALWAYS (scoring-fix-flags.ts methodology flags).
  tail      -> rule 1/2/3 above, by name.

WHY AN ALLOWLIST (not name patterns):
  The previous name-pattern heuristic wrongly bucketed verdict-affecting settings
  as operational — e.g. DISCOVERY_TIMEOUT_MS / FETCH_TIMEOUT_MS / SEARCH_TIMEOUT_MS
  / RETRIEVAL_EMBED_TIMEOUT_MS matched `_TIMEOUT_MS`, and provider *_API_KEY matched
  `_API_KEY` — even though a timeout/budget on discovery/fetch/search/retrieval or a
  provider credential changes which evidence is gathered (hence the verdict). An
  explicit allowlist means a setting is operational only if a human put it there
  with a reason; everything else defaults to scoring_retrieval.

The resolved operational set is written to ci/operational-settings.md by
ci/gen-profile-registry.py for review.
"""
import re

SCORING_RETRIEVAL = "scoring_retrieval"
OPERATIONAL = "operational"
CAPACITY = "capacity"

# ── FORCED SCORING/RETRIEVAL ─────────────────────────────────────────────────
# These families change WHICH evidence is gathered or WHICH provider responds, so
# they are ALWAYS scoring_retrieval and may NEVER appear on the operational
# allowlist (guarded at import — see _assert_allowlist_clean).
#
# Prefixes: discovery / fetch / search / retrieval / scoring / cascade knobs and
#           the browser-PDF fallback all steer the evidence set or the scoring math.
_FORCED_SCORING_PREFIXES = (
    "DISCOVERY_",
    "FETCH_",
    "SEARCH_",
    "RETRIEVAL_",
    "SCORING_",
    "CASCADE_",
    "BROWSER_PDF_",
)
# Suffix: any provider credential — changes which provider answers / whether an
# evidence source is reachable.
_FORCED_SCORING_SUFFIXES = (
    "_API_KEY",
)
# Job/pipeline run deadlines & budgets: a job/pipeline timeout or budget decides
# whether the pipeline finishes and emits a full verdict, so it is verdict-moving.
# Matches JOB_TIMEOUT_MS, JOB_TIMEOUT_BOOST_MS, PIPELINE_TIMEOUT_MS, ... but NOT
# JOB_HEARTBEAT_MS (a heartbeat interval, operational).
_FORCED_SCORING_REGEXES = (
    re.compile(r"^(JOB|PIPELINE)_.*(_TIMEOUT_MS|_BUDGET_MS)$"),
)


def is_forced_scoring(name):
    """True if NAME is in a family that must always be scoring_retrieval."""
    if not name:
        return False
    if any(name.startswith(p) for p in _FORCED_SCORING_PREFIXES):
        return True
    if any(name.endswith(s) for s in _FORCED_SCORING_SUFFIXES):
        return True
    if any(rx.search(name) for rx in _FORCED_SCORING_REGEXES):
        return True
    return False


# ── CAPACITY (APPROVAL-REQUIRED) ─────────────────────────────────────────────
# Throughput/concurrency knobs that LOOK like pure infra but are NOT verdict-
# neutral while fixed per-job deadlines exist: under high concurrency, heavy jobs
# can be killed at the watchdog/pipeline deadline before they produce or persist a
# score, so raising/lowering concurrency changes WHICH verdicts get produced
# (observed in batch 2780). They are therefore gated exactly like
# scoring_retrieval — a NEW capacity read (or a key newly landing in this set)
# must trip stop-and-ask and may NOT be baselined autonomously. They are their own
# class (not folded into scoring_retrieval) so the reason they need approval —
# capacity-vs-deadline interaction, not scoring methodology — stays explicit and
# reviewable. A capacity key may NEVER also sit on the operational allowlist
# (guarded at import — see _assert_allowlist_clean).
_CAPACITY_SET = {
    "WORKER_CONCURRENCY": "parallel jobs per worker; under fixed job deadlines, higher concurrency starves heavy jobs so they are watchdog-killed before scoring",
    "MAX_CONCURRENT_BROWSER": "parallel headless-browser contexts; contention slows evidence fetch, so jobs can hit the pipeline deadline with fewer documents retrieved",
    "LLM_MAX_CONCURRENCY": "parallel LLM calls; saturation queues scoring/measure calls, pushing jobs past the deadline before verdicts are emitted",
    "MEASURE_CONCURRENCY": "measures scored in parallel per company; higher fan-out under a fixed deadline can leave later measures unscored at the watchdog kill",
}


def is_capacity(name):
    """True if NAME is an approval-required capacity (throughput) knob."""
    return bool(name) and name in _CAPACITY_SET


# ── EXPLICIT OPERATIONAL ALLOWLIST ───────────────────────────────────────────
# key -> one-line reason it is pure infra/runtime and cannot move a scoring
# verdict. Hand-reviewed against the real registry. Anything NOT here defaults to
# scoring_retrieval (strict). An entry that matches a forced-scoring family above
# fails the import guard, preventing a verdict-affecting knob from being hidden
# here.
_OPERATIONAL_ALLOWLIST = {
    # ── database / connection pools (transport & capacity, not methodology) ──
    "DATABASE_URL": "postgres connection string — transport only",
    "PG_CONNECTION_TIMEOUT_MS": "postgres connection-acquire timeout",
    "PG_POOL_MAX": "postgres connection pool size",
    "PG_QUERY_RETRIES": "db query retry budget (transport reliability)",
    "PG_PAID_CALL_POOL_MAX": "pool size for the paid-call logging db",
    "PG_RUN_MANIFEST_POOL_MAX": "pool size for the run-manifest db",
    "PG_STAGE_PROFILE_POOL_MAX": "pool size for the stage-profile sink db",
    "PG_USAGE_POOL_MAX": "pool size for the llm-usage logging db",

    # ── diagnostics / logging / instrumentation (observability only) ──
    "BLOCK_MIN_MS": "cpu-profile script event-loop-block threshold",
    "DIAG_DB_INSTRUMENTATION": "db instrumentation on/off",
    "DIAG_DB_SAMPLE_RATE": "db diagnostics sample rate",
    "DIAG_PG_ACTIVITY_INTERVAL_MS": "pg-activity diagnostics interval",
    "DIAG_PG_ACTIVITY_SAMPLER": "pg-activity diagnostics sampler on/off",
    "DIAG_POOL_SAMPLER_MS": "pool diagnostics sampling interval",
    "DIAG_RUNTIME_ENABLED": "runtime diagnostics on/off",
    "DIAG_RUNTIME_INTERVAL_MS": "runtime diagnostics interval",
    "DIAG_SLOW_OP_MS": "slow-op diagnostics threshold",
    "DIAG_STAGE_TIMERS": "stage timing diagnostics on/off",

    # ── billing / credit guardrails (pause/throttle work, do not alter verdicts) ──
    "CREDIT_BREAKER_COOLDOWN_MS": "credit-breaker cooldown window",
    "CREDIT_BREAKER_THRESHOLD": "credit-breaker trip threshold",
    "CREDIT_BREAKER_WINDOW_MS": "credit-breaker rolling window",
    "CREDIT_PAUSE_ENABLED": "pause work when no live provider / credit alert",
    "CREDIT_PAUSE_REQUEUE_MS": "requeue delay while paused",
    "OFFPEAK_GATE_ENABLED": "off-peak scheduling gate on/off",

    # ── worker / job / process orchestration & isolation (no evidence/scoring change) ──
    "CIQ_CHILD_POOL": "pre-warmed child-pool mode on/off",
    "CIQ_CHILD_TEST_MODULE": "test-only child entry module override",
    "CIQ_ISOLATED_CHILD": "marks a forked isolated child process",
    "CIQ_PROCESS_ROLE": "process role (worker-parent vs job-child)",
    "RUN_WORKER": "launch the in-process worker on/off",
    # WORKER_CONCURRENCY intentionally omitted — approval-required `capacity`
    # (see _CAPACITY_SET): parallel jobs interact with fixed job deadlines.
    "WORKER_ISOLATION_CHILD_NICE": "child process nice level",
    "WORKER_ISOLATION_ENABLED": "run jobs in isolated child processes on/off",
    "WORKER_ISOLATION_EXIT_GRACE_MS": "grace before SIGKILL after exit decision",
    "WORKER_ISOLATION_KILL_GRACE_MS": "grace between SIGTERM and SIGKILL",
    "WORKER_ISOLATION_PARENT_PG_RESERVE": "pg connections reserved for the parent",
    "WORKER_ISOLATION_PARENT_POLL_MS": "parent-death watchdog poll interval",
    "WORKER_ISOLATION_QUARANTINE_POLL_MS": "quarantine reap poll interval",
    "WORKER_ISOLATION_REAP_WINDOW_MS": "descendant-reap window",
    "WORKER_ISOLATION_STARTUP_TIMEOUT_MS": "child warm-up (module load) timeout",
    "WORKER_LOCK_DURATION_MS": "job lock lease duration",
    "WORKER_MAX_STALLED_COUNT": "max stalled re-processing count",
    "WORKER_RUN_CLEANUP": "run worker cleanup pass on/off",
    "WORKER_STALLED_INTERVAL_MS": "stalled-job check interval",
    "OWNERSHIP_WATCH_MS": "job-ownership watchdog interval",
    "JOB_HEARTBEAT_MS": "job heartbeat interval (liveness, not a run deadline)",
    "RECONCILE_INTERVAL_MS": "reconciler sweep interval",

    # ── usage / attribution / profiling persistence plumbing (write-side only) ──
    "LLM_USAGE_BUFFER_MAX": "llm-usage write buffer size",
    "LLM_USAGE_FLUSH_MS": "llm-usage flush interval",
    "LLM_USAGE_FLUSH_ROWS": "llm-usage flush batch size",
    "LLM_USAGE_LOGGING_ENABLED": "llm-usage logging on/off",
    "PAID_CALL_ATTRIBUTION_ENABLED": "paid-call attribution logging on/off",
    "PAID_CALL_BUFFER_MAX": "paid-call write buffer size",
    "PAID_CALL_FLUSH_MS": "paid-call flush interval",
    "PAID_CALL_FLUSH_ROWS": "paid-call flush batch size",
    "STAGE_PROFILE_BUFFER_MAX": "stage-profile write buffer size",
    "STAGE_PROFILE_FLUSH_MS": "stage-profile flush interval",
    "STAGE_PROFILE_FLUSH_ROWS": "stage-profile flush batch size",
    "STAGE_PROFILE_PERSIST_ENABLED": "stage-profile persistence on/off",

    # ── sink drain / flush infra (genuine sink plumbing) ──
    "SINK_DRAIN_DEADLINE_MS": "sink drain deadline on shutdown",
    "SINK_POOL_END_CAP_MS": "sink pool end-of-run cap",

    # ── proxy transport plumbing (network path; same proxy for all fetches) ──
    "EVOMI_PROXY_HOST": "outbound proxy host",
    "EVOMI_PROXY_PASS": "outbound proxy password",
    "EVOMI_PROXY_PORT": "outbound proxy port",
    "EVOMI_PROXY_USER": "outbound proxy username",

    # ── headless browser PROCESS lifecycle (launch reliability, not fetch/PDF tuning) ──
    "BROWSER_LAUNCH_ATTEMPTS": "headless browser launch retry count",
    "BROWSER_LAUNCH_COOLDOWN_MS": "cooldown between browser launch attempts",

    # ── compute/orchestration concurrency (throughput; per-item results independent) ──
    # NB: WORKER_CONCURRENCY, MAX_CONCURRENT_BROWSER, LLM_MAX_CONCURRENCY and
    # MEASURE_CONCURRENCY are NOT here — they are approval-required `capacity`
    # (see _CAPACITY_SET above): under fixed per-job deadlines they can change which
    # verdicts get produced, so they are gated like scoring_retrieval.
    "MAX_CONCURRENT_SUBPROC": "max parallel extraction subprocesses (throughput)",

    # ── server bind / build identity / runtime env ──
    "NODE_ENV": "runtime environment flag",
    "PORT": "http server bind port",
    "HOME": "home directory (script path resolution)",
    "GIT_SHA": "build identity",
    "SOURCE_SHA": "build identity",

    # ── server admin auth ──
    "ADMIN_TOKEN": "admin-endpoint auth token (server infra, not a provider key)",

    # ── dev / benchmark / trial harness knobs (never on the production scoring path) ──
    "CS_GLM_TIMEOUT_MS": "cost-split benchmark script timeout",
    "GATE7_TIMEOUT_MS": "gate7 bytes benchmark script timeout",
    "INT_HOLD_MS": "trial-railway driver hold delay",
    "INT_TIMEOUT_MS": "trial-railway driver timeout",
    "REPRO_HOLD_MS": "browser-lifetime repro script hold delay",
    "REPRO_CONCURRENCY": "browser-lifetime repro script concurrency",
    "PROFILE_CONCURRENCY": "worker-blocking profile script concurrency",
    "TV_CONCURRENCY": "third-vote benchmark script concurrency",
}


def _assert_allowlist_clean():
    """Fail loudly if an operational allowlist entry is ALSO approval-required.

    Two regression guards the task requires, both making it impossible to
    silently demote an approval-required setting to the autonomously-baselineable
    operational bucket by adding it to the allowlist:
      - forced-scoring families (DISCOVERY_/FETCH_/SEARCH_/RETRIEVAL_/SCORING_/
        CASCADE_/BROWSER_PDF_ / *_API_KEY / job+pipeline-timeout);
      - capacity (throughput) knobs in _CAPACITY_SET.
    """
    bad_forced = sorted(k for k in _OPERATIONAL_ALLOWLIST if is_forced_scoring(k))
    if bad_forced:
        raise ValueError(
            "operational allowlist contains forced-scoring setting(s) "
            "(these families must stay scoring_retrieval): " + ", ".join(bad_forced)
        )
    bad_capacity = sorted(k for k in _OPERATIONAL_ALLOWLIST if k in _CAPACITY_SET)
    if bad_capacity:
        raise ValueError(
            "operational allowlist contains capacity setting(s) "
            "(these are approval-required, not operational): " + ", ".join(bad_capacity)
        )


_assert_allowlist_clean()


def classify_name(name):
    """Classify a bare ENV var / setting name.

      1. forced-scoring family    -> scoring_retrieval (always)
      2. capacity set             -> capacity (approval-required)
      3. on operational allowlist -> operational
      4. otherwise                -> scoring_retrieval (strict default)

    Used for `tail` entries and for any read NOT in the curated core-ws/core-sff
    sets (i.e. every genuinely new read).
    """
    if not name:
        return SCORING_RETRIEVAL
    if is_forced_scoring(name):
        return SCORING_RETRIEVAL
    if is_capacity(name):
        return CAPACITY
    if name in _OPERATIONAL_ALLOWLIST:
        return OPERATIONAL
    return SCORING_RETRIEVAL


def operational_reason(name):
    """Return the allowlist reason NAME is operational, or None if it is not."""
    if not name or is_forced_scoring(name) or is_capacity(name):
        return None
    return _OPERATIONAL_ALLOWLIST.get(name)


def capacity_reason(name):
    """Return the reason NAME is an approval-required capacity knob, or None."""
    return _CAPACITY_SET.get(name) if name else None


def classify_entry(klass, env, id_):
    """Classify a registry entry. `klass` OVERRIDES the name rules for the two core
    buckets; `tail` (and anything else) is classified by name.

      core-ws / core-sff            -> scoring_retrieval (always)
      tail (and unknown klass)      -> classify_name(env or id_)
    """
    if klass in ("core-ws", "core-sff"):
        return SCORING_RETRIEVAL
    return classify_name(env or id_)
