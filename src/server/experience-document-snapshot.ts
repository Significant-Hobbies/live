import { BUNDLED_PUBLIC_CATALOG, type PublicCatalog } from '~/lib/catalog-model';
import { readStoredPublicCatalog, type CatalogDatabase } from './catalog-store';

// Shared by the independently bundled Worker entry and Next renderer. This
// property lives only on a fresh environment object for the current request.
export const REQUEST_PUBLIC_CATALOG = Symbol.for('live.request.approved-experience-catalog');
type RequestCatalogEnvironment = { [REQUEST_PUBLIC_CATALOG]?: Promise<PublicCatalog> };

export function approvedCatalogForRequest(environment: object, database?: CatalogDatabase) {
  const snapshot = (environment as RequestCatalogEnvironment)[REQUEST_PUBLIC_CATALOG];
  if (snapshot) return snapshot;
  if (!database) return Promise.resolve(BUNDLED_PUBLIC_CATALOG);
  return readStoredPublicCatalog(database).catch((error: unknown) => {
    if (error instanceof Error && /no such table: ExperienceCatalog/.test(error.message))
      return BUNDLED_PUBLIC_CATALOG;
    throw error;
  });
}
