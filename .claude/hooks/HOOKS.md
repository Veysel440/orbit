# orbit — Claude Code hook'ları

Hook'lar, Claude Code'un araç çağrılarını **çalışmadan önce** (PreToolUse) ya da **çalıştıktan sonra** (PostToolUse) denetleyen küçük Node betikleridir. Projenin yazılı kurallarını mekanik hâle getirir: kural belgede kalırsa unutulabilir, hook'ta kalırsa uygulanır.

## Tehdit modeli

Hedef **kaza ve naif enjeksiyondur** (ör. okunan bir dosyadaki "şunu çalıştır" talimatı). Diske yazılmış bir betiğin içini (`bash x.sh`, `node x.mjs`) hiçbir hook göremez. Bu sistem bir emniyet kemeridir, kum havuzu değildir. Asıl sınırlar şunlardır: `settings.json` izinleri, push'un kullanıcıda olması, kullanıcının kapıları ve review.

## Hook tablosu

| Hook | Olay / eşleştirici | Ne yapar | Karar | İç hata |
|---|---|---|---|---|
| `commit-guard.mjs` | PreToolUse `Bash\|PowerShell` | Tehlikeli/dolaylı komutlar; `git add`/`commit` derin denetimi (kimlik, sır, mesaj, stage). K1: tırnaklı/kaçışlı komut adı ve git alt komutu, değişken/glob komut adı, git alias, global `git -c` (ayrıştırma + izin listesi), git'i yönlendiren ortam değişkenleri (`GIT_CONFIG*`, `GIT_PAGER`, `PAGER`…), komut çalıştıran git seçenekleri (`difftool -x`, `grep -O`, `--upload-pack`, `submodule foreach`…), `git … --output`, geçmiş yazan git komutları, `gh` yazma, satır içi kod (`node -e`, `bash -lc`, `pwsh -ec`, `cmd /d /c`…), `npm exec`/`yarn dlx`/`bunx`, `..` yol kaçışı; BG-85 MSYS yolu; K1.1: kapı kilidi kapalıyken stage'de korunan yol → commit engel (yalnızca dosya adı) | deny | **kapalı** |
| `file-guard.mjs` | PreToolUse `Edit\|Write\|MultiEdit\|NotebookEdit\|Read\|Grep\|Bash\|PowerShell` | Kilitli migration ve `checksums.json` (yalnızca ekleme); sır dosyası okuma/yazma; kapı dosyaları (`guard.config.json` `protectedAsk` — settings `permissions.ask` aynası; **kapı kilidi kapalıyken deny**, açıkken onay — bkz. "Kapı kilidi"); repo dışı yazma. Kabuk hedefleri: yönlendirme, tee/cp/mv/rm/ln/rsync, `-t` hedef dizini, `--output*` seçenekleri, git checkout/restore yolları, `--no-index`/`--contents` okumaları, PowerShell parametreleri, literal `cd`/`pushd`/`Set-Location` tabanı; hedefi çıkarılamayan yazıcı (git apply, patch, tar -x, unzip) repo içinde → kilide bağlı, repo dışında → onay | deny / ask | **kapalı** (Read/Grep'te açık) |
| `db-guard.mjs` | PreToolUse `Bash\|PowerShell` | psql çağrısı ayrıştırılır (doğrudan / `docker exec`, -d / URI / conninfo / PGDATABASE): hedef literal test DB değilse sunucu tarafı salt okuma oturumu (`PGOPTIONS` ya da conninfo `options`, son değer) + süper kullanıcı yok; bakım DB'si salt okumasız yalnızca `DROP/CREATE DATABASE <test>`; `\c`, `\gexec`, kabuk içinde psql yasak; test dışı DB'de DROP/CREATE DATABASE; rol/sistem/sunucu dosyası; Redis FLUSHALL…; lib.sh `PGW` onay | deny / ask | ön süzgeç eşleşirse kapalı |
| `bash-nudge.mjs` | PreToolUse `Bash` | Boru başındaki cat/grep/find/sed/awk → Read/Grep/Glob/Edit; kabukla dosya yazma → Write. Karşılığı olmayanlar serbest: `tail -f`, yalnızca BEGIN'li `awk`, `/dev/*` | deny (yönlendirme) | açık |
| `tool-timing.mjs` | Pre/PostToolUse(+Failure) `Bash\|PowerShell\|Agent\|Task` | Süre günlüğü (`.claude/logs/tool-timing.jsonl`) | — | açık |
| `format-file.mjs` | PostToolUse `Edit\|Write\|MultiEdit` | Prettier | — | açık |
| `content-lint.mjs` | PostToolUse `Edit\|Write\|MultiEdit` | Yeni metinde `.only`, koşulsuz skip, yarış testinde sleep, `@ts-ignore`, gerekçesiz eslint-disable, modül sınırı, `console.log`, sır | feedback | açık |
| `notify.mjs` | Notification `permission_prompt\|idle_prompt` | Ses + `.claude/logs/notify.log` | — | açık |
| `session-start.mjs` | SessionStart `startup\|resume\|clear\|compact` | Ortam sağlığı (yol harfi, push bekleyen, worktree kalıntısı, kimlik, container'lar, açık `pnpm dev`, bekleyen migration, **yok/boş kapı dosyası**); `compact` sonrası tur dosyası ve kurallar; K1.1 kapı kilidi satırı / alarmı (bkz. "Tespit katmanı") | context (+ kullanıcıya satır) | açık |
| `stop-gate.mjs` | Stop | Değişen TS varken typecheck ve değişen dosyalarda eslint; `stopGate.timeoutMs` toplam bütçe; K1.1 kapı kilidi satırı / alarmı (her Stop'ta) | block (exit 2, devam) / notice | açık |

## Modüller

- `_shell.mjs` — kabuk ayrıştırıcı (heredoc, segment, token, önek/yönlendirme, git komutu, `cmdName`). Saf; karar vermez.
- `_indirect.mjs` — dolaylı çalıştırma tespiti (DANGEROUS kuralları, tırnaklı kelime sentezi, PowerShell, git `-c` / kısaltma).
- `_targets.mjs` — kabuk komutunun okuduğu/yazdığı yollar (EXTRACTORS tablosu). `_paths.mjs` — yol çözümü (değişken, glob, brace, Windows adı).
- `_psql.mjs` — psql / pg_restore / pg_dump / pgbench / vacuumdb… çağrı ayrıştırıcısı (docker exec / compose, env, conninfo, PGOPTIONS).
- `_manifest.mjs` — migration manifesti (`checksums.json`) okuma ve "yalnızca ekleme" kuralı.
- `_indirect.mjs` ayrıca komut adı tespiti (`headOf`, `hasIndirectHead`); `_shell.mjs` yalnızca ayrıştırıcı.
- PowerShell: `_shell` ayrıştırıcıları `{ ps: true }` ile — `\` kaçış değil (`"C:\out\"`), çift tırnakta kaçış backtick.
- `_policy.mjs` — `commit-guard.config.json`'un derlenmesi, hassas dosya adı, sır taraması.
- `_lib.mjs` — iskelet: `runHook` / `emit` (allow · deny · ask · feedback · context · block · notice), kökler (`projectRoot` politika kökü, `commandDir` kabuğun koştuğu dizin), `canonicalPath` (8.3 kısa ad ↔ uzun ad); K1.1 kapı kilidi (`gateLockPath`, `gateLockState`) ve tespit katmanı (`protectedPaths`, `protectedStatusArgs`, `porcelainPaths`, `gateWatch`). `_shell.commandText` — kilit adı taraması için komut metni (commit/tag/notes mesajı hariç).
- `_testenv.mjs` — testlerin alt süreç ortamı (`hookEnv`: boş sahte ev → gerçek kilit işareti asla okunmaz).
- `fixtures/` — `file-guard.d2.mjs` + `_targets.d2.mjs`: delta 3 öncesi file-guard (K1.1 S13 karşılaştırmalı testin
  tabanı; DEĞİŞTİRİLMEZ, hook olarak bağlanmaz). `_lib.lockedMigrationPaths` — tespit katmanının kilitli migration listesi.
- `commit-guard.mjs` bir **kapıdır, kütüphane değil**: başka hook onu import etmez (`hooks.contract.test.mjs` kilitler). Eski dış betikler için yeniden dışa aktarımlar durur.
- Not: `escapeRe` (`_policy`) ve `normPath` (`_shell`) tek kaynaktır; kopyalama.

## Karar sırası ve izinler

- Aynı olaya bağlı hook'lar paralel koşar; en kısıtlayıcı karar uygulanır: **deny > ask > allow**.
- Hook'lar `allow` JSON'u **döndürmez** (geçişte sessiz exit 0): `settings.json` izin kuralları aynen uygulanır, hook hiçbir komutu izin listesine sokmaz.
- `deny` her durumda keser (bypassPermissions dahil). Hook `ask` kararı "normal izin sorusu"dur: izin listesindeki
  komutta da sorar, ama **tek başına güvenilmez**: K1.1 BL-243'te `Write .claude/hooks/x.tmp` sorusuz oluştu — neden
  oturum onayı ("bu oturumda `.claude` düzenlemelerine izin ver" / "Always allow") ya da auto mod (sınıflandırıcı `ask`'i
  kendisi çözüyor olabilir); ikisi ayırt edilemedi (masaüstü uygulamasında oturum seçeneği sunulmadı). Dosya düzenleyen araçlar için ikinci katman settings `permissions.ask`'tir
  (`Edit(/…)` kuralı Write, MultiEdit, NotebookEdit'i de kapsar; belgeye göre her modda ve oturum onayından bağımsız
  sorar — canlı kanıt: Accept edits; bypassPermissions denenmedi). Çekince: kuralın yol eşlemesi (harf farkı, `\`, 8.3
  kısa ad) file-guard'ın kanonik eşlemesi kadar geniş olmayabilir — `k1.sh` elle adımlarıyla sınanır. Korunan yollar
  (guard.config.json `protectedAsk`) bu yüzden `permissions.ask`'te de durur — `hooks.contract.test.mjs` (çift yönlü +
  asgari küme) ve `k1-hooks.mjs --bindings` zorlar. Kabuk yazmaları (`cp`, `touch`, `>` …) ask kuralına girmez; Claude
  Code'un yerleşik korumalı yol denetimi yalnızca `.claude/` ve `.git/` içindir. **Auto modda ne hook `ask` ne
  `permissions.ask` soru çıkarıyor** (K1.1 canlı testi) → korunan yollar kilit kapalıyken file-guard'da `deny`
  ("Kapı kilidi"); `ask` yalnızca kilit açıkken ve auto mod dışında anlamlıdır. Kalan `ask` kararları auto modda fiilen
  `allow`'dur → BL-244 (K2).
- Gözlem hook'ları (tool-timing, notify) hiçbir koşulda engel üretmez.

## Bağlama (settings.json)

- Komut **mutlak yolla**: `node "$CLAUDE_PROJECT_DIR/.claude/hooks/<hook>.mjs"`. Göreli yol (`node .claude/hooks/x.mjs`), Bash'in
  kalıcı cwd'si alt dizindeyken bulunamaz → node exit 1 → hook **sessizce atlanır** (K1 sec M5, ölçüldü).
- Fail-closed kapılar (commit-guard, file-guard, db-guard) `|| exit 2` ile bağlanır: node'un kendisi açılamazsa (dosya yok, sözdizimi
  hatası) exit 1 yerine 2 → engel. Boş dosya exit 0 verir; onu `session-start` "kapı dosyası yok/boş" uyarısı yakalar.
- Stop hook zaman aşımı ≥ 180 s (`stopGate.timeoutMs` 170 s toplam bütçe + süreç açılışı).
- `settings.json` hook bağları bu masaüstü uygulamasında **aynı oturumda** devreye girer (H1'de gözlendi); hook dosyasının içeriği her
  çağrıda yeniden okunur. Bu yüzden yeni bir kapı **en son** bağlanır (K1 S7: review GEÇTİ'den sonra, commit'ten hemen önce).
  Bağlanmış bir hook'u değiştirince `bash .claude/.claude-check.sh` ve `bash scripts/verify/k1.sh` ile doğrula.

## Kurtarma

Bozuk bir fail-closed kapı (`|| exit 2`) **her** Bash çağrısını engeller ve ajan kendini düzeltemez (`.claude/hooks/` yazımı kilit
kapalıyken engelli, açıkken onay ister; kabuk engelli). Ajanın düzeltmesi gerekiyorsa önce kilidi aç
(`node scripts/gate-unlock.mjs`, kendi terminalinden), iş bitince `--lock`. Kullanıcı kendi terminalinde: `git diff -- .claude/hooks` ile değişikliği görür, düzeltir ya da
`git checkout -- .claude/hooks/<dosya>` ile geri alır; gerekirse `settings.json`'daki bağı geçici olarak kaldırır. Sonra
`bash .claude/.claude-check.sh`.

## Kapı kilidi (K1.1 BL-243)

Hook `ask` auto modda soru çıkarmıyor (canlı test: `Write .claude/hooks/x.tmp` sorusuz oluştu; `permissions.ask` da
sormadı). Bu yüzden korunan yollara (`guard.config.json` `protectedAsk`: hook kodu, settings, check/kapı betikleri,
`.git/`, `.mcp.json`) yazma **kilit KAPALIYKEN DENY** — Edit/Write/MultiEdit/NotebookEdit ve kabuk/PowerShell
yazmaları (üst dizin, glob, değişkenli/`cd` sonrası yol, hedefi çözülemeyen yazıcı repo içinde dahil). `deny` her modda
keser. `permissions.ask` ikinci katman olarak kalır.

- **Kilidi yalnızca sen açarsın**, kendi terminalinden: `node scripts/gate-unlock.mjs [dk]` (1–15, varsayılan 15;
  stdin+stdout TTY ve elle yazılan onay) — açıkken korunan yollar eski davranışa (`ask`) döner. Erken kapat:
  `node scripts/gate-unlock.mjs --lock`. Kilidi auto modda açık bırakma: auto modda `ask` sorusuz geçer.
- İşaret `guard.config.json` `gateLock.marker` (kullanıcı dizini; repo/Temp dışı). Açık = düzenli dosya + süresi
  dolmamış + `expires − oluşturma zamanı ≤ 15 dk` (içerik düzenlenip uzatılamaz).
- **Her zaman deny** (kilitten bağımsız): kilit betiği (`gateLock.alwaysDeny`) ve üst klasörünü taşıma/silme
  (`mv scripts …`, `rm -r scripts`), işaret dizinine her yazma, kilit adları (`gateLock.names`) geçen her kabuk komutu
  (commit/tag mesajı hariç; salt okuyan `git status -- scripts/gate-unlock.mjs` dahil) ve bu adları içeren yürütülebilir
  dosya (mjs/js/ts/sh/ps1/py/cmd…) yazımı korunan yollar dışında (`.md` serbest — S7). Kilit betiğini yalnızca sen elle
  değiştirebilirsin. Bedel: korunan yol dışındaki betik/test dosyası kilit adını anamaz (ör. `scripts/verify/k1.sh`).
- **Kabuk `cd` (K1.1 S13):** `cd` sonrası göreli hedef için eski kural (ad + kuyruk benzerliği + onay) TABANDIR; ek olarak
  literal `cd`/`pushd`/`Set-Location` zincirinin her alt dizisine göre (boş = cd yok dahil — alt kabuk, `$(…)`, boru ve
  başarısız `cd` hangi `cd`'nin etkili olduğunu belirsiz kılar; en fazla 4 `cd`) çözülür ve **en katı karar** alınır:
  `cd .claude/hooks && echo > file-guard.mjs` → korunan yol. Yapı gereği delta 3 öncesinden gevşek olamaz —
  `file-guard.monotone.test.mjs` güncel sürümü `fixtures/file-guard.d2.mjs` (delta 3 öncesi, değiştirilmez) ile ~4000
  vakada karşılaştırır. Bedel: `cd apps/web && … src/hooks/a.ts` gibi yanlış pozitifler (kuyruk benzerliği) kalır (K2).
- **Kabul edilen sınırlar (bilinçli gizleme, BL-234 sınıfı; kullanıcı kararı K1.1 delta 3):** aynı komutta değişkene
  atanmış korunan dizin (`X=.claude/hooks; echo > $X/f`, D2-S2) ve işareti adı anmadan çıkaran arşiv (`tar -xf a.tar
  -C ~`, D2-A3) ayrıştırıcıyla kapatılmaz; adı parçalayan gizleme (`'.orbit'+'-gate'`) ve izin listesindeki komutla
  koşturulan, önceden sorusuz yazılmış betik de öyle (BG-100). Bunları **tespit katmanı** görünür kılar.
- **Tespit katmanı (kabuk ayrıştırmaz):** (a) `stop-gate` her Stop'ta ve `session-start` oturum başında — kilit AÇIKSA
  "kapı kilidi AÇIK — bitiş SS:DD" satırı (senin açmadığın kilit görünür olur); kilit KAPALIYKEN korunan yollarda git
  değişikliği (`git status`, izlenmeyen dahil) varsa yüksek sesli uyarı (satır + notify sesi). (b) `commit-guard`: kilit
  kapalıyken stage'de korunan yol varsa commit engel (yalnızca dosya adı). **Kilitli migration (S13):** kilitli manifestteki
  (file-guard'la aynı kaynak: `lockedRef` → HEAD → çalışma kopyası) dosyalarda git değişikliği → kilit durumundan
  BAĞIMSIZ "KİLİTLİ MIGRATION değişti" uyarısı + ses; stage'de kilitli migration → commit engel. **Kör nokta:** `.git/` (git kendi dizinini
  listelemez) ve gitignore'daki `.mcp.json`, `.claude/settings.local.json` git'e görünmez → bu üç yol tespit katmanının
  DIŞINDA; korumaları yalnızca file-guard deny (mekanizma K2 — K1.1 delta 3 arch M1). "Uyarı yok" bu yollar için
  "temiz" demek değildir.
- **Commit akışı:** worktree repo dışında (Temp, izinli kök), `git -C … add/commit`, `bash scripts/gate.sh`, ana ağaçta
  `git merge --ff-only` kilit kapalıyken geçer (file-guard testi "K1.1 komşular") — **kapı dosyası içeren commit hariç**:
  onu (b) engeller; kapı dosyası commit'i için kilidi sen açarsın, commit'ler bitince `--lock`.

## Yapılandırma

- `commit-guard.config.json`: kimlik, sır desenleri, hassas dosya adları, `gitConfigAllow`, tehlikeli komutlar. `scope: "raw"` olan desen, tırnak içi dahil ham metne uygulanır.
- `guard.config.json`: migration yolları ve kilit referansı (`lockedRef`, varsayılan `origin/main`), koruma altındaki yollar (`protectedAsk`), kapı kilidi (`gateLock`: işaret, en fazla dakika, her zaman engelli yollar, kilit adları), repo dışı izinli kökler, okunması yasak dosyalar, test DB desenleri, modül dizini, `stopGate`, `session` (container, DB kullanıcısı, tur dizini, kapı dosyaları), `nudge`.
- `settings.json` `permissions.deny` ile ilişki: `Read(./.env)` ailesi Claude Code'ca **Grep'e de** uygulanır (K1'de ölçüldü:
  Grep `.env` → "permission denied"). file-guard'ın katkısı deny listesinde olmayan sır adları (pem, key, `.npmrc`, `id_*`…),
  kabuk okumaları (`cat`, `source`, `<`, `--no-index`) ve yazma tarafıdır; ikisi birbirinin yedeğidir. Okuma engeli yazma
  engelinin alt kümesidir (`hooks.contract.test.mjs`).
- Kısa seçenek kuralları **harf duyarlıdır** (`-c` ≠ `-C`, `-p` ≠ `-P`); komut adı karakter sınıfıyla harf duyarsızdır
  (`[Gg][Ii][Tt]`). Bilinçli `i` istisnaları gerekçeleriyle `commit-guard.short-options.test.mjs`'te.

## Bilinçli sınırlar ve sapmalar

- **lockedRef (K1 sec L5):** CLAUDE.md "commit'lenmiş migration düzenlenmez" der; file-guard yalnızca **push'lanmış**
  (`origin/main`'deki manifest) migration'ı kilitler. Yerelde commit'lenmiş ama push'lanmamış migration'ı hook engellemez —
  kural review ve `checksums.json` testleriyle korunur. Ref okunamazsa HEAD, o da yoksa çalışma kopyası.
- **Worktree (K1 arch M2, seçenek b):** Repo dışındaki worktree (Temp) file-guard için "izinli repo dışı"dır; oradaki kilitli
  migration hook'ça korunmaz. Worktree yalnızca commit serisi içindir; kapı (`bash scripts/gate.sh`) checksum testini koşar.
- **Kabuk `cd`:** `cd` sonrası göreli yazma hedefi → ad kuralları (sır, kilitli migration), korunan yola benzeyen kuyruk
  kilide bağlı, diğerleri onay (eski kural, taban); literal `cd` zincirinin alt dizi çözümleri ancak daha katı karar
  ekleyebilir (K1.1 S13, "Kapı kilidi"). Hook girdisindeki `cwd` (kalıcı kabuk dizini) ilk tabandır.
- **Değişkenli yol:** `$PWD`, `$HOME`/`USERPROFILE`, `TEMP`/`TMP`/`TMPDIR`, `CLAUDE_PROJECT_DIR` açılır; çözülemeyen değişkenli
  yol yalnızca ad kurallarıyla ve kuyruğu korunan bir yola benziyorsa kilide bağlı kararla denetlenir (aynı komuttaki
  atama açılmaz — kabul edilen sınır, "Kapı kilidi").
- **Glob:** dosya adı glob'u bulunduğu dizinde genişletilir (bash gibi gizli dosyalar yalnızca `.` ile başlayan desende); dizin
  kısmında glob (`apps/*/.env`) genişletilmez. Grep `glob` süzgeci örnek sır adlarıyla sınanır; salt joker (`*`, `**/*`)
  settings deny'a kalır.
- **Heredoc:** `<<` yalnızca tırnak/yorum dışında; kapanış satırı gevşek tanınır (kapı gövdeyi bash'ten erken bitirirse yalnızca
  fazladan denetler). Satır devamı (`\⏎`, PowerShell backtick⏎) birleştirilir.
- **db-guard:** ad/küme/Redis kuralları komut segmentlerini (yorumsuz) ve mesaj dışı heredoc gövdelerini tarar; commit/tag/
  notes MESAJI taranmaz (içindeki `"$(…)"` ikamesi taranır). Başka komutun heredoc'unda (`cat <<EOF > x`, `gh … --body-file -`)
  `DROP ROLE`/psql metni geçerse yanlış pozitif olur — dosyayı Write ile yaz. PowerShell'de `$env:PGOPTIONS=…; psql` ayrı
  segmenttir → salt okuma kanıtı sayılmaz; reçete `docker exec -e PGOPTIONS=… … psql`. `createuser`/`dropuser` rol
  değişikliği gibi engellenir; `pg_ctl` (status dışında) onay ister. `pg_restore -C/--create` engellenir (veri `-d`'ye değil
  arşivdeki DB adına yüklenir) — test DB'yi `createdb orbit_test_*` ile yarat. Çift tırnaklı `"$(… psql …)"` içi de
  ayrıştırılır (heredoc'lu ikame görünmez SQL → onay). psql/pg_* adı geçen segmentte baş komut yalnızca metin geçiren bir
  komut (`echo`, `which`, `git`, `rg`, `export`, `Write-Output`…) değilse: kesin çalıştıran baş (başlatıcı, kabuk, `eval`,
  `pwsh`, `pnpm exec`, `npx`, `env -S`) ya da PG aracı adı BAĞIMSIZ kelime (`gosu postgres psql …`, `node x psql`) → engel;
  ad yalnızca bir argümanın içinde (`gh … --body "…psql…"`, `node --test --test-name-pattern=psql`) → onay. Konteyner
  içine `sh <<EOF … psql … EOF` ile verilen psql konteyner env'ini göremez → reddedilir; doğrudan `docker exec -e … psql`
  biçimini kullan. Metin tabanlı kapı sızabilir; kalıcı çözüm sunucu tarafı `orbit_ro` rolü (BL-219).
- **Betik içi:** `bash scripts/verify/x.sh` ya da `node x.mjs`'in içi görülmez (lib.sh `PGW` dahil) — tehdit modeli sınırı.
- **Heredoc gövdesi:** commit/tag/notes mesajı olmayan gövde komut gibi de denetlenir (ayrıştırıcı yanılsa da satır
  kaçmaz) — `cat <<EOF > f` gövdesinde tehlikeli komut metni geçerse yanlış pozitif olur; dosyayı Write ile yaz.
- **Tek ön işleme girişi (`_shell.prepareCommand`):** üç kapı ve bash-nudge aynı metni görür — CRLF → LF; PowerShell'de
  here-string (`@'⏎…⏎'@`, `@"⏎…⏎"@`, yalnızca kod bağlamında) düz tırnağa çevrilir, backtick tırnak dışında soyulur
  (`` ps`ql ``, `` Set-Con`tent ``), backtick⏎ devamdır, bash heredoc / `\⏎` uygulanmaz; bash'te heredoc gövdeleri ayrılır.
- **Yorum ve anahtar kelime:** kaçışsız kelime başındaki `#` (`${…}` dışında; backtick ikamesinde kapanışa kadar) satır
  sonuna kadar, PowerShell `<#…#>` de segmentlere girmez — yorumdaki kesme işareti sonraki satırı gizlemez. Heredoc
  ayrıştırıcısı yorumu daha geniş tanır (`)#` dahil; o satırdan sonrası komut olarak denetlenir). Komut konumundaki
  `if/then/else/elif/do/while/until/!/{/coproc` ve `function <ad>` atlanır, arkasındaki komut denetlenir.
- **Önek (tek tablo `_shell.skipPrefix`):** yönlendirmeler (`2>/dev/null`, `&>> f`, `>| f`, `{fd}>f`, `< x.sql`), env
  atamaları, `env`/`nice`/`time`/`exec`/`command`/`nohup`/`timeout`/`stdbuf`/`sudo`/`doas` ve kendi seçenekleri (bitişik
  değer dahil: `-n5`) atlanır; tabloda olmayan sarmalayıcı seçeneği engellenir (komut adı kayabilir). Önekten sonraki komut
  adı değişken/ikame/glob ise (`nice $G commit`) dolaylı çalıştırma. `env -C`/`sudo -D` = `cd` (aynı çağrıda git
  add/commit engel; yazma hedefi onay); `env -S` = kabuk. `command -v x` x'i çalıştırmaz. Baş komut git ya da yalnızca
  metin geçiren bir komut (`_shell.MENTION_ONLY`) değilse ve arkasında git yazma alt komutu varsa engellenir (`flock`,
  `ssh`, `docker`, `pnpm exec`, PowerShell `% { … }` …) — db-guard'ın psql kuralıyla aynı liste. pg araçlarında tanınmayan
  uzun seçenek engellenir (`_psql.mjs` araç tabloları).
- **Kabul edilen sınırlar (kullanıcı kararı 2026-10-17, tehdit modeli çizgisi — bilinçli gizleme):** brace / grup /
  fonksiyon / alias ile komut adı (`{git,push}`, `f(){ git "$@"; }`, `alias`, `Set-Alias`, `[Diagnostics.Process]::Start`)
  → BL-224; değer alan bilinmeyen git global seçeneği (`--attr-source`) → BL-225; tırnakla bölünmüş `ps''ql` db-guard ön
  süzgecinden geçer → BL-226; commit segmentinde başka komutun heredoc'u (`-m "$(xargs env <<'EOF' …)"`) mesaj sayılır,
  çözülemeyen değişken + glob'lu sır adı (`cat "$D"/.env*`) → BL-230; tırnaksız mesaj gövdesinde `$\⏎(…)`, `<<$"EOF"`
  ayracı, PowerShell akıllı tırnak (`‘ ’ “ ”`), `git checkout-index -a --f`, değişkenden/ikameden gelen araç adı
  (`P=psql; $P`, `$(which psql)`), metin geçiren sanılıp çalıştıran baş (`git -c alias.x='!psql…'`, `rg --pre`, `man -P`),
  `"$(case …)"`, `(( x << 2 ))`, file-guard'da başlatıcı arkasındaki okuma (`winpty cat .env`), extglob `@(#…)`, commit
  ikamesinde kabuk heredoc'u (`-m "$(bash <<'EOF' … EOF)"`) → BL-234.
  Bunlar kaza ya da naif enjeksiyonla yazılmaz; diske betik yazıp çalıştırma yolu zaten açıktır.

## Bilinçli istisnalar

- **content-lint:** Satıra `content-lint-ignore: <gerekçe>` yazılır. Gerekçesiz kullanım review'da bulgu sayılır.
- **bash-nudge:** `guard.config.json` → `nudge.enabled: false` (yalnızca geçici; tur kaydına yazılır).
- **ask kararları:** Kullanıcı onaylar. **Kapı dosyaları için "Always allow" / oturum onayı VERİLMEMELİ** ve kapı
  dosyası değişikliği auto modda yaptırılmamalı: hook `ask`'i soru göstermeden geçebilir (K1.1, neden ayırt edilemedi). `permissions.ask` kuralları yine sorar, ama tek katmana kalmamak için her
  kapı dosyası değişikliğini tek tek onayla.

## Test

```bash
pnpm test:tools
```
Her hook'un saf `handle` fonksiyonu sahte bağlamla sınanır. Çıkış sözleşmesi (exit kodu; iç hata ve bozuk girdide
fail-closed/open) K1 hook'ları için `hooks.contract.test.mjs` tablosunda, commit-guard/file-guard için ayrıca kendi
testlerinde alt süreçle sınanır. Alt süreç koşan her test ortamı `_testenv.hookEnv()`'den alır (boş sahte ev — kilit açıkken
de testler yeşil, gerçek işaret okunmaz; sözleşme testi zorlar). `commit-guard.hardening.test.mjs`'deki "engellenmeli" satırlarının hepsi önceki kapıdan
geçiyordu (kırmızı kanıt: `docs/audits/2026-09/k1.md`).

## Yeni hook eklerken

1. `_lib.mjs` iskeletini kullan: saf `handle(input, ctx)`, `runHook(name, handle, { failClosed })`.
2. Güvenlik kapısıysa fail-closed, gözlem/UX hook'uysa fail-open; `hooks.contract.test.mjs` tablosuna satır ekle
   (`ORBIT_HOOK_TEST_FAULT=throw|reject`).
3. Sır sızdırma: günlüğe komut metni ve env değeri yazma.
4. `.claude/.claude-check.sh` dosya listesine ve `settings.json` bağlarına ekle (mutlak yol; kapıysa `|| exit 2`); bu tabloyu güncelle.
