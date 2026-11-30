#!/usr/bin/env python3
"""P1.3 — ScoringProfile registry generator.

Scans the real source tree and emits
`server/lib/scoring-profile/registry.generated.ts`: one declarative entry for
EVERY scoring/retrieval setting the pipeline reads today, namely

  1. core-ws   — the per-workspace settings resolved in
                 `analyzer.resolveAnalysisSettings` (workspace_settings → env →
                 hardcoded default). Precise, hand-verified precedence.
  2. core-sff  — the `process.env` flags read through the typed helpers in
                 `server/lib/scoring-fix-flags.ts` (envInt/envFloat/
                 envOnDefaultTrue/False, effectiveFlag, BOOLEAN_FLAG_DEFAULTS).
  3. tail      — every other `process.env.*` read across server/ and shared/,
                 captured with its inline default/parse contract.

Each entry records the exact resolution contract so the ScoringProfile loader is
a faithful reproduction, and the equivalence test can prove field-by-field that
`v3-current` returns the identical value the legacy code reads.

Deterministic: same tree → same output. Re-run after changing any scoring/env
read:  python3 ci/gen-profile-registry.py
"""
import re
import os
import sys
import json
import glob
from collections import defaultdict, Counter

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
# Shared classification rule (scoring_retrieval | operational). Single source of
# truth, also used by ci/count-profile-reads.py so the registry's `category`
# field and the read-ratchet's stop-and-ask split can never disagree.
from setting_classification import (  # noqa: E402
    classify_entry,
    operational_reason,
    capacity_reason,
    OPERATIONAL,
    SCORING_RETRIEVAL,
    CAPACITY,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "server", "lib", "scoring-profile", "registry.generated.ts")
OPS_MD = os.path.join(ROOT, "ci", "operational-settings.md")
CAP_MD = os.path.join(ROOT, "ci", "capacity-settings.md")

SCORING_FILES = (
    "analyzer", "scoring", "retrieval", "discovery", "pipeline", "passage",
    "ranking", "topic-lexicon", "evidence-gate", "ai-providers", "processor",
    "completeness", "aboutness", "provenance", "reliability", "framework-v2",
    "resource-pools", "bounded-pool", "anomaly",
)

