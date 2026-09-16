import { uuidv7, type EventEnvelope } from '@orbit/core';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EnvelopeParseError,
  EventStream,
  envelopeToFields,
  fieldsToEnvelope,
  parseEntries,
  parseReadGroupReply,
} from '../../src/events/streams.js';

const envelope: EventEnvelope = {
  eventId: uuidv7(),
  tenantId: uuidv7(),
  aggregateType: 'issue',
  aggregateId: uuidv7(),
  eventType: 'issue.updated',
  schemaVersion: 2,
  payload: { changes: [{ field: 'status', from: 'a', to: 'b' }], nested: { ok: true } },
  actorId: uuidv7(),
  requestId: 'req-42',
  occurredAt: '2026-09-13T12:00:00.000Z',
};

describe('envelope ↔ stream fields', () => {
  it('round-trips a full envelope', () => {
    const fields = envelopeToFields(envelope);
    expect(Object.values(fields).every((v) => typeof v === 'string')).toBe(true);
    expect(fieldsToEnvelope(fields)).toEqual(envelope);
  });

  it('encodes null actor/request as empty strings and decodes them back to null', () => {
    const fields = envelopeToFields({ ...envelope, actorId: null, requestId: null, payload: null });
    expect(fields['actorId']).toBe('');
    expect(fields['payload']).toBe('null');
    expect(fieldsToEnvelope(fields)).toMatchObject({
      actorId: null,
      requestId: null,
      payload: null,
    });
  });

  it.each([
    ['missing eventId', { eventId: undefined }],
    ['non-uuid tenant', { tenantId: 'tenant-a' }],
    ['bad schemaVersion', { schemaVersion: '0' }],
    ['bad occurredAt', { occurredAt: 'yesterday' }],
    ['invalid payload JSON', { payload: '{not json' }],
  ])('rejects %s as EnvelopeParseError (poison message)', (_label, override) => {
    const fields = { ...envelopeToFields(envelope), ...override } as Record<string, string>;
    for (const [k, v] of Object.entries(fields)) if (v === undefined) delete fields[k];

    expect(() => fieldsToEnvelope(fields)).toThrow(EnvelopeParseError);
    expect(() => fieldsToEnvelope(fields)).toThrow(/invalid event envelope/);
  });
});

describe('ioredis reply parsing', () => {
  it('parses [id, [k, v, ...]] entries', () => {
    expect(
      parseEntries([
        ['1-0', ['a', '1', 'b', '2']],
        ['2-0', ['x', 'y']],
      ]),
    ).toEqual([
      { id: '1-0', fields: { a: '1', b: '2' } },
      { id: '2-0', fields: { x: 'y' } },
    ]);
  });

  it('parses XREADGROUP replies and tolerates empty/null replies', () => {
    expect(parseReadGroupReply([['orbit:events', [['1-0', ['a', '1']]]]])).toEqual([
      { id: '1-0', fields: { a: '1' } },
    ]);
    expect(parseReadGroupReply(null)).toEqual([]);
    expect(parseReadGroupReply([])).toEqual([]);
    expect(parseEntries('garbage')).toEqual([]);
    expect(parseEntries([['bad'], 42])).toEqual([]);
  });
});

describe('EventStream.duplicate (consumer döngüsü bağlantısı)', () => {
  // lazyConnect: istemci oluşturmak bağlantı açmaz (unit'te I/O yok); `disconnect()` 'wait' durumunda güvenli.
  const clients: Redis[] = [];
  const lazyClient = (): Redis => {
    const client = new Redis('redis://127.0.0.1:1', { lazyConnect: true });
    clients.push(client);
    return client;
  };
  // ioredis, socket hatalarını `silentEmit('error', …)` ile yayar: dinleyici yoksa console.error'a
  // "[ioredis] Unhandled error event" basar — worker'da Redis kesintisinde görülen semptom.
  const connReset = (): Error =>
    Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', syscall: 'read' });

  afterEach(() => {
    for (const client of clients.splice(0)) client.disconnect();
    vi.restoreAllMocks();
  });

  it('kopya kaynak istemcinin error dinleyicilerini devralır; ECONNRESET log handler’a gider, console.error’a değil', () => {
    // Arrange
    const source = lazyClient();
    const seen: Error[] = [];
    source.on('error', (error: Error) => seen.push(error));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stream = new EventStream(source, { key: 'orbit:events', dlqKey: 'orbit:events:dlq' });

    // Act
    const copy = stream.duplicate();
    clients.push(copy.redis);
    const error = connReset();
    copy.redis.silentEmit('error', error);

    // Assert
    expect(copy.redis).not.toBe(source);
    expect(copy.redis.listenerCount('error')).toBe(source.listenerCount('error'));
    expect(seen).toEqual([error]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(copy.key).toBe('orbit:events');
    expect(copy.dlqKey).toBe('orbit:events:dlq');
    expect(source.status).toBe('wait');
    expect(copy.redis.status).toBe('wait');
  });

  it('kontrol: dinleyicisiz ioredis istemcisi aynı hatayı "[ioredis] Unhandled error event" olarak basar', () => {
    // Arrange — düzeltmenin hedeflediği semptomun ioredis davranışı olduğunu sabitler (regresyon kapısı)
    const bare = lazyClient();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Act
    bare.silentEmit('error', connReset());

    // Assert
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]?.[0]).toBe('[ioredis] Unhandled error event:');
  });
});
