import { describe, expectTypeOf, it } from 'vitest';

import type {
  AuthzModule,
  CreateAuthzOptions,
  createStubProjectsPort,
  createTenantProvisioningPort,
  provisionTenantDefaults,
} from '../../src/index.js';

/**
 * BL-45 — tip düzeyi kilit: `createAuthz` dönüş nesnesi `deps` torbasını, repository'yi ya da outbox'ı dışa
 * açmaz; `CreateAuthzOptions` ve index'teki düz fonksiyonlar (`provisionTenantDefaults`,
 * `createTenantProvisioningPort`) repo/outbox enjeksiyon kapısı taşımaz. Kaynak-tarama karşılığı:
 * packages/db/test/unit/module-surface.test.ts. `expectTypeOf` çalışma zamanında no-op'tur; kırmızı
 * `pnpm --filter @orbit/authz typecheck`'te görünür.
 */
describe('authz public surface (BL-45, type level)', () => {
  it('AuthzModule exposes no deps bag, repository or outbox', () => {
    expectTypeOf<AuthzModule>().not.toHaveProperty('deps');
    expectTypeOf<AuthzModule>().not.toHaveProperty('repo');
    expectTypeOf<AuthzModule>().not.toHaveProperty('outbox');
  });

  it('CreateAuthzOptions offers no repo/outbox injection door', () => {
    expectTypeOf<CreateAuthzOptions>().not.toHaveProperty('repo');
    expectTypeOf<CreateAuthzOptions>().not.toHaveProperty('outbox');
  });

  it('provisionTenantDefaults and createTenantProvisioningPort take no repo/outbox', () => {
    type ProvisionDeps = Parameters<typeof provisionTenantDefaults>[2];
    type ProvisioningPortDeps = Parameters<typeof createTenantProvisioningPort>[0];

    expectTypeOf<ProvisionDeps>().not.toHaveProperty('repo');
    expectTypeOf<ProvisionDeps>().not.toHaveProperty('outbox');
    expectTypeOf<ProvisioningPortDeps>().not.toHaveProperty('repo');
    expectTypeOf<ProvisioningPortDeps>().not.toHaveProperty('outbox');
  });

  it('public createStubProjectsPort keeps its zero-argument signature (A3 · K-19: repo is bound inside)', () => {
    expectTypeOf<Parameters<typeof createStubProjectsPort>>().toEqualTypeOf<[]>();
  });
});
