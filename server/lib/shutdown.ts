/**
 * Graceful teardown of every long-lived shared resource this process may have
 * opened: the main PG pool, the four lazy telemetry pools (usage / paid-call /
 * run-manifest / stage-profile), the redis singleton, and the pg-diag samplers.
 *
 * Why this exists: those pools and the redis singleton hold idle TCP sockets that
 * keep Node's event loop alive, so a process (notably the de-quarantined
 * worker-isolation integration test under `node --test`) never exits on its own —
 * it hangs until the CI step times out. Closing them here lets the process exit
 * WITHOUT `--test-force-exit`.
 *
 * Every closer is dynamically imported and wrapped in try/catch so one failure
 * can't leak the rest, and each closer is itself a no-op when its pool was never
 * opened (they are lazy) and idempotent, so this is safe to call more than once
 * and safe to call from a server SIGTERM handler as well as a test after() hook.
 */
export async function shutdownAllResources(): Promise<void> {
  const steps: Array<[string, () => Promise<unknown> | unknown]> = [];

  // Stop background timers FIRST so no reconcile pass runs against a pool we're
  // about to end.
  try { const m = await import("../worker.js"); steps.push(["worker", () => m.stopWorker()]); } catch { /* module not loaded */ }
  try { const m = await import("../queue.js"); steps.push(["queue", () => m.closeQueue()]); } catch { /* module not loaded */ }
  try { const m = await import("../reconciler.js"); steps.push(["reconciler", () => m.stopReconciler()]); } catch { /* module not loaded */ }
  try { const m = await import("./llm-usage.js"); steps.push(["usagePool", () => m.closeUsagePool()]); } catch { /* module not loaded */ }
  try { const m = await import("./paid-call-attribution.js"); steps.push(["paidCallPool", () => m.closePaidCallPool()]); } catch { /* module not loaded */ }
  try { const m = await import("./run-manifest.js"); steps.push(["runManifestPool", () => m.closeRunManifestPool()]); } catch { /* module not loaded */ }
  try { const m = await import("./stage-profile-sink.js"); steps.push(["stageProfilePool", () => m.closeStageProfilePool()]); } catch { /* module not loaded */ }
  try { const m = await import("../db.js"); steps.push(["mainPool", () => m.closeMainPool()]); } catch { /* module not loaded */ }
  try { const m = await import("../redis.js"); steps.push(["redis", () => m.closeRedis()]); } catch { /* module not loaded */ }
  try { const m = await import("./pg-diag.js"); steps.push(["diagnostics", () => m.stopDiagnostics()]); } catch { /* module not loaded */ }

  for (const [name, fn] of steps) {
    try { await fn(); } catch (e: any) { console.warn(`[shutdown] ${name} close failed: ${e?.message ?? e}`); }
  }
}
