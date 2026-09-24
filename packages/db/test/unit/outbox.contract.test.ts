import { FixedClock, uuidv7 } from '@orbit/core';

import { runRepositoryContract } from '../../src/testing/contract.js';
import { createInMemoryOutbox, tenantTxStub } from '../../src/testing/index.js';
import type { TenantTx } from '../../src/tenant.js';
import {
  CLOCK_START,
  outboxContract,
  type OutboxContractEnv,
} from '../contract/outbox.contract.js';

/**
 * Sözleşme × paylaşılan in-memory outbox fake'i (BL-184): senaryo başına taze fake + saat + tenant. Fake üretim
 * yayıncısıyla aynı doğrulamayı yapmalı ve `occurredAt`'i enjekte saatten almalı (`createInMemoryOutbox({ clock })`).
 */
runRepositoryContract<OutboxContractEnv>(outboxContract, {
  impl: 'in-memory',
  async setup() {
    const tenantId = uuidv7();
    const clock = new FixedClock(CLOCK_START);
    return {
      impl: 'in-memory',
      repo: createInMemoryOutbox({ clock }).port,
      clock,
      tenantId,
      inTenant<T>(fn: (tx: TenantTx) => Promise<T>, forTenant: string = tenantId): Promise<T> {
        return fn(tenantTxStub(forTenant));
      },
    };
  },
});
