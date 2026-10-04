import { ValidationError } from '@orbit/core';
import type { RoleActor } from '@orbit/contracts';

import type { GrantSpec } from '../domain/scheme.js';
import type { AuthzCtx, AuthzDeps } from './context.js';
import type { MembershipView } from './ports.js';

/**
 * FK'sız çapraz referansların sabitlenmesi (A7b; BL-52, BG-66, BG-68 yarışı): aktör / grantee yazan her komut
 * referansları `FOR KEY SHARE` ile okur — satır tx bitene kadar silinemez; eşzamanlı silme ya bu yazımı bekler (sonra
 * temizlik onu görür) ya önce commit eder (burada eksik görünür → 422). Kanonik kilit sırası S → R → G → M; her tür
 * TEK sorgu (aktör başına RTT yok).
 */
export interface References {
  roleIds?: readonly string[];
  groupIds?: readonly string[];
  userIds?: readonly string[];
}

const KEY_SHARE = { lock: 'key_share' } as const;

const unique = (ids: readonly string[] | undefined): string[] => [
  ...new Set((ids ?? []).map((id) => id.toLowerCase())),
];

/** Sabitlemenin sonucu: bulunamayan id'ler tür başına (küçük harf, girdi sırası) + bulunan üyelikler. */
export interface PinnedReferences {
  missing: { roles: string[]; groups: string[]; users: string[] };
  memberships: ReadonlyMap<string, MembershipView>;
}

/** Sabitler (rol → grup → üye; kanonik sıra). */
export async function pinReferences(
  deps: Pick<AuthzDeps, 'repo' | 'identity'>,
  ctx: AuthzCtx,
  refs: References,
): Promise<PinnedReferences> {
  const roleIds = unique(refs.roleIds);
  const roles = new Set(
    roleIds.length > 0 ? await deps.repo.roles.existingIds(ctx, roleIds, KEY_SHARE) : [],
  );
  const actors = await pinActors(deps, ctx, refs);
  return {
    missing: { ...actors.missing, roles: roleIds.filter((id) => !roles.has(id)) },
    memberships: actors.memberships,
  };
}

/** Yalnızca identity referansları (grup → üye). */
async function pinActors(
  deps: Pick<AuthzDeps, 'identity'>,
  ctx: AuthzCtx,
  refs: Pick<References, 'groupIds' | 'userIds'>,
): Promise<PinnedReferences> {
  const groupIds = unique(refs.groupIds);
  const userIds = unique(refs.userIds);
  const groups =
    groupIds.length > 0 ? await deps.identity.groupsExist(ctx.tx, groupIds, KEY_SHARE) : new Set();
  const memberships =
    userIds.length > 0
      ? await deps.identity.getMemberships(ctx.tx, userIds, KEY_SHARE)
      : new Map<string, MembershipView>();
  return {
    missing: {
      roles: [],
      groups: groupIds.filter((id) => !groups.has(id)),
      users: userIds.filter((id) => !memberships.has(id)),
    },
    memberships,
  };
}

/** `<tür>:<id>` listesi (mesaj için). */
export function describeMissing(missing: PinnedReferences['missing']): string[] {
  return [
    ...missing.roles.map((id) => `project_role:${id}`),
    ...missing.groups.map((id) => `group:${id}`),
    ...missing.users.map((id) => `user:${id}`),
  ];
}

/** Rol aktörleri → referans kümesi (user / group). */
function actorReferences(actors: readonly RoleActor[]): References {
  return {
    groupIds: actors.filter((a) => a.type === 'group').map((a) => a.id),
    userIds: actors.filter((a) => a.type === 'user').map((a) => a.id),
  };
}

/** Grant grantee'leri → referans kümesi (`anyone`/`assignee`/… id taşımaz). */
export function grantReferences(
  grants: ReadonlyArray<Pick<GrantSpec, 'granteeType' | 'granteeId'>>,
): References {
  const ids = (type: GrantSpec['granteeType']) =>
    grants.flatMap((g) => (g.granteeType === type && g.granteeId ? [g.granteeId] : []));
  return { roleIds: ids('project_role'), groupIds: ids('group'), userIds: ids('user') };
}

/**
 * user → tenant üyesi (herhangi bir durum), group → bu tenant'ta var; aksi halde 422 (`path`). Tür başına TEK port
 * çağrısı, `FOR KEY SHARE` (BL-52; referanslar tx bitene kadar silinemez — yetim aktör/grant yarışı yok).
 */
export async function assertActorsExist(
  deps: Pick<AuthzDeps, 'identity'>,
  ctx: AuthzCtx,
  actors: readonly RoleActor[],
  path = 'actors',
): Promise<void> {
  const { missing } = await pinActors(deps, ctx, actorReferences(actors));
  const described = describeMissing(missing);
  if (described.length > 0) {
    throw new ValidationError('Bilinmeyen aktör', [
      { path, message: `Bu tenant'ta bulunamadı: ${described.join(', ')}`, code: 'not_found' },
    ]);
  }
}
