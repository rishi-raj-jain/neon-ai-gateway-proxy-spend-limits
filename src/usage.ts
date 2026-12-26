import type { Ctx, Dialect, ResponseInfo, Usage } from './types';

// Set by forward() on the Response it returns, read and removed here.
export const SENT_MODEL_HEADER = 'x-proxy-sent-model';
export const INJECTED_USAGE_HEADER = 'x-proxy-injected-usage';

const CHARS_PER_TOKEN = 4; // rough ratio for estimates after a disconnect
const DRAIN_MS = 5_000; // after a disconnect, read on this long for a trailing usage event
const DRAIN_BYTES = 1024 * 1024;
const SAFETY_MS = 10_000; // end the tap if the body is neither read nor cancelled after an abort
const TAIL_CHARS = 256 * 1024; // the end of a JSON body, where its usage object is
const ERROR_BODY_LIMIT = 64 * 1024;

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Converts one dialect's usage object to Usage. */
export function toUsage(dialect: Dialect, model: string, u: any): Usage {
  const usage: Usage = {
    model,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    imageOutputTokens: 0,
  };
  if (dialect === 'anthropic') {
    // input_tokens already excludes cache reads and writes.
    usage.inputTokens = n(u.input_tokens);
    usage.cacheReadTokens = n(u.cache_read_input_tokens);
    usage.cacheWriteTokens = n(u.cache_creation_input_tokens);
    usage.outputTokens = n(u.output_tokens);
    usage.reasoningTokens = n(u.output_tokens_details?.thinking_tokens);
  } else if (dialect === 'gemini') {
    usage.cacheReadTokens = n(u.cachedContentTokenCount);
    usage.inputTokens =
      n(u.promptTokenCount) + n(u.toolUsePromptTokenCount) - usage.cacheReadTokens;
    usage.reasoningTokens = n(u.thoughtsTokenCount);
    usage.outputTokens = n(u.candidatesTokenCount) + usage.reasoningTokens;
    for (const d of u.candidatesTokensDetails ?? []) {
      if (d?.modality === 'IMAGE') usage.imageOutputTokens += n(d.tokenCount);
    }
  } else if (dialect === 'responses' || dialect === 'decisions') {
    usage.cacheReadTokens = n(u.input_tokens_details?.cached_tokens);
    usage.cacheWriteTokens = n(u.input_tokens_details?.cache_write_tokens);
    usage.inputTokens = n(u.input_tokens) - usage.cacheReadTokens - usage.cacheWriteTokens;
    usage.outputTokens = n(u.output_tokens);
    usage.reasoningTokens = n(u.output_tokens_details?.reasoning_tokens);
  } else {
    // Chat Completions and embeddings: prompt_tokens includes cached tokens.
    usage.cacheReadTokens =
      n(u.prompt_tokens_details?.cached_tokens) || n(u.cache_read_input_tokens);
    usage.cacheWriteTokens =
      n(u.prompt_tokens_details?.cache_write_tokens) || n(u.cache_creation_input_tokens);
    usage.inputTokens = n(u.prompt_tokens) - usage.cacheReadTokens - usage.cacheWriteTokens;
    usage.outputTokens = n(u.completion_tokens);
    usage.reasoningTokens = n(u.completion_tokens_details?.reasoning_tokens);
    usage.imageOutputTokens =
      n(u.image_output_tokens) || n(u.completion_tokens_details?.image_tokens);
  }
  usage.inputTokens = Math.max(0, usage.inputTokens);
  return usage;
}

/** Collects usage and streamed text from the events of one response. */
class UsageReader {
  raw: any = null;
  final = false; // the dialect's last usage event arrived
  textChars = 0; // streamed text, for estimates
  sawContent = false;
  constructor(private dialect: Dialect) {}

