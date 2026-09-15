import {
  PERMISSIONS,
  PERMISSION_CATALOG,
  permissionMeta,
  scopeCovers,
  type Permission,
  type PermissionCatalogEntryDto,
  type TokenScope,
} from '@orbit/contracts';

/**
 * İzin kataloğu yardımcıları (plan §6.1). Katalog `@orbit/contracts` `PERMISSION_CATALOG`'da sabittir;
 * burada yalnızca sınıflandırma sorguları.
 */

export function isIssueScoped(permission: Permission): boolean {
  return permissionMeta(permission).scopeClass === 'issue';
}

export function isOwnPermission(permission: Permission): boolean {
  return permissionMeta(permission).own;
}

/** API token'ın taşıması gereken en düşük scope sınıfı (K9: veri tablosu, kod değil). */
export function requiredScope(permission: Permission): TokenScope {
  return permissionMeta(permission).tokenScope;
}

/**
 * Scope daraltması `tokenScopes` VARLIĞINA bakar (kind'a değil): servis hesabı token'ı `kind: 'service'`
 * ile gelir ve o da daralır (identity planı K10/§13-12). Oturumda (`undefined`) kısıt yok.
 */
export function tokenScopeAllows(
  tokenScopes: readonly TokenScope[] | undefined,
  permission: Permission,
): boolean {
  return tokenScopes === undefined || scopeCovers(tokenScopes, requiredScope(permission));
}

/** `GET /permissions` gövdesi — katalog sırasıyla. */
export const PERMISSION_CATALOG_ENTRIES: readonly PermissionCatalogEntryDto[] = PERMISSIONS.map(
  (permission) => ({ permission, ...PERMISSION_CATALOG[permission] }),
);
