#!/usr/bin/env python3
"""P1.3 follow-up (1) — ScoringProfile setting CLASSIFICATION.

Single source of truth that sorts every registry setting into one of two coarse
buckets, consumed by BOTH:
  - ci/gen-profile-registry.py  (emits the `category` field on every registry entry)
  - ci/count-profile-reads.py   (splits the read-ratchet's stop-and-ask behaviour)

────────────────────────────────────────────────────────────────────────────────
TWO BUCKETS
  scoring_retrieval — anything that can change WHAT we score, HOW we score it, or
                      WHAT evidence we retrieve: scoring math / measure / weight
                      logic, model & provider selection, prompts, retrieval /
                      search behaviour, discovery caps that change the doc set,
                      thresholds that move verdicts. A NEW read here is a
                      methodology change -> STOP-AND-ASK (maintainer approval).
  operational       — pure infra / runtime knobs that cannot move a verdict:
                      timeouts, runtime budgets, pool sizes, concurrency /
                      parallelism, drain / deadline / flush caps, buffers,
                      diagnostics / logging / tracing, worker-job orchestration &
                      isolation, credit-breaker guardrails, proxy / endpoint /
                      credential plumbing, server bind / build identity. A NEW
                      read here is tracked by the ratchet but may be baselined
                      AUTONOMOUSLY (no maintainer stop-and-ask).

────────────────────────────────────────────────────────────────────────────────
MAPPING FROM THE EXISTING `klass` TAXONOMY (registry.generated.ts)
  core-ws   -> scoring_retrieval   (ALWAYS). The per-workspace settings resolved
              in analyzer.resolveAnalysisSettings ARE the scoring/retrieval knobs
              (ensemble, cascade models, retrieval_v2, scoring_max_tokens, ...).
  core-sff  -> scoring_retrieval   (ALWAYS). The scoring-fix-flags.ts flags are,
              by construction, scoring/retrieval methodology switches — even the
              ones whose NAME contains an infra-looking word
              (e.g. CORPUS_READINESS_RETRY_CONCURRENCY), so klass OVERRIDES the
              name patterns for this bucket.
  tail      -> MIXED. Classified by the operational NAME patterns below:
              operational iff a pattern matches, else scoring_retrieval.

WHY THE DEFAULT IS scoring_retrieval (STRICT):
  A genuinely NEW read is never in the curated core-ws / core-sff sets, so the
  gate treats it as `tail` and classifies by name. Anything that does not clearly
  look like infra falls through to scoring_retrieval, i.e. a NEW unrecognised read
  still trips stop-and-ask. Mis-classification therefore errs toward MORE
  maintainer review, never less — it can never silently wave through a new
  scoring read.
"""
import re

