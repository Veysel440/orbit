import { EMAIL_RE, type UserKind } from '@orbit/contracts';

export interface User {
  id: string;
  kind: UserKind;
  email: string | null;
  name: string;
  avatarUrl: string | null;
  locale: string | null;
  timezone: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * E-posta normalizasyonu: trim + küçük harf; yalnızca ASCII (JS `toLowerCase` ile PG `lower()`
 * aynı sonucu versin — plan K3). Geçersizse null.
 */
export function normalizeEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > 254) return null;
  if (!EMAIL_RE.test(email) || email.includes('..')) return null;
  return email;
}

/** IdP ad vermezse görünen ad e-postanın yerel kısmından türetilir. */
export function displayNameFor(name: string | null | undefined, email: string): string {
  const trimmed = name?.trim();
  if (trimmed && trimmed.length > 0) return trimmed.slice(0, 100);
  const local = email.split('@')[0] ?? email;
  return local.slice(0, 100);
}

export interface ProfilePatch {
  name?: string;
  avatarUrl?: string | null;
  locale?: string | null;
  timezone?: string | null;
}

/** Değişen alanları hesaplar (event `changes[]` ve gereksiz UPDATE'ten kaçınmak için). */
export function profileChanges(
  user: Pick<User, 'name' | 'avatarUrl' | 'locale' | 'timezone'>,
  patch: ProfilePatch,
): Array<{ field: keyof ProfilePatch; from: string | null; to: string | null }> {
  const changes: Array<{ field: keyof ProfilePatch; from: string | null; to: string | null }> = [];
  for (const field of ['name', 'avatarUrl', 'locale', 'timezone'] as const) {
    if (patch[field] === undefined) continue;
    const to = patch[field] ?? null;
    const from = user[field] ?? null;
    if (to !== from) changes.push({ field, from, to });
  }
  return changes;
}
