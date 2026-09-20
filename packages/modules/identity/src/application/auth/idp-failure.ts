/**
 * IdP/OIDC hatasının loga giden sınıflandırması (BL-71): yalnızca `name`, kütüphane `code`'u (oauth4webapi
 * `OAUTH_*`, jose `ERR_*`) ve OAuth `error` kodu. Mesaj, yanıt gövdesi, `cause` (claims/id_token/PII) hiç yazılmaz;
 * `completeLogin` ve `openid-client` adaptörü aynı fonksiyonu kullanır.
 */
export function idpFailureFields(cause: unknown): { name: string; code?: string; error?: string } {
  if (typeof cause !== 'object' || cause === null) return { name: typeof cause };
  const { name, code, error } = cause as { name?: unknown; code?: unknown; error?: unknown };
  return {
    name: typeof name === 'string' && name !== '' ? name : 'Error',
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof error === 'string' ? { error } : {}),
  };
}
