import { err, ok, uuidv7, type Result } from '@orbit/core';
import { IDENTITY_EVENTS } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import { encodeSessionCookie, generateSecret, hashSecret } from '../../domain/credentials.js';
import { activationPatch, loginGate } from '../../domain/membership.js';
import { decideLink, profileSyncFromClaims, type LoginClaims } from '../../domain/oidc-claims.js';
import { joinWebUrl } from '../../domain/return-to.js';
import { cookieMaxAgeSeconds, sessionExpiry, sessionsToEvict } from '../../domain/session.js';
import type { Tenant } from '../../domain/tenant.js';
import { displayNameFor, normalizeEmail, profileChanges, type User } from '../../domain/user.js';
import { eventFrom } from '../events.js';
import type { IdentityDeps, MemberWithUser, SessionRecord } from '../ports.js';
import { memberUpdatedPayload } from '../tenants.js';
import type { NormalizedLoginClaims } from './login-claims.js';
import type { LoginRejection, LoginSuccess } from './types.js';

export interface FinalizeLoginInput {
  tenant: Tenant;
  /** IdP claim'leri dış girdi: çağıran tx'ten önce `normalizeLoginClaims`'ten geçirir (BL-44, BL-158). */
  claims: NormalizedLoginClaims;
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
  const now = deps.clock.now();
  const { tenant, claims } = input;

  const reject = async (denial: LoginDenial) => {
    await deps.outbox.publish(
      tx,
      eventFrom(null, {
        aggregateType: 'tenant',
        aggregateId: tenant.id,
        eventType: IDENTITY_EVENTS.loginFailed,
        payload: { reason: denial.reason, email: denial.email ?? null, issuer: claims.issuer },
      }),
    );
    return err<LoginRejection>({ reason: denial.reason, message: denial.message });
  };

  // 1) Kimlik bağlantısı / kullanıcı (domain `decideLink`)
  const resolved = await resolveLoginUser(deps, tx, claims, now);
  if ('denial' in resolved) return reject(resolved.denial);
  const { user } = resolved;

  // 2) Üyelik kapısı (domain `loginGate`): üye değil / askıda → red; davetli → aktifleşir
  const member = await deps.repo.members.find(tx, user.id);
  const gate = loginGate(member?.status ?? null);
  if (gate.kind === 'reject') {
    return reject({ reason: gate.reason, message: GATE_MESSAGES[gate.reason], email: user.email });
  }
  if (gate.kind === 'activate' && member) await activateOnLogin(deps, tx, member, now);

  // 3–4) Eski çerezin oturumu `rotated`; canlı oturum sınırı `max_sessions` (domain `sessionsToEvict`)
  await closeSupersededSessions(deps, tx, user.id, input.existingSessionSecretHash ?? null, now);

  // 5) Yeni oturum
  const opened = await openSession(deps, tx, { ...input, userId: user.id }, now);
  return ok({
    tenantId: tenant.id,
    userId: user.id,
    sessionId: opened.session.id,
    sessionCookieValue: encodeSessionCookie({ tenantId: tenant.id, secret: opened.secret }),
    expiresAt: opened.session.expiresAt,
    cookieMaxAgeSeconds: cookieMaxAgeSeconds(opened.session.expiresAt, now),
    redirectUrl: joinWebUrl(deps.webUrl, input.returnTo),
  });
}

interface LoginDenial {
  reason: LoginRejection['reason'];
  message: string;
  email?: string | null;
}

const GATE_MESSAGES: Record<'NOT_A_MEMBER' | 'MEMBERSHIP_SUSPENDED', string> = {
  NOT_A_MEMBER: 'Bu tenantın üyesi değilsiniz',
  MEMBERSHIP_SUSPENDED: 'Üyeliğiniz askıya alınmış',
};

