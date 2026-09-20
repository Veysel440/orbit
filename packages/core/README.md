# @orbit/core

Tüm paketlerin paylaştığı, bağımlılıksız çekirdek. **DB, HTTP, Redis bilmez.**

| Modül       | İçerik                                                                                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `errors.ts` | `AppError` (abstract; `toJSON` 5xx'te maskeler) + 404/401/403/422/409/429/503/500 alt sınıfları; `isAppError`, `toAppError` (ham hata yalnızca `cause`), `describeError` (log/DLQ-güvenli özet) |
| `result.ts` | `Result<T, E>` (`ok`/`err`), `map`, `mapErr`, `andThen`, `all`, `unwrap`, `unwrapOr`, `fromThrowable`, `fromPromise`                                                                            |
| `ids.ts`    | `uuidv7()` — RFC 9562, process içi monoton sayaç; `isUuid`, `isUuidV7`, `uuidv7Timestamp`                                                                                                       |
| `clock.ts`  | `Clock` arayüzü, `systemClock`, `FixedClock` (test), `toIsoUtc`                                                                                                                                 |

Kurallar:

- Domain kodu `new Date()` / `Date.now()` çağırmaz; `Clock` enjekte edilir.
- Beklenen iş sonucu (`NotFound`, `Conflict`) `Result` ile döner; exception yalnızca beklenmeyen durum.
- HTTP eşlemesi burada değil, `apps/api/src/plugins/error-mapper.ts`'de (`httpStatus` ipucu ile).

```bash
pnpm --filter @orbit/core test
```
