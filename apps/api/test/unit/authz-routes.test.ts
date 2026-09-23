import { uuidv7 } from '@orbit/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * authz HTTP uçları (M7-authz.plan.md §9, §11.1 http/routes.test): app.inject + in-memory identity/authz.
 * 401 (bağlam yok), 403 (admin değil), 404 (bilinmeyen proje anahtarı / browse yok), 422 (geçersiz grant),
 * 409 (tekrar); yanıt şekilleri; 404/403 politikası (docs/api/README.md). Cache: sabit saat → L1 500 ms
 * içinde; invalidation consumer'ı unit'te yok, bu yüzden her senaryo kendi (kullanıcı, proje) çiftini kullanır.
 */

/**
 * BL-168 koşul zarfı: `GrantConditionsSchema` klausül (5) / değer (50) / karakter (200) limitleri tek
 * başına grant başına ~49 KB'a izin veriyor; bayt tavanı olmadan bu yük authz cache'ine akar.
 * Sınır ±1 testleri sözleşme katmanında (`packages/contracts/test/unit/authz-schemas.test.ts`);
 * burada yalnızca HTTP kodu ve gövde şekli doğrulanır.
 */
const CONDITION_FIELDS_FOR_TEST = [
  'priority',
  'issue_type',
  'status',
  'labels',
  'cf:01920000-0000-7000-8000-0000000000ff',
] as const;

function bigCondition(clauseCount: number): Array<{ field: string; in: string[] }> {
  return CONDITION_FIELDS_FOR_TEST.slice(0, clauseCount).map((field) => ({
    field,
    in: Array.from({ length: 50 }, (_, i) => `${'a'.repeat(200 - String(i).length)}${i}`),
  }));
}

function client(f: Fixture) {
  return {
    get: (url: string, cookie: string) =>
      f.app.inject({ method: 'GET', url, headers: { cookie: `orbit_sid=${cookie}` } }),
    send: (
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      url: string,
      cookie: string,
      body?: Record<string, unknown>,
    ) =>
      f.app.inject({
        method,
        url,
        headers: { cookie: `orbit_sid=${cookie}`, ...f.csrfFor(cookie) },
        ...(body === undefined ? {} : { payload: body }),
      }),
  };
}

