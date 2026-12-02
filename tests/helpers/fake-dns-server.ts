/**
 * Local fake DNS server (UDP + TCP on the same port, plus DoH over HTTP) for
 * tests. Responses are built here with an independent minimal encoder so the
 * library's own wire code is exercised against bytes it did not produce.
 */

import dgram from 'node:dgram';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { buildReply, parseQuestion, u16, type Handler, type Question } from './dns-message.js';

export * from './dns-message.js';
export { startFakeDoh, type FakeDoh } from './fake-doh.js';

export interface FakeDns {
  host: string;
  port: number;
  /** `host:port` (or `[host]:port` for IPv6) usable in `servers` */
  server: string;
  queries: Question[];
  close(): Promise<void>;
}

async function listenTcp(server: net.Server, port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(port, host, () => resolve(true));
  });
}

/** Start a UDP + TCP DNS server on one port. */
export async function startFakeDns(handler: Handler, host = '127.0.0.1'): Promise<FakeDns> {
  const queries: Question[] = [];
  const family = net.isIPv6(host) ? 'udp6' : 'udp4';

  for (let attempt = 0; attempt < 10; attempt++) {
    const udp = dgram.createSocket(family);
    const spoofer = dgram.createSocket(family);
    await new Promise<void>((resolve) => udp.bind(0, host, () => resolve()));
    await new Promise<void>((resolve) => spoofer.bind(0, host, () => resolve()));
    const port = udp.address().port;

    const sockets = new Set<net.Socket>();
    const tcp = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      let pending = Buffer.alloc(0);
      socket.on('data', async (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 2 && pending.length >= 2 + pending.readUInt16BE(0)) {
          const msg = pending.subarray(2, 2 + pending.readUInt16BE(0));
          pending = pending.subarray(2 + msg.length);
          const q = parseQuestion(Buffer.from(msg), 'tcp');
          queries.push(q);
          const reply = await handler(q);
          if (reply.closeTcp) {
            socket.destroy();
            return;
          }
          if (reply.drop) continue;
          const body = buildReply(q, reply);
          const framed = Buffer.concat([u16(body.length), body]);
          if (reply.before) socket.write(Buffer.concat([u16(reply.before.length), reply.before]));
          if (reply.splitTcp) {
            // First the length prefix and part of the message, then the rest
            socket.write(framed.subarray(0, 5));
            setTimeout(() => socket.write(framed.subarray(5)), 10);
          } else {
            socket.write(framed);
          }
        }
      });
    });

    if (!(await listenTcp(tcp, port, host))) {
      udp.close();
      spoofer.close();
      continue;
    }

    let closed = false;
    udp.on('message', async (msg, rinfo) => {
      const q = parseQuestion(msg, 'udp');
      queries.push(q);
      const reply = await handler(q);
      if (reply.drop || closed) return;
      if (reply.before) udp.send(reply.before, rinfo.port, rinfo.address);
      if (reply.spoofFirst)
        spoofer.send(buildReply(q, reply.spoofFirst), rinfo.port, rinfo.address);
      const body = buildReply(q, reply);
      setTimeout(
        () => {
          // The server may have been closed meanwhile
          if (!closed) udp.send(body, rinfo.port, rinfo.address);
        },
        reply.spoofFirst || reply.before ? 20 : 0
      );
    });

    return {
      host,
      port,
      server: family === 'udp6' ? `[${host}]:${port}` : `${host}:${port}`,
      queries,
      close: async () => {
        closed = true;
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => tcp.close(() => resolve()));
        await new Promise<void>((resolve) => udp.close(() => resolve()));
        await new Promise<void>((resolve) => spoofer.close(() => resolve()));
      },
    };
  }
  throw new Error('Could not bind UDP and TCP on the same port');
}

/** Find a TCP/UDP port with nothing listening on it. */
export async function unusedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
