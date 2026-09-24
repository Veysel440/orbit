import type { Clock } from './clock.js';
import type { Logger } from './logger.js';

/**
 * Domain event sözleşmesi (ADR-0003, docs/events.md). Saf tipler: DB/Redis bilmez.
 * Yayın: `OutboxPort` ← `createOutboxPublisher()` (@orbit/db) · Tüketim: `defineConsumer()` + apps/worker runner.
 */

/** Modülün `publishToOutbox` ile verdiği girdi; `eventId`, `tenantId`, `occurredAt` altyapı tarafından doldurulur. */
export interface DomainEventInput<TPayload = unknown> {
  /** 'issue' | 'comment' | 'sprint' … */
  aggregateType: string;
  aggregateId: string;
  /** 'issue.updated', 'vcs.pr_merged' … (docs/events.md kataloğu) */
  eventType: string;
  payload: TPayload;
  /** Payload şeması geriye uyumlu genişler; kırıcı değişiklikte artar. Varsayılan 1. */
  schemaVersion?: number;
  actorId?: string;
  requestId?: string;
  /** Varsayılan: Clock.now(). Test/replay için enjekte edilebilir. */
  occurredAt?: Date;
}

/** Outbox satırı / stream mesajı — consumer'ların gördüğü şekil. */
export interface EventEnvelope<TPayload = unknown> {
  /** uuidv7 — idempotency anahtarı (processed_events). Zaman sıralı. */
  eventId: string;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  schemaVersion: number;
  payload: TPayload;
  actorId: string | null;
  requestId: string | null;
  /** ISO-8601 UTC */
  occurredAt: string;
}

/**
 * Yayın port'u (ADR-0003) — tek tanım. Modüller bu tipi kullanır, kendi `OutboxPort`'unu tanımlamaz.
 * `TTx` modülün tutamağı (`TenantTx`); uygulaması `createOutboxPublisher` (@orbit/db), testte in-memory fake.
 * Yayın, iş verisiyle AYNI tx'te yapılır → event ya yazılır ya iş verisiyle birlikte geri alınır.
 */
export interface OutboxPort<TTx> {
  publish<TPayload>(tx: TTx, input: DomainEventInput<TPayload>): Promise<EventEnvelope<TPayload>>;
}

export interface ConsumerContext<TTx> {
  /** Event'in tenant'ına bağlı transaction (db.tenant); handler'ın tüm yazımları + processed_events aynı tx'te. */
  tx: TTx;
  log: Logger;
  clock: Clock;
  /** 1'den başlar; retry'da artar. */
  attempt: number;
}

/** `'*'` = tüm event tipleri. */
export type ConsumerEventTypes = readonly string[] | '*';

export interface ConsumerDefinition<TTx = unknown, TPayload = unknown> {
  /** Benzersiz; Redis consumer group adı ve `processed_events.consumer` değeri. Ör. 'audit.issue-history'. */
  name: string;
  eventTypes: ConsumerEventTypes;
  handle(event: EventEnvelope<TPayload>, ctx: ConsumerContext<TTx>): Promise<void>;
}

export const CONSUMER_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,99}$/;
export const EVENT_TYPE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const AGGREGATE_TYPE_RE = /^[a-z][a-z0-9_]*$/;

export class EventContractError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'EventContractError';
  }
}

export function assertEventType(eventType: string): string {
  if (!EVENT_TYPE_RE.test(eventType)) {
    throw new EventContractError(
      `invalid eventType ${JSON.stringify(eventType)} — expected '<domain>.<action>' (e.g. issue.updated)`,
    );
  }
  return eventType;
}

/** Girdi sözleşmesini doğrular (tip adı, aggregate tipi, schemaVersion ≥ 1). Aynı nesneyi döner. */
export function assertDomainEventInput<T>(input: DomainEventInput<T>): DomainEventInput<T> {
  assertEventType(input.eventType);
  if (!AGGREGATE_TYPE_RE.test(input.aggregateType)) {
    throw new EventContractError(`invalid aggregateType ${JSON.stringify(input.aggregateType)}`);
  }
  if (typeof input.aggregateId !== 'string' || input.aggregateId.length === 0) {
    throw new EventContractError('aggregateId is required');
  }
  if (
    input.schemaVersion !== undefined &&
    (!Number.isInteger(input.schemaVersion) || input.schemaVersion < 1)
  ) {
    throw new EventContractError(
      `schemaVersion must be a positive integer, got ${String(input.schemaVersion)}`,
    );
  }
  if (input.payload === undefined) {
    throw new EventContractError('payload is required (use null or {} for empty events)');
  }
  return input;
}

/**
 * Consumer tanımı yardımcısı: ad ve event tipi sözleşmesini erken doğrular, tipi sabitler.
 * Modüller `packages/modules/<x>/src/events/` altında kullanır; apps/worker composition root'ta kaydeder.
 */
export function defineConsumer<TTx, TPayload = unknown>(
  definition: ConsumerDefinition<TTx, TPayload>,
): ConsumerDefinition<TTx, TPayload> {
  if (!CONSUMER_NAME_RE.test(definition.name)) {
    throw new EventContractError(
      `invalid consumer name ${JSON.stringify(definition.name)} — lowercase, digits, . _ - (2..100 chars)`,
    );
  }
  if (definition.eventTypes !== '*') {
    if (!Array.isArray(definition.eventTypes) || definition.eventTypes.length === 0) {
      throw new EventContractError(
        `consumer ${definition.name}: eventTypes must be '*' or a non-empty list`,
      );
    }
    for (const eventType of definition.eventTypes) assertEventType(eventType);
    if (new Set(definition.eventTypes).size !== definition.eventTypes.length) {
      throw new EventContractError(`consumer ${definition.name}: duplicate eventTypes`);
    }
  }
  if (typeof definition.handle !== 'function') {
    throw new EventContractError(`consumer ${definition.name}: handle must be a function`);
  }
  return definition;
}

export function consumerAccepts(
  definition: Pick<ConsumerDefinition, 'eventTypes'>,
  eventType: string,
): boolean {
  return definition.eventTypes === '*' || definition.eventTypes.includes(eventType);
}