# ── Operational NAME patterns (matched on the ENV var name, upper-snake) ────────
# Tuned against the real registry.generated.ts `tail` entries so that no
# verdict-affecting knob is caught. Each entry is (compiled regex, short reason).
_OPERATIONAL_PATTERNS = [
    # database / connection pools
    (r"^PG_", "postgres pool/connection infra"),
    (r"^DATABASE_URL$", "database connection string"),
    (r"_POOL_MAX$", "connection/worker pool size"),
    (r"_POOL_SIZE$", "pool size"),
    (r"_CONNECTION_TIMEOUT_MS$", "connection timeout"),
    (r"_QUERY_RETRIES$", "db query retry budget"),
    # concurrency / parallelism / subprocess (throughput, not verdicts)
    (r"CONCURRENCY", "concurrency / parallelism"),
    (r"_SUBPROC$", "subprocess parallelism"),
    (r"^MAX_CONCURRENT_", "max concurrent workers"),
    (r"_PARALLEL_POLICY$", "parallelism policy (bench)"),
    # timeouts / runtime budgets / deadlines / caps / intervals (runtime only)
    (r"_TIMEOUT_MS$", "runtime timeout"),
    (r"_BUDGET_MS$", "runtime time budget"),
    (r"_DEADLINE_MS$", "runtime deadline"),
    (r"_CAP_MS$", "runtime cap"),
    (r"_WATCH_MS$", "watch interval"),
    (r"_COOLDOWN_MS$", "cooldown interval"),
    (r"_REQUEUE_MS$", "requeue delay"),
    (r"_HEARTBEAT_MS$", "heartbeat interval"),
    (r"_INTERVAL_MS$", "sampling/poll interval"),
    (r"_HOLD_MS$", "hold delay"),
    (r"_RECHECK_MS$", "recheck interval"),
    # buffers / flush / persistence plumbing (sinks)
    (r"_BUFFER_MAX$", "write buffer size"),
    (r"_FLUSH_MS$", "flush interval"),
    (r"_FLUSH_ROWS$", "flush batch size"),
    (r"_PERSIST_ENABLED$", "persistence on/off"),
    (r"^SINK_", "sink drain/pool infra"),
    (r"DRAIN", "sink drain"),
    # browser / fetch transport infra
    (r"^BROWSER_", "headless browser infra"),
    # diagnostics / logging / instrumentation / tracing / profiling
    (r"^DIAG_", "diagnostics instrumentation"),
    (r"_INSTRUMENTATION$", "instrumentation toggle"),
    (r"_SAMPLER$", "diagnostic sampler"),
    (r"_SAMPLE_RATE$", "diagnostic sample rate"),
    (r"_LOGGING_ENABLED$", "logging toggle"),
    (r"SLOW_OP", "slow-op diagnostics"),
    (r"STAGE_TIMERS$", "stage timing diagnostics"),
    (r"RUNTIME_ENABLED$", "runtime diagnostics toggle"),
    (r"RUNTIME_INTERVAL", "runtime diagnostics interval"),
    (r"TRACE_URLS$", "url tracing diagnostics"),
    (r"^BLOCK_MIN_MS$", "cpu-profile diagnostics"),
    # worker / job / process orchestration & isolation
    (r"^JOB_", "job orchestration"),
    (r"^WORKER_", "worker orchestration"),
    (r"ISOLATION", "process isolation"),
    (r"^CIQ_CHILD", "child-process orchestration"),
    (r"^CIQ_ISOLATED", "isolated child orchestration"),
    (r"^CIQ_PROCESS_ROLE$", "process role"),
    (r"^RUN_WORKER$", "worker launch toggle"),
    (r"OWNERSHIP_WATCH", "ownership watchdog"),
    # credit-breaker / pause (billing guardrails, not verdicts)
    (r"^CREDIT_BREAKER", "credit breaker guardrail"),
    (r"^CREDIT_PAUSE", "credit pause guardrail"),
    (r"OFFPEAK", "off-peak scheduling guardrail"),
    # usage / attribution persistence plumbing
    (r"^LLM_USAGE_", "llm-usage logging plumbing"),
    (r"^PAID_CALL_", "paid-call attribution plumbing"),
    (r"^STAGE_PROFILE_", "stage-profile sink plumbing"),
    # proxy / network / credential / endpoint plumbing
    (r"^EVOMI_PROXY_", "proxy infra"),
    (r"_PROXY_", "proxy infra"),
    (r"_API_KEY$", "api credential"),
    (r"_API_BASE$", "api endpoint"),
    (r"_API_BASE_URL$", "api endpoint"),
    (r"_BASE_URL$", "service endpoint"),
    (r"_TOKEN$", "auth token"),
    # server bind / build / environment identity
    (r"^NODE_ENV$", "runtime environment flag"),
    (r"^PORT$", "server bind port"),
    (r"^HOME$", "home dir"),
    (r"^GIT_SHA$", "build identity"),
    (r"^SOURCE_SHA$", "build identity"),
    (r"^GIT_", "build identity"),
]

_OPERATIONAL_COMPILED = [(re.compile(p), why) for p, why in _OPERATIONAL_PATTERNS]

SCORING_RETRIEVAL = "scoring_retrieval"
OPERATIONAL = "operational"

# Explicit escape hatch: ENV names that match an operational pattern by accident
# but are genuinely scoring/retrieval. Empty today (core-ws/core-sff are already
# protected via klass in classify_entry); kept so a future exception is a one-line
# add rather than a pattern rewrite.
_SCORING_FORCE = set()


def classify_name(name):
    """Classify a bare ENV var name by the operational NAME patterns alone.

    Used for `tail` entries and for any read NOT found in the curated
    core-ws/core-sff sets (i.e. every genuinely new read). Returns OPERATIONAL
    only on a positive infra-pattern match; otherwise SCORING_RETRIEVAL (strict).
    """
    if not name or name in _SCORING_FORCE:
        return SCORING_RETRIEVAL
    for rx, _why in _OPERATIONAL_COMPILED:
        if rx.search(name):
            return OPERATIONAL
    return SCORING_RETRIEVAL


def operational_reason(name):
    """Return the short reason an ENV name is operational, or None."""
    if not name or name in _SCORING_FORCE:
        return None
    for rx, why in _OPERATIONAL_COMPILED:
        if rx.search(name):
            return why
    return None


def classify_entry(klass, env, id_):
    """Classify a registry entry. `klass` OVERRIDES name patterns for the two core
    buckets; `tail` (and anything else) is classified by name.

      core-ws / core-sff            -> scoring_retrieval (always)
      tail (and unknown klass)      -> classify_name(env or id_)
    """
    if klass in ("core-ws", "core-sff"):
        return SCORING_RETRIEVAL
    return classify_name(env or id_)
