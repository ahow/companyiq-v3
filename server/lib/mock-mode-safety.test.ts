import assert from "node:assert/strict";
import {
  isProductionRuntime,
  assertMockModeSafe,
  isUnscoredSentinel,
  UNSCORED_SENTINEL,
  __providerClassesForTests,
} from "./ai-providers";
import { extractAndParseJSON } from "./analyzer";

// ItemB tests — mock provider mode must be SAFE:
//   (part 1) refuse mock mode in a production/Railway runtime (hard startup error)
//   (part 2) a stub/empty model response resolves to UNSCORED/abstain, never a
//            real score-0 "No" — verified on the real scoring path's building
//            blocks (MockProvider.complete → extractAndParseJSON → sentinel check,
//            which is exactly what server/lib/analyzer.ts scoreSingleMeasurePass
//            runs before any score coercion).

let pass = 0;
let fail = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  \u2713 ${name}`);
      pass++;
    })
    .catch((e: any) => {
      console.error(`  \u2717 ${name}: ${e?.message || e}`);
      fail++;
    });
}

console.log("Mock-mode safety tests (ItemB)");

async function run() {
  // ─── Part 1: production/Railway detection + refusal ───────────────────────
  await test("isProductionRuntime: ANY Railway marker ⇒ production", () => {
    assert.equal(isProductionRuntime({ RAILWAY_ENVIRONMENT_NAME: "production" } as any), true);
    assert.equal(isProductionRuntime({ RAILWAY_ENVIRONMENT_NAME: "sprint-10-preview" } as any), true);
    assert.equal(isProductionRuntime({ RAILWAY_PROJECT_ID: "c1166ef6" } as any), true);
    assert.equal(isProductionRuntime({ RAILWAY_SERVICE_ID: "svc" } as any), true);
    assert.equal(isProductionRuntime({ RAILWAY_REPLICA_ID: "r" } as any), true);
    assert.equal(isProductionRuntime({ RAILWAY_PRIVATE_DOMAIN: "x.railway.internal" } as any), true);
  });

  await test("isProductionRuntime: NODE_ENV=production ⇒ production", () => {
    assert.equal(isProductionRuntime({ NODE_ENV: "production" } as any), true);
  });

  await test("isProductionRuntime: clean / test env ⇒ not production", () => {
    assert.equal(isProductionRuntime({ NODE_ENV: "test" } as any), false);
    assert.equal(isProductionRuntime({} as any), false);
    // empty-string markers are not 'present'
    assert.equal(isProductionRuntime({ RAILWAY_ENVIRONMENT: "" } as any), false);
  });

  await test("assertMockModeSafe: THROWS when a mock flag is set in a Railway runtime", () => {
    assert.throws(
      () => assertMockModeSafe({ AI_PROVIDER_MODE: "mock", RAILWAY_ENVIRONMENT_NAME: "production" } as any),
      /mock provider mode/i,
    );
    assert.throws(
      () => assertMockModeSafe({ MOCK_PROVIDERS: "1", RAILWAY_PROJECT_ID: "c1166ef6" } as any),
      /refusing to start/i,
    );
    assert.throws(
      () => assertMockModeSafe({ LLM_MOCK: "true", NODE_ENV: "production" } as any),
      /mock provider mode/i,
    );
    // Even a non-production Railway env (preview) must block mock mode (conservative).
    assert.throws(
      () => assertMockModeSafe({ AI_PROVIDER_MODE: "mock", RAILWAY_ENVIRONMENT_NAME: "sprint-10-preview" } as any),
      /mock provider mode/i,
    );
  });

  await test("assertMockModeSafe: does NOT throw for mock in a non-production runtime (CI/local)", () => {
    assert.doesNotThrow(() => assertMockModeSafe({ AI_PROVIDER_MODE: "mock", NODE_ENV: "test" } as any));
    assert.doesNotThrow(() => assertMockModeSafe({ MOCK_PROVIDERS: "1" } as any));
  });

  await test("assertMockModeSafe: does NOT throw for a production runtime WITHOUT any mock flag", () => {
    assert.doesNotThrow(() => assertMockModeSafe({ RAILWAY_ENVIRONMENT_NAME: "production" } as any));
    assert.doesNotThrow(() => assertMockModeSafe({ NODE_ENV: "production" } as any));
  });

  // ─── Part 2: stub/mock response → UNSCORED/abstain, never score 0 / "No" ──
  const { MockProvider } = __providerClassesForTests as any;

  await test("MockProvider JSON response is recognised as the unscored sentinel (real parse path)", async () => {
    const mock = new MockProvider("deepseek", "deepseek-chat", "deepseek");
    const text: string = await mock.complete({ system: "s", prompt: "p", json: true });
    // extractAndParseJSON is the EXACT parser the scorer runs on the model text.
    const parsed = extractAndParseJSON(text);
    assert.equal(isUnscoredSentinel(parsed), true, "mock JSON output must be a non-scoring sentinel");
    assert.equal(parsed.verdict, UNSCORED_SENTINEL);
  });

  await test("the scorer's coercion on the sentinel takes the ABSTAIN branch (never 0/No)", async () => {
    const mock = new MockProvider("glm", "glm-4.6", "glm");
    const parsed = extractAndParseJSON(await mock.complete({ system: "s", prompt: "p", json: true }));

    // Reproduce scoreSingleMeasurePass's decision order: the sentinel guard runs
    // BEFORE any score coercion, so the measure is abstained/unscored.
    assert.equal(isUnscoredSentinel(parsed), true);

    // And prove that the DANGEROUS legacy behaviour would otherwise have fired:
    // the OLD mock returned "{}" which the binary-mode coercion turns into a real
    // score-0 "No". The sentinel is intercepted before that line is ever reached.
    const legacy = extractAndParseJSON("{}");
    assert.equal(isUnscoredSentinel(legacy), false, "empty {} is NOT a sentinel (the old dangerous path)");
    const legacyScore = legacy.score === 1 ? 1 : 0; // binary-mode coercion from analyzer.ts
    const validVerdict = ["Yes", "No", "Partial"];
    const legacyVerdict =
      legacy.verdict && validVerdict.includes(legacy.verdict)
        ? legacy.verdict
        : legacyScore === 1
          ? "Yes"
          : "No";
    assert.equal(legacyScore, 0);
    assert.equal(legacyVerdict, "No"); // <-- exactly the valid-looking "No" the fix prevents
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run();
