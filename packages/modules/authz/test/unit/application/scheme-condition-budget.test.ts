import { ValidationError, uuidv7 } from '@orbit/core';
import type { GrantCondition } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { normalizeCondition, type Grant } from '../../../src/index.js';
import { conditionOfBytes, fillAt } from '../condition-bytes.js';
import { createHarness, type Harness } from '../helpers.js';

/**
 * A3 · K-49 / BL-175 — komutlar scheme başına toplam koşul bütçesini (256 KiB) uygular:
 *  - `grants.add`: mevcut + yeni
 *  - `grants.replace`: sonuç kümesi = mevcut − çıkan + eklenen
 *  - `schemes.create({ copyFromSchemeId })`: kopyalanan küme (kaynak bütçeyi aşan ESKİ veri olabilir)
 * Aşım → 422 (`grants` / `limit`) ve HİÇBİR ŞEY yazılmaz (grant/scheme sayısı değişmez, outbox event yok).
 * Grant başına tavan 16 KiB (CONDITION_MAX_BYTES) → bütçe = 16 dolu grant; aşım için 17. koşullu grant gerekir.
 */
const FULL = 16 * 1024;
const HALF = 8 * 1024;
const fullSizes = (n: number) => Array.from({ length: n }, () => FULL);

function spec(condition: GrantCondition[]) {
  return { permission: 'issue.edit' as const, granteeType: 'assignee' as const, condition };
}

const specsOf = (sizes: readonly number[], offset = 0) =>
  sizes.map((size, i) => spec(conditionOfBytes(size, fillAt(offset + i))));

/** Komut yolunu atlayan satırlar (eski veri / doğrudan repo) — bütçeyi aşan kaynak da yazılabilir. */
async function seedGrants(h: Harness, schemeId: string, sizes: readonly number[]): Promise<void> {
  const grants: Grant[] = sizes.map((size, i) => ({
    id: uuidv7(),
    schemeId,
    permission: 'issue.edit',
    granteeType: 'assignee',
    granteeId: null,
    condition: normalizeCondition(conditionOfBytes(size, fillAt(i))),
    createdAt: h.clock.now(),
    createdBy: null,
  }));
  await h.repo.grants.insertMany(h.ctx(), grants);
}

async function rejection(run: Promise<unknown>): Promise<ValidationError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ValidationError) return error;
    throw error;
  }
  throw new Error('ValidationError bekleniyordu; komut bütçe aşımını kabul etti');
}

const budgetIssue = [expect.objectContaining({ path: 'grants', code: 'limit' })];

describe('grants.add: scheme condition budget (K-49)', () => {
  it('rejects with 422 when existing conditions plus the new one exceed the budget; nothing is written', async () => {
    // Arrange: mevcut 15 × 16 KiB + 8 KiB = 253 952; yeni 8 193 → 262 145
    const h = createHarness();
    const schemeId = h.world.schemes.Empty.id;
    await seedGrants(h, schemeId, [...fullSizes(15), HALF]);

    // Act
    const error = await rejection(
      h.authz.grants.add(h.cmd(h.actor('alice')), schemeId, spec(conditionOfBytes(HALF + 1, 'z'))),
    );

    // Assert
    expect(error.issues).toEqual(budgetIssue);
    expect(await h.repo.grants.count(h.ctx(), schemeId)).toBe(16);
    expect(h.outbox.events).toHaveLength(0);
  });

  it('accepts the grant that lands the scheme exactly on the budget', async () => {
    // Arrange
    const h = createHarness();
    const schemeId = h.world.schemes.Empty.id;
    await seedGrants(h, schemeId, [...fullSizes(15), HALF]);

    // Act
    const added = await h.authz.grants.add(
      h.cmd(h.actor('alice')),
      schemeId,
      spec(conditionOfBytes(HALF, 'z')),
    );

    // Assert
    expect(added.schemeId).toBe(schemeId);
    expect(await h.repo.grants.count(h.ctx(), schemeId)).toBe(17);
  });
});

