import { FixedClock } from '@orbit/core';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

describe('GET /health', () => {
  let app: FastifyInstance;
  const clock = new FixedClock('2026-09-13T12:00:00.000Z');

  beforeAll(async () => {
    app = await buildApp({ logger: false, clock, version: '1.2.3' });
    await app.ready();
  });

  afterAll(() => app.close());

  it('returns liveness info with injected clock and version', async () => {
    clock.advance(65_000);

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.json()).toEqual({
      status: 'ok',
      service: 'api',
      version: '1.2.3',
      uptimeSeconds: 65,
      timestamp: '2026-09-13T12:01:05.000Z',
    });
  });

  it('echoes a uuidv7 request id header on every response', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('ignores a client supplied request id', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'evil\ninjected' },
    });

    expect(response.headers['x-request-id']).not.toBe('evil\ninjected');
  });
});
