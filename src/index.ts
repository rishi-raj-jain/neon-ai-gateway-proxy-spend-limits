import { waitUntil } from '@neon/functions';
import { Hono } from 'hono';
import { AuthError, authenticate } from './caller';
import { errorResponse } from './errors';
import { forward, networkErrors, type ForwardOptions } from './forward';
import { middleware } from './middleware';
import { policies } from './policies';
import { formatOf, matchRoute, parseRequest, RequestError } from './request';
import type { Caller, Ctx, ProxyRequest, ResponseInfo, Usage } from './types';
import { tapUsage } from './usage';

const app = new Hono();

for (const handler of middleware) app.use('*', handler);
for (const policy of policies) policy.routes?.(app);

// Combine the abort signals of nested forward() wrappers.
function merge(a?: ForwardOptions, b?: ForwardOptions): ForwardOptions {
  const signals = [a?.signal, b?.signal].filter((s): s is AbortSignal => !!s);
  return { signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] };
}

// Each policy's forward() wraps the ones after it, and the last one wraps forward().
type Send = (opts?: ForwardOptions) => Promise<Response>;
function chain(ctx: Ctx): Send {
  return policies.reduceRight<Send>(
    (next, policy) =>
      policy.forward ? (opts) => policy.forward!(ctx, (inner) => next(merge(opts, inner))) : next,
    (opts) => forward(ctx, opts)
  );
}

async function runAfter(ctx: Ctx, info: ResponseInfo, usage: Usage | null) {
  for (const policy of policies) {
    try {
      await policy.after?.(ctx, info, usage);
    } catch (err) {
      console.error(`[${policy.name}] after() failed`, err);
    }
  }
}

app.all('*', async (c) => {
  const raw = c.req.raw;
  const requestId = crypto.randomUUID();
  const path = new URL(raw.url).pathname;
  const route = matchRoute(raw.method, path);
  const target = { requestId, req: { format: route?.format ?? formatOf(path) } };
  if (!route)
    return errorResponse(
      target,
      404,
      'not_found',
      `${raw.method} ${path} is not a path this proxy serves`
    );

  let caller: Caller | null;
  try {
    caller = await authenticate(c);
  } catch (err) {
    if (err instanceof AuthError) return errorResponse(target, err.status, err.code, err.message);
    throw err;
  }
  if (!caller)
    return errorResponse(target, 401, 'invalid_api_key', 'Missing, invalid, or revoked proxy key');

  let req: ProxyRequest;
  try {
    req = await parseRequest(c.req, route);
  } catch (err) {
    if (err instanceof RequestError) return errorResponse(target, 400, err.code, err.message);
    throw err;
  }

  const ctx: Ctx = {
    requestId,
    caller,
    req,
    startedAt: Date.now(),
    state: {},
    captureResponse: false,
    signal: raw.signal,
    waitUntil,
  };

  // Every request that gets this far runs after(), in waitUntil, once its response ends.
  const respond = (res: Response, countUsage: boolean) => {
    const ended = Promise.withResolvers<[ResponseInfo, Usage | null]>();
    waitUntil(ended.promise.then(([info, usage]) => runAfter(ctx, info, usage)));
    const tapped = tapUsage(ctx, res, { countUsage }, (info, usage) =>
      ended.resolve([info, usage])
    );
    tapped.headers.set('x-proxy-request-id', requestId);
    return tapped;
  };

  try {
    for (const policy of policies) {
      const blocked = await policy.before?.(ctx);
      if (blocked) {
        ctx.state.blockedBy = policy.name;
        return respond(blocked, false);
      }
    }
  } catch (err) {
    console.error('before() failed', err);
    ctx.state.policyError = String(err);
    return respond(errorResponse(ctx, 500, 'policy_error', 'A proxy policy failed'), false);
  }

  try {
    return respond(await chain(ctx)(), true);
  } catch (err) {
    if (raw.signal.aborted) return respond(new Response(null, { status: 499 }), false);
    if (err instanceof Error && networkErrors.has(err)) {
      console.error('upstream request failed', err);
      ctx.state.upstreamError = String(err);
      return respond(
        errorResponse(
          ctx,
          502,
          'upstream_unreachable',
          'The proxy could not reach the upstream API'
        ),
        false
      );
    }
    console.error('forward() failed', err);
    ctx.state.policyError = String(err);
    return respond(errorResponse(ctx, 500, 'policy_error', 'A proxy policy failed'), false);
  }
});

app.onError((err, c) => {
  console.error('unhandled error', err);
  const target = {
    requestId: crypto.randomUUID(),
    req: { format: formatOf(new URL(c.req.url).pathname) },
  };
  return errorResponse(target, 500, 'proxy_error', 'The proxy failed to handle the request');
});

export default app;
