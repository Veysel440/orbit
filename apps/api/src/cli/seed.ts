import { parseArgs } from 'node:util';

import { commandCtx } from '@orbit/identity';

import { createCliContext, fail } from './shared.js';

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
const ctx = await createCliContext().catch(fail);

const SLUG = 'acme';

try {
  const existing = await ctx.identity.deps.repo.tenants.findBySlug(ctx.db.db, SLUG);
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
    const now = new Date();

    await ctx.db.tenant(tenantId, async (tx) => {
      // seed: admin'i login beklemeden aktifleştir (repository yalnızca seed'de doğrudan kullanılır)
      await ctx.identity.deps.repo.members.update(tx, alice, {
        status: 'active',
        joinedAt: now,
        updatedAt: now,
      });
      const rc = {
        tenantId,
        tenantSlug: SLUG,
        requestId: 'seed',
        actor: { userId: alice, kind: 'user' as const },
        membership: { status: 'active' as const, isTenantAdmin: true },
      };
      const cctx = commandCtx(rc, tx);
      const invite = (email: string, name: string) =>
        ctx.identity.members.invite(cctx, { email, name });
      const bob = await invite('bob@acme.test', 'Bob Builder');
      const carol = await invite('carol@acme.test', 'Carol QA');
      const dave = await invite('dave@acme.test', 'Dave Lead');
      await invite('erin@acme.test', 'Erin Invited');
      const frank = await invite('frank@acme.test', 'Frank Suspended');
      for (const id of [bob.user.id, carol.user.id, dave.user.id, frank.user.id]) {
        await ctx.identity.deps.repo.members.update(tx, id, {
          status: 'active',
          joinedAt: now,
          updatedAt: now,
        });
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
      if (values['with-token']) {
        const token = await ctx.identity.apiTokens.create(cctx, bot.user.id, {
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
