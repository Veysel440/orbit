import { uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { runRepositoryContract } from '@orbit/db/testing/contract';

import {
  createInMemoryIdentityRepository,
  createInMemoryStore,
  fakeTx,
  noopExecutor,
} from '../../src/testing/index.js';
import {
  identityRepositoryContract,
  type IdentityContractEnv,
} from '../contract/identity-repository.contract.js';

/**
 * BL-47: sözleşme takımı in-memory fake'e karşı. Senaryo başına taze store ve tenant; tutamak `fakeTx`
 * (Drizzle tx'siz stub). Aynı senaryolar gerçek Postgres'te: test/integration/identity-repository.contract.test.ts.
 */
runRepositoryContract<IdentityContractEnv>(identityRepositoryContract, {
  impl: 'in-memory',
  async setup() {
    const tenantId = uuidv7();
    return {
      impl: 'in-memory',
      repo: createInMemoryIdentityRepository(createInMemoryStore()),
      tenantId,
      global: noopExecutor,
      inTenant: <T>(fn: (tx: TenantTx) => Promise<T>, id?: string) => fn(fakeTx(id ?? tenantId)),
    };
  },
});
