import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `packages/db/migrations` mutlak yolu (cwd'den bağımsız; testler ve CLI aynı klasörü kullanır). */
export const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
