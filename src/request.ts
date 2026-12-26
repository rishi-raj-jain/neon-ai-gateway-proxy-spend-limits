import type { HonoRequest } from 'hono';
import type { Dialect, Format, ProxyRequest } from './types';

/** A request the proxy can't parse. index.ts returns it as a 400. */
export class RequestError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface Route {
  method: string;
  pattern: RegExp;
  dialect: Dialect;
  format: Format;
}

// The gateway paths the proxy serves. Anything else gets a 404.
const ROUTES: Route[] = [
  { method: 'POST', pattern: /^\/v1\/chat\/completions$/, dialect: 'chat', format: 'openai' },
  { method: 'POST', pattern: /^\/v1\/embeddings$/, dialect: 'embeddings', format: 'openai' },
  { method: 'GET', pattern: /^\/v1\/models$/, dialect: 'models', format: 'openai' },
  { method: 'POST', pattern: /^\/openai\/v1\/responses$/, dialect: 'responses', format: 'openai' },
  { method: 'GET', pattern: /^\/openai\/v1\/models$/, dialect: 'models', format: 'openai' },
  {
    method: 'POST',
    pattern: /^\/anthropic\/v1\/messages$/,
    dialect: 'anthropic',
    format: 'anthropic',
  },
  { method: 'GET', pattern: /^\/anthropic\/v1\/models$/, dialect: 'models', format: 'anthropic' },
  {
    method: 'POST',
    pattern: /^\/gemini\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/,
    dialect: 'gemini',
    format: 'gemini',
  },
  {
    method: 'POST',
    pattern: /^\/typesafe\/v1\/systemone$/,
    dialect: 'decisions',
    format: 'openai',
  },
];

export interface MatchedRoute extends Route {
  match: RegExpMatchArray;
}

export function matchRoute(method: string, path: string): MatchedRoute | null {
  for (const route of ROUTES) {
    const match = route.method === method ? path.match(route.pattern) : null;
    if (match) return { ...route, match };
  }
  return null;
}

/** The error format for a path, including paths the proxy doesn't serve. */
export function formatOf(path: string): Format {
  if (path.startsWith('/anthropic/')) return 'anthropic';
  if (path.startsWith('/gemini/')) return 'gemini';
  return 'openai';
}

// Credentials and connection headers stay with the proxy.
const DROPPED = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'host',
  'connection',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
]);

/** Reads the request. Uses Hono's body cache, so middleware may read the body first. */
export async function parseRequest(hreq: HonoRequest, route: MatchedRoute): Promise<ProxyRequest> {
  const raw = hreq.raw;
  const url = new URL(raw.url);
  const text = raw.method === 'GET' ? '' : await hreq.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    throw new RequestError('invalid_json', 'The request body is not valid JSON');
  }

  let model: string | undefined = typeof body?.model === 'string' ? body.model : undefined;
  if (route.dialect === 'gemini') {
    try {
      model = decodeURIComponent(route.match[1]);
    } catch {
      throw new RequestError('invalid_path', `The model segment in ${url.pathname} is not valid`);
    }
  }

  const headers = new Headers();
  raw.headers.forEach((value, name) => {
    if (!DROPPED.has(name)) headers.set(name, value);
  });

  return {
    dialect: route.dialect,
    format: route.format,
    method: raw.method,
    path: url.pathname,
    search: url.search,
    model,
    body,
    stream:
      route.dialect === 'gemini'
        ? route.match[2] === 'streamGenerateContent'
        : body?.stream === true,
    headers,
  };
}
