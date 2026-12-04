/**
 * Transport-independent pieces of a DNS exchange: response matching,
 * cancellation and DNS-over-HTTPS (which only needs `fetch`).
 *
 * The UDP and TCP transports live in `src/platform/node/transport.ts`
 * (replaced by `src/platform/browser/transport.ts` in the browser build).
 *
 * @module
 * @internal
 */

import type { RecordType } from '../types.js';
import { DnsError } from '../errors.js';
import { asBuffer, base64Url, concatBytes, latin1, readU16 } from '../utils/bytes.js';

/** QR (response) flag. @internal */
export const FLAG_QR = 0x8000;
/** TC (truncated) flag. @internal */
export const FLAG_TC = 0x0200;
/** AD (authenticated data) flag. @internal */
export const FLAG_AD = 0x0020;

/**
 * Largest DNS message (RFC 1035 section 4.2.2 length prefix, RFC 8484
 * section 6): larger DoH bodies are rejected.
 *
 * @internal
 */
export const MAX_DNS_MESSAGE = 65_535;

/**
 * Upper bound of a retry delay (ms): keeps exponential backoff with many
 * retries finite and below the `setTimeout` limit (2^31 - 1 ms), above which
 * timers fire at once.
 *
 * @internal
 */
export const MAX_RETRY_DELAY = 30_000;

/**
 * A timeout as a `setTimeout` delay. Delays above 2^31 - 1 ms (`Infinity`
 * included) fire after ~1 ms, so they are capped there (~24.8 days): a huge
 * or infinite query timeout then means "practically never" instead of an
 * immediate TIMEOUT.
 *
 * @internal
 */
export function timerDelay(ms: number): number {
  return Math.min(ms, 2_147_483_647);
}

/** Media type of DoH requests and responses (RFC 8484 section 6). @internal */
const DNS_MESSAGE = 'application/dns-message';

/**
 * Context of one network exchange.
 *
 * @internal
 */
export interface QueryContext {
  /** Query name (used in errors) */
  domain: string;
  /** Record type (used in errors) */
  type: RecordType;
  /** Configured timeout in ms (reported in TIMEOUT errors) */
  timeout: number;
  /** Time left for this exchange in ms (defaults to `timeout`) */
  budget?: number;
  /** Cancels the exchange; its `reason` is the error to reject with */
  signal?: AbortSignal;
}

/** @internal */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The error to reject with when `signal` fired: its reason when that is a
 * `DnsError` (set by the resolver), otherwise an `ABORTED` error.
 *
 * @internal
 */
export function cancelReason(
  signal: AbortSignal,
  ctx: Pick<QueryContext, 'domain' | 'type'>
): DnsError {
  const reason: unknown = signal.reason;
  return reason instanceof DnsError ? reason : DnsError.aborted(ctx.domain, ctx.type, reason);
}

/**
 * Run `onCancel` when `signal` aborts; returns a function that removes the
 * listener. Does nothing without a signal.
 *
 * @internal
 */
export function onCancel(signal: AbortSignal | undefined, onCancel: () => void): () => void {
  if (!signal) return () => undefined;
  signal.addEventListener('abort', onCancel, { once: true });
  return () => signal.removeEventListener('abort', onCancel);
}

/**
 * Check that a message is the response to `query`: same ID, QR bit set and
 * the same question (case-insensitive). Anything else is ignored, which
 * prevents stray or spoofed datagrams from settling the query.
 *
 * @internal
 */
export function isResponseTo(msg: Uint8Array, query: Uint8Array): boolean {
  if (msg.length < 12 || readU16(msg, 0) !== readU16(query, 0)) return false;
  const flags = readU16(msg, 2);
  if ((flags & FLAG_QR) === 0) return false;
  // Some servers omit the question in error responses (e.g. FORMERR)
  if (readU16(msg, 4) === 0) return (flags & 0x0f) !== 0;
  const question = query.subarray(12);
  const echoed = msg.subarray(12, 12 + question.length);
  return latin1(echoed).toLowerCase() === latin1(question).toLowerCase();
}

/**
 * Sleep that can be cancelled through `signal`.
 *
 * @internal
 */
export function sleep(ms: number, ctx?: QueryContext): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ctx?.signal?.aborted) {
      reject(cancelReason(ctx.signal, ctx));
      return;
    }
    const remove = onCancel(ctx?.signal, () => {
      clearTimeout(timer);
      reject(cancelReason(ctx!.signal!, ctx!));
    });
    const timer = setTimeout(() => {
      remove();
      resolve();
    }, ms);
  });
}

