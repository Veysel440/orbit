import { UnavailableError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  MASK_TRUNCATED,
  PARAM_KEYS,
  REDACT_CENSOR,
  loggerOptions,
  serializeError,
} from '../../src/index.js';
import { capture } from './capture.js';

/**
 * BL-01: `err` serializer'ı sürücü hatalarındaki bağlı değerleri (Drizzle `params`, postgres.js debug
 * `parameters`/`args`, ioredis `command.args`) ve `message`/`stack` içindeki `params: …` satırını maskeler;
 * `err` altındaki düz nesnelerde iç içe sırları (BL-04: `*.*.k` yolu kalkınca) tek geçişte maskeler.
 * Sınıflar gerçek kütüphanelerle birebir (drizzle-orm/errors.js `name` atamaz; postgres.js `PostgresError`).
 */

/** drizzle-orm/errors.js `DrizzleQueryError` ile birebir: `name` atanmaz ('Error' kalır), alanlar enumerable. */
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

/** postgres.js `PostgresError` şekli: SQLSTATE `code` + isteğe bağlı `detail` (satır değeri = PII). */
class PostgresError extends Error {
  code?: string;
  detail?: string;
}

const QUERY = 'select * from users where email = $1';
const EMAIL = 'alice@acme.test';
const HASH = 'hash-abc';
const TIMEOUT_MESSAGE = 'canceling statement due to statement timeout';

const timeoutCause = (): PostgresError =>
  Object.assign(new PostgresError(TIMEOUT_MESSAGE), { code: '57014' });

const drizzleTimeout = (): DrizzleQueryError =>
  new DrizzleQueryError(QUERY, [EMAIL, HASH], timeoutCause());

const errOf = (line: Record<string, unknown> | undefined): Record<string, unknown> =>
  line?.['err'] as Record<string, unknown>;

describe('PARAM_KEYS / serializeError exports (BL-01)', () => {
  it('PARAM_KEYS lists the driver parameter fields that carry bound values', () => {
    expect(PARAM_KEYS).toEqual(['params', 'parameters', 'args']);
  });

  it('serializeError is the very function installed as the `err` serializer', () => {
    expect(typeof serializeError).toBe('function');
    expect(loggerOptions({ level: 'info', name: 'api' }).serializers?.['err']).toBe(serializeError);
  });
});

