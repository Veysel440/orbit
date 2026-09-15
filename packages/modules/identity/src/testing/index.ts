/**
 * @orbit/identity/testing — test yardımcıları. YALNIZCA test dosyalarından import edilir.
 *  - in-memory repository/db/outbox (unit)
 *  - fake OidcPort + şifrelemesiz flow çerezi (unit)
 *  - in-process mock IdP (integration; gerçek openid-client adaptörüyle)
 *  - issueTestSession: oturum satırını doğrudan yazar, çerez değeri döner (e2e/integration; HTTP yüzeyi yok)
 */
import { uuidv7 } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import type { IdentityDeps } from '../application/ports.js';
import { encodeSessionCookie, generateSecret, hashSecret } from '../domain/credentials.js';
import { sessionExpiry } from '../domain/session.js';

export {
  createInMemoryDb,
  createInMemoryIdentityRepository,
  createInMemoryOutbox,
  createInMemoryStore,
  fakeTx,
  noopExecutor,
  randomHex,
  type InMemoryIdentityStore,
  type InMemoryOutbox,
} from './in-memory.js';
export { createFakeOidcPort, createPlainFlowCookieCodec, type FakeOidcPort } from './fake-oidc.js';
export { startMockIdp, type MockIdp, type MockIdpUser } from './mock-idp.js';

export interface IssueTestSessionInput {
  tenantId: string;
  userId: string;
  method?: 'oidc' | 'dev';
}

/** Oturum satırı + çerez değeri (`<tenantId>.<secret>`); üyelik satırı var olmalı (FK). */
export async function issueTestSession(
  deps: Pick<IdentityDeps, 'repo' | 'clock' | 'sessionPolicy'>,
  db: DbConnection,
  input: IssueTestSessionInput,
): Promise<{ sessionId: string; cookieValue: string }> {
  const now = deps.clock.now();
  const secret = generateSecret();
  const sessionId = uuidv7();
  await db.tenant(input.tenantId, (tx) =>
    deps.repo.sessions.insert(tx, {
      id: sessionId,
      tenantId: input.tenantId,
      userId: input.userId,
      secretHash: hashSecret(secret),
      method: input.method ?? 'dev',
      ip: null,
      userAgent: 'test-harness',
      createdAt: now,
      lastSeenAt: now,
      expiresAt: sessionExpiry(now, deps.sessionPolicy),
      revokedAt: null,
      revokeReason: null,
    }),
  );
  return { sessionId, cookieValue: encodeSessionCookie({ tenantId: input.tenantId, secret }) };
}