# ── Precise per-workspace settings (workspace_settings → env → default) ─────────
# Mirrors analyzer.resolveAnalysisSettings exactly. id is the camelCase field.
WS = [
    ("ensembleScoring", "ensemble_scoring", None, "bool-eq-true", False, 'ws=="true"'),
    ("ensembleIterations", "ensemble_iterations", None, "int-parse", 3, "parseInt(ws||'3')"),
    ("pipelineLlm1", "pipeline_llm_1", None, "str-or", "deepseek", "ws||default"),
    ("pipelineLlm2", "pipeline_llm_2", None, "str-or", "claude", "ws||default"),
    ("pipelineLlm3", "pipeline_llm_3", None, "str-or", "openrouter", "ws||default"),
    ("scoringProvider", "scoring_provider", None, "str-or", "deepseek", "ws||default"),
    ("useBm25Retrieval", "use_bm25_retrieval", None, "bool-ne-false", True, "ws!=='false'"),
    ("bm25SkipSummarizationBelowChars", "bm25_skip_summarization_below_chars", None, "int-parse", 600000, "parseInt(ws||'600000')"),
    ("terminologyDiscoveryEnabled", "terminology_discovery_enabled", None, "bool-ne-false", True, "ws!=='false'"),
    ("twoPromptExtractionEnabled", "two_prompt_extraction_enabled", None, "bool-eq-true", False, "ws==='true'"),
    ("crossVerifyEnabled", "cross_verify_enabled", None, "bool-eq-true", False, "ws==='true'"),
    ("scoringMode", "scoring_mode", None, "str-or", "binary", "ws||default"),
    ("lowConfidenceHandling", "low_confidence_handling", None, "str-or", "downgrade", "ws||default"),
    ("scoringCascade", "scoring_cascade", "SCORING_CASCADE", "tri-default-on", True, "ws false->off; env!=0 or ws true"),
    ("cascadePrimary", "cascade_primary", None, "str-or", "deepseek", "ws||default"),
    ("cascadeSecondary", "cascade_secondary", "CASCADE_SECONDARY", "str-or3", "glm-4.6-zai", "ws||env||default"),
    ("cascadePrimaryFallback", "cascade_primary_fallback", "CASCADE_PRIMARY_FALLBACK", "str-nullish3", "openrouter", "ws??env??default"),
    ("cascadeSecondaryFallback", "cascade_secondary_fallback", "CASCADE_SECONDARY_FALLBACK", "str-nullish3", "glm-4.6", "ws??env??default"),
    ("cascadeArbiterFallback", "cascade_arbiter_fallback", "CASCADE_ARBITER_FALLBACK", "str-nullish3", "openrouter", "ws??env??default"),
    ("cascadeStageTimeoutMs", None, "CASCADE_STAGE_TIMEOUT_MS", "int-parse-max0", 180000, "max(0,parseInt(env||'180000'))"),
    ("cascadeV2", "cascade_v2", "CASCADE_V2", "tri-default-on", True, "ws false->off; ws true->on; env!=0"),
    ("cascadeArbiter", "cascade_arbiter", None, "arbiter-special", "gpt5-arbiter", "ws||(cascadeV2?gpt5-arbiter:claude-arbiter)"),
    ("retrievalV2", "retrieval_v2", "RETRIEVAL_V2", "tri-default-on", True, "ws false->off; ws true->on; env!=0"),
    ("autoReretrieval", "auto_reretrieval", "AUTO_RERETRIEVAL", "tri-default-on", True, "ws false->off; ws true->on; env!=0"),
    ("verdictCacheEnabled", "verdict_cache_enabled", "VERDICT_CACHE_ENABLED", "tri-default-on", True, "ws false->off; ws true->on; env!=0"),
    ("scoringMaxTokens", "scoring_max_tokens", "SCORING_MAX_TOKENS", "int-parse-max1-3", 6000, "max(1,parseInt(ws||env||'6000'))"),
    ("scoringMaxTokensBoost", "scoring_max_tokens_boost", "SCORING_MAX_TOKENS_BOOST", "int-parse-max1-3", 12000, "max(1,parseInt(ws||env||'12000'))"),
]


def list_source_files():
    files = []
    for base in ("server", "shared"):
        for f in glob.glob(os.path.join(ROOT, base, "**", "*.ts"), recursive=True):
            if f.endswith(".test.ts") or "__fixtures__" in f:
                continue
            files.append(f)
    # Sort for cross-machine determinism: glob() returns filesystem order, which
    # differs between a dev box and the CI runner. Many env vars are read in more
    # than one file, and extract_tail() picks the FIRST site it sees — so without a
    # stable scan order the chosen `source` file varies, breaking the CI freshness
    # diff. Sorting by path makes the registry byte-identical everywhere.
    return sorted(files)


def scan_env_reads(files):
    reads = defaultdict(list)
    env_re = re.compile(r"process\.env\.([A-Z][A-Z0-9_]*)")
    env_br = re.compile(r"process\.env\[\s*['\"]([A-Z][A-Z0-9_]*)['\"]\s*\]")
    for f in files:
        rel = os.path.relpath(f, ROOT)
        with open(f) as fh:
            for i, l in enumerate(fh):
                for m in list(env_re.finditer(l)) + list(env_br.finditer(l)):
                    reads[m.group(1)].append({"file": rel, "line": i + 1, "snippet": l.strip()[:200]})
    return reads


