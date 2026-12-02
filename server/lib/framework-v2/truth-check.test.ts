// WP13-A ledger coverage for the Truth Check path.
// Run: node --import tsx --test server/lib/framework-v2/truth-check.test.ts
//
// runTruthCheck() issues a PAID OpenRouter/Perplexity call. Before this fix that
// call emitted NO paid_call_events row, so its OpenRouter spend was invisible to
// the cost ledger (the ~$4.6 / 24% meter-vs-ledger gap investigation). These
// tests assert the path now emits exactly one correctly-attributed ledger row —
// on BOTH the valid-JSON return path and the fallback (unparseable) return path,
// since the money is spent regardless of the response body.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { runTruthCheck, type TruthCheckInput } from "./truth-check.js";
import {
  __drainPaidCallBufferForTests,
  PAID_CALL_COLS,
} from "../paid-call-attribution.js";

// Column indices (must match the fixed row order in paid-call-attribution.ts).
const C = {
  request_id: 0, call_kind: 1, workspace_id: 2, batch_id: 3, job_id: 4,
  company_id: 5, framework_id: 6, measure_id: 7, role: 8, stage: 9,
  provider: 10, model: 11, endpoint: 12, input_tokens: 13, output_tokens: 14,
  total_tokens: 15, retry_count: 16, input_cost_usd: 17, output_cost_usd: 18,
  total_cost_usd: 19, emit_ts: 20,
} as const;

const INPUT: TruthCheckInput = {
  companyName: "Acme Corp",
  measureId: "m-123",
  measureTitle: "Has a net-zero target",
  measureSubstantiveDefinition: "The company has publicly committed to net zero.",
  topicTerm: "climate",
};

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  process.env.OPENROUTER_API_KEY = "test-dummy-key";
  process.env.PAID_CALL_ATTRIBUTION_ENABLED = "true";
  // Clear any rows left in the buffer by other tests / prior calls.
  __drainPaidCallBufferForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(responseJson: any): void {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => responseJson,
    text: async () => JSON.stringify(responseJson),
  })) as unknown as typeof globalThis.fetch;
}

test("emits exactly one paid_call_events row with correct provider/model/tokens (valid-JSON path)", async () => {
  stubFetch({
    choices: [{
      message: {
        content: JSON.stringify({
          verdict: "Yes",
          confidence: "High",
          reasoning: "Found a primary disclosure.",
          quotes: ["We commit to net zero by 2040."],
        }),
      },
    }],
    usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
  });

  const result = await runTruthCheck(INPUT);
  assert.equal(result.verdict, "Yes"); // path reached its normal return

  const rows = __drainPaidCallBufferForTests();
  assert.equal(rows.length, 1, "exactly one ledger row should be emitted");

  const row = rows[0];
  assert.equal(row.length, PAID_CALL_COLS);
  assert.equal(row[C.call_kind], "llm");
  assert.equal(row[C.provider], "openrouter");
  assert.equal(row[C.model], "perplexity/sonar-pro");
  assert.equal(row[C.role], "truth-check");
  assert.equal(row[C.stage], "truth-check");
  assert.equal(row[C.endpoint], "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(row[C.input_tokens], 1200);
  assert.equal(row[C.output_tokens], 300);
  assert.equal(row[C.total_tokens], 1500);
});

test("still emits a ledger row on the fallback (unparseable-JSON) return path — money was spent", async () => {
  stubFetch({
    choices: [{ message: { content: "not json at all — the model rambled" } }],
    usage: { prompt_tokens: 800, completion_tokens: 100, total_tokens: 900 },
  });

  const result = await runTruthCheck(INPUT);
  assert.equal(result.verdict, "Evidence absent"); // fallback branch taken

  const rows = __drainPaidCallBufferForTests();
  assert.equal(rows.length, 1, "ledger row must be emitted even when JSON is unparseable");
  assert.equal(rows[0][C.provider], "openrouter");
  assert.equal(rows[0][C.total_tokens], 900);
});
