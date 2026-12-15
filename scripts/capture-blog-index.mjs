// Capture the actual reviewed Next route, at its public URL, with no credentials
// or filters. The resulting RSC hydration data belongs to /blog on the same host.
import { get } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIVE_CANONICAL_HOST, LIVE_HOSTS } from '../live-origins.mjs';
import { captureExperienceDocuments } from './capture-experience-documents.mjs';
import { publicBlogArtifacts } from '../.open-next/cache-release.mjs';

const directory = process.cwd();
const buildId = (await readFile(join(directory, '.next/BUILD_ID'), 'utf8')).trim();
if (!/^[A-Za-z0-9_-]+$/.test(buildId)) throw new Error('Invalid Next build identity.');
// Use Next's emitted standalone server, including its canonical router and render tree.
const lease = createServer();
lease.listen(0, '127.0.0.1');
await once(lease, 'listening');
const port = lease.address().port;
await new Promise((resolve, reject) => lease.close((err) => (err ? reject(err) : resolve())));
const server = spawn(process.execPath, [join(directory, '.next/standalone/server.js')], {
  env: {
    ...process.env,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const stopped = once(server, 'exit');
try {
  let ready = false;
  const lines = createInterface({ input: server.stdout, signal: AbortSignal.timeout(30_000) });
  for await (const line of lines) {
    if (line.includes('Ready in')) {
      ready = true;
      break;
    }
  }
  if (!ready) throw new Error('Standalone server did not become ready for /blog capture.');
  for (const host of LIVE_HOSTS) {
    const request = get({
      hostname: '127.0.0.1',
      port,
      path: '/blog',
      headers: { Host: host, 'X-Forwarded-Proto': 'https', Accept: 'text/html' },
      signal: AbortSignal.timeout(30_000),
    });
    const [response] = await once(request, 'response');
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const html = bytes.toString('utf8');
    if (
      response.statusCode !== 200 ||
      !response.headers['content-type']?.includes('text/html') ||
      response.headers['set-cookie'] ||
      response.headers['content-security-policy']?.includes('nonce-') ||
      /https?:\/\/(?:localhost|127\.0\.0\.1):/.test(html) ||
      !html.includes('The Hobby Journal') ||
      !html.includes(`rel="canonical" href="https://${LIVE_CANONICAL_HOST}/blog"`) ||
      !html.includes('self.__next_f.push(') ||
      !html.includes('/_next/static/') ||
      !html.includes('</html>')
    )
      throw new Error(`Unexpected anonymous /blog response for ${host}`);
    const target = join(
      directory,
      '.open-next/assets/__live_prerender',
      buildId,
      'blog-index',
      host
    );
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'index.html'), bytes);
  }
  // The Worker loads public Markdown with no cookies or authorization on both hosts.
  // Capture those same bytes for the immutable article inventory and the first journal page.
  const documents = { '/blog': `/__live_prerender/${buildId}/blog-index/`, ...publicBlogArtifacts };
  for (const [path, asset] of Object.entries(documents)) {
    const request = get({
      hostname: '127.0.0.1',
      port,
      path: `/api/ai/markdown?${new URLSearchParams({ path })}`,
      headers: {
        Host: LIVE_CANONICAL_HOST,
        'X-Forwarded-Proto': 'https',
        Accept: 'text/markdown',
        'x-fleet-markdown-source': '1',
      },
      signal: AbortSignal.timeout(30_000),
    });
    const [response] = await once(request, 'response');
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const markdown = body.toString('utf8');
    if (
      response.statusCode !== 200 ||
      !response.headers['content-type']?.includes('text/markdown') ||
      response.headers['set-cookie'] ||
      !/^# .+/m.test(markdown) ||
      /https?:\/\/(?:localhost|127\.0\.0\.1):/.test(markdown)
    )
      throw new Error(`Invalid release Markdown for ${path}`);
    const target = join(directory, '.open-next/assets', asset);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'article.md'), body);
  }
  console.log(
    `[cf-build] Captured ${Object.keys(documents).length} public journal Markdown documents.`
  );
  await captureExperienceDocuments(directory, port);
} finally {
  server.kill();
  await stopped;
}
