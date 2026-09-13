import { loadDotEnv } from '@orbit/core';

/**
 * Test DB bağlantıları: `.env`'deki (repo kökü) DATABASE_URL / DATABASE_URL_MIGRATOR alınır,
 * veritabanı adı test DB'sine çevrilir. Migrator DSN'i yalnızca burada (globalSetup + test yardımcıları)
 * ve packages/db/src/cli altında kullanılır; apps/* asla görmez.
 */
export interface TestDbUrls {
  /** Uygulama rolü (orbit_app) → test DB. Test edilen davranış bu bağlantıyla üretilir. */
  app: string;
  /** Migrator rolü (orbit_migrator, BYPASSRLS) → test DB. Kurulum ve "gerçek" durum doğrulaması için. */
  migrator: string;
  /** Migrator rolü → bakım DB'si (DATABASE_URL_MIGRATOR'daki DB). CREATE/DROP DATABASE buradan yapılır. */
  maintenance: string;
  dbName: string;
}

export function withDatabaseName(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

export function resolveTestDbUrls(
  dbName = process.env['TEST_DATABASE_NAME'] ?? 'orbit_test',
): TestDbUrls {
  loadDotEnv();
  const app = process.env['DATABASE_URL'];
  const migrator = process.env['DATABASE_URL_MIGRATOR'];
  if (!app || !migrator) {
    throw new Error(
      'Integration testler için DATABASE_URL ve DATABASE_URL_MIGRATOR gerekli. ' +
        'cp .env.example .env && docker compose -f infra/docker-compose.yml up -d',
    );
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(dbName) || !dbName.includes('_test')) {
    throw new Error(
      `Test DB adı "_test" içermeli ve güvenli bir tanımlayıcı olmalı (drop/create edilir): ${dbName}`,
    );
  }
  return {
    app: withDatabaseName(app, dbName),
    migrator: withDatabaseName(migrator, dbName),
    maintenance: migrator,
    dbName,
  };
}

/** Testlerde kullanılan probe tablosu — migration DEĞİL, globalSetup'ta rls.sql şablonuyla kurulur. */
export const PROBE_TABLE = 'rls_probe';

export const PROBE_TABLE_DDL = `
  CREATE TABLE ${PROBE_TABLE} (
    id         uuid PRIMARY KEY,
    tenant_id  uuid NOT NULL,
    note       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX ${PROBE_TABLE}_tenant ON ${PROBE_TABLE} (tenant_id, created_at);
`;
