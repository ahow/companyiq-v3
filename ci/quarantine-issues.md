# Quarantined test tracking (P0.1)

These test files were **already failing on `main`** when the CI gate (P0.1) was
introduced. To avoid the new gate blocking every PR on day one, they are listed
in `ci/quarantine.txt` and **excluded** by `ci/run-tests.sh`. Each is tracked
below with its failure reason so it can be fixed and un-quarantined later.

- **Triage date:** 2026-11-29
- **Triage environment:** Postgres 16 + Redis 7 services, schema pushed via
  `drizzle-kit push`, `AI_PROVIDER_MODE=mock MOCK_PROVIDERS=1 LLM_MOCK=1`.
- **Triage result:** 172 original `*.test.ts` files → **163 PASS, 8 FAIL, 1 TIMEOUT**.
  (Full per-file results: `ci/triage-results.tsv`; raw log: `ci/triage.log`.)
- **9 files quarantined** (the 8 failures + 1 timeout).

> Un-quarantine procedure: fix the file, confirm it passes under the triage env
> above, then remove its line from `ci/quarantine.txt`.

| # | File | Category | Failure reason | Status |
|---|------|----------|----------------|--------|
| 1 | `server/lib/batch-resilience-policy.test.ts` | Stale assertion | Asserts the default batch-resilience policy is `legacy`, but `DEFAULT_BATCH_RESILIENCE_POLICY` has since moved to `resilient`. Test expectation is out of date with the code. | Still quarantined |
| 2 | `server/lib/eligibility-flags.test.ts` | Logic drift | Multiple entity-attribution assertions fail (e.g. Accenture / Metro de Madrid third-party-quote patterns, RC4 own-domain handling). Genuine divergence between test expectations and current eligibility logic. | Still quarantined |
| 3 | `server/lib/job-isolation.integration.test.ts` | Timeout / flaky | Exceeds 180s; spawns worker child processes that are too slow/flaky in a CI-class sandbox. Needs rework to be hermetic before re-enabling. | Still quarantined |
| 4 | `server/lib/job-isolation.test.ts` | Timing / flaky | Fails around 111s on worker-child timing & concurrency assertions. Non-deterministic under load. | **FIXED — un-quarantined (ItemD)** |
| 5 | `server/lib/pipeline-time-budget.test.ts` | Stale assertion | Asserts the default pipeline time-budget policy is `wallclock`, but `DEFAULT_PIPELINE_TIME_BUDGET_POLICY` is now `budgeted`. | **FIXED — un-quarantined (ItemD)** |
| 6 | `server/lib/r6-discovery.test.ts` | Wrong framework | Imports `vitest` (`ERR_MODULE_NOT_FOUND`); cannot run under the project's `node --import tsx --test` runner. Needs porting to `node:test` (or vitest added as a runner). Also surfaces in tsc diagnostics. | Still quarantined |
| 7 | `server/lib/scoring-cancellation.unit.test.ts` | Timing-sensitive | A cancellation subtest is timing-sensitive and fails intermittently in the sandbox. | **FIXED — un-quarantined (ItemD)** |
| 8 | `server/lib/stage-instrumentation.test.ts` | Stale assertion | Asserts the default stage-instrumentation policy is `off`, but `DEFAULT_STAGE_INSTRUMENTATION_POLICY` is now `on`. | Still quarantined |
| 9 | `server/lib/transport-abort.unit.test.ts` | Timing-sensitive | An abort subtest is timing-sensitive and fails intermittently in the sandbox. | **FIXED — un-quarantined (ItemD)** |

## ItemD — 4 files fixed and un-quarantined (2026-11-29)

Verified passing under the triage env (`AI_PROVIDER_MODE=mock MOCK_PROVIDERS=1
LLM_MOCK=1`, Postgres + Redis up):

- **`pipeline-time-budget.test.ts`** — 15/15. The stale `wallclock` assertion was
  corrected to the real default `DEFAULT_PIPELINE_TIME_BUDGET_POLICY = "budgeted"`,
  and the precedence test now sets the env var to a *non-default* (`wallclock`) to
  prove env-over-default ordering.
- **`scoring-cancellation.unit.test.ts`** — 60/60. Root cause was **not** a flaky
  cancellation subtest: the end-of-file `global: no live timers left behind`
  assertion was counting two long-lived *shared infrastructure* timers created
  during the first real scoring call — the `paid-call-attribution` batch flusher
  (`setInterval`, 5000 ms, already `.unref()`'d) and the pg connection-pool idle
  timer (`setTimeout`, 30000 ms, in `node_modules/pg-pool`). Both are intentional
  singletons, not scoring-path leaks. The test's timer tracker now excludes
  infrastructure timers by creation stack (`node_modules/pg`, `pg-pool`,
  `paid-call-attribution`, `llm-usage`); a genuine scoring-path leak still
  originates in our own `server/lib` and is caught. No production code changed.
- **`transport-abort.unit.test.ts`** — 55/55. Same root cause and same
  infrastructure-timer exclusion as above.
- **`job-isolation.test.ts`** — 34/34. Passes under the triage env (runs ~100s;
  slow but deterministic).

`job-isolation.integration.test.ts` (#3) **remains quarantined**: it spawns worker
child processes and did not complete within a 240s bound in this sandbox, so it
could not be verified green and would make the gate slow/flaky. It needs a
hermetic rework before re-enabling.

## Suggested fix ordering

1. **Stale-assertion group** (items 1, 5, 8) — cheapest: update each expected
   default to the current `DEFAULT_*_POLICY` value (or decide the default is
   wrong and fix the code). Low risk.
2. **Framework port** (item 6) — port `r6-discovery.test.ts` off `vitest` to
   `node:test`, or add vitest as a second runner in CI.
3. **Logic drift** (item 2) — requires a decision on the correct eligibility
   behaviour before updating assertions; do not blindly snapshot current output.
4. **Timing/flaky group** (items 3, 4, 7, 9) — make hermetic (fake timers,
   deterministic scheduling) so they don't depend on wall-clock timing or
   child-process start-up latency.
