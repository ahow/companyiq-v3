-- Item 11e FIX3 — documents.http_status + documents.blocking_marker.
--
-- Records, on EVERY failed fetch, the raw HTTP status and a compact blocking
-- marker (paywall / forbidden / not_found / rate_limited / server_error /
-- timeout / connection / circuit_open / unknown), so download failures can be
-- bucketed by cause without inference. Previously only HTTP 401 was recoverable
-- from failure_reason; all other HTTP codes, anti-bot blocks and rate-limits
-- could not be distinguished. Both columns are nullable and backward-compatible:
-- existing rows read NULL, no existing column is dropped or renamed, and scoring
-- never reads them (diagnostics only).
--
-- NOTE: this migration is NOT to be applied to production as part of the
-- download-resilience branch. The engine write path is fail-open: it tolerates
-- these columns being absent at runtime, so prod continues unchanged until this
-- migration is deliberately applied.
--
-- Idempotent: safe to run repeatedly. Also applied automatically by
-- `pnpm db:push` (drizzle-kit diffs shared/schema.ts); this file is the explicit,
-- reviewable plain-SQL form for environments that apply SQL migrations directly.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS http_status integer;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS blocking_marker text;

-- Optional supporting index for provenance/marker rollups (cheap, nullable-safe).
CREATE INDEX IF NOT EXISTS documents_blocking_marker_idx
  ON documents (blocking_marker);
