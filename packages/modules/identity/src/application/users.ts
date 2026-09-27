import { NotFoundError } from '@orbit/core';
import {
  IDENTITY_EVENTS,
  UpdateProfileInput,
  parseOrThrow,
  type MeResponse,
  type UserDto,
  type UserSummary,
} from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import { csrfTokenFor } from '../domain/csrf.js';
import { profileChanges } from '../domain/user.js';
import type { AuthState } from './auth/types.js';
import { assertCanWrite, isTenantAdmin, type CommandCtx } from './context.js';
import { toMemberSummary, toUserDto, toUserSummary } from './dto.js';
import { eventFrom } from './events.js';
import type { IdentityDeps } from './ports.js';

export async function updateProfile(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawInput: UpdateProfileInput,
): Promise<UserDto> {
  assertCanWrite(ctx);
  const input = parseOrThrow(UpdateProfileInput, rawInput);
  const user = await deps.repo.users.findById(ctx.tx, ctx.actor.userId);
  if (!user) throw new NotFoundError('User not found');
  const changes = profileChanges(user, input);
  if (changes.length === 0) return toUserDto(user, true);
  const updated = await deps.repo.users.update(ctx.tx, user.id, {
    ...input,
    updatedAt: deps.clock.now(),
  });
  if (!updated) throw new NotFoundError('User not found');
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'user',
      aggregateId: user.id,
      eventType: IDENTITY_EVENTS.userUpdated,
      payload: { userId: user.id, changes },
    }),
  );
  return toUserDto(updated, true);
}

/** `/me`: kullanıcı + tenant + üyelik + grup id'leri + kimlik türü. `authenticated` seviyesi (askıdaki üye de). */
export async function me(
  deps: IdentityDeps,
  ctx: CommandCtx & { auth: AuthState },
): Promise<MeResponse> {
  const user = await deps.repo.users.findById(ctx.tx, ctx.actor.userId);
  const tenant = await deps.repo.tenants.findById(ctx.tx, ctx.tenantId);
  if (!user || !tenant) throw new NotFoundError('User not found');
  const groupIds = await deps.repo.groups.groupIdsOf(ctx.tx, user.id);
  return {
    user: toUserDto(user, true),
    tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name },
    membership: { status: ctx.membership.status, isTenantAdmin: ctx.membership.isTenantAdmin },
    groupIds,
    auth:
      ctx.auth.kind === 'api_token'
        ? { kind: ctx.actor.kind, scopes: ctx.auth.scopes }
        : { kind: ctx.actor.kind },
    // E1: token yalnızca oturuma bağlı; Bearer istekler CSRF'ten muaf → null
    csrfToken: ctx.auth.kind === 'session' ? csrfTokenFor(deps.csrfKey, ctx.auth.sessionId) : null,
  };
}

/**
 * Görüntü verisi (ad/avatar) — M9 display resolver, M10, UI; canlı okunur (plan §8 notu). Tenant tx'i içinde, yalnızca
 * bu tenant'ın üyeleri (üye olmayan id dönmez); `invited` → sabit placeholder (BG-44, K-05). Görüntüleyene bağlı
 * değil (çağıranın aktörü olmayabilir) → e-posta yerel kısmı da gösterilmez.
 */
export async function getDisplayMany(
  deps: IdentityDeps,
  tx: TenantTx,
  ids: readonly string[],
): Promise<UserSummary[]> {
  if (ids.length === 0) return [];
  const members = await deps.repo.members.findManyByUserIds(tx, [...new Set(ids)]);
  return members.map((member) => toMemberSummary(member, false));
}

/** M4 `assignee = "ahmet"` çözümü: ad (admin için e-posta da) araması, yalnızca aktif üyeler, ≤ 20 sonuç. */
export async function resolveUsers(
  deps: IdentityDeps,
  ctx: CommandCtx,
  query: string,
): Promise<UserSummary[]> {
  const q = query.trim();
  if (q.length === 0) return [];
  const rows = await deps.repo.members.list(ctx.tx, {
    status: 'active',
    q,
    searchEmail: isTenantAdmin(ctx),
    limit: 20,
  });
  return rows.map((m) => toUserSummary(m.user));
}
