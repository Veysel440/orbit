import {
  ConflictError,
  ForbiddenError,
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
