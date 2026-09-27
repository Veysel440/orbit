import { describe, expect, expectTypeOf, it } from 'vitest';

import * as authzIndex from '../../src/index.js';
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

  it('index exports no consumer factory: consumers come only from createAuthzConsumers (A6b review, arch MINOR-3)', () => {
    const factoryRe = /^create\w*Consumer$/;
    expectTypeOf<typeof authzIndex>().not.toHaveProperty('createReferentialCleanupConsumer');
    expectTypeOf<typeof authzIndex>().not.toHaveProperty('createCacheInvalidatorConsumer');
    // pozitif kontrol: regex fabrika adını yakalar, tek giriş noktası export'ta
    expect(factoryRe.test('createCacheInvalidatorConsumer')).toBe(true);
    expect(Object.keys(authzIndex)).toContain('createAuthzConsumers');
    expect(Object.keys(authzIndex).filter((name) => factoryRe.test(name))).toEqual([]);
  });

  it('createAuthzConsumers offers no repo/outbox injection door (A6b delta, arch NIT)', () => {
    type ConsumersOptions = Parameters<typeof authzIndex.createAuthzConsumers>[0];
    expectTypeOf<ConsumersOptions>().not.toHaveProperty('repo');
    expectTypeOf<ConsumersOptions>().not.toHaveProperty('outbox');
  });
});
