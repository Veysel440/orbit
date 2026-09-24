import { Writable } from 'node:stream';

import { silentLogger, uuidv7 } from '@orbit/core';
import {
  TEST_CSRF_KEY,
  createFakeOidcPort,
  createPlainFlowCookieCodec,
  createTestCursorCodec,
  createTestIdentity,
  type TestIdentity,
} from '@orbit/identity/testing';
import { createLogger } from '@orbit/logging';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { IDENTITY_JOBS, createIdentityJobHandlers } from '../../src/identity-jobs.js';
import { createProcessor } from '../../src/jobs.js';
import { createHarness, type Harness } from './harness.js';

/**
 * BL-186 — worker identity jobs wired exactly like `main.ts`: `createProcessor(createIdentityJobHandlers({ db }),
 * { log, clock })` where `log` is the REAL pino instance from `@orbit/logging` `createLogger` (unit tests use plain
 * object loggers and cannot see prototype-dependent behaviour). Seeding goes through identity's own commands and
 * repository with the `orbit_app` role (`db.tenant`, RLS on); `h.truth` (migrator) is only for verification/cleanup.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

interface LogLine {
  level: number;
  name: string;
  msg: string;
  tenantId?: string;
  count?: number;
}

/** Real pino → in-memory Writable; every emitted JSON line is kept for assertions. */
function createCapturedLogger(): { log: ReturnType<typeof createLogger>; lines: () => LogLine[] } {
  const raw: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      raw.push(chunk.toString());
      callback();
    },
  });
  const log = createLogger({ level: 'info', name: 'worker', destination: sink });
  return {
    log,
    lines: () =>
      raw
        .join('')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as LogLine),
  };
}

function purgeJob(): Job {
  // Only the fields the processor/handler read; a real BullMQ Job (Redis) is not needed here.
  return { id: 'purge-1', name: IDENTITY_JOBS.purgeSessions, data: {} } as unknown as Job;
}

describe('identity.purge-sessions job through the worker processor (real Postgres, real pino logger)', () => {
  let h: Harness;
  let seed: TestIdentity;
  let tenantId: string;
  let adminUserId: string;

  beforeAll(async () => {
    h = createHarness();
    seed = createTestIdentity({
      clock: h.clock,
      log: silentLogger,
      oidc: createFakeOidcPort(),
      flowCookie: createPlainFlowCookieCodec(() => h.clock.now()),
      cursors: createTestCursorCodec(),
      csrfKey: TEST_CSRF_KEY,
      oidcSettings: {
        redirectUri: 'http://localhost:4000/auth/oidc/callback',
        scopes: 'openid email profile',
        trustEmail: false,
      },
      webUrl: 'http://localhost:3000',
    });
    const slug = `wj${uuidv7().slice(-10)}`;
    const created = await seed.identity.tenants.create(h.db, {
      slug,
      name: `Worker jobs ${slug}`,
      admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
    });
    tenantId = created.tenant.id;
    adminUserId = created.adminUserId;
  });

  afterAll(async () => {
    // cleanup (migrator): sessions cascade from tenant_members; tenants/users have no cascade
    await h.truth`DELETE FROM tenant_members WHERE tenant_id = ${tenantId}`;
    await h.truth`DELETE FROM outbox_events WHERE tenant_id = ${tenantId}`;
    await h.truth`DELETE FROM tenants WHERE id = ${tenantId}`;
    await h.truth`DELETE FROM users WHERE id = ${adminUserId}`;
    await h.close();
  });

  it('purges a session expired more than 30 days ago, returns exact tenant/deleted counts and logs the per-tenant summary through the real pino logger', async () => {
    // Arrange
    const now = h.clock.now();
    const older = new Date(now.getTime() - 31 * DAY_MS);
    const sessionId = uuidv7();
    await h.db.tenant(tenantId, (tx) =>
      seed.repo.sessions.insert(tx, {
        id: sessionId,
        tenantId,
        userId: adminUserId,
        secretHash: `hash-${sessionId}`,
        method: 'dev',
        ip: null,
        userAgent: 'vitest',
        createdAt: older,
        lastSeenAt: older,
        expiresAt: older,
        revokedAt: null,
        revokeReason: null,
      }),
    );
    const cutoff = new Date(now.getTime() - 30 * DAY_MS).toISOString();
    const [expected] = await h.truth<{ tenants: number; deleted: number }[]>`
      SELECT
        (SELECT count(*)::int FROM tenants WHERE deleted_at IS NULL) AS tenants,
        (SELECT count(*)::int
           FROM sessions s JOIN tenants t ON t.id = s.tenant_id AND t.deleted_at IS NULL
          WHERE s.expires_at < ${cutoff}::timestamptz
             OR (s.revoked_at IS NOT NULL AND s.revoked_at < ${cutoff}::timestamptz)) AS deleted`;
    const captured = createCapturedLogger();
    const processor = createProcessor(createIdentityJobHandlers({ db: h.db }), {
      log: captured.log,
      clock: h.clock,
    });

    // Act
    const result = await processor(purgeJob());

    // Assert
    const [remaining] = await h.truth<{ n: number }[]>`
      SELECT count(*)::int AS n FROM sessions WHERE id = ${sessionId}`;
    const summary = captured
      .lines()
      .filter((line) => line.msg === 'purged sessions' && line.tenantId === tenantId)
      .map(({ level, name, msg, tenantId: t, count }) => ({
        level,
        name,
        msg,
        tenantId: t,
        count,
      }));
    expect(expected?.deleted).toBeGreaterThanOrEqual(1);
    expect(result).toEqual(expected);
    expect(remaining?.n).toBe(0);
    expect(summary).toEqual([
      { level: 30, name: 'worker', msg: 'purged sessions', tenantId, count: 1 },
    ]);
  });
});
