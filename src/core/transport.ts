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
import { asBuffer, latin1, readU16 } from '../utils/bytes.js';

/** QR (response) flag. @internal */
export const FLAG_QR = 0x8000;
/** TC (truncated) flag. @internal */
export const FLAG_TC = 0x0200;
/** AD (authenticated data) flag. @internal */
export const FLAG_AD = 0x0020;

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
 * Send a query with DNS-over-HTTPS (RFC 8484, POST). Needs only `fetch`,
 * `AbortController` and `Uint8Array`, so it also works in browsers.
 *
 * @internal
 */
export async function dohExchange(
  url: string,
  query: Uint8Array,
  ctx: QueryContext
): Promise<Buffer> {
  if (ctx.signal?.aborted) throw cancelReason(ctx.signal, ctx);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ctx.budget ?? ctx.timeout);
  const remove = onCancel(ctx.signal, () => controller.abort());

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/dns-message',
        'Content-Type': 'application/dns-message',
      },
      body: query,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw DnsError.networkError(
        ctx.domain,
        new Error(`DoH request failed: ${response.status} ${response.statusText}`)
      );
    }

    const msg = asBuffer(new Uint8Array(await response.arrayBuffer()));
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
