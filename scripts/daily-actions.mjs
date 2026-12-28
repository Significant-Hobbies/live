const endpoint = 'https://health.sassmaker.com/v1/fleet/daily-actions';
const day = 86400000;
const ist = 19800000;

// No timestamp-leading index. Limit the source before filtering by day.
// A sentinel means that even a positive count cannot be reported as complete.
const sql = `SELECT COUNT(*) AS scanned,
  COUNT(CASE WHEN stamp >= CAST(? AS INTEGER) AND stamp < CAST(? AS INTEGER) THEN 1 END) AS total,
  COUNT(CASE WHEN typeof(stamp) = 'integer' AND stamp BETWEEN 0 AND 9999999999 THEN 1 END) AS valid
  FROM (SELECT createdAt AS stamp FROM BucketListItem LIMIT 10001)`;

function requireValid(condition) {
  if (!condition) throw new Error('Unavailable aggregate');
}

async function request(fetcher, url, token, body) {
  requireValid(typeof token === 'string' && token.length > 0);
  const response = await fetcher(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return response;
}

// Never propagate provider errors, response text, workflow inputs, or totals.
class AggregateFailure extends Error {}

export function diagnostic(error) {
  return error instanceof AggregateFailure ? error.message : 'Unavailable aggregate: setup';
}

export async function publish(env, fetcher, now) {
  let stage = 'configuration';
  let status;
  const send = async (step, url, token, body) => {
    stage = step;
    status = undefined;
    const response = await request(fetcher, url, token, body);
    if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599)
      status = response.status;
    requireValid(response.ok);
    return response;
  };
  try {
    requireValid(
      [env.CLOUDFLARE_API_TOKEN, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN].every(
        (token) => typeof token === 'string' && token.trim().length > 0
      )
    );
    const account = env.CLOUDFLARE_ACCOUNT_ID;
    const db = env.D1_DATABASE_ID;
    requireValid(
      /^[a-f0-9]{32}$/i.test(account) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(db)
    );
    const oidc = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    requireValid(
      oidc.protocol === 'https:' && oidc.hostname.endsWith('.actions.githubusercontent.com')
    );
    oidc.searchParams.set('audience', endpoint);

    const end = Math.floor((now + ist) / day) * day - ist;
    const date = new Date(end - day + ist).toISOString().slice(0, 10);
    const params = [end - day, end].map((ms) => String(ms / 1000));
    const d1 = await send(
      'database',
      `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${db}/query`,
      env.CLOUDFLARE_API_TOKEN,
      { sql, params }
    );
    const payload = await d1.json();
    const result = payload.result?.[0];
    requireValid(
      payload.success === true &&
        payload.result.length === 1 &&
        result.success === true &&
        result.results.length === 1
    );
    stage = 'validation';
    const { scanned, valid, total } = result.results[0];
    requireValid(
      Number.isSafeInteger(scanned) &&
        scanned >= 0 &&
        scanned <= 10000 &&
        valid === scanned &&
        Number.isSafeInteger(total) &&
        total >= 0 &&
        total <= scanned
    );
    const identity = await send('identity', oidc, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    const bearer = (await identity.json()).value;
    requireValid(typeof bearer === 'string' && bearer.trim().length > 0);
    await send('receiver', endpoint, bearer, { date, count: total });
  } catch {
    const suffix = status === undefined ? '' : ` HTTP ${status}`;
    throw new AggregateFailure(`Unavailable aggregate: ${stage}${suffix}`);
  }
}
