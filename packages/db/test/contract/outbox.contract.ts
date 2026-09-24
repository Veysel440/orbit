import {
  EventContractError,
  isUuidV7,
  type DomainEventInput,
  type FixedClock,
  type OutboxPort,
} from '@orbit/core';
import { expect } from 'vitest';

import { defineRepositoryContract, type ContractEnvBase } from '../../src/testing/contract.js';
import type { TenantTx } from '../../src/tenant.js';

/**
 * `OutboxPort<TenantTx>` sözleşmesi (BL-184) — üretim yayıncısı (`createOutboxPublisher({ clock })`, `src/outbox.ts`)
 * ve paylaşılan fake (`createInMemoryOutbox({ clock })`, `src/testing/index.ts`) AYNI senaryolardan geçer. Referans
 * davranış üretiminkidir: senaryo fake'te kırmızıysa fake hizalanır, senaryo değil.
 *
 * Kapsam: girdi doğrulaması (`assertDomainEventInput` + UUID `aggregateId`), zarf alanları ve `occurredAt`'in
 * enjekte saatten gelmesi. Atomiklik / RLS / immutability yalnızca Postgres'in garantisi → `test/integration/outbox.test.ts`.
 * Hata assert'leri tip ile; mesaj metnine bağlanılmaz.
 */

export interface OutboxContractEnv extends ContractEnvBase<OutboxPort<TenantTx>> {
  /** Yayıncıya verilen saat; senaryo `set()` ile ilerletebilir (saat yayın anında okunmalı). */
  clock: FixedClock;
}

export const CLOCK_START = '2026-09-15T10:00:00.000Z';

const AGGREGATE_ID = '0199a000-0000-7000-8000-0000000000a1';

function input(overrides: Partial<DomainEventInput<unknown>> = {}): DomainEventInput<unknown> {
  return {
    aggregateType: 'issue',
    aggregateId: AGGREGATE_ID,
    eventType: 'issue.created',
    payload: { summary: 'hello' },
    ...overrides,
  };
}

function publish(env: OutboxContractEnv, overrides: Partial<DomainEventInput<unknown>> = {}) {
  return env.inTenant((tx) => env.repo.publish(tx, input(overrides)));
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected publish to reject, but it resolved');
}

export const outboxContract = defineRepositoryContract<OutboxContractEnv>('OutboxPort', {
  'rejects an eventType without the <domain>.<action> shape with EventContractError': async (
    env,
  ) => {
    // Arrange / Act
    const error = await rejection(publish(env, { eventType: 'created' }));

    // Assert
    expect(error).toBeInstanceOf(EventContractError);
  },

  'rejects an upper-case eventType with EventContractError': async (env) => {
    const error = await rejection(publish(env, { eventType: 'Issue.Created' }));

    expect(error).toBeInstanceOf(EventContractError);
  },

  'rejects an invalid aggregateType with EventContractError': async (env) => {
    const error = await rejection(publish(env, { aggregateType: 'Issue' }));

    expect(error).toBeInstanceOf(EventContractError);
  },

  'rejects an empty aggregateId with EventContractError': async (env) => {
    const error = await rejection(publish(env, { aggregateId: '' }));

    expect(error).toBeInstanceOf(EventContractError);
  },

  'rejects a non-UUID aggregateId with a plain TypeError, not an EventContractError': async (
    env,
  ) => {
    // Arrange / Act
    const error = await rejection(publish(env, { aggregateId: 'not-a-uuid' }));

    // Assert — üretim: `outbox.ts` UUID kontrolü sözleşme hatası değil, TypeError
    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(EventContractError);
  },

  'rejects payload: undefined with EventContractError': async (env) => {
    const error = await rejection(publish(env, { payload: undefined }));

    expect(error).toBeInstanceOf(EventContractError);
  },

  'rejects schemaVersion: 0 with EventContractError': async (env) => {
    const error = await rejection(publish(env, { schemaVersion: 0 }));

    expect(error).toBeInstanceOf(EventContractError);
  },

  'rejects a non-integer schemaVersion of 1.5 with EventContractError': async (env) => {
    const error = await rejection(publish(env, { schemaVersion: 1.5 }));

    expect(error).toBeInstanceOf(EventContractError);
  },

  'accepts payload: null as an empty event': async (env) => {
    const envelope = await publish(env, { payload: null });

    expect(envelope.payload).toBeNull();
  },

  'fills the envelope: uuidv7 eventId, tenantId from the handle, schemaVersion 1, null actor/request, occurredAt = clock.now()':
    async (env) => {
      // Arrange / Act
      const envelope = await publish(env);

      // Assert
      expect(envelope).toEqual({
        eventId: expect.any(String),
        tenantId: env.tenantId,
        aggregateType: 'issue',
        aggregateId: AGGREGATE_ID,
        eventType: 'issue.created',
        schemaVersion: 1,
        payload: { summary: 'hello' },
        actorId: null,
        requestId: null,
        occurredAt: CLOCK_START,
      });
      expect(isUuidV7(envelope.eventId)).toBe(true);
    },

  'reads the clock at publish time, not at construction': async (env) => {
    // Arrange
    env.clock.set('2026-12-31T23:59:59.999Z');

    // Act
    const envelope = await publish(env);

    // Assert
    expect(envelope.occurredAt).toBe('2026-12-31T23:59:59.999Z');
  },

  'keeps an explicit occurredAt verbatim instead of the clock': async (env) => {
    const envelope = await publish(env, { occurredAt: new Date('2026-01-02T03:04:05.678Z') });

    expect(envelope.occurredAt).toBe('2026-01-02T03:04:05.678Z');
  },

  'echoes explicit schemaVersion, actorId and requestId': async (env) => {
    // Arrange
    const actorId = '0199a000-0000-7000-8000-0000000000b1';

    // Act
    const envelope = await publish(env, { schemaVersion: 2, actorId, requestId: 'req-1' });

    // Assert
    expect({
      schemaVersion: envelope.schemaVersion,
      actorId: envelope.actorId,
      requestId: envelope.requestId,
    }).toEqual({ schemaVersion: 2, actorId, requestId: 'req-1' });
  },

  'takes tenantId from the tx handle it is given': async (env) => {
    // Arrange
    const otherTenant = '0199a000-0000-7000-8000-0000000000c1';

    // Act
    const envelope = await env.inTenant((tx) => env.repo.publish(tx, input()), otherTenant);

    // Assert
    expect(envelope.tenantId).toBe(otherTenant);
  },

  'assigns a distinct eventId to every publish': async (env) => {
    const first = await publish(env);
    const second = await publish(env);

    expect(second.eventId).not.toBe(first.eventId);
  },
});
