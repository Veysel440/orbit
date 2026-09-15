# @orbit/contracts

Modüller arası paylaşılan zod şemaları ve tipler (ilke #6: dış girdi zod ile doğrulanır; iç tipler buradan türer).
Fastify/DB tipleri buraya girmez — yalnızca saf veri sözleşmeleri.

- `validation.ts` — `parseOrThrow(schema, input)`: zod → `ValidationError` (422) köprüsü, issue path'leri `a.b.c`
- `request-context.ts` — `Actor` (`userId`, `kind: user|api_token|service`, `tokenScopes?`), `RequestContext` (`request.ctx`),
  `TokenScope` (`read ⊂ write ⊂ admin`, `scopeCovers`), `MembershipStatus`
- `identity.ts` — HTTP/komut girdileri (`InviteMemberInput`, `GroupInput`, `CreateApiTokenInput`, …; hepsi `.strict()`),
  DTO'lar (`MeResponse`, `MemberDto`, …), event adları (`IDENTITY_EVENTS`) ve payload tipleri, `EVENT_USER_LIST_CAP`
- `authz.ts` — M7-P3 ile (izin kataloğu, `AuthzChangedPayloadSchema`)

Kural: bir modülün girdi/çıktı şeması başka modül ya da `apps/web` tarafından kullanılıyorsa burada yaşar.
