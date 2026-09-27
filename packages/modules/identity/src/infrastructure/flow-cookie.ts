import { hkdfSync } from 'node:crypto';

import { EncryptJWT, jwtDecrypt } from 'jose';

import type { FlowCookieCodec, FlowState } from '../application/ports.js';

const HKDF_INFO = 'orbit-auth-flow-v1';
const ISSUER = 'orbit';
const AUDIENCE = 'auth-flow';
const KEY_ALG = 'dir';
const CONTENT_ENC = 'A256GCM';

/**
 * Login akış durumu için şifreli çerez (ADR-0005 karar 3): JWE `dir` + `A256GCM`; anahtar `AUTH_SECRET`'ten
 * HKDF (amaç bağlı `info`) — aynı sırdan üretilen başka JWE'ler geçersizdir. `iss`/`aud`/`exp` doğrulanır.
 * Sunucu durumu yok → tek kullanımlık değildir (kabul edilen risk, 10 dk).
 */
export function createJweFlowCookieCodec(authSecret: string): FlowCookieCodec {
  if (authSecret.length < 32) throw new Error('AUTH_SECRET en az 32 karakter olmalı');
  const key = new Uint8Array(hkdfSync('sha256', authSecret, '', HKDF_INFO, 32));

  return {
    async seal(flow, ttlSeconds) {
      const payload: Record<string, string> = {
        state: flow.state,
        nonce: flow.nonce,
        cv: flow.codeVerifier,
        tid: flow.tenantId,
        rt: flow.returnTo,
      };
      return new EncryptJWT(payload)
        .setProtectedHeader({ alg: KEY_ALG, enc: CONTENT_ENC })
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(`${ttlSeconds}s`)
        .encrypt(key);
    },

    async open(value): Promise<FlowState | null> {
      try {
        // alg/enc pinli (BL-68): aynı 32 B anahtarla `A256KW` ya da `A128CBC-HS256` başlıklı JWE de açılmasın
        const { payload } = await jwtDecrypt(value, key, {
          issuer: ISSUER,
          audience: AUDIENCE,
          keyManagementAlgorithms: [KEY_ALG],
          contentEncryptionAlgorithms: [CONTENT_ENC],
        });
        const state = payload['state'];
        const nonce = payload['nonce'];
        const cv = payload['cv'];
        const tid = payload['tid'];
        const rt = payload['rt'];
        if (
          typeof state !== 'string' ||
          typeof nonce !== 'string' ||
          typeof cv !== 'string' ||
          typeof tid !== 'string' ||
          typeof rt !== 'string'
        ) {
          return null;
        }
        return { state, nonce, codeVerifier: cv, tenantId: tid, returnTo: rt };
      } catch {
        return null;
      }
    },
  };
}
