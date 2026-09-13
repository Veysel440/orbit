# M7 — Güvenlik, İzinler ve Çoklu Kiracılık (Hierarchical RBAC/ABAC & Multi-Tenancy)

> Paketler: `packages/modules/identity`, `packages/modules/authz` · Faz 1 (çekirdek; her şey buna bağımlı)
> Tam bölüm (veri modeli, yetki değerlendirme algoritması, request pipeline, güvenlik kontrol listesi,
> edge case'ler, API, test stratejisi, kabul kriterleri, prompt zinciri):
> [docs/plan.md → M7](../plan.md#m7--güvenlik-i̇zinler-ve-çoklu-kiracılık-hierarchical-rbacabac--multi-tenancy)
> İlgili ADR: [0002-multi-tenancy-rls](../adr/0002-multi-tenancy-rls.md)

## Problem
Bir DB'de yüzlerce müşteri (tenant); birinin verisi diğerine asla sızmamalı. Tenant içinde
proje bazlı roller, grup üyelikleri, "assignee kendi issue'sunu düzenleyebilir" gibi
özne-bağımlı kurallar, issue seviyesinde gizlilik (security level). Yetki kontrolü hem tekil
(`can?`) hem toplu (JQL'de "görebildiği projeler") hızlı olmalı.

## Tasarım kararı
- **Tenancy: shared DB + shared schema + `tenant_id` + Postgres RLS.** Basit operasyon,
  düşük maliyet, RLS ile derin savunma. Büyük müşteriler için "dedicated DB" yolu
  connection router ile sonradan açılabilir (tenant → DSN eşlemesi).
  Alternatifler: schema-per-tenant (migration ×N, connection pool sorunu), DB-per-tenant
  (en izole, en pahalı).
- **Yetki modeli: Permission Scheme (Jira) + Project Role + koşul (ABAC-lite).**
  Grant = (permission, grantee). Grantee tipleri: `user`, `group`, `project_role`,
  `assignee`, `reporter`, `project_lead`, `anyone_logged_in`. Koşullar issue bağlamında
  değerlendirilir ("assignee" grant'i sadece o issue için geçerli).
- **Etkin izin seti cache'i:** (user, project) → `Set<permission>` (Redis, TTL 5dk +
  event ile invalidation). Issue-bağımlı grant'ler cache'lenmez, runtime'da bakılır.
- **Issue security levels** (v2): `issue_security_schemes`, `security_levels`, `issues.security_level_id`;
  JQL'e ek filtre.
- Authn: OIDC (Auth.js) + kendi `sessions` tablosu; API token (hash'li), service account.
  SAML v2.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module authz`, `/plan-module identity`)._

## Yetki değerlendirme algoritması
_Plan aşamasında doldurulur._

## Request pipeline
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Yeni tablo eklendiğinde RLS policy yoksa CI fail (script: `pg_policies` kontrolü)
- [ ] İzin matrisi testi yeşil; `can()` p99 < 2ms (cache hit)
- [ ] Yetkisiz kaynak 404/403 policy'si dokümante ve tutarlı
- [ ] security-reviewer subagent raporunda blocker yok

## Durum
Henüz başlanmadı.
