import { describe, expect, it } from 'vitest';

import { createJweFlowCookieCodec } from '../../src/infrastructure/flow-cookie.js';

const SECRET = 'x'.repeat(32);
const flow = { state: 's', nonce: 'n', codeVerifier: 'v', tenantId: 't', returnTo: '/r' };

describe('JWE flow cookie', () => {
  it('seals and opens the flow state', async () => {
    const codec = createJweFlowCookieCodec(SECRET);
    const value = await codec.seal(flow, 600);
    expect(value.split('.')).toHaveLength(5); // compact JWE
    expect(value).not.toContain('codeVerifier');
    expect(await codec.open(value)).toEqual(flow);
  });

  it('rejects tampering, another key, and expiry', async () => {
    const codec = createJweFlowCookieCodec(SECRET);
    const value = await codec.seal(flow, 1);
    expect(await codec.open(`${value.slice(0, -2)}xx`)).toBeNull();
    expect(await createJweFlowCookieCodec('y'.repeat(32)).open(value)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await codec.open(value)).toBeNull();
    expect(await codec.open('not-a-jwe')).toBeNull();
  });

  it('requires a 32+ char secret', () => {
    expect(() => createJweFlowCookieCodec('short')).toThrow(/32/);
  });
});