/** (issuer, subject) bağlantısı → kullanıcı; bağlantı yoksa doğrulanmış e-postayla bağla ya da yarat (plan §6.3). */
async function resolveLoginUser(
  deps: IdentityDeps,
  tx: TenantTx,
  claims: LoginClaims,
  now: Date,
): Promise<{ user: User } | { denial: LoginDenial }> {
  const { repo } = deps;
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
  const notFound = {
    reason: 'NOT_A_MEMBER',
    message: 'Kullanıcı bulunamadı',
    email: normalizedEmail,
  } as const;

  if (decision.kind === 'reject') {
    return {
      denial: {
        reason: 'EMAIL_NOT_VERIFIED',
        message: 'IdP e-posta adresini doğrulamadı',
        email: normalizedEmail,
      },
    };
  }
  if (decision.kind === 'linked') {
    const found = await repo.users.findById(tx, decision.userId);
    if (!found) return { denial: notFound };
    if (link) await repo.users.touchLink(tx, link.id, { email: normalizedEmail, lastLoginAt: now });
    const user = await syncProfileFromClaims(deps, tx, {
      user: found,
      claims,
      normalizedEmail,
      now,
      mode: 'sync',
    });
    return { user };
  }
  if (decision.kind === 'link_by_email') {
    if (!userByEmail) return { denial: notFound };
    await repo.users.insertLink(tx, newLink(userByEmail.id, claims, decision.email, now));
    // Davet placeholder'ının adı/avatarı ilk bağlantıda IdP claim'leriyle üzerine yazılır (plan K15)
    const user = await syncProfileFromClaims(deps, tx, {
      user: userByEmail,
      claims,
      normalizedEmail,
      now,
      mode: 'link',
    });
    return { user };
  }
  const user: User = {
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
  await repo.users.insertLink(tx, newLink(user.id, claims, decision.email, now));
  await deps.outbox.publish(
    tx,
    eventFrom(null, {
      aggregateType: 'user',
      aggregateId: user.id,
      eventType: IDENTITY_EVENTS.userCreated,
      payload: { userId: user.id, kind: user.kind, email: user.email, name: user.name },
    }),
  );
  return { user };
}

function newLink(userId: string, claims: LoginClaims, email: string, now: Date) {
  return {
    id: uuidv7(),
    userId,
    issuer: claims.issuer,
    subject: claims.subject,
    email,
    lastLoginAt: now,
    createdAt: now,
  };
}

/** Davetli → aktif (ilk login; `activationPatch` — `members.activate` ile aynı alanlar), aktör üyenin kendisi. */
async function activateOnLogin(
  deps: IdentityDeps,
  tx: TenantTx,
  member: MemberWithUser,
  now: Date,
): Promise<void> {
  const patch = activationPatch(now);
  await deps.repo.members.update(tx, member.userId, patch);
  await deps.outbox.publish(
    tx,
    eventFrom(
      { actor: { userId: member.userId, kind: 'user' }, requestId: null },
      {
        aggregateType: 'tenant_member',
        aggregateId: member.userId,
        eventType: IDENTITY_EVENTS.memberUpdated,
        payload: memberUpdatedPayload(member.userId, { ...member, ...patch }, member),
      },
    ),
  );
}

async function closeSupersededSessions(
  deps: IdentityDeps,
  tx: TenantTx,
  userId: string,
  existingSessionSecretHash: string | null,
  now: Date,
): Promise<void> {
  const { repo } = deps;
  if (existingSessionSecretHash) {
    const existing = await repo.sessions.findForAuth(tx, existingSessionSecretHash);
    if (existing && existing.session.revokedAt === null) {
      await repo.sessions.revoke(tx, existing.session.id, 'rotated', now);
      await publishSessionRevoked(deps, tx, existing.session, 'rotated');
    }
  }
  const unrevoked = await repo.sessions.listUnrevokedForUser(tx, userId, now);
  for (const stale of sessionsToEvict(unrevoked, now, deps.sessionPolicy)) {
    await repo.sessions.revoke(tx, stale.id, 'max_sessions', now);
    await publishSessionRevoked(deps, tx, stale, 'max_sessions');
  }
}

async function openSession(
  deps: IdentityDeps,
  tx: TenantTx,
  input: Pick<FinalizeLoginInput, 'tenant' | 'method' | 'ip' | 'userAgent'> & { userId: string },
  now: Date,
): Promise<{ session: SessionRecord; secret: string }> {
  const secret = generateSecret();
  const session: SessionRecord = {
    id: uuidv7(),
    tenantId: input.tenant.id,
    userId: input.userId,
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
  await deps.repo.sessions.insert(tx, session);
  await deps.outbox.publish(
    tx,
    eventFrom(
      { actor: { userId: input.userId, kind: 'user' }, requestId: null },
      {
        aggregateType: 'session',
        aggregateId: session.id,
        eventType: IDENTITY_EVENTS.sessionCreated,
        payload: {
          sessionId: session.id,
          userId: input.userId,
          method: input.method,
          ip: input.ip,
          userAgent: session.userAgent,
        },
      },
    ),
  );
  return { session, secret };
}

interface ProfileSyncInput {
  user: User;
  claims: LoginClaims;
  normalizedEmail: string | null;
  now: Date;
  /** `link`: ilk bağlantı — davet placeholder'ının adı claim'le ezilir (K15); `sync`: mevcut bağlantı, ad korunur. */
  mode: 'link' | 'sync';
}

/** IdP claim'leri → profil senkronu (kural domain `profileSyncFromClaims`; burada çakışma kontrolü + yazım + event). */
async function syncProfileFromClaims(
  deps: IdentityDeps,
  tx: TenantTx,
  { user, claims, normalizedEmail, now, mode }: ProfileSyncInput,
): Promise<User> {
  const sync = profileSyncFromClaims({
    user,
    claims,
    normalizedEmail,
    trustEmail: deps.oidcSettings.trustEmail,
    overwriteName: mode === 'link',
  });
  const patch: { name?: string; avatarUrl?: string | null; email?: string } = { ...sync.patch };
  if (sync.emailCandidate) {
    const conflict = await deps.repo.users.findByEmail(tx, sync.emailCandidate);
    if (conflict && conflict.id !== user.id) {
      deps.log.warn(
        { userId: user.id, conflictUserId: conflict.id },
        'oidc e-posta değişimi çakıştı; eski e-posta korundu',
      );
    } else {
      patch.email = sync.emailCandidate;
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
