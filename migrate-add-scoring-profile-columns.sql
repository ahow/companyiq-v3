-- P1.3 ScoringProfile wiring — record the resolved profile ID + hash that governed
-- each scoring run and each individual measure score.
--
-- The ScoringProfile is resolved ONCE at job start (workspace_settings
-- `scoring_profile_id` → env `SCORING_PROFILE_ID` → "v3-current") and hashed over
-- its fully-resolved values. Persisting the id + hash on the run record and on each
-- measure score makes every verdict auditable: which profile, and whether its
-- resolved values changed (hash), produced this number.
--
-- Additive and backward-compatible: all four columns are nullable with no default,
-- so pre-wiring rows and any code path that does not resolve a profile read NULL.
-- No existing column is dropped or renamed. These columns are provenance only —
-- never read by scoring or selection logic.
--
-- Idempotent: safe to run repeatedly. Also applied automatically by `pnpm db:push`
-- (drizzle-kit diffs shared/schema.ts) and by the trial-railway-driver migration
-- runner (matches /^migrate-.*\.sql$/); this file is the explicit, reviewable
-- plain-SQL form for environments that apply SQL migrations directly.

ALTER TABLE measure_scores
  ADD COLUMN IF NOT EXISTS scoring_profile_id text,
  ADD COLUMN IF NOT EXISTS scoring_profile_hash text;

ALTER TABLE batch_runs
  ADD COLUMN IF NOT EXISTS scoring_profile_id text,
  ADD COLUMN IF NOT EXISTS scoring_profile_hash text;
