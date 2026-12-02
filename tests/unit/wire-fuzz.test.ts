/**
 * Bounded property tests: random and mutated DNS messages must decode or be
 * rejected with a clean error. Never a hang, a non-Error throw, a TypeError
 * (a read of a missing byte), or a result that depends on bytes outside the
 * message. Seeded, fixed iteration counts.
 */

import { describe, it, expect } from 'vitest';
import { Buffer } from 'node:buffer';
import { decodeResponse } from '../../src/core/wire.js';
import { parseRecords } from '../../src/core/parser.js';
import type { RecordType } from '../../src/types.js';
import { buildReply, parseQuestion, rd, T, u16, type Answer } from '../helpers/dns-message.js';

const TYPES: RecordType[] = ['A', 'AAAA', 'MX', 'TXT', 'CNAME', 'NS', 'SRV', 'PTR', 'SOA', 'CAA'];

/** mulberry32: small seeded PRNG. */
function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n) };
}

/** Valid responses covering every parsed type, with and without compression. */
function corpus(): Buffer[] {
  const query = (name: string, type: number) =>
    parseQuestion(
      Buffer.concat([
        Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
        rd.name(name),
        u16(type),
        u16(1),
      ]),
      'udp'
    );
  const answers: [number, Answer[]][] = [
    [
      T.A,
      [
        { type: T.A, rdata: rd.a('192.0.2.1') },
        { type: T.A, rdata: rd.a('192.0.2.2') },
      ],
    ],
    [T.AAAA, [{ type: T.AAAA, rdata: rd.aaaa('20010db8000000000000000000000001') }]],
    [
      T.MX,
      [
        { type: T.MX, rdata: Buffer.concat([u16(10), rd.pointerToQuestion()]) },
        { type: T.MX, rdata: rd.mx(20, 'mx.example.com') },
      ],
    ],
    [T.TXT, [{ type: T.TXT, rdata: rd.txt('v=spf1 -all', 'x'.repeat(40)) }]],
    [
      T.CNAME,
      [
        { type: T.CNAME, rdata: rd.name('alias.example.com') },
        { type: T.A, name: 'alias.example.com', rdata: rd.a('192.0.2.3') },
      ],
    ],
    [T.NS, [{ type: T.NS, rdata: rd.name('ns1.example.com') }]],
    [T.SRV, [{ type: T.SRV, rdata: rd.srv(1, 2, 5060, 'sip.example.com') }]],
    [T.PTR, [{ type: T.PTR, rdata: rd.pointerToQuestion() }]],
    [T.SOA, [{ type: T.SOA, rdata: rd.soa('ns.example.com', 'host.example.com', 1, 2, 3, 4, 5) }]],
    [T.CAA, [{ type: T.CAA, rdata: rd.caa(128, 'issue', 'ca.example') }]],
  ];
  return answers.map(([type, list]) => buildReply(query('example.com', type), { answers: list }));
}

function mutate(base: Buffer, r: ReturnType<typeof prng>): Buffer {
  const m = Buffer.from(base);
  switch (r.int(6)) {
    case 0: // flip random bytes
      for (let i = 0, n = 1 + r.int(4); i < n; i++) m[r.int(m.length)] = r.int(256);
      return m;
    case 1: // truncate
      return m.subarray(0, r.int(m.length));
    case 2: // inflate a section count
      m.writeUInt16BE(r.next() < 0.5 ? 0xffff : r.int(64), 4 + 2 * r.int(4));
      return m;
    case 3: // inject a compression pointer anywhere
      {
        const at = 12 + r.int(Math.max(1, m.length - 13));
        m[at] = 0xc0 | r.int(0x40);
        if (at + 1 < m.length) m[at + 1] = r.int(256);
      }
      return m;
    case 4: // corrupt an rdlength or label length
      m[12 + r.int(Math.max(1, m.length - 12))] = r.int(2) ? 0xff : r.int(0x40);
      return m;
    default: // append garbage
      return Buffer.concat([m, Buffer.from(Array.from({ length: r.int(64) }, () => r.int(256)))]);
  }
}

/** Decode + parse every type; a stable description of the outcome. */
function outcome(msg: Buffer): string {
  try {
    const decoded = decodeResponse(msg);
    const parsed = TYPES.map((type) => {
      try {
        const records = parseRecords(msg, decoded, type);
        for (const record of records) checkValue(record);
        return records;
      } catch (error) {
        return `error: ${checkError(error)}`;
      }
    });
    const sections = [decoded.answers, decoded.authorities, decoded.additionals].map((s) =>
      s.map((rr) => {
        expect(rr.name.length).toBeLessThanOrEqual(253);
        return [rr.name, rr.type, rr.class_, rr.ttl, Buffer.from(rr.rdata).toString('hex')];
      })
    );
    return JSON.stringify([decoded.id, decoded.flags, decoded.questions, sections, parsed]);
  } catch (error) {
    return `error: ${checkError(error)}`;
  }
}

function checkError(error: unknown): string {
  expect(error).toBeInstanceOf(Error);
  // A TypeError would mean code read a byte that is not there (undefined)
  expect(error).not.toBeInstanceOf(TypeError);
  return (error as Error).message;
}

function checkValue(value: unknown): void {
  if (typeof value === 'number') expect(Number.isInteger(value) && value >= 0).toBe(true);
  else if (typeof value === 'string') expect(value).not.toMatch(/undefined|NaN/);
  else for (const v of Object.values(value as object)) checkValue(v);
}

/** The same bytes as a view into a larger buffer with random bytes around them. */
function embedded(msg: Buffer, r: ReturnType<typeof prng>): Buffer {
  const before = 1 + r.int(32);
  const backing = Buffer.from(Array.from({ length: before + msg.length + 32 }, () => r.int(256)));
  msg.copy(backing, before);
  return backing.subarray(before, before + msg.length);
}

describe('wire decoding properties (seeded)', () => {
  it('mutated valid responses decode or fail cleanly, using only their own bytes', () => {
    const r = prng(0xd15ea5e);
    const bases = corpus();
    for (const base of bases) expect(outcome(base)).not.toMatch(/^error/);
    for (let i = 0; i < 3000; i++) {
      const msg = mutate(bases[i % bases.length]!, r);
      expect(outcome(embedded(msg, r))).toBe(outcome(Buffer.from(msg)));
    }
  });

  it('random bytes decode or fail cleanly', () => {
    const r = prng(42);
    for (let i = 0; i < 2000; i++) {
      const msg = Buffer.from(Array.from({ length: r.int(300) }, () => r.int(256)));
      // Mostly answers with a plausible header so decoding gets past it
      if (msg.length >= 12 && r.next() < 0.7) msg.writeUInt16BE(r.int(4), 4);
      expect(outcome(embedded(msg, r))).toBe(outcome(Buffer.from(msg)));
    }
  });
});
