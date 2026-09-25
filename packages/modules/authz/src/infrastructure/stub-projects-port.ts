import { isUuid } from '@orbit/core';

import { authzCtx } from '../application/context.js';
import type { AuthzRepository, ProjectsReadPort } from '../application/ports.js';

/**
 * Faz 1 stub (plan §7.4): projects modülü (M1) gelene kadar composition root bunu geçirir.
 * `findById` yalnızca authz'de scheme ataması olan uuid'yi proje sayar (M1 öncesi "bilinen proje" = `initProject`
 * izi; K-19 / BL-93 — rastgele uuid gen/L2 yazdıramaz). Karar semantiği değişmez (K8: bilinmeyen proje → lead
 * yok, varsayılan scheme). `findByKey` → null (anahtarla erişim M1 ile), `listAll` → [] (browsable admin dışı
 * boş; M1 ile dolar).
 */
export function createStubProjectsPort(
  repo: Pick<AuthzRepository, 'assignments'>,
): ProjectsReadPort {
  return {
    async findById(tx, projectId) {
      if (!isUuid(projectId)) return null;
      const assignment = await repo.assignments.get(authzCtx(tx), projectId);
      return assignment ? { id: projectId, key: projectId, leadId: null, archived: false } : null;
    },
    async findByKey() {
      return null;
    },
    async listAll() {
      return [];
    },
  };
}
