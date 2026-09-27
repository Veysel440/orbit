import { uuidv7 } from '@orbit/core';
import { createDb, type DbConnection, drizzleTx } from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { API_TEST_DB } from './global-setup.js';

/**
 * A5b · BL-190 — gerçek Postgres deadlock'u (SQLSTATE 40P01) api'nin `orbit_app` havuzundan HTTP'ye: 503 `UNAVAILABLE`
 * `RETRY` + `Retry-After: 1`, gövdede SQL/sürücü metni yok; havuz sonra sağlıklı (hardening.test.ts E6 kalıbı).
 *
 * Döngü: iki `db.tenant` tx'i, tx-kapsamlı advisory kilitler (tablo/tenant verisine dokunmaz):
 *   test oturumu K2'yi alır → api route'u K1'i alır ve K2'de BEKLER → test oturumu K1'i ister (döngü).
 * Kurban: `deadlock_timeout`'u (varsayılan 1 s; SUSET — orbit_app değiştiremez) İLK dolan, yani önce beklemeye giren
 * api backend'i dedektörü koşturur ve kendini iptal eder. Bu yüzden test oturumu, api'nin K2'de beklediğini
 * `pg_locks`'ta gördükten SONRA K1'i ister (api'nin 1 s'lik kontrolünden çok önce). Kurban seçimi PG dokümanına göre
 * garanti DEĞİL ("hangi tx'in iptal edileceği öngörülemez, buna güvenilmemeli"); pratikteki davranışa dayanır. Pay
 * ≈ 1 s: test oturumu K1'i api beklemeye girdikten sonraki `deadlock_timeout` içinde istemezse api'nin tek kontrolü
 * döngü görmez, dedektörü test oturumu koşturur ve kurban o olur (test kırmızı, 503 yerine 200). Kilit anahtarları
 * koşuya özgü (uuidv7'den) → paralel koşularla çakışmaz.
 */

const urls = resolveTestDbUrls(API_TEST_DB);
/** api havuzu boyutu — sağlık kontrolü bu kadar paralel istek atar. */
const API_POOL_MAX = 2;

