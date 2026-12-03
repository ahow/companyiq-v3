/**
 * #83 / #89 — Canonical "latest VISIBLE snapshot per company" selection.
 *
 * This module is now a thin RE-EXPORT SHIM over server/lib/results-visibility.ts,
 * which holds the single shared source of truth for "a company result counts"
 * (companyResultCounts) and the per-company latest-selectable selection built on
 * it. The shim exists only so the pre-existing import path
 * (`./latest-snapshot-selection.js`) used by server/storage.ts, server/routes/api.ts
 * and the existing tests keeps working while the rule itself lives in exactly one
 * place, byte-identical across both open PRs.
 *
 * See results-visibility.ts for the full rule documentation.
 */

export {
  HIDDEN_ACCEPTANCE_STATES,
  isGenuinelyCompleteBatch,
  companyResultCounts,
  isSelectableSnapshot,
  selectLatestSelectablePerCompany,
  type CompanyResultSnapshot,
  type SnapshotBatchRow,
  type SnapshotMembership,
} from "./results-visibility.js";
