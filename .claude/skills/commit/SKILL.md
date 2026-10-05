---
name: commit
description: Mevcut değişiklikleri commit-crafter alt-ajanıyla atomik, Conventional Commits biçiminde ve şahsi kimlikle commit'ler. "/commit", "commit at", "commitle", "kaydet", "tek commit olarak at" ifadelerinde kullan; ana ajan git commit'i doğrudan çalıştırmaz.
---
Not: $ARGUMENTS (isteğe bağlı: kapsam ipucu, "böl", ya da plan/ADR referansı)

1. `git status --short` ve `git diff --stat` al; boşsa dur.
2. Bu turda `/review`, /implement-module kapanışı ya da tek bir reviewer ajanı `KAPI: DURDU` / `KAPI: GEÇMEZ`
   verdiyse ve bulgular kapatılmadıysa commit yok — önce düzelt, ilgili ajanı yeniden çağır.
3. Kapılar tek betikle: bu turda `bash scripts/gate.sh` koştuysa özetini (adım süreleri, unit/int sayıları) not et;
   koşmadıysa çalıştır (`pnpm dev` kapalı; yalnızca docs/** ve *.md değiştiyse `--profile docs` — betik diff'i denetler).
   Kırmızıysa commit yok. Worktree'de orbit_dev denetimleri otomatik ATLANDI (ana ağaçta koşar).
   Git yolu `git -C C:/…` biçiminde (MSYS `/c/…` kapıda fail-closed — BG-85); `--pathspec-from-file` dosyası ayrı adımda.
4. `commit-crafter` alt-ajanını çağır. Ona ver: diff kapsamı, test sonuçları, bu turdaki review KAPI kararları,
   plan/ADR referansları ve ölçümler (p99, süre), `$ARGUMENTS`.
5. Ajan `SORU:` ile dönerse soruyu bana aynen ilet; cevabımla ajanı tekrar çağır. Kendin karar verme.
6. Ajanın raporunu aynen ilet: kimlik, commit hash + başlık, stage dışı kalanlar. **Push etme**; son satır "Push senin: `git push`"
   — commit'lerden biri migration içeriyorsa ayrıca "ardından `pnpm db:migrate` (orbit_dev)".
