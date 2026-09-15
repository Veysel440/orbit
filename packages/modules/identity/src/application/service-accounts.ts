import { uuidv7 } from '@orbit/core';
import {
  CreateServiceAccountInput,
  IDENTITY_EVENTS,
  parseOrThrow,
  type MemberDto,
} from '@orbit/contracts';

import type { Membership } from '../domain/membership.js';
import type { User } from '../domain/user.js';
import { assertTenantAdmin, type CommandCtx } from './context.js';
import { toMemberDto } from './dto.js';
import { eventFrom } from './events.js';
import { removeMember } from './members.js';
import type { IdentityDeps } from './ports.js';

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

export async function listServiceAccounts(
  deps: IdentityDeps,
  ctx: CommandCtx,
): Promise<MemberDto[]> {
  assertTenantAdmin(ctx);
  const rows = await deps.repo.members.list(ctx.tx, { limit: 1000 });
  return rows.filter((m) => m.user.kind === 'service').map((m) => toMemberDto(m, true));
}

export async function removeServiceAccount(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
): Promise<void> {
  assertTenantAdmin(ctx);
  await removeMember(deps, ctx, userId);
}
