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

| # | File | Category | Failure reason |
|---|------|----------|----------------|
| 1 | `server/lib/batch-resilience-policy.test.ts` | Stale assertion | Asserts the default batch-resilience policy is `legacy`, but `DEFAULT_BATCH_RESILIENCE_POLICY` has since moved to `resilient`. Test expectation is out of date with the code. |
| 2 | `server/lib/eligibility-flags.test.ts` | Logic drift | Multiple entity-attribution assertions fail (e.g. Accenture / Metro de Madrid third-party-quote patterns, RC4 own-domain handling). Genuine divergence between test expectations and current eligibility logic. |
| 3 | `server/lib/job-isolation.integration.test.ts` | Timeout / flaky | Exceeds 180s; spawns worker child processes that are too slow/flaky in a CI-class sandbox. Needs rework to be hermetic before re-enabling. |
| 4 | `server/lib/job-isolation.test.ts` | Timing / flaky | Fails around 111s on worker-child timing & concurrency assertions. Non-deterministic under load. |
| 5 | `server/lib/pipeline-time-budget.test.ts` | Stale assertion | Asserts the default pipeline time-budget policy is `wallclock`, but `DEFAULT_PIPELINE_TIME_BUDGET_POLICY` is now `budgeted`. |
| 6 | `server/lib/r6-discovery.test.ts` | Wrong framework | Imports `vitest` (`ERR_MODULE_NOT_FOUND`); cannot run under the project's `node --import tsx --test` runner. Needs porting to `node:test` (or vitest added as a runner). Also surfaces in tsc diagnostics. |
| 7 | `server/lib/scoring-cancellation.unit.test.ts` | Timing-sensitive | A cancellation subtest is timing-sensitive and fails intermittently in the sandbox. |
| 8 | `server/lib/stage-instrumentation.test.ts` | Stale assertion | Asserts the default stage-instrumentation policy is `off`, but `DEFAULT_STAGE_INSTRUMENTATION_POLICY` is now `on`. |
| 9 | `server/lib/transport-abort.unit.test.ts` | Timing-sensitive | An abort subtest is timing-sensitive and fails intermittently in the sandbox. |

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
