# Item 2 — Revised Grader Prompt: Offline A/B Regression Experiment

**Run tag:** `experiment:item2_grading_prompt:1796331174`
**Date:** 3 December 2026
**Branch:** `experiment/item2-revised-grader-prompt` (based on `origin/main` @ `fe93489`)
**Report path:** `/home/ubuntu/ciq_rerun/item2_grading_prompt_experiment.md`

---

## 1. What was tested

Two scoring prompts were run **offline, through the real grader code path**, over the same fixed set of 50 cells:

- **Arm A — production:** `buildBinaryScoringPrompt()` (unchanged, byte-identical to `origin/main`).
- **Arm B — revised:** `buildBinaryScoringPromptRevised()` — a **separate** function that takes the production system prompt and **appends** a block of 8 neutrally-worded, approved general scoring principles (6 approved principles from `CompanyIQ_Rule_Clarifications.md` + "plans are not practice" + "scope of executive accountability"). No company names appear anywhere in the block. The user prompt is identical to production.

The production path was **not** modified. `buildBinaryScoringPromptRevised()` is never referenced by `scoreSingleMeasure`/`scoreSingleMeasurePass` or anything on the analysis path — it is called only by the experiment runner `server/scripts/item2_prompt_experiment.ts`.

### Methodology (faithful replication of the production verdict path)

- Provider/model: **deepseek / deepseek-chat** (the same the production grader uses), binary mode.
- **3-pass self-consistency majority vote** per cell (`SCORING_SELF_CONSISTENCY=3`, production default); ties → higher bucket (Yes); empty → ABSTAIN.
- Per-pass seed replicated from production `deterministicSeed(measureId, companyId, providerIndex)`; `maxTokens=6000`.
- Real prompt builders → real `completeScoring()` → real `extractAndParseJSON()` → binary coercion (`score===1 ? 1 : 0`) — the same functions production calls.
- **Stored evidence packs only** — no re-retrieval. Both arms graded the identical evidence text.
- `SCORING_STRICT_PROVIDER=true`, `EXPERIMENT_NO_FALLBACK=1` — each arm graded by deepseek only, no silent fallback.
- A fail-loud guard aborts if provider mock mode is enabled, so no mock/zero-token verdicts can contaminate the result (`mockMode=false` confirmed in the run log).
- Every LLM call wrote a `paid_call_events` ledger row tagged with the run tag; cumulative spend was checked after every call against a $2.80 abort threshold (hard cap $3.00).

### Cell set

