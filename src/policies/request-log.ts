import type { Policy } from '../types';

// Logs one line per hook, so the function logs show the order they run in.
export const requestLog: Policy = {
  name: 'request-log',

  async before(ctx) {
    console.log(
      JSON.stringify({
        hook: 'before',
        id: ctx.requestId,
        key: ctx.caller.keyId,
        path: ctx.req.path,
        model: ctx.req.model,
        stream: ctx.req.stream,
      })
    );
  },

  async forward(ctx, next) {
    const res = await next();
    console.log(
      JSON.stringify({
        hook: 'forward',
        id: ctx.requestId,
        status: res.status,
        ms: Date.now() - ctx.startedAt,
      })
    );
    return res;
  },

  async after(ctx, res, usage) {
    console.log(
      JSON.stringify({
        hook: 'after',
        id: ctx.requestId,
        status: res.status,
        completed: res.completed,
        ttfbMs: ctx.firstByteAt ? ctx.firstByteAt - ctx.startedAt : null,
        usage,
      })
    );
  },
};