def scan_sff_entries():
    src = open(os.path.join(ROOT, "server", "lib", "scoring-fix-flags.ts")).read()
    entries = {}
    for m in re.finditer(r'env(Int|Float)\(\s*"([A-Z0-9_]+)"\s*,\s*([0-9_\.\-eE]+)\s*\)', src):
        kind, name, dflt = m.groups()
        entries[name] = {
            "type": "int" if kind == "Int" else "float",
            "default": float(dflt.replace("_", "")) if kind == "Float" else int(dflt.replace("_", "")),
            "helper": "env" + kind,
        }
    for m in re.finditer(r'env(OnDefaultTrue|OnDefaultFalse)\(\s*"([A-Z0-9_]+)"\s*\)', src):
        kind, name = m.groups()
        entries.setdefault(name, {"type": "bool", "default": kind == "OnDefaultTrue", "helper": "env" + kind})
    for m in re.finditer(r'effectiveFlag\(\s*"([A-Z0-9_]+)"\s*,\s*(true|false)\s*\)', src):
        name, dflt = m.groups()
        entries.setdefault(name, {"type": "bool", "default": dflt == "true", "helper": "effectiveFlag"})
    blk = re.search(r"BOOLEAN_FLAG_DEFAULTS[^{]*\{(.*?)\n\};", src, re.S).group(1)
    for m in re.finditer(r'^\s*([A-Z0-9_]+)\s*:\s*(true|false)\s*,', blk, re.M):
        name, dflt = m.groups()
        entries.setdefault(name, {"type": "bool", "default": dflt == "true", "helper": "BOOLEAN_FLAG_DEFAULTS"})
    return entries


def scan_sff_fnmap():
    """Map env flag → clean 1:1 exported accessor fn in scoring-fix-flags.ts."""
    src = open(os.path.join(ROOT, "server", "lib", "scoring-fix-flags.ts")).read()
    fnmap = {}
    for p in re.split(r"\nexport function ", src)[1:]:
        mname = re.match(r"([A-Za-z0-9_]+)\s*\(([^)]*)\)", p)
        if not mname:
            continue
        fname, args = mname.group(1), mname.group(2).strip()
        body = p[:4000]
        envs = re.findall(r'env(?:OnDefaultTrue|OnDefaultFalse|Int|Float)\(\s*"([A-Z0-9_]+)"', body)
        envs += re.findall(r'effectiveFlag\(\s*"([A-Z0-9_]+)"', body)
        envs += re.findall(r'process\.env\.([A-Z0-9_]+)', body)
        envs += re.findall(r'process\.env\[\s*"([A-Z0-9_]+)"', body)
        envs = list(dict.fromkeys(envs))
        no_req_arg = (args == "" or "?" in args or "=" in args)
        if len(envs) == 1 and no_req_arg:
            fnmap.setdefault(envs[0], fname)
    return fnmap


def extract_tail(name, sites):
    for s in sites:
        sn = s["snippet"]
        pats = [
            (r'parseInt\(\s*process\.env\.%s\s*(?:\|\||\?\?)\s*["\x27]([0-9\-]+)["\x27]' % name, "int"),
            (r'parseFloat\(\s*process\.env\.%s\s*(?:\|\||\?\?)\s*["\x27]([0-9\.\-]+)["\x27]' % name, "float"),
            (r'Number\(\s*process\.env\.%s\s*(?:\|\||\?\?)\s*["\x27]([0-9\.\-]+)["\x27]' % name, "float"),
            (r'process\.env\.%s\s*(?:\|\||\?\?)\s*["\x27]([^"\x27]*)["\x27]' % name, "str"),
            (r'process\.env\.%s\s*===\s*["\x27]([^"\x27]+)["\x27]' % name, "bool-eq"),
            (r'process\.env\.%s\s*!==\s*["\x27]([^"\x27]+)["\x27]' % name, "bool-ne"),
            (r'process\.env\[["\x27]%s["\x27]\]\s*(?:\|\||\?\?)\s*["\x27]([^"\x27]*)["\x27]' % name, "str"),
        ]
        for rx, ty in pats:
            m = re.search(rx, sn)
            if m:
                return ty, m.group(1), s["file"], s["line"]
    s0 = sites[0]
    return "str-raw", None, s0["file"], s0["line"]


