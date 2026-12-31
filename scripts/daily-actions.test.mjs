import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { withDailyActions } from '../daily-actions-worker.mjs';
import { diagnostic, publish, readyDelay } from './daily-actions.mjs';

const source = 'https://significanthobbies.com/api/internal/daily-actions';
const destination = 'https://health.sassmaker.com/v1/fleet/daily-actions';
const now = Date.parse('2026-12-31T18:30:00.000Z');
const sec = now / 1000;
const env = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.actions.githubusercontent.com/token?version=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-oidc',
};
const pair = await generateKeyPair('RS256');
const claims = {
  iss: 'https://token.actions.githubusercontent.com',
  aud: source,
  iat: sec - 30,
  exp: sec + 270,
  nbf: sec - 30,
  repository: 'Significant-Hobbies/live',
  repository_id: '1343107551',
  repository_owner_id: '125749502',
  ref: 'refs/heads/main',
  ref_type: 'branch',
  runner_environment: 'github-hosted',
  event_name: 'schedule',
  run_attempt: '1',
  sub: 'repo:Significant-Hobbies/live:ref:refs/heads/main',
  workflow_ref: 'Significant-Hobbies/live/.github/workflows/daily-actions.yml@refs/heads/main',
};
const sign = (overrides = {}, key = pair.privateKey) =>
  new SignJWT({ ...claims, ...overrides }).setProtectedHeader({ alg: 'RS256' }).sign(key);
