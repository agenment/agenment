import { Redis } from 'ioredis';

export interface ProjectionCache {
  readonly driver: 'redis' | 'memory';
  isHealthy(): boolean;
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSec?: number): Promise<void>;
  del(key: string): Promise<void>;
  invalidatePrefix(prefix: string): Promise<void>;
  close(): Promise<void>;
}

export async function createProjectionCache(redisUrlInput?: string): Promise<ProjectionCache> {
  const redisUrl = (redisUrlInput ?? process.env.REDIS_URL ?? '').trim();
  if (redisUrl) {
    try {
      const client = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
      await client.connect();
      return {
        driver: 'redis',
        isHealthy: () => client.status === 'ready',
        async get<T>(key: string): Promise<T | null> {
          const raw = await client.get(key);
          if (!raw) return null;
          try {
            return JSON.parse(raw) as T;
          } catch {
            return null;
          }
        },
        async set<T>(key: string, value: T, ttlSec = 15): Promise<void> {
          await client.set(key, JSON.stringify(value), 'EX', Math.max(1, ttlSec));
        },
        async del(key: string): Promise<void> {
          await client.del(key);
        },
        async invalidatePrefix(prefix: string): Promise<void> {
          const keys = await client.keys(`${prefix}*`);
          if (keys.length > 0) await client.del(...keys);
        },
        async close(): Promise<void> {
          await client.quit().catch(() => undefined);
        }
      };
    } catch (err) {
      console.warn(`[service-kit] Redis cache unavailable, using in-memory LRU:`, err instanceof Error ? err.message : err);
    }
  }

  const store = new Map<string, { value: unknown; expiresAt: number }>();
  const MAX_ENTRIES = 500;
  return {
    driver: 'memory',
    isHealthy: () => true,
    async get<T>(key: string): Promise<T | null> {
      const item = store.get(key);
      if (!item) return null;
      if (Date.now() > item.expiresAt) {
        store.delete(key);
        return null;
      }
      return item.value as T;
    },
    async set<T>(key: string, value: T, ttlSec = 15): Promise<void> {
      if (store.size >= MAX_ENTRIES) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      store.set(key, { value, expiresAt: Date.now() + Math.max(1, ttlSec) * 1000 });
    },
    async del(key: string): Promise<void> {
      store.delete(key);
    },
    async invalidatePrefix(prefix: string): Promise<void> {
      for (const k of store.keys()) {
        if (k.startsWith(prefix)) store.delete(k);
      }
    },
    async close(): Promise<void> {
      store.clear();
    }
  };
}
