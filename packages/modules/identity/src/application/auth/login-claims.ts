import { AvatarUrlSchema, NameSchema } from '@orbit/contracts';
import type { ZodType } from 'zod';

import type { LoginClaims } from '../../domain/oidc-claims.js';

/**
 * IdP claim'leri dış girdidir (BL-44): `finalizeLogin`'e girmeden önce profil alanları HTTP ile aynı
 * sözleşmeye (`NameSchema`, `AvatarUrlSchema`) vurulur. Uymayan claim kullanıcıyı geri çevirmez, yalnızca
 * yok sayılır (`null`) — ad e-postanın yerel kısmına düşer, avatar yazılmaz/değişmez. Kırpma yok: 101
 * karakterlik ad ya da `javascript:` avatar "biraz düzeltilerek" saklanmaz. Tüm login yolları (OIDC
 * adaptörü, fake port, dev-login) bu tek noktadan geçer.
 */
export function normalizeLoginClaims(claims: LoginClaims): LoginClaims {
  return {
    ...claims,
    name: normalizeOptional(NameSchema, claims.name),
    avatarUrl: normalizeOptional(AvatarUrlSchema, claims.avatarUrl),
  };
}

function normalizeOptional(schema: ZodType<string>, value: string | null): string | null {
  if (value === null) return null;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