const token = await sign();
function request(bearer = token, url = source, init = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}` },
    ...init,
  });
}
const handler = withDailyActions(
  () => {
    throw new Error('private route reached normal traffic');
  },
  pair.publicKey,
  () => now
);

test('reject unsigned, wrong audience, non-scheduled and foreign workflows before DB access', async () => {
  let reads = 0;
  const database = {
    get DB() {
      reads++;
      throw new Error('unexpected database access');
    },
  };
  const invalid = [
    request('invalid'),
    request(token, `${source}?custom=1`),
    request(token, `${source}/`),
    request(token, source.replace('significanthobbies', 'live.significanthobbies')),
    request(token, source, { method: 'GET' }),
    request(token, source, { body: 'date' }),
    request(token, source, {
      headers: { authorization: `Bearer ${token}`, origin: 'https://example.org' },
    }),
    request(await sign({}, (await generateKeyPair('RS256')).privateKey)),
  ];
  for (const key of Object.keys(claims)) invalid.push(request(await sign({ [key]: undefined })));
  for (const overrides of [
    { iss: 'other' },
    { aud: destination },
    { aud: [source, destination] },
    { exp: sec },
    { nbf: sec + 1 },
    { iat: sec - 301 },
    { repository: 'other' },
    { repository_id: '0' },
    { repository_owner_id: '0' },
    { ref: 'refs/heads/dev' },
    { ref_type: 'tag' },
    { runner_environment: 'self-hosted' },
    { event_name: 'workflow_dispatch' },
    { run_attempt: '2' },
    { sub: 'other' },
    { workflow_ref: 'other' },
    { job_workflow_ref: 'other' },
  ])
    invalid.push(request(await sign(overrides)));
  for (const req of invalid) {
    const response = await handler(req, database);
    assert.ok([400, 401, 403].includes(response.status));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), '');
  }
  assert.equal(reads, 0);
  const next = withDailyActions(() => 'normal');
  assert.equal(await next(new Request('https://significanthobbies.com/api/ai')), 'normal');
});

test('one read, no writes, exact IST boundaries, unknown on malformed or overflowing source', async () => {
  async function exercise(values, expected, bearer = token) {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE BucketListItem(createdAt INTEGER)');
    const insert = db.prepare('INSERT INTO BucketListItem VALUES (?)');
    for (const value of values) insert.run(value);
    let reads = 0;
    try {
      const response = await handler(request(bearer), {
        DB: {
          prepare(sql) {
            assert.match(sql, /^SELECT/);
            assert.match(sql, /LIMIT 10001/);
            return {
              bind(...params) {
                return {
                  first() {
                    reads++;
                    return db.prepare(sql).get(...params);
                  },
                };
              },
            };
          },
        },
      });
      assert.equal(reads, 1);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      if (expected === null) {
        assert.equal(response.status, 503);
        assert.equal(await response.text(), '');
      } else {
        assert.deepEqual(await response.json(), { date: '2026-12-31', count: expected });
      }
    } finally {
      db.close();
    }
  }
  await exercise([sec - 86401, sec - 86400, sec - 1, sec], 2);
  await exercise(
    [],
    0,
    await sign({
      sub: 'repo:Significant-Hobbies@125749502/live@1343107551:ref:refs/heads/main',
      job_workflow_ref: claims.workflow_ref,
    })
  );
  await exercise(Array(10000).fill(sec - 1), 10000);
  await exercise(Array(10001).fill(sec - 1), null);
  for (const value of [null, 'invalid', now]) await exercise([value], null);
  // Workerd represents a zero-length POST as an empty stream.
  const emptyPost = request(token, source, { body: '' });
  assert.notEqual(emptyPost.body, null);
  const unavailable = await handler(emptyPost, {});
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), '');
});

const fixture = (aud, overrides = {}) =>
  `test.${Buffer.from(JSON.stringify({ ...claims, aud, ...overrides })).toString('base64url')}.fixture`;

test('wait only for fresh identities and never accept an implausible window', () => {
  assert.equal(readyDelay(fixture(source, { iat: sec + 1 }), source, now), 3000);
  assert.equal(readyDelay(fixture(source), source, now), 0);
  for (const change of [
    { iat: true },
    { nbf: sec + 12 },
    { exp: sec },
    { aud: destination },
    { iss: 'other' },
  ]) {
    assert.throws(() => readyDelay(fixture(source, change), source, now));
  }
});

test('separate tokens, exactly one read and upload, no credentials in workflow', async () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/daily-actions.yml', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(workflow, /workflow_dispatch|secrets\.|CLOUDFLARE|wrangler/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /github.run_attempt == '1'/);
  const urls = [];
  await publish(
    env,
    async (url, init) => {
      urls.push(String(url));
      assert.equal(init.redirect, 'error');
      if (init.method === 'GET') {
        assert.equal(init.headers.authorization, 'Bearer fixture-oidc');
        return Response.json({
          value: fixture(url.searchParams.get('audience')),
        });
      }
      assert.equal(init.method, 'POST');
      if (url === source) {
        assert.equal(init.headers.authorization, `Bearer ${fixture(source)}`);
        assert.equal(init.body, undefined);
        return Response.json({ date: '2026-12-31', count: 0 });
      }
      assert.equal(url, destination);
      assert.equal(init.headers.authorization, `Bearer ${fixture(destination)}`);
      assert.deepEqual(JSON.parse(init.body), { date: '2026-12-31', count: 0 });
      return new Response(null, { status: 204 });
    },
    now,
    () => now
  );
  assert.deepEqual(
    urls,
    [source, source, destination, destination].map((url, i) =>
      i % 2 ? url : `${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(url)}`
    )
  );
});

test('do not retry errors or disclose response bodies, reject stale or invalid totals', async () => {
  for (const [at, diagnosis] of [
    [1, 'identity'],
    [2, 'source'],
    [3, 'identity'],
    [4, 'receiver'],
  ]) {
    let calls = 0;
    await assert.rejects(
      publish(
        env,
        async () =>
          ++calls === at
            ? new Response('private', { status: 403 })
            : Response.json({
                value: fixture(calls === 1 ? source : destination),
                date: '2026-12-31',
                count: 1,
              }),
        now,
        () => now
      ),
      (error) => diagnostic(error) === `Unavailable aggregate: ${diagnosis} HTTP 403`
    );
    assert.equal(calls, at);
  }
  for (const payload of [
    { date: '2026-12-30', count: 0 },
    ...[-1, 1.2, 10001, '3', null].map((count) => ({ date: '2026-12-31', count })),
  ]) {
    let calls = 0;
    await assert.rejects(
      publish(
        env,
        async () => Response.json(++calls === 1 ? { value: fixture(source) } : payload),
        now,
        () => now
      )
    );
    assert.equal(calls, 2);
  }
  await assert.rejects(publish({}, () => assert.fail('missing config'), now));
  assert.equal(diagnostic(new Error('private')), 'Unavailable aggregate: setup');
});

test('wait before each POST and suppress malformed or wrong-audience identity details', async () => {
  for (const bad of [0, 1, 3]) {
    const order = [];
    let count = 0;
    const request = async (url, init) => {
      count++;
      order.push(init.method);
      if (init.method === 'GET') {
        const aud = url.searchParams.get('audience');
        const value =
          count === bad
            ? bad === 1
              ? 'private.invalid.value'
              : fixture(source)
            : fixture(aud, { iat: sec + 1 });
        return Response.json({ value });
      }
      return Response.json({ date: '2026-12-31', count: 0 });
    };
    const task = publish(
      env,
      request,
      now,
      () => now,
      async (ms) => {
        order.push(ms);
      }
    );
    if (bad) {
      const stage = bad === 1 ? 'source' : 'delivery';
      await assert.rejects(
        task,
        (err) => diagnostic(err) === `Unavailable aggregate: ${stage} identity timing or audience`
      );
    } else await task;
    const steps = ['GET', 3000, 'POST', 'GET', 3000, 'POST'];
    assert.deepEqual(order, steps.slice(0, bad === 1 ? 1 : bad === 3 ? 4 : 6));
  }
});
