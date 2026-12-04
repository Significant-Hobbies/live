import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { join } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';
import { require as loadTypescript } from 'tsx/cjs/api';
import { LIVE_CANONICAL_HOST, LIVE_HOSTS } from '../live-origins.mjs';

const { BUNDLED_PUBLIC_CATALOG } = loadTypescript('../src/lib/catalog-model.ts', import.meta.url);
const documentsPerChunk = 8;
const maxChunkBytes = 1024 * 1024;

function documentHeaders(source) {
  const headers = {
    'content-type': source['content-type'],
    vary: 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch',
    'x-opennext': '1',
  };
  for (const name of [
    'link',
    'x-powered-by',
    'content-security-policy',
    'x-content-type-options',
    'referrer-policy',
    'x-frame-options',
  ]) {
    if (source[name]) headers[name] = source[name];
  }
  return headers;
}

async function captureDocument(host, slug, port) {
  const path = `/experiences/${slug}`;
  const request = get({
    hostname: '127.0.0.1',
    port,
    path,
    headers: { Host: host, 'X-Forwarded-Proto': 'https', Accept: 'text/html' },
    signal: AbortSignal.timeout(30_000),
  });
  const [response] = await once(request, 'response');
  const chunks = [];
  for await (const part of response) chunks.push(part);
  const body = Buffer.concat(chunks);
  const html = body.toString('utf8');
  if (
    response.statusCode !== 200 ||
    !response.headers['content-type']?.includes('text/html') ||
    response.headers['set-cookie'] ||
    response.headers['content-security-policy']?.includes('nonce-') ||
    /https?:\/\/(?:localhost|127\.0\.0\.1):/.test(html) ||
    !html.includes('Saves privately on this device. No account needed.') ||
    !html.includes(`rel="canonical" href="https://${LIVE_CANONICAL_HOST}${path}"`) ||
    !html.includes('self.__next_f.push(') ||
    !html.includes('/_next/static/') ||
    !html.includes('</html>')
  )
    throw new Error(`Invalid anonymous ${path} for ${host}`);
  const headers = documentHeaders(response.headers);
  const key = createHash('sha256').update(JSON.stringify(headers)).update(body).digest('hex');
  return { path, body, headers, key };
}

// Keep captures private to the Worker. The allowed URL still checks the current
// approval snapshot before it can read any release bytes from a compressed group.
export async function captureExperienceDocuments(directory, port) {
  const hostKeys = Object.fromEntries(LIVE_HOSTS.map((host) => [host, {}]));
  const documents = {};
  const groups = [];
  let parts = [];
  let offset = 0;
  function finishGroup() {
    if (!parts.length) return;
    const bytes = brotliCompressSync(Buffer.concat(parts), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
    });
    groups.push(bytes.toString('base64'));
    parts = [];
    offset = 0;
  }
  for (const { slug } of BUNDLED_PUBLIC_CATALOG.items) {
    for (const host of LIVE_HOSTS) {
      const { body, path, headers, key } = await captureDocument(host, slug, port);
      hostKeys[host][path] = key;
      if (documents[key]) continue;
      if (body.length > maxChunkBytes) throw new Error(`Captured document too large for ${path}`);
      if (parts.length === documentsPerChunk || offset + body.length > maxChunkBytes) finishGroup();
      documents[key] = { group: groups.length, offset, length: body.length, headers };
      parts.push(body);
      offset += body.length;
    }
  }
  finishGroup();
  await writeFile(
    join(directory, '.open-next/experience-document-keys.json'),
    JSON.stringify(hostKeys)
  );
  await writeFile(
    join(directory, '.open-next/experience-documents.mjs'),
    `export const experienceDocuments = ${JSON.stringify(documents)};\nexport const experienceChunks = ${JSON.stringify(groups)};\n`
  );
  console.log(
    `[cf-build] Captured ${Object.keys(documents).length} public experience documents in ${groups.length} private groups.`
  );
}