describe('grants.replace: budget applies to the resulting set (K-49)', () => {
  it('keeping 16 full grants and adding one small condition is rejected; nothing is written', async () => {
    // Arrange
    const h = createHarness();
    const schemeId = h.world.schemes.Empty.id;
    await seedGrants(h, schemeId, fullSizes(16));
    const desired = [...specsOf(fullSizes(16)), spec([{ field: 'priority', in: ['low'] }])];

    // Act
    const error = await rejection(
      h.authz.grants.replace(h.cmd(h.actor('alice')), schemeId, { grants: desired }),
    );

    // Assert
    expect(error.issues).toEqual(budgetIssue);
    expect(await h.repo.grants.count(h.ctx(), schemeId)).toBe(16);
    expect(h.outbox.events).toHaveLength(0);
  });

  it('a set exactly on the budget is accepted', async () => {
    // Arrange
    const h = createHarness();
    const schemeId = h.world.schemes.Empty.id;

    // Act
    const result = await h.authz.grants.replace(h.cmd(h.actor('alice')), schemeId, {
      grants: specsOf([...fullSizes(15), HALF, HALF]),
    });

    // Assert
    expect(result.added).toHaveLength(17);
  });

  it('a set one byte over the budget is rejected; nothing is written', async () => {
    // Arrange
    const h = createHarness();
    const schemeId = h.world.schemes.Empty.id;

    // Act
    const error = await rejection(
      h.authz.grants.replace(h.cmd(h.actor('alice')), schemeId, {
        grants: specsOf([...fullSizes(15), HALF, HALF + 1]),
      }),
    );

    // Assert
    expect(error.issues).toEqual(budgetIssue);
    expect(await h.repo.grants.count(h.ctx(), schemeId)).toBe(0);
    expect(h.outbox.events).toHaveLength(0);
  });

  it('removing enough legacy over-budget grants is accepted (current − removed, not current + added)', async () => {
    // Arrange: eski veri 15 × 16 KiB + 8 192 + 8 193 (bütçe + 1)
    const h = createHarness();
    const schemeId = h.world.schemes.Empty.id;
    await seedGrants(h, schemeId, [...fullSizes(15), HALF, HALF + 1]);

    // Act
    const result = await h.authz.grants.replace(h.cmd(h.actor('alice')), schemeId, {
      grants: specsOf(fullSizes(10)),
    });

    // Assert
    expect({ added: result.added.length, removed: result.removed.length }).toEqual({
      added: 0,
      removed: 7,
    });
    expect(await h.repo.grants.count(h.ctx(), schemeId)).toBe(10);
  });
});

describe('schemes.create copyFromSchemeId: budget applies to the copied set (K-49)', () => {
  async function legacyScheme(h: Harness, sizes: readonly number[]): Promise<string> {
    const id = uuidv7();
    const now = h.clock.now();
    await h.repo.schemes.insert(h.ctx(), {
      id,
      name: `Legacy ${id.slice(-6)}`,
      description: null,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    });
    await seedGrants(h, id, sizes);
    return id;
  }

  it('copying an over-budget legacy scheme → 422; no scheme, no grants, no outbox event', async () => {
    // Arrange
    const h = createHarness();
    const sourceId = await legacyScheme(h, [...fullSizes(15), HALF, HALF + 1]);
    const before = { schemes: h.store.schemes.size, grants: h.store.grants.size };

    // Act
    const error = await rejection(
      h.authz.schemes.create(h.cmd(h.actor('alice')), {
        name: 'Copy of legacy',
        copyFromSchemeId: sourceId,
      }),
    );

    // Assert
    expect(error.issues).toEqual(budgetIssue);
    expect({ schemes: h.store.schemes.size, grants: h.store.grants.size }).toEqual(before);
    expect(h.outbox.events).toHaveLength(0);
  });

  it('copying a scheme exactly on the budget succeeds with all grants', async () => {
    // Arrange
    const h = createHarness();
    const sourceId = await legacyScheme(h, fullSizes(16));

    // Act
    const created = await h.authz.schemes.create(h.cmd(h.actor('alice')), {
      name: 'Copy at budget',
      copyFromSchemeId: sourceId,
    });

    // Assert
    expect(await h.repo.grants.count(h.ctx(), created.id)).toBe(16);
  });
});
