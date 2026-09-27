import { loadDotEnv } from '@orbit/core';
import postgres, { type Sql } from 'postgres';

import type { CliLogger } from './reset-core.js';

export const cliLogger: CliLogger = {
  info: (message) => console.log(`[db] ${message}`),
  warn: (message) => console.warn(`[db] UYARI: ${message}`),
};

/**
 * Migration bağlantısı: YALNIZCA tablo sahibi rol (`DATABASE_URL_MIGRATOR`, orbit_migrator).
 * Bilinçli olarak DATABASE_URL'e düşmez: uygulama rolü DDL yapamaz ve migrator DSN'i
 * yalnızca bu CLI + test globalSetup'ta kullanılır (ADR-0002).
 */
export function migratorUrl(): string {
  loadDotEnv();
  const url = process.env['DATABASE_URL_MIGRATOR'];
  if (!url) {
    throw new Error(
      'DATABASE_URL_MIGRATOR tanımlı değil (orbit_migrator rolü). .env.example dosyasına bak; ' +
        "uygulama DSN'i (DATABASE_URL) migration için KULLANILMAZ.",
    );
  }
  return url;
}

/** Uygulama bağlantısı (`DATABASE_URL`, orbit_app) — katalog okuması gibi DDL gerektirmeyen script'ler için. */
export function appUrl(): string {
  loadDotEnv();
  const url = process.env['DATABASE_URL'];
  if (!url)
    throw new Error('DATABASE_URL tanımlı değil (orbit_app rolü) — .env.example dosyasına bak');
  return url;
}

function open(url: string, applicationName: string): Sql {
  return postgres(url, {
    max: 1,
    connection: { application_name: applicationName },
    onnotice: () => undefined,
  });
}

export async function withMigratorConnection(fn: (sql: Sql) => Promise<void>): Promise<void> {
  const sql = open(migratorUrl(), 'orbit-migrator');
  try {
    await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export async function withAppConnection(fn: (sql: Sql) => Promise<void>): Promise<void> {
  const sql = open(appUrl(), 'orbit-db-cli');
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
