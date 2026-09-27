import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  BODY_LIMIT_BYTES,
  BULK_BODY_LIMIT_BYTES,
  CONDITION_MAX_BYTES,
  MAX_ACTORS_PER_PROJECT_ROLE,
  MAX_GRANTS_PER_SCHEME,
  MAX_GROUP_MEMBERS_PER_PUT,
  SCHEME_CONDITION_MAX_BYTES,
} from '@orbit/contracts';
import { uuidv7 } from '@orbit/core';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONNECTION_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from '../../src/app.js';
import { createFixture, type Fixture } from './fixture.js';

/**
 * A5b · BL-140 — gövde / zaman sınırları (HTTP yüzeyi). Global `bodyLimit` 256 KiB; üç toplu uç route düzeyinde
 * 512 KiB. 413 gövdesi `PAYLOAD_TOO_LARGE` + `details.limitBytes` (route'un FİİLİ sınırı). Bütçe hesabı sözleşme
 * katmanında (`packages/contracts/test/unit/body-limits.test.ts`); burada aynı en büyük meşru gövdeler HTTP'den geçer.
 *
 * Kimlik gövde okunmadan önce (onRequest → ayrıştırıcı): kimliksiz büyük / bozuk gövde 401 alır, 413/400 değil.
 */

const KiB = 1024;
const GLOBAL_LIMIT = 256 * KiB;
const BULK_LIMIT = 512 * KiB;

// ---------- en büyük meşru toplu gövdeler (kompakt JSON; sözleşme testindeki kurgu) ----------

