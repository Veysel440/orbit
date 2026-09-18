import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { type WorkerConfig, loadConfig, workerEnvSchema } from '../../src/config.js';

const APP_URL = 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev';
const MIGRATOR_URL = 'postgresql://orbit_migrator:orbit_migrator@localhost:5433/orbit_dev';

describe('loadConfig', () => {
  it('applies defaults (DATABASE_URL is required: relay + consumers need the DB)', () => {
    expect(loadConfig({ DATABASE_URL: APP_URL })).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      REDIS_URL: 'redis://localhost:6379',
      REDIS_ALLOW_INSECURE: false,
      WORKER_CONCURRENCY: 4,
      DATABASE_URL: APP_URL,
      DB_STATEMENT_TIMEOUT_MS: 30_000,
      DB_IDLE_IN_TX_TIMEOUT_MS: 10_000,
      EVENTS_STREAM_KEY: 'orbit:events',
      EVENTS_DLQ_KEY: 'orbit:events:dlq',
      EVENTS_STREAM_MAXLEN: 1_000_000,
      RELAY_ENABLED: true,
      RELAY_INTERVAL_MS: 200,
      RELAY_BATCH_SIZE: 500,
      RELAY_LEADER_LOCK: true,
      CONSUMER_MAX_ATTEMPTS: 5,
      CONSUMER_BLOCK_MS: 1000,
    });
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it('coerces and validates values', () => {
    const config = loadConfig({
      WORKER_CONCURRENCY: '8',
      DATABASE_URL: APP_URL,
      RELAY_ENABLED: 'false',
      RELAY_INTERVAL_MS: '50',
      CONSUMER_MAX_ATTEMPTS: '3',
    });
    expect(config.WORKER_CONCURRENCY).toBe(8);
    expect(config.RELAY_ENABLED).toBe(false);
    expect(config.RELAY_INTERVAL_MS).toBe(50);
    expect(config.CONSUMER_MAX_ATTEMPTS).toBe(3);
    expect(() => loadConfig({ DATABASE_URL: APP_URL, WORKER_CONCURRENCY: '0' })).toThrow(
      /WORKER_CONCURRENCY/,
    );
    expect(() => loadConfig({ DATABASE_URL: APP_URL, REDIS_URL: 'nope' })).toThrow(/REDIS_URL/);
    expect(() => loadConfig({ DATABASE_URL: APP_URL, RELAY_ENABLED: 'yes' })).toThrow(
      /RELAY_ENABLED/,
    );
  });
});

describe('the worker can never connect with an RLS-bypassing role (ADR-0002)', () => {
  it('the env schema has no migrator DSN field at all', () => {
    const keys = Object.keys(workerEnvSchema.shape);
    expect(keys).toContain('DATABASE_URL');
    expect(keys.filter((k) => /migrator/i.test(k))).toEqual([]);
    expectTypeOf<WorkerConfig>().not.toHaveProperty('DATABASE_URL_MIGRATOR');
  });

  it('drops DATABASE_URL_MIGRATOR from the environment instead of exposing it', () => {
    const config = loadConfig({ DATABASE_URL: APP_URL, DATABASE_URL_MIGRATOR: MIGRATOR_URL });

    expect(config).not.toHaveProperty('DATABASE_URL_MIGRATOR');
    expect(JSON.stringify(config)).not.toContain('orbit_migrator');
  });

  it('rejects a DATABASE_URL that uses the migrator or the postgres superuser', () => {
    expect(() => loadConfig({ DATABASE_URL: MIGRATOR_URL })).toThrow(/DATABASE_URL.*orbit_app/);
    expect(() =>
      loadConfig({ DATABASE_URL: 'postgresql://postgres:postgres@localhost:5433/orbit_dev' }),
    ).toThrow(/DATABASE_URL.*orbit_app/);
  });

  it('no source file under apps/worker/src references the migrator DSN or role', () => {
    const srcDir = join(import.meta.dirname, '..', '..', 'src');
    const files = readdirSync(srcDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name));

    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/DATABASE_URL_MIGRATOR|orbit_migrator/);
    }
  });
});

describe('Redis AUTH/TLS and DB timeouts (ADR-0005 E5/E6) — same refine as the api', () => {
  it('production rejects an insecure REDIS_URL unless REDIS_ALLOW_INSECURE=true; rediss:// or a password passes', () => {
    const production = { DATABASE_URL: APP_URL, NODE_ENV: 'production' };
    expect(() => loadConfig({ ...production, REDIS_URL: 'redis://redis.internal:6379' })).toThrow(
      /REDIS_URL.*rediss:\/\/.*parola/,
    );
    expect(() => loadConfig({ ...production })).toThrow(/REDIS_URL/); // varsayılan redis://localhost da güvensiz
    expect(loadConfig({ ...production, REDIS_URL: 'rediss://redis.internal:6380' }).REDIS_URL).toBe(
      'rediss://redis.internal:6380',
    );
    expect(
      loadConfig({ ...production, REDIS_URL: 'redis://:change-me@redis.internal:6379' }).REDIS_URL,
    ).toBe('redis://:change-me@redis.internal:6379');
    expect(
      loadConfig({
        ...production,
        REDIS_URL: 'redis://redis.internal:6379',
        REDIS_ALLOW_INSECURE: 'true',
      }).REDIS_ALLOW_INSECURE,
    ).toBe(true);
    expect(loadConfig({ DATABASE_URL: APP_URL }).REDIS_ALLOW_INSECURE).toBe(false);
  });

  it('DB timeouts default to 30 s / 10 s (worker batch work) and are bounded', () => {
    const config = loadConfig({ DATABASE_URL: APP_URL });
    expect(config.DB_STATEMENT_TIMEOUT_MS).toBe(30_000);
    expect(config.DB_IDLE_IN_TX_TIMEOUT_MS).toBe(10_000);
    expect(() => loadConfig({ DATABASE_URL: APP_URL, DB_STATEMENT_TIMEOUT_MS: '0' })).toThrow(
      /DB_STATEMENT_TIMEOUT_MS/,
    );
  });
});