describe('err serializer masks driver-bound values (BL-01)', () => {
  it('a) top-level Drizzle-like error: params censored, query kept, "params: …" line replaced in message and stack, cause message kept', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = drizzleTimeout();
    // Act
    log.warn({ err }, 'x');
    // Assert
    const out = errOf(lines()[0]);
    expect(out['params']).toBe(REDACT_CENSOR);
    expect(out['query']).toBe(QUERY);
    expect(String(out['message'])).toContain(`params: ${REDACT_CENSOR}`);
    expect(String(out['message'])).toContain(TIMEOUT_MESSAGE);
    expect(String(out['message'])).not.toContain(EMAIL);
    expect(String(out['message'])).not.toContain(HASH);
    expect(String(out['stack'])).not.toContain(EMAIL);
    expect(String(out['stack'])).not.toContain(HASH);
    expect(text()).not.toContain(EMAIL);
    expect(text()).not.toContain(HASH);
  });

  it('b) Drizzle error wrapped in UnavailableError (error-mapper 503 path): flattened message/stack keep the chain but not the values', () => {
    // Arrange
    const { log, lines } = capture();
    const mapped = new UnavailableError('TIMEOUT', { cause: drizzleTimeout() });
    // Act
    log.warn({ err: mapped }, 'Request timed out; retry');
    // Assert
    const out = errOf(lines()[0]);
    expect(String(out['message']).startsWith('Request timed out; retry: Failed query: ')).toBe(
      true,
    );
    expect(String(out['message'])).toContain(`params: ${REDACT_CENSOR}`);
    expect(String(out['message'])).not.toContain(EMAIL);
    expect(String(out['message'])).not.toContain(HASH);
    expect(String(out['stack'])).not.toContain(EMAIL);
    expect(String(out['stack'])).not.toContain(HASH);
  });

  it('c) unhandled 23505: neither the bound e-mail (params) nor the cause detail reaches the line', () => {
    // Arrange
    const { log, lines, text } = capture();
    const cause = Object.assign(
      new PostgresError('duplicate key value violates unique constraint'),
      {
        code: '23505',
        detail: `Key (email)=(${EMAIL}) already exists.`,
      },
    );
    const err = new DrizzleQueryError(QUERY, [EMAIL], cause);
    // Act
    log.error({ err, requestId: 'r1' }, 'unhandled error');
    // Assert
    expect(errOf(lines()[0])['params']).toBe(REDACT_CENSOR);
    expect(text()).not.toContain(EMAIL);
  });

  it('d) ioredis-like error: command.name kept, command.args censored', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = Object.assign(new Error('ERR wrong number of arguments'), {
      command: { name: 'evalsha', args: ['sha1', '1', 'orbit:rl:auth:203.0.113.5', 'secret-arg'] },
    });
    // Act
    log.warn({ err }, 'rate limit script failed');
    // Assert
    const command = errOf(lines()[0])['command'] as Record<string, unknown>;
    expect(command['name']).toBe('evalsha');
    expect(command['args']).toBe(REDACT_CENSOR);
    expect(text()).not.toContain('secret-arg');
    expect(text()).not.toContain('203.0.113.5');
  });

  it('e) postgres.js debug shape: enumerable parameters/args are both censored', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = Object.assign(new Error('query failed'), {
      parameters: ['v-param'],
      args: ['v-arg'],
    });
    // Act
    log.error({ err }, 'x');
    // Assert
    const out = errOf(lines()[0]);
    expect(out['parameters']).toBe(REDACT_CENSOR);
    expect(out['args']).toBe(REDACT_CENSOR);
    expect(text()).not.toMatch(/v-param|v-arg/);
  });

  it('f) AggregateError: nested aggregateErrors[i].params censored and inner message carries no values', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = new AggregateError([drizzleTimeout()], 'multi');
    // Act
    log.error({ err }, 'x');
    // Assert
    const inner = (errOf(lines()[0])['aggregateErrors'] as Array<Record<string, unknown>>)[0]!;
    expect(inner['params']).toBe(REDACT_CENSOR);
    expect(String(inner['message'])).not.toContain(EMAIL);
    expect(String(inner['message'])).not.toContain(HASH);
    expect(text()).not.toContain(EMAIL);
  });

  it('g) error-like value under another key (err.inner): params censored and its message carries no values', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = Object.assign(new Error('outer'), { inner: drizzleTimeout() });
    // Act
    log.error({ err }, 'x');
    // Assert
    const inner = errOf(lines()[0])['inner'] as Record<string, unknown>;
    expect(inner['params']).toBe(REDACT_CENSOR);
    expect(String(inner['message'])).not.toContain(EMAIL);
    expect(String(inner['message'])).not.toContain(HASH);
    expect(text()).not.toContain(EMAIL);
  });

  it('h) plain object under err (not an error): secret keys are censored at any depth', () => {
    // Arrange
    const { log, lines, text } = capture();
    // Act
    log.info({ err: { config: { token: 's3cret' } } }, 'two');
    log.info({ err: { a: { b: { c: { access_token: 'tok-deep' } } } } }, 'deep');
    // Assert
    const [two, deep] = lines();
    expect((errOf(two)['config'] as Record<string, unknown>)['token']).toBe(REDACT_CENSOR);
    const c = (
      (errOf(deep)['a'] as Record<string, unknown>)['b'] as Record<string, Record<string, unknown>>
    )['c']!;
    expect(c['access_token']).toBe(REDACT_CENSOR);
    expect(text()).not.toContain('s3cret');
    expect(text()).not.toContain('tok-deep');
  });

  it('i) oauth4webapi-like error with a plain-object cause: id_token and nested response.body.access_token censored, code kept', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = Object.assign(new Error('unexpected response'), {
      code: 'OAUTH_RESPONSE_IS_NOT_CONFORM',
      cause: {
        claims: { email: 'x@y.test' },
        id_token: 'eyJabc',
        response: { body: { access_token: 'tok-1' } },
      },
    });
    // Act
    log.warn({ err }, 'oidc code exchange failed');
    // Assert
    const out = errOf(lines()[0]);
    const cause = out['cause'] as Record<string, unknown>;
    expect(out['code']).toBe('OAUTH_RESPONSE_IS_NOT_CONFORM');
    expect(cause['id_token']).toBe(REDACT_CENSOR);
    expect((cause['response'] as { body: Record<string, unknown> }).body['access_token']).toBe(
      REDACT_CENSOR,
    );
    expect(text()).not.toContain('eyJabc');
    expect(text()).not.toContain('tok-1');
  });

  it('j) non-error err values pass through untouched', () => {
    // Arrange
    const { log, lines } = capture();
    // Act
    log.info({ err: 'plain string' }, 'a');
    log.info({ err: 42 }, 'b');
    // Assert
    const [a, b] = lines();
    expect(a?.['err']).toBe('plain string');
    expect(b?.['err']).toBe(42);
    expect(serializeError('plain string')).toBe('plain string');
    expect(serializeError(42)).toBe(42);
  });

  it('k) the original error objects are not mutated by logging', () => {
    // Arrange
    const { log } = capture();
    const drizzleErr = drizzleTimeout();
    const originalMessage = drizzleErr.message;
    const redisErr = Object.assign(new Error('ERR'), {
      command: { name: 'evalsha', args: ['sha1', 'secret-arg'] },
    });
    // Act
    log.error({ err: drizzleErr }, 'x');
    log.error({ err: redisErr }, 'y');
    serializeError(drizzleErr);
    // Assert
    expect(drizzleErr.params).toEqual([EMAIL, HASH]);
    expect(drizzleErr.message).toBe(originalMessage);
    expect(Array.isArray(redisErr.command.args)).toBe(true);
    expect(redisErr.command.args).toEqual(['sha1', 'secret-arg']);
  });

  it('l) a circular reference inside the error does not throw', () => {
    // Arrange
    const { log, lines } = capture();
    const e = Object.assign(new Error('loop'), { self: {} as { me?: unknown } });
    e.self.me = e.self;
    // Act + Assert
    expect(() => log.error({ err: e }, 'x')).not.toThrow();
    expect(() => serializeError(e)).not.toThrow();
    expect(lines()[0]?.['msg']).toBe('x');
    expect(errOf(lines()[0])['message']).toBe('loop');
  });

  it('n) nested PostgresError fields (detail / internal_query / where) are censored inside aggregateErrors and err.inner (review LOW-3)', () => {
    // Arrange
    const { log, lines, text } = capture();
    const pg = Object.assign(new PostgresError('duplicate key value violates unique constraint'), {
      code: '23505',
      detail: `Key (email)=(${EMAIL}) already exists.`,
      internal_query: `SELECT '${EMAIL}'`,
      where: 'SQL statement "x"',
    });
    const err = Object.assign(new AggregateError([pg], 'multi'), { inner: pg });
    // Act
    log.error({ err }, 'x');
    // Assert
    const out = errOf(lines()[0]);
    const aggregated = (out['aggregateErrors'] as Array<Record<string, unknown>>)[0]!;
    const inner = out['inner'] as Record<string, unknown>;
    for (const nested of [aggregated, inner]) {
      expect(nested['detail']).toBe(REDACT_CENSOR);
      expect(nested['internal_query']).toBe(REDACT_CENSOR);
      expect(nested['where']).toBe(REDACT_CENSOR);
      expect(nested['code']).toBe('23505');
    }
    expect(text()).not.toContain(EMAIL);
  });

  it('o) secret/param keys match case-insensitively in nested plain objects (Authorization, Set-Cookie, Params)', () => {
    // Arrange
    const { log, lines, text } = capture();
    const err = Object.assign(new Error('upstream failed'), {
      response: {
        headers: { Authorization: 'Bearer up-1', 'Set-Cookie': 'sid=up-2', 'X-Request-Id': 'r9' },
        Params: ['up-3'],
      },
    });
    // Act
    log.warn({ err }, 'x');
    // Assert
    const response = errOf(lines()[0])['response'] as {
      headers: Record<string, unknown>;
      Params: unknown;
    };
    expect(response.headers['Authorization']).toBe(REDACT_CENSOR);
    expect(response.headers['Set-Cookie']).toBe(REDACT_CENSOR);
    expect(response.headers['X-Request-Id']).toBe('r9');
    expect(response.Params).toBe(REDACT_CENSOR);
    expect(text()).not.toMatch(/up-1|up-2|up-3/);
  });

  it('p) a nested object with toJSON is masked through its toJSON output (pino writes toJSON, not enumerable fields)', () => {
    // Arrange
    const { log, lines, text } = capture();
    const widePrivate = {
      token: 'hidden-by-tojson',
      internalNotes: 'not-serialized',
      toJSON: () => ({ id: 'v1', access_token: 'tok-json' }),
    };
    const err = Object.assign(new Error('x'), { ctx: widePrivate });
    // Act
    log.warn({ err }, 'x');
    // Assert
    const ctx = errOf(lines()[0])['ctx'] as Record<string, unknown>;
    expect(ctx).toEqual({ id: 'v1', access_token: REDACT_CENSOR });
    expect(text()).not.toMatch(/hidden-by-tojson|not-serialized|tok-json/);
  });

  it('q) a huge error object tree is cut at the node budget (bounded work; review db-specialist)', () => {
    // Arrange — 3 000 yaprak nesne (> MASK_NODES_MAX 2 000), derinlik 2
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 3000; i += 1) wide[`k${i}`] = { v: i, token: `t${i}` };
    const err = Object.assign(new Error('wide'), { wide });
    // Act
    const started = performance.now();
    const out = serializeError(err) as Record<string, Record<string, unknown>>;
    const elapsedMs = performance.now() - started;
    // Assert
    const values = Object.values(out['wide']!);
    expect(values.some((v) => v === MASK_TRUNCATED)).toBe(true);
    expect(values.filter((v) => typeof v === 'object').length).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(out)).not.toMatch(/"token":"t\d+"/); // yürünen kısımda sır maskeli
    expect(elapsedMs).toBeLessThan(500); // bütçe: ölçüm ~0,1 µs/düğüm; assert yalnızca "patlamadı" seviyesinde
  });

  it('m) type (class name) and top-level `code` are preserved; `code` is never redacted', () => {
    // Arrange
    const { log, lines } = capture();
    // Act
    log.warn({ err: timeoutCause() }, 'pg');
    log.warn({ err: drizzleTimeout() }, 'drizzle');
    // Assert
    const [pg, drizzle] = lines();
    expect(errOf(pg)['type']).toBe('PostgresError');
    expect(errOf(pg)['code']).toBe('57014');
    expect(errOf(pg)['message']).toBe(TIMEOUT_MESSAGE);
    expect(errOf(drizzle)['type']).toBe('DrizzleQueryError');
  });
});
