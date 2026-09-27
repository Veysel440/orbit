import { Writable } from 'node:stream';

import { toAppError } from '@orbit/core';
import { createLogger } from '@orbit/logging';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

/** drizzle-orm/errors.js ile birebir (apps/api drizzle-orm'a doğrudan bağımlı değil): `name` atanmaz, alanlar enumerable. */
class DrizzleQueryError extends Error {
  query: string;
  params: unknown[];
  constructor(query: string, params: unknown[], cause?: unknown) {
    super(`Failed query: ${query}\nparams: ${params}`);
    this.query = query;
    this.params = params;
    this.cause = cause;
  }
}

/** postgres.js `PostgresError` şekli: SQLSTATE `code` + isteğe bağlı `detail`. */
class PostgresError extends Error {
  code?: string;
  detail?: string;
}

const SECRET_PARAM = 'hash-secret-value';
const EMAIL = 'alice@acme.test';

/**
 * ADR-0005 E4, Fastify entegrasyonu: `loggerInstance` verildiğinde Fastify kendi `req`/`res` serializer'larını
 * `@orbit/logging`'inkilerle DEĞİŞTİRİR (fastify/lib/logger-pino.js: prevLogger serializer'ları kazanır). Bu test
 * o davranışı kütüphane okumasına bırakmaz: gerçek istek logunda query kırpılır, çerez/Authorization hiç yazılmaz,
 * 5xx logunda Postgres `detail` (PII) sansürlenir.
 */
