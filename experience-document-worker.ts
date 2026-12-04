import { matchesCapturedExperience } from './src/lib/experience-documents';
import {
  approvedCatalogForRequest,
  REQUEST_PUBLIC_CATALOG,
} from './src/server/experience-document-snapshot';
import type { CatalogDatabase } from './src/server/catalog-store';

export async function renderCheckedExperience(
  environment: { DB?: CatalogDatabase },
  slug: string,
  document: { gzip: string; headers: Record<string, string> },
  renderCurrent: (environment: object) => Promise<Response>
) {
  if (!environment.DB) return renderCurrent(environment);
  const snapshot = approvedCatalogForRequest(environment, environment.DB);
  const fallback = () => renderCurrent({ ...environment, [REQUEST_PUBLIC_CATALOG]: snapshot });
  const current = await snapshot.catch(() => null);
  if (current?.source !== 'database' || !matchesCapturedExperience(current, slug))
    return fallback();
  const bytes = Uint8Array.from(atob(document.gzip), (char) => char.charCodeAt(0));
  const body = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(body, { headers: document.headers });
}
