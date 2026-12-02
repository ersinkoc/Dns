/**
 * Minimal, independent DNS message encoder/decoder for the fake servers, so
 * the library's own wire code is exercised against bytes it did not produce.
 * Uses `Buffer` from `node:buffer` (not the global) so it keeps working in
 * tests that remove the global `Buffer`.
 */

import { Buffer } from 'node:buffer';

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

export const u16 = (n: number) => {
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
  mx: (preference: number, exchange: string) =>
    Buffer.concat([u16(preference), wireName(exchange)]),
  txt: (...strings: string[]) =>
    Buffer.concat(strings.flatMap((s) => [Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)])),
  srv: (priority: number, weight: number, port: number, target: string) =>
    Buffer.concat([u16(priority), u16(weight), u16(port), wireName(target)]),
  soa: (
    ns: string,
    mbox: string,
    serial: number,
    refresh: number,
    retry: number,
    expire: number,
    min: number
  ) =>
    Buffer.concat([
      wireName(ns),
      wireName(mbox),
      u32(serial),
      u32(refresh),
      u32(retry),
      u32(expire),
      u32(min),
    ]),
  caa: (flags: number, tag: string, value: string) =>
    Buffer.concat([
      Buffer.from([flags, tag.length]),
      Buffer.from(tag, 'ascii'),
      Buffer.from(value),
    ]),
};

/** Record type numbers. */
export const T = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  CAA: 257,
};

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

  const header = Buffer.concat([
    u16(reply.id ?? q.id),
    u16(flags),
    u16(1),
    u16(answers.length),
    u16(0),
    u16(0),
  ]);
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
    ])
  );
  return Buffer.concat([header, question, ...records]);
}
