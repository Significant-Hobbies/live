import { isDeepStrictEqual } from 'node:util';
import {
  BUNDLED_PUBLIC_CATALOG,
  relatedPublicExperiences,
  type PublicCatalog,
} from './catalog-model';

export function matchesCapturedExperience(catalog: PublicCatalog, slug: string) {
  const baseline = BUNDLED_PUBLIC_CATALOG.bySlug.get(slug);
  const current = catalog.bySlug.get(slug);
  if (!baseline || !current || !isDeepStrictEqual(current, baseline)) return false;
  return isDeepStrictEqual(
    relatedPublicExperiences(catalog, current),
    relatedPublicExperiences(BUNDLED_PUBLIC_CATALOG, baseline)
  );
}