def build_registry():
    files = list_source_files()
    reads = scan_env_reads(files)
    sff = scan_sff_entries()
    fnmap = scan_sff_fnmap()

    reg, seen = [], set()
    for id_, wsKey, env, ty, dflt, prec in WS:
        reg.append({"id": id_, "env": env, "wsKey": wsKey, "type": ty, "default": dflt,
                    "precedence": prec, "source": "analyzer.resolveAnalysisSettings",
                    "klass": "core-ws", "realFn": None})
        if env:
            seen.add(env)
    for name, info in sorted(sff.items()):
        if name in seen:
            continue
        seen.add(name)
        ty = {"bool": "sff-bool-on" if info["default"] else "sff-bool-off",
              "int": "sff-int", "float": "sff-float"}[info["type"]]
        reg.append({"id": name, "env": name, "wsKey": None, "type": ty, "default": info["default"],
                    "precedence": "env-only (" + info["helper"] + ")", "source": "scoring-fix-flags.ts",
                    "klass": "core-sff", "realFn": fnmap.get(name)})
    for name in sorted(reads):
        if name in seen:
            continue
        seen.add(name)
        # File only (no :line): line numbers shift with any unrelated edit, which
        # would make the CI registry-freshness diff fail spuriously. The file path
        # is the stable provenance; exact line is recoverable with grep.
        ty, dflt, f, _ln = extract_tail(name, reads[name])
        reg.append({"id": name, "env": name, "wsKey": None, "type": ty, "default": dflt,
                    "precedence": "env-only", "source": f, "klass": "tail", "realFn": None})
    # Coarse bucket for the read-ratchet split (scoring_retrieval | operational).
    # klass drives core-ws/core-sff; tail is classified by name pattern.
    for e in reg:
        e["category"] = classify_entry(e["klass"], e["env"], e["id"])
    return reg


def js(v):
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(v)
    return json.dumps(v)


def emit(reg):
    lines = [
        "// AUTO-GENERATED by ci/gen-profile-registry.py. DO NOT EDIT BY HAND.",
        "// One entry per scoring/retrieval setting the pipeline reads today",
        "// (process.env reads + per-workspace workspace_settings overrides).",
        "// Regenerate:  python3 ci/gen-profile-registry.py",
        'import type { SettingSpec } from "./registry";',
        "",
        "export const GENERATED_SETTINGS: readonly SettingSpec[] = [",
    ]
    for e in reg:
        lines.append(
            "  { id: %s, env: %s, wsKey: %s, type: %s, default: %s, precedence: %s, source: %s, klass: %s, category: %s, realFn: %s },"
            % (json.dumps(e["id"]), js(e["env"]), js(e["wsKey"]), json.dumps(e["type"]),
               js(e["default"]), json.dumps(e["precedence"]), json.dumps(e["source"]),
               json.dumps(e["klass"]), json.dumps(e["category"]), js(e["realFn"])))
    lines.append("] as const;")
    lines.append("")
    open(OUT, "w").write("\n".join(lines))


def emit_operational_md(reg):
    """Write the resolved OPERATIONAL set to ci/operational-settings.md for review.

    One row per setting classified `operational` over the real registry, each with
    the one-line allowlist reason it cannot move a scoring verdict. Everything else
    defaults to scoring_retrieval (strict). Deterministic (sorted) so the file is
    stable across machines.
    """
    ops = sorted((e for e in reg if e["category"] == OPERATIONAL),
                 key=lambda e: (e["env"] or e["id"]))
    n_scoring = sum(1 for e in reg if e["category"] == SCORING_RETRIEVAL)
    n_capacity = sum(1 for e in reg if e["category"] == CAPACITY)
    lines = [
        "<!-- AUTO-GENERATED by ci/gen-profile-registry.py. DO NOT EDIT BY HAND. -->",
        "<!-- Regenerate:  python3 ci/gen-profile-registry.py -->",
        "",
        "# Operational settings (reviewed allowlist)",
        "",
        "These are the ScoringProfile registry settings classified **operational** —",
        "pure infra/runtime knobs that cannot change a scoring verdict. Membership is",
        "an explicit hand-reviewed allowlist in `ci/setting_classification.py`; every",
        "other setting defaults to `scoring_retrieval` (strict). A NEW operational read",
        "may be baselined autonomously by the read-ratchet; a NEW scoring_retrieval read",
        "trips stop-and-ask.",
        "",
        "The forced-scoring families (`DISCOVERY_` / `FETCH_` / `SEARCH_` / `RETRIEVAL_`",
        "/ `SCORING_` / `CASCADE_` / `BROWSER_PDF_` prefixes, the `_API_KEY` suffix, and",
        "job/pipeline `*_TIMEOUT_MS`/`*_BUDGET_MS`) can NEVER appear here — an import",
        "guard fails the build if one does. The **capacity** (concurrency/throughput)",
        "knobs are a separate approval-required class — see `ci/capacity-settings.md` —",
        "and are likewise barred from this allowlist by the same import guard.",
        "",
        "| # | setting | klass | reason it cannot move a verdict |",
        "| - | ------- | ----- | ------------------------------- |",
    ]
    for i, e in enumerate(ops, 1):
        key = e["env"] or e["id"]
        reason = operational_reason(key) or "(core) — operational by allowlist"
        lines.append("| %d | `%s` | %s | %s |" % (i, key, e["klass"], reason))
    lines += [
        "",
        "**Totals:** %d operational / %d capacity / %d scoring_retrieval / %d registry entries."
        % (len(ops), n_capacity, n_scoring, len(reg)),
        "",
    ]
    open(OPS_MD, "w").write("\n".join(lines))
    return len(ops)


