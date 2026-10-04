import { ConflictError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import {
  SchemeInput,
  SetDefaultSchemeInput,
  UpdateSchemeInput,
  UuidSchema,
  parseOrThrow,
  type SchemeDto,
} from '@orbit/contracts';

import {
  assertSchemeConditionBudget,
  assertSchemeDeletable,
  assertSchemeLimit,
  type Grant,
  type PermissionScheme,
} from '../domain/scheme.js';
import type { AuthzCtx, AuthzDeps, CommandCtx } from './context.js';
import type { NewGrant } from './ports.js';
import type { DecisionApi } from './decision.js';
import { toSchemeDto } from './dto.js';
import { publishAuthzChanged } from './events.js';
import { describeMissing, grantReferences, pinReferences } from './references.js';

export interface SchemesApi {
  list(ctx: AuthzCtx): Promise<SchemeDto[]>;
  /** `grants[]` + `projectCount` ile. */
  get(ctx: AuthzCtx, schemeId: string): Promise<SchemeDto>;
  create(ctx: CommandCtx, input: SchemeInput): Promise<SchemeDto>;
  update(ctx: CommandCtx, schemeId: string, input: UpdateSchemeInput): Promise<SchemeDto>;
  delete(ctx: CommandCtx, schemeId: string): Promise<void>;
  setDefault(ctx: CommandCtx, input: SetDefaultSchemeInput): Promise<void>;
}

export async function requireScheme(
  deps: Pick<AuthzDeps, 'repo'>,
  ctx: AuthzCtx,
  rawSchemeId: string,
  mode: 'read' | 'lock' = 'read',
): Promise<PermissionScheme> {
  const schemeId = parseOrThrow(UuidSchema, rawSchemeId, 'Geçersiz scheme id');
  const scheme =
    mode === 'lock'
      ? await deps.repo.schemes.findByIdForUpdate(ctx, schemeId)
      : await deps.repo.schemes.findById(ctx, schemeId);
  if (!scheme) throw new NotFoundError('Permission scheme not found');
  return scheme;
}

export function createSchemesApi(deps: AuthzDeps, decisions: DecisionApi): SchemesApi {
  const { repo } = deps;

  async function assertNameFree(ctx: AuthzCtx, name: string, exceptId?: string): Promise<void> {
    const clash = await repo.schemes.findByName(ctx, name);
    if (clash && clash.id !== exceptId) {
      throw new ConflictError(`"${name}" adlı scheme zaten var`, {
        details: { reason: 'SCHEME_NAME_TAKEN', schemeId: clash.id },
      });
    }
  }

  /**
   * Kopya kaynağının grantee'leri sabitlenir (A7b S4, BG-66): artık var olmayan rol / grup / üye — temizliği bekleyen
   * kalıntı — kopyalanırsa onu hedefleyen temizlik bir daha gelmez (yetim çoğalır) → 422, hiçbir şey yazılmaz.
   * BL-200: grantee'si yeniden davet edilmiş kullanıcının ÖNCEKİ üyelikten kalan grant'i de kalıntıdır — kopya DB'de
   * yeni damga alır (`clock_timestamp()` > since) ve uzlaştırmadan kaçardı (kalıcı yetki) → aynı 422. Kalıntı sınırı
   * uzlaştırmayla aynı: `created_at < sinceExact`, SQL'de µs (`grants.residueGranteeIds`; JS `Date` ms'e kırpardı).
   */
  async function assertSourceGranteesExist(
    ctx: AuthzCtx,
    sourceId: string,
    grants: readonly Grant[],
  ): Promise<void> {
    const { missing, memberships } = await pinReferences(deps, ctx, grantReferences(grants));
    const bounds = [...memberships].map(([userId, m]) => ({ userId, before: m.sinceExact }));
    const stale = (await repo.grants.residueGranteeIds(ctx, sourceId, bounds)).map(
      (userId) => `user:${userId.toLowerCase()} (önceki üyelik)`,
    );
    const problems = [...describeMissing(missing), ...stale];
    if (problems.length > 0) {
      throw new ValidationError(
        'Kaynak scheme artık var olmayan ya da önceki üyelikten kalan grantee içeriyor',
        [
          {
            path: 'copyFromSchemeId',
            message: `Bu tenant'ta bulunamadı / kalıntı: ${problems.join(', ')}`,
            code: 'not_found',
          },
        ],
      );
    }
  }

  return {
    async list(ctx) {
      return (await repo.schemes.list(ctx)).map((scheme) =>
        toSchemeDto(scheme, { projectCount: scheme.projectCount }),
      );
    },
    async get(ctx, rawSchemeId) {
      const scheme = await requireScheme(deps, ctx, rawSchemeId);
      const [grants, projectCount] = await Promise.all([
        repo.grants.listForScheme(ctx, scheme.id),
        repo.assignments.countForScheme(ctx, scheme.id),
      ]);
      return toSchemeDto(scheme, { grants, projectCount });
    },

    async create(ctx, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const input = parseOrThrow(SchemeInput, rawInput);
      assertSchemeLimit(await repo.schemes.count(ctx));
      await assertNameFree(ctx, input.name);
      const source = input.copyFromSchemeId
        ? await requireScheme(deps, ctx, input.copyFromSchemeId)
        : null;
      const sourceGrants = source ? await repo.grants.listForScheme(ctx, source.id) : [];
      // K-49: kopya bütçeyi aşan eski veriyi çoğaltamaz; kontrol her yazımdan ÖNCE
      assertSchemeConditionBudget(sourceGrants);
      if (source) await assertSourceGranteesExist(ctx, source.id, sourceGrants);
      const now = deps.clock.now();
      const scheme: PermissionScheme = {
        id: uuidv7(),
        name: input.name,
        description: input.description ?? null,
        isDefault: false,
        createdAt: now,
        updatedAt: now,
      };
      await repo.schemes.insert(ctx, scheme);
      if (source) {
        const copied: NewGrant[] = sourceGrants.map(({ createdAt: _source, ...grant }) => ({
          ...grant,
          id: uuidv7(),
          schemeId: scheme.id,
          createdBy: ctx.actor.userId,
        }));
        await repo.grants.insertMany(ctx, copied); // tek statement (≤ 1000 satır); createdAt DB'den
      }
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: scheme.id },
        {
          kind: 'scheme.created',
          schemeId: scheme.id,
          name: scheme.name,
          ...(source ? { copiedFrom: source.id } : {}),
        },
        {},
      );
      return toSchemeDto(scheme);
    },

    async update(ctx, rawSchemeId, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const input = parseOrThrow(UpdateSchemeInput, rawInput);
      const scheme = await requireScheme(deps, ctx, rawSchemeId);
      const patch: { name?: string; description?: string | null } = {};
      if (input.name !== undefined && input.name !== scheme.name) {
        await assertNameFree(ctx, input.name, scheme.id);
        patch.name = input.name;
      }
      if (input.description !== undefined && input.description !== scheme.description) {
        patch.description = input.description;
      }
      if (Object.keys(patch).length === 0) return toSchemeDto(scheme);
      const updated = await repo.schemes.update(ctx, scheme.id, {
        ...patch,
        updatedAt: deps.clock.now(),
      });
      if (!updated) throw new NotFoundError('Permission scheme not found');
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: scheme.id },
        { kind: 'scheme.updated', schemeId: scheme.id, name: updated.name },
        {},
      );
      return toSchemeDto(updated);
    },

    /** Varsayılan / atanmış scheme silinemez (409; RESTRICT FK son savunma). Grant'ler CASCADE. */
    async delete(ctx, rawSchemeId) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const scheme = await requireScheme(deps, ctx, rawSchemeId);
      assertSchemeDeletable(scheme, await repo.assignments.countForScheme(ctx, scheme.id));
      const deleted = await repo.schemes.delete(ctx, scheme.id);
      if (!deleted) {
        // yarış: bu arada varsayılan yapıldı (repo DELETE'i is_default=false ile koşullu) ya da silindi
        throw new ConflictError(
          'Scheme bu arada varsayılan yapıldı ya da silindi; yeniden deneyin',
          {
            details: { reason: 'DEFAULT_SCHEME', schemeId: scheme.id },
          },
        );
      }
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: scheme.id },
        { kind: 'scheme.deleted', schemeId: scheme.id, name: scheme.name },
        {},
      );
    },

    /** Yalnızca atama satırı olmayan (güvenlik ağı) projeleri etkiler; nadir → tenant gen'i. */
    async setDefault(ctx, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const input = parseOrThrow(SetDefaultSchemeInput, rawInput);
      const next = await requireScheme(deps, ctx, input.schemeId);
      if (next.isDefault) return;
      const current = await repo.schemes.findDefault(ctx);
      if (!current) {
        throw new ConflictError(
          'Tenant için varsayılan scheme yok; önce tenant:provision çalıştırın',
          {
            details: { reason: 'NO_DEFAULT_SCHEME' },
          },
        );
      }
      await repo.schemes.setDefault(ctx, {
        fromId: current.id,
        toId: next.id,
        at: deps.clock.now(),
      });
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: next.id },
        { kind: 'scheme.default_changed', schemeId: next.id, previousSchemeId: current.id },
        { tenant: true },
      );
    },
  };
}
