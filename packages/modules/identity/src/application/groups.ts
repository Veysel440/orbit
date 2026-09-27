import { ConflictError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import {
  GroupInput,
  IDENTITY_EVENTS,
  PageQuery,
  SetGroupMembersInput,
  UpdateGroupInput,
  UuidSchema,
  parseOrThrow,
  type GroupDeletedPayload,
  type GroupDto,
  type MemberDto,
  type Page,
} from '@orbit/contracts';

import {
  assertGroupCapacity,
  assertGroupMemberCapacity,
  diffIds,
  type Group,
} from '../domain/group.js';
import { assertTenantAdmin, isTenantAdmin, type CommandCtx } from './context.js';
import { toGroupDto, toMemberDto } from './dto.js';
import { capUserList, eventFrom, groupMembersChangedEvent } from './events.js';
import { LIST_SORTS, listPage } from './pagination.js';
import type { IdentityDeps } from './ports.js';

/**
 * Grup id'si doğrulanır (uuid olmayan id HTTP dışı çağıranda PG'de 22P02 → 500 olurdu; fake'te 404) ve dönen grubun id'si
 * DB'den kanonik küçük harftir — komutlar event/aggregate id'sini ham girdiden değil buradan alır (BG-39).
 */
async function requireGroup(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
): Promise<Group> {
  const groupId = parseOrThrow(UuidSchema, rawGroupId, 'Geçersiz grup id');
  const group = await deps.repo.groups.findById(ctx.tx, groupId);
  if (!group) throw new NotFoundError('Group not found');
  return group;
}

export async function createGroup(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawInput: GroupInput,
): Promise<GroupDto> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(GroupInput, rawInput);
  assertGroupCapacity(await deps.repo.groups.count(ctx.tx));
  const now = deps.clock.now();
  const group: Group = {
    id: uuidv7(),
    tenantId: ctx.tenantId,
    name: input.name,
    description: input.description ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await deps.repo.groups.insert(ctx.tx, group);
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'group',
      aggregateId: group.id,
      eventType: IDENTITY_EVENTS.groupCreated,
      payload: { groupId: group.id, name: group.name },
    }),
  );
  return toGroupDto({ ...group, memberCount: 0 });
}

export async function updateGroup(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
  rawInput: UpdateGroupInput,
): Promise<GroupDto> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(UpdateGroupInput, rawInput);
  const group = await requireGroup(deps, ctx, rawGroupId);
  const groupId = group.id;
  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  if (input.name !== undefined && input.name !== group.name) {
    changes.push({ field: 'name', from: group.name, to: input.name });
  }
  if (input.description !== undefined && (input.description ?? null) !== group.description) {
    changes.push({ field: 'description', from: group.description, to: input.description ?? null });
  }
  const memberCount = (await deps.repo.groups.memberIds(ctx.tx, groupId)).length;
  if (changes.length === 0) return toGroupDto({ ...group, memberCount });

  const updated = await deps.repo.groups.update(ctx.tx, groupId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined ? { description: input.description ?? null } : {}),
    updatedAt: deps.clock.now(),
  });
  if (!updated) throw new NotFoundError('Group not found');
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'group',
      aggregateId: groupId,
      eventType: IDENTITY_EVENTS.groupUpdated,
      payload: { groupId, changes },
    }),
  );
  return toGroupDto({ ...updated, memberCount });
}

/** Silmeden önce üyeler okunur → `group.deleted { memberIds, bulk }` (authz cleanup/invalidation). */
export async function deleteGroup(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
): Promise<void> {
  assertTenantAdmin(ctx);
  const group = await requireGroup(deps, ctx, rawGroupId);
  const groupId = group.id;
  const memberIds = await deps.repo.groups.memberIds(ctx.tx, groupId);
  const deleted = await deps.repo.groups.delete(ctx.tx, groupId);
  if (!deleted) throw new NotFoundError('Group not found');
  const capped = capUserList(memberIds);
  const payload: GroupDeletedPayload = {
    groupId,
    name: group.name,
    memberIds: capped.ids,
    bulk: capped.bulk,
  };
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'group',
      aggregateId: groupId,
      eventType: IDENTITY_EVENTS.groupDeleted,
      payload,
    }),
  );
}

/** Keyset `ORDER BY lower(name), id`; cursor `k = [lower(name), id]` — `nameKey` DB'den gelir (ADR-0007 §5). */
export async function listGroups(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawQuery: PageQuery = {},
): Promise<Page<GroupDto>> {
  const query = parseOrThrow(PageQuery, rawQuery);
  return listPage(deps, ctx, LIST_SORTS.groups, query, {
    fetch: (after, limit) =>
      deps.repo.groups.list(ctx.tx, {
        ...(after ? { after: { nameKey: after[0], id: after[1] } } : {}),
        limit,
      }),
    keyOf: (g) => [g.nameKey, g.id],
    toDto: (g) => toGroupDto(g), // `Row` = GroupListRow (nameKey DTO'ya girmez)
  });
}

