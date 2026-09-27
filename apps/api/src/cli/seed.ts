import { parseArgs } from 'node:util';

import { commandCtx } from '@orbit/identity';

import { assertSeedTokenAllowed, createCliContext, fail } from './shared.js';

/**
 * pnpm db:seed [-- --with-token] → geliştirme verisi (identity planı §9.3). Idempotent: `acme` varsa atlar.
 *   tenant acme: alice (admin, aktif), bob/carol/dave (aktif), erin (davetli), frank (askıda)
 *   gruplar: qa={carol}, dev={bob,dave}; servis hesabı ci-bot (--with-token: token stdout'a bir kez)
 * Üretim rolü ile çalışır (RLS içinde); `pnpm dev` + AUTH_DEV_LOGIN=true ile `POST /auth/dev/login` üzerinden giriş.
 */
const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { 'with-token': { type: 'boolean', default: false } },
});
const withToken = values['with-token'];
// --with-token production'da hiç (token CI loguna düşer): kabuk NODE_ENV ile bağlanmadan, `.env` dahil ile yazmadan önce
try {
  assertSeedTokenAllowed(process.env, withToken);
} catch (error) {
  fail(error);
}
// K-11 (BL-139): yalnızca geliştirme — production'da ORBIT_CONFIRM_SEED=yes olmadan DB'ye bağlanmadan ret
const ctx = await createCliContext({ devOnly: true }).catch(fail);
try {
  assertSeedTokenAllowed(ctx.env, withToken);
} catch (error) {
  await ctx.close();
  fail(error);
}

const SLUG = 'acme';

try {
  const existing = await ctx.identity.tenants.findBySlug(ctx.db, SLUG);
  if (existing) {
    console.log(`[api] seed: "${SLUG}" zaten var (${existing.id}); atlandı`);
  } else {
    const created = await ctx.identity.tenants.create(ctx.db, {
      slug: SLUG,
      name: 'Acme',
      admin: { email: 'alice@acme.test', name: 'Alice Admin' },
    });
    const tenantId = created.tenant.id;
    const alice = created.adminUserId;

    await ctx.db.tenant(tenantId, async (tx) => {
      const rc = {
        tenantId,
        tenantSlug: SLUG,
        requestId: 'seed',
        actor: { userId: alice, kind: 'user' as const },
        membership: { status: 'active' as const, isTenantAdmin: true },
      };
      const cctx = commandCtx(rc, tx);
      // seed: davetlileri login beklemeden aktifleştir — komut yolu (joinedAt + tenant_member.updated event'i)
      await ctx.identity.members.activate(cctx, alice);
      const invite = (email: string, name: string) =>
        ctx.identity.members.invite(cctx, { email, name });
      const bob = await invite('bob@acme.test', 'Bob Builder');
      const carol = await invite('carol@acme.test', 'Carol QA');
      const dave = await invite('dave@acme.test', 'Dave Lead');
      await invite('erin@acme.test', 'Erin Invited');
      const frank = await invite('frank@acme.test', 'Frank Suspended');
      for (const id of [bob.user.id, carol.user.id, dave.user.id, frank.user.id]) {
        await ctx.identity.members.activate(cctx, id);
      }
      await ctx.identity.members.update(cctx, frank.user.id, { status: 'suspended' });
      const qa = await ctx.identity.groups.create(cctx, { name: 'qa', description: 'Kalite' });
      await ctx.identity.groups.setMembers(cctx, qa.id, { userIds: [carol.user.id] });
      const dev = await ctx.identity.groups.create(cctx, {
        name: 'dev',
        description: 'Geliştirme',
      });
      await ctx.identity.groups.setMembers(cctx, dev.id, { userIds: [bob.user.id, dave.user.id] });
      const bot = await ctx.identity.serviceAccounts.create(cctx, { name: 'ci-bot' });
      if (withToken) {
        const token = await ctx.identity.serviceAccounts.tokens.create(cctx, bot.user.id, {
          name: 'seed',
          scopes: ['read', 'write'],
        });
        console.log(`[api] ci-bot API token (bir kez gösterilir): ${token.token}`);
      }
    });
    console.log(
      `[api] seed tamam: tenant ${SLUG} (${tenantId}); alice@acme.test admin — AUTH_DEV_LOGIN=true ile POST /auth/dev/login`,
    );
  }
} catch (error) {
  fail(error);
} finally {
  await ctx.close();
}
