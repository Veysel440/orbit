/**
 * Repository sözleşme takımı (BL-47) — fake ↔ Drizzle tek paylaşımlı senaryo seti. Alt yol:
 * `@orbit/db/testing/contract` (vitest'i yalnızca sözleşme testleri yükler; `@orbit/db/testing` çalıştırıcıdan bağımsız).
 *
 * Kalıp (her modül repository'si için; M1 dahil):
 *   test/contract/<repo>.contract.ts     `defineRepositoryContract<Env>(ad, { senaryo: async (env) => … })` — bir kez
 *   test/unit/<repo>.contract.test.ts    `runRepositoryContract(contract, { impl: 'in-memory', setup })`
 *   test/integration/<repo>.contract.test.ts
 *                                        `runRepositoryContract(contract, runner)` (impl: 'postgres')
 *                                        + `describePostgresOnly(ad, runner, (itEnv) => …)`: CASCADE, FOR UPDATE yarışı,
 *                                          RLS çapraz tenant — fake bunları TAKLİT ETMEZ (unit'te koşmaz).
 *
 * Senaryo yalnızca `env`'e bağlıdır (repo + tenant tx açıcı + tohumlama); DB/fake ayrımı `setup`'ta kalır. Bir
 * senaryo bir implementasyonda kırmızıysa fark sözleşme farkıdır (LSP): fake Drizzle'a hizalanır, test değil.
 *
 * Paralellik: her senaryo kendi tenant'ını kurar, dosya İÇİNDE sıra/paylaşımlı durum varsayımı yoktur. Dosyalar
 * arası paralellik varsayılmaz — modül integration config'leri `fileParallelism: false` (tenantlar arası purge
 * işleri gibi testler başka dosyanın satırlarına dokunabilir); commit'lemeyen senaryo (tx geri alınır) paralel güvenlidir.
 */
import { describe, it } from 'vitest';

import type { TenantTx } from '../tenant.js';

export type ContractImpl = 'in-memory' | 'postgres';

/** Tüm sözleşme ortamlarının ortak çekirdeği; modül kendi `seed` yardımcılarıyla genişletir. */
export interface ContractEnvBase<TRepo> {
  impl: ContractImpl;
  repo: TRepo;
  /** Senaryonun taze tenant'ı. */
  tenantId: string;
  /** Tenant tx'i: in-memory'de stub tutamak, Postgres'te `db.tenant(tenantId, fn)` (RLS + GUC). */
  inTenant<T>(fn: (tx: TenantTx) => Promise<T>, tenantId?: string): Promise<T>;
}

export type ContractScenario<TEnv> = (env: TEnv) => Promise<void>;

export interface RepositoryContract<TEnv> {
  name: string;
  scenarios: ReadonlyArray<readonly [name: string, run: ContractScenario<TEnv>]>;
}

export function defineRepositoryContract<TEnv>(
  name: string,
  scenarios: Record<string, ContractScenario<TEnv>>,
): RepositoryContract<TEnv> {
  return { name, scenarios: Object.entries(scenarios) };
}

export interface ContractRunner<TEnv> {
  impl: ContractImpl;
  /** Senaryo başına taze ortam (yeni tenant; in-memory'de yeni store). */
  setup(): Promise<TEnv>;
  teardown?(env: TEnv): Promise<void>;
}

/**
 * Ortamı kurar, senaryoyu koşar, kurulan HER ortamı (ek `another()` ortamları dahil) kuruluşun TERS sırasıyla söker.
 * Teardown hatası senaryonun asıl hatasını gizlemez: ikisi de varsa `AggregateError([asıl, ...teardown])`, yalnız
 * teardown hatalıysa ilk teardown hatası. Dışa açık yalnızca harness'ın kendi testi için
 * (`packages/db/test/unit/contract-harness.test.ts`); modüller `runRepositoryContract` / `describePostgresOnly` kullanır.
 */
export async function withEnvs<TEnv>(
  runner: ContractRunner<TEnv>,
  run: (env: TEnv, another: () => Promise<TEnv>) => Promise<void>,
): Promise<void> {
  const envs: TEnv[] = [];
  const another = async () => {
    const env = await runner.setup();
    envs.push(env);
    return env;
  };
  let failure: { error: unknown } | null = null;
  try {
    await run(await another(), another);
  } catch (error) {
    failure = { error };
  }
  const teardownErrors: unknown[] = [];
  for (const env of envs.reverse()) {
    try {
      await runner.teardown?.(env);
    } catch (error) {
      teardownErrors.push(error);
    }
  }
  if (failure && teardownErrors.length > 0) {
    throw new AggregateError(
      [failure.error, ...teardownErrors],
      'contract scenario and teardown failed',
    );
  }
  if (failure) throw failure.error;
  if (teardownErrors.length > 0) throw teardownErrors[0];
}

/** Ortak senaryoları verilen implementasyona karşı koşar: `describe('<ad> contract [<impl>]')`. */
export function runRepositoryContract<TEnv>(
  contract: RepositoryContract<TEnv>,
  runner: ContractRunner<TEnv>,
): void {
  describe(`${contract.name} contract [${runner.impl}]`, () => {
    for (const [name, run] of contract.scenarios) {
      it(name, () => withEnvs(runner, (env) => run(env)));
    }
  });
}

/** `describePostgresOnly` içindeki test tanımlayıcı: `another()` ek tenant ortamı kurar (RLS çapraz tenant için). */
export type EnvIt<TEnv> = (
  name: string,
  run: (env: TEnv, another: () => Promise<TEnv>) => Promise<void>,
  timeoutMs?: number,
) => void;

/**
 * Yalnızca gerçek Postgres'in verdiği garantiler (CASCADE, kilit yarışı, RLS) — fake karşılığı yazılmaz. Ortam yaşam
 * döngüsü `runRepositoryContract` ile aynıdır (aynı `runner`): her test taze ortam, ek tenant `another()`.
 */
export function describePostgresOnly<TEnv>(
  name: string,
  runner: ContractRunner<TEnv>,
  define: (itEnv: EnvIt<TEnv>) => void,
): void {
  describe(`${name} [postgres-only]`, () => {
    define((testName, run, timeoutMs) => {
      it(testName, () => withEnvs(runner, run), timeoutMs);
    });
  });
}
