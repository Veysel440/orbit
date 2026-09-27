import { ForbiddenError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import { AUTHZ_EVENTS, AuthzChangedPayloadSchema } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { createHarness, type Harness } from '../helpers.js';

/**
 * A6b · BG-30 (K5 → a): `assignScheme` bugün HERHANGİ bir uuid'ye atama yazar (varlık kontrolü yok; M1'e kadar stub
 * port'ta "bilinen proje" = atamalı uuid) → tenant admin bilinen proje kümesini ve `gen:p` yüzeyini sınırsız büyütür.
 *
 * Sözleşme: tavan tenant başına 1 000 atama satırı, YALNIZCA yeni atamada (mevcut satır yok VE `schemeId !== null`);
 * denetim yetki + girdi + `requireScheme`'den SONRA, upsert'ten ÖNCE. Tavanda red: 422 `ValidationError`
 * `{ path: 'projectId', code: 'limit' }`, satır yazılmaz, event yok. Var olan atamanın başka şemaya taşınması, aynı
 * şemaya no-op, `schemeId: null` (kaldırma) tavandan etkilenmez. `initProject` (M1 yolu) tavansız.
 *
 * Tohum: in-memory store'un `assignments` Map'ine doğrudan (hızlı; komut yolu değil). Dünyada P2 (Locked) ve
 * P3 (Empty) zaten atamalı; dolgu satırları deterministik id'lerle kalan sayıyı tamamlar.
 */

const CAP = 1000;
const AT = new Date('2026-09-15T10:00:00.000Z');

/** Dolgu proje id'si: deterministik uuidv7 biçimi (`i` 1-tabanlı). */
const fillerId = (i: number): string =>
  `0199b000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;

function assignmentCount(h: Harness, tenantId = h.world.tenantId): number {
  return [...h.store.assignments.values()].filter((row) => row.tenantId === tenantId).length;
}

/** Tenant'ın atama satırı sayısını `total`'e tamamlar (dünyanın mevcut atamaları dahil). */
function fillAssignments(h: Harness, total: number, tenantId = h.world.tenantId): void {
  const schemeId = h.world.schemes.Empty.id;
  const missing = total - assignmentCount(h, tenantId);
  for (let i = 1; i <= missing; i += 1) {
    const projectId = fillerId(i);
    h.store.assignments.set(`${tenantId}:${projectId}`, {
      tenantId,
      projectId,
      schemeId,
      assignedAt: AT,
      assignedBy: null,
    });
  }
}

function rejection(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => {
      throw new Error('red bekleniyordu; atama kabul edildi');
    },
    (error: unknown) => error,
  );
}

const changesOf = (h: Harness) => h.outbox.ofType(AUTHZ_EVENTS.changed);

describe('assignScheme: per-tenant assignment cap on NEW assignments (BG-30)', () => {
  it('at 1 000 assignments a new project → ValidationError (path projectId, code limit); no row, no event', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const projectId = uuidv7();
    const eventsBefore = h.outbox.events.length;

    // Act
    const error = await rejection(
      h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), projectId, {
        schemeId: h.world.schemes.Locked.id,
      }),
    );

    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues).toEqual([
      { path: 'projectId', code: 'limit', message: expect.any(String) },
    ]);
    expect(h.store.assignments.has(`${h.world.tenantId}:${projectId}`)).toBe(false);
    expect(assignmentCount(h)).toBe(CAP);
    expect(h.outbox.events).toHaveLength(eventsBefore);
  });

  it('at 999 assignments a new project is accepted (boundary): the 1 000th row is written with exactly one authz.changed', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP - 1);
    const projectId = uuidv7();
    const scheme = h.world.schemes.Locked.id;

    // Act
    const result = await h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), projectId, {
      schemeId: scheme,
    });

    // Assert
    expect(result).toEqual({ schemeId: scheme, inherited: false });
    expect(assignmentCount(h)).toBe(CAP);
    expect(changesOf(h).map((e) => AuthzChangedPayloadSchema.parse(e.payload).change)).toEqual([
      { kind: 'project_scheme.assigned', projectId, schemeId: scheme, previousSchemeId: null },
    ]);
  });

  it('at the cap, moving an assigned project to another scheme is accepted and emits authz.changed; the count stays 1 000', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const p2 = h.world.projects.P2.id;
    const { Locked, Empty } = h.world.schemes;

    // Act
    const result = await h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), p2, {
      schemeId: Empty.id,
    });

    // Assert
    expect(result).toEqual({ schemeId: Empty.id, inherited: false });
    expect(assignmentCount(h)).toBe(CAP);
    expect(changesOf(h).map((e) => AuthzChangedPayloadSchema.parse(e.payload).change)).toEqual([
      {
        kind: 'project_scheme.assigned',
        projectId: p2,
        schemeId: Empty.id,
        previousSchemeId: Locked.id,
      },
    ]);
  });

  it('at the cap, an UPPER-case id of an assigned project is a move, not a new assignment (accepted)', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const p2 = h.world.projects.P2.id;

    // Act
    const result = await h.authz.projectAuthz.assignScheme(
      h.cmd(h.actor('alice')),
      p2.toUpperCase(),
      { schemeId: h.world.schemes.Empty.id },
    );

    // Assert
    expect(result).toEqual({ schemeId: h.world.schemes.Empty.id, inherited: false });
    expect(assignmentCount(h)).toBe(CAP);
  });

  it('at the cap, re-assigning the same scheme is a no-op: no error, no event', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const eventsBefore = h.outbox.events.length;

    // Act
    const result = await h.authz.projectAuthz.assignScheme(
      h.cmd(h.actor('alice')),
      h.world.projects.P2.id,
      { schemeId: h.world.schemes.Locked.id },
    );

    // Assert
    expect(result).toEqual({ schemeId: h.world.schemes.Locked.id, inherited: false });
    expect(h.outbox.events).toHaveLength(eventsBefore);
    expect(assignmentCount(h)).toBe(CAP);
  });

  it('at the cap, schemeId null removes an assignment (count 999) with one authz.changed', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const p2 = h.world.projects.P2.id;

    // Act
    const result = await h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), p2, {
      schemeId: null,
    });

    // Assert
    expect(result).toEqual({ schemeId: h.world.schemes.Default.id, inherited: true });
    expect(assignmentCount(h)).toBe(CAP - 1);
    expect(changesOf(h).map((e) => AuthzChangedPayloadSchema.parse(e.payload).change)).toEqual([
      {
        kind: 'project_scheme.assigned',
        projectId: p2,
        schemeId: null,
        previousSchemeId: h.world.schemes.Locked.id,
      },
    ]);
  });

  it('at the cap, schemeId null for an unassigned project is a no-op (not capped): inherited default, no event', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const eventsBefore = h.outbox.events.length;

    // Act
    const result = await h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), uuidv7(), {
      schemeId: null,
    });

    // Assert
    expect(result).toEqual({ schemeId: h.world.schemes.Default.id, inherited: true });
    expect(h.outbox.events).toHaveLength(eventsBefore);
    expect(assignmentCount(h)).toBe(CAP);
  });

  it('after a removal at the cap, one new assignment fits again (999 → 1 000) and the next is refused', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const alice = h.cmd(h.actor('alice'));
    await h.authz.projectAuthz.assignScheme(alice, h.world.projects.P3.id, { schemeId: null });
    const fits = uuidv7();
    const overflow = uuidv7();

    // Act
    const accepted = await h.authz.projectAuthz.assignScheme(alice, fits, {
      schemeId: h.world.schemes.Locked.id,
    });
    const refused = await rejection(
      h.authz.projectAuthz.assignScheme(alice, overflow, { schemeId: h.world.schemes.Locked.id }),
    );

    // Assert
    expect(accepted).toEqual({ schemeId: h.world.schemes.Locked.id, inherited: false });
    expect(refused).toBeInstanceOf(ValidationError);
    expect(assignmentCount(h)).toBe(CAP);
  });

  it('another tenant’s 1 000 assignments do not consume this tenant’s cap', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP, uuidv7());
    const projectId = uuidv7();

    // Act
    const result = await h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), projectId, {
      schemeId: h.world.schemes.Locked.id,
    });

    // Assert
    expect(result).toEqual({ schemeId: h.world.schemes.Locked.id, inherited: false });
  });

  it('at the cap, order is kept: a non-admin still gets ForbiddenError and an unknown scheme still gets NotFoundError', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);

    // Act
    const byMember = await rejection(
      h.authz.projectAuthz.assignScheme(h.cmd(h.actor('bob')), uuidv7(), {
        schemeId: h.world.schemes.Locked.id,
      }),
    );
    const unknownScheme = await rejection(
      h.authz.projectAuthz.assignScheme(h.cmd(h.actor('alice')), uuidv7(), { schemeId: uuidv7() }),
    );

    // Assert
    expect(byMember).toBeInstanceOf(ForbiddenError);
    expect(unknownScheme).toBeInstanceOf(NotFoundError);
  });

  it('initProject (M1 path) is not capped: at 1 000 assignments it still assigns the default scheme', async () => {
    // Arrange
    const h = createHarness();
    fillAssignments(h, CAP);
    const projectId = uuidv7();
    const creator = h.world.users.carol;

    // Act
    const result = await h.authz.projectAuthz.initProject(
      h.cmd({ userId: creator, kind: 'user' }),
      {
        projectId,
        creatorId: creator,
      },
    );

    // Assert
    expect(result).toEqual({ schemeId: h.world.schemes.Default.id, adminUserIds: [creator] });
    expect(assignmentCount(h)).toBe(CAP + 1);
  });
});
