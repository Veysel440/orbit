import { FixedClock, uuidv7 } from '@orbit/core';
import { afterAll, beforeAll, expect } from 'vitest';

import { createDb, type DbConnection } from '../../src/client.js';
import { claimUnpublished, createOutboxPublisher, toEnvelope } from '../../src/outbox.js';
import {
  describePostgresOnly,
  runRepositoryContract,
  type ContractRunner,
} from '../../src/testing/contract.js';
import { drizzleTx, type TenantTx } from '../../src/tenant.js';
import {
  CLOCK_START,
  outboxContract,
  type OutboxContractEnv,
} from '../contract/outbox.contract.js';
import { resolveTestDbUrls } from './env.js';

/**
 * Sözleşme × üretim yayıncısı (`createOutboxPublisher({ clock })`, gerçek Postgres, orbit_app + `db.tenant()`).
 * Zarfın `tenantId`/`occurredAt`'i INSERT … RETURNING'den gelir, yani DB'nin GUC default'u ve timestamptz gidiş-dönüşü
 * de sözleşmeye dahildir.
 *
 * Temizlik: orbit_app `outbox_events`'ten DELETE edemez (immutable, ADR-0003) ve commit'lenen yayınlanmamış satır
 * `outbox.test.ts`'in "backlog sıfırlandı" iddiasıyla paralel koşuda yarışır → her `inTenant` sonucunu yakalayıp tx'i
 * geri alır. Satırın kalıcılığı / atomiklik `outbox.test.ts`'in konusu.
 */

const ROLLBACK = Symbol('outbox-contract-rollback');

const urls = resolveTestDbUrls();
let app: DbConnection;

beforeAll(() => {
  app = createDb({ url: urls.app, max: 2, applicationName: 'orbit-int-outbox-contract' });
});

afterAll(async () => {
  await app.close();
});

async function inTenantRolledBack<T>(
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  let result: { value: T } | null = null;
  try {
    await app.tenant(tenantId, async (tx) => {
      result = { value: await fn(tx) };
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  if (!result) throw new Error('inTenant: callback produced no result');
  return (result as { value: T }).value;
}

const runner: ContractRunner<OutboxContractEnv> = {
  impl: 'postgres',
  async setup() {
    const tenantId = uuidv7();
    const clock = new FixedClock(CLOCK_START);
    return {
      impl: 'postgres',
      repo: createOutboxPublisher({ clock }),
      clock,
      tenantId,
      inTenant<T>(fn: (tx: TenantTx) => Promise<T>, forTenant: string = tenantId): Promise<T> {
        return inTenantRolledBack(forTenant, fn);
      },
    };
  },
};

runRepositoryContract<OutboxContractEnv>(outboxContract, runner);

describePostgresOnly('outbox publisher', runner, (itEnv) => {
  itEnv(
    'payload: null is stored as JSON null (not SQL NULL) and reads back as null through the relay path',
    async (env) => {
      // Arrange / Act — aynı (geri alınan) tx'te yayınla ve relay yolundan (claim → toEnvelope) oku
      const read = await env.inTenant(async (tx) => {
        const published = await env.repo.publish(tx, {
          aggregateType: 'issue',
          aggregateId: uuidv7(),
          eventType: 'issue.nulled',
          payload: null,
        });
        const rows = await claimUnpublished(drizzleTx(tx), 1000);
        const row = rows.find((r) => r.id === published.eventId);
        return row ? toEnvelope(row).payload : 'missing';
      });

      // Assert
      expect(read).toBeNull();
    },
  );
});
