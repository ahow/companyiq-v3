import IORedis from "ioredis";

if (!process.env.REDIS_URL) {
  throw new Error("REDIS_URL environment variable is required");
}

export const redis = new IORedis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null, // Required for BullMQ
  enableReadyCheck: false,
});

// Separate connection for BullMQ worker (BullMQ requires separate connections for queue and worker)
export function createRedisConnection() {
  return new IORedis(process.env.REDIS_URL!, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
}

redis.on("error", (err) => {
  console.error("[Redis] Connection error:", err.message);
});

redis.on("connect", () => {
  console.log("[Redis] Connected successfully");
});

// Alias for BullMQ usage
export const getRedisConnection = createRedisConnection;

/**
 * Close the shared redis singleton (graceful shutdown / integration-test teardown).
 * The singleton connects on import and is never otherwise closed, so its socket and
 * ioredis's internal reconnect timer keep the event loop alive. quit() flushes and
 * closes cleanly; if a quit can't complete (e.g. mid-reconnect) we fall back to a
 * hard disconnect and bound the wait so teardown can't hang. Safe to call repeatedly.
 */
export async function closeRedis(): Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      redis.quit(),
      new Promise((resolve) => { timer = setTimeout(resolve, 2000); timer.unref?.(); }),
    ]);
  } catch { /* already closing */ }
  finally { if (timer) clearTimeout(timer); }
  try { redis.disconnect(); } catch { /* already disconnected */ }
}
