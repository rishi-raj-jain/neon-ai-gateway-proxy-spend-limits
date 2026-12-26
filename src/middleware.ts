import type { MiddlewareHandler } from 'hono';

// Hono middleware mounted before authentication and routing, for example CORS.
export const middleware: MiddlewareHandler[] = [];
