import { Writable } from 'node:stream';

import { createLogger } from '@orbit/logging';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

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
  const lines = (): Array<Record<string, unknown>> =>
    chunks
      .join('')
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
  });
  afterAll(() => app.close());

  it('incoming request line: query redacted, no cookie/authorization headers, Fastify fields kept', async () => {
    await app.inject({
      method: 'GET',
      url: '/health?probe=1&token=abc',
      headers: { cookie: 'orbit_sid=secret-cookie', authorization: 'Bearer secret-bearer' },
    });
    const incoming = lines().find((l) => l['msg'] === 'incoming request');
    expect(incoming).toBeDefined();
    const req = incoming!['req'] as Record<string, unknown>;
    expect(req['url']).toBe('/health?[Redacted]');
    expect(req['method']).toBe('GET');
    expect(req).not.toHaveProperty('headers');
    const text = chunks.join('');
    expect(text).not.toContain('secret-cookie');
    expect(text).not.toContain('secret-bearer');
    expect(text).not.toContain('token=abc');
    const completed = lines().find((l) => l['msg'] === 'request completed');
    expect((completed!['res'] as { statusCode: number }).statusCode).toBe(200);
  });

  it('unhandled 5xx line: err.detail with row values is censored, SQLSTATE code kept', async () => {
    const res = await app.inject({ method: 'GET', url: '/pg-boom' });
    expect(res.statusCode).toBe(500);
    const errorLine = lines().find((l) => l['msg'] === 'unhandled error');
    expect(errorLine).toBeDefined();
    const err = errorLine!['err'] as Record<string, unknown>;
    expect(err['code']).toBe('23505');
    expect(err['detail']).toBe('[Redacted]');
    expect(chunks.join('')).not.toContain('alice@acme.test');
  });
});
