import { ForbiddenError } from '@orbit/core';
import type { Actor, RequestContext } from '@orbit/contracts';
import type { DbConnection } from '@orbit/db';

import { hashSecret, parseApiToken, parseSessionCookie } from '../../domain/credentials.js';
import { isSessionAlive, shouldTouch } from '../../domain/session.js';
import type { IdentityDeps } from '../ports.js';
import type { AuthenticateResult, AuthState, Credential } from './types.js';

/**
 * Kimlik bilgisi → AuthState (plan §6.4). Bearer öncelikli; geçersiz Bearer çereze DÜŞMEZ.
 * Tek salt-okunur tenant tx'i (kimlik bilgisi tenant id taşır → RLS bozulmaz); üyelik taze okunur
 * (cache yok). `last_seen_at` / `last_used_at` dokunması `touch()` ile tx dışında.
 */
export async function authenticate(
  deps: IdentityDeps,
  db: DbConnection,
  credential: Credential,
  now: Date,
): Promise<AuthenticateResult> {
  if (credential.bearer !== undefined) {
    const parsed = parseApiToken(credential.bearer);
    if (!parsed) return { state: null, clearCookie: false, touch: null };
    const secretHash = hashSecret(parsed.secret);
    const found = await db.tenant(
      parsed.tenantId,
      (tx) => deps.repo.apiTokens.findForAuth(tx, secretHash),
      { accessMode: 'read only' },
    );
    if (!found) return { state: null, clearCookie: false, touch: null };
    const { token, lookup } = found;
    if (token.revokedAt !== null || (token.expiresAt !== null && token.expiresAt <= now)) {
      return { state: null, clearCookie: false, touch: null };
    }
    const state: AuthState = {
      kind: 'api_token',
      tenantId: token.tenantId,
      tenantSlug: lookup.tenant.slug,
      tenantDeletedAt: lookup.tenant.deletedAt,
      tokenId: token.id,
      userId: token.userId,
      userKind: lookup.user.kind,
      scopes: token.scopes,
      membership: lookup.membership,
    };
    const needsTouch = shouldTouch(
      token.lastUsedAt ?? token.createdAt,
      now,
      deps.sessionPolicy.tokenTouchIntervalMs,
    );
    const threshold = new Date(now.getTime() - deps.sessionPolicy.tokenTouchIntervalMs);
    return {
      state,
      clearCookie: false,
      touch: needsTouch
        ? () =>
            db.tenant(token.tenantId, (tx) =>
              deps.repo.apiTokens.touch(tx, token.id, now, threshold),
            )
        : null,
    };
  }

  if (credential.cookie !== undefined) {
    const parsed = parseSessionCookie(credential.cookie);
    if (!parsed) return { state: null, clearCookie: true, touch: null };
    const secretHash = hashSecret(parsed.secret);
    const found = await db.tenant(
      parsed.tenantId,
      (tx) => deps.repo.sessions.findForAuth(tx, secretHash),
      { accessMode: 'read only' },
    );
    if (!found || !isSessionAlive(found.session, now, deps.sessionPolicy)) {
      return { state: null, clearCookie: true, touch: null };
    }
    const { session, lookup } = found;
    const state: AuthState = {
      kind: 'session',
      tenantId: session.tenantId,
      tenantSlug: lookup.tenant.slug,
      tenantDeletedAt: lookup.tenant.deletedAt,
      sessionId: session.id,
      userId: session.userId,
      userKind: lookup.user.kind,
      membership: lookup.membership,
    };
    const needsTouch = shouldTouch(session.lastSeenAt, now, deps.sessionPolicy.touchIntervalMs);
    const threshold = new Date(now.getTime() - deps.sessionPolicy.touchIntervalMs);
    return {
      state,
      clearCookie: false,
      touch: needsTouch
        ? () =>
            db.tenant(session.tenantId, (tx) =>
              deps.repo.sessions.touch(tx, session.id, now, threshold),
            )
        : null,
    };
  }

  return { state: null, clearCookie: false, touch: null };
}

export function actorOf(auth: AuthState): Actor {
  if (auth.kind === 'api_token') {
    return {
      userId: auth.userId,
      kind: auth.userKind === 'service' ? 'service' : 'api_token',
      tokenScopes: auth.scopes,
    };
  }
  return { userId: auth.userId, kind: auth.userKind === 'service' ? 'service' : 'user' };
}

/**
 * AuthState → RequestContext (`member` seviyesi): tenant silik → 403 TENANT_UNAVAILABLE; askıda →
 * 403 MEMBERSHIP_SUSPENDED; davetli (teorik) → 403 NOT_A_MEMBER.
 */
export function resolveContext(auth: AuthState, requestId: string): RequestContext {
  if (auth.tenantDeletedAt !== null) {
    throw new ForbiddenError('Tenant kullanılamıyor', {
      details: { reason: 'TENANT_UNAVAILABLE' },
    });
  }
  if (auth.membership.status === 'suspended') {
    throw new ForbiddenError('Üyelik askıya alınmış', {
      details: { reason: 'MEMBERSHIP_SUSPENDED' },
    });
  }
  if (auth.membership.status !== 'active') {
    throw new ForbiddenError('Aktif üyelik gerekir', { details: { reason: 'NOT_A_MEMBER' } });
  }
  return {
    tenantId: auth.tenantId,
    tenantSlug: auth.tenantSlug,
    requestId,
    actor: actorOf(auth),
    membership: { status: auth.membership.status, isTenantAdmin: auth.membership.isTenantAdmin },
  };
}
