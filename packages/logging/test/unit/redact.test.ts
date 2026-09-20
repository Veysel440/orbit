import { describe, expect, it } from 'vitest';

import {
  REDACT_CENSOR,
  REDACT_PATHS,
  SECRET_KEYS,
  loggerOptions,
  sanitizeUrl,
  serializeRequest,
} from '../../src/index.js';
import { capture } from './capture.js';

/** Başlık anahtarları: `*.headers["<k>"]` yolu ile 2 seviye (ör. `upstream.headers.cookie`) korunur (BL-04). */
const HEADER_KEYS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
];

/** pino/@pinojs/redact yol biçimi: tireli anahtar köşeli parantezle yazılır (`["x-csrf-token"]`, `*["x-csrf-token"]`). */
const topPath = (key: string): string => (key.includes('-') ? `["${key}"]` : key);
const oneLevelPath = (key: string): string => (key.includes('-') ? `*["${key}"]` : `*.${key}`);

describe('@orbit/logging redaction (ADR-0005 E4)', () => {
  it.each(SECRET_KEYS)('%s is censored at the top level, one and two levels deep', (key) => {
    const { log, lines } = capture();
    log.info({ [key]: 's3cret' }, 'top');
    log.info({ payload: { [key]: 's3cret' } }, 'one');
    log.info({ err: { config: { [key]: 's3cret' } } }, 'two');
    const [top, one, two] = lines();
    expect(top?.[key]).toBe(REDACT_CENSOR);
    expect((one?.['payload'] as Record<string, unknown>)[key]).toBe(REDACT_CENSOR);
    expect(
      ((two?.['err'] as Record<string, unknown>)['config'] as Record<string, unknown>)[key],
    ).toBe(REDACT_CENSOR);
    expect(JSON.stringify(lines())).not.toContain('s3cret');
  });

  it('req/res serializers never emit headers (Fastify request objects); raw header objects under other keys are censored', () => {
    const { log, lines } = capture();
    log.info(
      {
        req: {
          method: 'POST',
          url: '/groups',
          headers: { authorization: 'Bearer x', cookie: 'orbit_sid=y', 'x-request-id': 'r1' },
        },
        res: { statusCode: 201, headers: { 'set-cookie': 'orbit_sid=z' } },
        upstream: { headers: { authorization: 'Bearer x', cookie: 'c', 'x-request-id': 'r1' } },
      },
      'headers',
    );
    const line = lines()[0]!;
    expect(line['req']).toEqual({ method: 'POST', url: '/groups' }); // headers hiç yazılmaz
    expect(line['res']).toEqual({ statusCode: 201 });
    const upstream = (line['upstream'] as { headers: Record<string, string> }).headers;
    expect(upstream['authorization']).toBe(REDACT_CENSOR);
    expect(upstream['cookie']).toBe(REDACT_CENSOR);
    expect(upstream['x-request-id']).toBe('r1');
    expect(JSON.stringify(line)).not.toMatch(/Bearer x|orbit_sid=/);
  });

  it('raw header objects under other keys: proxy-authorization / set-cookie / x-csrf-token are censored two levels deep (*.headers[k])', () => {
    // Arrange
    const { log, lines, text } = capture();
    // Act
    log.info(
      {
        upstream: {
          headers: {
            'proxy-authorization': 'Basic proxy-cred',
            'set-cookie': 'orbit_sid=set-cookie-value; Path=/',
            'x-csrf-token': 'csrf-header-value',
            'x-request-id': 'r2',
          },
        },
      },
      'headers',
    );
    // Assert
    const upstream = (lines()[0]!['upstream'] as { headers: Record<string, string> }).headers;
    expect(upstream['proxy-authorization']).toBe(REDACT_CENSOR);
    expect(upstream['set-cookie']).toBe(REDACT_CENSOR);
    expect(upstream['x-csrf-token']).toBe(REDACT_CENSOR);
    expect(upstream['x-request-id']).toBe('r2');
    expect(text()).not.toMatch(/proxy-cred|set-cookie-value|csrf-header-value/);
  });

  it('BL-21: SECRET_KEYS also lists the header/identifier names found in the audit (proxy-authorization, set-cookie, x-csrf-token, sessionSecret, rawToken, apiToken, apiKey) next to the E4 list', () => {
    expect(SECRET_KEYS).toEqual(
      expect.arrayContaining([
        // mevcut E4 + OAuth/OIDC listesi korunur
        'authorization',
        'cookie',
        'token',
        'secret',
        'password',
        'accessToken',
        'refreshToken',
        'idToken',
        'client_secret',
        'clientSecret',
        'csrfToken',
        'access_token',
        'refresh_token',
        'id_token',
        'code_verifier',
        'codeVerifier',
        // BL-21 eklemeleri
        'proxy-authorization',
        'set-cookie',
        'x-csrf-token',
        'sessionSecret',
        'rawToken',
        'apiToken',
        'apiKey',
      ]),
    );
    expect(new Set(SECRET_KEYS).size).toBe(SECRET_KEYS.length); // tekrar yok
  });

  it('BL-04: REDACT_PATHS has no `*.*.` wildcard (per-line object walk); every secret key has a top-level and a one-level `*.` path (hyphenated keys in brackets)', () => {
    expect(REDACT_PATHS.some((p) => p.startsWith('*.*.'))).toBe(false);
    for (const key of SECRET_KEYS) {
      expect(REDACT_PATHS).toContain(topPath(key));
      expect(REDACT_PATHS).toContain(oneLevelPath(key));
    }
    expect(REDACT_PATHS).not.toContain('*.code');
  });

  it('BL-04: header names keep a `*.headers["<k>"]` path (2 levels for raw header objects) and the fixed req/res/err paths stay', () => {
    for (const header of HEADER_KEYS) {
      expect(REDACT_PATHS).toContain(`*.headers["${header}"]`);
      expect(SECRET_KEYS).toContain(header); // başlık anahtarları SECRET_KEYS'in alt kümesi (serializer aynı listeyi kullanır)
    }
    expect(REDACT_PATHS).toEqual(
      expect.arrayContaining([
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        'err.detail',
        'err.internal_query',
        'err.where',
      ]),
    );
  });

  it('Postgres error fields carrying row values (detail / internal_query / where) are censored under err', () => {
    const { log, lines } = capture();
    const pgError = Object.assign(
      new Error('duplicate key value violates unique constraint "users_email"'),
      {
        code: '23505',
        detail: 'Key (lower(email))=(alice@acme.test) already exists.',
        internal_query: 'SELECT alice@acme.test',
        where: 'SQL statement "x"',
        constraint_name: 'users_email',
      },
    );
    log.error({ err: pgError, requestId: 'r1' }, 'unhandled error');
    const err = lines()[0]!['err'] as Record<string, unknown>;
    expect(err['detail']).toBe(REDACT_CENSOR);
    expect(err['internal_query']).toBe(REDACT_CENSOR);
    expect(err['where']).toBe(REDACT_CENSOR);
    expect(err['code']).toBe('23505');
    expect(err['constraint_name']).toBe('users_email');
    expect(JSON.stringify(lines())).not.toContain('alice@acme.test');
  });

  it('`code` is never redacted (error codes), and unrelated fields pass through', () => {
    const { log, lines } = capture();
    log.warn(
      { code: 'NOT_FOUND', err: { code: 'ECONNRESET', message: 'boom' }, userId: 'u1' },
      'x',
    );
    const line = lines()[0]!;
    expect(line['code']).toBe('NOT_FOUND');
    expect((line['err'] as Record<string, unknown>)['code']).toBe('ECONNRESET');
    expect(line['userId']).toBe('u1');
    expect(line['name']).toBe('test');
    expect(line['msg']).toBe('x');
    expect(REDACT_PATHS).not.toContain('*.code');
  });

  it('req serializer trims the query string on every URL (/auth/* mandatory, q=/cursor too); keeps Fastify fields', () => {
    expect(sanitizeUrl('/auth/oidc/callback?code=abc&state=xyz')).toBe(
      '/auth/oidc/callback?[Redacted]',
    );
    expect(sanitizeUrl('/auth/dev/login#frag')).toBe('/auth/dev/login?[Redacted]');
    expect(sanitizeUrl('/auth/oidc/start')).toBe('/auth/oidc/start');
    expect(sanitizeUrl('/members?limit=2&cursor=abc.def')).toBe('/members?[Redacted]');
    expect(sanitizeUrl('/members?q=zeta.secret@acme.test')).toBe('/members?[Redacted]');
    expect(sanitizeUrl('/groups')).toBe('/groups');
    expect(sanitizeUrl(undefined)).toBeUndefined();
    expect(
      serializeRequest({
        method: 'GET',
        url: '/auth/oidc/callback?code=abc',
        headers: { 'accept-version': '1' },
        host: 'api.test',
        ip: '10.0.0.1',
        socket: { remotePort: 4321 },
      }),
    ).toEqual({
      method: 'GET',
      url: '/auth/oidc/callback?[Redacted]',
      version: '1',
      host: 'api.test',
      remoteAddress: '10.0.0.1',
      remotePort: 4321,
    });
    const { log, lines } = capture();
    log.info({ req: { method: 'GET', url: '/auth/oidc/callback?code=abc' } }, 'incoming');
    expect((lines()[0]!['req'] as { url: string }).url).toBe('/auth/oidc/callback?[Redacted]');
  });

  it('err serializer keeps message/type/stack; level filter applies; pretty adds the pino-pretty transport only when asked', () => {
    const { log, lines } = capture();
    log.error({ err: new Error('kaboom') }, 'failed');
    log.trace('trace visible at level trace');
    const [first, second] = lines();
    expect(first?.['err']).toMatchObject({ type: 'Error', message: 'kaboom' });
    expect(String((first?.['err'] as { stack: string }).stack)).toContain('kaboom');
    expect(second?.['msg']).toBe('trace visible at level trace');
    expect(loggerOptions({ level: 'info', name: 'api' })).not.toHaveProperty('transport');
    expect(loggerOptions({ level: 'info', name: 'api', pretty: true })).toMatchObject({
      transport: { target: 'pino-pretty' },
    });
  });
});
