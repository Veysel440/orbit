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

export function cacheKeys(prefix: string): CacheKeys {
  const p = prefix.replace(/:$/, '');
  return {
    genTenant: (t) => `${p}:gen:t:${t}`,
    genUser: (t, u) => `${p}:gen:u:${t}:${u}`,
    genProject: (t, pr) => `${p}:gen:p:${t}:${pr}`,
    genBrowse: (t) => `${p}:gen:b:${t}`,
    effective: (t, u, pr) => `${p}:eff:${t}:${u}:${pr}`,
    browse: (t, u) => `${p}:browse:${t}:${u}`,
  };
}
