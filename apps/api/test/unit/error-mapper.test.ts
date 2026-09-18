import {
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '@orbit/core';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

describe('error-mapper plugin', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });

    app.get('/not-found', async () => {
      throw new NotFoundError('Issue ORB-1 not found');
    });
    app.get('/forbidden', async () => {
      throw new ForbiddenError('no issue.edit', { details: { permission: 'issue.edit' } });
    });
    app.get('/unauthorized', async () => {
      throw new UnauthorizedError();
    });
    app.get('/conflict', async () => {
      throw new ConflictError('stale version', { details: { expected: 3 } });
    });
    app.get('/validation', async () => {
      throw new ValidationError('Validation failed', [{ path: 'summary', message: 'required' }]);
    });
    app.get('/boom', async () => {
      throw new Error('secret db password leaked?');
    });
    // 5xx AppError (ör. toAppError ile sarılmış sürücü hatası): mesaj/details yalnızca logda kalır
    app.get('/internal', async () => {
      throw new InternalError('relation "issues" does not exist', {
        details: { constraint: 'issues_pkey' },
      });
    });
    // ADR-0005 E6: postgres.js hataları `code` taşır; statement_timeout 57014 → 503 TIMEOUT, bağlantı → 503 CONNECTION
    app.get('/timeout', async () => {
      throw Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
        detail: 'Key (email)=(pii@acme.test)',
      });
    });
    app.get('/timeout-wrapped', async () => {
      throw new Error('repo failed', {
        cause: Object.assign(new Error('canceling statement'), { code: '57014' }),
      });
    });
    app.get('/conn', async () => {
      throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
    });
    app.get('/idle', async () => {
      throw Object.assign(new Error('terminating connection due to idle-in-transaction timeout'), {
        code: '25P03',
      });
    });
    app.post(
      '/schema',
      {
        schema: {
          body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
        },
      },
      async () => ({ ok: true }),
    );

    await app.ready();
  });

  afterAll(() => app.close());

  it.each([
    ['/not-found', 404, 'NOT_FOUND', 'Issue ORB-1 not found', undefined],
    ['/forbidden', 403, 'FORBIDDEN', 'no issue.edit', { permission: 'issue.edit' }],
    ['/unauthorized', 401, 'UNAUTHORIZED', 'Authentication required', undefined],
    ['/conflict', 409, 'CONFLICT', 'stale version', { expected: 3 }],
    [
      '/validation',
      422,
      'VALIDATION',
      'Validation failed',
      { issues: [{ path: 'summary', message: 'required' }] },
    ],
  ])('%s → %d %s', async (url, status, code, message, details) => {
    const response = await app.inject({ method: 'GET', url });

    expect(response.statusCode).toBe(status);
    const body = response.json();
    expect(body.error.code).toBe(code);
    expect(body.error.message).toBe(message);
    expect(body.error.details).toEqual(details);
    expect(body.error.requestId).toBe(response.headers['x-request-id']);
  });

  it('hides unexpected errors behind a generic 500', async () => {
    const response = await app.inject({ method: 'GET', url: '/boom' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: {
        code: 'INTERNAL',
        message: 'Internal Server Error',
        requestId: response.headers['x-request-id'],
      },
    });
    expect(response.body).not.toContain('secret');
  });

  it('masks the message and details of a 5xx AppError (InternalError) — only the code reaches the client', async () => {
    const response = await app.inject({ method: 'GET', url: '/internal' });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: {
        code: 'INTERNAL',
        message: 'Internal Server Error',
        requestId: response.headers['x-request-id'],
      },
    });
    expect(response.body).not.toMatch(/relation|issues_pkey/);
  });

  it.each([
    ['/timeout', 'TIMEOUT', '1'],
    ['/timeout-wrapped', 'TIMEOUT', '1'],
    ['/conn', 'CONNECTION', '2'],
    ['/idle', 'CONNECTION', '2'],
  ])(
    '%s → 503 UNAVAILABLE reason %s with Retry-After %s (no detail leak)',
    async (url, reason, retryAfter) => {
      const response = await app.inject({ method: 'GET', url });

      expect(response.statusCode).toBe(503);
      expect(response.headers['retry-after']).toBe(retryAfter);
      expect(response.json()).toEqual({
        error: {
          code: 'UNAVAILABLE',
          message: expect.any(String),
          details: { reason },
          requestId: response.headers['x-request-id'],
        },
      });
      expect(response.body).not.toContain('pii@acme.test');
      expect(response.body).not.toContain('statement timeout');
    },
  );

  it('maps unknown routes to a JSON 404', async () => {
    const response = await app.inject({ method: 'DELETE', url: '/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json().error).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Route DELETE /nope not found',
    });
  });

  it("maps Fastify's own schema validation errors to 400 VALIDATION", async () => {
    const response = await app.inject({ method: 'POST', url: '/schema', payload: {} });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION');
    expect(response.json().error.details).toBeInstanceOf(Array);
  });
});
