import { Redis } from 'ioredis';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtSec: number;
}

export interface RateLimiter {
  readonly driver: 'redis' | 'memory';
  check(bucketKey: string, limit: number, windowSec: number): Promise<RateLimitResult>;
  close(): Promise<void>;
}

export async function createRateLimiter(redisUrlInput?: string): Promise<RateLimiter> {
  const redisUrl = (redisUrlInput ?? process.env.REDIS_URL ?? '').trim();
  if (redisUrl) {
    try {
      const client = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
      await client.connect();
      return {
        driver: 'redis',
        async check(bucketKey, limit, windowSec) {
          const nowSec = Math.floor(Date.now() / 1000);
          const windowId = Math.floor(nowSec / windowSec);
          const key = `agenment:rl:${bucketKey}:${windowId}`;
          const count = await client.incr(key);
          if (count === 1) await client.expire(key, windowSec + 1);
          return {
            allowed: count <= limit,
            limit,
            remaining: Math.max(0, limit - count),
            resetAtSec: (windowId + 1) * windowSec
          };
        },
        async close() {
          await client.quit().catch(() => undefined);
        }
      };
    } catch {
      // Fallback to in-memory limiter
    }
  }

  const buckets = new Map<string, { count: number; resetAtSec: number }>();
  return {
    driver: 'memory',
    async check(bucketKey, limit, windowSec) {
      const nowSec = Math.floor(Date.now() / 1000);
      const windowId = Math.floor(nowSec / windowSec);
      const resetAtSec = (windowId + 1) * windowSec;
      const key = `${bucketKey}:${windowId}`;
      const existing = buckets.get(key);
      if (!existing || existing.resetAtSec <= nowSec) {
        if (buckets.size > 4000) buckets.clear();
        buckets.set(key, { count: 1, resetAtSec });
        return { allowed: true, limit, remaining: Math.max(0, limit - 1), resetAtSec };
      }
      existing.count += 1;
      return {
        allowed: existing.count <= limit,
        limit,
        remaining: Math.max(0, limit - existing.count),
        resetAtSec
      };
    },
    async close() {
      buckets.clear();
    }
  };
}
