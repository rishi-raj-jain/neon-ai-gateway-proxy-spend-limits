import type { Context, Hono } from 'hono';

/** The gateway API a request belongs to. */
export type Dialect =
  | 'chat'
  | 'responses'
  | 'anthropic'
  | 'gemini'
  | 'embeddings'
  | 'models'
  | 'decisions';

/** The API family of a path. It sets the error shape and the model list shape. */
export type Format = 'openai' | 'anthropic' | 'gemini';

export interface Caller {
  keyId: string; // proxy key ID, or a stable ID for a JWT or OIDC caller
  name: string;
  userId?: string;
  team?: string; // team or tenant
  source: 'key' | 'jwt' | 'oidc';
  meta: Record<string, unknown>; // free-form claims or key metadata
}

export interface ProxyRequest {
  dialect: Dialect;
  format: Format;
  method: string;
  path: string; // gateway path, for example /anthropic/v1/messages
  search: string; // query string with its leading "?", or ""
  model?: string; // body.model, or the {model} path segment for Gemini
  body?: any; // parsed JSON body, sent as JSON by forward()
  stream: boolean;
  headers: Headers; // caller headers without auth and hop-by-hop headers
}

/** Token counts for one request. inputTokens excludes cache reads and writes. */
export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number; // includes reasoningTokens and imageOutputTokens
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  imageOutputTokens: number;
  estimated?: boolean; // true when the caller left before the final usage event
}

/** Set ctx.state.upstream to send a request somewhere other than the gateway. */
export interface Upstream {
  baseUrl: string; // for example https://api.anthropic.com
  headers?: Record<string, string>; // auth for that API; the gateway token isn't sent
  path?: string; // path and query string, replacing ctx.req.path + ctx.req.search
}

export interface Ctx {
  requestId: string;
  caller: Caller;
  req: ProxyRequest;
  startedAt: number; // ms epoch when the proxy received the request
  firstByteAt?: number; // ms epoch when the first content reached the caller
  sentModel?: string; // the model forward() sent on its last call
  state: Record<string, unknown>; // policies share data here
  captureResponse: boolean; // set true in before() to receive the response text in after()
  signal: AbortSignal; // the caller's request signal
  waitUntil(p: Promise<unknown>): void;
}

export interface ResponseInfo {
  status: number;
  headers: Headers;
  body?: string; // when ctx.captureResponse is true, or the status is 400 or above
  completed: boolean; // false when the caller disconnected or the upstream stream failed
}

export interface Policy {
  name: string;
  routes?(app: Hono): void; // called once at startup, for routes under /_proxy/<name>/
  before?(ctx: Ctx): Promise<Response | void>; // return a Response to block the request
  forward?(
    ctx: Ctx,
    next: (opts?: { signal?: AbortSignal }) => Promise<Response>
  ): Promise<Response>; // wrap forwarding
  after?(ctx: Ctx, res: ResponseInfo, usage: Usage | null): Promise<void>; // runs in waitUntil
}

export interface Resolver {
  name: string;
  /** Return a Caller, null to try the next resolver, or throw AuthError to reject. */
  resolve(token: string, c: Context): Promise<Caller | null>;
}