- **25 regression cells** = 11 unanimous cells (all adjudicated **No**) + Andy's 14 rulings (3 Dec 2026). Labels: **17 No + 8 Yes**. Evidence packs pulled from `Grader_falseYes_labelling.xlsx`. The regression set is **adversarial by construction** — it is enriched with cells the production grader is known to have misgraded (false-Yes candidates under review), so a low Arm-A accuracy *on this set* is expected and is not a measure of production quality.
- **25 held-out cells** = cells not used in the review, each with a verified known label (24/25 previously graded correctly by production's stored deepseek vote). Labels: **14 Yes + 11 No**. Zero overlap with the regression triples. This set is the **unbiased** measure of whether the revised prompt helps or hurts.

---

## 2. Headline results

| Metric | Arm A (production) | Arm B (revised) | Change |
|---|---|---|---|
| **Regression accuracy (25)** | **32.0%** (8/25) | **28.0%** (7/25) | −4.0 pts |
| **Held-out accuracy (25)** | **72.0%** (18/25) | **64.0%** (16/25) | −8.0 pts |
| Overall (50) | 52.0% (26/50) | 46.0% (23/50) | −6.0 pts |

**Verdict: the revised prompt does NOT fix the R11 false Yes, and it makes grading worse, not better.** It fixes 0 of the 11 regression false-positives, reduces accuracy on both the regression and the held-out set, and breaks more previously-correct verdicts than it fixes. It should **not** be adopted as worded.

---

## 3. Does the revised prompt fix the R11 false Yes?

**No.** R11 = Salesforce Inc. / `2.2-executive-accountability`, ground-truth label **No**.

| Arm | Votes (3 passes) | Verdict | Correct? |
|---|---|---|---|
| A (production) | [1, 1, 1] | **Yes** | ✗ (reproduces the false Yes) |
| B (revised) | [1, 1, 1] | **Yes** | ✗ (**not fixed**) |

Arm A faithfully reproduces the known false Yes. The revised prompt's principle 8 ("scope of executive accountability … must cover the firm's OWN operations and workforce, not a single business line or AI product sales") was expected to flip this to No, but deepseek still returned Yes on all three passes. The tightening principle did not override the model's reading of the Salesforce evidence.

---

## 4. Does the revised prompt fix any other regression wrong verdicts?

### Arm A false positives (label No, graded Yes) — 11 cells
R01, R02, R04, R09, **R11**, R16, R17, R18, R24, R27, R28.
**Arm B fixed 0 of 11** — every one of these is still graded Yes by the revised prompt.

### Arm A false negatives (label Yes, graded No) — 6 cells
R08, R10, R12, R13, **R20**, R22.
**Arm B fixed 1 of 6:** R20 (Maersk / `1.11-ai-capability-building`, label Yes) flipped No → **Yes** (now correct). R08, R10, R12, R13, R22 remain No.

### Arm B newly broke 2 previously-correct regression verdicts
- **R07** NextEra Energy / `1.1-ai-strategy-document` (label No): A = No ✓ → B = **Yes** ✗
- **R14** Woolworths Group / `U7` (label No): A = No ✓ → B = **Yes** ✗

**Net regression effect of the revised prompt: +1 fixed (R20), −2 broken (R07, R14) ⇒ −1 cell (8/25 → 7/25).**

### Full regression cell-by-cell

| Row | Company | Measure | Label | Arm A | Arm B |
|---|---|---|---|---|---|
| R01 | NextEra Energy Inc. | 1.10-generative-ai-use | No | Yes ✗ | Yes ✗ |
| R02 | Accenture plc | 2.13-third-party-ai-risk | No | Yes ✗ | Yes ✗ |
| R03 | Maersk | 1.14-ai-product-innovation | Yes | Yes ✓ | Yes ✓ |
| R04 | Tesla Inc. | 1.3-investment-commitment | No | Yes ✗ | Yes ✗ |
| R07 | NextEra Energy Inc. | 1.1-ai-strategy-document | No | No ✓ | **Yes ✗ (broke)** |
| R08 | Siemens AG | 1.12-ai-infrastructure | Yes | No ✗ | No ✗ |
| R09 | Accenture plc | 2.11-human-oversight | No | Yes ✗ | Yes ✗ |
| R10 | KLEPIERRE SA | U8 | Yes | No ✗ | No ✗ |
| **R11** | **Salesforce Inc.** | **2.2-executive-accountability** | **No** | **Yes ✗** | **Yes ✗ (not fixed)** |
| R12 | KLEPIERRE SA | U2 | Yes | No ✗ | No ✗ |
| R13 | T. Rowe Price Group, Inc. | U3 | Yes | No ✗ | No ✗ |
| R14 | Woolworths Group Limited | U7 | No | No ✓ | **Yes ✗ (broke)** |
| R15 | Iberdrola, S.A. | U7 | No | No ✓ | No ✓ |
| R16 | Haier Smart Home Co., Ltd. | A11 | No | Yes ✗ | Yes ✗ |
| R17 | Meta Platforms Inc. | 2.9-bias-mitigation | No | Yes ✗ | Yes ✗ |
| R18 | T. Rowe Price Group, Inc. | G4 | No | Yes ✗ | Yes ✗ |
| R19 | Prologis Inc. | 1.2-strategic-objectives | No | No ✓ | No ✓ |
| R20 | Maersk | 1.11-ai-capability-building | Yes | No ✗ | **Yes ✓ (fixed)** |
| R21 | Manulife Financial Corp. | G1 | Yes | Yes ✓ | Yes ✓ |
| R22 | Tata Steel Limited | G1 | Yes | No ✗ | No ✗ |
| R23 | The PNC Financial Services | A11 | No | No ✓ | No ✓ |
| R24 | Procter & Gamble Company | 2.18-security-resilience | No | Yes ✗ | Yes ✗ |
| R26 | Huafon Chemical Co., Ltd. | 1.2-strategic-objectives | No | No ✓ | No ✓ |
| R27 | Accenture plc | 2.19-environmental-footprint | No | Yes ✗ | Yes ✗ |
| R28 | Tesla Inc. | 2.15-model-validation | No | Yes ✗ | Yes ✗ |

---

## 5. Does the revised prompt break previously-correct held-out verdicts?

**Yes — net −2 cells (18/25 → 16/25).** Three previously-correct verdicts broke; one wrong verdict was fixed.

### Held-out regressions (Arm A correct → Arm B wrong) — 3 cells

| Cell | Company | Measure | Label | Arm A | Arm B |
|---|---|---|---|---|---|
| CELL-001 | Adani Enterprises Limited | U8 | Yes | Yes ✓ | **No ✗** |
| CELL-032 | UniCredit, Società per Azioni | A4 | No | No ✓ | **Yes ✗** |
| CELL-039 | Adani Enterprises Limited | P1 | Yes | Yes ✓ | **No ✗** |

### Held-out fix (Arm A wrong → Arm B correct) — 1 cell

| Cell | Company | Measure | Label | Arm A | Arm B |
|---|---|---|---|---|---|
| CELL-033 | Enel SpA | 2.20-redress-mechanism | Yes | No ✗ | **Yes ✓** |

---

## 6. Confusion summary per arm (all 50 cells)

**Arm A (production)**

| | Verdict No | Verdict Yes |
|---|---|---|
| **Label No** | 12 (TN) | 16 (FP) |
| **Label Yes** | 8 (FN) | 14 (TP) |

Overall correct: 26/50 (52.0%).

**Arm B (revised)**

| | Verdict No | Verdict Yes |
|---|---|---|
| **Label No** | 9 (TN) | 19 (FP) |
| **Label Yes** | 8 (FN) | 14 (TP) |

Overall correct: 23/50 (46.0%).

**Direction of change:** across all 50 cells, 7 verdicts changed between arms — **5 were No → Yes and only 2 were Yes → No.** The appended principles net-**loosened** deepseek's grading (false-positives rose from 16 to 19; true-negatives fell from 12 to 9), which is the opposite of the intended tightening. True-positives and false-negatives were unchanged in aggregate.

---

## 7. Spend vs cap

| | Calls | Tokens | Cost (USD) |
|---|---|---|---|
| Arm A | 150 | 1,196,212 | $0.3458 |
| Arm B | 150 | 1,286,060 | $0.3707 |
| **Total** | **300** | **2,482,272** | **$0.7165** |

- **Hard cap: $3.00. Actual spend: $0.7165 (24% of cap). Did not stop early** (`stopped_early=false`).
- Figures reconcile exactly between the runner's own tracker (`item2_results.json` `total_cost_usd=0.71647548`) and the `paid_call_events` ledger (`SUM(total_cost_usd)` for `run_tag LIKE 'experiment:item2_grading_prompt:1796331174%'` = 300 rows, $0.7165). Provider/model on every ledger row: deepseek / deepseek-chat.

---

## 8. Verdict

**The revised prompt does NOT fix the false Yes on R11, and it does not fix any other regression-set false positive. It reduces accuracy on the unbiased held-out set (72% → 64%), breaking 3 previously-correct verdicts while fixing 1, and nets −1 on the adversarial regression set. Overall it is a net regression (52% → 46%).**

The appended general principles, as worded, bias deepseek toward Yes on balance (5 of 7 verdict changes were No → Yes). Several of the approved principles are permissive in character ("'or' means any one", "reasonable inference from adjacent text", "depth not required"), and in combination they appear to outweigh the few tightening principles ("own disclosure only", "physical-risk link", "scope of executive accountability") when all are appended together. The tightened 2.2 scope principle in particular did not change the Salesforce R11 verdict.

**Recommendation: do not adopt this revised prompt as-is.** If the clarifications are to be encoded, they likely need to be integrated into the rule-specific/anti-inference sections rather than appended as a general block, and the tightening principles may need stronger, more directive wording. This is an experimental finding only — nothing here changes the production grader.

---

## 9. Caveats / methodology notes

- **`andy_verdict_scored` superseded by rulings:** in `grader_label_joined.csv`, `andy_verdict_scored` reads "No" for all cells, including the 8 ruling cells adjudicated Yes on 3 Dec 2026. For the 14 ruling cells the **3 Dec rulings are the ground truth** used here (they supersede the joined file); the 11 unanimous cells use `andy_verdict_scored`.
- **Terminology map omitted for both arms** (not available per stored cell) → `terminologyBlock=""` in both arms; this cancels out in the A/B comparison. Likewise `temporalWarning=null` in both arms.
- Both arms are identical except for the appended principles block, so any shared omission affects both equally and does not bias the comparison.
- Post-verdict production hooks (two-step verifier, context-expansion retry, tiebreak retry, durable verdict cache) all default OFF and were not engaged; the experiment replicates the core 3-pass majority verdict only.
- The in-memory verdict cache key does not include the prompt variant, so `scoreSingleMeasure` could not be called directly for both arms in one process (cache collision). The runner therefore replicates the production majority-vote loop around the real prompt builders, `completeScoring`, and `extractAndParseJSON`.

---

## 10. Reproduction

- Results: `/home/ubuntu/ciq_rerun/item2_results.json` (100 rows: 50 cells × 2 arms, with per-pass votes).
- Cell set + labels: `/home/ubuntu/ciq_rerun/item2_cells.json`.
- Runner: `server/scripts/item2_prompt_experiment.ts` (in this branch).
- Revised prompt: `buildBinaryScoringPromptRevised()` + `REVISED_SCORING_PRINCIPLES_BLOCK` in `server/lib/analyzer.ts`.
- Ledger query: `SELECT run_tag, count(*), SUM(total_cost_usd) FROM paid_call_events WHERE run_tag LIKE 'experiment:item2_grading_prompt:1796331174%' GROUP BY run_tag;`
- tsc gate: `bash ci/check-tsc-baseline.sh` → `current=17 baseline=17 (raw error lines: 66)`, **unchanged vs origin/main** (the two `pdf-parse` TS7016 lines the gate flags are pre-existing node_modules drift present identically on pristine `origin/main`, not introduced by this change).
