// .claude/hooks/_testenv.mjs — hook testlerinin alt süreç ortamı (K1.1 delta 3, D2-A2).
//
// Hook'u alt süreçte koşan her test ortamı `hookEnv()`'den alır: HOME/USERPROFILE boş bir geçici dizine yönlenir, böylece
// kapı kilidi durumu (`_lib.gateLockState` → `os.homedir()`) kullanıcının GERÇEK işaretinden okunmaz — kilit açıkken
// `pnpm test:tools` kırmızıya dönmez, testler gerçek kilit dosyasına asla dokunmaz. Sözleşme: hooks.contract.test.mjs
// ("alt süreç koşan her test hookEnv kullanır").
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Süreç başına bir boş sahte ev dizini; süreç bitince silinir. */
export const FAKE_HOME = mkdtempSync(join(tmpdir(), "orbit-hooktest-home-"));
process.on("exit", () => rmSync(FAKE_HOME, { recursive: true, force: true }));

/** Alt süreç ortamı: gerçek ortam + sahte ev (+ ek değişkenler). */
export const hookEnv = (extra = {}, home = FAKE_HOME) => ({ ...process.env, HOME: home, USERPROFILE: home, ...extra });
