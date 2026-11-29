#!/usr/bin/env python3
"""P0.2 CI guard — fail if a hardcoded, key-shaped literal appears in ai-providers.ts.

Catches the two failure modes we just removed:
  (a) an API-key env var assigned a string literal fallback, e.g.
        process.env.MISTRAL_API_KEY = "<literal>"
  (b) any high-entropy / known-prefix secret literal baked into the source.

It deliberately does NOT flag:
  - env-var NAMES (UPPER_SNAKE_CASE) passed as apiKeyEnv,
  - URLs, import paths, and hyphenated model ids (e.g. "mistral-large-latest").

Exit code 1 (with the offending line numbers) if anything is found; 0 otherwise.
Secret VALUES are never printed — only line numbers and a short reason.
"""
import re
import sys
import os

TARGET = os.path.join(os.path.dirname(__file__), "..", "server", "lib", "ai-providers.ts")

ENV_NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")
STRING = re.compile(r'"([^"]*)"|\'([^\']*)\'')
# Assignment of a non-empty literal to an *_API_KEY env var.
ENV_ASSIGN = re.compile(r'process\.env\.[A-Z0-9_]*API_KEY\s*=\s*["\'][^"\']+["\']')
# Well-known secret prefixes.
KEY_PREFIX = re.compile(r'^(sk-|sk_|rk_|pk_|ghp_|xox[baprs]-|AKIA)[A-Za-z0-9_\-]{8,}')


def looks_like_secret(v: str) -> bool:
    if not v or " " in v or "/" in v:
        return False
    if v.startswith("http") or v.startswith("./") or v.startswith("../"):
        return False
    if ENV_NAME.match(v):
        return False
    if KEY_PREFIX.match(v):
        return True
    # High-entropy opaque token: long, mixed letters+digits, not a hyphenated
    # lowercase model id (those are all-lowercase words joined by '-').
    if len(v) >= 24 and re.search(r"[A-Za-z]", v) and re.search(r"[0-9]", v):
        if "-" in v and v.lower() == v:
            return False  # e.g. a lowercase model id
        return True
    return False


def main() -> int:
    path = os.path.normpath(TARGET)
    violations = []
    with open(path, encoding="utf-8") as fh:
        for i, line in enumerate(fh, 1):
            if ENV_ASSIGN.search(line):
                violations.append((i, "API-key env var assigned a string literal"))
                continue
            for m in STRING.finditer(line):
                v = m.group(1) if m.group(1) is not None else m.group(2)
                if v and looks_like_secret(v):
                    violations.append((i, f"key-shaped literal (len {len(v)}, prefix {v[:3]!r})"))
    if violations:
        print("FAIL: hardcoded key-shaped literal(s) found in server/lib/ai-providers.ts:")
        for ln, reason in violations:
            print(f"  L{ln}: {reason}")
        return 1
    print("OK: no hardcoded key-shaped literals in server/lib/ai-providers.ts")
    return 0


if __name__ == "__main__":
    sys.exit(main())