const uuidAt = (i: number): string => `019957d0-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;

const CONDITION_FIELDS = [
  'priority',
  'issue_type',
  'status',
  'labels',
  'cf:019957d0-0000-7000-8000-0000000000ff',
] as const;

/** Serileştirilmiş hâli tam `target` bayt olan geçerli koşul (5 alan × ≤ 50 değer × ≤ 200 karakter). */
function conditionOfBytes(target: number): Array<{ field: string; in: string[] }> {
  const clauses = CONDITION_FIELDS.map((field, i) => ({
    field,
    in: [String.fromCharCode(97 + i)],
  }));
  const size = (): number => JSON.stringify(clauses).length;
  let serial = 0;
  for (;;) {
    const remaining = target - size();
    if (remaining === 0) return clauses;
    const open = clauses.find((c) => c.in.length < 50);
    if (remaining >= 4 && open) {
      const length = Math.min(200, remaining - 3);
      open.in.push(String(serial++).padEnd(length, 'x').slice(0, length));
      continue;
    }
    const seed = clauses.find((c) => c.in[0]!.length + remaining <= 200)!;
    seed.in[0] = seed.in[0]!.padEnd(seed.in[0]!.length + remaining, 'y');
  }
}

/** 1000 grant; 16 × 16 384 B koşul (scheme bütçesi), kalanı `"condition":[]` — 396 124 B. */
function worstGrantsBody(granteeIds: readonly string[]): string {
  const full = Math.floor(SCHEME_CONDITION_MAX_BYTES / CONDITION_MAX_BYTES);
  const condition = conditionOfBytes(CONDITION_MAX_BYTES);
  return JSON.stringify({
    grants: Array.from({ length: MAX_GRANTS_PER_SCHEME }, (_, i) => ({
      permission: 'attachment.delete_all',
      granteeType: 'project_role',
      granteeId: granteeIds[i % granteeIds.length],
      condition: i < full ? condition : [],
    })),
  });
}

/** 5000 aktör (`group` = en uzun tip) — 305 012 B. */
const worstActorsBody = (): string =>
  JSON.stringify({
    actors: Array.from({ length: MAX_ACTORS_PER_PROJECT_ROLE }, (_, i) => ({
      type: 'group',
      id: uuidAt(i),
    })),
  });

/** `MAX_GROUP_MEMBERS_PER_PUT` (10 000) kullanıcı id'si — 390 013 B. */
const worstMembersBody = (): string =>
  JSON.stringify({
    userIds: Array.from({ length: MAX_GROUP_MEMBERS_PER_PUT }, (_, i) => uuidAt(i)),
  });

/** Geçerli JSON, istenen bayt boyutunda (dolgu alanı şema dışı; 413 ayrıştırmadan önce gelmeli). */
const paddedJson = (bytes: number): string => {
  const shell = JSON.stringify({ pad: '' });
  return JSON.stringify({ pad: 'x'.repeat(bytes - shell.length) });
};

describe('BL-140: request body limits (413 PAYLOAD_TOO_LARGE with the route limit)', () => {
  let f: Fixture;
  let admin: Awaited<ReturnType<Fixture['sessionFor']>>;
  let schemeId: string;
  let roleIds: string[];
  let groupId: string;

  const send = (options: InjectOptions) =>
    f.app.inject({
      ...options,
      cookies: admin.cookies,
      headers: {
        'content-type': 'application/json',
        ...admin.csrf,
        ...(options.headers as Record<string, string> | undefined),
      },
    });

  beforeAll(async () => {
    f = await createFixture();
    admin = await f.sessionFor(f.addUser({ email: 'limits-admin@acme.test', isTenantAdmin: true }));
    const provisioned = await f.provision();
    schemeId = provisioned.defaultSchemeId;
    roleIds = Object.values(provisioned.roleIds);
    const group = await send({ method: 'POST', url: '/groups', payload: { name: 'limits' } });
    expect(group.statusCode).toBe(201);
    groupId = group.json().id as string;
  });

  afterAll(() => f.app.close());

  it.each([
    ['POST', '/groups'],
    ['PATCH', '/tenant'],
    ['POST', '/permission-schemes/{scheme}/grants'],
  ] as const)(
    '%s %s with a 300 KiB valid JSON body → 413 PAYLOAD_TOO_LARGE, details.limitBytes 262144 (global limit)',
    async (method, template) => {
      // Arrange
      const url = template.replace('{scheme}', schemeId);

      // Act
      const res = await send({ method, url, payload: paddedJson(300 * KiB) });

      // Assert
      expect(res.statusCode, `${method} ${url} → ${res.statusCode} ${res.body.slice(0, 200)}`).toBe(
        413,
      );
      expect(res.json()).toEqual({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: expect.any(String),
          details: { limitBytes: GLOBAL_LIMIT },
          requestId: res.headers['x-request-id'],
        },
      });
    },
  );

  it.each([
    ['PUT', '/permission-schemes/{scheme}/grants'],
    ['PUT', '/projects/{project}/roles/{role}/actors'],
    ['PUT', '/groups/{group}/members'],
  ] as const)(
    '%s %s (bulk route) with a 600 KiB body → 413 PAYLOAD_TOO_LARGE, details.limitBytes 524288 (route limit)',
    async (method, template) => {
      // Arrange
      const url = template
        .replace('{scheme}', schemeId)
        .replace('{project}', uuidv7())
        .replace('{role}', roleIds[0]!)
        .replace('{group}', groupId);

      // Act
      const res = await send({ method, url, payload: paddedJson(600 * KiB) });

      // Assert
      expect(res.statusCode, `${method} ${url} → ${res.statusCode} ${res.body.slice(0, 200)}`).toBe(
        413,
      );
      expect(res.json()).toEqual({
        error: {
          code: 'PAYLOAD_TOO_LARGE',
          message: expect.any(String),
          details: { limitBytes: BULK_LIMIT },
          requestId: res.headers['x-request-id'],
        },
      });
    },
  );

  // Koruma: route istisnası olmasaydı (yalnız global 256 KiB) bu üç meşru gövde 413 alırdı
  it.each([
    ['PUT …/grants (1000 grants, full condition budget)', 'grants'],
    ['PUT …/roles/:roleId/actors (5000 actors)', 'actors'],
    ['PUT /groups/:id/members (MAX_GROUP_MEMBERS_PER_PUT user ids)', 'members'],
  ] as const)(
    'the largest legitimate %s body is not rejected as too large (2xx or a business 4xx)',
    async (_label, kind) => {
      // Arrange
      const payload =
        kind === 'grants'
          ? worstGrantsBody(roleIds)
          : kind === 'actors'
            ? worstActorsBody()
            : worstMembersBody();
      const url =
        kind === 'grants'
          ? `/permission-schemes/${schemeId}/grants`
          : kind === 'actors'
            ? `/projects/${uuidv7()}/roles/${roleIds[0]}/actors`
            : `/groups/${groupId}/members`;
      const bytes = Buffer.byteLength(payload);

      // Act
      const res = await send({ method: 'PUT', url, payload });

      // Assert — 413 değil; ayrıştırıcı hatası (400) ve 5xx de değil
      const summary = `${kind}: ${bytes} B → ${res.statusCode} ${res.body.slice(0, 200)}`;
      expect(bytes, summary).toBeGreaterThan(GLOBAL_LIMIT);
      expect(bytes, summary).toBeLessThanOrEqual(BULK_LIMIT);
      expect(res.statusCode, summary).not.toBe(413);
      expect(res.statusCode, summary).not.toBe(400);
      expect(res.statusCode, summary).toBeLessThan(500);
    },
  );

  // Koruma (kullanıcı sorusu): kimlik onRequest'te, gövde ayrıştırması sonra → kimliksiz istek gövdeyi okutmaz.
  // Üç toplu uç (512 KiB) — en büyük ayrıştırma bütçesi kimliksiz istemciye açılmamalı.
  const BULK_ROUTES = [
    ['PUT …/grants', () => `/permission-schemes/${schemeId}/grants`],
    ['PUT …/roles/:roleId/actors', () => `/projects/${uuidv7()}/roles/${roleIds[0]}/actors`],
    ['PUT /groups/:id/members', () => `/groups/${groupId}/members`],
  ] as const;

  it.each(BULK_ROUTES)(
    'an unauthenticated %s with 500 KiB of malformed JSON gets 401 (the parser never runs, otherwise 400)',
    async (_label, url) => {
      // Arrange
      const malformed = `{"x": [${'x'.repeat(500 * KiB)}`;

      // Act
      const res = await f.app.inject({
        method: 'PUT',
        url: url(),
        headers: { 'content-type': 'application/json' },
        payload: malformed,
      });

      // Assert
      expect(res.statusCode, res.body.slice(0, 200)).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHORIZED');
    },
  );

  it.each(BULK_ROUTES)(
    'an unauthenticated %s with a 2 MiB body gets 401, not 413 (identity before body size)',
    async (_label, url) => {
      // Act
      const res = await f.app.inject({
        method: 'PUT',
        url: url(),
        headers: { 'content-type': 'application/json' },
        payload: paddedJson(2 * KiB * KiB),
      });

      // Assert
      expect(res.statusCode, res.body.slice(0, 200)).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHORIZED');
    },
  );
});

describe('BL-140: server timeouts', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await createFixture();
  });
  afterAll(() => f.app.close());

  it('exports REQUEST_TIMEOUT_MS = 30 s and CONNECTION_TIMEOUT_MS = 75 s', () => {
    expect({ REQUEST_TIMEOUT_MS, CONNECTION_TIMEOUT_MS }).toEqual({
      REQUEST_TIMEOUT_MS: 30_000,
      CONNECTION_TIMEOUT_MS: 75_000,
    });
  });

  it('initialConfig carries bodyLimit 256 KiB, requestTimeout 30 s and connectionTimeout 75 s', () => {
    // Act — Fastify 5 `initialConfig` çalışma anında `requestTimeout` taşır (config-validator), tipinde yok
    const { bodyLimit, requestTimeout, connectionTimeout } = f.app
      .initialConfig as typeof f.app.initialConfig & { requestTimeout?: number };

    // Assert
    expect({ bodyLimit, requestTimeout, connectionTimeout }).toEqual({
      bodyLimit: GLOBAL_LIMIT,
      requestTimeout: 30_000,
      connectionTimeout: 75_000,
    });
  });

  it('the Node server enforces the request timeout and headersTimeout does not exceed it (slow-header clients cannot outlive requestTimeout)', () => {
    // Arrange
    const { headersTimeout, requestTimeout } = f.app.server;
    const summary = `server.headersTimeout ${headersTimeout} ms · server.requestTimeout ${requestTimeout} ms`;

    // Assert
    expect(requestTimeout, summary).toBe(30_000);
    expect(headersTimeout, summary).toBeGreaterThan(0);
    expect(headersTimeout, summary).toBeLessThanOrEqual(requestTimeout);
  });
});

/**
 * A5b arch MINOR-3 — route `bodyLimit` istisnası zorlanır: varsayılan (global `BODY_LIMIT_BYTES`) dışı sınır yalnızca üç
 * toplu uçta ve yalnızca `BULK_BODY_LIMIT_BYTES` sabitiyle. Yeni bir route sınırı (ya da sayı literal'i) bu kümeyi
 * değiştirir → kırmızı (sınır bütçesi `packages/contracts/test/unit/body-limits.test.ts`'te yeniden hesaplanmalı).
 */
const BULK_ROUTES = [
  'PUT /groups/:id/members',
  'PUT /permission-schemes/:schemeId/grants',
  'PUT /projects/:projectIdOrKey/roles/:roleId/actors',
] as const;

describe('A5b: the route bodyLimit exception is enforced (only the three bulk routes, only BULK_BODY_LIMIT_BYTES)', () => {
  const REPO = join(import.meta.dirname, '..', '..', '..', '..');
  const MODULES = join(REPO, 'packages', 'modules');

  /** `packages/modules/*\/src/http/**\/*.ts` */
  const httpSources = (): string[] =>
    readdirSync(MODULES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((module) => {
        const httpDir = join(MODULES, module.name, 'src', 'http');
        try {
          return readdirSync(httpDir, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
            .map((entry) => join(entry.parentPath, entry.name));
        } catch {
          return []; // http katmanı olmayan modül
        }
      });

  it('module http sources set bodyLimit only to BULK_BODY_LIMIT_BYTES (no numeric literal, no other expression)', () => {
    // Arrange
    const files = httpSources();

    // Act — `bodyLimit` geçen her yer: `bodyLimit: <ifade>` ya da kısaltma (`bodyLimit,` / `bodyLimit }`)
    const uses = files.flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/\bbodyLimit\b\s*(?::\s*([^,}\n]+))?/g)].map(
        (match) => ({
          file: relative(REPO, file).replaceAll('\\', '/'),
          value: match[1]?.trim() ?? '(kısaltma)',
        }),
      ),
    );

    // Assert — pozitif kontrol: taranan dosya ve en az bir kullanım var (sıfır eşleşme kanıt değil)
    const summary = JSON.stringify(uses);
    expect(files.length, summary).toBeGreaterThan(0);
    expect(uses.length, summary).toBeGreaterThan(0);
    expect(
      uses.filter((use) => use.value !== 'BULK_BODY_LIMIT_BYTES'),
      summary,
    ).toEqual([]);
  });

  it('the app registers a non-default bodyLimit on exactly the three bulk routes, each BULK_BODY_LIMIT_BYTES', async () => {
    // Arrange — `fastify.initialization` kanalı instance'ı buildApp daha hiçbir plugin/route kaydetmeden yayınlar;
    // oraya eklenen onRoute her route'u (modül router'ları dahil) görür
    const limited = new Map<string, number>();
    let apps = 0;
    const onInit = (message: unknown): void => {
      apps += 1;
      const { fastify } = message as { fastify: FastifyInstance };
      fastify.addHook('onRoute', (route) => {
        if (route.bodyLimit === undefined || route.bodyLimit === BODY_LIMIT_BYTES) return;
        const methods = Array.isArray(route.method) ? route.method : [route.method];
        for (const method of methods) limited.set(`${method} ${route.url}`, route.bodyLimit);
      });
    };
    subscribe('fastify.initialization', onInit);

    // Act
    let f: Fixture | undefined;
    try {
      f = await createFixture();
    } finally {
      unsubscribe('fastify.initialization', onInit);
    }

    // Assert
    try {
      const summary = `apps ${apps} · ${JSON.stringify([...limited])}`;
      expect(apps, summary).toBe(1);
      expect(Object.fromEntries([...limited].sort()), summary).toEqual(
        Object.fromEntries(BULK_ROUTES.map((route) => [route, BULK_BODY_LIMIT_BYTES])),
      );
    } finally {
      await f.app.close();
    }
  });
});
