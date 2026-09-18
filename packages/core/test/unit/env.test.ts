import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isSecureRedisUrl, loadDotEnv } from '../../src/env.js';

const KEYS = ['ORBIT_TEST_A', 'ORBIT_TEST_B', 'ORBIT_TEST_QUOTED'] as const;

describe('loadDotEnv', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orbit-env-'));
    for (const key of KEYS) delete process.env[key];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const key of KEYS) delete process.env[key];
  });

  it('returns null when no .env exists up the tree', () => {
    expect(loadDotEnv({ from: root, maxDepth: 0 })).toBeNull();
    expect(process.env['ORBIT_TEST_A']).toBeUndefined();
  });

  it('finds .env in an ancestor directory (monorepo root) and loads it', () => {
    writeFileSync(join(root, '.env'), 'ORBIT_TEST_A=1\nORBIT_TEST_QUOTED="hello world"\n');
    const nested = join(root, 'packages', 'db');
    mkdirSync(nested, { recursive: true });

    expect(loadDotEnv({ from: nested })).toBe(join(root, '.env'));
    expect(process.env['ORBIT_TEST_A']).toBe('1');
    expect(process.env['ORBIT_TEST_QUOTED']).toBe('hello world');
  });

  it('does not override existing environment variables unless asked', () => {
    writeFileSync(join(root, '.env'), 'ORBIT_TEST_B=from-file\n');
    process.env['ORBIT_TEST_B'] = 'from-env';

    loadDotEnv({ from: root });
    expect(process.env['ORBIT_TEST_B']).toBe('from-env');

    loadDotEnv({ from: root, override: true });
    expect(process.env['ORBIT_TEST_B']).toBe('from-file');
  });

  it('respects maxDepth', () => {
    writeFileSync(join(root, '.env'), 'ORBIT_TEST_A=deep\n');
    const nested = join(root, 'a', 'b', 'c');
    mkdirSync(nested, { recursive: true });

    expect(loadDotEnv({ from: nested, maxDepth: 1 })).toBeNull();
    expect(loadDotEnv({ from: nested, maxDepth: 3 })).toBe(join(root, '.env'));
  });
});

describe('isSecureRedisUrl (ADR-0005 E5)', () => {
  it.each([
    ['rediss://redis.internal:6380', true],
    ['rediss://:pw@redis.internal:6380/0', true],
    ['redis://:change-me@redis.internal:6379', true],
    ['redis://default:change-me@redis.internal:6379/1', true],
    ['redis://redis.internal:6379', false],
    ['redis://user@redis.internal:6379', false],
    ['redis://localhost:6379', false],
    ['http://:pw@redis.internal:6379', false],
    ['not a url', false],
    ['', false],
  ])('%s → %s', (url, expected) => {
    expect(isSecureRedisUrl(url)).toBe(expected);
  });
});
