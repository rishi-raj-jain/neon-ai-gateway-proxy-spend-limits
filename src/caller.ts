import type { Context } from 'hono';
import { resolvers } from './resolvers';
import type { Caller } from './types';

export type { Resolver } from './types';

/** Throw from a resolver to reject a token: 401 for invalid or expired, 403 for not allowed. */
export class AuthError extends Error {
  status: 401 | 403;
  code: string;
  constructor(status: 401 | 403, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code ?? (status === 401 ? 'invalid_api_key' : 'permission_denied');
  }
}

/** The credentials the caller sent, from whichever headers its SDK uses, without duplicates. */
export function credentialsOf(headers: Headers): string[] {
  const auth = headers.get('authorization') ?? '';
  const bearer = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : '';
  const tokens = [bearer, headers.get('x-api-key')?.trim(), headers.get('x-goog-api-key')?.trim()];
  return [...new Set(tokens.filter((t): t is string => !!t))];
}

/** Tries each credential with each resolver in order. Returns null when none matches. */
export async function authenticate(c: Context): Promise<Caller | null> {
  for (const token of credentialsOf(c.req.raw.headers)) {
    for (const resolver of resolvers) {
      const caller = await resolver.resolve(token, c);
      if (caller) return caller;
    }
  }
  return null;
}
