import type { CreateApiTokenInput } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { describe, expectTypeOf, it } from 'vitest';

import type { IdentityRepository } from '../../src/application/ports.js';
import type {
  CommandCtx,
  CreateIdentityOptions,
  IdentityModule,
  LoginSuccess,
} from '../../src/index.js';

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

  // BL-64: yetki denetimsiz, çağıransız `revokeAllSessionsOf` modül yüzeyinden kalkar (latent BOLA kapısı)
  it('IdentityModule.auth does not expose revokeAllSessionsOf', () => {
    expectTypeOf<IdentityModule['auth']>().not.toHaveProperty('revokeAllSessionsOf');
  });

  it('CreateIdentityOptions offers no repo/outbox injection door', () => {
    expectTypeOf<CreateIdentityOptions>().not.toHaveProperty('repo');
    expectTypeOf<CreateIdentityOptions>().not.toHaveProperty('outbox');
  });

  // BL-192: `apiTokens.*` yalnızca aktörün kendisi için (forUserId yok); başkası adına tek yol
  // `serviceAccounts.tokens.*` (hedef servis hesabı değilse 404) — iki yol tek kurala iner
  it('apiTokens.create takes only (ctx, input) and apiTokens.list only (ctx): no forUserId door', () => {
    expectTypeOf<Parameters<IdentityModule['apiTokens']['create']>>().toEqualTypeOf<
      [ctx: CommandCtx, input: CreateApiTokenInput]
    >();
    expectTypeOf<Parameters<IdentityModule['apiTokens']['list']>>().toEqualTypeOf<
      [ctx: CommandCtx]
    >();
  });

  it('serviceAccounts.tokens.create keeps the explicit service account id: (ctx, userId, input)', () => {
    expectTypeOf<Parameters<IdentityModule['serviceAccounts']['tokens']['create']>>().toEqualTypeOf<
      [ctx: CommandCtx, userId: string, input: CreateApiTokenInput]
    >();
  });

  // mimari MINOR: route mutlak `redirectUrl`'ü kullanır; ikinci (göreli) alan ikinci doğruluk kaynağıydı
  it('LoginSuccess carries redirectUrl but no returnTo', () => {
    expectTypeOf<LoginSuccess>().not.toHaveProperty('returnTo');
    expectTypeOf<LoginSuccess>().toHaveProperty('redirectUrl').toEqualTypeOf<string>();
  });

  // mimari MINOR: yalnızca oturumla çağrılan uçlar → "mevcut oturum" hep var; `null` dalları ölü
  it('revokeOtherSessions / listMySessions require the current session id (string, not nullable)', () => {
    expectTypeOf<
      Parameters<IdentityModule['auth']['revokeOtherSessions']>[1]
    >().toEqualTypeOf<string>();
    expectTypeOf<Parameters<IdentityModule['auth']['listMySessions']>[1]>().toEqualTypeOf<string>();
  });

  it('repository sessions.revokeAllForUser requires exceptId (no revoke-every-session call shape)', () => {
    expectTypeOf<
      Parameters<IdentityRepository['sessions']['revokeAllForUser']>[4]
    >().toEqualTypeOf<string>();
  });

  // BG-44: görüntü verisi tenant tx'inde (üyelik bağlamı); global `users.findManyByIds` kapısı kalkar
  it('users.getDisplayMany takes a tenant tx (not a global executor) and the repository has no global findManyByIds', () => {
    expectTypeOf<
      Parameters<IdentityModule['users']['getDisplayMany']>[0]
    >().toEqualTypeOf<TenantTx>();
    expectTypeOf<IdentityRepository['users']>().not.toHaveProperty('findManyByIds');
  });
});