def emit_capacity_md(reg):
    """Write the resolved CAPACITY set to ci/capacity-settings.md for review.

    One row per setting classified `capacity` — concurrency/throughput knobs that
    are NOT verdict-neutral while fixed per-job deadlines exist, so each is
    approval-required (gated exactly like scoring_retrieval) rather than
    autonomously baselineable. Deterministic (sorted) so the file is stable.
    """
    caps = sorted((e for e in reg if e["category"] == CAPACITY),
                  key=lambda e: (e["env"] or e["id"]))
    n_ops = sum(1 for e in reg if e["category"] == OPERATIONAL)
    n_scoring = sum(1 for e in reg if e["category"] == SCORING_RETRIEVAL)
    lines = [
        "<!-- AUTO-GENERATED by ci/gen-profile-registry.py. DO NOT EDIT BY HAND. -->",
        "<!-- Regenerate:  python3 ci/gen-profile-registry.py -->",
        "",
        "# Capacity settings (approval-required)",
        "",
        "These are the ScoringProfile registry settings classified **capacity** —",
        "concurrency / throughput knobs that LOOK like pure infra but are NOT",
        "verdict-neutral while fixed per-job deadlines exist. Under high concurrency,",
        "heavy jobs can be watchdog-killed at the pipeline deadline before they produce",
        "or persist a score, so raising/lowering concurrency changes WHICH verdicts get",
        "produced (observed in batch 2780).",
        "",
        "They are therefore gated **exactly like `scoring_retrieval`**: a NEW capacity",
        "read — or any key newly landing in this set — TRIPS the read-ratchet stop-and-ask",
        "gate and may NOT be baselined autonomously (only `operational` reads may). They",
        "are a separate class (not folded into `scoring_retrieval`) so the reason they need",
        "approval — capacity-vs-deadline interaction, not scoring methodology — stays",
        "explicit and reviewable. Membership is an explicit set in",
        "`ci/setting_classification.py`; a capacity key may NEVER also appear on the",
        "operational allowlist (import guard fails the build if one does).",
        "",
        "| # | setting | klass | reason it can change which verdicts are produced |",
        "| - | ------- | ----- | ------------------------------------------------- |",
    ]
    for i, e in enumerate(caps, 1):
        key = e["env"] or e["id"]
        reason = capacity_reason(key) or "(capacity knob)"
        lines.append("| %d | `%s` | %s | %s |" % (i, key, e["klass"], reason))
    lines += [
        "",
        "**Totals:** %d capacity / %d operational / %d scoring_retrieval / %d registry entries."
        % (len(caps), n_ops, n_scoring, len(reg)),
        "",
    ]
    open(CAP_MD, "w").write("\n".join(lines))
    return len(caps)


if __name__ == "__main__":
    reg = build_registry()
    emit(reg)
    n_ops = emit_operational_md(reg)
    n_cap = emit_capacity_md(reg)
    print("wrote %s with %d entries" % (os.path.relpath(OUT, ROOT), len(reg)))
    print("wrote %s with %d operational entries" % (os.path.relpath(OPS_MD, ROOT), n_ops))
    print("wrote %s with %d capacity entries" % (os.path.relpath(CAP_MD, ROOT), n_cap))
    print("by klass:", dict(Counter(e["klass"] for e in reg)))
    print("by category:", dict(Counter(e["category"] for e in reg)))
    print("with realFn cross-check:", sum(1 for e in reg if e["realFn"]))