  add(o: any) {
    if (!o || typeof o !== 'object') return;
    if (this.dialect === 'anthropic') {
      if (o.type === 'message_start') this.addUsage(o.message?.usage, false);
      if (o.type === 'message_delta' || o.type === 'message') this.addUsage(o.usage);
      if (o.type === 'content_block_delta')
        this.count(o.delta?.text ?? o.delta?.thinking ?? o.delta?.partial_json);
    } else if (this.dialect === 'responses') {
      this.addUsage(o.response?.usage ?? (o.object === 'response' ? o.usage : undefined));
      if (typeof o.type === 'string' && o.type.endsWith('.delta')) this.count(o.delta);
    } else if (this.dialect === 'gemini') {
      // Only the last chunk's usageMetadata carries token counts.
      if (o.usageMetadata?.totalTokenCount !== undefined) this.addUsage(o.usageMetadata);
      for (const part of o.candidates?.[0]?.content?.parts ?? []) this.count(part?.text);
    } else {
      const choices: any[] = o.choices ?? [];
      // Some models send usage on every chunk, with null or running counts. The final counts
      // are in the chunk that has a finish_reason, or in a chunk without choices.
      this.addUsage(o.usage, !choices.length || choices.some((choice) => choice?.finish_reason));
      for (const choice of choices) {
        const d = choice?.delta ?? {};
        this.count(d.content);
        this.count(d.reasoning_content ?? d.reasoning);
        for (const call of d.tool_calls ?? []) this.count(call?.function?.arguments);
      }
    }
  }

  addUsage(u: any, final = true) {
    if (!u || typeof u !== 'object') return;
    if (this.dialect === 'anthropic') {
      // message_start and message_delta each carry part of the counts. Keep the largest of each.
      const next = { ...this.raw };
      for (const key of [
        'input_tokens',
        'output_tokens',
        'cache_read_input_tokens',
        'cache_creation_input_tokens',
      ]) {
        if (Number.isFinite(u[key])) next[key] = Math.max(next[key] ?? 0, u[key]);
      }
      const thinking = u.output_tokens_details?.thinking_tokens;
      if (Number.isFinite(thinking)) {
        next.output_tokens_details = {
          thinking_tokens: Math.max(next.output_tokens_details?.thinking_tokens ?? 0, thinking),
        };
      }
      this.raw = next;
    } else {
      this.raw = u;
    }
    if (final) this.final = true;
  }

  private count(v: unknown) {
    const text =
      typeof v === 'string' ? v : Array.isArray(v) ? v.map((b) => b?.text ?? '').join('') : '';
    if (text) {
      this.textChars += text.length;
      this.sawContent = true;
    }
  }
}

