import { describe, expect, it } from 'vitest';

import { assertAppDatabaseUrl, databaseUrlUsername, isAppDatabaseUrl } from '../../src/app-url.js';

describe('application database URL guard', () => {
  it('accepts the application role', () => {
    expect(isAppDatabaseUrl('postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev')).toBe(
      true,
    );
    expect(isAppDatabaseUrl('postgres://app_user:pw@db.internal:5432/orbit')).toBe(true);
  });

  it.each([
    'postgresql://orbit_migrator:orbit_migrator@localhost:5433/orbit_dev',
    'postgresql://MIGRATOR:x@localhost:5433/orbit_dev',
    'postgresql://orbit%5Fmigrator:x@localhost:5433/orbit_dev', // URL-encoded alt çizgi
    'postgresql://postgres:postgres@localhost:5433/orbit_dev',
    'postgresql://localhost:5433/orbit_dev', // kullanıcı adı yok → belirsiz, reddedilir
    'not a url',
  ])('rejects %s', (url) => {
    expect(isAppDatabaseUrl(url)).toBe(false);
    expect(() => assertAppDatabaseUrl(url)).toThrow(/orbit_app/);
  });

  it('extracts the (decoded) username', () => {
    expect(databaseUrlUsername('postgresql://orbit_app:pw@h/db')).toBe('orbit_app');
    expect(databaseUrlUsername('postgresql://orbit%5Fmigrator:pw@h/db')).toBe('orbit_migrator');
    expect(databaseUrlUsername('postgresql://h/db')).toBeNull();
    expect(databaseUrlUsername('garbage')).toBeNull();
  });

  it('returns the url unchanged when valid', () => {
    const url = 'postgresql://orbit_app:orbit_app@localhost:5433/orbit_dev';
    expect(assertAppDatabaseUrl(url)).toBe(url);
  });
});
