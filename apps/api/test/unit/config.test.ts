import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { type ApiConfig, apiEnvSchema, loadConfig } from '../../src/config.js';

const APP_URL = 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev';
const MIGRATOR_URL = 'postgresql://orbit_migrator:orbit_migrator@localhost:5433/orbit_dev';

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig({})).toEqual({
      NODE_ENV: 'development',
      LOG_LEVEL: 'info',
      API_HOST: '0.0.0.0',
      API_PORT: 4000,
    });
  });

  it('coerces and validates values', () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      API_PORT: '4100',
      LOG_LEVEL: 'silent',
      DATABASE_URL: APP_URL,
    });

    expect(config.API_PORT).toBe(4100);
    expect(config.NODE_ENV).toBe('test');
    expect(config.DATABASE_URL).toBe(APP_URL);
  });

  it('fails loudly on invalid values, naming the variable', () => {
    expect(() => loadConfig({ API_PORT: 'abc' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ DATABASE_URL: 'not-a-url' })).toThrow(/DATABASE_URL/);
  });
});

describe('the API can never connect with an RLS-bypassing role (ADR-0002)', () => {
  it('the env schema has no migrator DSN field at all', () => {
    const keys = Object.keys(apiEnvSchema.shape);
    expect(keys).toContain('DATABASE_URL');
    expect(keys.filter((k) => /migrator/i.test(k))).toEqual([]);
    expectTypeOf<ApiConfig>().not.toHaveProperty('DATABASE_URL_MIGRATOR');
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

  it('no source file under apps/api/src references the migrator DSN or role', () => {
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
