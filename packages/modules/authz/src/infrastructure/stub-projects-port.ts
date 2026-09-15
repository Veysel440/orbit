import { isUuid } from '@orbit/core';

import type { ProjectsReadPort } from '../application/ports.js';

/**
 * Faz 1 stub (plan §7.4): projects modülü (M1) gelene kadar composition root bunu geçirir.
 * `findById` uuid'yi olduğu gibi kabul eder (lead yok; K8: proje varlığı kontrol edilmez), `findByKey` → null
 * (anahtarla erişim M1 ile), `listAll` → [] (browsable admin dışı boş; M1 ile dolar).
 */
export function createStubProjectsPort(): ProjectsReadPort {
  return {
    async findById(_tx, projectId) {
      return isUuid(projectId)
        ? { id: projectId, key: projectId, leadId: null, archived: false }
        : null;
    },
    async findByKey() {
      return null;
    },
    async listAll() {
      return [];
    },
  };
}
