import { NotFoundError } from '@orbit/core';
import type { SessionDto } from '@orbit/contracts';

import { isSessionAlive } from '../../domain/session.js';
import type { CommandCtx } from '../context.js';
import type { IdentityDeps, SessionRecord } from '../ports.js';
import { publishSessionRevoked } from './finalize-login.js';

/** Çıkış: mevcut oturum `logout` ile iptal edilir (askıdaki üye de çıkabilir — `authenticated` seviye). */
export async function logout(
  deps: IdentityDeps,
  ctx: CommandCtx,
  sessionId: string,
): Promise<void> {
  const now = deps.clock.now();
  const session = await deps.repo.sessions.findById(ctx.tx, sessionId);
  if (!session || session.userId !== ctx.actor.userId) return;
  if (await deps.repo.sessions.revoke(ctx.tx, sessionId, 'logout', now)) {
    await publishSessionRevoked(deps, ctx.tx, session, 'logout', ctx.actor.userId);
  }
}

export async function revokeSession(
  deps: IdentityDeps,
  ctx: CommandCtx,
  sessionId: string,
): Promise<void> {
  const now = deps.clock.now();
  const session = await deps.repo.sessions.findById(ctx.tx, sessionId);
  if (!session || session.userId !== ctx.actor.userId) throw new NotFoundError('Session not found');
  if (await deps.repo.sessions.revoke(ctx.tx, sessionId, 'logout', now)) {
    await publishSessionRevoked(deps, ctx.tx, session, 'logout', ctx.actor.userId);
  }
}

/** Diğer oturumları kapat (mevcut hariç). */
export async function revokeOtherSessions(
  deps: IdentityDeps,
  ctx: CommandCtx,
  currentSessionId: string | null,
): Promise<number> {
  const now = deps.clock.now();
  const ids = await deps.repo.sessions.revokeAllForUser(
    ctx.tx,
    ctx.actor.userId,
    'logout',
    now,
    currentSessionId ?? undefined,
  );
  for (const id of ids) {
    await publishSessionRevoked(
      deps,
      ctx.tx,
      { id, userId: ctx.actor.userId },
      'logout',
      ctx.actor.userId,
    );
  }
  return ids.length;
}

/** Yönetici: kullanıcının tüm oturumlarını kapat (askıya alma/çıkarma dışı, elle). */
export async function revokeAllSessionsOf(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
  reason: 'admin',
): Promise<number> {
  const now = deps.clock.now();
  const ids = await deps.repo.sessions.revokeAllForUser(ctx.tx, userId, reason, now);
  for (const id of ids) {
    await publishSessionRevoked(deps, ctx.tx, { id, userId }, reason, ctx.actor.userId);
  }
  return ids.length;
}

export async function listMySessions(
  deps: IdentityDeps,
  ctx: CommandCtx,
  currentSessionId: string | null,
): Promise<SessionDto[]> {
  const now = deps.clock.now();
  const rows = await deps.repo.sessions.listUnrevokedForUser(ctx.tx, ctx.actor.userId, now);
  return rows
    .filter((s) => isSessionAlive(s, now, deps.sessionPolicy))
    .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
    .map((s) => toSessionDto(s, currentSessionId));
}

export function toSessionDto(s: SessionRecord, currentSessionId: string | null): SessionDto {
  return {
    id: s.id,
    method: s.method,
    ip: s.ip,
    userAgent: s.userAgent,
    createdAt: s.createdAt.toISOString(),
    lastSeenAt: s.lastSeenAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    current: s.id === currentSessionId,
  };
}
