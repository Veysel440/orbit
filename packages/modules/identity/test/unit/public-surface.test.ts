import type { TenantTx } from '@orbit/db';
import { describe, expectTypeOf, it } from 'vitest';

import type { IdentityRepository } from '../../src/application/ports.js';
import type { CreateIdentityOptions, IdentityModule } from '../../src/index.js';

/**
 * BL-45 — tip düzeyi kilit: `createIdentity` dönüş nesnesi `deps` torbasını, repository'yi ya da outbox'ı dışa
 * açmaz; `CreateIdentityOptions` repo/outbox enjeksiyon kapısı taşımaz (testler harness'ın açık alanlarını
 * kullanır). Kaynak-tarama karşılığı: packages/db/test/unit/module-surface.test.ts. `expectTypeOf` çalışma
 * zamanında no-op'tur; kırmızı `pnpm --filter @orbit/identity typecheck`'te görünür.
 */
describe('identity public surface (BL-45, type level)', () => {
  it('IdentityModule exposes no deps bag, repository or outbox', () => {
    expectTypeOf<IdentityModule>().not.toHaveProperty('deps');
    expectTypeOf<IdentityModule>().not.toHaveProperty('repo');
    expectTypeOf<IdentityModule>().not.toHaveProperty('outbox');
    // worker işleri modül nesnesinde değil: `createIdentityJobs` (üretim) / `createTestIdentity().jobs` (A2 review)
    expectTypeOf<IdentityModule>().not.toHaveProperty('jobs');
  });

  it('CreateIdentityOptions offers no repo/outbox injection door', () => {
    expectTypeOf<CreateIdentityOptions>().not.toHaveProperty('repo');
    expectTypeOf<CreateIdentityOptions>().not.toHaveProperty('outbox');
  });

  // BG-44: görüntü verisi tenant tx'inde (üyelik bağlamı); global `users.findManyByIds` kapısı kalkar
  it('users.getDisplayMany takes a tenant tx (not a global executor) and the repository has no global findManyByIds', () => {
    expectTypeOf<
      Parameters<IdentityModule['users']['getDisplayMany']>[0]
    >().toEqualTypeOf<TenantTx>();
    expectTypeOf<IdentityRepository['users']>().not.toHaveProperty('findManyByIds');
  });
});
