import { describe, expect, it } from 'vitest';

import { withEnvs, type ContractRunner } from '../../src/testing/contract.js';

/**
 * A2 review (db, Düşük) — "teardown hatası asıl hatayı gizliyor". Sözleşme harness'ının ortam yaşam döngüsü
 * (`withEnvs`) kilidi, DB'siz: senaryo hatası teardown hatasıyla EZİLMEZ (ikisi de varsa `AggregateError`, asıl hata
 * `errors[0]`), `another()` ile kurulan ek ortamlar dahil HER ortam kuruluşun TERS sırasıyla sökülür, bir teardown
 * fırlasa da kalanlar sökülür, `setup()` fırlatırsa o ortam listeye girmez. Eski gövde
 * (`try { run(env) } finally { teardown(env) }`) bu dosyada kırmızıdır.
 *
 * Sahte runner: sayaçlı `setup` (env = `{ id: n }`, 1'den başlar), `teardown` çağrı sırasını kaydeder; hatalar
 * nesne kimliğiyle (`toBe`) karşılaştırılır, mesaja bağlanılmaz.
 */

interface FakeEnv {
  readonly id: number;
}

interface FakeRunnerOptions {
  /** `id` → o ortamın teardown'unda fırlatılacak hata. */
  teardownErrors?: ReadonlyMap<number, Error>;
  /** `n`. setup çağrısında (1'den) fırlatılacak hata; o ortam kurulmaz. */
  setupError?: { readonly atCall: number; readonly error: Error };
  /** `false` → runner'da `teardown` tanımsız. */
  withTeardown?: boolean;
}

interface FakeRunner {
  runner: ContractRunner<FakeEnv>;
  /** Başarıyla kurulan ortamlar, kuruluş sırasıyla. */
  readonly setUp: FakeEnv[];
  /** Teardown'a verilen ortamların `id`'leri, çağrı sırasıyla (fırlatanlar dahil). */
  readonly tornDown: number[];
}

function fakeRunner(options: FakeRunnerOptions = {}): FakeRunner {
  const setUp: FakeEnv[] = [];
  const tornDown: number[] = [];
  let calls = 0;
  const setup = (): Promise<FakeEnv> => {
    calls += 1;
    if (options.setupError && options.setupError.atCall === calls) {
      return Promise.reject(options.setupError.error);
    }
    const env: FakeEnv = { id: calls };
    setUp.push(env);
    return Promise.resolve(env);
  };
  const teardown = (env: FakeEnv): Promise<void> => {
    tornDown.push(env.id);
    const error = options.teardownErrors?.get(env.id);
    return error ? Promise.reject(error) : Promise.resolve();
  };
  const runner: ContractRunner<FakeEnv> =
    options.withTeardown === false
      ? { impl: 'in-memory', setup }
      : { impl: 'in-memory', setup, teardown };
  return { runner, setUp, tornDown };
}

