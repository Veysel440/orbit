import { ForbiddenError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { RESET_DB_NAME_RE, assertResetDatabase, assertResetEnv } from '../../src/cli/reset-core.js';

/**
 * BL-22 (K-10): `db:reset` yalnızca dev/test DB'sini sıfırlar. Saf guard'lar: ortam (prod her durumda ret,
 * `ORBIT_CONFIRM_RESET` tam olarak `yes`) ve DB adı (`orbit_dev|orbit_test` + isteğe bağlı tek `_<a-z0-9>` son eki).
 * DB adı URL'den değil bağlantının `current_database()`'inden gelir — o yol integration'da
 * (`test/integration/reset.test.ts`).
 */
describe('db:reset guards (BL-22 / K-10)', () => {
  describe('assertResetDatabase', () => {
    it('declares the allowed name pattern as orbit_(dev|test) with an optional single _<a-z0-9> suffix', () => {
      // Assert
      expect(RESET_DB_NAME_RE.source).toBe('^orbit_(dev|test)(_[a-z0-9]+)?$');
      expect(RESET_DB_NAME_RE.flags).toBe('');
    });

    it.each(['orbit_dev', 'orbit_test', 'orbit_test_reset', 'orbit_dev_a1'])(
      'accepts dev/test database name %s',
      (name) => {
        // Act
        const act = (): void => assertResetDatabase(name);

        // Assert
        expect(RESET_DB_NAME_RE.test(name)).toBe(true);
        expect(act).not.toThrow();
      },
    );

    it.each([
      ['production database', 'orbit_prod'],
      ['maintenance database', 'postgres'],
      ['suffix without underscore', 'orbit_dev2'],
      ['hyphenated suffix', 'orbit_test-x'],
      ['upper-case name', 'ORBIT_DEV'],
      ['prefixed name', 'xorbit_dev'],
      ['empty suffix', 'orbit_dev_'],
      ['two suffix segments', 'orbit_test_reset_x'],
      ['empty name', ''],
    ])('rejects %s (%s)', (_label, name) => {
      // Act
      const act = (): void => assertResetDatabase(name);

      // Assert
      expect(RESET_DB_NAME_RE.test(name)).toBe(false);
      expect(act).toThrow(Error);
    });
  });

  describe('assertResetEnv', () => {
    it.each([
      ['development', { NODE_ENV: 'development', ORBIT_CONFIRM_RESET: 'yes' }],
      ['test', { NODE_ENV: 'test', ORBIT_CONFIRM_RESET: 'yes' }],
      ['NODE_ENV unset', { ORBIT_CONFIRM_RESET: 'yes' }],
    ])('allows a confirmed reset outside production (%s)', (_label, env) => {
      // Act
      const act = (): void => assertResetEnv(env);

      // Assert
      expect(act).not.toThrow();
    });

    it('rejects production even when the reset is confirmed and the target name (orbit_dev) is allowed', () => {
      // Arrange — ad guard'ı tek başına geçer; ret ortamdan gelmeli
      const env = { NODE_ENV: 'production', ORBIT_CONFIRM_RESET: 'yes' };
      expect(() => assertResetDatabase('orbit_dev')).not.toThrow();

      // Act
      const act = (): void => assertResetEnv(env);

      // Assert
      expect(act).toThrow(Error);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['upper-case YES', 'YES'],
      ['numeric 1', '1'],
      ['true', 'true'],
      ['padded', ' yes'],
    ])('rejects an unconfirmed reset (ORBIT_CONFIRM_RESET %s)', (_label, confirm) => {
      // Arrange
      const env = { NODE_ENV: 'development', ORBIT_CONFIRM_RESET: confirm };

      // Act
      const act = (): void => assertResetEnv(env);

      // Assert
      expect(act).toThrow(Error);
    });

    // A5a review (security LOW): NODE_ENV yalnızca tanımsız / development / test (trim + küçük harf) geçer —
    // yazım/kısaltma/boşluk farkı ya da başka bir ortam adı prod guard'ını atlatamaz
    it.each([
      ['capitalised Production', 'Production'],
      ['abbreviation prod', 'prod'],
      ['trailing space', 'production '],
      ['other environment staging', 'staging'],
    ])(
      'rejects a confirmed reset when NODE_ENV is not development/test (%s) with a ForbiddenError naming NODE_ENV',
      (_label, nodeEnv) => {
        // Arrange
        const env = { NODE_ENV: nodeEnv, ORBIT_CONFIRM_RESET: 'yes' };

        // Act
        const act = (): void => assertResetEnv(env);

        // Assert
        expect(act).toThrow(ForbiddenError);
        expect(act).toThrow(/NODE_ENV/);
      },
    );

    it.each([
      ['capitalised Development', 'Development'],
      ['padded test', ' test '],
    ])('normalises NODE_ENV with trim + lower-case before allowing (%s)', (_label, nodeEnv) => {
      // Arrange
      const env = { NODE_ENV: nodeEnv, ORBIT_CONFIRM_RESET: 'yes' };

      // Act
      const act = (): void => assertResetEnv(env);

      // Assert
      expect(act).not.toThrow();
    });
  });
});
