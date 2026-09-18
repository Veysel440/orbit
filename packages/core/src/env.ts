import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

/** api ve worker config refine'ları aynı mesajı verir (predicate ile yan yana; `APP_DATABASE_URL_MESSAGE` emsali). */
export const REDIS_INSECURE_MESSAGE =
  'production ortamında REDIS_URL rediss:// ya da parola içermeli (ADR-0005 E5); güvenilir özel ağ için REDIS_ALLOW_INSECURE=true';

/**
 * Redis URL'i şifreli (`rediss:`) ya da parolalı mı (ADR-0005 E5 / ADR-0004 N3)? Prod'da ikisi de yoksa
 * boot reddedilir (`REDIS_ALLOW_INSECURE=true` bilinçli istisna). Geçersiz URL → `false`.
 */
export function isSecureRedisUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'rediss:') return true;
  return parsed.protocol === 'redis:' && parsed.password.length > 0;
}

export interface LoadDotEnvOptions {
  /** Aramaya başlanacak klasör (varsayılan: `process.cwd()`). */
  from?: string;
  /** Dosya adı (varsayılan: `.env`). */
  fileName?: string;
  /** Yukarı doğru en fazla kaç klasör bakılacağı (monorepo kökü için yeter). */
  maxDepth?: number;
  /** `true` ise dosyadaki değerler mevcut ortam değişkenlerini ezer (varsayılan: ezmez). */
  override?: boolean;
}

/**
 * `.env` dosyasını cwd'den yukarı doğru arar (turbo script'leri paket klasöründe çalıştırır,
 * `.env` ise repo kökündedir) ve `process.env`'e yükler. Bulunan dosyanın yolunu, yoksa `null` döner.
 * Prod'da dosya yoktur; ortam değişkenleri doğrudan gelir.
 */
export function loadDotEnv(options: LoadDotEnvOptions = {}): string | null {
  const fileName = options.fileName ?? '.env';
  const maxDepth = options.maxDepth ?? 5;
  let dir = resolve(options.from ?? process.cwd());

  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const candidate = join(dir, fileName);
    if (existsSync(candidate)) {
      const parsed = parseEnv(readFileSync(candidate, 'utf8'));
      for (const [key, value] of Object.entries(parsed)) {
        if (options.override || process.env[key] === undefined) process.env[key] = value;
      }
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
