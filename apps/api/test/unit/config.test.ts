import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('applies defaults', () => {
    const config = loadConfig({});

    expect(config).toEqual({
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
      DATABASE_URL: 'postgresql://orbit:orbit@localhost:5432/orbit_dev',
    });

    expect(config.API_PORT).toBe(4100);
    expect(config.NODE_ENV).toBe('test');
    expect(config.DATABASE_URL).toBe('postgresql://orbit:orbit@localhost:5432/orbit_dev');
  });

  it('fails loudly on invalid values, naming the variable', () => {
    expect(() => loadConfig({ API_PORT: 'abc' })).toThrow(/API_PORT/);
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
    expect(() => loadConfig({ DATABASE_URL: 'not-a-url' })).toThrow(/DATABASE_URL/);
  });
});
