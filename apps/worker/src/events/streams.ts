import type { EventEnvelope } from '@orbit/core';
import type { Redis } from 'ioredis';
import { z } from 'zod';

/**
 * Redis Streams taşıma katmanı (ADR-0003). Tek stream (`orbit:events`), consumer başına bir consumer group.
 * Zarf ↔ stream alanları dönüşümü ve DLQ (`orbit:events:dlq`) burada.
 */

export interface StreamMessage {
  /** Redis stream id (ms-seq). */
  id: string;
  fields: Record<string, string>;
}

const envelopeFieldsSchema = z.object({
  eventId: z.uuid(),
  tenantId: z.uuid(),
  aggregateType: z.string().min(1),
  aggregateId: z.uuid(),
  eventType: z.string().min(1),
  schemaVersion: z.coerce.number().int().min(1),
  payload: z.string(),
  actorId: z.string().default(''),
  requestId: z.string().default(''),
  occurredAt: z.iso.datetime(),
});

export class EnvelopeParseError extends Error {
  constructor(
    message: string,
    readonly fields: Record<string, string>,
  ) {
    super(message);
    this.name = 'EnvelopeParseError';
  }
}

export function envelopeToFields(envelope: EventEnvelope): Record<string, string> {
  return {
    eventId: envelope.eventId,
    tenantId: envelope.tenantId,
    aggregateType: envelope.aggregateType,
    aggregateId: envelope.aggregateId,
    eventType: envelope.eventType,
    schemaVersion: String(envelope.schemaVersion),
    payload: JSON.stringify(envelope.payload ?? null),
    actorId: envelope.actorId ?? '',
    requestId: envelope.requestId ?? '',
    occurredAt: envelope.occurredAt,
  };
}

export function fieldsToEnvelope(fields: Record<string, string>): EventEnvelope {
  const parsed = envelopeFieldsSchema.safeParse(fields);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new EnvelopeParseError(`invalid event envelope — ${issues}`, fields);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(parsed.data.payload);
  } catch {
    throw new EnvelopeParseError('invalid event envelope — payload is not valid JSON', fields);
  }
  return {
    eventId: parsed.data.eventId,
    tenantId: parsed.data.tenantId,
    aggregateType: parsed.data.aggregateType,
    aggregateId: parsed.data.aggregateId,
    eventType: parsed.data.eventType,
    schemaVersion: parsed.data.schemaVersion,
    payload,
    actorId: parsed.data.actorId === '' ? null : parsed.data.actorId,
    requestId: parsed.data.requestId === '' ? null : parsed.data.requestId,
    occurredAt: parsed.data.occurredAt,
  };
}

/** ioredis'in `[id, [k, v, k, v]]` biçimini nesneye çevirir. */
export function parseEntries(raw: unknown): StreamMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: StreamMessage[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue;
    const flat = entry[1] as unknown[];
    const fields: Record<string, string> = {};
    for (let i = 0; i + 1 < flat.length; i += 2) {
      fields[String(flat[i])] = String(flat[i + 1]);
    }
    messages.push({ id: entry[0], fields });
  }
  return messages;
}

/** XREADGROUP çıktısı: `[[key, entries]]` → yalnızca ilk stream'in entry'leri. */
export function parseReadGroupReply(raw: unknown): StreamMessage[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const first = raw[0];
  if (!Array.isArray(first) || first.length < 2) return [];
  return parseEntries(first[1]);
}

export interface DeadLetter {
  reason: 'handler_error' | 'parse_error';
  consumer: string;
  streamId: string;
  attempts: number;
  error: string;
  failedAt: string;
  /** Orijinal mesaj alanları (JSON) — replay için. */
  fields: Record<string, string>;
}

export interface EventStreamOptions {
  key: string;
  dlqKey: string;
  /** XADD MAXLEN ~ (yaklaşık kırpma). */
  maxLen?: number;
}

export class EventStream {
  readonly key: string;
  readonly dlqKey: string;
  private readonly maxLen: number;

  constructor(
    readonly redis: Redis,
    options: EventStreamOptions,
  ) {
    this.key = options.key;
    this.dlqKey = options.dlqKey;
    this.maxLen = options.maxLen ?? 1_000_000;
  }

