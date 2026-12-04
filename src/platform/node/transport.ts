/**
 * Node.js transports: UDP (`node:dgram`) and TCP (`node:net`), plus the
 * random query ID source (`node:crypto`).
 *
 * The browser build replaces this module with `../browser/transport.ts`.
 *
 * @module
 * @internal
 */

import { randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { DnsError } from '../../errors.js';
import { expandIPv6, type ServerAddress } from '../../utils/ip.js';
import {
  cancelReason,
  isResponseTo,
  onCancel,
  timerDelay,
  toError,
  type QueryContext,
} from '../../core/transport.js';

/** Transport used when `type` is not set. @internal */
export const DEFAULT_TRANSPORT = 'udp' as const;

/** Random 16-bit query ID. @internal */
export function randomQueryId(): number {
  return randomInt(0, 0x10000);
}

/** Compare two IP addresses of the same family. @internal */
function sameAddress(a: string, b: string, family: 0 | 4 | 6): boolean {
  if (family !== 6) return a === b;
  const strip = (ip: string) => expandIPv6(ip.split('%')[0]!.toLowerCase());
  return strip(a) === strip(b);
}

/**
 * Send a query over UDP and wait for the matching response.
 *
 * @internal
 */
export function udpExchange(
  addr: ServerAddress,
  query: Buffer,
  ctx: QueryContext
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (ctx.signal?.aborted) {
      reject(cancelReason(ctx.signal, ctx));
      return;
    }

    const socket = dgram.createSocket(addr.family === 6 ? 'udp6' : 'udp4');
    let settled = false;

    const finish = (error: Error | undefined, msg?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      remove();
      try {
        socket.close();
      } catch {
        // Socket may already be closed
      }
      if (error) reject(error);
      else resolve(msg!);
    };

    const timer = setTimeout(
      () => {
        finish(DnsError.timeout(ctx.domain, ctx.type, ctx.timeout));
      },
      timerDelay(ctx.budget ?? ctx.timeout)
    );
    const remove = onCancel(ctx.signal, () => finish(cancelReason(ctx.signal!, ctx)));

    socket.on('message', (msg: Buffer, rinfo: { address: string; port: number }) => {
      if (!isResponseTo(msg, query)) return;
      // Only accept answers from the server we asked (source address and port)
      if (rinfo.port !== addr.port) return;
      if (addr.family !== 0 && !sameAddress(rinfo.address, addr.host, addr.family)) return;
      finish(undefined, msg);
    });

    socket.on('error', (err: Error) => {
      finish(DnsError.networkError(ctx.domain, err));
    });

    try {
      socket.send(query, addr.port, addr.host, (err?: Error | null) => {
        if (err) finish(DnsError.networkError(ctx.domain, err));
      });
    } catch (err) {
      finish(DnsError.networkError(ctx.domain, toError(err)));
    }
  });
}

/**
 * Send a query over TCP (RFC 1035 section 4.2.2, RFC 7766) and wait for the
 * matching response.
 *
 * @internal
 */
export function tcpExchange(
  addr: ServerAddress,
  query: Buffer,
  ctx: QueryContext
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (ctx.signal?.aborted) {
      reject(cancelReason(ctx.signal, ctx));
      return;
    }

    const socket = net.createConnection({ host: addr.host, port: addr.port });
    let settled = false;
    let pending = Buffer.alloc(0);

    const finish = (error: Error | undefined, msg?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      remove();
      socket.destroy();
      if (error) reject(error);
      else resolve(msg!);
    };

    const timer = setTimeout(
      () => {
        finish(DnsError.timeout(ctx.domain, ctx.type, ctx.timeout));
      },
      timerDelay(ctx.budget ?? ctx.timeout)
    );
    const remove = onCancel(ctx.signal, () => finish(cancelReason(ctx.signal!, ctx)));

    socket.on('connect', () => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(query.length, 0);
      socket.write(Buffer.concat([length, query]));
    });

    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const length = pending.readUInt16BE(0);
        if (pending.length < 2 + length) return;
        const msg = Buffer.from(pending.subarray(2, 2 + length));
        pending = pending.subarray(2 + length);
        if (isResponseTo(msg, query)) {
          finish(undefined, msg);
          return;
        }
      }
    });

    socket.on('error', (err: Error) => {
      finish(DnsError.networkError(ctx.domain, err));
    });

    socket.on('close', () => {
      finish(
        DnsError.networkError(
          ctx.domain,
          new Error('Connection closed before a response was received')
        )
      );
    });
  });
}
