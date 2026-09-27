import type { AuthzInvalidate } from '@orbit/contracts';

/**
 * Referans temizliği (plan §8.2; BL-91): FK'sız çapraz-modül referansının (project_id, actor_id, grantee_id) sahibi
 * silindiğinde neyin temizleneceği ve hangi gen'lerin yenileneceği. Saf: repository/outbox bilmez — tetikleyici
 * (consumer, ileride CLI / M1 senkron yol) hedefi kurar, `application/cleanup.commands.ts` satırları siler ve bu
 * kuralla tam 1 `authz.changed{cleanup}` yayınlar.
 */
export type CleanupTarget =
  | { cause: 'group_deleted'; groupId: string }
  | { cause: 'member_removed'; userId: string }
  | { cause: 'project_deleted'; projectId: string }
  | { cause: 'role_deleted'; roleId: string };

export interface CleanupRemoved {
  actors: number;
  grants: number;
  assignments: number;
}

/**
 * Silinen satırlara göre invalidation bloğu; hiçbir şey silinmediyse `null` (event yok — ikinci teslim idempotent).
 *  - `group_deleted` → tenant gen'i (eski üyeler bilinmiyor)
 *  - `member_removed` → kullanıcı gen'i; kullanıcı grantee'si silindiyse grant seti de değişti → tenant gen'i
 *  - `project_deleted` → proje + browse gen'leri
 *  - `role_deleted` (BG-41) → boş: rolün aktörleri CASCADE ile gitti, `role.deleted` tenant gen'ini zaten yeniledi;
 *    kimsenin taşımadığı role verilmiş (yarışta sonradan yazılmış) grant etkin yetki vermez
 */
export function invalidateForCleanup(
  target: CleanupTarget,
  removed: CleanupRemoved,
): AuthzInvalidate | null {
  if (removed.actors + removed.grants + removed.assignments === 0) return null;
  switch (target.cause) {
    case 'group_deleted':
      return { tenant: true };
    case 'member_removed':
      return removed.grants > 0
        ? { userIds: [target.userId], tenant: true }
        : { userIds: [target.userId] };
    case 'project_deleted':
      return { projectIds: [target.projectId], browse: true };
    case 'role_deleted':
      return {};
  }
}