  /**
   * Bloklayan okuma (XREADGROUP BLOCK) bağlantıyı kilitler; her consumer döngüsü kendi bağlantısını alır.
   * ioredis `duplicate()` seçenekleri kopyalar, dinleyicileri değil: `error` dinleyicisiz istemci kesintide
   * her yeniden bağlanma denemesinde `[ioredis] Unhandled error event` basar. Kopya, kaynağın `error`
   * dinleyicilerini (composition root'un log'u) devralır — kopyayı bu sınıf açar ve `close()` ile kapatır.
   */
  duplicate(): EventStream {
    const copy = this.redis.duplicate();
    for (const listener of this.redis.listeners('error')) {
      copy.on('error', listener as (error: Error) => void);
    }
    return new EventStream(copy, {
      key: this.key,
      dlqKey: this.dlqKey,
      maxLen: this.maxLen,
    });
  }

  async close(): Promise<void> {
    await this.redis.quit().catch(() => undefined);
  }

  async ensureGroup(group: string): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', this.key, group, '0', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) throw error;
    }
  }

  /** Batch'i tek MULTI/EXEC ile ekler: ya hepsi ya hiçbiri. Eklenen stream id'lerini döner. */
  async add(envelopes: readonly EventEnvelope[]): Promise<string[]> {
    if (envelopes.length === 0) return [];
    const multi = this.redis.multi();
    for (const envelope of envelopes) {
      const fields = envelopeToFields(envelope);
      multi.xadd(this.key, 'MAXLEN', '~', this.maxLen, '*', ...Object.entries(fields).flat());
    }
    const results = await multi.exec();
    if (!results) throw new Error('XADD batch was discarded (MULTI/EXEC returned null)');
    return results.map(([error, id]) => {
      if (error) throw error;
      return String(id);
    });
  }

  async readNew(
    group: string,
    consumer: string,
    count: number,
    blockMs: number,
  ): Promise<StreamMessage[]> {
    const raw = await this.redis.xreadgroup(
      'GROUP',
      group,
      consumer,
      'COUNT',
      count,
      'BLOCK',
      blockMs,
      'STREAMS',
      this.key,
      '>',
    );
    return parseReadGroupReply(raw);
  }

  /** Bu consumer'ın ACK'lemediği (PEL) mesajları — restart sonrası önce bunlar işlenir. */
  async readOwnPending(group: string, consumer: string, count: number): Promise<StreamMessage[]> {
    const raw = await this.redis.xreadgroup(
      'GROUP',
      group,
      consumer,
      'COUNT',
      count,
      'STREAMS',
      this.key,
      '0',
    );
    return parseReadGroupReply(raw);
  }

  /** Ölmüş/yer değiştirmiş consumer'ların `minIdleMs`'den uzun bekleyen mesajlarını devralır. */
  async autoclaim(
    group: string,
    consumer: string,
    minIdleMs: number,
    count: number,
  ): Promise<StreamMessage[]> {
    const raw = (await this.redis.xautoclaim(
      this.key,
      group,
      consumer,
      minIdleMs,
      '0-0',
      'COUNT',
      count,
    )) as unknown;
    if (!Array.isArray(raw) || raw.length < 2) return [];
    return parseEntries(raw[1]);
  }

  async ack(group: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.redis.xack(this.key, group, ...ids);
  }

  async toDeadLetter(letter: DeadLetter): Promise<string> {
    const id = await this.redis.xadd(
      this.dlqKey,
      '*',
      'reason',
      letter.reason,
      'consumer',
      letter.consumer,
      'streamId',
      letter.streamId,
      'attempts',
      String(letter.attempts),
      'error',
      letter.error,
      'failedAt',
      letter.failedAt,
      'fields',
      JSON.stringify(letter.fields),
    );
    return id ?? '';
  }

  async length(): Promise<number> {
    return this.redis.xlen(this.key);
  }

  async deadLetters(): Promise<StreamMessage[]> {
    return parseEntries(await this.redis.xrange(this.dlqKey, '-', '+'));
  }

  async all(): Promise<StreamMessage[]> {
    return parseEntries(await this.redis.xrange(this.key, '-', '+'));
  }

  async pendingCount(group: string): Promise<number> {
    const raw = (await this.redis.xpending(this.key, group)) as unknown;
    return Array.isArray(raw) && typeof raw[0] === 'number' ? raw[0] : 0;
  }
}
