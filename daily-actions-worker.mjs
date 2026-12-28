import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';

const path = '/api/internal/daily-actions';
const endpoint = `https://significanthobbies.com${path}`;
const issuer = 'https://token.actions.githubusercontent.com';
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), {
  [customFetch]: (url, init) => fetch(url, { ...init, redirect: 'error' }),
});
const repository = 'Significant-Hobbies/live';
const workflow = `${repository}/.github/workflows/daily-actions.yml@refs/heads/main`;
const subjects = [
  'repo:Significant-Hobbies/live:ref:refs/heads/main',
  'repo:Significant-Hobbies@125749502/live@1343107551:ref:refs/heads/main',
];
const day = 86400000;
const ist = 19800000;

function scheduledRun(payload) {
  return (
    payload.aud === endpoint &&
    payload.repository === repository &&
    payload.repository_id === '1343107551' &&
    payload.repository_owner_id === '125749502' &&
    payload.ref === 'refs/heads/main' &&
    payload.ref_type === 'branch' &&
    subjects.includes(payload.sub) &&
    payload.workflow_ref === workflow &&
    (payload.job_workflow_ref === undefined || payload.job_workflow_ref === workflow) &&
    payload.runner_environment === 'github-hosted' &&
    payload.event_name === 'schedule' &&
    payload.run_attempt === '1'
  );
}

// No timestamp-leading index. Limit the source before filtering, and fail closed
// when the sentinel row makes even a positive count incomplete.
const sql = `SELECT COUNT(*) AS scanned,
  COUNT(CASE WHEN stamp >= ? AND stamp < ? THEN 1 END) AS total,
  COUNT(CASE WHEN typeof(stamp) = 'integer' AND stamp BETWEEN 0 AND 9999999999 THEN 1 END) AS valid
  FROM (SELECT createdAt AS stamp FROM BucketListItem LIMIT 10001)`;

async function snapshot(db, now) {
  const end = Math.floor((now + ist) / day) * day - ist;
  const { scanned, valid, total } = await db
    .prepare(sql)
    .bind((end - day) / 1000, end / 1000)
    .first();
  if (
    !Number.isSafeInteger(scanned) ||
    scanned > 10000 ||
    valid !== scanned ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    total > scanned
  )
    return null;
  return { date: new Date(end - day + ist).toISOString().slice(0, 10), count: total };
}

const headers = { 'cache-control': 'no-store' };
const reject = (status) => new Response(null, { status, headers });

// Keep private requests outside the timing observer, Hub, OpenNext, and caches.
export function withDailyActions(next, keySet = keys, clock = Date.now) {
  /** @returns {Promise<Response>} */
  async function fetchDaily(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== path && url.pathname !== `${path}/`) return next(request, env, ctx);
    if (
      request.url !== endpoint ||
      request.method !== 'POST' ||
      request.headers.has('origin') ||
      request.headers.has('cookie')
    )
      return reject(400);
    const token = request.headers
      .get('authorization')
      ?.match(/^Bearer ([A-Za-z0-9_.-]{32,8192})$/)?.[1];
    if (!token) return reject(401);
    const now = clock();
    const verified = await jwtVerify(token, keySet, {
      issuer,
      audience: endpoint,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'nbf'],
      maxTokenAge: '5m',
      currentDate: new Date(now),
    }).catch(() => null);
    if (!verified) return reject(401);
    if (!scheduledRun(verified.payload)) return reject(403);
    try {
      // Workerd can expose an empty stream even when a POST has no body.
      if (request.body && !(await request.body.getReader().read()).done) return reject(400);
      const value = await snapshot(env.DB, now);
      return value ? Response.json(value, { headers }) : reject(503);
    } catch {
      return reject(503);
    }
  }
  return fetchDaily;
}
