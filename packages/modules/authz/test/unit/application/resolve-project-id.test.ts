import { ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { createHarness } from '../helpers.js';

/**
 * A6a security delta (LOW) — `resolveProjectId` `ProjectAuthzApi`'nin genel metodu: route şeması (`ProjectIdOrKeySchema`)
 * tek kapı değil; başka modül / CLI ham anahtarla çağırırsa NUL'lu anahtar M1'de `ProjectsReadPort.findByKey` →
 * Postgres 22021 → 500 olurdu. Sözleşme: application girişte aynı şemayla doğrular, tx açılmaz.
 */
describe('resolveProjectId validates its own input (A6a security delta LOW)', () => {
  it.each([
    ['NUL', 'P\u0000X'],
    ['ESC', 'P\u001bX'],
    ['a lone surrogate', 'P\ud800'],
    ['an empty key', ''],
  ])(
    'a key with %s is a ValidationError before any tx (the port never sees it — M1 findByKey would 500 on NUL)',
    async (_, key) => {
      // Arrange
      const h = createHarness();
      const read = h.readCtx();

      // Act
      const run = h.authz.projectAuthz.resolveProjectId(read.ctx, key);

      // Assert
      await expect(run).rejects.toBeInstanceOf(ValidationError);
      expect(read.tx.opened).toBe(0);
    },
  );
});
