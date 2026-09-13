import { EventContractError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  ConsumerRegistryError,
  registerConsumers,
  type WorkerConsumer,
} from '../../src/events/registry.js';

const consumer = (
  name: string,
  eventTypes: WorkerConsumer['eventTypes'] = '*',
): WorkerConsumer => ({
  name,
  eventTypes,
  handle: async () => undefined,
});

describe('registerConsumers', () => {
  it('indexes consumers by name', () => {
    const registry = registerConsumers([consumer('audit'), consumer('notify', ['issue.updated'])]);
    expect([...registry.keys()]).toEqual(['audit', 'notify']);
    expect(registry.get('notify')?.eventTypes).toEqual(['issue.updated']);
  });

  it('rejects duplicate names (two handlers on one consumer group would lose events)', () => {
    expect(() => registerConsumers([consumer('audit'), consumer('audit')])).toThrow(
      ConsumerRegistryError,
    );
    expect(() => registerConsumers([consumer('audit'), consumer('audit')])).toThrow(
      /duplicate consumer name "audit"/,
    );
  });

  it('validates each definition through defineConsumer', () => {
    expect(() => registerConsumers([consumer('Bad Name')])).toThrow(EventContractError);
    expect(() => registerConsumers([consumer('ok', [])])).toThrow(EventContractError);
  });

  it('accepts an empty list (Faz 0)', () => {
    expect(registerConsumers([]).size).toBe(0);
  });
});