/** Promise'in red sebebini döndürür; resolve olursa testi düşürür. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected promise to reject, but it resolved');
}

describe('withEnvs — contract harness env lifecycle', () => {
  describe('error reporting', () => {
    it('resolves and tears the single env down once when neither scenario nor teardown fails', async () => {
      // Arrange
      const fake = fakeRunner();

      // Act
      await withEnvs(fake.runner, () => Promise.resolve());

      // Assert
      expect(fake.tornDown).toEqual([1]);
    });

    it('rethrows the scenario error itself (not wrapped) when only the scenario fails', async () => {
      // Arrange
      const scenarioError = new Error('scenario');
      const fake = fakeRunner();

      // Act
      const thrown = await rejectionOf(withEnvs(fake.runner, () => Promise.reject(scenarioError)));

      // Assert
      expect(thrown).toBe(scenarioError);
      expect(fake.tornDown).toEqual([1]);
    });

    it('throws AggregateError with the scenario error first when scenario and teardown both fail (teardown does not mask it)', async () => {
      // Arrange
      const scenarioError = new Error('scenario');
      const teardownError = new Error('teardown');
      const fake = fakeRunner({ teardownErrors: new Map([[1, teardownError]]) });

      // Act
      const thrown = await rejectionOf(withEnvs(fake.runner, () => Promise.reject(scenarioError)));

      // Assert
      expect(thrown).toBeInstanceOf(AggregateError);
      const { errors } = thrown as AggregateError;
      expect(errors).toHaveLength(2);
      expect(errors[0]).toBe(scenarioError);
      expect(errors[1]).toBe(teardownError);
    });

    it('lists every teardown error after the scenario error, in teardown (reverse setup) order', async () => {
      // Arrange
      const scenarioError = new Error('scenario');
      const teardownError1 = new Error('teardown env 1');
      const teardownError2 = new Error('teardown env 2');
      const fake = fakeRunner({
        teardownErrors: new Map([
          [1, teardownError1],
          [2, teardownError2],
        ]),
      });

      // Act
      const thrown = await rejectionOf(
        withEnvs(fake.runner, async (_env, another) => {
          await another();
          throw scenarioError;
        }),
      );

      // Assert
      expect(thrown).toBeInstanceOf(AggregateError);
      const { errors } = thrown as AggregateError;
      expect(errors).toHaveLength(3);
      expect(errors[0]).toBe(scenarioError);
      expect(errors[1]).toBe(teardownError2);
      expect(errors[2]).toBe(teardownError1);
    });

    it('throws the teardown error itself when only teardown fails', async () => {
      // Arrange
      const teardownError = new Error('teardown');
      const fake = fakeRunner({ teardownErrors: new Map([[1, teardownError]]) });

      // Act
      const thrown = await rejectionOf(withEnvs(fake.runner, () => Promise.resolve()));

      // Assert
      expect(thrown).toBe(teardownError);
    });

    it('throws the first teardown error (in teardown order) when several teardowns fail and the scenario passed', async () => {
      // Arrange
      const teardownError1 = new Error('teardown env 1');
      const teardownError2 = new Error('teardown env 2');
      const fake = fakeRunner({
        teardownErrors: new Map([
          [1, teardownError1],
          [2, teardownError2],
        ]),
      });

      // Act
      const thrown = await rejectionOf(
        withEnvs(fake.runner, async (_env, another) => {
          await another();
        }),
      );

      // Assert — söküm sırası [2, 1] → ilk teardown hatası env 2'ninki
      expect(thrown).toBe(teardownError2);
    });
  });

  describe('teardown coverage and order', () => {
    it('tears down every env including those created via another(), in reverse setup order', async () => {
      // Arrange
      const fake = fakeRunner();

      // Act
      await withEnvs(fake.runner, async (_env, another) => {
        await another();
        await another();
      });

      // Assert
      expect(fake.setUp.map((env) => env.id)).toEqual([1, 2, 3]);
      expect(fake.tornDown).toEqual([3, 2, 1]);
    });

    it('passes the scenario the same env objects that setup produced (first env and another() results)', async () => {
      // Arrange
      const fake = fakeRunner();
      const seen: FakeEnv[] = [];

      // Act
      await withEnvs(fake.runner, async (env, another) => {
        seen.push(env, await another());
      });

      // Assert
      expect(seen).toHaveLength(2);
      expect(seen[0]).toBe(fake.setUp[0]);
      expect(seen[1]).toBe(fake.setUp[1]);
    });

    it('still tears down the remaining envs when one teardown throws', async () => {
      // Arrange
      const teardownError = new Error('teardown env 2');
      const fake = fakeRunner({ teardownErrors: new Map([[2, teardownError]]) });

      // Act
      const thrown = await rejectionOf(
        withEnvs(fake.runner, async (_env, another) => {
          await another();
          await another();
        }),
      );

      // Assert
      expect(thrown).toBe(teardownError);
      expect(fake.tornDown).toEqual([3, 2, 1]);
    });

    it('tears down every env (reverse order) when the scenario fails after creating extra envs', async () => {
      // Arrange
      const scenarioError = new Error('scenario');
      const fake = fakeRunner();

      // Act
      const thrown = await rejectionOf(
        withEnvs(fake.runner, async (_env, another) => {
          await another();
          throw scenarioError;
        }),
      );

      // Assert
      expect(thrown).toBe(scenarioError);
      expect(fake.tornDown).toEqual([2, 1]);
    });
  });

  describe('setup failures', () => {
    it('propagates a failing another() setup, skips that env and tears down the envs set up before it', async () => {
      // Arrange
      const setupError = new Error('setup #3');
      const fake = fakeRunner({ setupError: { atCall: 3, error: setupError } });

      // Act
      const thrown = await rejectionOf(
        withEnvs(fake.runner, async (_env, another) => {
          await another();
          await another();
        }),
      );

      // Assert
      expect(thrown).toBe(setupError);
      expect(fake.tornDown).toEqual([2, 1]);
    });

    it('propagates a failing first setup without running the scenario or any teardown', async () => {
      // Arrange
      const setupError = new Error('setup #1');
      const fake = fakeRunner({ setupError: { atCall: 1, error: setupError } });
      let scenarioRan = false;

      // Act
      const thrown = await rejectionOf(
        withEnvs(fake.runner, () => {
          scenarioRan = true;
          return Promise.resolve();
        }),
      );

      // Assert
      expect(thrown).toBe(setupError);
      expect(scenarioRan).toBe(false);
      expect(fake.tornDown).toEqual([]);
    });
  });

  describe('runner without teardown', () => {
    it('resolves without error when the runner defines no teardown, even with extra envs', async () => {
      // Arrange
      const fake = fakeRunner({ withTeardown: false });

      // Act
      const result = withEnvs(fake.runner, async (_env, another) => {
        await another();
      });

      // Assert
      await expect(result).resolves.toBeUndefined();
      expect(fake.setUp.map((env) => env.id)).toEqual([1, 2]);
    });
  });
});
