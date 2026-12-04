import { Buffer } from 'node:buffer';
import { brotliDecompressSync } from 'node:zlib';
import { matchesCapturedExperience } from './src/lib/experience-documents';
import {
  approvedCatalogForRequest,
  REQUEST_PUBLIC_CATALOG,
} from './src/server/experience-document-snapshot';
import type { CatalogDatabase } from './src/server/catalog-store';

type CapturedDocument = {
  group: number;
  offset: number;
  length: number;
  headers: Record<string, string>;
};

export async function renderCheckedExperience(
  environment: { DB?: CatalogDatabase },
  slug: string,
  document: CapturedDocument | undefined,
  chunks: readonly string[],
  renderCurrent: (environment: object) => Promise<Response>
) {
  if (!environment.DB || !document) return renderCurrent(environment);
  const snapshot = approvedCatalogForRequest(environment, environment.DB);
  const fallback = () => renderCurrent({ ...environment, [REQUEST_PUBLIC_CATALOG]: snapshot });
  const current = await snapshot.catch(() => null);
  if (current?.source !== 'database' || !matchesCapturedExperience(current, slug))
    return fallback();
  // Decompress a single bounded group only after checking its live public model.
  try {
    const bytes = brotliDecompressSync(Buffer.from(chunks[document.group]!, 'base64'), {
      maxOutputLength: 1024 * 1024,
    });
    if (document.offset + document.length > bytes.length) return fallback();
    return new Response(
      new Uint8Array(bytes.subarray(document.offset, document.offset + document.length)),
      {
        headers: document.headers,
      }
    );
  } catch {
    return fallback();
  }
}
