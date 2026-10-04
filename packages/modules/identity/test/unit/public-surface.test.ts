import type { DbInstant } from '@orbit/core';
import type {
  CreateApiTokenInput,
  GroupDto,
  GroupSummaryDto,
  MembershipStatus,
  Page,
} from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { describe, expectTypeOf, it } from 'vitest';

import type { IdentityRepository } from '../../src/application/ports.js';
import type * as IdentityIndex from '../../src/index.js';
import type {
  CommandCtx,
  CreateIdentityOptions,
  GroupListRow,
  IdentityModule,
  IdentityReadPort,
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

  // BL-53 (K-17): liste satır başına sayım taşımaz (korelasyonlu alt sorgu → maliyet Σ üye); sayım yalnızca detayda
  it('groups.list resolves to Page<GroupSummaryDto> (no memberCount) and the repository GroupListRow carries no memberCount', () => {
    expectTypeOf<
      Awaited<ReturnType<IdentityModule['groups']['list']>>['items'][number]
    >().toEqualTypeOf<GroupSummaryDto>();
    // contracts'tan bağımsız doğrudan kilit (`GroupSummaryDto` yanlışlıkla `GroupDto` takma adı olsa da kırmızı)
    expectTypeOf<
      Awaited<ReturnType<IdentityModule['groups']['list']>>['items'][number]
    >().not.toHaveProperty('memberCount');
    expectTypeOf<Awaited<ReturnType<IdentityModule['groups']['list']>>>().toEqualTypeOf<
      Page<GroupSummaryDto>
    >();
    expectTypeOf<GroupListRow>().not.toHaveProperty('memberCount');
  });

  // A7b · BL-52 / BG-67: toplu port; tekil `groupExists` kalkar (yerine `groupsExist`); üyelik `since` taşır
  it('IdentityReadPort has getMemberships and groupsExist, and no groupExists', () => {
    expectTypeOf<IdentityReadPort>().toHaveProperty('getMemberships');
    expectTypeOf<IdentityReadPort>().toHaveProperty('groupsExist');
    expectTypeOf<IdentityReadPort>().not.toHaveProperty('groupExists');
  });

  it('IdentityReadPort.getMembership resolves to { status, isTenantAdmin, since, sinceExact } | null and getMemberships to a Map of the same', () => {
    type State = {
      status: MembershipStatus;
      isTenantAdmin: boolean;
      since: Date;
      sinceExact: DbInstant;
    };
    expectTypeOf<
      Awaited<ReturnType<IdentityReadPort['getMembership']>>
    >().toEqualTypeOf<State | null>();
    expectTypeOf<Awaited<ReturnType<IdentityReadPort['getMemberships']>>>().toEqualTypeOf<
      Map<string, State>
    >();
    expectTypeOf<Awaited<ReturnType<IdentityReadPort['groupsExist']>>>().toEqualTypeOf<
      Set<string>
    >();
  });

  it('IdentityReadPort.getMembership takes no lock option (unlocked read), the batched reads take { lock?: key_share }', () => {
    expectTypeOf<Parameters<IdentityReadPort['getMembership']>>().toEqualTypeOf<
      [tx: TenantTx, userId: string]
    >();
    expectTypeOf<Parameters<IdentityReadPort['getMemberships']>[2]>().toEqualTypeOf<
      { lock?: 'key_share' } | undefined
    >();
    expectTypeOf<Parameters<IdentityReadPort['groupsExist']>[2]>().toEqualTypeOf<
      { lock?: 'key_share' } | undefined
    >();
  });

  it('@orbit/identity exports a config-free createIdentityReadPort(): IdentityReadPort (worker composition)', () => {
    expectTypeOf<typeof IdentityIndex>().toHaveProperty('createIdentityReadPort');
    expectTypeOf<typeof IdentityIndex.createIdentityReadPort>().parameters.toEqualTypeOf<[]>();
    expectTypeOf<
      ReturnType<typeof IdentityIndex.createIdentityReadPort>
    >().toEqualTypeOf<IdentityReadPort>();
  });

  it('repository: members.states / groups.existingIds exist and memberIds / findById / members.find take the A7b options', () => {
    expectTypeOf<IdentityRepository['members']>().toHaveProperty('states');
    expectTypeOf<IdentityRepository['groups']>().toHaveProperty('existingIds');
    expectTypeOf<Parameters<IdentityRepository['groups']['memberIds']>[2]>().toEqualTypeOf<
      { limit?: number } | undefined
    >();
    expectTypeOf<Parameters<IdentityRepository['groups']['findById']>[2]>().toEqualTypeOf<
      { lock?: 'update' | 'no_key_update' } | undefined
    >();
    expectTypeOf<Parameters<IdentityRepository['members']['find']>[2]>().toEqualTypeOf<
      { lock?: 'update' } | undefined
    >();
  });

  it('groups.get / create / update keep resolving to GroupDto (memberCount stays on the detail)', () => {
    expectTypeOf<Awaited<ReturnType<IdentityModule['groups']['get']>>>().toEqualTypeOf<GroupDto>();
    expectTypeOf<
      Awaited<ReturnType<IdentityModule['groups']['create']>>
    >().toEqualTypeOf<GroupDto>();
    expectTypeOf<
      Awaited<ReturnType<IdentityModule['groups']['update']>>
    >().toEqualTypeOf<GroupDto>();
  });
});
