import { ConflictError, uuidv7 } from '@orbit/core';
import { AuthzChangedPayloadSchema, type AuthzChange } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { createHarness, type Harness } from '../helpers.js';

/**
 * A6a · BG-39 + BG-29: komut girdisindeki uuid'ler (aktör id, granteeId, creator/lead) harf varyantıyla gelince JS
 * karşılaştırmaları (diff anahtarı, grantKey, Set) onları ayrı kimlik sayıyordu → mevcut aktör için sahte
 * added+removed + `authz.changed`, mevcut grant'in BÜYÜK harf kopyası "yeni" grant, initProject'te aynı kullanıcı iki
 * admin. Sözleşme: contracts `UuidSchema` girdiyi küçük harfe çevirir; diff/event/dönüş değeri kanonik id taşır.
 * (BL-187 projectId/cache anahtarı yüzeyi: `uuid-case.test.ts`.)
 */

function lastChange(h: Harness): AuthzChange | undefined {
  const event = h.outbox.events.at(-1);
  return event ? AuthzChangedPayloadSchema.parse(event.payload).change : undefined;
}

describe('setRoleActors: actor ids are compared and published in canonical lower case (BG-39)', () => {
  it('an existing user actor given in UPPER case is no change: empty diff and no authz.changed', async () => {
    // Arrange — P1 DEV aktörleri: bob, grace
    const h = createHarness();
    const { bob, grace } = h.world.users;

    // Act
    const result = await h.authz.projectAuthz.setRoleActors(
      h.cmd(h.actor('alice')),
      h.world.projects.P1.id,
      h.world.roles.DEV.id,
      {
        actors: [
          { type: 'user', id: bob.toUpperCase() },
          { type: 'user', id: grace },
        ],
      },
    );

    // Assert
    expect({ result, events: h.outbox.events.length }).toEqual({
      result: { added: [], removed: [] },
      events: 0,
    });
  });

  it('a new user actor given in UPPER case is added, returned and published with the lower-case id', async () => {
    // Arrange
    const h = createHarness();
    const { bob, grace, carol } = h.world.users;

    // Act
    const result = await h.authz.projectAuthz.setRoleActors(
      h.cmd(h.actor('alice')),
      h.world.projects.P1.id,
      h.world.roles.DEV.id,
      {
        actors: [
          { type: 'user', id: bob },
          { type: 'user', id: grace },
          { type: 'user', id: carol.toUpperCase() },
        ],
      },
    );

    // Assert
    const change = lastChange(h);
    expect({
      result,
      eventAdded: change?.kind === 'role_actors.replaced' ? change.added : null,
    }).toEqual({
      result: { added: [{ type: 'user', id: carol }], removed: [] },
      eventAdded: [{ type: 'user', id: carol }],
    });
  });
});

describe('grants: granteeId is compared in canonical lower case (BG-39)', () => {
  it('replace with an existing user grant whose granteeId is UPPER case is a no-op: empty diff, same grant id, no event', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.cmd(h.actor('alice'));
    const schemeId = h.world.schemes.Empty.id;
    const erin = h.world.users.erin;
    const grant = await h.authz.grants.add(alice, schemeId, {
      permission: 'worklog.add',
      granteeType: 'user',
      granteeId: erin,
    });
    h.outbox.clear();

    // Act
    const result = await h.authz.grants.replace(alice, schemeId, {
      grants: [{ permission: 'worklog.add', granteeType: 'user', granteeId: erin.toUpperCase() }],
    });

    // Assert
    const after = await h.authz.grants.list(h.ctx(), schemeId);
    expect({ result, grantIds: after.map((g) => g.id), events: h.outbox.events.length }).toEqual({
      result: { added: [], removed: [] },
      grantIds: [grant.id],
      events: 0,
    });
  });

  it('add of an UPPER-case copy of an existing user grant → ConflictError GRANT_EXISTS pointing at the existing grant', async () => {
    // Arrange
    const h = createHarness();
    const alice = h.cmd(h.actor('alice'));
    const schemeId = h.world.schemes.Empty.id;
    const erin = h.world.users.erin;
    const grant = await h.authz.grants.add(alice, schemeId, {
      permission: 'worklog.add',
      granteeType: 'user',
      granteeId: erin,
    });

    // Act
    const run = h.authz.grants.add(alice, schemeId, {
      permission: 'worklog.add',
      granteeType: 'user',
      granteeId: erin.toUpperCase(),
    });

    // Assert
    await expect(run).rejects.toBeInstanceOf(ConflictError);
    await expect(run).rejects.toMatchObject({
      details: { reason: 'GRANT_EXISTS', grantId: grant.id },
    });
  });
});

describe('initProject: creator/lead ids are deduplicated in canonical lower case (BG-29)', () => {
  it('creatorId in UPPER case and the same leadId in lower case yield one lower-case admin', async () => {
    // Arrange
    const h = createHarness();
    const carol = h.world.users.carol;
    const projectId = uuidv7();

    // Act
    const result = await h.authz.projectAuthz.initProject(h.cmd(h.actor('carol')), {
      projectId,
      creatorId: carol.toUpperCase(),
      leadId: carol,
    });

    // Assert
    const change = lastChange(h);
    expect({
      adminUserIds: result.adminUserIds,
      eventAdminUserIds: change?.kind === 'project.initialized' ? change.adminUserIds : null,
    }).toEqual({ adminUserIds: [carol], eventAdminUserIds: [carol] });
  });
});
