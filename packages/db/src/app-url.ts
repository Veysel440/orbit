/**
 * Uygulama DSN'i koruması (ADR-0002): apps/api ve apps/worker yalnızca uygulama rolüyle bağlanır.
 * İsim tabanlı ön kontrol — boot anında hızlı hata. Asıl (yetkili) kontrol `db.tenant()` içinde
 * `pg_roles` üzerinden yapılır (RlsBypassRoleError); bu ikisi birlikte "yanlış DSN ile sızıntı"yı
 * "yanlış DSN ile hata"ya çevirir.
 */
export const FORBIDDEN_APP_DB_ROLE_RE = /migrator|^postgres$/i;

export function databaseUrlUsername(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).username) || null;
  } catch {
    return null;
  }
}

/** `true` ise DSN uygulama rolü için kabul edilebilir (migrator/superuser adı taşımıyor). */
export function isAppDatabaseUrl(url: string): boolean {
  const username = databaseUrlUsername(url);
  return username !== null && !FORBIDDEN_APP_DB_ROLE_RE.test(username);
}

export const APP_DATABASE_URL_MESSAGE =
  'DATABASE_URL uygulama rolünü (orbit_app) kullanmalı; migrator/superuser rolleri (BYPASSRLS) uygulama için yasaktır';

export function assertAppDatabaseUrl(url: string): string {
  if (!isAppDatabaseUrl(url)) {
    throw new Error(`${APP_DATABASE_URL_MESSAGE} (kullanıcı: ${databaseUrlUsername(url) ?? '?'})`);
  }
  return url;
}
