import { NotFoundError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import type { AuthzRepository } from '../../../src/testing/index.js';
import { createHarness } from '../helpers.js';

/**
 * A3 · BL-189 (arch MAJOR-2 + sec LOW + db LOW): koşul bütçesi ve `MAX_GRANTS_PER_SCHEME` check-then-act yarışı.
 * Sözleşme: `grants.add` ve `grants.replace` scheme'i `repo.schemes.findByIdForUpdate` ile alır (Drizzle:
 * `SELECT … FOR NO KEY UPDATE`) ve bunu `grants.listForScheme`'den ÖNCE yapar → aynı scheme'e eşzamanlı iki yazım
 * sıralanır; ikincisi birincinin commit'ini görerek bütçe/sayı kontrolü yapar. Gerçek kilit davranışı:
 * `test/integration/grants.concurrency.test.ts`.
 */

/** Repository dekoratörü: kilitli okuma ve grant listesi çağrılarını sırasıyla kaydeder. */
function recordingSchemeLock(log: string[]) {
  return (inner: AuthzRepository): AuthzRepository => ({
    ...inner,
    schemes: {
      ...inner.schemes,
      async findByIdForUpdate(ctx, schemeId) {
        log.push(`schemes.findByIdForUpdate:${schemeId}`);
        return inner.schemes.findByIdForUpdate(ctx, schemeId);
      },
    },
    grants: {
      ...inner.grants,
      async listForScheme(ctx, schemeId) {
        log.push(`grants.listForScheme:${schemeId}`);
        return inner.grants.listForScheme(ctx, schemeId);
      },
    },
  });
}

describe('grants.add / grants.replace lock the scheme row before reading its grants (BL-189)', () => {
  it('grants.add reads the scheme once with findByIdForUpdate, before listForScheme', async () => {
    // Arrange
    const log: string[] = [];
    const h = createHarness({ wrapRepo: recordingSchemeLock(log) });
    const schemeId = h.world.schemes.Empty.id;

    // Act
    await h.authz.grants.add(h.cmd(h.actor('alice')), schemeId, {
      permission: 'issue.edit',
      granteeType: 'assignee',
    });

    // Assert
    expect(log).toEqual([
      `schemes.findByIdForUpdate:${schemeId}`,
      `grants.listForScheme:${schemeId}`,
    ]);
  });

  it('grants.replace reads the scheme once with findByIdForUpdate, before listForScheme', async () => {
    // Arrange
    const log: string[] = [];
    const h = createHarness({ wrapRepo: recordingSchemeLock(log) });
    const schemeId = h.world.schemes.Empty.id;

    // Act
    await h.authz.grants.replace(h.cmd(h.actor('alice')), schemeId, {
      grants: [{ permission: 'issue.edit', granteeType: 'assignee' }],
    });

    // Assert
    expect(log).toEqual([
      `schemes.findByIdForUpdate:${schemeId}`,
      `grants.listForScheme:${schemeId}`,
    ]);
  });

  it('grants.add on an unknown scheme answers NotFoundError from the locked read', async () => {
    // Arrange
    const log: string[] = [];
    const h = createHarness({ wrapRepo: recordingSchemeLock(log) });
    const unknown = '0199aaaa-bbbb-7ccc-addd-eeeeffffaaaa';

    // Act
    const run = h.authz.grants.add(h.cmd(h.actor('alice')), unknown, {
      permission: 'issue.edit',
      granteeType: 'assignee',
    });

    // Assert
    await expect(run).rejects.toBeInstanceOf(NotFoundError);
    expect(log).toEqual([`schemes.findByIdForUpdate:${unknown}`]);
  });
});
