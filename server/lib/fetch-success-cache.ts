// ─── Successful-fetch cache by logical identity (Item 11e, fix #3) ───────────
// Remembers successfully fetched+extracted documents keyed by LOGICAL document
// identity (company + doc-type + period), not by exact URL. This closes the gap
// the item11e analysis found: the existing in-memory content cache is keyed by
// exact URL, so when the same logical report is later requested at a DIFFERENT
// URL (an alternative source, a re-discovered link) and that fetch fails, the
// already-retrieved copy is lost. Keying by logical identity means a later
// failure can recall the earlier success for the same document.
//
// This is a thin, injectable store (in-memory Map by default) so it is pure and
// unit-testable, and it can be backed by a persistent store by the caller. It is
// OPT-IN via FETCH_SUCCESS_CACHE_ENABLED (default OFF) so production behaviour is
// unchanged unless deliberately enabled — nothing here is wired on by default.

import { type LogicalDocId, logicalDocKey } from "./document-fallback.js";

export interface CachedFetch {
  text: string;
  url: string;
  sourceClass?: string;
  fetchedAtMs: number;
}

export interface SuccessCacheStore {
  get(key: string): CachedFetch | undefined;
  set(key: string, value: CachedFetch): void;
  delete(key: string): void;
  size(): number;
}

/** Bounded (LRU-ish) in-memory store — the default backing store. */
export class InMemorySuccessCacheStore implements SuccessCacheStore {
  private readonly map = new Map<string, CachedFetch>();
  constructor(private readonly maxEntries = 500) {}
  get(key: string): CachedFetch | undefined {
    const v = this.map.get(key);
    if (v) {
      // refresh recency
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, value: CachedFetch): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  size(): number {
    return this.map.size;
  }
}

let defaultStore: SuccessCacheStore = new InMemorySuccessCacheStore();

/** Replace the process-default store (used by tests and for a persistent backing). */
export function setSuccessCacheStore(store: SuccessCacheStore): void {
  defaultStore = store;
}

/** Reset the process-default store to a fresh in-memory one (test helper). */
export function __resetSuccessCacheForTest(): void {
  defaultStore = new InMemorySuccessCacheStore();
}

export function isSuccessCacheEnabled(): boolean {
  return String(process.env.FETCH_SUCCESS_CACHE_ENABLED || "").toLowerCase() === "on"
    || process.env.FETCH_SUCCESS_CACHE_ENABLED === "1"
    || String(process.env.FETCH_SUCCESS_CACHE_ENABLED || "").toLowerCase() === "true";
}

/**
 * Record a successful fetch under its logical identity. No-op when a blank/empty
 * text is passed (we only cache genuine successes) or when disabled.
 */
export function rememberSuccessfulFetch(
  id: LogicalDocId,
  entry: { text: string; url: string; sourceClass?: string },
  store: SuccessCacheStore = defaultStore,
): void {
  if (!isSuccessCacheEnabled()) return;
  if (!entry.text || !entry.text.trim()) return;
  // Do not key documents with no derivable period/type — too ambiguous to be a
  // safe cross-URL match (would risk serving the wrong document).
  if (id.docType === "generic" && !id.periodKey) return;
  store.set(logicalDocKey(id), {
    text: entry.text,
    url: entry.url,
    sourceClass: entry.sourceClass,
    fetchedAtMs: Date.now(),
  });
}

/**
 * Recall a previously-cached successful fetch for this logical document, if any.
 * Returns undefined when disabled or on a miss.
 */
export function recallSuccessfulFetch(
  id: LogicalDocId,
  store: SuccessCacheStore = defaultStore,
): CachedFetch | undefined {
  if (!isSuccessCacheEnabled()) return undefined;
  if (id.docType === "generic" && !id.periodKey) return undefined;
  return store.get(logicalDocKey(id));
}
