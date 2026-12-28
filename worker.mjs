// worker.mjs — custom Worker entry that wraps OpenNext with edge cache.
//
// The OpenNext-generated worker (`./.open-next/worker.js`) is imported as
// the inner handler. For GET / requests we consult `caches.default` first
// and only fall through to the Next handler on a miss — eliminating the
// Worker cold-start path entirely for warm-cache hits on the homepage.
//
// Cache headers are explicit so CF Edge actually treats the response as
// cacheable (s-maxage-only was getting marked DYNAMIC at the zone level;
// using caches.default sidesteps the zone-level Cache Rules requirement).
//
// All non-GET, non-`/` requests pass straight through to OpenNext.

import { withDailyActions } from './daily-actions-worker.mjs';
import { isLiveHost } from './live-origins.mjs';
import { withPublicDocumentHints } from './public-document-hints.mjs';
import openNext from './.open-next/worker.js';
import {
  buildId,
  publicBlogArtifacts,
  experienceDocumentKeys,
  notFoundArtifact,
} from './.open-next/cache-release.mjs';
import { createNotFoundAssetHandler } from './not-found-artifact.mjs';
import { createReleaseCache, publicHtmlRequest } from './release-cache.mjs';
import { withTiming } from './timing.mjs';
import { handleAgentEdge } from './agent-edge.mjs';
import { handleCachedPublicRouteMarkdown } from './agent-route-markdown.mjs';
import { sendWeeklyNudges } from './weekly-nudge-email.mjs';
import {
  fetchHubRoute,
  legacyLiveRedirect,
  markPersonalPlatformInternalRequest,
} from './hub-routing.mjs';

// Durable Objects must be re-exported from the entry that wrangler.toml
// points at, otherwise the bindings can't resolve them at deploy time.
export {
  DOQueueHandler,
  DOShardedTagCache,
  BucketCachePurge,
} from './.open-next/worker.js';

