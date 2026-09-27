import { uuidv7 } from '@orbit/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * A6a · BG-39 + BG-29 (HTTP yüzeyi): route param'ı/gövdedeki uuid harf varyantıyla gelince uygulama onu başka
 * kimlik sayıyordu. `DELETE /groups/:id/members/<UPPER>` mevcut üyede 404, `PUT …/actors` BÜYÜK harfli mevcut aktörde
 * sahte added+removed (in-memory kimlik portunda BÜYÜK harf bulunamadığı için bugün 422). Sözleşme: route param
 * şemaları ve gövde şemaları `UuidSchema` ile küçük harfe çevirir.
 */
describe('HTTP: UPPER-case uuids address the same member/actor (BG-39)', () => {
  let f: Fixture;
  let admin: Awaited<ReturnType<Fixture['sessionFor']>>;
  let bob: string;

  beforeEach(async () => {
    f = await createFixture();
    admin = await f.sessionFor(f.addUser({ email: 'alice@acme.test', isTenantAdmin: true }));
    bob = f.addUser({ email: 'bob@acme.test' });
  });
  afterEach(() => f.app.close());

  const send = (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    f.app.inject({
      method,
      url,
      cookies: admin.cookies,
      headers: admin.csrf,
      ...(payload === undefined ? {} : { payload }),
    });

  it('DELETE /groups/:id/members/<UPPER-case userId> of an existing member → 204 and the membership row is gone', async () => {
    // Arrange
    const created = await send('POST', '/groups', { name: 'qa' });
    const groupId = created.json().id as string;
    expect((await send('POST', `/groups/${groupId}/members`, { userId: bob })).statusCode).toBe(
      204,
    );

    // Act
    const response = await send('DELETE', `/groups/${groupId}/members/${bob.toUpperCase()}`);

    // Assert
    expect({
      status: response.statusCode,
      members: [...f.store.groupMembers.values()].filter((m) => m.groupId === groupId).length,
    }).toEqual({ status: 204, members: 0 });
  });

  it('PUT /projects/:projectId/roles/:roleId/actors with an existing actor in UPPER case → 200 with empty added/removed', async () => {
    // Arrange
    const { roleIds } = await f.provision();
    const projectId = uuidv7();
    const url = `/projects/${projectId}/roles/${roleIds.developer}/actors`;
    const first = await send('PUT', url, { actors: [{ type: 'user', id: bob }] });
    expect(first.json()).toEqual({ added: [{ type: 'user', id: bob }], removed: [] });

    // Act
    const response = await send('PUT', url, { actors: [{ type: 'user', id: bob.toUpperCase() }] });

    // Assert
    expect({ status: response.statusCode, body: response.json() }).toEqual({
      status: 200,
      body: { added: [], removed: [] },
    });
  });
});
