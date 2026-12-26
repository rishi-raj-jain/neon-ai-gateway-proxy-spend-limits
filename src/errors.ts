import type { Format } from './types';

// The error type of the OpenAI error shape, by status code.
function openaiType(status: number): string {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  return 'api_error';
}

// The Anthropic error types, from https://platform.claude.com/docs/en/api/errors
function anthropicType(status: number): string {
  const types: Record<number, string> = {
    400: 'invalid_request_error',
    401: 'authentication_error',
    402: 'billing_error',
    403: 'permission_error',
    404: 'not_found_error',
    409: 'conflict_error',
    413: 'request_too_large',
    429: 'rate_limit_error',
    500: 'api_error',
    504: 'timeout_error',
    529: 'overloaded_error',
  };
  return types[status] ?? (status < 500 ? 'invalid_request_error' : 'api_error');
}

// Google RPC status names, used by the Gemini error shape.
function googleStatus(status: number): string {
  const names: Record<number, string> = {
    400: 'INVALID_ARGUMENT',
    401: 'UNAUTHENTICATED',
    402: 'FAILED_PRECONDITION',
    403: 'PERMISSION_DENIED',
    404: 'NOT_FOUND',
    429: 'RESOURCE_EXHAUSTED',
    502: 'UNAVAILABLE',
    503: 'UNAVAILABLE',
    504: 'DEADLINE_EXCEEDED',
  };
  return names[status] ?? (status >= 500 ? 'INTERNAL' : 'FAILED_PRECONDITION');
}

/** An error in the shape the caller's SDK parses: OpenAI, Anthropic, or Gemini. */
export function errorResponse(
  target: { requestId: string; req: { format: Format } },
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string> | Headers
): Response {
  let body: unknown;
  if (target.req.format === 'anthropic') {
    body = { type: 'error', error: { type: anthropicType(status), message, code } };
  } else if (target.req.format === 'gemini') {
    body = {
      error: {
        code: status,
        message,
        status: googleStatus(status),
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: code,
            domain: 'ai-gateway-proxy',
          },
        ],
      },
    };
  } else {
    body = { error: { message, type: openaiType(status), code } };
  }
  const h = new Headers(headers);
  h.set('content-type', 'application/json');
  h.set('x-proxy-request-id', target.requestId);
  return new Response(JSON.stringify(body), { status, headers: h });
}