describe('authz routes', () => {
  let f: Fixture;
  let c: ReturnType<typeof client>;
  let alice: string;
  let bob: string;
  let aliceCookie: string;
  let bobCookie: string;
  let defaultSchemeId: string;
  let devRoleId: string;

  beforeAll(async () => {
    f = await createFixture();
    c = client(f);
    alice = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    bob = f.addUser({ email: 'bob@acme.test' });
    aliceCookie = await f.cookieFor(alice);
    bobCookie = await f.cookieFor(bob);
    const provisioned = await f.provision();
    defaultSchemeId = provisioned.defaultSchemeId;
    devRoleId = provisioned.roleIds.developer;
  });

  afterAll(() => f.app.close());

  it('GET /permissions: catalog (24) for any active member; 401 without a session; no-store', async () => {
    const res = await c.get('/permissions', bobCookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().permissions).toHaveLength(24);
    expect(res.json().permissions[0]).toEqual({
      permission: 'project.browse',
      group: 'project',
      scopeClass: 'project',
      own: false,
      tokenScope: 'read',
    });
    expect(res.headers['cache-control']).toBe('no-store');
    const anon = await f.app.inject({ method: 'GET', url: '/permissions' });
    expect(anon.statusCode).toBe(401);
    expect(anon.json().error).toMatchObject({
      code: 'UNAUTHORIZED',
      requestId: expect.any(String),
    });
  });

  it('provisioned roles + Default scheme are visible; roles GET for members, writes admin-only', async () => {
    const roles = await c.get('/project-roles', bobCookie);
    expect(roles.statusCode).toBe(200);
    expect(roles.json().map((r: { name: string }) => r.name)).toEqual([
      'Administrators',
      'Developers',
      'Viewers',
    ]);
    const schemes = await c.get('/permission-schemes', aliceCookie);
    expect(schemes.json()).toEqual([
      expect.objectContaining({
        id: defaultSchemeId,
        name: 'Default',
        isDefault: true,
        projectCount: 0,
      }),
    ]);
    const detail = await c.get(`/permission-schemes/${defaultSchemeId}`, aliceCookie);
    expect(detail.json().grants).toHaveLength(46);

    const forbidden = await c.send('POST', '/project-roles', bobCookie, { name: 'QA' });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error).toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'TENANT_ADMIN_REQUIRED' },
    });

    const invalid = await c.send('POST', '/project-roles', aliceCookie, { name: '' });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.details.issues[0]).toMatchObject({ path: 'name' });

    const created = await c.send('POST', '/project-roles', aliceCookie, { name: 'QA' });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ name: 'QA', builtinKey: null });
    expect((await c.send('POST', '/project-roles', aliceCookie, { name: 'qa' })).statusCode).toBe(
      409,
    );

    const builtinDelete = await c.send('DELETE', `/project-roles/${devRoleId}`, aliceCookie);
    expect(builtinDelete.statusCode).toBe(409);
    expect(builtinDelete.json().error.details.reason).toBe('BUILTIN_ROLE');

    expect(
      (await c.send('DELETE', `/project-roles/${created.json().id}`, aliceCookie)).statusCode,
    ).toBe(204);
    expect((await c.send('DELETE', `/project-roles/${uuidv7()}`, aliceCookie)).statusCode).toBe(
      404,
    );
    expect(
      (await c.send('PATCH', '/project-roles/not-a-uuid', aliceCookie, { name: 'x' })).statusCode,
    ).toBe(422);
  });

  it('grants: 422 on rule violations, 201 with normalized condition, 409 on duplicate, strict body', async () => {
    const url = `/permission-schemes/${defaultSchemeId}/grants`;
    const bad = await c.send('POST', url, aliceCookie, {
      permission: 'project.browse',
      granteeType: 'anyone_logged_in',
      condition: [{ field: 'priority', in: ['low'] }],
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.details.issues).toEqual([
      expect.objectContaining({ path: 'condition' }),
    ]);

    const ok = await c.send('POST', url, aliceCookie, {
      permission: 'issue.edit',
      granteeType: 'reporter',
      condition: [{ field: 'priority', in: ['medium', 'low'] }],
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().condition).toEqual([{ field: 'priority', in: ['low', 'medium'] }]);
    const again = await c.send('POST', url, aliceCookie, {
      permission: 'issue.edit',
      granteeType: 'reporter',
      condition: [{ field: 'priority', in: ['low', 'medium'] }],
    });
    expect(again.statusCode).toBe(409);
    expect((await c.send('DELETE', `${url}/${ok.json().id}`, aliceCookie)).statusCode).toBe(204);
    expect((await c.send('DELETE', `${url}/${ok.json().id}`, aliceCookie)).statusCode).toBe(404);
    expect(
      (
        await c.send('POST', `/permission-schemes/${uuidv7()}/grants`, aliceCookie, {
          permission: 'comment.add',
          granteeType: 'anyone_logged_in',
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await c.send('POST', url, aliceCookie, {
          permission: 'comment.add',
          granteeType: 'anyone_logged_in',
          extra: 1,
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await c.send('POST', url, bobCookie, {
          permission: 'comment.add',
          granteeType: 'anyone_logged_in',
        })
      ).statusCode,
    ).toBe(403);
  });

  /** Kendi scratch scheme'i: dosyadaki diğer testler Default scheme'i ve scheme listesini sayıyor. */
  describe('condition size cap (BL-168)', () => {
    let url: string;
    let schemeId: string;

    beforeAll(async () => {
      const scheme = await c.send('POST', '/permission-schemes', aliceCookie, {
        name: 'BL-168 scratch',
      });
      schemeId = scheme.json().id;
      url = `/permission-schemes/${schemeId}/grants`;
    });

    afterAll(async () => {
      await c.send('DELETE', `/permission-schemes/${schemeId}`, aliceCookie);
    });

    it('an oversized condition (~49 KB) → 422 VALIDATION + details.reason CONDITION_TOO_LARGE', async () => {
      // Arrange: klausül/değer limitlerinin tek başına izin verdiği en büyük zarf (5 × 50 × 200 karakter)
      const oversized = bigCondition(CONDITION_FIELDS_FOR_TEST.length);

      // Act
      const res = await c.send('POST', url, aliceCookie, {
        permission: 'issue.transition',
        granteeType: 'assignee',
        condition: oversized,
      });

      // Assert
      expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(48 * 1024);
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toMatchObject({
        code: 'VALIDATION',
        details: { reason: 'CONDITION_TOO_LARGE' },
        requestId: expect.any(String),
      });
    });

    it('a ~10 KB condition stays under the cap and is accepted (201)', async () => {
      // Arrange
      const condition = bigCondition(1);

      // Act
      const res = await c.send('POST', url, aliceCookie, {
        permission: 'issue.transition',
        granteeType: 'reporter',
        condition,
      });

      // Assert
      expect(Buffer.byteLength(JSON.stringify(condition), 'utf8')).toBeLessThan(16 * 1024);
      expect(res.statusCode).toBe(201);
      expect(res.json().condition).toHaveLength(1);
    });
  });

  it('project routes: uuid accepted as-is (no existence check), unknown key → 404, non-browser → 404, admin sees inherited default', async () => {
    const projectId = uuidv7();
    expect((await c.get(`/projects/${projectId}/roles`, bobCookie)).statusCode).toBe(404);
    expect((await c.get('/projects/NOPE/roles', aliceCookie)).statusCode).toBe(404); // stub port: anahtar çözülmez
    const scheme = await c.get(`/projects/${projectId}/permission-scheme`, aliceCookie);
    expect(scheme.json()).toEqual({ schemeId: defaultSchemeId, inherited: true });
    const roles = await c.get(`/projects/${projectId}/roles`, aliceCookie);
    expect(roles.statusCode).toBe(200);
    expect(roles.json()).toHaveLength(3);
    expect(roles.json().every((r: { actors: unknown[] }) => r.actors.length === 0)).toBe(true);

    const assign = await c.send('PUT', `/projects/${projectId}/permission-scheme`, bobCookie, {
      schemeId: defaultSchemeId,
    });
    expect(assign.statusCode).toBe(403);
    const assigned = await c.send('PUT', `/projects/${projectId}/permission-scheme`, aliceCookie, {
      schemeId: defaultSchemeId,
    });
    expect(assigned.json()).toEqual({ schemeId: defaultSchemeId, inherited: false });
    expect(
      (
        await c.send('PUT', `/projects/${projectId}/permission-scheme`, aliceCookie, {
          schemeId: uuidv7(),
        })
      ).statusCode,
    ).toBe(404);
    const back = await c.send('PUT', `/projects/${projectId}/permission-scheme`, aliceCookie, {
      schemeId: null,
    });
    expect(back.json()).toEqual({ schemeId: defaultSchemeId, inherited: true });
  });

  it('role actors + permissions/me + browsable: grants take effect; 403 carries permission/projectId/requestId', async () => {
    const projectId = uuidv7();
    const dev = f.addUser({ email: 'dev@acme.test' });
    const devCookie = await f.cookieFor(dev);

    const set = await c.send(
      'PUT',
      `/projects/${projectId}/roles/${devRoleId}/actors`,
      aliceCookie,
      {
        actors: [{ type: 'user', id: dev }],
      },
    );
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({ added: [{ type: 'user', id: dev }], removed: [] });
    expect(
      (
        await c.send('PUT', `/projects/${projectId}/roles/${uuidv7()}/actors`, aliceCookie, {
          actors: [],
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await c.send('PUT', `/projects/${projectId}/roles/${devRoleId}/actors`, aliceCookie, {
          actors: [{ type: 'robot', id: dev }],
        })
      ).statusCode,
    ).toBe(422);

    const mine = await c.get(`/projects/${projectId}/permissions/me`, devCookie);
    expect(mine.statusCode).toBe(200);
    const kinds = Object.fromEntries(
      mine
        .json()
        .permissions.map((x: { permission: string; kind: string }) => [x.permission, x.kind]),
    );
    expect(kinds['project.browse']).toBe('always');
    expect(kinds['issue.create']).toBe('always');
    expect(kinds['project.admin']).toBeUndefined();

    const roles = await c.get(`/projects/${projectId}/roles`, devCookie);
    expect(roles.statusCode).toBe(200);
    expect(roles.json().find((r: { roleId: string }) => r.roleId === devRoleId).actors).toEqual([
      { type: 'user', id: dev },
    ]);

    // dev: browse var ama project.admin yok → 403 + details; requestId gövdede
    const denied = await c.send(
      'PUT',
      `/projects/${projectId}/roles/${devRoleId}/actors`,
      devCookie,
      { actors: [] },
    );
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({
      code: 'FORBIDDEN',
      details: { permission: 'project.admin', projectId },
      requestId: expect.any(String),
    });

    expect((await c.get('/me/browsable-projects', devCookie)).json()).toEqual({
      all: false,
      projectIds: [],
    }); // stub port: liste boş (M1 ile dolar)
    expect((await c.get('/me/browsable-projects', aliceCookie)).json()).toEqual({ all: true });
    // bilinmeyen kullanıcıya ait olmayan proje: dev başka projeyi göremez → 404
    expect(
      (await c.get(`/projects/${uuidv7()}/permissions/me`, devCookie)).json().permissions,
    ).toEqual([]);
    expect((await c.get(`/projects/${uuidv7()}/roles`, devCookie)).statusCode).toBe(404);
  });

  it('hideAsNotFound:false → every denial is 403', async () => {
    const strict = await createFixture({ hideAsNotFound: false });
    try {
      await strict.provision();
      const outsider = strict.addUser({ email: 'out@acme.test' });
      const cookie = await strict.cookieFor(outsider);
      const res = await strict.app.inject({
        method: 'GET',
        url: `/projects/${uuidv7()}/roles`,
        headers: { cookie: `orbit_sid=${cookie}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.details).toMatchObject({
        permission: 'project.browse',
        reason: 'no_grant',
      });
    } finally {
      await strict.app.close();
    }
  });

  it('suspended member: pipeline answers 403 MEMBERSHIP_SUSPENDED before authz', async () => {
    const suspended = f.addUser({ email: 'sus@acme.test', status: 'suspended' });
    const cookie = await f.cookieFor(suspended);
    const res = await c.get('/permissions', cookie);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('MEMBERSHIP_SUSPENDED');
  });
});