describe('request logging through the shared logger', () => {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  /** `mark` = test başındaki `chunks.length`: yalnızca bu testin isteğinden sonra yazılan çıktı (sıra bağımsızlığı). */
  const since = (mark: number): string => chunks.slice(mark).join('');
  const linesSince = (mark: number): Array<Record<string, unknown>> =>
    since(mark)
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    app = await buildApp({
      loggerInstance: createLogger({ level: 'info', name: 'api-test', destination }),
    });
    app.get('/pg-boom', async () => {
      throw Object.assign(new Error('duplicate key'), {
        code: '23505',
        detail: 'Key (lower(email))=(alice@acme.test) already exists.',
      });
    });
    // BL-01 sink 1: error-mapper:30-33 (57014 → 503 WARN, `err: error` ham)
    app.get('/drizzle-timeout', async () => {
      throw new DrizzleQueryError(
        'select 1 from sessions where secret_hash = $1',
        [SECRET_PARAM],
        Object.assign(new PostgresError('canceling statement due to statement timeout'), {
          code: '57014',
        }),
      );
    });
    // BL-01 sink 3: error-mapper:64 (unhandled 23505 → 500 ERROR)
    app.get('/drizzle-unique', async () => {
      throw new DrizzleQueryError(
        'insert into users (email) values ($1)',
        [EMAIL],
        Object.assign(new PostgresError('duplicate key value violates unique constraint'), {
          code: '23505',
          detail: `Key (email)=(${EMAIL}) already exists.`,
        }),
      );
    });
    // BL-01 sink 2 + BL-20: error-mapper:35-41 (`mapped.httpStatus >= 500`, `err: mapped`)
    // A5b · BL-190: SQLSTATE 40P01 → 42703 (40P01 artık 503 RETRY; bu test geçici OLMAYAN 500 yolunu kilitler)
    app.get('/app-internal', async () => {
      throw toAppError(
        new DrizzleQueryError(
          'update users set name = $1 where email = $2',
          ['Alice', EMAIL],
          Object.assign(new PostgresError('column "nme" does not exist'), { code: '42703' }),
        ),
      );
    });
    // A5b · BL-190 log kilidi: 40P01 → 503 RETRY WARN satırı (`err: error` ham Drizzle hatası)
    app.get('/drizzle-deadlock', async () => {
      throw new DrizzleQueryError(
        'update users set name = $1 where email = $2',
        ['Alice', EMAIL],
        Object.assign(new PostgresError('deadlock detected'), { code: '40P01' }),
      );
    });
  });
  afterAll(() => app.close());

  it('incoming request line: query redacted, no cookie/authorization headers, Fastify fields kept', async () => {
    const mark = chunks.length;
    await app.inject({
      method: 'GET',
      url: '/health?probe=1&token=abc',
      headers: { cookie: 'orbit_sid=secret-cookie', authorization: 'Bearer secret-bearer' },
    });
    const incoming = linesSince(mark).find((l) => l['msg'] === 'incoming request');
    expect(incoming).toBeDefined();
    const req = incoming!['req'] as Record<string, unknown>;
    expect(req['url']).toBe('/health?[Redacted]');
    expect(req['method']).toBe('GET');
    expect(req).not.toHaveProperty('headers');
    const text = since(mark);
    expect(text).not.toContain('secret-cookie');
    expect(text).not.toContain('secret-bearer');
    expect(text).not.toContain('token=abc');
    const completed = linesSince(mark).find((l) => l['msg'] === 'request completed');
    expect((completed!['res'] as { statusCode: number }).statusCode).toBe(200);
  });

  it('unhandled 5xx line: err.detail with row values is censored, SQLSTATE code kept', async () => {
    const mark = chunks.length;
    const res = await app.inject({ method: 'GET', url: '/pg-boom' });
    expect(res.statusCode).toBe(500);
    const errorLine = linesSince(mark).find((l) => l['msg'] === 'unhandled error');
    expect(errorLine).toBeDefined();
    const err = errorLine!['err'] as Record<string, unknown>;
    expect(err['code']).toBe('23505');
    expect(err['detail']).toBe('[Redacted]');
    expect(since(mark)).not.toContain('alice@acme.test');
  });

  it('BL-01: statement_timeout inside a Drizzle query → 503 + Retry-After, WARN line censors err.params and the bound secret appears nowhere', async () => {
    // Arrange
    const mark = chunks.length;
    // Act
    const res = await app.inject({ method: 'GET', url: '/drizzle-timeout' });
    // Assert — 503 sözleşmesi korunur
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json()).toMatchObject({
      error: { code: 'UNAVAILABLE', details: { reason: 'TIMEOUT' } },
    });
    // log satırı: error-mapper:30-33 WARN, `err: error` ham Drizzle hatası
    const line = linesSince(mark).find((l) => l['msg'] === 'Request timed out; retry');
    expect(line).toBeDefined();
    const err = line!['err'] as Record<string, unknown>;
    expect(err['params']).toBe('[Redacted]');
    expect(String(err['message'])).not.toContain(SECRET_PARAM);
    expect(since(mark)).not.toContain(SECRET_PARAM);
  });

  it('BL-01: unhandled 23505 inside a Drizzle query → 500, "unhandled error" line censors err.params and the bound e-mail appears nowhere', async () => {
    // Arrange
    const mark = chunks.length;
    // Act
    const res = await app.inject({ method: 'GET', url: '/drizzle-unique' });
    // Assert
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: { code: 'INTERNAL', message: 'Internal Server Error' },
    });
    const line = linesSince(mark).find((l) => l['msg'] === 'unhandled error');
    expect(line).toBeDefined();
    const err = line!['err'] as Record<string, unknown>;
    expect(err['params']).toBe('[Redacted]');
    expect(since(mark)).not.toContain(EMAIL);
  });

  it('BL-20: toAppError(drizzleErr) thrown from a route → 500 body is fixed and the ERROR line ("Internal error") keeps the cause chain but no bound values', async () => {
    // Arrange
    const mark = chunks.length;
    // Act
    const res = await app.inject({ method: 'GET', url: '/app-internal' });
    // Assert
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: { code: 'INTERNAL', message: 'Internal Server Error' },
    });
    const line = linesSince(mark).find((l) => l['msg'] === 'Internal error');
    expect(line).toBeDefined();
    const err = line!['err'] as Record<string, unknown>;
    // pino cause zincirini mesaja düzleştirir (`Internal error: Failed query: …`): sorgu metni ($1 yer tutucularıyla)
    // teşhis için kalır, bağlı değerler (`params: …`) ve SQLSTATE mesajı dışındaki hiçbir değer geçmez
    expect(String(err['message'])).toContain('params: [Redacted]');
    expect(String(err['message'])).not.toContain(EMAIL);
    expect(String(err['message'])).not.toContain('Alice');
    expect(String(err['stack'])).not.toContain(EMAIL);
    expect(since(mark)).not.toContain(EMAIL);
    expect(since(mark)).not.toContain('Alice');
  });

  it('BL-190: deadlock (40P01) inside a Drizzle query → 503 RETRY + Retry-After 1; the WARN line censors err.params and the bound e-mail appears nowhere', async () => {
    // Arrange
    const mark = chunks.length;
    // Act
    const res = await app.inject({ method: 'GET', url: '/drizzle-deadlock' });
    // Assert — 503 sözleşmesi
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json()).toMatchObject({
      error: { code: 'UNAVAILABLE', details: { reason: 'RETRY' } },
    });
    // log: error-mapper UnavailableError dalı — WARN (40), `code: UNAVAILABLE`, `err` ham hata (SQLSTATE teşhis için kalır)
    const line = linesSince(mark).find((l) => l['level'] === 40 && l['code'] === 'UNAVAILABLE');
    expect(line, since(mark)).toBeDefined();
    const err = line!['err'] as Record<string, unknown>;
    expect(err['params']).toBe('[Redacted]');
    expect(String(err['message'])).not.toContain(EMAIL);
    expect(String(err['message'])).not.toContain('Alice');
    expect(since(mark)).not.toContain(EMAIL);
    expect(since(mark)).not.toContain('Alice');
  });
});
