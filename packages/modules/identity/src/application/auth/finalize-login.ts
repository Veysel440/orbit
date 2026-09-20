import { err, ok, uuidv7, type Result } from '@orbit/core';
import { IDENTITY_EVENTS, type TenantMemberUpdatedPayload } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import { encodeSessionCookie, generateSecret, hashSecret } from '../../domain/credentials.js';
import { decideLink, isEmailVerified, type LoginClaims } from '../../domain/oidc-claims.js';
import { isSessionAlive, sessionExpiry } from '../../domain/session.js';
import type { Tenant } from '../../domain/tenant.js';
import { displayNameFor, normalizeEmail, profileChanges, type User } from '../../domain/user.js';
import { eventFrom } from '../events.js';
import type { IdentityDeps, SessionRecord } from '../ports.js';
import { normalizeLoginClaims } from './login-claims.js';
import type { LoginRejection, LoginSuccess } from './types.js';

export interface FinalizeLoginInput {
  tenant: Tenant;
  claims: LoginClaims;
  method: 'oidc' | 'dev';
  ip: string | null;
  userAgent: string | null;
  /** Tarayıcıda zaten bir oturum çerezi vardı (aynı tenant): login onu `rotated` ile kapatır. */
  existingSessionSecretHash?: string | null;
  returnTo: string;
}

/**
 * OIDC ve dev-login'in ortak son adımı; tenant tx'i İÇİNDE çağrılır. Red de tx'i commit eder
 * (fırlatmaz) ki `auth.login_failed` outbox'ta kalsın. Plan §6.3 "OidcClaims → LinkDecision" + "Login sonucu".
 */
export async function finalizeLogin(
  deps: IdentityDeps,
  tx: TenantTx,
  input: FinalizeLoginInput,
): Promise<Result<LoginSuccess, LoginRejection>> {
  const { repo, clock } = deps;
  const now = clock.now();
  const { tenant } = input;
  // IdP claim'leri dış girdi: profil alanları sözleşmeye vurulur (BL-44), uymayan alan yok sayılır
  const claims = normalizeLoginClaims(input.claims);

  const reject = async (
    reason: LoginRejection['reason'],
    message: string,
    email?: string | null,
  ) => {
    await deps.outbox.publish(
      tx,
      eventFrom(null, {
        aggregateType: 'tenant',
        aggregateId: tenant.id,
        eventType: IDENTITY_EVENTS.loginFailed,
        payload: { reason, email: email ?? null, issuer: claims.issuer },
      }),
    );
    return err<LoginRejection>({ reason, message });
  };

  // 1) Kimlik bağlantısı / kullanıcı
  const link = await repo.users.findLink(tx, claims.issuer, claims.subject);
  const normalizedEmail = normalizeEmail(claims.email);
  const userByEmail =
    !link && normalizedEmail ? await repo.users.findByEmail(tx, normalizedEmail) : null;
  const decision = decideLink({
    claims,
    linkedUserId: link?.userId ?? null,
    userIdByEmail: userByEmail?.id ?? null,
    trustEmail: deps.oidcSettings.trustEmail,
  });
  if (decision.kind === 'reject') {
    return reject('EMAIL_NOT_VERIFIED', 'IdP e-posta adresini doğrulamadı', normalizedEmail);
  }

  let user: User;
  if (decision.kind === 'linked') {
    const found = await repo.users.findById(tx, decision.userId);
    if (!found) return reject('NOT_A_MEMBER', 'Kullanıcı bulunamadı', normalizedEmail);
    user = found;
    if (link) await repo.users.touchLink(tx, link.id, { email: normalizedEmail, lastLoginAt: now });
    user = await syncProfileFromClaims(deps, tx, user, claims, normalizedEmail, now);
  } else if (decision.kind === 'link_by_email') {
    const found = userByEmail;
    if (!found) return reject('NOT_A_MEMBER', 'Kullanıcı bulunamadı', normalizedEmail);
    user = found;
    await repo.users.insertLink(tx, {
      id: uuidv7(),
      userId: user.id,
      issuer: claims.issuer,
      subject: claims.subject,
      email: decision.email,
      lastLoginAt: now,
      createdAt: now,
    });
    // Davet placeholder'ının adı/avatarı ilk bağlantıda IdP claim'leriyle üzerine yazılır (plan K15)
    user = await syncProfileFromClaims(deps, tx, user, claims, normalizedEmail, now, true);
  } else {
    user = {
      id: uuidv7(),
      kind: 'user',
      email: decision.email,
      name: displayNameFor(claims.name, decision.email),
      avatarUrl: claims.avatarUrl,
      locale: null,
      timezone: null,
      createdAt: now,
      updatedAt: now,
    };
    await repo.users.insert(tx, user);
    await repo.users.insertLink(tx, {
      id: uuidv7(),
      userId: user.id,
      issuer: claims.issuer,
      subject: claims.subject,
      email: decision.email,
      lastLoginAt: now,
      createdAt: now,
    });
    await deps.outbox.publish(
      tx,
      eventFrom(null, {
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: IDENTITY_EVENTS.userCreated,
        payload: { userId: user.id, kind: user.kind, email: user.email, name: user.name },
      }),
    );
  }

  // 2) Üyelik
  const member = await repo.members.find(tx, user.id);
  if (!member) return reject('NOT_A_MEMBER', 'Bu tenantın üyesi değilsiniz', user.email);
  if (member.status === 'suspended') {
    return reject('MEMBERSHIP_SUSPENDED', 'Üyeliğiniz askıya alınmış', user.email);
  }
  if (member.status === 'invited') {
    const previous = { status: member.status, isTenantAdmin: member.isTenantAdmin };
    await repo.members.update(tx, user.id, { status: 'active', joinedAt: now, updatedAt: now });
    const payload: TenantMemberUpdatedPayload = {
      userId: user.id,
      status: 'active',
      isTenantAdmin: member.isTenantAdmin,
      previous,
    };
    await deps.outbox.publish(
      tx,
      eventFrom(
        { actor: { userId: user.id, kind: 'user' }, requestId: null },
        {
          aggregateType: 'tenant_member',
          aggregateId: user.id,
          eventType: IDENTITY_EVENTS.memberUpdated,
          payload,
        },
      ),
    );
  }

  // 3) Eski çerezin oturumu (aynı tarayıcı) → rotated
  if (input.existingSessionSecretHash) {
    const existing = await repo.sessions.findForAuth(tx, input.existingSessionSecretHash);
    if (existing && existing.session.revokedAt === null) {
      await repo.sessions.revoke(tx, existing.session.id, 'rotated', now);
      await publishSessionRevoked(deps, tx, existing.session, 'rotated');
    }
  }

  // 4) Canlı oturum sınırı (yumuşak): en eski canlılar `max_sessions` ile kapanır
  const unrevoked = await repo.sessions.listUnrevokedForUser(tx, user.id, now);
  const alive = unrevoked
    .filter((s) => isSessionAlive(s, now, deps.sessionPolicy))
    .sort((a, b) => a.lastSeenAt.getTime() - b.lastSeenAt.getTime());
  const overflow = alive.length - deps.sessionPolicy.maxPerUser + 1;
  for (const stale of alive.slice(0, Math.max(0, overflow))) {
    await repo.sessions.revoke(tx, stale.id, 'max_sessions', now);
    await publishSessionRevoked(deps, tx, stale, 'max_sessions');
  }

  // 5) Yeni oturum
  const secret = generateSecret();
  const session: SessionRecord = {
    id: uuidv7(),
    tenantId: tenant.id,
    userId: user.id,
    secretHash: hashSecret(secret),
    method: input.method,
    ip: input.ip,
    userAgent: input.userAgent?.slice(0, 512) ?? null,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: sessionExpiry(now, deps.sessionPolicy),
    revokedAt: null,
    revokeReason: null,
  };
  await repo.sessions.insert(tx, session);
  await deps.outbox.publish(
    tx,
    eventFrom(
      { actor: { userId: user.id, kind: 'user' }, requestId: null },
      {
        aggregateType: 'session',
        aggregateId: session.id,
        eventType: IDENTITY_EVENTS.sessionCreated,
        payload: {
          sessionId: session.id,
          userId: user.id,
          method: input.method,
          ip: input.ip,
          userAgent: session.userAgent,
        },
      },
    ),
  );

  return ok({
    tenantId: tenant.id,
    userId: user.id,
    sessionId: session.id,
    sessionCookieValue: encodeSessionCookie({ tenantId: tenant.id, secret }),
    expiresAt: session.expiresAt,
    returnTo: input.returnTo,
  });
}