describe('BL-190: a real Postgres deadlock (40P01) surfaces as 503 RETRY (real Postgres)', () => {
  const tenantId = uuidv7();
  // int4 advisory anahtar alanı: koşuya özgü sınıf + 1/2 nesne
  const lockClass = Number.parseInt(uuidv7().replace(/-/g, '').slice(-7), 16);
  let api: DbConnection;
  let other: DbConnection;
  let app: FastifyInstance;
  let apiHoldsK1!: () => void;
  /** Route'tan yükselen ham hatalar (onError): 503/500'ün gerçekten 40P01'den geldiğinin kanıtı. */
  const raised: unknown[] = [];

  /** Hata zincirindeki SQLSTATE (5 karakter); AppError kodları atlanır. */
  const sqlState = (error: unknown): string | null => {
    for (let e: unknown = error; e instanceof Error; e = e.cause) {
      const code = (e as { code?: unknown }).code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    }
    return null;
  };

  beforeAll(async () => {
    api = createDb({
      url: urls.app,
      max: API_POOL_MAX,
      applicationName: 'orbit-api-int-deadlock',
      statementTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10_000,
    });
    other = createDb({
      url: urls.app,
      max: 2,
      applicationName: 'orbit-api-int-deadlock-peer',
      statementTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10_000,
    });
    app = await buildApp({ logger: false });
    app.addHook('onError', async (_request, _reply, error) => {
      raised.push(error);
    });
    // yalnızca test: K1 → (sinyal) → K2
    app.get('/__test/deadlock', { config: { auth: 'public', rateLimit: false } }, async () => {
      await api.tenant(tenantId, async (tx) => {
        await drizzleTx(tx).execute(`select pg_advisory_xact_lock(${lockClass}, 1)`);
        apiHoldsK1();
        await drizzleTx(tx).execute(`select pg_advisory_xact_lock(${lockClass}, 2)`);
      });
      return { ok: true };
    });
    app.get('/__test/fast', { config: { auth: 'public', rateLimit: false } }, async () => {
      await api.tenant(tenantId, (tx) => drizzleTx(tx).execute('select 1'));
      return { ok: true };
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([api.close(), other.close()]);
  });

  /** `pg_locks`: api backend'i K2 advisory kilidini BEKLİYOR mu (granted = false). */
  const apiWaitsOnK2 = async (): Promise<boolean> => {
    const rows = await other.sql<Array<{ waiting: number }>>`
      select count(*)::int as waiting from pg_locks
      where locktype = 'advisory' and classid = ${lockClass} and objid = 2 and objsubid = 2 and not granted`;
    return (rows[0]?.waiting ?? 0) > 0;
  };

  const until = async (condition: () => Promise<boolean>, timeoutMs: number): Promise<void> => {
    const deadline = performance.now() + timeoutMs;
    while (!(await condition())) {
      if (performance.now() > deadline) throw new Error(`until: ${timeoutMs} ms içinde olmadı`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('the api transaction chosen as deadlock victim answers 503 UNAVAILABLE RETRY with Retry-After 1 and no SQL/driver text; the peer commits and the pool stays healthy', async () => {
    // Arrange — test oturumu K2'yi tutar
    const apiHoldsK1Promise = new Promise<void>((resolve) => {
      apiHoldsK1 = resolve;
    });
    const raisedBefore = raised.length;
    let peerHoldsK2!: () => void;
    const peerHoldsK2Promise = new Promise<void>((resolve) => {
      peerHoldsK2 = resolve;
    });
    let releasePeer!: () => void;
    const peerMayLockK1 = new Promise<void>((resolve) => {
      releasePeer = resolve;
    });
    // red hemen yakalanır: Act yarıda patlasa da (koşul görülmedi) yakalanmamış red kalmaz
    const peer = other
      .tenant(tenantId, async (tx) => {
        await drizzleTx(tx).execute(`select pg_advisory_xact_lock(${lockClass}, 2)`);
        peerHoldsK2();
        await peerMayLockK1;
        await drizzleTx(tx).execute(`select pg_advisory_xact_lock(${lockClass}, 1)`);
        return 'peer-committed';
      })
      .catch((e: unknown) => e);
    await peerHoldsK2Promise;

    // Act — api K1'i alır, K2'de bekler; sonra test oturumu K1'i ister → döngü
    const started = performance.now();
    const response = app.inject({ method: 'GET', url: '/__test/deadlock' });
    let res!: Awaited<typeof response>;
    let peerOutcome: unknown;
    try {
      await apiHoldsK1Promise;
      await until(apiWaitsOnK2, 2_000);
      releasePeer();
      [res, peerOutcome] = await Promise.all([response, peer]);
    } finally {
      // koşul 2 s'de görülmezse de peer K1'e ilerler (asılı tx / bağlantı kalmaz); ikisi de yerleşmeden çıkılmaz
      releasePeer();
      await Promise.allSettled([response, peer]);
    }
    const elapsedMs = Math.round(performance.now() - started);
    const apiErrors = raised.slice(raisedBefore);

    // Assert — gerçek deadlock oldu ve kurban api tx'i (kanıt: onError'daki ham hatanın SQLSTATE'i); karşı taraf commit'ledi
    const summary = `${elapsedMs} ms · api SQLSTATE ${apiErrors.map(sqlState).join(',')} · ${res.body}`;
    expect(apiErrors.map(sqlState), summary).toEqual(['40P01']);
    expect(peerOutcome, summary).toBe('peer-committed');
    // 503 RETRY sözleşmesi
    expect(res.statusCode, summary).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json()).toEqual({
      error: {
        code: 'UNAVAILABLE',
        message: expect.any(String),
        details: { reason: 'RETRY' },
        requestId: res.headers['x-request-id'],
      },
    });
    expect(res.body).not.toMatch(
      /pg_advisory_xact_lock|deadlock detected|40P01|Failed query|select/i,
    );

    // havuz sağlıklı: aynı api havuzunun TÜM bağlantıları (max = 2) paralel yeni tx açar — kurban bağlantı dahil
    const fast = await Promise.all(
      Array.from({ length: API_POOL_MAX }, () =>
        app.inject({ method: 'GET', url: '/__test/fast' }),
      ),
    );
    expect(fast.map((r) => r.statusCode)).toEqual(Array.from({ length: API_POOL_MAX }, () => 200));
  }, 15_000);
});
