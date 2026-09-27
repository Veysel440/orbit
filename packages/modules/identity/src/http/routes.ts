import { ForbiddenError, type Clock } from '@orbit/core';
import {
  CreateApiTokenInput,
  CreateServiceAccountInput,
  DevLoginInput,
  GroupInput,
  GroupMemberInput,
  InviteMemberInput,
  MembersListQuery,
  PageQuery,
  SetGroupMembersInput,
  StartLoginQuery,
  UpdateGroupInput,
  UpdateMemberInput,
  UpdateProfileInput,
  UpdateTenantInput,
  parseOrThrow,
  type DevLoginResponse,
  type RequestContext,
} from '@orbit/contracts';
import { tenantOfHandle, type DbConnection, type TenantTx } from '@orbit/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { actorOf } from '../application/auth/authenticate.js';
import type { AuthState } from '../application/auth/types.js';
import { commandCtx, type CommandCtx } from '../application/context.js';
import { cookieMaxAgeSeconds } from '../domain/session.js';
import { joinWebUrl } from '../domain/return-to.js';
import type { IdentityModule } from '../module.js';
import { requireAuth, requireCtx } from './auth-state.js';
import {
  clearFlowCookieOptions,
  clearSessionCookieOptions,
  flowCookieName,
  flowCookieOptions,
  sessionCookieName,
  sessionCookieOptions,
  type CookieSettings,
} from './cookies.js';

/** HTTP ayarları composition root'tan açıkça gelir; modülün `deps` torbasına uzanılmaz (BL-45). */
export interface IdentityRoutesOptions {
  db: DbConnection;
  identity: IdentityModule;
  cookies: CookieSettings;
  /** Çerez `Max-Age` hesabı; modüle verilen saatle aynı olmalı. */
  clock: Clock;
  /** OIDC callback sonrası yönlendirme tabanı (`WEB_URL`). */
  webUrl: string;
  /** `POST /auth/dev/login` yalnızca true iken kaydedilir; modül de ayrıca reddeder (çift kapı). */
  devLoginEnabled: boolean;
}

const IdParams = z.object({ id: z.uuid() }).strict();
const UserIdParams = z.object({ userId: z.uuid() }).strict();
const GroupMemberParams = z.object({ id: z.uuid(), userId: z.uuid() }).strict();
const AccountTokenParams = z.object({ userId: z.uuid(), id: z.uuid() }).strict();

const PUBLIC = { config: { auth: 'public' as const } };
const AUTHENTICATED = { config: { auth: 'authenticated' as const } };
/**
 * Rate limit grubu etiketleri (ADR-0006 §3) — yetki DEĞİL, yalnızca hız kovası; yetki denetimi application'da.
 * Tenant-admin yazma uçları `admin`, token üretimi `auth` (Redis kesintisinde fail-closed).
 */
const LIMIT_ADMIN = { config: { rateLimit: 'admin' as const } };
const LIMIT_AUTH = { config: { rateLimit: 'auth' as const } };

/** `authenticated` seviyesi için bağlam: askıdaki üye de (`/me`, logout, oturumlar). */
function lenientCtx(
  auth: AuthState,
  requestId: string,
  tx: TenantTx,
): CommandCtx & { auth: AuthState } {
  return {
    tx,
    tenantId: tenantOfHandle(tx, auth.tenantId),
    actor: actorOf(auth),
    membership: { status: auth.membership.status, isTenantAdmin: auth.membership.isTenantAdmin },
    requestId,
    auth,
  };
}

function requireSession(auth: AuthState): asserts auth is Extract<AuthState, { kind: 'session' }> {
  if (auth.kind !== 'session') {
    throw new ForbiddenError('Bu işlem oturum (çerez) gerektirir', {
      details: { reason: 'SESSION_REQUIRED' },
    });
  }
}

function queryOf(request: FastifyRequest): string {
  const index = request.url.indexOf('?');
  return index >= 0 ? request.url.slice(index) : '';
}

/**
 * identity HTTP uçları (plan §9.2). Aktör/tenant bağlamı apps/api plugin'lerinden (`request.auth`,
 * `request.ctx`); her `member` handler'ı kendi `db.tenant(ctx, …)` tx'ini açar.
 */
