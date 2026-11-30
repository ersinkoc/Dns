/**
 * Local fake DNS server (UDP + TCP on the same port, plus DoH over HTTP) for
 * tests. Responses are built here with an independent minimal encoder so the
 * library's own wire code is exercised against bytes it did not produce.
 */

import dgram from 'node:dgram';
import net from 'node:net';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type Transport = 'udp' | 'tcp' | 'doh';

export interface Question {
  id: number;
  flags: number;
  name: string;
  type: number;
  /** Raw query message */
  raw: Buffer;
  transport: Transport;
}

export interface Answer {
  /** Owner name; defaults to a compression pointer to the question name */
  name?: string;
  type: number;
  ttl?: number;
  rdata: Buffer;
}

export interface Reply {
  rcode?: number;
  answers?: Answer[];
  /** Set the TC (truncated) flag */
  tc?: boolean;
  /** Set the AD (authenticated data) flag */
  ad?: boolean;
  /** Override the response ID */
  id?: number;
  /** Do not answer at all */
  drop?: boolean;
  /** Send these bytes verbatim instead of building a response */
  raw?: Buffer;
  /** UDP only: first send a forged copy of the response from another port */
  spoofFirst?: Reply;
  /** UDP only: send this (non-matching) message first */
  before?: Buffer;
  /** TCP only: split the framed response into two writes */
  splitTcp?: boolean;
  /** TCP only: close the connection without answering */
  closeTcp?: boolean;
}

export type Handler = (q: Question) => Reply | Promise<Reply>;

/** Encode a domain name without compression. */
export function wireName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.split('.').filter(Boolean)) {
    const bytes = Buffer.from(label, 'latin1');
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};

/** RDATA builders. */
export const rd = {
  a: (ip: string) => Buffer.from(ip.split('.').map(Number)),
  aaaa: (hex32: string) => Buffer.from(hex32, 'hex'),
  name: (n: string) => wireName(n),
  /** A compression pointer to the question name (offset 12) */
  pointerToQuestion: () => Buffer.from([0xc0, 0x0c]),
  mx: (preference: number, exchange: string) => Buffer.concat([u16(preference), wireName(exchange)]),
  txt: (...strings: string[]) =>
    Buffer.concat(strings.flatMap((s) => [Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)])),
  srv: (priority: number, weight: number, port: number, target: string) =>
    Buffer.concat([u16(priority), u16(weight), u16(port), wireName(target)]),
  soa: (ns: string, mbox: string, serial: number, refresh: number, retry: number, expire: number, min: number) =>
    Buffer.concat([wireName(ns), wireName(mbox), u32(serial), u32(refresh), u32(retry), u32(expire), u32(min)]),
  caa: (flags: number, tag: string, value: string) =>
    Buffer.concat([Buffer.from([flags, tag.length]), Buffer.from(tag, 'ascii'), Buffer.from(value)]),
};

/** Record type numbers. */
export const T = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, CAA: 257 };

/** Parse the question of an (uncompressed) query. */
export function parseQuestion(raw: Buffer, transport: Transport): Question {
  const labels: string[] = [];
  let offset = 12;
  while (raw[offset]! !== 0) {
    const len = raw[offset]!;
    labels.push(raw.toString('latin1', offset + 1, offset + 1 + len));
    offset += 1 + len;
  }
  offset++;
  return {
    id: raw.readUInt16BE(0),
    flags: raw.readUInt16BE(2),
    name: labels.join('.'),
    type: raw.readUInt16BE(offset),
    raw,
    transport,
  };
}

/** Build a response to `q`. */
export function buildReply(q: Question, reply: Reply): Buffer {
  if (reply.raw) return reply.raw;
  const answers = reply.answers ?? [];
  let flags = 0x8000 | 0x0100 | 0x0080; // QR, RD, RA
  if (reply.tc) flags |= 0x0200;
  if (reply.ad) flags |= 0x0020;
  flags |= (reply.rcode ?? 0) & 0x0f;

  const header = Buffer.concat([u16(reply.id ?? q.id), u16(flags), u16(1), u16(answers.length), u16(0), u16(0)]);
  // Echo the question exactly as sent
  const question = q.raw.subarray(12);
  const records = answers.map((a) =>
    Buffer.concat([
      a.name === undefined ? Buffer.from([0xc0, 0x0c]) : wireName(a.name),
      u16(a.type),
      u16(1),
      u32(a.ttl ?? 300),
      u16(a.rdata.length),
      a.rdata,
    ]),
  );
  return Buffer.concat([header, question, ...records]);
}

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
    const port = (udp.address() as AddressInfo).port;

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

    udp.on('message', async (msg, rinfo) => {
      const q = parseQuestion(msg, 'udp');
      queries.push(q);
      const reply = await handler(q);
      if (reply.drop) return;
      if (reply.before) udp.send(reply.before, rinfo.port, rinfo.address);
      if (reply.spoofFirst) spoofer.send(buildReply(q, reply.spoofFirst), rinfo.port, rinfo.address);
      const body = buildReply(q, reply);
      setTimeout(() => udp.send(body, rinfo.port, rinfo.address), reply.spoofFirst || reply.before ? 20 : 0);
    });

    return {
      host,
      port,
      server: family === 'udp6' ? `[${host}]:${port}` : `${host}:${port}`,
      queries,
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => tcp.close(() => resolve()));
        await new Promise<void>((resolve) => udp.close(() => resolve()));
        await new Promise<void>((resolve) => spoofer.close(() => resolve()));
      },
    };
  }
  throw new Error('Could not bind UDP and TCP on the same port');
}

export interface FakeDoh {
  url: string;
  requests: { method: string; contentType: string | undefined; accept: string | undefined }[];
  close(): Promise<void>;
}

/** Start a DNS-over-HTTPS endpoint (plain HTTP on loopback). */
export async function startFakeDoh(
  handler: Handler,
  options: { status?: number; mangle?: (body: Buffer) => Buffer; hang?: boolean } = {},
): Promise<FakeDoh> {
  const requests: FakeDoh['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      requests.push({
        method: req.method ?? '',
        contentType: req.headers['content-type'],
        accept: req.headers.accept,
      });
      if (options.hang) return;
      if (options.status && options.status !== 200) {
        res.writeHead(options.status, 'Bad Gateway');
        res.end();
        return;
      }
      const q = parseQuestion(Buffer.concat(chunks), 'doh');
      const body = buildReply(q, await handler(q));
      res.writeHead(200, { 'content-type': 'application/dns-message' });
      res.end(options.mangle ? options.mangle(body) : body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/dns-query`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Find a TCP/UDP port with nothing listening on it. */
export async function unusedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}
