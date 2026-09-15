import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { SignJWT, exportJWK, generateKeyPair } from 'jose';

/**
 * In-process OIDC sağlayıcı sahtesi (integration testler; ADR-0005 doğrulama). Gerçek `openid-client`
 * adaptörüne karşı: discovery, JWKS (RS256), /authorize (302 + code), /token (PKCE S256 doğrulama,
 * tek kullanımlık code, redirect_uri eşleşmesi, client_secret_post), /userinfo. `nonce` ve `aud` echo edilir.
 */
export interface MockIdpUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

export interface MockIdp {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Bir sonraki /authorize çağrısında "giriş yapan" kullanıcı. */
  setUser(user: MockIdpUser | null): void;
  /** Authorization URL'ini IdP'ye götürür; Location (redirect_uri?code&state) döner. */
  authorize(authorizationUrl: string): Promise<URL>;
  /** Verilen code'lar (test: tekrar kullanım denemesi). */
  issuedCodes: string[];
  close(): Promise<void>;
}

interface IssuedCode {
  user: MockIdpUser;
  nonce: string | null;
  codeChallenge: string | null;
  redirectUri: string;
  used: boolean;
}

export async function startMockIdp(
  options: { clientId?: string; clientSecret?: string } = {},
): Promise<MockIdp> {
  const clientId = options.clientId ?? 'orbit-test-client';
  const clientSecret = options.clientSecret ?? 'orbit-test-secret';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'mock-1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, IssuedCode>();
  const accessTokens = new Map<string, MockIdpUser>();
  let currentUser: MockIdpUser | null = null;
  let issuer = '';

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = '';
      req.on('data', (chunk: Buffer) => (data += chunk.toString('utf8')));
      req.on('end', () => resolve(data));
    });

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', issuer);
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['openid', 'email', 'profile'],
        claims_supported: ['sub', 'email', 'email_verified', 'name', 'picture'],
      });
    }
    if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
    if (url.pathname === '/authorize') {
      if (!currentUser) return json(res, 401, { error: 'login_required' });
      if (url.searchParams.get('client_id') !== clientId)
        return json(res, 400, { error: 'invalid_client' });
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      const code = randomBytes(16).toString('hex');
      codes.set(code, {
        user: currentUser,
        nonce: url.searchParams.get('nonce'),
        codeChallenge: url.searchParams.get('code_challenge'),
        redirectUri,
        used: false,
      });
      const location = new URL(redirectUri);
      location.searchParams.set('code', code);
      const state = url.searchParams.get('state');
      if (state) location.searchParams.set('state', state);
      res.writeHead(302, { location: location.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const auth = req.headers.authorization;
      let cid = form.get('client_id');
      let secret = form.get('client_secret');
      if (auth?.startsWith('Basic ')) {
        const [u, p] = Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':');
        cid = decodeURIComponent(u ?? '');
        secret = decodeURIComponent(p ?? '');
      }
      if (cid !== clientId || secret !== clientSecret)
        return json(res, 401, { error: 'invalid_client' });
      if (form.get('grant_type') !== 'authorization_code')
        return json(res, 400, { error: 'unsupported_grant_type' });
      const issued = codes.get(form.get('code') ?? '');
      if (!issued || issued.used)
        return json(res, 400, {
          error: 'invalid_grant',
          error_description: 'code invalid or used',
        });
      issued.used = true;
      if (form.get('redirect_uri') !== issued.redirectUri) {
        return json(res, 400, {
          error: 'invalid_grant',
          error_description: 'redirect_uri mismatch',
        });
      }
      const verifier = form.get('code_verifier');
      if (issued.codeChallenge) {
        const challenge = verifier
          ? createHash('sha256').update(verifier, 'ascii').digest('base64url')
          : null;
        if (challenge !== issued.codeChallenge)
          return json(res, 400, { error: 'invalid_grant', error_description: 'pkce' });
      }
      const accessToken = randomBytes(16).toString('hex');
      accessTokens.set(accessToken, issued.user);
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({
        ...(issued.nonce ? { nonce: issued.nonce } : {}),
        ...(issued.user.email !== undefined ? { email: issued.user.email } : {}),
        ...(issued.user.email_verified !== undefined
          ? { email_verified: issued.user.email_verified }
          : {}),
        ...(issued.user.name !== undefined ? { name: issued.user.name } : {}),
        ...(issued.user.picture !== undefined ? { picture: issued.user.picture } : {}),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'mock-1' })
        .setIssuer(issuer)
        .setSubject(issued.user.sub)
        .setAudience(clientId)
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(privateKey);
      return json(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300,
        id_token: idToken,
        scope: 'openid email profile',
      });
    }
    if (url.pathname === '/userinfo') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const user = accessTokens.get(token);
      if (!user) return json(res, 401, { error: 'invalid_token' });
      return json(res, 200, { ...user });
    }
    json(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}`;

  const idp: MockIdp = {
    issuer,
    clientId,
    clientSecret,
    issuedCodes: [],
    setUser: (user) => {
      currentUser = user;
    },
    async authorize(authorizationUrl) {
      const response = await fetch(authorizationUrl, { redirect: 'manual' });
      if (response.status !== 302) {
        throw new Error(`mock idp authorize failed: ${response.status} ${await response.text()}`);
      }
      const location = new URL(response.headers.get('location') ?? '');
      const code = location.searchParams.get('code');
      if (code) idp.issuedCodes.push(code);
      return location;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
  return idp;
}
