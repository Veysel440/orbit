import { hkdfSync } from 'node:crypto';

import { EncryptJWT } from 'jose';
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

/**
 * BL-68 — `open()` alg/enc'i pinler (`dir` + `A256GCM`): aynı HKDF anahtarıyla, doğru iss/aud/exp ve tam alanlı
 * yükle üretilmiş ama BAŞKA bir algoritma çiftiyle şifrelenmiş JWE kabul edilmez. `jwtDecrypt` seçeneksizken jose
 * anahtarın taşıyabildiği her alg/enc'i dener (32 B anahtar A128CBC-HS256 ve A256KW için de geçerli).
 */
describe('JWE flow cookie algorithm pinning (BL-68)', () => {
  const key = new Uint8Array(hkdfSync('sha256', SECRET, '', 'orbit-auth-flow-v1', 32));
  const payload = { state: 's', nonce: 'n', cv: 'v', tid: 't', rt: '/r' };

  const encryptWith = (alg: string, enc: string) =>
    new EncryptJWT(payload)
      .setProtectedHeader({ alg, enc })
      .setIssuer('orbit')
      .setAudience('auth-flow')
      .setIssuedAt()
      .setExpirationTime('600s')
      .encrypt(key);

  it('control: the same key with dir + A256GCM opens to the flow state', async () => {
    // Arrange
    const value = await encryptWith('dir', 'A256GCM');

    // Act
    const opened = await createJweFlowCookieCodec(SECRET).open(value);

    // Assert
    expect(opened).toEqual(flow);
  });

  it('a well-formed flow JWE encrypted with dir + A128CBC-HS256 (same 32-byte key) is rejected: open() returns null', async () => {
    // Arrange
    const value = await encryptWith('dir', 'A128CBC-HS256');

    // Act
    const opened = await createJweFlowCookieCodec(SECRET).open(value);

    // Assert
    expect(opened).toBeNull();
  });

  it('a well-formed flow JWE key-wrapped with A256KW + A256GCM (same 32-byte key) is rejected: open() returns null', async () => {
    // Arrange
    const value = await encryptWith('A256KW', 'A256GCM');

    // Act
    const opened = await createJweFlowCookieCodec(SECRET).open(value);

    // Assert
    expect(opened).toBeNull();
  });
});
