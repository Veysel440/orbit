import type { BrowsableProjectsDto } from '@orbit/contracts';

/**
 * `browsableProjects` saf birleştirme (plan §6.5). Girdiler application katmanında 3 sorgu + 2 port ile
 * toplanır; burada yalnızca küme cebiri. Koşullu `project.browse` grant'i OLAMAZ (K4) → hesap issue'suz tamdır.
 */
export interface BrowseInputs {
  userId: string;
  membershipActive: boolean;
  isTenantAdmin: boolean;
  /** Arşivsiz projeler (ProjectsReadPort.listAll). */
  projects: ReadonlyArray<{ id: string; leadId: string | null }>;
  /** Açık atamalar: projectId → schemeId; satırı olmayan proje tenant varsayılanını kullanır. */
  assignments: ReadonlyMap<string, string>;
  defaultSchemeId: string | null;
  /** `project.browse` grant'i anyone_logged_in / user=u / group∈G olan scheme'ler. */
  staticSchemeIds: ReadonlySet<string>;
  /** project_role_actors (u ∨ G) ⋈ grant(browse, role) ⋈ projenin scheme'i — SQL'de çözülmüş proje kümesi. */
  roleProjectIds: ReadonlySet<string>;
  /** `project.browse` → `project_lead` grant'i olan scheme'ler (lead olunan projelerle kesişir). */
  leadSchemeIds: ReadonlySet<string>;
}

export function computeBrowsable(input: BrowseInputs): BrowsableProjectsDto {
  if (!input.membershipActive) return { all: false, projectIds: [] };
  if (input.isTenantAdmin) return { all: true };

  const projectIds = input.projects
    .filter((project) => {
      const schemeId = input.assignments.get(project.id) ?? input.defaultSchemeId;
      if (schemeId === null) return false;
      if (input.staticSchemeIds.has(schemeId)) return true;
      if (input.roleProjectIds.has(project.id)) return true;
      return project.leadId === input.userId && input.leadSchemeIds.has(schemeId);
    })
    .map((project) => project.id)
    .sort();
  return { all: false, projectIds };
}