const CACHE_CONTROL = 'public, max-age=0, s-maxage=86400, must-revalidate';
const fetchNotFoundAsset = createNotFoundAssetHandler(notFoundArtifact);
const DATA_CACHE_CONTROL = new Map([['/video-sitemap.xml', 'public, max-age=300, s-maxage=3600']]);
// Public marketing + free-tool surfaces (anon HTML only).
const CACHEABLE_EXACT = new Set([
  '/',
  '/explore',
  '/tools',
  '/hobbies',
  '/compare',
  '/find-your-hobby',
  '/get-started',
  '/starter-kits',
  '/manifesto',
  '/what-are-significant-hobbies',
  '/hobbies-for-adults',
  '/hobbies-for-mental-health',
  '/hobbies-for-resume',
  '/hobbies-to-try',
  '/cheap-hobbies',
  '/side-quests',
  '/bucket-lists',
  '/bucket-list-ideas',
  '/bucket-list-before-30',
  '/bucket-list-before-50',
  '/travel-bucket-list',
  '/how-to-make-a-bucket-list',
  '/life-bingo',
  '/blog',
  '/about',
  '/search',
  '/hobbies/random',
  '/privacy',
  '/terms',
  '/video-sitemap.xml',
]);
const CACHEABLE_PREFIXES = [
  '/tools',
  '/blog',
  '/hobbies',
  '/bucket-lists',
  '/hobbies/category',
  '/experiences',
  '/journeys',
  // Public detail pages — the high-cardinality surfaces crawlers land on.
  // Anonymous requests get the public render; owners and signed-in users
  // carry a session cookie and bypass the shared cache entirely.
  '/b',
  '/timeline',
];
function isCacheableDocumentPath(pathname) {
  if (!pathname) return false;
  if (CACHEABLE_EXACT.has(pathname)) return true;
  for (const prefix of CACHEABLE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function cacheControlForPath(pathname) {
  return DATA_CACHE_CONTROL.get(pathname) ?? CACHE_CONTROL;
}

function isCacheableContentType(pathname, contentType) {
  if (DATA_CACHE_CONTROL.has(pathname)) return contentType.includes('xml');
  return contentType.includes('text/html');
}

// Skip cache when ANY of these cookies are present — covers the better-auth
// session in both prod (__Secure-) and dev variants so signed-in users
// always see live SSR (e.g. redirect to /library).
const AUTH_COOKIE_FRAGMENTS = ['session_token', 'session-token'];
function hasAuthCookie(request) {
  const cookie = request.headers.get('cookie');
  if (!cookie) return false;
  return AUTH_COOKIE_FRAGMENTS.some((c) => cookie.includes(c));
}

function hasAuthHeaders(request) {
  return request.headers.has('Authorization') || request.headers.has('cf-access-jwt-assertion');
}

function isApiPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * JSON error body for unknown API routes, per the agent-friendly error
 * contract: `{"error":{"code","message","path"}}`.
 */
function jsonApiError(status, code, message, path) {
  return new Response(`${JSON.stringify({ error: { code, message, path } }, null, 2)}\n`, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Wrap openNext.fetch so unknown `/api/*` routes return a JSON error
 * instead of an HTML app shell or opaque 404.
 */
async function fetchOpenNext(request, env, ctx) {
  const response = await openNext.fetch(request, env, ctx);
  const pathname = new URL(request.url).pathname;
  // Profile visibility and individual shared items can change at any time.
  // Ignore old edge entries and prevent downstream caches retaining a public
  // profile or a sitemap entry after its owner makes it private.
  if (pathname === '/sitemap.xml' || pathname === '/u' || pathname.startsWith('/u/')) {
    const fresh = new Response(request.method === 'HEAD' ? null : response.body, response);
    fresh.headers.set('Cache-Control', 'private, no-store');
    return fresh;
  }
  if (isApiPath(pathname) && response.status === 404) {
    return jsonApiError(
      404,
      'not_found',
      `No API route exists at ${pathname}. See /api/ai for the public agent catalog.`,
      pathname
    );
  }
  return response;
}

const liveWorker = {
  // Weekly-log Sunday nudge: each run emails opted-in owners whose
  // *local* day is Sunday and whose current week has no entry yet.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(sendWeeklyNudges(env));
  },
  fetch: withTiming(
    withPublicDocumentHints(async function fetch(request, env, ctx) {
      request = markPersonalPlatformInternalRequest(request);
      const requestUrl = new URL(request.url);
      const hubResponse = await fetchHubRoute(request, env);
      if (hubResponse) return hubResponse;
      const legacyRedirect = legacyLiveRedirect(requestUrl);
      if (legacyRedirect) return Response.redirect(legacyRedirect, 308);

      const discoveryPaths = new Set([
        '/llms.txt',
        '/llms-full.txt',
        '/ai.txt',
        '/api/ai',
        '/api/md/_catalog',
      ]);
      if (
        ['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
        discoveryPaths.has(requestUrl.pathname)
      ) {
        const sourceUrl = new URL('/api/ai/discovery', request.url);
        sourceUrl.searchParams.set('path', requestUrl.pathname);
        return openNext.fetch(new Request(sourceUrl, { method: request.method }), env, ctx);
      }

      // Agent / LLM indexing surfaces (fleet GEO standard)
      // Discovery is owned by the source-backed handler above; the portable
      // fallback remains for other legacy agent surfaces.
      if (requestUrl.pathname !== '/llms-full.txt') {
        const agent = handleAgentEdge(request);
        if (agent) return agent;
      }
      try {
        if (
          env.ASSETS &&
          ['GET', 'HEAD'].includes(request.method) &&
          /^\/(?:images|experiences|hero|categories|footer-art)\/.+\.(?:avif|gif|ico|jpe?g|png|svg|webp|mp4|webm|woff2?)$/i.test(
            requestUrl.pathname
          )
        ) {
          const asset = await env.ASSETS.fetch(request);
          if (asset.status !== 404)
            return request.method === 'HEAD' ? new Response(null, asset) : asset;
          await asset.body?.cancel();
        }
        const markdown = await handleCachedPublicRouteMarkdown(
          request,
          async (sourcePath) => {
            const articleAsset =
              sourcePath === '/blog'
                ? `/__live_prerender/${buildId}/blog-index/`
                : publicBlogArtifacts[sourcePath];
            if (articleAsset && env.ASSETS) {
              // Preserve the handler's existing negotiation, aliases and cache policy.
              // Only the source of this public document changes.
              try {
                const asset = await env.ASSETS.fetch(
                  new Request(new URL(`${articleAsset}article.md`, request.url))
                );
                if (
                  asset.status === 200 &&
                  /^(?:text\/(?:markdown|plain)|application\/octet-stream)\b/i.test(
                    asset.headers.get('content-type') || ''
                  )
                )
                  return await asset.text();
                await asset.body?.cancel();
              } catch {
                // A missing or unavailable release asset follows the existing source route.
              }
            }
            const sourceUrl = new URL('/api/ai/markdown', request.url);
            sourceUrl.searchParams.set('path', sourcePath);
            const sourceResponse = await openNext.fetch(
              new Request(sourceUrl, {
                headers: {
                  Accept: 'text/markdown',
                  'x-fleet-markdown-source': '1',
                },
              }),
              env,
              ctx
            );
            if (!sourceResponse.ok) return null;
            const contentType = sourceResponse.headers.get('content-type') || '';
            if (!contentType.toLowerCase().includes('text/markdown')) return null;
            return sourceResponse.text();
          },
          {
            cache: caches.default,
            cacheEnabled: !hasAuthCookie(request) && !hasAuthHeaders(request),
            waitUntil: (promise) => ctx.waitUntil(promise),
          }
        );
        if (markdown) return markdown;
        const notFound = await fetchNotFoundAsset(request, env);
        if (notFound) return notFound;

        // HEAD must get the same routing decision as GET — the branches below
        // (the Astro asset overlay especially) are what actually answers "/"
        // at all; OpenNext has no route registered for it, so a HEAD that
        // fell straight through to fetchOpenNext 404'd instead of getting the
        // 200 a browser's GET sees (Significant-Hobbies/live#10). Every fetch
        // below runs as GET and the body is dropped from the final response
        // when the original request was HEAD.
        const isHead = request.method === 'HEAD';
        if (request.method !== 'GET' && !isHead) {
          return fetchOpenNext(request, env, ctx);
        }
        const url = requestUrl;
        if (!isCacheableDocumentPath(url.pathname)) {
          return fetchOpenNext(request, env, ctx);
        }
        // Session-bearing requests enter the list at the root and bypass shared
        // HTML caching elsewhere. Workspaces still validate the real session.
        const isLiveLanding = isLiveHost(url.hostname) && url.pathname === '/';
        if (hasAuthCookie(request) && isLiveLanding) {
          // Enter the list directly. The workspace validates the real session;
          // cookie presence only selects routing and never grants data access.
          return new Response(null, {
            status: 307,
            headers: {
              Location: new URL('/bucket-list', request.url).href,
              'Cache-Control': 'private, no-store',
              Vary: 'Cookie',
            },
          });
        }
        if (hasAuthCookie(request)) {
          return fetchOpenNext(request, env, ctx);
        }
        const getRequest = isHead ? new Request(request, { method: 'GET' }) : request;

        // Short-circuit: the Astro landing is overlaid into
        // `.open-next/assets/index.html` by `scripts/overlay-astro-landing.mjs`.
        // For anon GET /, serve straight from the assets binding instead of
        // booting the full OpenNext stack (next-server, middleware handler,
        // Beasties pipeline, etc.). Cuts TTFB from ~250ms to ~30ms.
        //
        // Only the Astro overlay at `/` is static; marketing pages use the edge
        // HTML cache. Leave content encoding to Cloudflare's response boundary.
        // Manually piping this body through CompressionStream caused the timing
        // wrapper and CDN to encode it again, leaving browsers with gzip bytes
        // rendered as text after the cached variants crossed.
        if (env.ASSETS && url.pathname === '/') {
          const assetRequest = isLiveLanding
            ? new Request(new URL('/live.html', request.url), { headers: request.headers })
            : getRequest;
          const assetResp = await env.ASSETS.fetch(assetRequest);
          // The assets binding answers If-None-Match revalidations with 304.
          // Pass those through — falling through would serve the wrong page.
          if (assetResp.status === 304) {
            const headers = new Headers(assetResp.headers);
            headers.set('Cache-Control', CACHE_CONTROL);
            headers.set('x-edge-cache', 'ASSET');
            return new Response(null, { status: 304, headers });
          }
          if (assetResp.ok && assetResp.body) {
            const headers = new Headers(assetResp.headers);
            headers.set('Cache-Control', CACHE_CONTROL);
            headers.set('x-edge-cache', 'ASSET');

            return new Response(isHead ? null : assetResp.body, {
              status: assetResp.status,
              statusText: assetResp.statusText,
              headers,
            });
          }
        }

        if (
          hasAuthHeaders(request) ||
          request.headers.get('RSC') === '1' ||
          request.headers.get('Accept')?.includes('text/x-component')
        ) {
          return fetchOpenNext(request, env, ctx);
        }

        const cache = createReleaseCache(caches.default, buildId);
        const renderRequest = publicHtmlRequest(getRequest);
        const pageDocumentKey = experienceDocumentKeys[url.hostname]?.[url.pathname];
        const plainAnonymousDocument =
          (url.pathname === '/blog' || Boolean(pageDocumentKey)) &&
          isLiveHost(url.hostname) &&
          !request.headers.has('Cookie') &&
          !request.headers.has('Range') &&
          ![...request.headers.keys()].some((key) =>
            /^(?:next-|x-nextjs-|x-middleware-|x-invoke-|x-fleet-markdown-source$)/i.test(key)
          );
        const assetPath =
          plainAnonymousDocument && url.pathname === '/blog'
            ? `/__live_prerender/${buildId}/blog-index/${url.hostname}/`
            : publicBlogArtifacts[url.pathname];
        const accept = request.headers.get('Accept')?.toLowerCase() ?? '*/*';
        if (
          env.ASSETS &&
          assetPath &&
          !new URL(renderRequest.url).search &&
          (accept.includes('text/html') || accept.includes('*/*'))
        ) {
          const asset = await env.ASSETS.fetch(
            new Request(new URL(assetPath, request.url), request)
          );
          if (
            asset.status === 304 ||
            (asset.status === 200 && asset.headers.get('Content-Type')?.includes('text/html'))
          ) {
            const headers = new Headers(asset.headers);
            headers.set('Cache-Control', cacheControlForPath(url.pathname));
            headers.append(
              'Vary',
              'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch, Accept, Accept-Encoding'
            );
            headers.set('x-edge-cache', 'ASSET');
            return new Response(isHead ? null : asset.body, {
              status: asset.status,
              statusText: asset.statusText,
              headers,
            });
          }
          await asset.body?.cancel();
        }
        // Release keys do not change when an editor withdraws an experience.
        // Never reuse a captured route before checking its current public model.
        const cached = pageDocumentKey ? undefined : await cache.match(renderRequest);
        if (cached) {
          const hit = new Response(isHead ? null : cached.body, cached);
          // Cache storage can rewrite browser max-age; restore the route policy.
          hit.headers.set('Cache-Control', cacheControlForPath(url.pathname));
          hit.headers.set('x-edge-cache', 'HIT');
          return hit;
        }

        let response;
        const documentKey =
          plainAnonymousDocument &&
          !new URL(renderRequest.url).search &&
          (accept.includes('text/html') || accept.includes('*/*'))
            ? pageDocumentKey
            : undefined;
        if (documentKey) {
          const [{ renderCheckedExperience }, { experienceDocuments, experienceChunks }] =
            await Promise.all([
              import('./experience-document-worker.ts'),
              import('./.open-next/experience-documents.mjs'),
            ]);
          response = await renderCheckedExperience(
            env,
            url.pathname.slice('/experiences/'.length),
            experienceDocuments[documentKey],
            experienceChunks,
            (requestEnv) => openNext.fetch(renderRequest, requestEnv, ctx)
          );
        } else {
          response = await openNext.fetch(renderRequest, env, ctx);
        }
        if (
          renderRequest !== getRequest &&
          [301, 302, 303, 307, 308].includes(response.status) &&
          response.headers.has('Location')
        ) {
          await response.body?.cancel();
          const redirect = await openNext.fetch(getRequest, env, ctx);
          return isHead ? new Response(null, redirect) : redirect;
        }

        if (pageDocumentKey) {
          const fresh = new Response(isHead ? null : response.body, response);
          fresh.headers.set('Cache-Control', 'private, no-store');
          return fresh;
        }

        // Only cache 2xx HTML responses — never error pages or redirects.
        const contentType = response.headers.get('content-type') ?? '';
        if (
          response.status !== 200 ||
          response.headers.has('set-cookie') ||
          !isCacheableContentType(url.pathname, contentType)
        ) {
          return isHead ? new Response(null, response) : response;
        }

        // Read the body into memory once so we can hand the same bytes to
        // both the client response and the cache.put. The earlier pattern
        // (`new Response(response.body, response)` then `.clone()`) was
        // silently dropping the inlined critical-CSS chunk somewhere in the
        // stream-fork; reading once and constructing both responses from
        // the same Uint8Array sidesteps the streaming edge case entirely.
        const body = await response.arrayBuffer();
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', cacheControlForPath(url.pathname));
        // HTML pages with markdown alternates must Vary on Accept so caches
        // don't serve the wrong representation to markdown clients.
        const existingVary = headers.get('Vary');
        headers.set('Vary', existingVary ? `${existingVary}, Accept` : 'Accept, Accept-Encoding');

        const cacheable = new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
        // Cache the tracking-normalized GET request so HEAD and tracking-only
        // variants share identifier-free HTML.
        ctx.waitUntil(cache.put(renderRequest, cacheable.clone()));

        const clientResponse = new Response(isHead ? null : body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
        clientResponse.headers.set('x-edge-cache', 'MISS');
        return clientResponse;
      } catch (err) {
        console.error(
          `[error] ${request.method} ${new URL(request.url).pathname}:`,
          err.message,
          err.stack
        );
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    })
  ),
};

export default { ...liveWorker, fetch: withDailyActions(liveWorker.fetch) };