// Parses the last JSON object that follows "key" in the end of a JSON body.
function lastObjectAfter(text: string, key: string): any {
  const at = text.lastIndexOf(`"${key}"`);
  const start = at < 0 ? -1 : text.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Passes the response body to the caller and reads usage from it on the way. Calls done once,
 * after the body ends, the caller disconnects, or the upstream stream fails.
 * countUsage is false for responses that forward() didn't produce.
 */
export function tapUsage(
  ctx: Ctx,
  res: Response,
  opts: { countUsage: boolean },
  done: (info: ResponseInfo, usage: Usage | null) => void
): Response {
  const { status, statusText } = res;
  const headers = new Headers(res.headers);
  const sentModel = headers.get(SENT_MODEL_HEADER);
  const injected = headers.has(INJECTED_USAGE_HEADER);
  headers.delete(SENT_MODEL_HEADER);
  headers.delete(INJECTED_USAGE_HEADER);

  const dialect = ctx.req.dialect;
  const count =
    opts.countUsage && status < 400 && (sentModel !== null || ctx.sentModel !== undefined);
  const model = sentModel ?? ctx.sentModel ?? ctx.req.model ?? '';
  const sse = (headers.get('content-type') ?? '').includes('text/event-stream');
  const filter = sse && injected; // drop the usage-only chunk the caller didn't ask for
  const reader = new UsageReader(dialect);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let text = ''; // the body for after(): all of it with captureResponse, or the start of an error
  let tail = ''; // the end of a JSON body
  let pending = ''; // an SSE event that hasn't ended yet
  let finished = false;
  let cancelled = false;
  let safety: ReturnType<typeof setTimeout> | undefined;

  // Returns the text to send instead of the bytes received, or null to send them as they came.
  const onText = (chunk: string, end = false): string | null => {
    if (ctx.captureResponse || (status >= 400 && text.length < ERROR_BODY_LIMIT)) text += chunk;
    if (!sse) {
      tail = (tail + chunk).slice(-TAIL_CHARS);
      return null;
    }
    pending += chunk;
    const events = pending.split(/\r?\n\r?\n/);
    pending = end ? '' : events.pop()!;
    let out = '';
    for (const event of events) {
      if (!event.trim()) continue;
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      let o: any = null;
      if (data && data !== '[DONE]') {
        try {
          o = JSON.parse(data);
        } catch {
          // Not JSON, so it carries no usage.
        }
      }
      reader.add(o);
      if (reader.sawContent) ctx.firstByteAt ??= Date.now();
      const usageOnly = Array.isArray(o?.choices) && o.choices.length === 0 && o.usage;
      if (!(filter && usageOnly)) out += `${event}\n\n`;
    }
    return filter ? out : null;
  };

  const usageNow = (completed: boolean): Usage | null => {
    if (!count) return null;
    if (!sse && tail)
      reader.addUsage(lastObjectAfter(tail, dialect === 'gemini' ? 'usageMetadata' : 'usage'));
    if (reader.final || (completed && reader.raw)) return toUsage(dialect, model, reader.raw);
    if (completed) return null;
    // The caller left before the last usage event: estimate from the text that streamed.
    const usage = toUsage(dialect, model, reader.raw ?? {});
    if (!usage.inputTokens && !usage.cacheReadTokens) {
      usage.inputTokens = Math.ceil(JSON.stringify(ctx.req.body ?? '').length / CHARS_PER_TOKEN);
    }
    usage.outputTokens = Math.max(
      usage.outputTokens,
      Math.ceil(reader.textChars / CHARS_PER_TOKEN)
    );
    usage.estimated = true;
    return usage;
  };

  const finish = (completed: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(safety);
    ctx.signal.removeEventListener('abort', onAbort);
    const body = ctx.captureResponse
      ? text
      : status >= 400
        ? text.slice(0, ERROR_BODY_LIMIT)
        : undefined;
    // Parse after the response has ended, off the caller's path.
    setTimeout(() => done({ status, headers, body, completed }, usageNow(completed)), 0);
  };

  const upstream = res.body?.getReader();
  function onAbort() {
    safety = setTimeout(() => {
      upstream?.cancel().catch(() => {});
      finish(false);
    }, SAFETY_MS);
  }
  if (!upstream) {
    finish(true);
    return new Response(null, { status, statusText, headers });
  }
  ctx.signal.addEventListener('abort', onAbort, { once: true });

  // After a disconnect, read on for a short time so a trailing usage event still counts.
  const drain = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(
      (resolve) => (timer = setTimeout(() => resolve(null), DRAIN_MS))
    );
    let bytes = 0;
    try {
      while (count && !reader.final && bytes < DRAIN_BYTES) {
        const next = await Promise.race([upstream.read(), timeout]);
        if (!next || next.done) break;
        bytes += next.value.byteLength;
        onText(decoder.decode(next.value, { stream: true }));
      }
    } catch {
      // The upstream stream failed, so there's nothing more to read.
    } finally {
      clearTimeout(timer);
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const { done: end, value } = await upstream.read();
          if (cancelled) {
            // The caller left while this read was pending. drain() reads the rest.
            if (!end) onText(decoder.decode(value, { stream: true }));
            return;
          }
          if (end) {
            const rest = onText(decoder.decode(), true);
            if (rest) controller.enqueue(encoder.encode(rest));
            controller.close();
            finish(true);
            return;
          }
          if (!sse) ctx.firstByteAt ??= Date.now();
          const out = onText(decoder.decode(value, { stream: true }));
          if (out === null) return controller.enqueue(value);
          if (out) return controller.enqueue(encoder.encode(out));
          // Only part of an event arrived, so read again before returning.
        }
      } catch (err) {
        if (cancelled) return;
        controller.error(err);
        finish(false);
      }
    },
    cancel(reason) {
      cancelled = true;
      void drain().finally(() => {
        upstream.cancel(reason).catch(() => {});
        finish(false);
      });
    },
  });
  return new Response(stream, { status, statusText, headers });
}