export async function registerIdentityRoutes(
  app: FastifyInstance,
  options: IdentityRoutesOptions,
): Promise<void> {
  const { db, identity, cookies, clock, webUrl, devLoginEnabled } = options;

  await app.register(async (scope) => {
    scope.addHook('onSend', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });

    const withCtx = <T>(
      request: FastifyRequest,
      fn: (ctx: CommandCtx, rc: RequestContext) => Promise<T>,
    ) => {
      const rc = requireCtx(request);
      return db.tenant(rc, (tx) => fn(commandCtx(rc, tx), rc));
    };

    const setSessionCookie = (reply: FastifyReply, value: string, expiresAt: Date) => {
      reply.setCookie(
        sessionCookieName(cookies),
        value,
        sessionCookieOptions(cookies, cookieMaxAgeSeconds(expiresAt, clock.now())),
      );
    };

    // ---------- auth ----------

    scope.get('/auth/oidc/start', PUBLIC, async (request, reply) => {
      const query = parseOrThrow(StartLoginQuery, request.query);
      const result = await identity.auth.startLogin(db, {
        tenantSlug: query.tenant,
        returnTo: query.returnTo,
      });
      reply.setCookie(
        flowCookieName(),
        result.flowCookieValue,
        flowCookieOptions(cookies, result.flowTtlSeconds),
      );
      return reply.redirect(result.redirectUrl, 302);
    });

    scope.get('/auth/oidc/callback', PUBLIC, async (request, reply) => {
      const result = await identity.auth.completeLogin(db, {
        flowCookieValue: request.cookies[flowCookieName()],
        callbackQuery: queryOf(request),
        ip: request.ip ?? null,
        userAgent: request.headers['user-agent'] ?? null,
        existingSessionCookie: request.cookies[sessionCookieName(cookies)],
      });
      reply.clearCookie(flowCookieName(), clearFlowCookieOptions(cookies));
      if (!result.ok) {
        request.log.info({ reason: result.error.reason }, 'login rejected');
        return reply.redirect(
          joinWebUrl(webUrl, `/login?error=${encodeURIComponent(result.error.reason)}`),
          302,
        );
      }
      setSessionCookie(reply, result.value.sessionCookieValue, result.value.expiresAt);
      return reply.redirect(joinWebUrl(webUrl, result.value.returnTo), 302);
    });

    if (devLoginEnabled) {
      scope.post('/auth/dev/login', PUBLIC, async (request, reply) => {
        const body = parseOrThrow(DevLoginInput, request.body);
        const result = await identity.auth.devLogin(db, {
          tenantSlug: body.tenant,
          email: body.email,
          name: body.name,
          ip: request.ip ?? null,
          userAgent: request.headers['user-agent'] ?? null,
          existingSessionCookie: request.cookies[sessionCookieName(cookies)],
        });
        if (!result.ok) {
          throw new ForbiddenError(result.error.message, {
            details: { reason: result.error.reason },
          });
        }
        setSessionCookie(reply, result.value.sessionCookieValue, result.value.expiresAt);
        const response: DevLoginResponse = {
          tenantId: result.value.tenantId,
          userId: result.value.userId,
          expiresAt: result.value.expiresAt.toISOString(),
          csrfToken: identity.auth.csrfTokenFor(result.value.sessionId),
        };
        return response;
      });
    }

    scope.post('/auth/logout', AUTHENTICATED, async (request, reply) => {
      const auth = requireAuth(request);
      requireSession(auth);
      await db.tenant(auth.tenantId, (tx) =>
        identity.auth.logout(lenientCtx(auth, String(request.id), tx), auth.sessionId),
      );
      reply.clearCookie(sessionCookieName(cookies), clearSessionCookieOptions(cookies));
      return reply.status(204).send();
    });

    // ---------- me ----------

    scope.get('/me', AUTHENTICATED, async (request) => {
      const auth = requireAuth(request);
      return db.tenant(auth.tenantId, (tx) =>
        identity.users.me(lenientCtx(auth, String(request.id), tx)),
      );
    });

    // profil ve oturum listesi yalnızca oturumla (K-06, plan §9.2): sızan token IP/UA okuyamaz, profil değiştiremez
    scope.patch('/me', async (request) => {
      requireSession(requireAuth(request));
      const body = parseOrThrow(UpdateProfileInput, request.body);
      return withCtx(request, (ctx) => identity.users.updateProfile(ctx, body));
    });

    scope.get('/me/sessions', AUTHENTICATED, async (request) => {
      const auth = requireAuth(request);
      requireSession(auth);
      return db.tenant(auth.tenantId, (tx) =>
        identity.auth.listMySessions(lenientCtx(auth, String(request.id), tx), auth.sessionId),
      );
    });

    scope.delete('/me/sessions', AUTHENTICATED, async (request, reply) => {
      const auth = requireAuth(request);
      requireSession(auth);
      await db.tenant(auth.tenantId, (tx) =>
        identity.auth.revokeOtherSessions(lenientCtx(auth, String(request.id), tx), auth.sessionId),
      );
      return reply.status(204).send();
    });

    scope.delete('/me/sessions/:id', AUTHENTICATED, async (request, reply) => {
      const auth = requireAuth(request);
      requireSession(auth);
      const { id } = parseOrThrow(IdParams, request.params);
      await db.tenant(auth.tenantId, (tx) =>
        identity.auth.revokeSession(lenientCtx(auth, String(request.id), tx), id),
      );
      if (id === auth.sessionId) {
        reply.clearCookie(sessionCookieName(cookies), clearSessionCookieOptions(cookies));
      }
      return reply.status(204).send();
    });

    scope.get('/me/api-tokens', async (request) =>
      withCtx(request, (ctx) => identity.apiTokens.list(ctx)),
    );

    // token üretimi yalnızca oturumla, gövdeden önce (K-06 genişletmesi, A4 BG-45): çalınan token kendini
    // kalıcılaştıramaz; application `assertNotTokenActor` ikinci kapı. GET/DELETE Bearer'a açık (karar)
    scope.post('/me/api-tokens', LIMIT_AUTH, async (request, reply) => {
      requireSession(requireAuth(request));
      const body = parseOrThrow(CreateApiTokenInput, request.body);
      const created = await withCtx(request, (ctx) => identity.apiTokens.create(ctx, body));
      return reply.status(201).send({ token: created.token, ...created.dto });
    });

    scope.delete('/me/api-tokens/:id', async (request, reply) => {
      const { id } = parseOrThrow(IdParams, request.params);
      await withCtx(request, (ctx) => identity.apiTokens.revoke(ctx, id));
      return reply.status(204).send();
    });

    // ---------- tenant ----------

    scope.get('/tenant', async (request) => withCtx(request, (ctx) => identity.tenants.get(ctx)));

    scope.patch('/tenant', LIMIT_ADMIN, async (request) => {
      const body = parseOrThrow(UpdateTenantInput, request.body);
      return withCtx(request, (ctx) => identity.tenants.update(ctx, body));
    });

    // ---------- members ----------

    scope.get('/members', async (request) => {
      const query = parseOrThrow(MembersListQuery, request.query);
      return withCtx(request, (ctx) => identity.members.list(ctx, query));
    });

    scope.post('/members/invite', LIMIT_ADMIN, async (request, reply) => {
      const body = parseOrThrow(InviteMemberInput, request.body);
      const member = await withCtx(request, (ctx) => identity.members.invite(ctx, body));
      return reply.status(201).send(member);
    });

    scope.get('/members/:userId', async (request) => {
      const { userId } = parseOrThrow(UserIdParams, request.params);
      return withCtx(request, (ctx) => identity.members.get(ctx, userId));
    });

    scope.patch('/members/:userId', LIMIT_ADMIN, async (request) => {
      const { userId } = parseOrThrow(UserIdParams, request.params);
      const body = parseOrThrow(UpdateMemberInput, request.body);
      return withCtx(request, (ctx) => identity.members.update(ctx, userId, body));
    });

    scope.delete('/members/:userId', LIMIT_ADMIN, async (request, reply) => {
      const { userId } = parseOrThrow(UserIdParams, request.params);
      await withCtx(request, (ctx) => identity.members.remove(ctx, userId));
      return reply.status(204).send();
    });

    // ---------- groups ----------

    scope.get('/groups', async (request) => {
      const query = parseOrThrow(PageQuery, request.query);
      return withCtx(request, (ctx) => identity.groups.list(ctx, query));
    });

    scope.post('/groups', LIMIT_ADMIN, async (request, reply) => {
      const body = parseOrThrow(GroupInput, request.body);
      const group = await withCtx(request, (ctx) => identity.groups.create(ctx, body));
      return reply.status(201).send(group);
    });

    scope.get('/groups/:id', async (request) => {
      const { id } = parseOrThrow(IdParams, request.params);
      return withCtx(request, (ctx) => identity.groups.get(ctx, id));
    });

    scope.patch('/groups/:id', LIMIT_ADMIN, async (request) => {
      const { id } = parseOrThrow(IdParams, request.params);
      const body = parseOrThrow(UpdateGroupInput, request.body);
      return withCtx(request, (ctx) => identity.groups.update(ctx, id, body));
    });

    scope.delete('/groups/:id', LIMIT_ADMIN, async (request, reply) => {
      const { id } = parseOrThrow(IdParams, request.params);
      await withCtx(request, (ctx) => identity.groups.delete(ctx, id));
      return reply.status(204).send();
    });

    scope.get('/groups/:id/members', async (request) => {
      const { id } = parseOrThrow(IdParams, request.params);
      const query = parseOrThrow(PageQuery, request.query);
      return withCtx(request, (ctx) => identity.groups.listMembers(ctx, id, query));
    });

    scope.put('/groups/:id/members', LIMIT_ADMIN, async (request) => {
      const { id } = parseOrThrow(IdParams, request.params);
      const body = parseOrThrow(SetGroupMembersInput, request.body);
      return withCtx(request, (ctx) => identity.groups.setMembers(ctx, id, body));
    });

    scope.post('/groups/:id/members', LIMIT_ADMIN, async (request, reply) => {
      const { id } = parseOrThrow(IdParams, request.params);
      const body = parseOrThrow(GroupMemberInput, request.body);
      await withCtx(request, (ctx) => identity.groups.addMember(ctx, id, body.userId));
      return reply.status(204).send();
    });

    scope.delete('/groups/:id/members/:userId', LIMIT_ADMIN, async (request, reply) => {
      const { id, userId } = parseOrThrow(GroupMemberParams, request.params);
      await withCtx(request, (ctx) => identity.groups.removeMember(ctx, id, userId));
      return reply.status(204).send();
    });

    // ---------- service accounts ----------

    scope.get('/service-accounts', async (request) => {
      const query = parseOrThrow(PageQuery, request.query);
      return withCtx(request, (ctx) => identity.serviceAccounts.list(ctx, query));
    });

    scope.post('/service-accounts', LIMIT_ADMIN, async (request, reply) => {
      const body = parseOrThrow(CreateServiceAccountInput, request.body);
      const account = await withCtx(request, (ctx) => identity.serviceAccounts.create(ctx, body));
      return reply.status(201).send(account);
    });

    scope.delete('/service-accounts/:userId', LIMIT_ADMIN, async (request, reply) => {
      const { userId } = parseOrThrow(UserIdParams, request.params);
      await withCtx(request, (ctx) => identity.serviceAccounts.remove(ctx, userId));
      return reply.status(204).send();
    });

    scope.get('/service-accounts/:userId/api-tokens', async (request) => {
      const { userId } = parseOrThrow(UserIdParams, request.params);
      return withCtx(request, (ctx) => identity.serviceAccounts.tokens.list(ctx, userId));
    });

    scope.post('/service-accounts/:userId/api-tokens', LIMIT_AUTH, async (request, reply) => {
      requireSession(requireAuth(request));
      const { userId } = parseOrThrow(UserIdParams, request.params);
      const body = parseOrThrow(CreateApiTokenInput, request.body);
      const created = await withCtx(request, (ctx) =>
        identity.serviceAccounts.tokens.create(ctx, userId, body),
      );
      return reply.status(201).send({ token: created.token, ...created.dto });
    });

    scope.delete(
      '/service-accounts/:userId/api-tokens/:id',
      LIMIT_ADMIN,
      async (request, reply) => {
        const { userId, id } = parseOrThrow(AccountTokenParams, request.params);
        await withCtx(request, (ctx) => identity.serviceAccounts.tokens.revoke(ctx, userId, id));
        return reply.status(204).send();
      },
    );
  });
}
