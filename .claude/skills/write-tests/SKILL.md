---
name: write-tests
description: Verilen dosya/modül için eksik testleri yazar (unit + integration)
---
Hedef: $ARGUMENTS

1. Hedefteki public fonksiyonları ve dallanmaları listele.
2. Mevcut testleri oku; kapsanmayan davranışları çıkar.
3. Unit: domain ve application katmanı; repository'yi in-memory fake ile değiştir.
4. Integration: repository'ler için testcontainers Postgres; her test kendi tenant'ını oluşturur.
5. Edge case'ler: boş girdi, yetkisiz kullanıcı, farklı tenant, concurrent update (version), büyük veri.
6. Çalıştır, hepsi yeşil olana kadar düzelt. Kırmızı bırakma.
