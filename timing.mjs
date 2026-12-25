/**
 * Backend performance timing middleware for Workers.
 *
 * Wraps a fetch handler to measure response time with
 * `performance.now()`, reports it via the `Server-Timing` response header,
 * and logs requests slower than 200 ms via `console.warn`.
 */
import { observeRequest } from './app-health.mjs';

let firstRequest = true;

export function withTiming(handler) {
  return async (request, env, ctx) => {
    const cold = firstRequest ? 1 : 0;
    firstRequest = false;
    const start = performance.now();
    const url = new URL(request.url);
    let response;
    try {
      response = await handler(request, env, ctx);
    } catch (error) {
      observeRequest(
        request,
        new Response(null, { status: 500 }),
        performance.now() - start,
        env,
        ctx
      );
      throw error;
    }
    const duration = performance.now() - start;

    // Add Server-Timing header
    const headers = new Headers(response.headers);
    headers.set('Server-Timing', `app;dur=${Math.round(duration)}`);
    const timedResponse = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
      // A wrapped response with an existing encoding already contains encoded
      // bytes. Preserve them verbatim instead of letting the Workers runtime
      // encode the stream a second time.
      ...(headers.has('content-encoding') ? { encodeBody: 'manual' } : {}),
    });

    // Log slow requests
    if (duration > 200) {
      console.warn(`[slow] ${request.method} ${url.pathname} — ${Math.round(duration)}ms`);
    }

    observeRequest(request, timedResponse, duration, env, ctx, cold);
    return timedResponse;
  };
}
