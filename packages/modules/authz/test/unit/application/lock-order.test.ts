import { describe, expect, it } from 'vitest';

import type { IdentityReadPort } from '../../../src/application/ports.js';
import type { AuthzRepository } from '../../../src/testing/index.js';
import { createHarness } from '../helpers.js';

/**
 * A7b · BG-66 / BL-197 kanonik kilit sırası (a7b-spec "Kanonik kilit sırası"): S(permission_schemes) → R(project_roles)
 * → G(groups) → M(tenant_members) → çocuk satırlar (PG/RA). Gerçek kilit davranışı ve deadlock'suzluk integration'da
 * (`role-delete.concurrency.test.ts`); burada komutların port/repo çağrılarını HANGİ kilit kipiyle ve HANGİ sırada
 * yaptığı kaydedilir (in-memory'de kilit no-op). Kayıt yalnızca kilit taşıyan okumalar + yazımlar; diğer okumalar
 * (listForScheme, listForProjectRole, karar yükleyici) süzülür — onların yeri sözleşme dışı.
 */

type Opts = { lock?: string } | undefined;
const lockOf = (opts: Opts): string => opts?.lock ?? 'none';

/** Bugün olmayan metotlar (existingIds, getMemberships, groupsExist) çağrılırsa açık hata; çağrılmazsa kayıt eksik kalır. */
function call<T>(target: unknown, name: string, args: unknown[]): Promise<T> {
  const fn = (target as Record<string, unknown>)[name] as
    ((...a: unknown[]) => Promise<T>) | undefined;
  if (!fn) throw new TypeError(`${name} is not implemented`);
  return fn.apply(target, args);
}

function recorder(log: string[]) {
  const wrapRepo = (inner: AuthzRepository): AuthzRepository =>
    ({
      ...inner,
      roles: {
        ...inner.roles,
        async list(ctx) {
          log.push('roles.list');
          return inner.roles.list(ctx);
        },
        async findById(...args: unknown[]) {
          log.push(`roles.findById:${lockOf(args[2] as Opts)}`);
          return call(inner.roles, 'findById', args);
        },
        async existingIds(...args: unknown[]) {
          log.push(`roles.existingIds:${lockOf(args[2] as Opts)}`);
          return call(inner.roles, 'existingIds', args);
        },
        async delete(ctx, roleId) {
          log.push('roles.delete');
          return inner.roles.delete(ctx, roleId);
        },
      },
      schemes: {
        ...inner.schemes,
        async findByIdForUpdate(ctx, schemeId) {
          log.push('schemes.findByIdForUpdate');
          return inner.schemes.findByIdForUpdate(ctx, schemeId);
        },
        async insert(ctx, scheme) {
          log.push('schemes.insert');
          return inner.schemes.insert(ctx, scheme);
        },
      },
      grants: {
        ...inner.grants,
        async insert(ctx, grant) {
          log.push('grants.insert');
          return inner.grants.insert(ctx, grant);
        },
        async insertMany(ctx, grants) {
          log.push('grants.insertMany');
          return inner.grants.insertMany(ctx, grants);
        },
        async deleteMany(ctx, ids) {
          log.push('grants.deleteMany');
          return inner.grants.deleteMany(ctx, ids);
        },
        async deleteByGrantee(...args: unknown[]) {
          log.push('grants.deleteByGrantee');
          return call(inner.grants, 'deleteByGrantee', args);
        },
      },
      roleActors: {
        ...inner.roleActors,
        async deleteMany(ctx, projectId, roleId, actors) {
          log.push('roleActors.deleteMany');
          return inner.roleActors.deleteMany(ctx, projectId, roleId, actors);
        },
        async insertMany(ctx, projectId, roleId, actors, createdBy) {
          log.push('roleActors.insertMany');
          return inner.roleActors.insertMany(ctx, projectId, roleId, actors, createdBy);
        },
      },
    }) as AuthzRepository;
  const wrapIdentity = (inner: IdentityReadPort): IdentityReadPort =>
    ({
      ...inner,
      async getMemberships(...args: unknown[]) {
        log.push(`identity.getMemberships:${lockOf(args[2] as Opts)}`);
        return call(inner, 'getMemberships', args);
      },
      async groupsExist(...args: unknown[]) {
        log.push(`identity.groupsExist:${lockOf(args[2] as Opts)}`);
        return call(inner, 'groupsExist', args);
      },
    }) as IdentityReadPort;
  return { wrapRepo, wrapIdentity };
}

