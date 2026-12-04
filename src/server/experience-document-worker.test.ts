// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { brotliCompressSync } from 'node:zlib';
import {
  BUNDLED_PUBLIC_CATALOG,
  mergePublicCatalog,
  type PublicCatalogRow,
} from '../lib/catalog-model';
import { matchesCapturedExperience } from '../lib/experience-documents';
import { approvedCatalogForRequest } from './experience-document-snapshot';
import { renderCheckedExperience } from '../../experience-document-worker';

const slug = 'create-a-personal-annual-report';
const other = 'try-kalamkari-drawing-on-cloth-with-an-artisan';
const document = {
  group: 0,
  offset: 3,
  length: Buffer.byteLength('anonymous release document'),
  headers: { 'content-type': 'text/html' },
};

const chunks = [brotliCompressSync('preanonymous release documentpost').toString('base64')];

function testDatabase(rows: PublicCatalogRow[]) {
  const all = vi.fn(async () => ({ results: rows }));
  const database = { prepare: vi.fn(() => ({ all })) };
  return { db: database as unknown as Parameters<typeof approvedCatalogForRequest>[1], all };
}

describe('release-captured anonymous experiences', () => {
  it('serves a document only when the full entry and ordered related entries match', async () => {
    const { db, all } = testDatabase([]);
    const renderer = vi.fn();
    const response = await renderCheckedExperience({ DB: db }, slug, document, chunks, renderer);
    expect(await response.text()).toBe('anonymous release document');
    expect(all).toHaveBeenCalledTimes(1);
    expect(renderer).not.toHaveBeenCalled();
    expect(matchesCapturedExperience(BUNDLED_PUBLIC_CATALOG, 'missing')).toBe(false);
    expect(matchesCapturedExperience(BUNDLED_PUBLIC_CATALOG, other)).toBe(true);
  });

  it('preserves the renderer when release bytes are missing or malformed', async () => {
    const { db, all } = testDatabase([]);
    const renderer = vi.fn(async () => new Response('current document'));
    for (const available of [[], ['invalid'], [brotliCompressSync('short').toString('base64')]]) {
      expect(
        await (
          await renderCheckedExperience({ DB: db }, slug, document, available, renderer)
        ).text()
      ).toBe('current document');
    }
    expect(all).toHaveBeenCalledTimes(3);
  });

  it('reuses the live approval snapshot in fallback for an operator edit', async () => {
    const row = BUNDLED_PUBLIC_CATALOG.bySlug.get(slug)!;
    const { db, all } = testDatabase([{ ...row, description: 'Operator-edited summary' }]);
    const response = await renderCheckedExperience(
      { DB: db },
      slug,
      document,
      chunks,
      async (env) => {
        const catalog = await approvedCatalogForRequest(env, db);
        return new Response(catalog.bySlug.get(slug)?.description);
      }
    );
    expect(await response.text()).toBe('Operator-edited summary');
    expect(all).toHaveBeenCalledTimes(1);
  });

  it('honors additions and edits to the related list, even when the selected entry is identical', () => {
    const entry = BUNDLED_PUBLIC_CATALOG.bySlug.get(slug)!;
    const catalog = mergePublicCatalog(
      [
        {
          ...entry,
          slug: 'community-related',
          title: `${entry.title} project`,
          description: 'Community alternative',
        },
      ],
      'database'
    );
    expect(catalog.bySlug.get(slug)).toEqual(entry);
    expect(matchesCapturedExperience(catalog, slug)).toBe(false);
  });

  it('keeps the regular renderer when the approved table or binding is missing', async () => {
    const renderer = vi.fn(async () => new Response('regular page'));
    const { db, all } = testDatabase([]);
    all.mockRejectedValueOnce(new Error('no such table: ExperienceCatalog'));
    for (const environment of [{}, { DB: db }]) {
      expect(
        await (await renderCheckedExperience(environment, slug, document, chunks, renderer)).text()
      ).toBe('regular page');
    }
    expect(all).toHaveBeenCalledTimes(1);
    expect(renderer).toHaveBeenCalledTimes(2);
  });

  it('surfaces an existing read failure without retrying D1 or serving the release document', async () => {
    const { db, all } = testDatabase([]);
    all.mockRejectedValueOnce(new Error('Database temporarily unavailable'));
    await expect(
      renderCheckedExperience({ DB: db }, slug, document, chunks, async (env) => {
        await approvedCatalogForRequest(env, db);
        return new Response('Unexpected');
      })
    ).rejects.toThrow('Database temporarily unavailable');
    expect(all).toHaveBeenCalledTimes(1);
  });
});
