import { ConflictError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import {
  IDENTITY_EVENTS,
  InviteMemberInput,
  MembersListQuery,
  UpdateMemberInput,
  parseOrThrow,
  type MemberDto,
  type Page,
  type TenantMemberRemovedPayload,
} from '@orbit/contracts';

import {
  activationPatch,
  assertAdminTransition,
  assertCanBeAdmin,
  assertNotLastAdmin,
  countsAsActiveAdmin,
  type Membership,
} from '../domain/membership.js';
import { displayNameFor, type User } from '../domain/user.js';
import { assertTenantAdmin, isTenantAdmin, type CommandCtx } from './context.js';
import { toMemberDto } from './dto.js';
import { eventFrom, groupMembersChangedEvent } from './events.js';
import { LIST_SORTS, listPage } from './pagination.js';
import type { IdentityDeps, MemberWithUser } from './ports.js';
import { memberUpdatedPayload } from './tenants.js';

async function requireMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
): Promise<MemberWithUser> {
  const member = await deps.repo.members.find(ctx.tx, userId);
  if (!member) throw new NotFoundError('Member not found');
  return member;
}

/**
 * Davet: kullanıcı yoksa yaratılır (placeholder ad), üyelik `invited`; mevcut üye → 409. Yanıt, kullanıcı yeni de
 * olsa başka tenant'ta var da olsa aynı biçimde placeholder profil taşır (`toMemberDto`, BL-55).
 */
export async function inviteMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawInput: InviteMemberInput,
): Promise<MemberDto> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(InviteMemberInput, rawInput);
  const now = deps.clock.now();

  let user = await deps.repo.users.findByEmail(ctx.tx, input.email);
  let created = false;
  if (!user) {
    const fresh: User = {
      id: uuidv7(),
      kind: 'user',
      email: input.email,
      name: displayNameFor(input.name, input.email),
      avatarUrl: null,
      locale: null,
      timezone: null,
      createdAt: now,
      updatedAt: now,
    };
    await deps.repo.users.insert(ctx.tx, fresh);
    user = fresh;
    created = true;
  } else if (user.kind !== 'user') {
    throw new ConflictError('Bu e-posta bir servis hesabına ait');
  }

  if (await deps.repo.members.find(ctx.tx, user.id)) {
    throw new ConflictError('Kullanıcı zaten bu tenantın üyesi', {
      details: { reason: 'ALREADY_MEMBER' },
    });
  }

  const membership: Membership = {
    tenantId: ctx.tenantId,
    userId: user.id,
    status: 'invited',
    isTenantAdmin: input.isTenantAdmin,
    invitedBy: ctx.actor.userId,
    invitedAt: now,
    joinedAt: null,
    suspendedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  await deps.repo.members.insert(ctx.tx, membership);

  if (created) {
    await deps.outbox.publish(
      ctx.tx,
      eventFrom(ctx, {
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: IDENTITY_EVENTS.userCreated,
        payload: { userId: user.id, kind: user.kind, email: user.email, name: user.name },
      }),
    );
  }
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'tenant_member',
      aggregateId: user.id,
      eventType: IDENTITY_EVENTS.memberInvited,
      payload: {
        userId: user.id,
        email: user.email,
        isTenantAdmin: input.isTenantAdmin,
        invitedBy: ctx.actor.userId,
      },
    }),
  );
  return toMemberDto({ ...membership, user }, true);
}

/**
 * Durum / admin bayrağı güncellemesi. Askıya alma oturumları İPTAL ETMEZ (tenantContext 403 verir;
 * geri alma sorunsuz). Son aktif admin korunur: advisory lock tx'in ilk yazımından önce.
 */
export async function updateMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawUserId: string,
  rawInput: UpdateMemberInput,
): Promise<MemberDto> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(UpdateMemberInput, rawInput);
  const now = deps.clock.now();

  await deps.repo.members.lockAdminGuard(ctx.tx);
  const member = await requireMember(deps, ctx, rawUserId);
  const { userId } = member; // kanonik (DB) — yoldaki harf varyantı event'e yazılmaz

  const nextStatus = input.status ?? member.status;
  const nextAdmin = input.isTenantAdmin ?? member.isTenantAdmin;
  if (nextStatus === member.status && nextAdmin === member.isTenantAdmin) {
    return toMemberDto(member, true);
  }
  if (nextStatus !== member.status) assertAdminTransition(member.status, nextStatus);
  if (nextAdmin && !member.isTenantAdmin) assertCanBeAdmin(member.user.kind);

  const wasActiveAdmin = countsAsActiveAdmin(member, member.user.kind);
  const staysActiveAdmin = nextStatus === 'active' && nextAdmin && member.user.kind === 'user';
  if (wasActiveAdmin && !staysActiveAdmin) {
    assertNotLastAdmin({
      targetIsActiveAdmin: true,
      otherActiveAdminCount: await deps.repo.members.countOtherActiveAdmins(ctx.tx, userId),
    });
  }

  const patch: Parameters<typeof deps.repo.members.update>[2] = {
    status: nextStatus,
    isTenantAdmin: nextAdmin,
    updatedAt: now,
  };
  if (nextStatus === 'suspended' && member.status !== 'suspended') patch.suspendedAt = now;
  if (nextStatus === 'active' && member.status !== 'active') patch.suspendedAt = null;
  const updated = await deps.repo.members.update(ctx.tx, userId, patch);
  if (!updated) throw new NotFoundError('Member not found');

  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'tenant_member',
      aggregateId: userId,
      eventType: IDENTITY_EVENTS.memberUpdated,
      payload: memberUpdatedPayload(userId, updated, member),
    }),
  );
  return toMemberDto({ ...updated, user: member.user }, true);
}