const only = (log: readonly string[], prefixes: readonly string[]) =>
  log.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix)));

describe('grant writes take the canonical lock order S → R → G → M → grant rows (BG-66)', () => {
  it('grants.replace with project_role, group and user grantees: scheme NO KEY UPDATE, then roles.existingIds KEY SHARE, groups KEY SHARE, members KEY SHARE, then the INSERT — no roles.list scan', async () => {
    // Arrange
    const log: string[] = [];
    const h = createHarness(recorder(log));
    const schemeId = h.world.schemes.Empty.id;

    // Act
    await h.authz.grants.replace(h.cmd(h.actor('alice')), schemeId, {
      grants: [
        {
          permission: 'issue.create',
          granteeType: 'project_role',
          granteeId: h.world.roles.DEV.id,
        },
        { permission: 'sprint.manage', granteeType: 'group', granteeId: h.world.groups.qa.id },
        { permission: 'worklog.add', granteeType: 'user', granteeId: h.world.users.erin },
      ],
    });

    // Assert
    expect(only(log, ['schemes.', 'roles.', 'identity.', 'grants.'])).toEqual([
      'schemes.findByIdForUpdate',
      'roles.existingIds:key_share',
      'identity.groupsExist:key_share',
      'identity.getMemberships:key_share',
      'grants.insertMany',
    ]);
  });

  it('grants.add with a project_role grantee pins the role with roles.existingIds KEY SHARE after the scheme lock and before the INSERT', async () => {
    // Arrange
    const log: string[] = [];
    const h = createHarness(recorder(log));

    // Act
    await h.authz.grants.add(h.cmd(h.actor('alice')), h.world.schemes.Empty.id, {
      permission: 'issue.create',
      granteeType: 'project_role',
      granteeId: h.world.roles.VWR.id,
    });

    // Assert
    expect(only(log, ['schemes.', 'roles.', 'grants.'])).toEqual([
      'schemes.findByIdForUpdate',
      'roles.existingIds:key_share',
      'grants.insert',
    ]);
  });

  it('schemes.create copying a scheme pins every source grantee (roles, groups, members — KEY SHARE, in that order) before writing the new scheme and its grants', async () => {
    // Arrange — Locked: project_role DEV/ADM, user erin, group qa
    const log: string[] = [];
    const h = createHarness(recorder(log));

    // Act
    await h.authz.schemes.create(h.cmd(h.actor('alice')), {
      name: 'Locked copy',
      copyFromSchemeId: h.world.schemes.Locked.id,
    });

    // Assert
    expect(only(log, ['roles.existingIds', 'identity.', 'schemes.insert', 'grants.'])).toEqual([
      'roles.existingIds:key_share',
      'identity.groupsExist:key_share',
      'identity.getMemberships:key_share',
      'schemes.insert',
      'grants.insertMany',
    ]);
  });
});

describe('role actor writes and role deletion lock the role row first (BL-197)', () => {
  it('setRoleActors reads the role with KEY SHARE, then validates groups and members (KEY SHARE), then deletes and inserts the actor rows', async () => {
    // Arrange — P1 DEV: bob, grace → bob, carol, qa (grace kaldırılır, carol + qa eklenir)
    const log: string[] = [];
    const h = createHarness(recorder(log));

    // Act
    await h.authz.projectAuthz.setRoleActors(
      h.cmd(h.actor('alice')),
      h.world.projects.P1.id,
      h.world.roles.DEV.id,
      {
        actors: [
          { type: 'user', id: h.world.users.bob },
          { type: 'user', id: h.world.users.carol },
          { type: 'group', id: h.world.groups.qa.id },
        ],
      },
    );

    // Assert
    expect(only(log, ['roles.', 'identity.', 'roleActors.'])).toEqual([
      'roles.findById:key_share',
      'identity.groupsExist:key_share',
      'identity.getMemberships:key_share',
      'roleActors.deleteMany',
      'roleActors.insertMany',
    ]);
  });

  it('roles.delete locks the role row FOR UPDATE before deleting its project_role grants and the role', async () => {
    // Arrange
    const log: string[] = [];
    const h = createHarness(recorder(log));
    const alice = h.cmd(h.actor('alice'));
    const role = await h.authz.roles.create(alice, { name: 'Temp' });
    log.length = 0;

    // Act
    await h.authz.roles.delete(alice, role.id);

    // Assert
    expect(only(log, ['roles.', 'grants.'])).toEqual([
      'roles.findById:update',
      'grants.deleteByGrantee',
      'roles.delete',
    ]);
  });
});
