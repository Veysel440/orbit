import { ConflictError, ForbiddenError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import {
  AUTHZ_EVENTS,
  AuthzChangedPayloadSchema,
  type AuthzChangedPayload,
} from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { DEFAULT_SCHEME_GRANT_COUNT } from '../../../src/index.js';
import {
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  fakeTx,
  provisionTenantDefaultsWith,
} from '../../../src/testing/index.js';
import { createHarness, type Harness } from '../helpers.js';

/** Her komut: tam 1 `authz.changed` + doğru `invalidate` (plan §7.3 tablosu, §11.1 commands.test). */
function lastChange(h: Harness): AuthzChangedPayload {
  const events = h.outbox.ofType(AUTHZ_EVENTS.changed);
  const last = events[events.length - 1];
  if (!last) throw new Error('authz.changed yok');
  return AuthzChangedPayloadSchema.parse(last.payload);
}

describe('commands', () => {
  describe('authorization of commands', () => {
    it('non-admin → 403 for scheme/role commands; project.admin allows setRoleActors', async () => {
      const h = createHarness();
      const bob = h.cmd(h.actor('bob'));
      await expect(h.authz.roles.create(bob, { name: 'X' })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(h.authz.schemes.create(bob, { name: 'X' })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(
        h.authz.grants.add(bob, h.world.schemes.Locked.id, {
          permission: 'issue.create',
          granteeType: 'anyone_logged_in',
        }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      // bob P2'de project_lead → project.admin → aktör değiştirebilir; P1'de değil (404: browse var → 403)
      await expect(
        h.authz.projectAuthz.setRoleActors(bob, h.world.projects.P2.id, h.world.roles.DEV.id, {
          actors: [{ type: 'user', id: h.world.users.ivan }],
        }),
      ).resolves.toEqual({ added: [], removed: [] });
      await expect(
        h.authz.projectAuthz.setRoleActors(bob, h.world.projects.P1.id, h.world.roles.DEV.id, {
          actors: [],
        }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(h.outbox.events).toHaveLength(0);
    });

    it('admin API token needs admin scope for tenant-admin commands', async () => {
      const h = createHarness();
      const writeToken = h.cmd({
        userId: h.world.users.alice,
        kind: 'api_token',
        tokenScopes: ['write'],
      });
      await expect(h.authz.roles.create(writeToken, { name: 'X' })).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      const adminToken = h.cmd({
        userId: h.world.users.alice,
        kind: 'api_token',
        tokenScopes: ['admin'],
      });
      await expect(h.authz.roles.create(adminToken, { name: 'X' })).resolves.toMatchObject({
        name: 'X',
      });
    });
  });

  describe('roles', () => {
    it('create/update/delete publish one event each; builtin protection; name uniqueness (case-insensitive)', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const role = await h.authz.roles.create(alice, { name: 'QA Leads', description: 'd' });
      expect(lastChange(h)).toEqual({
        change: { kind: 'role.created', roleId: role.id, name: 'QA Leads', builtinKey: null },
        invalidate: {},
      });
      await expect(h.authz.roles.create(alice, { name: 'qa leads' })).rejects.toBeInstanceOf(
        ConflictError,
      );

      const updated = await h.authz.roles.update(alice, role.id, { name: 'QA' });
      expect(updated.name).toBe('QA');
      expect(lastChange(h).change).toMatchObject({ kind: 'role.updated', name: 'QA' });
      // no-op update → event yok
      const count = h.outbox.events.length;
      await h.authz.roles.update(alice, role.id, { name: 'QA' });
      expect(h.outbox.events).toHaveLength(count);

      await expect(
        h.authz.roles.update(alice, h.world.roles.ADM.id, { name: 'Bosses' }),
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(h.authz.roles.delete(alice, h.world.roles.ADM.id)).rejects.toBeInstanceOf(
        ConflictError,
      );
      await expect(h.authz.roles.delete(alice, uuidv7())).rejects.toBeInstanceOf(NotFoundError);
    });

    it('delete removes project_role grants + actors (cascade) and bumps the tenant gen', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const role = await h.authz.roles.create(alice, { name: 'Temp' });
      await h.authz.grants.add(alice, h.world.schemes.Locked.id, {
        permission: 'issue.create',
        granteeType: 'project_role',
        granteeId: role.id,
      });
      await h.authz.projectAuthz.setRoleActors(alice, h.world.projects.P2.id, role.id, {
        actors: [{ type: 'user', id: h.world.users.carol }],
      });
      expect(
        await h.authz.can(h.ctx(), h.actor('carol'), 'issue.create', {
          projectId: h.world.projects.P2.id,
        }),
      ).toBe(true);

      await h.authz.roles.delete(alice, role.id);
      expect(lastChange(h)).toEqual({
        change: { kind: 'role.deleted', roleId: role.id, name: 'Temp', builtinKey: null },
        invalidate: { tenant: true },
      });
      const grants = await h.authz.grants.list(h.ctx(), h.world.schemes.Locked.id);
      expect(grants.some((g) => g.granteeId === role.id)).toBe(false);
      expect(h.store.actors.some((a) => a.roleId === role.id)).toBe(false);
      // cache: consumer yokken kural değişimi görünmez (unit'te gen bump yok) — invalidate bloğu doğru
    });
  });

  describe('schemes', () => {
    it('create (with copy), update, delete rules, setDefault ordering', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const copy = await h.authz.schemes.create(alice, {
        name: 'Locked copy',
        copyFromSchemeId: h.world.schemes.Locked.id,
      });
      expect(lastChange(h).change).toMatchObject({
        kind: 'scheme.created',
        schemeId: copy.id,
        copiedFrom: h.world.schemes.Locked.id,
      });
      const copied = await h.authz.schemes.get(h.ctx(), copy.id);
      expect(copied.grants).toHaveLength(h.world.schemes.Locked.grants.length);
      expect(copied.projectCount).toBe(0);

      await expect(h.authz.schemes.create(alice, { name: 'LOCKED' })).rejects.toBeInstanceOf(
        ConflictError,
      );

      // varsayılan silinemez; atanmış silinemez; boşta olan silinir (grant'ler cascade)
      await expect(h.authz.schemes.delete(alice, h.world.schemes.Default.id)).rejects.toMatchObject(
        {
          details: { reason: 'DEFAULT_SCHEME' },
        },
      );
      await expect(h.authz.schemes.delete(alice, h.world.schemes.Locked.id)).rejects.toMatchObject({
        details: { reason: 'SCHEME_IN_USE' },
      });
      // M1 yarışı: ön kontrol geçtikten sonra scheme varsayılan yapılmış olsa DELETE (is_default=false) 0 satır → 409
      const racy = await h.authz.schemes.create(alice, { name: 'Racy' });
      const stored = h.store.schemes.get(racy.id)!;
      h.store.schemes.set(racy.id, { ...stored, isDefault: true });
      await expect(h.authz.schemes.delete(alice, racy.id)).rejects.toMatchObject({
        httpStatus: 409,
        details: { reason: 'DEFAULT_SCHEME' },
      });
      h.store.schemes.set(racy.id, stored);
      await h.authz.schemes.delete(alice, racy.id);
      await h.authz.schemes.delete(alice, copy.id);
      expect(lastChange(h)).toEqual({
        change: { kind: 'scheme.deleted', schemeId: copy.id, name: 'Locked copy' },
        invalidate: {},
      });
      expect([...h.store.grants.values()].some((g) => g.schemeId === copy.id)).toBe(false);

      // setDefault: eski → false, yeni → true; event tenant gen
      await h.authz.schemes.setDefault(alice, { schemeId: h.world.schemes.Empty.id });
      expect(lastChange(h)).toEqual({
        change: {
          kind: 'scheme.default_changed',
          schemeId: h.world.schemes.Empty.id,
          previousSchemeId: h.world.schemes.Default.id,
        },
        invalidate: { tenant: true },
      });
      const list = await h.authz.schemes.list(h.ctx());
      expect(list.filter((s) => s.isDefault).map((s) => s.id)).toEqual([h.world.schemes.Empty.id]);
      // idempotent
      const n = h.outbox.events.length;
      await h.authz.schemes.setDefault(alice, { schemeId: h.world.schemes.Empty.id });
      expect(h.outbox.events).toHaveLength(n);
      // artık P1 (atamasız) Empty'yi görür → bob browse edemez
      await h.authz.loader.clearL1();
      await h.cache.clear();
      expect(
        await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', {
          projectId: h.world.projects.P1.id,
        }),
      ).toBe(false);
    });
  });

  describe('grants', () => {
    it('add: validation (grantee id rules, issue-class rules), 409 on duplicate incl. normalized condition', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const scheme = h.world.schemes.Empty.id;
      await expect(
        h.authz.grants.add(alice, scheme, { permission: 'issue.edit', granteeType: 'user' }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        h.authz.grants.add(alice, scheme, {
          permission: 'issue.edit',
          granteeType: 'anyone_logged_in',
          granteeId: uuidv7(),
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        h.authz.grants.add(alice, scheme, {
          permission: 'project.browse',
          granteeType: 'anyone_logged_in',
          condition: [{ field: 'priority', in: ['low'] }],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        h.authz.grants.add(alice, scheme, { permission: 'board.manage', granteeType: 'assignee' }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        h.authz.grants.add(alice, scheme, {
          permission: 'issue.edit',
          granteeType: 'project_role',
          granteeId: uuidv7(),
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      // M2: user/group grantee bu tenant'ta olmalı
      await expect(
        h.authz.grants.add(alice, scheme, {
          permission: 'issue.edit',
          granteeType: 'user',
          granteeId: uuidv7(),
        }),
      ).rejects.toMatchObject({
        httpStatus: 422,
        issues: [expect.objectContaining({ path: 'granteeId' })],
      });
      await expect(
        h.authz.grants.add(alice, scheme, {
          permission: 'issue.edit',
          granteeType: 'group',
          granteeId: uuidv7(),
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        h.authz.grants.add(alice, uuidv7(), { permission: 'issue.edit', granteeType: 'assignee' }),
      ).rejects.toBeInstanceOf(NotFoundError);

      const grant = await h.authz.grants.add(alice, scheme, {
        permission: 'issue.edit',
        granteeType: 'reporter',
        condition: [{ field: 'priority', in: ['medium', 'low', 'low'] }],
      });
      expect(grant.condition).toEqual([{ field: 'priority', in: ['low', 'medium'] }]);
      expect(lastChange(h)).toEqual({
        change: { kind: 'grant.added', schemeId: scheme, grant },
        invalidate: { tenant: true },
      });
      // aynı koşul farklı sırayla → 409
      await expect(
        h.authz.grants.add(alice, scheme, {
          permission: 'issue.edit',
          granteeType: 'reporter',
          condition: [{ field: 'priority', in: ['low', 'medium'] }],
        }),
      ).rejects.toMatchObject({ details: { reason: 'GRANT_EXISTS', grantId: grant.id } });
      // farklı koşul → kabul
      await h.authz.grants.add(alice, scheme, {
        permission: 'issue.edit',
        granteeType: 'reporter',
        condition: [{ field: 'priority', in: ['high'] }],
      });
      expect(await h.authz.grants.list(h.ctx(), scheme)).toHaveLength(2);
    });

    it('remove + replace diff', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const scheme = h.world.schemes.Empty.id;
      const a = await h.authz.grants.add(alice, scheme, {
        permission: 'comment.add',
        granteeType: 'anyone_logged_in',
      });
      await h.authz.grants.remove(alice, scheme, a.id);
      expect(lastChange(h)).toEqual({
        change: { kind: 'grant.removed', schemeId: scheme, grant: a },
        invalidate: { tenant: true },
      });
      await expect(h.authz.grants.remove(alice, scheme, a.id)).rejects.toBeInstanceOf(
        NotFoundError,
      );

      const b = await h.authz.grants.add(alice, scheme, {
        permission: 'comment.add',
        granteeType: 'anyone_logged_in',
      });
      const result = await h.authz.grants.replace(alice, scheme, {
        grants: [
          { permission: 'comment.add', granteeType: 'anyone_logged_in' }, // korunur
          { permission: 'comment.add', granteeType: 'anyone_logged_in' }, // tekrar: küme semantiği
          { permission: 'issue.delete', granteeType: 'reporter' }, // eklenir
        ],
      });
      expect(result.removed).toEqual([]);
      expect(result.added.map((g) => g.permission)).toEqual(['issue.delete']);
      expect(lastChange(h).change).toMatchObject({ kind: 'grants.replaced', schemeId: scheme });
      const after = await h.authz.grants.list(h.ctx(), scheme);
      expect(after.map((g) => g.id)).toContain(b.id);
      expect(after).toHaveLength(2);

      const cleared = await h.authz.grants.replace(alice, scheme, { grants: [] });
      expect(cleared.removed).toHaveLength(2);
      // no-op replace → event yok
      const n = h.outbox.events.length;
      await h.authz.grants.replace(alice, scheme, { grants: [] });
      expect(h.outbox.events).toHaveLength(n);
    });
  });

  describe('projectAuthz', () => {
    it('setRoleActors diff + invalidate (projects + browse + changed user ids)', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const p1 = h.world.projects.P1.id;
      const dev = h.world.roles.DEV.id;
      const result = await h.authz.projectAuthz.setRoleActors(alice, p1, dev, {
        actors: [
          { type: 'user', id: h.world.users.bob }, // korunur
          { type: 'user', id: h.world.users.carol }, // eklenir
          { type: 'group', id: h.world.groups.qa.id }, // eklenir (grup → userIds'e girmez)
        ],
      });
      // grace kaldırıldı
      expect(result.added).toEqual([
        { type: 'user', id: h.world.users.carol },
        { type: 'group', id: h.world.groups.qa.id },
      ]);
      expect(result.removed).toEqual([{ type: 'user', id: h.world.users.grace }]);
      expect(lastChange(h).invalidate).toEqual({
        projectIds: [p1],
        browse: true,
        userIds: [h.world.users.carol, h.world.users.grace],
      });
      await expect(
        h.authz.projectAuthz.setRoleActors(alice, p1, uuidv7(), { actors: [] }),
      ).rejects.toBeInstanceOf(NotFoundError);
      // M2: bilinmeyen / başka tenant'ın user-group id'si → 422 (üye olmayan kullanıcı "uyuyan yetki" olamaz)
      await expect(
        h.authz.projectAuthz.setRoleActors(alice, p1, dev, {
          actors: [{ type: 'user', id: uuidv7() }],
        }),
      ).rejects.toMatchObject({
        httpStatus: 422,
        issues: [expect.objectContaining({ path: 'actors' })],
      });
      await expect(
        h.authz.projectAuthz.setRoleActors(alice, p1, dev, {
          actors: [{ type: 'group', id: uuidv7() }],
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      // davetli/askıdaki üye aktör olabilir (davet akışı, plan §6.3)
      await expect(
        h.authz.projectAuthz.setRoleActors(alice, p1, dev, {
          actors: [
            { type: 'user', id: h.world.users.kate },
            { type: 'user', id: h.world.users.frank },
          ],
        }),
      ).resolves.toMatchObject({
        added: expect.arrayContaining([{ type: 'user', id: h.world.users.kate }]),
      });
      // M3: listRoleActors / getScheme application'da browse ister → göremeyen aktör 404
      await expect(
        h.authz.projectAuthz.listRoleActors(h.cmd(h.actor('dave')), p1),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        h.authz.projectAuthz.getScheme(h.cmd(h.actor('dave')), p1),
      ).rejects.toBeInstanceOf(NotFoundError);
      const listed = await h.authz.projectAuthz.listRoleActors(h.cmd(h.actor('alice')), p1);
      // son replace: {kate, frank} (replace semantiği); sıra repository sözleşmesi: (type, id) — BL-118
      const expected = [h.world.users.kate, h.world.users.frank]
        .sort()
        .map((id) => ({ type: 'user' as const, id }));
      expect(listed.find((r) => r.roleId === dev)?.actors).toEqual(expected);
    });

    it('assignScheme: explicit, back to default (null), no-op', async () => {
      const h = createHarness();
      const alice = h.cmd(h.actor('alice'));
      const p1 = h.world.projects.P1.id;
      expect(await h.authz.projectAuthz.getScheme(h.cmd(h.actor('alice')), p1)).toEqual({
        schemeId: h.world.schemes.Default.id,
        inherited: true,
      });
      const assigned = await h.authz.projectAuthz.assignScheme(alice, p1, {
        schemeId: h.world.schemes.Locked.id,
      });
      expect(assigned).toEqual({ schemeId: h.world.schemes.Locked.id, inherited: false });
      expect(lastChange(h)).toEqual({
        change: {
          kind: 'project_scheme.assigned',
          projectId: p1,
          schemeId: h.world.schemes.Locked.id,
          previousSchemeId: null,
        },
        invalidate: { projectIds: [p1], browse: true },
      });
      const n = h.outbox.events.length;
      await h.authz.projectAuthz.assignScheme(alice, p1, { schemeId: h.world.schemes.Locked.id });
      expect(h.outbox.events).toHaveLength(n);
      await expect(
        h.authz.projectAuthz.assignScheme(alice, p1, { schemeId: uuidv7() }),
      ).rejects.toBeInstanceOf(NotFoundError);
      const back = await h.authz.projectAuthz.assignScheme(alice, p1, { schemeId: null });
      expect(back).toEqual({ schemeId: h.world.schemes.Default.id, inherited: true });
      expect(lastChange(h).change).toMatchObject({
        kind: 'project_scheme.assigned',
        schemeId: null,
        previousSchemeId: h.world.schemes.Locked.id,
      });
    });

    it('initProject: explicit default assignment + creator/lead as Administrators (lead=creator → single actor)', async () => {
      const h = createHarness();
      const projectId = uuidv7();
      const creator = h.world.users.carol;
      const lead = h.world.users.dave;
      const svc = h.cmd({ userId: creator, kind: 'user' });
      const result = await h.authz.projectAuthz.initProject(svc, {
        projectId,
        creatorId: creator,
        leadId: lead,
      });
      expect(result).toEqual({
        schemeId: h.world.schemes.Default.id,
        adminUserIds: [creator, lead],
      });
      expect(lastChange(h)).toEqual({
        change: {
          kind: 'project.initialized',
          projectId,
          schemeId: h.world.schemes.Default.id,
          adminUserIds: [creator, lead],
        },
        invalidate: { projectIds: [projectId], browse: true, userIds: [creator, lead] },
      });
      expect(await h.authz.projectAuthz.getScheme(h.cmd(h.actor('alice')), projectId)).toEqual({
        schemeId: h.world.schemes.Default.id,
        inherited: false,
      });
      expect(await h.authz.can(h.ctx(), h.actor('carol'), 'project.admin', { projectId })).toBe(
        true,
      );
      expect(await h.authz.can(h.ctx(), h.actor('dave'), 'project.admin', { projectId })).toBe(
        true,
      );
      // varsayılan değişse bile bu proje açık atamayı korur
      await h.authz.schemes.setDefault(h.cmd(h.actor('alice')), {
        schemeId: h.world.schemes.Empty.id,
      });
      expect(await h.authz.projectAuthz.getScheme(h.cmd(h.actor('alice')), projectId)).toEqual({
        schemeId: h.world.schemes.Default.id,
        inherited: false,
      });

      const single = await h.authz.projectAuthz.initProject(svc, {
        projectId: uuidv7(),
        creatorId: creator,
        leadId: creator,
      });
      expect(single.adminUserIds).toEqual([creator]);
    });
  });

  describe('provisionTenantDefaults (plain function, idempotent)', () => {
    it('creates 3 builtin roles + Default scheme + 46 grants; second call created:false, counts unchanged', async () => {
      const h = createHarness({ seed: false });
      const tenantId = uuidv7();
      const tx = fakeTx(tenantId);
      const first = await h.authz.provisionTenantDefaults(tx, {
        tenantId,
        actorId: h.world.users.alice,
      });
      expect(first.created).toBe(true);
      expect(Object.keys(first.roleIds).sort()).toEqual(['admin', 'developer', 'viewer']);
      const rows = () => ({
        roles: [...h.store.roles.values()].filter((r) => r.tenantId === tenantId).length,
        schemes: [...h.store.schemes.values()].filter((s) => s.tenantId === tenantId).length,
        grants: [...h.store.grants.values()].filter((g) => g.tenantId === tenantId).length,
      });
      expect(rows()).toEqual({ roles: 3, schemes: 1, grants: DEFAULT_SCHEME_GRANT_COUNT });
      expect(DEFAULT_SCHEME_GRANT_COUNT).toBe(46);
      expect(lastChange(h)).toEqual({
        change: {
          kind: 'tenant.provisioned',
          roleIds: [first.roleIds.admin, first.roleIds.developer, first.roleIds.viewer],
          defaultSchemeId: first.defaultSchemeId,
        },
        invalidate: {},
      });

      const n = h.outbox.events.length;
      const second = await h.authz.provisionTenantDefaults(tx, { tenantId });
      expect(second).toEqual({ ...first, created: false });
      expect(rows()).toEqual({ roles: 3, schemes: 1, grants: 46 });
      expect(h.outbox.events).toHaveLength(n); // event yok
    });

    it('standalone export works with injected repo/outbox and does not require an authz instance', async () => {
      const h = createHarness({ seed: false });
      const store = createInMemoryAuthzStore({ now: () => h.clock.now() });
      const tenantId = uuidv7();
      const result = await provisionTenantDefaultsWith(
        fakeTx(tenantId),
        { tenantId },
        {
          clock: h.clock,
          repo: createInMemoryAuthzRepository(store),
          outbox: h.outbox.port,
        },
      );
      expect(result.created).toBe(true);
      expect(store.roles.size).toBe(3);
    });

    it('custom role already using a builtin name → ConflictError (loud, not silent)', async () => {
      const h = createHarness({ seed: false });
      const tenantId = uuidv7();
      const tx = fakeTx(tenantId);
      h.store.roles.set('x', {
        tenantId,
        id: uuidv7(),
        name: 'administrators',
        description: null,
        builtinKey: null,
        createdAt: h.clock.now(),
        updatedAt: h.clock.now(),
      });
      await expect(h.authz.provisionTenantDefaults(tx, { tenantId })).rejects.toMatchObject({
        details: { reason: 'BUILTIN_ROLE_NAME_TAKEN', builtinKey: 'admin' },
      });
    });
  });
});
