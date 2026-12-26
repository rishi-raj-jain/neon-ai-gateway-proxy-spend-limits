import type { Ctx, Upstream } from './types';
import { INJECTED_USAGE_HEADER, SENT_MODEL_HEADER } from './usage';

// The request headers the gateway passes on to model providers.
const FORWARDED = [
  'accept',
  'anthropic-beta',
  'anthropic-version',
  'content-type',
  'openai-beta',
  'user-agent',
];

// Connection headers, and the encoding and length of a body that fetch() already decoded.
const DROPPED = [
  'connection',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'set-cookie',
];

// Account details and limits of a provider account you configured. Callers don't see them.
const PROVIDER_ACCOUNT =
  /^(openai-organization|openai-project|anthropic-organization-id|x-ratelimit-.*|anthropic-ratelimit-.*)$/;

// Errors thrown by fetch() itself, so index.ts can tell them apart from policy bugs.
export const networkErrors = new WeakSet<object>();

export interface ForwardOptions {
  signal?: AbortSignal; // stops this attempt while it waits for response headers
}

/**
 * Sends ctx.req upstream and returns the upstream Response unread, whatever its status.
 * It reads ctx.req and ctx.state.upstream on every call, and throws on network errors and aborts.
 * Signals stop only the wait for response headers. To stop a body, call res.body?.cancel().
 */
export async function forward(ctx: Ctx, opts: ForwardOptions = {}): Promise<Response> {
  const { req } = ctx;
  let path = req.path;
  let body = req.body;

  // A policy changes the model by setting ctx.req.model.
  if (req.dialect === 'gemini' && req.model) {
    path = path.replace(/\/models\/[^/:]+:/, `/models/${encodeURIComponent(req.model)}:`);
  } else if (req.model && body && typeof body === 'object' && body.model !== req.model) {
    body = { ...body, model: req.model };
  }

  // Streamed Chat Completions report usage only when the caller asks for it.
  const injectUsage =
    req.dialect === 'chat' &&
    body?.stream === true &&
    body.stream_options?.include_usage === undefined;
  if (injectUsage)
    body = { ...body, stream_options: { ...body.stream_options, include_usage: true } };

  const upstream = ctx.state.upstream as Upstream | undefined;
  const base = (upstream?.baseUrl ?? process.env.NEON_AI_GATEWAY_BASE_URL ?? '').replace(
    /\/+$/,
    ''
  );
  const url = base + (upstream?.path ?? path + req.search);

  const headers = new Headers();
  for (const name of FORWARDED) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (upstream) {
    // Another API gets its own credentials, never the gateway token.
    for (const [name, value] of Object.entries(upstream.headers ?? {})) headers.set(name, value);
  } else {
    headers.set('authorization', `Bearer ${process.env.NEON_AI_GATEWAY_TOKEN}`);
  }

  const signals = [ctx.signal, opts.signal, ctx.state.signal].filter(
    (s): s is AbortSignal => s instanceof AbortSignal
  );
  const abort = new AbortController();
  const stop = (event: Event) => abort.abort((event.target as AbortSignal).reason);
  for (const signal of signals) {
    if (signal.aborted) abort.abort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  }

  ctx.sentModel = req.model;
  let res: Response;
  try {
    res = await fetch(url, {
      method: req.method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal,
      redirect: 'error',
    });
  } catch (err) {
    if (err instanceof Error) networkErrors.add(err);
    throw err;
  } finally {
    for (const signal of signals) signal.removeEventListener('abort', stop);
  }

  // The connection header also names the other hop-by-hop headers to drop.
  const dropped = new Set([
    ...DROPPED,
    ...(res.headers.get('connection') ?? '').toLowerCase().split(/\s*,\s*/),
  ]);
  const out = new Headers();
  res.headers.forEach((value, name) => {
    if (!dropped.has(name) && !(upstream && PROVIDER_ACCOUNT.test(name))) out.set(name, value);
  });
  out.set(SENT_MODEL_HEADER, req.model ?? '');
  if (injectUsage) out.set(INJECTED_USAGE_HEADER, '1');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}
