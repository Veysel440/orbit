import { describe, expect, it } from 'vitest';

import {
  EventContractError,
  assertDomainEventInput,
  assertEventType,
  consumerAccepts,
  defineConsumer,
  type ConsumerDefinition,
} from '../../src/index.js';

const noop = async () => undefined;

describe('assertEventType', () => {
  it.each(['issue.updated', 'vcs.pr_merged', 'custom.qa_requested', 'a.b.c'])('accepts %s', (t) => {
    expect(assertEventType(t)).toBe(t);
  });

  it.each(['issue', 'Issue.Updated', 'issue.', '.updated', 'issue..updated', 'issue-updated', ''])(
    'rejects %s',
    (t) => {
      expect(() => assertEventType(t)).toThrow(EventContractError);
    },
  );
});

describe('assertDomainEventInput', () => {
  const valid = {
    aggregateType: 'issue',
    aggregateId: 'x',
    eventType: 'issue.created',
    payload: {},
  };

  it('returns the same object for valid input', () => {
    expect(assertDomainEventInput(valid)).toBe(valid);
    expect(assertDomainEventInput({ ...valid, schemaVersion: 2, payload: null })).toBeDefined();
  });

  it.each([
    [{ ...valid, aggregateType: 'Issue' }, /aggregateType/],
    [{ ...valid, aggregateId: '' }, /aggregateId/],
    [{ ...valid, eventType: 'created' }, /eventType/],
    [{ ...valid, schemaVersion: 0 }, /schemaVersion/],
    [{ ...valid, schemaVersion: 1.5 }, /schemaVersion/],
    [{ ...valid, payload: undefined }, /payload/],
  ])('rejects %j', (input, message) => {
    expect(() => assertDomainEventInput(input)).toThrow(EventContractError);
    expect(() => assertDomainEventInput(input)).toThrow(message);
  });
});

describe('defineConsumer', () => {
  it('returns the definition unchanged when valid', () => {
    const def = { name: 'audit.issue-history', eventTypes: ['issue.updated'], handle: noop };
    expect(defineConsumer(def)).toBe(def);
    expect(defineConsumer({ name: 'realtime', eventTypes: '*', handle: noop }).eventTypes).toBe(
      '*',
    );
  });

  it.each<[ConsumerDefinition, RegExp]>([
    [{ name: 'Audit', eventTypes: '*', handle: noop }, /consumer name/],
    [{ name: 'a', eventTypes: '*', handle: noop }, /consumer name/],
    [{ name: 'audit', eventTypes: [], handle: noop }, /non-empty/],
    [{ name: 'audit', eventTypes: ['bad'], handle: noop }, /eventType/],
    [{ name: 'audit', eventTypes: ['issue.updated', 'issue.updated'], handle: noop }, /duplicate/],
    [{ name: 'audit', eventTypes: '*', handle: 'nope' as unknown as typeof noop }, /handle/],
  ])('rejects %j', (def, message) => {
    expect(() => defineConsumer(def)).toThrow(EventContractError);
    expect(() => defineConsumer(def)).toThrow(message);
  });
});

describe('consumerAccepts', () => {
  it('matches listed types and wildcard', () => {
    expect(consumerAccepts({ eventTypes: ['issue.updated'] }, 'issue.updated')).toBe(true);
    expect(consumerAccepts({ eventTypes: ['issue.updated'] }, 'issue.created')).toBe(false);
    expect(consumerAccepts({ eventTypes: '*' }, 'anything.here')).toBe(true);
  });
});
