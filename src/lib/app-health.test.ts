import { afterEach, describe, expect, it, vi } from 'vitest';

import { observeRequest } from '../../app-health.mjs';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App Health endpoint observer', () => {
  it('is off by default even when an ingest key is configured', () => {
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    const waitUntil = vi.fn();

    observeRequest(
      new Request('https://live.significanthobbies.com/api/health'),
      new Response(null, { status: 200 }),
      12,
      { APP_HEALTH_INGEST_KEY: 'test-key' },
      { waitUntil }
    );

    expect(send).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('sends contract-compatible numeric timestamps and keeps healthy/error status', async () => {
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', send);
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };

    observeRequest(
      new Request('https://live.significanthobbies.com/api/health'),
      new Response(null, { status: 503 }),
      21.4,
      { APP_HEALTH_INGEST_KEY: 'test-key', APP_HEALTH_ENDPOINT_TELEMETRY: '1' },
      ctx
    );
    await Promise.all(pending);

    const batch = JSON.parse(send.mock.calls[0][1].body as string);
    expect(Number.isInteger(batch.events[0].timestamp)).toBe(true);
    expect(batch.events[0]).toMatchObject({
      method: 'GET',
      route: '/api/health',
      status_code: 503,
      duration_ms: 21,
    });
  });
});

describe('App Health stage timing', () => {
  async function observe(path: string, headers: HeadersInit, sampleRate = '1', cold = 0) {
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', send);
    const pending: Promise<unknown>[] = [];
    const request = new Request(`https://live.significanthobbies.com${path}`);
    Object.defineProperty(request, 'cf', { value: { colo: 'BOM' } });
    observeRequest(
      request,
      new Response(null, { status: 200, headers }),
      21.6,
      {
        APP_HEALTH_INGEST_KEY: 'test-key',
        APP_HEALTH_ENDPOINT_TELEMETRY: '1',
        APP_HEALTH_STAGE_SAMPLE_RATE: sampleRate,
        APP_HEALTH_ENVIRONMENT: ' preview ',
      },
      { waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
      cold
    );
    await Promise.all(pending);
    return send.mock.calls.filter(([url]) => url === 'https://ingest.sassmaker.com/v1/logs');
  }

  it('emits the exact HTML route props and LogBatchV1 envelope', async () => {
    const calls = await observe(
      '/explore?private=query',
      { 'content-type': 'text/html; charset=utf-8', 'x-edge-cache': 'HIT' },
      '1',
      1
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][1].headers.authorization).toBe('Bearer test-key');
    expect(JSON.parse(calls[0][1].body as string)).toEqual({
      batch_id: expect.any(String),
      schema_version: 'v1',
      environment: 'preview',
      logs: [
        {
          log_id: expect.any(String),
          timestamp: expect.any(Number),
          event: 'api.stage_timing',
          level: 'debug',
          props: {
            route: '/explore',
            status: 200,
            total_ms: 22,
            edge_cache: 'HIT',
            inner_cache: 'NONE',
            colo: 'BOM',
            cold: 1,
          },
        },
      ],
    });
  });

  it('does not emit a log at sample rate zero', async () => {
    expect(await observe('/', { 'content-type': 'text/html' }, '0')).toHaveLength(0);
  });

  it('does not emit a log for non-HTML static routes', async () => {
    expect(await observe('/favicon.ico', { 'content-type': 'image/x-icon' })).toHaveLength(0);
  });

  it('uses a route template for a dynamic path', async () => {
    const calls = await observe('/experiences/some-slug', { 'content-type': 'text/html' });
    expect(JSON.parse(calls[0][1].body as string).logs[0].props.route).toBe('/experiences/:slug');
  });

  it('marks only the first request entering the isolate as cold', async () => {
    vi.resetModules();
    const { withTiming } = await import('../../timing.mjs');
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', send);
    const pending: Promise<unknown>[] = [];
    const timed = withTiming(async () => new Response(null));
    const env = {
      APP_HEALTH_INGEST_KEY: 'test-key',
      APP_HEALTH_ENDPOINT_TELEMETRY: '1',
      APP_HEALTH_STAGE_SAMPLE_RATE: '1',
    };
    const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
    await Promise.all([
      timed(new Request('https://live.significanthobbies.com/'), env, ctx),
      timed(new Request('https://live.significanthobbies.com/'), env, ctx),
    ]);
    await Promise.all(pending);
    const props = send.mock.calls
      .filter(([url]) => url === 'https://ingest.sassmaker.com/v1/logs')
      .map(([, options]) => JSON.parse(options.body as string).logs[0].props);
    expect(props.map((value) => value.cold)).toEqual([1, 0]);
    expect(props[0]).toMatchObject({ colo: 'unknown', edge_cache: 'NONE' });
  });
});

it('limits unconfigured 5xx reporting to one safe log per five minutes per isolate', async () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', send);
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
  const request = new Request('https://example.org/api/mcp/experiences/private-id?q=private-query');
  const env = { APP_HEALTH_INGEST_KEY: 'test-key' };
  const error = new Response(null, { status: 503 });
  try {
    observeRequest(request, error, 1, {}, ctx);
    observeRequest(request, error, 1, { ...env, APP_HEALTH_ENDPOINT_TELEMETRY: '0' }, ctx);
    observeRequest(request, new Response(null, { status: 404 }), 1, env, ctx);
    expect(send).not.toHaveBeenCalled();
    for (let i = 0; i < 100; i++) observeRequest(request, error, 1, env, ctx);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe('https://ingest.sassmaker.com/v1/logs');
    expect(options.body).not.toContain('private-');
    expect(JSON.parse(options.body).logs).toMatchObject([
      { event: 'request.failed', level: 'error', props: { route: '/api/:route', status: 503 } },
    ]);
    now.mockReturnValue(1_300_000);
    send.mockRejectedValueOnce(new Error('collector unavailable'));
    observeRequest(request, error, 1, env, ctx);
    await Promise.all(pending);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});
