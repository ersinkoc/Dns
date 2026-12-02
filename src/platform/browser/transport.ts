/**
 * Browser transports. Browsers cannot open UDP or TCP sockets, so only
 * DNS-over-HTTPS is available; UDP and TCP queries fail with a
 * `NOT_SUPPORTED` `DnsError`.
 *
 * Replaces `../node/transport.ts` in the browser build.
 *
 * @module
 * @internal
 */

import { DnsError } from '../../errors.js';
import { DnsErrorCode } from '../../types.js';
import type { ServerAddress } from '../../utils/ip.js';
import type { QueryContext } from '../../core/transport.js';

/** Transport used when `type` is not set: the only one browsers support. @internal */
export const DEFAULT_TRANSPORT = 'doh' as const;

/** Random 16-bit query ID (Web Crypto). @internal */
export function randomQueryId(): number {
  return crypto.getRandomValues(new Uint16Array(1))[0]!;
}

/** @internal */
function unsupported(transport: string, ctx: QueryContext): Promise<never> {
  return Promise.reject(
    new DnsError(
      DnsErrorCode.NOT_SUPPORTED,
      `${transport} transport is not available in this environment (browsers can only use type: 'doh'): ${ctx.domain} ${ctx.type}`,
      { domain: ctx.domain, recordType: ctx.type }
    )
  );
}

/** UDP is not available in browsers. @internal */
export function udpExchange(
  _addr: ServerAddress,
  _query: Buffer,
  ctx: QueryContext
): Promise<Buffer> {
  return unsupported('UDP', ctx);
}

/** TCP is not available in browsers. @internal */
export function tcpExchange(
  _addr: ServerAddress,
  _query: Buffer,
  ctx: QueryContext
): Promise<Buffer> {
  return unsupported('TCP', ctx);
}
