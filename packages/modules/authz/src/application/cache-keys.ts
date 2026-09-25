/**
 * Redis anahtar düzeni (plan §7.5). Veri anahtarları SABİT; generation token'ları değerin İÇİNDE taşınır
 * ve okumada karşılaştırılır (K7: DEL/SCAN yok; eski-gen çöp anahtarı oluşmaz, TTL ile düşer).
 */
export interface CacheKeys {
  genTenant(tenantId: string): string;
  genUser(tenantId: string, userId: string): string;
  genProject(tenantId: string, projectId: string): string;
  genBrowse(tenantId: string): string;
  effective(tenantId: string, userId: string, projectId: string): string;
  browse(tenantId: string, userId: string): string;
}

/**
 * Id'ler kanonik küçük harf (BL-187): PG `uuid` harf duyarsız, anahtar metni değil — `…/<BÜYÜK>` ile ısıtılan
 * girdi küçük harfli event'in bump'ından kaçmasın ve harf varyantları ayrı anahtar üretmesin. Tek boğaz noktası:
 * loader ve invalidator anahtarları buradan kurar.
 */
const canonical = (id: string): string => id.toLowerCase();

export function cacheKeys(prefix: string): CacheKeys {
  const p = prefix.replace(/:$/, '');
  const c = canonical;
  return {
    genTenant: (t) => `${p}:gen:t:${c(t)}`,
    genUser: (t, u) => `${p}:gen:u:${c(t)}:${c(u)}`,
    genProject: (t, pr) => `${p}:gen:p:${c(t)}:${c(pr)}`,
    genBrowse: (t) => `${p}:gen:b:${c(t)}`,
    effective: (t, u, pr) => `${p}:eff:${c(t)}:${c(u)}:${c(pr)}`,
    browse: (t, u) => `${p}:browse:${c(t)}:${c(u)}`,
  };
}
