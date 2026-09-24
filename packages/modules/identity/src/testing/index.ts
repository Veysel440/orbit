/**
 * @orbit/identity/testing — test yardımcıları. YALNIZCA test dosyalarından import edilir.
 *  - in-memory repository/db/outbox (unit)
 *  - fake OidcPort + şifrelemesiz flow çerezi (unit)
 *  - in-process mock IdP (integration; gerçek openid-client adaptörüyle)
 *  - createTestIdentity: modülü verilen (ya da üretim) adaptörlerle kurar; repo/outbox'ı AÇIK alanlarla döner
 *    (BL-45 — testler `deps` torbasına uzanmaz; çalışma anı ayarı kurulum seçeneğidir)
 *  - issueTestSession: oturum satırını doğrudan yazar, çerez değeri döner (e2e/integration; HTTP yüzeyi yok)
 */
import { createCursorCodec, uuidv7, type CursorCodec } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import { encodeSessionCookie, generateSecret, hashSecret } from '../domain/credentials.js';
import { sessionExpiry } from '../domain/session.js';
import type { TestIdentity } from './factory.js';

/** Sabit cursor anahtarı (ADR-0007): testler cursor üretip kurcalayabilsin; `createTestCursorCodec()` ile aynı. */
export const TEST_CURSOR_KEY: Uint8Array = new Uint8Array(32).fill(7);
export function createTestCursorCodec(): CursorCodec {
  return createCursorCodec(TEST_CURSOR_KEY);
}
/** Sabit CSRF anahtarı (ADR-0005 E1): testler oturum token'ını üretip yanlış oturumla karşılaştırabilsin. */
export const TEST_CSRF_KEY: Uint8Array = new Uint8Array(32).fill(11);
/** Liste kataloğu (cursor `s` + arity) — yalnızca testlerin "yabancı cursor" üretmesi için; üretimde identity içi. */
export { LIST_SORTS, type ListSort, type ListSpec } from '../application/pagination.js';

export {
  createInMemoryDb,
  createInMemoryIdentityRepository,
  createInMemoryStore,
  fakeTx,
  noopExecutor,
  randomHex,
  type InMemoryIdentityStore,
} from './in-memory.js';
// outbox fake'i tek kopya (BL-02): @orbit/db/testing; burada kolaylık yeniden dışa açımı
export { createInMemoryOutbox, type InMemoryOutbox } from '@orbit/db/testing';
export { createFakeOidcPort, createPlainFlowCookieCodec, type FakeOidcPort } from './fake-oidc.js';
export { startMockIdp, type MockIdp, type MockIdpUser } from './mock-idp.js';

export type { IdentityRepository } from '../application/ports.js';
export {
  createTestIdentity,
  type CreateTestIdentityOptions,
  type TestIdentity,
} from './factory.js';
export interface IssueTestSessionInput {
  tenantId: string;
  userId: string;
  method?: 'oidc' | 'dev';
}

/** Oturum satırı + çerez değeri (`<tenantId>.<secret>`); üyelik satırı var olmalı (FK). */
export async function issueTestSession(
  deps: Pick<TestIdentity, 'repo' | 'clock' | 'sessionPolicy'>,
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
