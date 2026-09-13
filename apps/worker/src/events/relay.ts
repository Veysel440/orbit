import type { Clock, EventEnvelope, Logger } from '@orbit/core';
import {
  claimUnpublished,
  markPublished,
  outboxStats,
  toEnvelope,
  type DbConnection,
} from '@orbit/db';
import { abortableSleep } from './sleep.js';
import type { EventStream } from './streams.js';

/**
 * Outbox relay (ADR-0003): her `intervalMs`'de bir transaction içinde
 *   claimUnpublished (FOR UPDATE SKIP LOCKED, occurred_at/id sırası) → XADD batch (MULTI) → markPublished → COMMIT.
 * XADD'den sonra/commit'ten önce çökme = satır yayınlanmamış kalır → tekrar yayın (duplicate; consumer idempotent),
 * XADD'den önce çökme = rollback → kayıp yok. Hiçbir durumda event kaybolmaz.
 *
 * Sıra garantisi için tek aktif yayıncı: `pg_try_advisory_lock` (session, ayrılmış bağlantı) ile leader seçimi;
 * lock alamayan instance standby'da bekler. `SKIP LOCKED`, lock olmasa bile çift yayını engeller.
 */

/** postgres.js ayrılmış (session) bağlantısı — advisory lock bunun üzerinde tutulur. */
type ReservedConnection = Awaited<ReturnType<DbConnection['sql']['reserve']>>;

/** Rastgele sabit; migrator lock'u (7_265_100_001) ile çakışmaz. */
export const RELAY_LOCK_KEY = 7_265_100_002;

export interface RelayOptions {
  db: DbConnection;
  stream: Pick<EventStream, 'add'>;
  clock: Clock;
  log: Logger;
  batchSize?: number;
  intervalMs?: number;
  standbyIntervalMs?: number;
  /** false → leader seçimi yok (yalnızca test: iki instance'ın SKIP LOCKED ile çakışmasını görmek için). */
  leaderLock?: boolean;
  lockKey?: number;
  /** Test kancası: XADD'den hemen önce çağrılır (çökme/bariyer simülasyonu). */
  beforePublish?: (envelopes: readonly EventEnvelope[]) => Promise<void>;
  /** Test kancası: markPublished'dan hemen önce (XADD sonrası) çağrılır. */
  afterPublish?: (envelopes: readonly EventEnvelope[]) => Promise<void>;
}

export interface RelayTickResult {
  claimed: number;
  published: number;
  eventIds: string[];
}

export interface RelayStats {
  running: boolean;
  leader: boolean;
  ticks: number;
  published: number;
  failures: number;
  lastError: string | null;
  /** Son ölçülen backlog (tick sonunda güncellenir). */
  unpublished: number;
  lagMs: number;
}

export interface Relay {
  tick(): Promise<RelayTickResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
  stats(): RelayStats;
}

export function createRelay(options: RelayOptions): Relay {
  const batchSize = options.batchSize ?? 500;
  const intervalMs = options.intervalMs ?? 200;
  const standbyIntervalMs = options.standbyIntervalMs ?? 1000;
  const useLeaderLock = options.leaderLock ?? true;
  const lockKey = options.lockKey ?? RELAY_LOCK_KEY;
  const { db, stream, clock, log } = options;

  const stats: RelayStats = {
    running: false,
    leader: false,
    ticks: 0,
    published: 0,
    failures: 0,
    lastError: null,
    unpublished: 0,
    lagMs: 0,
  };
  let lockConnection: ReservedConnection | null = null;
  let loop: Promise<void> | null = null;
  let abort = new AbortController();

  async function tick(): Promise<RelayTickResult> {
    stats.ticks += 1;
    const result = await db.db.transaction(async (tx) => {
      const rows = await claimUnpublished(tx, batchSize);
      if (rows.length === 0) return { claimed: 0, published: 0, eventIds: [] };

      const envelopes = rows.map(toEnvelope);
      if (options.beforePublish) await options.beforePublish(envelopes);
      await stream.add(envelopes); // MULTI/EXEC: ya hepsi ya hiçbiri
      if (options.afterPublish) await options.afterPublish(envelopes);

      const eventIds = envelopes.map((e) => e.eventId);
      const marked = await markPublished(tx, eventIds, clock.now());
      if (marked !== eventIds.length) {
        // Beklenmez (satırlar kilitli); yine de yarım işaretleme yerine rollback → tekrar yayın, kayıp yok
        throw new Error(
          `relay: marked ${marked} of ${eventIds.length} claimed events as published`,
        );
      }
      return { claimed: rows.length, published: marked, eventIds };
    });

    stats.published += result.published;
    if (result.claimed > 0) log.debug({ published: result.published }, 'relay batch published');
    if (result.claimed < batchSize) {
      const backlog = await outboxStats(db.db, clock.now());
      stats.unpublished = backlog.unpublished;
      stats.lagMs = backlog.lagMs;
    }
    return result;
  }

  async function tryBecomeLeader(): Promise<boolean> {
    const reserved = await db.sql.reserve();
    try {
      const [row] = await reserved<
        { ok: boolean }[]
      >`SELECT pg_try_advisory_lock(${lockKey}) AS ok`;
      if (row?.ok) {
        lockConnection = reserved;
        return true;
      }
    } catch (error) {
      reserved.release();
      throw error;
    }
    reserved.release();
    return false;
  }

  async function releaseLeadership(): Promise<void> {
    const reserved = lockConnection;
    lockConnection = null;
    stats.leader = false;
    if (!reserved) return;
    try {
      await reserved`SELECT pg_advisory_unlock(${lockKey})`;
    } finally {
      reserved.release();
    }
  }

  async function run(): Promise<void> {
    while (stats.running) {
      if (useLeaderLock && !stats.leader) {
        try {
          stats.leader = await tryBecomeLeader();
        } catch (error) {
          stats.failures += 1;
          stats.lastError = error instanceof Error ? error.message : String(error);
          log.error({ err: error }, 'relay: leader lock attempt failed');
        }
        if (!stats.leader) {
          await abortableSleep(standbyIntervalMs, abort.signal);
          continue;
        }
        log.info({ lockKey }, 'relay: became leader');
      }

      try {
        const result = await tick();
        if (result.claimed < batchSize) await abortableSleep(intervalMs, abort.signal);
      } catch (error) {
        stats.failures += 1;
        stats.lastError = error instanceof Error ? error.message : String(error);
        log.error({ err: error }, 'relay: tick failed');
        await abortableSleep(intervalMs, abort.signal);
      }
    }
  }

  return {
    tick,
    async start() {
      if (stats.running) return;
      stats.running = true;
      abort = new AbortController();
      loop = run();
    },
    async stop() {
      if (!stats.running) return;
      stats.running = false;
      abort.abort();
      await loop;
      loop = null;
      await releaseLeadership();
      log.info({ published: stats.published, ticks: stats.ticks }, 'relay stopped');
    },
    stats: () => ({ ...stats }),
  };
}