/** IdP claim'leri → profil senkronu (ad/avatar; e-posta yalnızca doğrulanmış ve çakışmasızsa — K15). */
async function syncProfileFromClaims(
  deps: IdentityDeps,
  tx: TenantTx,
  user: User,
  claims: LoginClaims,
  normalizedEmail: string | null,
  now: Date,
  overwriteName = false,
): Promise<User> {
  // claims normalize edilmiş (NameSchema/AvatarUrlSchema; `normalizeLoginClaims`) — kırpma/temizleme burada yok
  const patch: { name?: string; avatarUrl?: string | null; email?: string } = {};
  if (claims.name && (overwriteName || user.name !== claims.name)) patch.name = claims.name;
  if (claims.avatarUrl && claims.avatarUrl !== user.avatarUrl) patch.avatarUrl = claims.avatarUrl;
  if (
    normalizedEmail &&
    user.kind === 'user' &&
    normalizedEmail !== user.email &&
    isEmailVerified(
      { email: normalizedEmail, emailVerified: claims.emailVerified },
      deps.oidcSettings.trustEmail,
    )
  ) {
    const conflict = await deps.repo.users.findByEmail(tx, normalizedEmail);
    if (conflict && conflict.id !== user.id) {
      deps.log.warn(
        { userId: user.id, conflictUserId: conflict.id },
        'oidc e-posta değişimi çakıştı; eski e-posta korundu',
      );
    } else {
      patch.email = normalizedEmail;
    }
  }
  const changes = profileChanges(user, patch);
  if (changes.length === 0 && patch.email === undefined) return user;
  const updated = await deps.repo.users.update(tx, user.id, { ...patch, updatedAt: now });
  if (!updated) return user;
  const allChanges = [
    ...changes,
    ...(patch.email !== undefined ? [{ field: 'email', from: user.email, to: patch.email }] : []),
  ];
  await deps.outbox.publish(
    tx,
    eventFrom(
      { actor: { userId: user.id, kind: 'user' }, requestId: null },
      {
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: IDENTITY_EVENTS.userUpdated,
        payload: { userId: user.id, changes: allChanges },
      },
    ),
  );
  return updated;
}

export async function publishSessionRevoked(
  deps: IdentityDeps,
  tx: TenantTx,
  session: Pick<SessionRecord, 'id' | 'userId'>,
  reason: string,
  actorUserId: string | null = null,
): Promise<void> {
  await deps.outbox.publish(
    tx,
    eventFrom(
      actorUserId ? { actor: { userId: actorUserId, kind: 'user' }, requestId: null } : null,
      {
        aggregateType: 'session',
        aggregateId: session.id,
        eventType: IDENTITY_EVENTS.sessionRevoked,
        payload: { sessionId: session.id, userId: session.userId, reason },
      },
    ),
  );
}
