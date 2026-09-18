import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertSessionTimeouts,
  createDb,
  parseGucMs,
  type DbConnection,
} from '../../src/client.js';
import { resolveTestDbUrls } from './env.js';

/**
 * ADR-0005 E6: `createDb` zaman aşımları bağlantı açılışında GUC olarak iner (postgres.js `connection`),
 * havuzdaki her oturumda ve `db.tenant()` tx'lerinde geçerlidir. Sunucu varsayılanı 0 (sınırsız) olduğu
 * için burada gerçek Postgres ile doğrulanır; uygulama api 5 s / worker 30 s, boşta tx 10 s verir.
 */
describe('connection timeouts (statement_timeout / idle_in_transaction_session_timeout)', () => {
  const urls = resolveTestDbUrls();
  let db: DbConnection;
  let plain: DbConnection;

  beforeAll(() => {
    db = createDb({
      url: urls.app,
      max: 2,
      applicationName: 'orbit-db-int-timeouts',
      statementTimeoutMs: 1500,
      idleInTransactionTimeoutMs: 2500,
    });
    plain = createDb({ url: urls.app, max: 1, applicationName: 'orbit-db-int-plain' });
  });

  afterAll(async () => {
    await db.close();
    await plain.close();
  });

  it('SHOW reflects the configured GUCs on pooled sessions and inside tenant transactions; unset → server default', async () => {
    const [row] = await db.sql<{ statement_timeout: string; idle: string }[]>`
      SELECT current_setting('statement_timeout') AS statement_timeout,
             current_setting('idle_in_transaction_session_timeout') AS idle`;
    expect(row).toEqual({ statement_timeout: '1500ms', idle: '2500ms' });
    const inTx = await db.tenant('01920000-0000-7000-8000-000000000001', (tx) =>
      tx.execute(sql`SELECT current_setting('statement_timeout') AS statement_timeout`),
    );
    expect(JSON.stringify(inTx)).toContain('1500ms');
    const [defaults] = await plain.sql<{ statement_timeout: string }[]>`
      SELECT current_setting('statement_timeout') AS statement_timeout`;
    expect(defaults?.statement_timeout).toBe('0');
  });

  it('assertSessionTimeouts passes for the configured pool and rejects a mismatch (boot guard against poolers dropping startup GUCs)', async () => {
    await expect(
      assertSessionTimeouts(db.sql, { statementTimeoutMs: 1500, idleInTransactionTimeoutMs: 2500 }),
    ).resolves.toBeUndefined();
    await expect(
      assertSessionTimeouts(plain.sql, {
        statementTimeoutMs: 5000,
        idleInTransactionTimeoutMs: 10_000,
      }),
    ).rejects.toThrow(/zaman aşımları uygulanmadı/);
    expect(parseGucMs('1500ms')).toBe(1500);
    expect(parseGucMs('5s')).toBe(5000);
    expect(parseGucMs('2min')).toBe(120_000);
    expect(parseGucMs('0')).toBe(0);
    expect(parseGucMs('nope')).toBeNull();
  });

  it('a transaction idle longer than idle_in_transaction_session_timeout is terminated (25P03 / connection closed); the pool recovers', async () => {
    let code: string | undefined;
    try {
      await db.sql.begin(async (tx) => {
        await tx`SELECT 1`;
        await new Promise((resolve) => setTimeout(resolve, 3000)); // > 2500 ms boşta
        await tx`SELECT 2`;
      });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(['25P03', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED']).toContain(
      code,
    );
    const [ok] = await db.sql<{ ok: number }[]>`SELECT 1 AS ok`;
    expect(ok?.ok).toBe(1);
  }, 15_000);

  it('a statement longer than statement_timeout is cancelled with SQLSTATE 57014 (query_canceled); the pool keeps working', async () => {
    let code: string | undefined;
    try {
      await db.sql`SELECT pg_sleep(3)`;
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('57014');
    const [ok] = await db.sql<{ ok: number }[]>`SELECT 1 AS ok`;
    expect(ok?.ok).toBe(1);
  });
});
