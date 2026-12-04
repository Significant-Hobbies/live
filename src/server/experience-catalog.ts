import { cache } from 'react';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import type { CatalogQuery } from '~/lib/catalog-types';
import { CATALOG_CATEGORIES } from '~/lib/catalog-seed';
import { BUNDLED_PUBLIC_CATALOG, catalogPage } from '~/lib/catalog-model';
import { approvedCatalogForRequest } from './experience-document-snapshot';

export function catalogDatabase() {
  return getCloudflareContext().env.DB;
}

export const publicExperienceCatalog = cache(async () => {
  let environment: CloudflareEnv;
  try {
    environment = getCloudflareContext().env;
  } catch (error) {
    if (
      error instanceof Error &&
      /getCloudflareContext|Cloudflare context|CloudflareContext/.test(error.message)
    )
      return BUNDLED_PUBLIC_CATALOG;
    throw error;
  }
  return approvedCatalogForRequest(environment, environment.DB);
});

export async function searchExperienceCatalog(query: CatalogQuery) {
  return catalogPage(await publicExperienceCatalog(), query, CATALOG_CATEGORIES);
}

export async function findPublicExperience(slug: string) {
  return (await publicExperienceCatalog()).bySlug.get(slug);
}
