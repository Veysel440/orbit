import { loadDotEnv } from '@orbit/core';
import postgres, { type Sql } from 'postgres';

import type { MigrationLogger } from '../migrations/runner.js';

export const cliLogger: MigrationLogger = {
  info: (message) => console.log(`[db] ${message}`),
};

/** Migration bağlantısı: tablo sahibi rol (`DATABASE_URL_MIGRATOR`), yoksa `DATABASE_URL`. */
export function migratorUrl(): string {
  loadDotEnv();
  const url = process.env['DATABASE_URL_MIGRATOR'] || process.env['DATABASE_URL'];
  if (!url) {
    throw new Error(
      'DATABASE_URL (veya DATABASE_URL_MIGRATOR) tanımlı değil — .env.example dosyasına bak',
    );
  }
  return url;
}

export function openMigratorConnection(): Sql {
  return postgres(migratorUrl(), {
    max: 1,
    connection: { application_name: 'orbit-migrator' },
    onnotice: () => undefined,
  });
}

export async function withConnection(fn: (sql: Sql) => Promise<void>): Promise<void> {
  const sql = openMigratorConnection();
  try {
    await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export function fail(error: unknown): never {
  console.error(`[db] HATA: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
