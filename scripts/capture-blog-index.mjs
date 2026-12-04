// Capture the actual reviewed Next route, at its public URL, with no credentials
// or filters. Each document includes the hydration stream for its exact host and path.
import { get } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIVE_CANONICAL_HOST, LIVE_HOSTS } from '../live-origins.mjs';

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
  const experienceDocumentKeys = {};
  const experienceDocuments = {};
  const paths = [
    '/blog',
    '/experiences/create-a-personal-annual-report',
    '/experiences/try-kalamkari-drawing-on-cloth-with-an-artisan',
  ];
  for (const host of LIVE_HOSTS) {
    experienceDocumentKeys[host] = {};
    for (const path of paths) {
      const request = get({
        hostname: '127.0.0.1',
        port,
        path,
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
        (path === '/blog'
          ? !html.includes('The Hobby Journal')
          : !html.includes('Saves privately on this device. No account needed.')) ||
        !html.includes(`rel="canonical" href="https://${LIVE_CANONICAL_HOST}${path}"`) ||
        !html.includes('self.__next_f.push(') ||
        !html.includes('/_next/static/') ||
        !html.includes('</html>')
      )
        throw new Error(`Unexpected anonymous ${path} response for ${host}`);
      if (path !== '/blog') {
        const headers = {
          'content-type': response.headers['content-type'],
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
          if (response.headers[name]) headers[name] = response.headers[name];
        }
        const key = createHash('sha256')
          .update(JSON.stringify(headers))
          .update(bytes)
          .digest('hex');
        experienceDocumentKeys[host][path] = key;
        experienceDocuments[key] = { gzip: gzipSync(bytes).toString('base64'), headers };
        continue;
      }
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
  }
  await writeFile(
    join(directory, '.open-next/experience-document-keys.json'),
    JSON.stringify(experienceDocumentKeys)
  );
  await writeFile(
    join(directory, '.open-next/experience-documents.mjs'),
    `export const experienceDocuments = ${JSON.stringify(experienceDocuments)};\n`
  );
} finally {
  server.kill();
  await stopped;
}
