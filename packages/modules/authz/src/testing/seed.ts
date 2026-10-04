import type { DbConnection } from '@orbit/db';

import type { CommandCtx } from '../application/context.js';
import type { AuthzRepository } from '../application/ports.js';
import type { AuthzModule } from '../module.js';
import { normalizeCondition } from '../domain/condition.js';
import {
  createFakeIdentityState,
  createFakeProjectsState,
  createInMemoryAuthzStore,
  type FakeIdentityState,
  type FakeProjectsState,
  type InMemoryAuthzStore,
} from './in-memory.js';
import {
  WORLD_GROUPS,
  WORLD_PROJECTS,
  WORLD_ROLES,
  WORLD_SCHEMES,
  WORLD_USERS,
  actorId,
  granteeId,
  projectRef,
  type World,
} from './world.js';

/** identity/projects port sahtelerini dünyayla doldurur (unit + integration; authz tabloları hariç). */
export function seedWorldPorts(
  world: World,
  identity: FakeIdentityState = createFakeIdentityState(),
  projects: FakeProjectsState = createFakeProjectsState(),
): { identity: FakeIdentityState; projects: FakeProjectsState } {
  for (const name of WORLD_USERS) {
    const membership = world.membership[name];
    if (membership)
      identity.members.set(`${world.tenantId}:${world.users[name]}`, { ...membership });
  }
  for (const g of WORLD_GROUPS) {
    identity.groups.set(
      `${world.tenantId}:${world.groups[g].id}`,
      new Set(world.groups[g].members.map((m) => world.users[m])),
    );
  }
  for (const p of WORLD_PROJECTS) {
    if (world.projects[p].inPort) {
      projects.projects.set(`${world.tenantId}:${world.projects[p].id}`, projectRef(world, p));
    }
  }
  return { identity, projects };
}

/** authz tablolarını in-memory store'a doğrudan yazar (unit; komut yolu kullanılmaz). */
export function seedWorldStore(
  world: World,
  given?: InMemoryAuthzStore,
  at = new Date('2026-09-15T00:00:00.000Z'),
): InMemoryAuthzStore {
  // varsayılan store'un saati tohum anı (duvar saati değil — A7b arch delta-2 NIT-4)
  const store = given ?? createInMemoryAuthzStore({ now: () => at });
  const t = world.tenantId;
  for (const r of WORLD_ROLES) {
    const role = world.roles[r];
    store.roles.set(role.id, {
      tenantId: t,
      id: role.id,
      name: role.name,
      description: null,
      builtinKey: role.builtinKey,
      createdAt: at,
      updatedAt: at,
    });
  }
  let seq = 0;
  for (const s of WORLD_SCHEMES) {
    const scheme = world.schemes[s];
    store.schemes.set(scheme.id, {
      tenantId: t,
      id: scheme.id,
      name: scheme.name,
      description: null,
      isDefault: scheme.isDefault,
      createdAt: at,
      updatedAt: at,
    });
    for (const grant of scheme.grants) {
      seq += 1;
      const id = `00000000-0000-7000-8000-${String(seq).padStart(12, '0')}`;
      store.grants.set(id, {
        tenantId: t,
        id,
        schemeId: scheme.id,
        permission: grant.permission,
        granteeType: grant.granteeType,
        granteeId: granteeId(world, grant.grantee),
        condition: normalizeCondition(grant.condition ?? []),
        createdAt: new Date(at.getTime() + seq),
        createdBy: null,
      });
    }
  }
  for (const p of WORLD_PROJECTS) {
    const project = world.projects[p];
    if (project.assignedScheme) {
      store.assignments.set(`${t}:${project.id}`, {
        tenantId: t,
        projectId: project.id,
        schemeId: world.schemes[project.assignedScheme].id,
        assignedAt: at,
        assignedBy: null,
      });
    }
  }
  for (const ra of world.roleActors) {
    store.actors.push({
      tenantId: t,
      projectId: world.projects[ra.project].id,
      roleId: world.roles[ra.role].id,
      type: ra.actor.type,
      id: actorId(world, ra.actor),
    });
  }
  return store;
}

/**
 * Dünyayı KOMUTLARLA kurar (integration §11.2 #5; in-memory ile de çalışır): provisioning (3 rol + Default
 * + Ek B) → Locked/Empty scheme'leri → grant'ler → atamalar → rol aktörleri. Provisioning'in ürettiği
 * rol/Default id'leri dünyaya geri yazılır. Aktör: alice (tenant admin). `target` = `createTestAuthz` çıktısı
 * (stale aktör satırı komutsuz, doğrudan repository ile yazılır).
 */
export async function seedWorldWithCommands(
  world: World,
  target: { authz: AuthzModule; repo: AuthzRepository },
  db: DbConnection,
): Promise<void> {
  const { authz, repo } = target;
  const alice = world.users.alice;
  const provisioned = await db.tenant(world.tenantId, (tx) =>
    authz.provisionTenantDefaults(tx, { tenantId: world.tenantId, actorId: alice }),
  );
  world.roles.ADM.id = provisioned.roleIds.admin;
  world.roles.DEV.id = provisioned.roleIds.developer;
  world.roles.VWR.id = provisioned.roleIds.viewer;
  world.schemes.Default.id = provisioned.defaultSchemeId;

  await db.tenant(world.tenantId, async (tx) => {
    const ctx: CommandCtx = {
      tx,
      tenantId: world.tenantId,
      actor: { userId: alice, kind: 'user' },
      requestId: 'seed',
    };
    for (const s of ['Locked', 'Empty'] as const) {
      const scheme = world.schemes[s];
      const created = await authz.schemes.create(ctx, { name: scheme.name });
      scheme.id = created.id;
      if (scheme.grants.length > 0) {
        await authz.grants.replace(ctx, scheme.id, {
          grants: scheme.grants.map((grant) => ({
            permission: grant.permission,
            granteeType: grant.granteeType,
            ...(grant.grantee ? { granteeId: granteeId(world, grant.grantee) ?? undefined } : {}),
            ...(grant.condition ? { condition: grant.condition } : {}),
          })),
        });
      }
    }
    for (const p of WORLD_PROJECTS) {
      const project = world.projects[p];
      if (project.assignedScheme) {
        await authz.projectAuthz.assignScheme(ctx, project.id, {
          schemeId: world.schemes[project.assignedScheme].id,
        });
      }
    }
    for (const p of WORLD_PROJECTS) {
      for (const r of WORLD_ROLES) {
        const rows = world.roleActors.filter((ra) => ra.project === p && ra.role === r);
        // komut, aktörü identity'ye karşı doğrular (üye olmayan kullanıcı 422). Dünyadaki "stale aktör satırı"
        // (grace: üye değil, G01) gerçek hayatta üyelik kaldırıldıktan sonra kalan satırı temsil eder → doğrudan repo ile
        const isStale = (ra: (typeof rows)[number]) =>
          ra.actor.type === 'user' && world.membership[ra.actor.name] === null;
        const actors = rows
          .filter((ra) => !isStale(ra))
          .map((ra) => ({ type: ra.actor.type, id: actorId(world, ra.actor) }));
        if (actors.length > 0) {
          await authz.projectAuthz.setRoleActors(ctx, world.projects[p].id, world.roles[r].id, {
            actors,
          });
        }
        const stale = rows
          .filter(isStale)
          .map((ra) => ({ type: ra.actor.type, id: actorId(world, ra.actor) }));
        if (stale.length > 0) {
          await repo.roleActors.insertMany(
            ctx,
            world.projects[p].id,
            world.roles[r].id,
            stale,
            null,
          );
        }
      }
    }
  });
}
