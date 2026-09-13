import { uuidv7, type EventEnvelope } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  EnvelopeParseError,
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
