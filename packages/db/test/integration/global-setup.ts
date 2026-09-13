import postgres from 'postgres';

import { migrateUp } from '../../src/migrations/runner.js';
import { MIGRATIONS_DIR } from '../../src/paths.js';
import { renderRlsTemplate } from '../../src/rls.js';
import { PROBE_TABLE, PROBE_TABLE_DDL, resolveTestDbUrls } from './env.js';

/**
 * Bir kez çalışır: test DB'sini sıfırdan kurar (drop/create), gerçek migration'ları uygular,
 * probe tablosunu rls.sql şablonuyla oluşturur. Migrator DSN'inin test tarafındaki tek kullanım noktası
 * (test dosyaları "gerçek durum" doğrulaması için aynı yardımcıyı kullanır).
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const urls = resolveTestDbUrls();
  const opts = { max: 1, onnotice: () => undefined } as const;

  const maintenance = postgres(urls.maintenance, opts);
  try {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${urls.dbName}" WITH (FORCE)`);
    await maintenance.unsafe(`CREATE DATABASE "${urls.dbName}"`);
  } finally {
    await maintenance.end({ timeout: 5 });
  }

  const migrator = postgres(urls.migrator, opts);
  try {
    await migrateUp(migrator, { dir: MIGRATIONS_DIR });
    await migrator.unsafe(PROBE_TABLE_DDL);
    await migrator.unsafe(renderRlsTemplate(PROBE_TABLE));
  } finally {
    await migrator.end({ timeout: 5 });
  }

  // Teardown: DB'yi bırakıyoruz — hata ayıklamada incelenebilsin; bir sonraki çalıştırma sıfırlar.
  return async () => undefined;
}
