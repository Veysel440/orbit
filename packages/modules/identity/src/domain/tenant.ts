import { ValidationError } from '@orbit/core';
import { SLUG_RE, type TenantPlan, type TenantSettings } from '@orbit/contracts';

/** Uygulama yollarıyla/altyapıyla çakışan slug'lar (plan §6.3). */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'www',
  'api',
  'app',
  'auth',
  'admin',
  'static',
  'assets',
  'login',
  'logout',
  'health',
  'me',
  'tenant',
  'tenants',
]);

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  plan: TenantPlan;
  settings: TenantSettings;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Biçim + reserved liste; ihlal → ValidationError (422). Tekillik repository/DB'de (409). */
export function assertValidSlug(slug: string): void {
  const issues = [];
  if (!SLUG_RE.test(slug)) {
    issues.push({
      path: 'slug',
      message: 'Slug 3-40 karakter, küçük harf/rakam/tire; tire ile başlayıp bitemez',
    });
  } else if (RESERVED_SLUGS.has(slug)) {
    issues.push({ path: 'slug', message: `"${slug}" ayrılmış bir slug` });
  }
  if (issues.length > 0) throw new ValidationError('Geçersiz tenant slug', issues);
}

export function isTenantActive(tenant: Pick<Tenant, 'deletedAt'>): boolean {
  return tenant.deletedAt === null;
}
