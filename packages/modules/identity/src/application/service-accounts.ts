import { NotFoundError, uuidv7 } from '@orbit/core';
import {
  CreateServiceAccountInput,
  IDENTITY_EVENTS,
  PageQuery,
  parseOrThrow,
  type MemberDto,
  type Page,
} from '@orbit/contracts';

import type { Membership } from '../domain/membership.js';
import type { User } from '../domain/user.js';
import { assertTenantAdmin, type CommandCtx } from './context.js';
import { toMemberDto } from './dto.js';
import { eventFrom } from './events.js';
import { removeMember } from './members.js';
import { LIST_SORTS, listPage } from './pagination.js';
import type { IdentityDeps, MemberWithUser } from './ports.js';

/**
 * Servis hesabı = `users.kind='service'` (e-posta/OIDC yok) + aktif üyelik; yalnızca API token ile
 * kimlik. Tenant admin olamaz (domain kuralı).
 */
export async function createServiceAccount(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawInput: CreateServiceAccountInput,
): Promise<MemberDto> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(CreateServiceAccountInput, rawInput);
  const now = deps.clock.now();
  const user: User = {
    id: uuidv7(),
    kind: 'service',
    email: null,
    name: input.name,
    avatarUrl: null,
    locale: null,
    timezone: null,
    createdAt: now,
    updatedAt: now,
  };
  await deps.repo.users.insert(ctx.tx, user);
  const membership: Membership = {
    tenantId: ctx.tenantId,
    userId: user.id,
    status: 'active',
    isTenantAdmin: false,
    invitedBy: ctx.actor.userId,
    invitedAt: now,
    joinedAt: now,
    suspendedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  await deps.repo.members.insert(ctx.tx, membership);
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'user',
      aggregateId: user.id,
      eventType: IDENTITY_EVENTS.userCreated,
      payload: { userId: user.id, kind: user.kind, email: null, name: user.name },
    }),
  );
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'tenant_member',
      aggregateId: user.id,
      eventType: IDENTITY_EVENTS.memberUpdated,
      payload: {
        userId: user.id,
        status: 'active',
        isTenantAdmin: false,
        previous: { status: 'invited', isTenantAdmin: false },
      },
    }),
  );
  return toMemberDto({ ...membership, user }, true);
}

/** Keyset `ORDER BY user_id`, `kind='service'` süzgeci repo'da (eski `limit: 1000` hilesi kalktı — ADR-0007 §5). */
export async function listServiceAccounts(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawQuery: PageQuery = {},
): Promise<Page<MemberDto>> {
  assertTenantAdmin(ctx);
  const query = parseOrThrow(PageQuery, rawQuery);
  return listPage(deps, ctx, LIST_SORTS.serviceAccounts, query, {
    fetch: (after, limit) =>
      deps.repo.members.list(ctx.tx, {
        kind: 'service',
        ...(after ? { afterUserId: after[0] } : {}),
        limit,
      }),
    keyOf: (m) => [m.userId],
    toDto: (m) => toMemberDto(m, true),
  });
}

export async function removeServiceAccount(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
): Promise<void> {
  const account = await requireServiceAccount(deps, ctx, userId);
  await removeMember(deps, ctx, account.userId);
}

/**
 * `/service-accounts/:userId*` yolları yalnızca servis hesabına bakar (K-07, BL-70): tenant admin değil → 403; insan
 * üye (admin'in kendisi dahil) ya da üye olmayan id → 404. Dönen satırın `userId`'si kanoniktir (BL-191).
 */
export async function requireServiceAccount(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
): Promise<MemberWithUser> {
  assertTenantAdmin(ctx);
  const target = await deps.repo.members.find(ctx.tx, userId);
  if (!target || target.user.kind !== 'service') {
    throw new NotFoundError('Service account not found');
  }
  return target;
}
