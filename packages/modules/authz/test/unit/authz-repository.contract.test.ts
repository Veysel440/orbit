import { uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { runRepositoryContract } from '@orbit/db/testing/contract';

import { authzCtx } from '../../src/application/context.js';
import {
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  fakeTx,
} from '../../src/testing/index.js';
import {
  authzRepositoryContract,
  type AuthzContractEnv,
} from '../contract/authz-repository.contract.js';

/** Sözleşme × in-memory fake: senaryo başına taze store + tenant (paylaşımlı durum yok). */
runRepositoryContract<AuthzContractEnv>(authzRepositoryContract, {
  impl: 'in-memory',
  async setup() {
    const tenantId = uuidv7();
    return {
      impl: 'in-memory',
      repo: createInMemoryAuthzRepository(createInMemoryAuthzStore()),
      tenantId,
      ctx: (tx: TenantTx) => authzCtx(tx),
      inTenant<T>(fn: (tx: TenantTx) => Promise<T>, forTenant: string = tenantId): Promise<T> {
        return fn(fakeTx(forTenant));
      },
    };
  },
});
