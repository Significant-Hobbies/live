const source = 'https://significanthobbies.com/api/internal/daily-actions';
const destination = 'https://health.sassmaker.com/v1/fleet/daily-actions';

function requireValid(condition) {
  if (!condition) throw new Error('Unavailable aggregate');
}

// Never propagate provider errors, response text, workflow inputs, or totals.
class AggregateFailure extends Error {}

export function diagnostic(error) {
  return error instanceof AggregateFailure ? error.message : 'Unavailable aggregate: setup';
}

export async function publish(env, fetcher, now) {
  let stage = 'configuration';
  let status;
  async function send(step, url, token, body) {
    stage = step;
    status = undefined;
    requireValid(typeof token === 'string' && token.trim().length > 0);
    const response = await fetcher(url, {
      method: step === 'identity' ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: `Bearer ${token}`,
        ...(body && { 'content-type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
    });
    if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599)
      status = response.status;
    requireValid(response.ok);
    return response;
  }
  async function bearer(audience) {
    const oidc = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    requireValid(
      oidc.protocol === 'https:' && oidc.hostname.endsWith('.actions.githubusercontent.com')
    );
    oidc.searchParams.set('audience', audience);
    const identity = await send('identity', oidc, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    return (await identity.json()).value;
  }
  try {
    const response = await send('source', source, await bearer(source));
    const { date, count } = await response.json();
    stage = 'validation';
    status = undefined;
    const yesterday = new Date(now + 19800000 - 86400000).toISOString().slice(0, 10);
    requireValid(date === yesterday && Number.isSafeInteger(count) && count >= 0 && count <= 10000);
    await send('receiver', destination, await bearer(destination), { date, count });
  } catch {
    const suffix = status === undefined ? '' : ` HTTP ${status}`;
    throw new AggregateFailure(`Unavailable aggregate: ${stage}${suffix}`);
  }
}
