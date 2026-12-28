import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { diagnostic, publish } from './daily-actions.mjs';

const endpoint = 'https://health.sassmaker.com/v1/fleet/daily-actions';
const now = Date.parse('2026-12-31T18:30:00.000Z');
const env = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'fixture',
  D1_DATABASE_ID: '12345678-1234-1234-1234-123456789abc',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.actions.githubusercontent.com/token?version=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-oidc',
};

test('one SELECT, inclusive IST start, exclusive end, and only an aggregate POST', async () => {
  async function exercise(values, expected, corrupt = false) {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE BucketListItem(createdAt INTEGER)');
    const insert = db.prepare('INSERT INTO BucketListItem VALUES (?)');
    for (const value of values) insert.run(value);
    const calls = [];
    try {
      const run = publish(
        env,
        async (url, options) => {
          calls.push(String(url));
          assert.equal(options.redirect, 'error');
          if (calls.length === 1) {
            assert.equal(options.headers.authorization, 'Bearer fixture');
            assert.equal(
              String(url),
              'https://api.cloudflare.com/client/v4/accounts/' +
                env.CLOUDFLARE_ACCOUNT_ID +
                '/d1/database/' +
                env.D1_DATABASE_ID +
                '/query'
            );
            const { sql, params } = JSON.parse(options.body);
            assert.match(sql, /LIMIT 10001/);
            assert.ok(params.every((value) => typeof value === 'string'));
            const results = db.prepare(sql).all(...params);
            if (corrupt) results[0].total = false;
            return Response.json({ success: true, result: [{ success: true, results }] });
          }
          if (calls.length === 2) {
            assert.equal(options.method, 'GET');
            assert.equal(options.headers.authorization, 'Bearer fixture-oidc');
            assert.equal(url.searchParams.get('audience'), endpoint);
            return Response.json({ value: 'fixture-id' });
          }
          assert.equal(url, endpoint);
          assert.equal(options.method, 'POST');
          assert.equal(options.headers.authorization, 'Bearer fixture-id');
          assert.deepEqual(JSON.parse(options.body), { date: '2026-12-31', count: expected });
          return new Response(null, { status: 204 });
        },
        now
      );
      if (expected === null)
        await assert.rejects(run, /Unavailable aggregate: validation HTTP 200/);
      else await run;
      assert.equal(calls.length, expected === null ? 1 : 3);
    } finally {
      db.close();
    }
  }

  const times = [
    '2026-12-30 18:29:59',
    '2026-12-30 18:30:00',
    '2026-12-31 18:29:59',
    '2026-12-31 18:30:00',
  ].map((value) => Date.parse(`${value.replace(' ', 'T')}Z`) / 1000);
  await exercise(times, 2);
  await exercise([], 0);
  await exercise(Array(10000).fill(times[1]), 10000);
  await exercise(Array(10001).fill(times[1]), null);
  await exercise([null], null);
  await exercise([], null, true);
});

test('missing configuration fails before reads and exceptions never enter diagnostics', async () => {
  let calls = 0;
  const fail = () => {
    calls++;
    throw new Error('private data');
  };
  for (const key of Object.keys(env)) {
    const result = await publish({ ...env, [key]: '' }, fail, now).catch(diagnostic);
    assert.equal(result, 'Unavailable aggregate: configuration');
  }
  assert.equal(calls, 0);
  assert.equal(await publish(env, fail, now).catch(diagnostic), 'Unavailable aggregate: database');
  assert.equal(calls, 1);
  assert.equal(diagnostic(new Error('private data')), 'Unavailable aggregate: setup');
});

test('reports only stage and HTTP status and never retries', async () => {
  const valid = () =>
    Response.json({
      success: true,
      result: [{ success: true, results: [{ scanned: 1, total: 1, valid: 1 }] }],
    });
  const identity = () => Response.json({ value: 'fixture bearer' });
  const error = () => Response.json({ error: 'private data', count: 123 }, { status: 403 });
  for (const [responses, expected] of [
    [[error], 'database HTTP 403'],
    [[() => new Response('private data')], 'database HTTP 200'],
    [[valid, error], 'identity HTTP 403'],
    [[valid, () => Response.json({})], 'identity HTTP 200'],
    [[valid, identity, error], 'receiver HTTP 403'],
    [[valid, identity, () => new Response('private data', { status: 429 })], 'receiver HTTP 429'],
  ]) {
    let calls = 0;
    const result = await publish(env, () => responses[calls++](), now).catch(diagnostic);
    assert.equal(result, `Unavailable aggregate: ${expected}`);
    assert.equal(calls, responses.length);
  }
});