export async function getGroup(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
): Promise<GroupDto> {
  const group = await requireGroup(deps, ctx, rawGroupId);
  const memberCount = (await deps.repo.groups.memberIds(ctx.tx, group.id)).length;
  return toGroupDto({ ...group, memberCount });
}

/** Tek join'li keyset (`ORDER BY user_id`); üye başına `find` yok (N+1 kalktı — ADR-0007 §5). */
export async function listGroupMembers(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
  rawQuery: PageQuery = {},
): Promise<Page<MemberDto>> {
  const query = parseOrThrow(PageQuery, rawQuery);
  const includeEmail = isTenantAdmin(ctx);
  // cursor (saf girdi) grup aramasından ÖNCE doğrulanır: geçersiz cursor + var olmayan grup → 422 (404 değil)
  return listPage(deps, ctx, LIST_SORTS.groupMembers, query, {
    fetch: async (after, limit) => {
      const { id: groupId } = await requireGroup(deps, ctx, rawGroupId);
      return deps.repo.groups.listMembers(ctx.tx, groupId, {
        ...(after ? { afterUserId: after[0] } : {}),
        limit,
      });
    },
    keyOf: (m) => [m.userId],
    toDto: (m) => toMemberDto(m, includeEmail),
  });
}

/** Üye adayları `invited`/`active` üye olmalı; `suspended` eklenemez (mevcut olan kalır). */
async function assertEligible(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userIds: readonly string[],
): Promise<void> {
  const issues = [];
  for (const userId of userIds) {
    const member = await deps.repo.members.find(ctx.tx, userId);
    if (!member) issues.push({ path: 'userIds', message: `${userId}: tenant üyesi değil` });
    else if (member.status === 'suspended') {
      issues.push({ path: 'userIds', message: `${userId}: askıdaki üye gruba eklenemez` });
    }
  }
  if (issues.length > 0) throw new ValidationError('Grup üyesi eklenemedi', issues);
}

/** Replace: tek komut = tek `group_members.changed` event'i (plan K11). */
export async function setGroupMembers(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
  rawInput: SetGroupMembersInput,
): Promise<{ added: string[]; removed: string[] }> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(SetGroupMembersInput, rawInput);
  // grup id'si DB'den (kanonik küçük harf, BG-39); kullanıcı id'leri `SetGroupMembersInput` (UuidSchema) ile kanonik
  const { id: groupId } = await requireGroup(deps, ctx, rawGroupId);
  const next = [...new Set(input.userIds)];
  assertGroupMemberCapacity(next.length);
  const current = await deps.repo.groups.memberIds(ctx.tx, groupId);
  const diff = diffIds(current, next);
  if (diff.added.length === 0 && diff.removed.length === 0) return diff;
  await assertEligible(deps, ctx, diff.added);
  const now = deps.clock.now();
  if (diff.removed.length > 0) await deps.repo.groups.removeMembers(ctx.tx, groupId, diff.removed);
  if (diff.added.length > 0) {
    await deps.repo.groups.addMembers(ctx.tx, groupId, diff.added, ctx.actor.userId, now);
  }
  await deps.outbox.publish(
    ctx.tx,
    groupMembersChangedEvent(ctx, groupId, diff.added, diff.removed),
  );
  return diff;
}

export async function addGroupMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
  rawUserId: string,
): Promise<void> {
  assertTenantAdmin(ctx);
  const userId = parseOrThrow(UuidSchema, rawUserId, 'Geçersiz kullanıcı id');
  const { id: groupId } = await requireGroup(deps, ctx, rawGroupId);
  const current = await deps.repo.groups.memberIds(ctx.tx, groupId);
  if (current.includes(userId)) throw new ConflictError('Kullanıcı zaten grupta');
  assertGroupMemberCapacity(current.length + 1);
  await assertEligible(deps, ctx, [userId]);
  await deps.repo.groups.addMembers(ctx.tx, groupId, [userId], ctx.actor.userId, deps.clock.now());
  await deps.outbox.publish(ctx.tx, groupMembersChangedEvent(ctx, groupId, [userId], []));
}

export async function removeGroupMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawGroupId: string,
  rawUserId: string,
): Promise<void> {
  assertTenantAdmin(ctx);
  const userId = parseOrThrow(UuidSchema, rawUserId, 'Geçersiz kullanıcı id');
  const { id: groupId } = await requireGroup(deps, ctx, rawGroupId);
  const current = await deps.repo.groups.memberIds(ctx.tx, groupId);
  if (!current.includes(userId)) throw new NotFoundError('Group member not found');
  await deps.repo.groups.removeMembers(ctx.tx, groupId, [userId]);
  await deps.outbox.publish(ctx.tx, groupMembersChangedEvent(ctx, groupId, [], [userId]));
}