/**
 * Davetliyi login beklemeden aktifleştirir (seed/CLI; HTTP yok). Login'deki aktivasyonla aynı sonuç: `joinedAt`
 * yazılır ve `tenant_member.updated` yayınlanır (authz cache-invalidator görür). Zaten aktifse no-op; askıdaki
 * üye buradan aktifleşmez (geri alma `updateMember`'ın işi).
 */
export async function activateMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawUserId: string,
): Promise<MemberDto> {
  assertTenantAdmin(ctx);
  const member = await requireMember(deps, ctx, rawUserId);
  const { userId } = member;
  if (member.status === 'active') return toMemberDto(member, true);
  if (member.status !== 'invited') {
    throw new ValidationError('Yalnızca davetli üye aktifleştirilir', [
      { path: 'status', message: `${member.status} → active bu yoldan yapılmaz` },
    ]);
  }

  const now = deps.clock.now();
  const updated = await deps.repo.members.update(ctx.tx, userId, activationPatch(now));
  if (!updated) throw new NotFoundError('Member not found');

  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'tenant_member',
      aggregateId: userId,
      eventType: IDENTITY_EVENTS.memberUpdated,
      payload: memberUpdatedPayload(userId, updated, member),
    }),
  );
  return toMemberDto({ ...updated, user: member.user }, true);
}

/**
 * Üyelikten çıkarma: grup üyelikleri önce okunur ve `group_members.changed` yayınlanır; sonra satır
 * silinir (sessions / api_tokens / group_members CASCADE). `tenant_member.removed` bunların audit kaydıdır.
 */
export async function removeMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawUserId: string,
): Promise<void> {
  assertTenantAdmin(ctx);
  await deps.repo.members.lockAdminGuard(ctx.tx);
  const member = await requireMember(deps, ctx, rawUserId);
  const { userId } = member;

  if (countsAsActiveAdmin(member, member.user.kind)) {
    assertNotLastAdmin({
      targetIsActiveAdmin: true,
      otherActiveAdminCount: await deps.repo.members.countOtherActiveAdmins(ctx.tx, userId),
    });
  }

  const groupIds = await deps.repo.groups.groupIdsOf(ctx.tx, userId);
  for (const groupId of groupIds) {
    await deps.outbox.publish(ctx.tx, groupMembersChangedEvent(ctx, groupId, [], [userId]));
  }

  const deleted = await deps.repo.members.delete(ctx.tx, userId);
  if (!deleted) throw new NotFoundError('Member not found');

  const payload: TenantMemberRemovedPayload = { userId, removedBy: ctx.actor.userId };
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'tenant_member',
      aggregateId: userId,
      eventType: IDENTITY_EVENTS.memberRemoved,
      payload,
    }),
  );
}

/** Keyset `ORDER BY user_id` (uuidv7 ≈ katılım sırası); cursor `k = [userId]` (ADR-0007 §5). */
export async function listMembers(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawQuery: MembersListQuery,
): Promise<Page<MemberDto>> {
  const query = parseOrThrow(MembersListQuery, rawQuery);
  const includeEmail = isTenantAdmin(ctx);
  return listPage(deps, ctx, LIST_SORTS.members, query, {
    fetch: (after, limit) =>
      deps.repo.members.list(ctx.tx, {
        ...(query.status !== undefined ? { status: query.status } : {}),
        // e-posta yalnızca görebilene aranır (aksi hâlde `q` gizli e-posta için arama kehaneti olur)
        ...(query.q !== undefined && query.q.length > 0
          ? { q: query.q, searchEmail: includeEmail }
          : {}),
        ...(after ? { afterUserId: after[0] } : {}),
        limit,
      }),
    keyOf: (m) => [m.userId],
    toDto: (m) => toMemberDto(m, includeEmail),
  });
}

export async function getMember(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
): Promise<MemberDto> {
  const member = await requireMember(deps, ctx, userId);
  return toMemberDto(member, isTenantAdmin(ctx) || ctx.actor.userId === userId);
}
