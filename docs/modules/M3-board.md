# M3 — Tahta Sıralaması ve Senkronizasyon (Lexorank / Fractional Indexing & Real-Time Sync)

> Paketler: `packages/modules/boards`, `packages/modules/realtime` · Faz 5
> Tam bölüm (veri modeli, lexorank algoritması, move komutu, realtime mimarisi, edge case'ler, API,
> test stratejisi, kabul kriterleri, prompt zinciri): [docs/plan.md → M3](../plan.md#m3--tahta-sıralaması-ve-senkronizasyon-lexorank--fractional-indexing--real-time-sync)

## Problem
Kullanıcı tahtada kartı sürükler; sıra kalıcı olmalı, her sürüklemede tüm kartların
`position` sütununu güncellemek (O(n)) kabul edilemez. Aynı tahtaya bakan 20 kişi
değişikliği anında görmeli; çakışmalar tutarlı çözülmeli.

## Tasarım kararı
- **Lexorank (string-based fractional indexing).** `rank` sütunu base-62 string. İki kart
  arasına yeni kart eklemek = iki string arasında yeni string üretmek, tek satır güncelleme.
- **Bucket prefix** (`0|`, `1|`, `2|`): Jira'nın yöntemi. String'ler uzayınca (ör. >64 char)
  arka planda "rebalance" job'u kartları bir sonraki bucket'a düzgün aralıklarla yeniden
  yazar; canlı işlemler kilitlenmez.
- **Rank scope = proje** (Jira gibi tek global rank). Board sadece filtre + sütun eşlemesidir;
  aynı issue iki tahtada aynı rank'la görünür.
- **Realtime:** outbox → Redis pub/sub → WebSocket gateway → room (`board:<id>`, `issue:<key>`).
  Client optimistic update yapar, server event'i `version` ile karşılaştırır; stale event'i
  düşürür. Çakışmada server kazanır, UI "güncellendi" toast'ı gösterir.
- Açıklama alanı için **collaborative editing (Yjs)** v2; MVP'de "başkası düzenliyor" kilidi
  (presence) yeterli.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module boards`)._

## Lexorank algoritması
_Plan aşamasında doldurulur._

## Realtime mimarisi
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Sürükleme tek satır UPDATE (SQL log ile doğrulandı)
- [ ] Rebalance canlı trafik altında sıra bozmadan tamamlanıyor
- [ ] 2 tarayıcı arasında < 300ms senkron
- [ ] Sütuna bırakma = workflow transition; transition yoksa kart geri zıplıyor ve hata mesajı

## Durum
Henüz başlanmadı.
