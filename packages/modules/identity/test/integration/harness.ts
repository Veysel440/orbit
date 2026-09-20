import { FixedClock, silentLogger, uuidv7 } from '@orbit/core';
import { createDb, type DbConnection } from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import postgres, { type Sql } from 'postgres';

import {
  createIdentity,
  createJweFlowCookieCodec,
  createOpenIdClientAdapter,
  type IdentityModule,
} from '../../src/index.js';
import {
  TEST_CSRF_KEY,
  createTestCursorCodec,
  startMockIdp,
  type MockIdp,
} from '../../src/testing/index.js';
import { IDENTITY_TEST_DB } from './global-setup.js';

export const REDIRECT_URI = 'http://localhost:4000/auth/oidc/callback';
export const WEB_URL = 'http://localhost:3000';

export interface Harness {
  db: DbConnection;
  /** BYPASSRLS — yalnızca "satır gerçekten var mı" doğrulaması. */
  truth: Sql;
  idp: MockIdp;
  identity: IdentityModule;
  clock: FixedClock;
  /** Benzersiz slug/e-posta uzayı (dosyalar sıralı ama tablolar global). */
  ns: string;
  createTenant(input?: {
    slug?: string;
    adminEmail?: string;
  }): Promise<{ tenantId: string; slug: string; adminUserId: string; adminEmail: string }>;
  outboxEvents(
    tenantId: string,
  ): Promise<Array<{ event_type: string; payload: unknown; aggregate_id: string }>>;
  close(): Promise<void>;
}

export async function createHarness(
  options: { trustEmail?: boolean; devLogin?: boolean } = {},
): Promise<Harness> {
  const urls = resolveTestDbUrls(IDENTITY_TEST_DB);
  const db = createDb({ url: urls.app, max: 8, applicationName: 'orbit-identity-int' });
  const truth = postgres(urls.migrator, { max: 2, onnotice: () => undefined });
  const idp = await startMockIdp();
  const clock = new FixedClock('2026-09-15T10:00:00.000Z');
  const ns = uuidv7().slice(-8);

  const identity = createIdentity({
    clock,
    log: silentLogger,
    oidc: createOpenIdClientAdapter({
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      allowInsecure: true,
      // FixedClock geçmişte; id_token iat/exp gerçek saatle imzalanır — tolerans yüksek tutulur
      clockToleranceSeconds: 60 * 60 * 24 * 365,
    }),
    flowCookie: createJweFlowCookieCodec('integration-test-secret-integration-test-secret'),
    cursors: createTestCursorCodec(),
    csrfKey: TEST_CSRF_KEY,
    oidcSettings: {
      redirectUri: REDIRECT_URI,
      scopes: 'openid email profile',
      trustEmail: options.trustEmail ?? false,
    },
    webUrl: WEB_URL,
    devLoginEnabled: options.devLogin ?? true,
  });

  return {
    db,
    truth,
    idp,
    identity,
    clock,
    ns,
    async createTenant(input = {}) {
      const slug = input.slug ?? `t${ns}${uuidv7().slice(-4)}`;
      const adminEmail = input.adminEmail ?? `admin-${slug}@example.test`;
      const result = await identity.tenants.create(db, {
        slug,
        name: `Tenant ${slug}`,
        admin: { email: adminEmail, name: 'Admin' },
      });
      return { tenantId: result.tenant.id, slug, adminUserId: result.adminUserId, adminEmail };
    },
    outboxEvents: (tenantId) =>
      truth<{ event_type: string; payload: unknown; aggregate_id: string }[]>`
        SELECT event_type, payload, aggregate_id FROM outbox_events WHERE tenant_id = ${tenantId} ORDER BY occurred_at, id`,
    close: async () => {
      await idp.close();
      await db.close();
      await truth.end({ timeout: 5 });
    },
  };
}

/**
 * Bir kullanıcıyı OIDC ile (mock IdP) tam yığından geçirir; callback query IdP'nin döndürdüğüdür.
 * `picture` id_token + userinfo'ya girer → gerçek `openid-client` adaptörü `avatarUrl` olarak taşır (BL-44).
 */
export async function oidcLogin(
  h: Harness,
  tenantSlug: string,
  user: { sub: string; email: string; email_verified?: boolean; name?: string; picture?: string },
  extras: { existingSessionCookie?: string; returnTo?: string } = {},
) {
  h.idp.setUser({ email_verified: true, ...user });
  const start = await h.identity.auth.startLogin(h.db, { tenantSlug, returnTo: extras.returnTo });
  const location = await h.idp.authorize(start.redirectUrl);
  return h.identity.auth.completeLogin(h.db, {
    flowCookieValue: start.flowCookieValue,
    callbackQuery: location.search,
    ip: '127.0.0.1',
    userAgent: 'vitest',
    existingSessionCookie: extras.existingSessionCookie,
  });
}

export function pgCode(error: unknown): string | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}