/**
 * How to send a DoH request.
 *
 * @internal
 */
export interface DohRequest {
  /** `POST` (default; query as the body) or `GET` (query in the `dns` parameter) */
  method?: 'POST' | 'GET';
  /** Extra request headers (`Accept`, and `Content-Type` for POST, are always set) */
  headers?: Record<string, string>;
}

/**
 * URL of a DoH GET request: `url` plus the `dns` parameter (base64url, RFC
 * 8484 section 4.1), appended with `&` when `url` already has a query.
 *
 * @internal
 */
export function dohGetUrl(url: string, query: Uint8Array): string {
  const separator = !url.includes('?') ? '?' : /[?&]$/.test(url) ? '' : '&';
  return `${url}${separator}dns=${base64Url(query)}`;
}

/**
 * Request headers: the caller's extra headers, then the DoH media type
 * (`Content-Type` only for POST, which has a body).
 *
 * @internal
 */
function dohHeaders(method: 'POST' | 'GET', extra: Record<string, string> = {}) {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(extra)) {
    const lower = name.toLowerCase();
    if (lower !== 'accept' && lower !== 'content-type') headers[name] = value;
  }
  headers.Accept = DNS_MESSAGE;
  if (method === 'POST') headers['Content-Type'] = DNS_MESSAGE;
  return headers;
}

/**
 * Read a DoH response body of at most `MAX_DNS_MESSAGE` bytes. A larger
 * body is cancelled as soon as the limit is passed instead of being buffered.
 *
 * @internal
 */
async function readDohBody(response: Response, ctx: QueryContext): Promise<Uint8Array> {
  const tooLarge = () =>
    DnsError.networkError(
      ctx.domain,
      new Error(`DoH response is larger than ${MAX_DNS_MESSAGE} bytes`)
    );
  const body = response.body;
  if (!body) {
    // fetch implementations without streams
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_DNS_MESSAGE) throw tooLarge();
    return bytes;
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concatBytes(chunks);
    size += value.length;
    if (size > MAX_DNS_MESSAGE) {
      reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
}

/**
 * Send a query with DNS-over-HTTPS (RFC 8484, POST or GET). Needs only
 * `fetch`, `AbortController` and `Uint8Array`, so it also works in browsers.
 *
 * The response must be a 2xx with `Content-Type: application/dns-message`,
 * at most 65,535 bytes, answering `query` (same ID and question).
 *
 * @internal
 */
export async function dohExchange(
  url: string,
  query: Uint8Array,
  ctx: QueryContext,
  request: DohRequest = {}
): Promise<Buffer> {
  if (ctx.signal?.aborted) throw cancelReason(ctx.signal, ctx);

  const method = request.method ?? 'POST';
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    timerDelay(ctx.budget ?? ctx.timeout)
  );
  const remove = onCancel(ctx.signal, () => controller.abort());

  try {
    const response = await fetch(method === 'GET' ? dohGetUrl(url, query) : url, {
      method,
      headers: dohHeaders(method, request.headers),
      ...(method === 'POST' ? { body: query } : {}),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw DnsError.networkError(
        ctx.domain,
        new Error(`DoH request failed: ${response.status} ${response.statusText}`)
      );
    }

    // RFC 8484 section 4.2.1; parameters (e.g. charset) and case are ignored
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.split(';')[0]!.trim().toLowerCase() !== DNS_MESSAGE) {
      response.body?.cancel().catch(() => undefined);
      throw DnsError.networkError(
        ctx.domain,
        new Error(`DoH response has content-type "${contentType}" instead of "${DNS_MESSAGE}"`)
      );
    }

    const msg = asBuffer(await readDohBody(response, ctx));
    if (!isResponseTo(msg, query)) {
      throw DnsError.networkError(ctx.domain, new Error('DoH response does not match the query'));
    }
    return msg;
  } catch (error) {
    if (ctx.signal?.aborted) throw cancelReason(ctx.signal, ctx);
    if (error instanceof DnsError) throw error;
    if (timedOut) throw DnsError.timeout(ctx.domain, ctx.type, ctx.timeout);
    throw DnsError.networkError(ctx.domain, toError(error));
    /* v8 ignore next 4 */
  } finally {
    clearTimeout(timer);
    remove();
  }
}
