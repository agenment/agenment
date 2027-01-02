import { EventEmitter } from 'node:events';
import { connect as connectNats, StringCodec, type NatsConnection, type Subscription } from 'nats';
import { Redis } from 'ioredis';

export interface PlatformEventEnvelope {
  topic: string;
  companyId: string;
  eventType: string;
  payload: Record<string, unknown>;
  publishedAt: string;
}

export type EventBusDriver = 'nats' | 'redis' | 'memory';
export type EventHandler = (envelope: PlatformEventEnvelope) => void;

export interface PlatformEventBus {
  readonly driver: EventBusDriver;
  isHealthy(): boolean;
  publish(envelope: PlatformEventEnvelope): Promise<void>;
  subscribe(pattern: string, handler: EventHandler): Promise<() => void>;
  close(): Promise<void>;
}

const sc = StringCodec();

function matchesPattern(topic: string, pattern: string): boolean {
  if (pattern === '*' || pattern === '>') return true;
  if (pattern.endsWith('.>')) {
    const prefix = pattern.slice(0, -1);
    return topic.startsWith(prefix);
  }
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1);
    return topic.startsWith(prefix) && !topic.slice(prefix.length).includes('.');
  }
  return topic === pattern;
}

export async function createPlatformEventBus(opts?: {
  natsUrl?: string;
  redisUrl?: string;
  serviceName?: string;
}): Promise<PlatformEventBus> {
  const natsUrl = (opts?.natsUrl ?? process.env.NATS_URL ?? '').trim();
  const redisUrl = (opts?.redisUrl ?? process.env.REDIS_URL ?? '').trim();

  if (natsUrl) {
    try {
      const nc: NatsConnection = await connectNats({
        servers: natsUrl,
        name: opts?.serviceName || 'agenment-svc',
        maxReconnectAttempts: -1,
        reconnectTimeWait: 1000
      });
      // Ensure JetStream stream exists when NATS runs with -js
      try {
        const jsm = await nc.jetstreamManager();
        try {
          await jsm.streams.info('AGENMENT_EVENTS');
        } catch {
          await jsm.streams.add({
            name: 'AGENMENT_EVENTS',
            subjects: ['agenment.>'],
            max_age: 7 * 24 * 3600 * 1_000_000_000
          });
        }
      } catch {
        // Core NATS pub/sub still works if JetStream is disabled
      }

      const subs = new Set<Subscription>();
      return {
        driver: 'nats',
        isHealthy: () => !nc.isClosed(),
        async publish(envelope) {
          const subject = envelope.topic.startsWith('agenment.') ? envelope.topic : `agenment.${envelope.topic}`;
          nc.publish(subject, sc.encode(JSON.stringify(envelope)));
        },
        async subscribe(pattern, handler) {
          const subject = pattern === '*' || pattern === '>' ? 'agenment.>' : pattern.startsWith('agenment.') ? pattern : `agenment.${pattern}`;
          const sub = nc.subscribe(subject);
          subs.add(sub);
          (async () => {
            for await (const msg of sub) {
              try {
                const parsed = JSON.parse(sc.decode(msg.data)) as PlatformEventEnvelope;
                handler(parsed);
              } catch {
                // Ignore malformed payloads
              }
            }
          })().catch(() => undefined);
          return () => {
            sub.unsubscribe();
            subs.delete(sub);
          };
        },
        async close() {
          for (const s of subs) s.unsubscribe();
          await nc.drain().catch(() => nc.close());
        }
      };
    } catch (err) {
      console.warn(`[service-kit] NATS (${natsUrl}) unavailable, falling back:`, err instanceof Error ? err.message : err);
    }
  }

  if (redisUrl) {
    try {
      const pub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
      const sub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
      await Promise.all([pub.connect(), sub.connect()]);
      const listeners = new Set<{ pattern: string; handler: EventHandler }>();
      await sub.psubscribe('agenment:*');
      sub.on('pmessage', (_pat, _channel, message) => {
        try {
          const env = JSON.parse(message) as PlatformEventEnvelope;
          for (const l of listeners) {
            if (matchesPattern(env.topic, l.pattern)) l.handler(env);
          }
        } catch {
          // Ignore malformed payloads
        }
      });

      return {
        driver: 'redis',
        isHealthy: () => pub.status === 'ready' && sub.status === 'ready',
        async publish(envelope) {
          await pub.publish(`agenment:${envelope.topic}`, JSON.stringify(envelope));
        },
        async subscribe(pattern, handler) {
          const entry = { pattern, handler };
          listeners.add(entry);
          return () => {
            listeners.delete(entry);
          };
        },
        async close() {
          listeners.clear();
          await Promise.all([pub.quit().catch(() => undefined), sub.quit().catch(() => undefined)]);
        }
      };
    } catch (err) {
      console.warn(`[service-kit] Redis PubSub (${redisUrl}) unavailable, falling back to memory:`, err instanceof Error ? err.message : err);
    }
  }

  const emitter = new EventEmitter();
  emitter.setMaxListeners(200);
  return {
    driver: 'memory',
    isHealthy: () => true,
    async publish(envelope) {
      emitter.emit('event', envelope);
    },
    async subscribe(pattern, handler) {
      const fn = (env: PlatformEventEnvelope) => {
        if (matchesPattern(env.topic, pattern)) handler(env);
      };
      emitter.on('event', fn);
      return () => emitter.off('event', fn);
    },
    async close() {
      emitter.removeAllListeners();
    }
  };
}
