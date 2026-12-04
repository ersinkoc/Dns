/**
 * Resolver end-to-end tests against a local fake DNS server (real UDP/TCP/HTTP
 * sockets on loopback, no Internet access needed).
 *
 * Regressions covered here: before 1.1.0 the resolver never parsed responses
 * (always `records: []`), sent malformed queries (no root label, 2-byte
 * QTYPE/QCLASS), used a different ID on the wire than the one it waited for
 * (every query hung forever), ignored `retries`, `type: 'tcp' | 'doh'`,
 * `cache.enabled` and IPv6 servers, and reported hard-coded 'example.com A'
 * in timeout/network errors.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import { createResolver, type DnsResolver } from '../../src/core/resolver.js';
import { DnsError, PluginError } from '../../src/errors.js';
import { DnsErrorCode } from '../../src/types.js';
import {
  cachePlugin,
  metricsPlugin,
  getMetrics,
  addResolver,
  removeResolver,
  getResolvers,
} from '../../src/plugins/index.js';
import {
  startFakeDns,
  startFakeDoh,
  unusedPort,
  rd,
  T,
  type FakeDns,
  type FakeDoh,
  type Handler,
  type Question,
  type Reply,
} from '../helpers/fake-dns-server.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

async function dnsServer(handler: Handler, host?: string): Promise<FakeDns> {
  const s = await startFakeDns(handler, host);
  cleanups.push(s.close);
  return s;
}

async function dohServer(
  handler: Handler,
  options?: Parameters<typeof startFakeDoh>[1]
): Promise<FakeDoh> {
  const s = await startFakeDoh(handler, options);
  cleanups.push(s.close);
  return s;
}

function resolverFor(
  servers: string[],
  options: ConstructorParameters<typeof DnsResolver>[0] = {}
): DnsResolver {
  const r = createResolver({ servers, timeout: 1000, retries: 0, retryDelay: 1, ...options });
  cleanups.push(() => r.destroy());
  return r;
}

async function rejection(p: Promise<unknown>): Promise<DnsError> {
  try {
    await p;
  } catch (error) {
    return error as DnsError;
  }
  throw new Error('expected promise to reject');
}

// Synchronous (a Handler may also return a Promise) so that tests can spread its reply
const answersFor = (q: Question): Reply => {
  switch (q.type) {
    case T.A:
      return {
        answers: [
          { type: T.A, ttl: 120, rdata: rd.a('192.0.2.1') },
          { type: T.A, ttl: 60, rdata: rd.a('192.0.2.2') },
        ],
      };
    case T.AAAA:
      return {
        answers: [
          { type: T.AAAA, rdata: rd.aaaa('20010db8000000000000000000000001') },
          { type: T.AAAA, rdata: rd.aaaa('00000000000000000000000000000001') },
          { type: T.AAAA, rdata: rd.aaaa('20010db8000000000000000000000000') },
        ],
      };
    case T.MX:
      return { answers: [{ type: T.MX, rdata: rd.mx(10, 'mail.example.com') }] };
    case T.TXT:
      return {
        answers: [
          { type: T.TXT, rdata: rd.txt('v=spf1 ', 'include:_spf.example.com ~all') },
          { type: T.TXT, rdata: rd.txt('hello') },
        ],
      };
    case T.CNAME:
      return { answers: [{ type: T.CNAME, rdata: rd.name('target.example.net') }] };
    case T.NS:
      return {
        answers: [
          { type: T.NS, rdata: rd.name('ns1.example.com') },
          { type: T.NS, rdata: rd.pointerToQuestion() },
        ],
      };
    case T.SOA:
      return {
        answers: [
          {
            type: T.SOA,
            rdata: rd.soa(
              'ns1.example.com',
              'hostmaster.example.com',
              2024010101,
              7200,
              3600,
              1209600,
              300
            ),
          },
        ],
      };
    case T.SRV:
      return {
        answers: [
          { type: T.SRV, rdata: rd.srv(20, 5, 5061, 'b.example.com') },
          { type: T.SRV, rdata: rd.srv(10, 1, 5060, 'a.example.com') },
          { type: T.SRV, rdata: rd.srv(10, 9, 5060, 'c.example.com') },
        ],
      };
    case T.CAA:
      return {
        answers: [
          { type: T.CAA, rdata: rd.caa(0, 'issue', 'letsencrypt.org') },
          { type: T.CAA, rdata: rd.caa(128, 'iodef', 'mailto:sec@example.com') },
        ],
      };
    case T.PTR:
      return { answers: [{ type: T.PTR, rdata: rd.name('host.example.com') }] };
    default:
      return { rcode: 4 };
  }
};

describe('resolver over UDP: record types', () => {
  it('sends a well-formed query (root label, 16-bit QTYPE and QCLASS, random ID)', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    await r.resolve('example.com', 'CAA');

    const raw = s.queries[0]!.raw;
    // header(12) + 7example 3com 0 (13) + QTYPE(2) + QCLASS(2)
    expect(raw.length).toBe(12 + 13 + 4);
    expect(raw.subarray(12).toString('hex')).toBe('076578616d706c6503636f6d00' + '0101' + '0001');
    expect(s.queries[0]!.flags & 0x0100).toBe(0x0100); // RD
  });

  it('resolves A records with the minimum TTL and the server used', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    const res = await r.resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1', '192.0.2.2']);
    expect(res.ttl).toBe(60);
    expect(res.cached).toBe(false);
    expect(res.resolver).toBe(s.server);
    expect(res.duration).toBeGreaterThanOrEqual(0);
    expect(res.dnssecValid).toBeUndefined();
  });

  it('formats AAAA records in RFC 5952 form', async () => {
    const s = await dnsServer(answersFor);
    const res = await resolverFor([s.server]).resolve('example.com', 'AAAA');
    expect(res.records).toEqual(['2001:db8::1', '::1', '2001:db8::']);
  });

  it('resolves MX, NS, CNAME, PTR and SOA records (including compressed names)', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    expect((await r.resolve('example.com', 'MX')).records).toEqual([
      { priority: 10, exchange: 'mail.example.com' },
    ]);
    expect((await r.resolve('example.com', 'NS')).records).toEqual([
      'ns1.example.com',
      'example.com',
    ]);
    expect((await r.resolve('www.example.com', 'CNAME')).records).toEqual(['target.example.net']);
    expect((await r.resolve('1.2.0.192.in-addr.arpa', 'PTR')).records).toEqual([
      'host.example.com',
    ]);
    expect((await r.resolve('example.com', 'SOA')).records).toEqual([
      {
        nsname: 'ns1.example.com',
        hostmaster: 'hostmaster.example.com',
        serial: 2024010101,
        refresh: 7200,
        retry: 3600,
        expire: 1209600,
        minttl: 300,
      },
    ]);
  });

  it('joins multi-string TXT records into one value', async () => {
    const s = await dnsServer(answersFor);
    const res = await resolverFor([s.server]).resolve('example.com', 'TXT');
    expect(res.records).toEqual(['v=spf1 include:_spf.example.com ~all', 'hello']);
  });

  it('parses CAA records in RFC 8659 format', async () => {
    const s = await dnsServer(answersFor);
    const res = await resolverFor([s.server]).resolve('example.com', 'CAA');
    expect(res.records).toEqual([
      { critical: false, tag: 'issue', value: 'letsencrypt.org' },
      { critical: true, tag: 'iodef', value: 'mailto:sec@example.com' },
    ]);
  });

  it('resolves SRV names with underscores and sorts them when sortSrv is set', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    const unsorted = await r.resolve('_sip._tcp.example.com', 'SRV');
    expect(unsorted.records.map((x) => x.target)).toEqual([
      'b.example.com',
      'a.example.com',
      'c.example.com',
    ]);
    const sorted = await r.resolve('_sip._tcp.example.com', 'SRV', { sortSrv: true });
    expect(sorted.records.map((x) => x.target)).toEqual([
      'c.example.com',
      'a.example.com',
      'b.example.com',
    ]);
    expect(s.queries[0]!.name).toBe('_sip._tcp.example.com');
  });

  it('returns an empty list for NODATA answers', async () => {
    const s = await dnsServer(() => ({ answers: [] }));
    const res = await resolverFor([s.server]).resolve('example.com', 'A');
    expect(res.records).toEqual([]);
    expect(res.ttl).toBe(0);
  });

  it('only returns answers of the requested type (CNAME chain)', async () => {
    const s = await dnsServer(() => ({
      answers: [
        { type: T.CNAME, ttl: 30, rdata: rd.name('real.example.com') },
        { name: 'real.example.com', type: T.A, ttl: 300, rdata: rd.a('192.0.2.7') },
      ],
    }));
    const res = await resolverFor([s.server]).resolve('www.example.com', 'A');
    expect(res.records).toEqual(['192.0.2.7']);
    expect(res.ttl).toBe(30);
  });
});

describe('resolver input handling', () => {
  it('accepts a trailing dot, upper case and surrounding whitespace', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    await r.resolve(' Example.COM. ', 'A');
    expect(s.queries[0]!.name).toBe('example.com');
  });

  it('converts internationalized names to punycode', async () => {
    const s = await dnsServer(answersFor);
    await resolverFor([s.server]).resolve('münchen.de', 'A');
    expect(s.queries[0]!.name).toBe('xn--mnchen-3ya.de');
  });

  it('rejects invalid names without sending a query', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    for (const bad of [
      '',
      '.',
      'a..b',
      '-a.com',
      'a b.com',
      `${'a'.repeat(64)}.com`,
      `${'a.'.repeat(127)}com`,
    ]) {
      const err = await rejection(r.resolve(bad, 'A'));
      expect(err).toBeInstanceOf(DnsError);
      expect(err.code).toBe(DnsErrorCode.INVALID_QUERY);
    }
    const nonString = await rejection(r.resolve(42 as unknown as string, 'A'));
    expect(nonString.code).toBe(DnsErrorCode.INVALID_QUERY);
    expect(s.queries).toHaveLength(0);
  });

  it('rejects unsupported record types with INVALID_QUERY', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    for (const bad of ['ANY', 'toString', 1]) {
      const err = await rejection(r.resolve('example.com', bad as never));
      expect(err.code).toBe(DnsErrorCode.INVALID_QUERY);
    }
    expect(s.queries).toHaveLength(0);
  });
});

describe('resolver error mapping', () => {
  it('maps NXDOMAIN without retrying', async () => {
    const s = await dnsServer(() => ({ rcode: 3 }));
    const r = resolverFor([s.server], { retries: 3 });
    const err = await rejection(r.resolve('missing.example.com', 'A'));
    expect(err).toBeInstanceOf(DnsError);
    expect(err.code).toBe(DnsErrorCode.NXDOMAIN);
    expect(err.domain).toBe('missing.example.com');
    expect(s.queries).toHaveLength(1);
    expect(r.getStats()).toMatchObject({ totalQueries: 1, failedQueries: 1, successfulQueries: 0 });
  });

  it('maps SERVFAIL and other RCODEs', async () => {
    const codes = [2, 5, 1, 4, 9];
    const s = await dnsServer(() => ({ rcode: codes.shift() }));
    const r = resolverFor([s.server]);
    expect((await rejection(r.resolve('example.com', 'A'))).code).toBe(DnsErrorCode.SERVFAIL);
    const refused = await rejection(r.resolve('example.com', 'A'));
    expect(refused.code).toBe(DnsErrorCode.UNKNOWN);
    expect(refused.message).toContain('REFUSED');
    expect((await rejection(r.resolve('example.com', 'A'))).message).toContain('FORMERR');
    expect((await rejection(r.resolve('example.com', 'A'))).message).toContain('NOTIMP');
    expect((await rejection(r.resolve('example.com', 'A'))).message).toContain('RCODE 9');
  });

  it('reports malformed responses as UNKNOWN with the cause attached', async () => {
    const s = await dnsServer(() => ({ answers: [{ type: T.A, rdata: Buffer.alloc(0) }] }));
    const err = await rejection(resolverFor([s.server]).resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.UNKNOWN);
    expect(err.message).toContain('Malformed DNS response');
    expect(err.cause).toBeInstanceOf(Error);
  });

  it('rejects record data that is shorter than its contents', async () => {
    // The next record must not be read as the rest of a truncated one
    const next = { type: T.A, rdata: rd.a('192.0.2.1') };
    const s = await dnsServer((q) => {
      const soa = rd.soa('ns.example', 'host.example', 1, 2, 3, 4, 5);
      if (q.type === T.MX) return { answers: [{ type: T.MX, rdata: Buffer.from([0, 10]) }, next] };
      if (q.type === T.SOA)
        return { answers: [{ type: T.SOA, rdata: soa.subarray(0, -8) }, next, next] };
      return { answers: [{ type: T.CNAME, rdata: Buffer.alloc(0) }, next] };
    });
    const r = resolverFor([s.server]);
    for (const type of ['MX', 'SOA', 'CNAME'] as const) {
      const err = await rejection(r.resolve('example.com', type));
      expect(err.code).toBe(DnsErrorCode.UNKNOWN);
      expect(err.message).toContain('Malformed DNS response');
    }
  });

  it('times out with the real domain and type, and clears its timer', async () => {
    const s = await dnsServer(() => ({ drop: true }));
    const r = resolverFor([s.server], { timeout: 80 });
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const err = await rejection(r.resolve('slow.example.org', 'MX'));
    expect(err.code).toBe(DnsErrorCode.TIMEOUT);
    expect(err.domain).toBe('slow.example.org');
    expect(err.recordType).toBe('MX');
    expect(err.message).toBe('Query timed out after 80ms: slow.example.org MX');
    expect(clearSpy).toHaveBeenCalled();
  });

  it('honours a per-query timeout', async () => {
    const s = await dnsServer(() => ({ drop: true }));
    const r = resolverFor([s.server], { timeout: 5000 });
    const started = Date.now();
    const err = await rejection(r.resolve('example.com', 'A', { timeout: 50 }));
    expect(err.code).toBe(DnsErrorCode.TIMEOUT);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reports network errors with the real domain', async () => {
    const r = resolverFor(['no-such-host.invalid']);
    const err = await rejection(r.resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.domain).toBe('example.com');
  });

  it('fails cleanly when no server is configured', async () => {
    const err = await rejection(resolverFor([]).resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.message).toContain('Invalid DNS server');
  });

  it('emits one error event per failed lookup (regression: record-parser emitted a second one)', async () => {
    const answers: Handler[] = [
      () => ({ rcode: 3 }), // NXDOMAIN
      () => ({ rcode: 2 }), // SERVFAIL, retried
      () => ({ answers: [{ type: T.A, rdata: Buffer.alloc(0) }] }), // malformed, retried
    ];
    for (const handler of answers) {
      const s = await dnsServer(handler);
      const r = resolverFor([s.server], { retries: 2 });
      r.kernel.use(metricsPlugin);
      const seen: unknown[] = [];
      r.kernel.on('error', (e) => {
        seen.push(e);
      });
      const err = await rejection(r.resolve('example.com', 'A'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(seen).toEqual([err]);
      expect(getMetrics(r.kernel, 'errors-total')).toHaveLength(1);
    }
  });
});

describe('resolver response matching (anti-spoofing)', () => {
  it('ignores datagrams with a different ID and keeps waiting', async () => {
    const s = await dnsServer((q) => {
      const wrong = Buffer.from(q.raw);
      wrong.writeUInt16BE((q.id + 1) & 0xffff, 0);
      wrong.writeUInt16BE(0x8180, 2);
      return { ...answersFor(q), before: wrong };
    });
    const res = await resolverFor([s.server]).resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1', '192.0.2.2']);
  });

  it('ignores responses that are not answers or are for another question', async () => {
    const s = await dnsServer((q) => {
      const notAResponse = Buffer.from(q.raw); // QR bit clear
      return { ...answersFor(q), before: notAResponse };
    });
    const res = await resolverFor([s.server]).resolve('example.com', 'A');
    expect(res.records).toHaveLength(2);

    const other = await dnsServer((q) => {
      const otherQuestion = Buffer.from(q.raw);
      otherQuestion.writeUInt16BE(0x8180, 2);
      otherQuestion[13] = 'z'.charCodeAt(0); // change the first letter of the name
      return { ...answersFor(q), before: otherQuestion };
    });
    expect((await resolverFor([other.server]).resolve('example.com', 'A')).records).toHaveLength(2);

    const short = await dnsServer((q) => ({ ...answersFor(q), before: Buffer.from([1, 2, 3]) }));
    expect((await resolverFor([short.server]).resolve('example.com', 'A')).records).toHaveLength(2);
  });

  it('ignores a forged answer sent from another source port', async () => {
    const s = await dnsServer((q) => ({
      ...answersFor(q),
      spoofFirst: { answers: [{ type: T.A, rdata: rd.a('6.6.6.6') }] },
    }));
    const res = await resolverFor([s.server]).resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1', '192.0.2.2']);
  });

  it('accepts error responses without a question section', async () => {
    const s = await dnsServer((q) => {
      const header = Buffer.alloc(12);
      header.writeUInt16BE(q.id, 0);
      header.writeUInt16BE(0x8000 | 5, 2); // REFUSED, QDCOUNT 0
      return { raw: header };
    });
    const err = await rejection(resolverFor([s.server]).resolve('example.com', 'A'));
    expect(err.message).toContain('REFUSED');
  });

  it('does not accept a question-less NOERROR response', async () => {
    const s = await dnsServer((q) => {
      const header = Buffer.alloc(12);
      header.writeUInt16BE(q.id, 0);
      header.writeUInt16BE(0x8000, 2);
      return { raw: header };
    });
    const err = await rejection(
      resolverFor([s.server], { timeout: 100 }).resolve('example.com', 'A')
    );
    expect(err.code).toBe(DnsErrorCode.TIMEOUT);
  });

  it('uses unpredictable query IDs', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    for (let i = 0; i < 8; i++) await r.resolve('example.com', 'A');
    const ids = new Set(s.queries.map((q) => q.id));
    expect(ids.size).toBeGreaterThan(4);
  });
});

describe('resolver transports', () => {
  it('retries a truncated UDP answer over TCP', async () => {
    const s = await dnsServer((q) =>
      q.transport === 'udp'
        ? { tc: true }
        : { answers: [{ type: T.TXT, rdata: rd.txt('x'.repeat(200), 'y'.repeat(200)) }] }
    );
    const res = await resolverFor([s.server]).resolve('example.com', 'TXT');
    expect(res.records).toEqual(['x'.repeat(200) + 'y'.repeat(200)]);
    expect(s.queries.map((q) => q.transport)).toEqual(['udp', 'tcp']);
  });

  it('gives the TCP retry of a truncated answer only the time that is left', async () => {
    // Only Date is faked: the UDP leg "takes" 4990 of the 5000 ms
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const s = await dnsServer((q) => {
        if (q.transport === 'tcp') return { drop: true };
        vi.setSystemTime(Date.now() + 4990);
        return { tc: true };
      });
      const r = resolverFor([s.server], { timeout: 5000 });
      expect((await rejection(r.resolve('example.com', 'A'))).code).toBe(DnsErrorCode.TIMEOUT);
      // Health probes (their own timeout, no budget) are bounded the same way
      const [probe] = await r.healthCheck({ timeout: 5000 });
      expect(probe!.error?.code).toBe(DnsErrorCode.TIMEOUT);
      expect(s.queries.map((q) => q.transport)).toEqual(['udp', 'tcp', 'udp', 'tcp']);
    } finally {
      vi.useRealTimers();
    }
  }, 2000);

  it('caps the retry delay at 30 s', async () => {
    const s = await dnsServer(() => ({ rcode: 2 }));
    const r = resolverFor([s.server], { retries: 1, retryDelay: 3e9, retryBackoff: 'constant' });
    const delays: number[] = [];
    r.kernel.on('retry', (e) => void delays.push((e as { delay: number }).delay));
    const pending = rejection(r.resolve('example.com', 'A'));
    await vi.waitFor(() => expect(delays).toHaveLength(1));
    // 3e9 ms is beyond setTimeout's limit and used to fire after 1 ms
    expect(delays).toEqual([30_000]);
    expect(s.queries).toHaveLength(1);
    await r.destroy();
    expect((await pending).code).toBe(DnsErrorCode.DESTROYED);
  });

  it("uses TCP when type is 'tcp' (including split frames and unrelated messages)", async () => {
    const s = await dnsServer((q) => {
      const unrelated = Buffer.from(q.raw);
      unrelated.writeUInt16BE((q.id + 7) & 0xffff, 0);
      unrelated.writeUInt16BE(0x8180, 2);
      return { ...answersFor(q), splitTcp: true, before: unrelated };
    });
    const res = await resolverFor([s.server], { type: 'tcp' }).resolve('example.com', 'MX');
    expect(res.records).toEqual([{ priority: 10, exchange: 'mail.example.com' }]);
    expect(s.queries.every((q) => q.transport === 'tcp')).toBe(true);
  });

  it('reports TCP connection errors, early close and timeouts', async () => {
    const port = await unusedPort();
    const refused = await rejection(
      resolverFor([`127.0.0.1:${port}`], { type: 'tcp' }).resolve('example.com', 'A')
    );
    expect(refused.code).toBe(DnsErrorCode.NETWORK_ERROR);

    const closing = await dnsServer(() => ({ closeTcp: true }));
    const closed = await rejection(
      resolverFor([closing.server], { type: 'tcp' }).resolve('example.com', 'A')
    );
    expect(closed.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(closed.message).toContain('Connection closed');

    const silent = await dnsServer(() => ({ drop: true }));
    const timedOut = await rejection(
      resolverFor([silent.server], { type: 'tcp', timeout: 100 }).resolve('example.com', 'A')
    );
    expect(timedOut.code).toBe(DnsErrorCode.TIMEOUT);
  });

  it("uses DNS-over-HTTPS when type is 'doh'", async () => {
    const doh = await dohServer(answersFor);
    const r = createResolver({ type: 'doh', server: doh.url, retries: 0 });
    cleanups.push(() => r.destroy());
    const res = await r.resolve('example.com', 'AAAA');
    expect(res.records).toEqual(['2001:db8::1', '::1', '2001:db8::']);
    expect(res.resolver).toBe(doh.url);
    expect(doh.requests[0]).toEqual({
      method: 'POST',
      contentType: 'application/dns-message',
      accept: 'application/dns-message',
    });
  });

  it('defaults the DoH endpoint to Cloudflare', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    const r = createResolver({ type: 'doh', retries: 0 });
    cleanups.push(() => r.destroy());
    const err = await rejection(r.resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.cause?.message).toBe('fetch failed');
    expect(fetchSpy.mock.calls[0]![0]).toBe('https://1.1.1.1/dns-query');
  });

  it('maps DoH HTTP errors, mismatched bodies, timeouts and non-Error failures', async () => {
    const bad = await dohServer(answersFor, { status: 502 });
    const r1 = createResolver({ type: 'doh', server: bad.url, retries: 0 });
    const httpErr = await rejection(r1.resolve('example.com', 'A'));
    expect(httpErr.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(httpErr.message).toContain('502');

    const mangled = await dohServer(answersFor, {
      mangle: (b) => Buffer.concat([Buffer.from([b[0]! ^ 1]), b.subarray(1)]),
    });
    const r2 = createResolver({ type: 'doh', server: mangled.url, retries: 0 });
    expect((await rejection(r2.resolve('example.com', 'A'))).message).toContain('does not match');

    const hanging = await dohServer(answersFor, { hang: true });
    const r3 = createResolver({ type: 'doh', server: hanging.url, retries: 0, timeout: 100 });
    const timeout = await rejection(r3.resolve('example.com', 'A'));
    expect(timeout.code).toBe(DnsErrorCode.TIMEOUT);
    expect(timeout.domain).toBe('example.com');

    vi.spyOn(globalThis, 'fetch').mockRejectedValue('boom');
    const r4 = createResolver({ type: 'doh', server: bad.url, retries: 0 });
    expect((await rejection(r4.resolve('example.com', 'A'))).cause?.message).toBe('boom');
    await Promise.all([r1, r2, r3, r4].map((r) => r.destroy()));
  });

  it('rejects DoH bodies over 65,535 bytes without reading them whole', async () => {
    const big = await dohServer(answersFor, {
      mangle: (b) => Buffer.concat([b, Buffer.alloc(70_000)]),
    });
    const r = resolverFor([], { type: 'doh', server: big.url });
    const err = await rejection(r.resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.message).toContain('larger than 65535 bytes');

    // An endless body is cancelled after the limit (a failing cancel() is ignored)
    let pulls = 0;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            pulls++;
            controller.enqueue(new Uint8Array(16_384));
          },
          cancel: () => {
            throw new Error('cancel failed');
          },
        }),
        { headers: { 'content-type': 'application/dns-message' } }
      )
    );
    expect((await rejection(r.resolve('example.com', 'A'))).message).toContain('larger than');
    expect(pulls).toBeLessThanOrEqual(6);
  });

  it('requires the application/dns-message content type from DoH servers', async () => {
    const html = await dohServer(answersFor, { contentType: 'text/html' });
    const err = await rejection(
      resolverFor([], { type: 'doh', server: html.url }).resolve('example.com', 'A')
    );
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.message).toContain('content-type "text/html"');

    const withParams = await dohServer(answersFor, {
      contentType: 'Application/DNS-Message; charset=binary',
    });
    const res = await resolverFor([], { type: 'doh', server: withParams.url }).resolve(
      'example.com',
      'A'
    );
    expect(res.records).toEqual(['192.0.2.1', '192.0.2.2']);

    // A body that cannot be cancelled is still rejected cleanly
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => {
            throw new Error('cancel failed');
          },
        }),
        { headers: { 'content-type': 'text/plain' } }
      )
    );
    const r = resolverFor([], { type: 'doh', server: html.url });
    expect((await rejection(r.resolve('example.com', 'A'))).message).toContain('text/plain');

    // No content type at all
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(12)));
    expect((await rejection(r.resolve('example.com', 'A'))).message).toContain('content-type ""');
  });

  it('queries IPv6 servers over udp6', async (ctx) => {
    const probe = net.createServer();
    const ipv6 = await new Promise<boolean>((resolve) => {
      probe.once('error', () => resolve(false));
      probe.listen(0, '::1', () => probe.close(() => resolve(true)));
    });
    if (!ipv6) ctx.skip();

    const s = await dnsServer(answersFor, '::1');
    const res = await resolverFor([s.server]).resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1', '192.0.2.2']);
    expect(res.resolver).toBe(`[::1]:${s.port}`);
  });

  it('accepts host names as servers', async () => {
    const s = await dnsServer(answersFor);
    const res = await resolverFor([`localhost:${s.port}`]).resolve('example.com', 'A');
    expect(res.records).toHaveLength(2);
  });
});

describe('resolver retries and failover', () => {
  it('fails over to the next server after a timeout and remembers the failure', async () => {
    const dead = await dnsServer(() => ({ drop: true }));
    const live = await dnsServer(answersFor);
    const r = resolverFor([dead.server, live.server], { retries: 1, timeout: 100 });
    const res = await r.resolve('example.com', 'A');
    expect(res.resolver).toBe(live.server);
    expect(dead.queries).toHaveLength(1);

    // The dead server is now marked failed: the next query goes straight to the live one
    await r.resolve('example.com', 'A');
    expect(dead.queries).toHaveLength(1);
    expect(live.queries).toHaveLength(2);
  });

  it('retries SERVFAIL on another server and emits retry events with backoff', async () => {
    const failing = await dnsServer(() => ({ rcode: 2 }));
    const live = await dnsServer(answersFor);
    const r = resolverFor([failing.server, live.server], { retries: 2, retryDelay: 5 });
    const retries: { attempt: number; delay: number }[] = [];
    r.kernel.on('retry', (data) => {
      retries.push(data as { attempt: number; delay: number });
    });
    const res = await r.resolve('example.com', 'A');
    expect(res.resolver).toBe(live.server);
    expect(retries).toEqual([expect.objectContaining({ attempt: 1, delay: 5 })]);
  });

  it('retries the same server when it is the only one, then gives up', async () => {
    const s = await dnsServer(() => ({ rcode: 2 }));
    const r = resolverFor([s.server], { retries: 2, retryDelay: 1 });
    const err = await rejection(r.resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.SERVFAIL);
    expect(s.queries).toHaveLength(3);
    expect(r.getStats()).toMatchObject({ totalQueries: 1, failedQueries: 1 });
  });

  it.each([
    ['exponential', [10, 20, 40]],
    ['linear', [10, 20, 30]],
    ['constant', [10, 10, 10]],
  ] as const)('uses %s backoff', async (retryBackoff, expected) => {
    const s = await dnsServer(() => ({ rcode: 2 }));
    const r = resolverFor([s.server], { retries: 3, retryDelay: 10, retryBackoff });
    const delays: number[] = [];
    r.kernel.on('retry', (data) => {
      delays.push((data as { delay: number }).delay);
    });
    await rejection(r.resolve('example.com', 'A'));
    expect(delays).toEqual(expected);
  });
});

describe('resolver cache', () => {
  it('does not cache when caching is disabled (the default)', async () => {
    const s = await dnsServer(answersFor);
    for (const r of [resolverFor([s.server]), resolverFor([s.server], { cache: false })]) {
      await r.resolve('example.com', 'A');
      const second = await r.resolve('example.com', 'A');
      expect(second.cached).toBe(false);
      expect(r.getCacheStats().size).toBe(0);
    }
    expect(s.queries).toHaveLength(4);
  });

  it('serves repeated queries from the cache when enabled', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server], { cache: true });
    await r.resolve('Example.com.', 'A');
    const hit = await r.resolve('example.com', 'A');
    expect(hit.cached).toBe(true);
    expect(hit.resolver).toBe('cache');
    expect(hit.records).toEqual(['192.0.2.1', '192.0.2.2']);
    expect(s.queries).toHaveLength(1);
    expect(r.getCacheStats()).toMatchObject({ hits: 1, misses: 1, size: 1 });

    await r.resolve('example.com', 'A', { noCache: true });
    expect(s.queries).toHaveLength(2);

    r.clearCache('EXAMPLE.com.', 'A');
    expect(r.getCacheStats().size).toBe(0);
  });

  it('does not cache the answer of a lookup that was in flight when clearCache() ran (regression)', async () => {
    let answerFirst!: () => void;
    let firstArrived!: () => void;
    const s = await dnsServer((q) => {
      if (s.queries.length > 1) return answersFor(q);
      firstArrived();
      return new Promise<Reply>((resolve) => {
        answerFirst = () =>
          resolve({ answers: [{ type: T.A, ttl: 300, rdata: rd.a('192.0.2.77') }] });
      });
    });
    const clears = [
      (r: DnsResolver) => r.clearCache(),
      (r: DnsResolver) => r.clearCache('example.com', 'A'),
    ];
    for (const clear of clears) {
      s.queries.length = 0;
      const arrived = new Promise<void>((resolve) => (firstArrived = resolve));
      const r = resolverFor([s.server], { cache: true });
      const stale = r.resolve('example.com', 'A');
      await arrived;
      clear(r); // e.g. the records just changed upstream
      answerFirst();
      expect((await stale).records).toEqual(['192.0.2.77']);
      const fresh = await r.resolve('example.com', 'A');
      expect(fresh.cached).toBe(false);
      expect(fresh.records).toEqual(['192.0.2.1', '192.0.2.2']);
      expect((await r.resolve('example.com', 'A')).cached).toBe(true);
    }
  });

  it('does not cache TTL 0 answers', async () => {
    const s = await dnsServer(() => ({
      answers: [{ type: T.A, ttl: 0, rdata: rd.a('192.0.2.9') }],
    }));
    const r = resolverFor([s.server], { cache: { enabled: true } });
    await r.resolve('example.com', 'A');
    expect((await r.resolve('example.com', 'A')).cached).toBe(false);
    expect(s.queries).toHaveLength(2);
  });

  it('applies minTtl / maxTtl / respectTtl to the cache lifetime', async () => {
    const s = await dnsServer((q) => ({
      answers: [
        { type: T.A, ttl: q.name.startsWith('long') ? 100000 : 0, rdata: rd.a('192.0.2.9') },
      ],
    }));
    const lifetime = (r: DnsResolver, key: string) => {
      const entry = (
        r.kernel.context.customState.cache as Map<
          string,
          { createdAt: number; expiresAt: number; ttl: number }
        >
      ).get(key)!;
      return { lifetime: Math.round((entry.expiresAt - entry.createdAt) / 1000), ttl: entry.ttl };
    };

    const clamped = resolverFor([s.server], { cache: { enabled: true, minTtl: 60, maxTtl: 3600 } });
    await clamped.resolve('short.example.com', 'A');
    await clamped.resolve('long.example.com', 'A');
    expect(lifetime(clamped, 'short.example.com:A')).toEqual({ lifetime: 60, ttl: 0 });
    expect(lifetime(clamped, 'long.example.com:A')).toEqual({ lifetime: 3600, ttl: 100000 });
    expect((await clamped.resolve('short.example.com', 'A')).cached).toBe(true);

    const fixed = resolverFor([s.server], {
      cache: { enabled: true, respectTtl: false, maxTtl: 42 },
    });
    await fixed.resolve('long.example.com', 'A');
    expect(lifetime(fixed, 'long.example.com:A').lifetime).toBe(42);

    const ignoreWithoutMax = resolverFor([s.server], {
      cache: { enabled: true, respectTtl: false },
    });
    await ignoreWithoutMax.resolve('long.example.com', 'A');
    expect(lifetime(ignoreWithoutMax, 'long.example.com:A').lifetime).toBe(100000);
  });

  it('evicts the least recently used entry at maxSize (regression: evicted the oldest insert)', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server], { cache: { enabled: true, maxSize: 2 } });
    await r.resolve('a.example', 'A');
    await r.resolve('b.example', 'A');
    expect((await r.resolve('a.example', 'A')).cached).toBe(true); // a is now the most recent
    await r.resolve('c.example', 'A'); // evicts b
    expect([...(r.kernel.context.customState.cache as Map<string, unknown>).keys()]).toEqual([
      'a.example:A',
      'c.example:A',
    ]);
    expect((await r.resolve('a.example', 'A')).cached).toBe(true);
    expect((await r.resolve('b.example', 'A')).cached).toBe(false);

    // Refreshing an entry also makes it the most recent one
    await r.resolve('c.example', 'A', { noCache: true });
    await r.resolve('d.example', 'A'); // evicts b (a was used after b was stored)
    expect([...(r.kernel.context.customState.cache as Map<string, unknown>).keys()]).toEqual([
      'c.example:A',
      'd.example:A',
    ]);
  });

  it('averages getStats().averageDuration over answered queries only (regression: divided by totalQueries)', async () => {
    const s = await dnsServer((q) => (q.name.startsWith('missing') ? { rcode: 3 } : answersFor(q)));
    const r = resolverFor([s.server], { cache: true });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const slow = r.resolve('example.com', 'A');
    clock.mockReturnValue(now + 200);
    await slow; // one 200 ms network query
    expect((await r.resolve('example.com', 'A')).cached).toBe(true); // one cache hit
    await rejection(r.resolve('missing.example.com', 'A')); // one failure
    expect(r.getStats()).toEqual({
      totalQueries: 3,
      successfulQueries: 1,
      failedQueries: 1,
      averageDuration: 200,
    });
  });

  it('expires entries after their TTL', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server], { cache: true });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await r.resolve('example.com', 'A'); // ttl 60
    clock.mockReturnValue(now + 59_000);
    expect((await r.resolve('example.com', 'A')).cached).toBe(true);
    clock.mockReturnValue(now + 60_000);
    expect((await r.resolve('example.com', 'A')).cached).toBe(false);
  });

  it('hands out copies of cached records (regression: results shared the cache array)', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server], { cache: true });
    const first = await r.resolve('example.com', 'A');
    first.records.push('203.0.113.66');
    const hit = await r.resolve('example.com', 'A');
    expect(hit.cached).toBe(true);
    hit.records.reverse();
    expect((await r.resolve('example.com', 'A')).records).toEqual(['192.0.2.1', '192.0.2.2']);

    const mx = await r.resolve('example.com', 'MX');
    mx.records[0]!.priority = 99;
    expect((await r.resolve('example.com', 'MX')).records).toEqual([
      { priority: 10, exchange: 'mail.example.com' },
    ]);
  });
});

describe('resolver DNSSEC (upstream AD flag)', () => {
  it('requests AD and reports dnssecValid when enabled', async () => {
    const s = await dnsServer((q) => ({ ...answersFor(q), ad: q.name === 'signed.example' }));
    const r = resolverFor([s.server], { dnssec: true });
    expect((await r.resolve('signed.example', 'A')).dnssecValid).toBe(true);
    expect((await r.resolve('unsigned.example', 'A')).dnssecValid).toBe(false);
    expect(s.queries[0]!.flags & 0x0020).toBe(0x0020);
  });

  it('can be enabled per query', async () => {
    const s = await dnsServer((q) => ({ ...answersFor(q), ad: true }));
    const r = resolverFor([s.server]);
    expect((await r.resolve('example.com', 'A', { dnssec: true })).dnssecValid).toBe(true);
    expect((await r.resolve('example.com', 'A')).dnssecValid).toBeUndefined();
    expect(s.queries[1]!.flags & 0x0020).toBe(0);
  });

  it('rejects unauthenticated answers only when requireValid is set', async () => {
    const s = await dnsServer(answersFor);
    const strict = resolverFor([s.server], {
      dnssec: { enabled: true, requireValid: true },
      retries: 2,
    });
    const err = await rejection(strict.resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.DNSSEC_INVALID);
    expect(s.queries).toHaveLength(1); // not retried

    const lenient = resolverFor([s.server], { dnssec: { enabled: true } });
    expect((await lenient.resolve('example.com', 'A')).dnssecValid).toBe(false);

    const disabled = resolverFor([s.server], { dnssec: false });
    expect((await disabled.resolve('example.com', 'A')).dnssecValid).toBeUndefined();
  });
});

describe('resolver getServers()', () => {
  it('reflects addResolver/removeResolver without changing the caller array (regression: shared the array)', () => {
    const mine = ['127.0.0.1'];
    const r = resolverFor(mine);
    addResolver(r.kernel, '127.0.0.2');
    removeResolver(r.kernel, '127.0.0.1');
    expect(r.getServers()).toEqual(['127.0.0.2']);
    expect(mine).toEqual(['127.0.0.1']);
    r.getServers().push('not-a-server');
    expect(getResolvers(r.kernel)).toEqual(['127.0.0.2']);
  });
});

describe('resolver plugin bookkeeping', () => {
  it('emits query/response events and does not leak pending state', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    const events: string[] = [];
    r.kernel.on('query', () => {
      events.push('query');
    });
    r.kernel.on('response', () => {
      events.push('response');
    });
    await r.resolve('example.com', 'A');
    await rejection(r.resolve('example.com', 'BAD' as never));
    expect(events).toEqual(['query', 'response']);
    expect(r.kernel.context.customState.pendingQueries.size).toBe(0);
    expect((r.kernel.getState('queries' as never) as unknown as Map<number, unknown>).size).toBe(0);
  });

  it('handles many concurrent queries', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server]);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => r.resolve(`host${i}.example.com`, 'A'))
    );
    expect(results.every((x) => x.records.length === 2)).toBe(true);
    expect(r.getStats()).toMatchObject({ totalQueries: 50, successfulQueries: 50 });
  });

  it('rejects cachePlugin on a resolver with the built-in cache (regression: it replaced the resolver stats)', async () => {
    const s = await dnsServer(answersFor);
    const r = resolverFor([s.server], { cache: true });
    expect(() => r.kernel.use(cachePlugin)).toThrow(PluginError);
    expect(r.kernel.has('cache')).toBe(false);
    await r.resolve('example.com', 'A');
    expect((await r.resolve('example.com', 'A')).cached).toBe(true);
    expect(r.getStats()).toMatchObject({ totalQueries: 2, successfulQueries: 1 });
  });
});

describe('resolver UDP socket failures', () => {
  it('reports a synchronous send failure as NETWORK_ERROR', async () => {
    const dgram = (await import('node:dgram')).default;
    const real = dgram.createSocket.bind(dgram);
    vi.spyOn(dgram, 'createSocket').mockImplementation(((type: 'udp4') => {
      const socket = real(type);
      socket.send = (() => {
        throw new Error('send exploded');
      }) as never;
      return socket;
    }) as never);
    const err = await rejection(resolverFor(['127.0.0.1:53']).resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.message).toContain('send exploded');
  });

  it("reports a socket 'error' event as NETWORK_ERROR (and settles only once)", async () => {
    const dgram = (await import('node:dgram')).default;
    const real = dgram.createSocket.bind(dgram);
    vi.spyOn(dgram, 'createSocket').mockImplementation(((type: 'udp4') => {
      const socket = real(type);
      socket.send = ((_msg: Buffer, _port: number, _host: string, cb: (err: Error) => void) => {
        setImmediate(() => {
          socket.emit('error', new Error('socket broke'));
          cb(new Error('send failed too'));
        });
      }) as never;
      return socket;
    }) as never);
    const err = await rejection(resolverFor(['127.0.0.1:53']).resolve('example.com', 'A'));
    expect(err.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(err.message).toContain('socket broke');
  });

  it('still settles when closing the socket throws', async () => {
    const s = await dnsServer(answersFor);
    const dgram = (await import('node:dgram')).default;
    const real = dgram.createSocket.bind(dgram);
    vi.spyOn(dgram, 'createSocket').mockImplementation(((type: 'udp4') => {
      const socket = real(type);
      const close = socket.close.bind(socket);
      socket.close = () => {
        close();
        throw new Error('already closed');
      };
      return socket;
    }) as never);
    const res = await resolverFor([s.server]).resolve('example.com', 'A');
    expect(res.records).toHaveLength(2);
  });
});

describe('resolver UDP source validation', () => {
  it('ignores a matching answer from the right port but a different address', async () => {
    const { buildReply, parseQuestion } = await import('../helpers/fake-dns-server.js');
    const dgram = (await import('node:dgram')).default;
    const real = dgram.createSocket.bind(dgram);
    vi.spyOn(dgram, 'createSocket').mockImplementation(((type: 'udp4') => {
      const socket = real(type);
      socket.send = ((msg: Buffer, port: number, host: string) => {
        const q = parseQuestion(msg, 'udp');
        const forged = buildReply(q, { answers: [{ type: T.A, rdata: rd.a('6.6.6.6') }] });
        const genuine = buildReply(q, { answers: [{ type: T.A, rdata: rd.a('192.0.2.1') }] });
        setImmediate(() => {
          socket.emit('message', forged, {
            address: '192.0.2.66',
            port,
            family: 'IPv4',
            size: forged.length,
          });
          socket.emit('message', genuine, {
            address: host,
            port,
            family: 'IPv4',
            size: genuine.length,
          });
        });
      }) as never;
      return socket;
    }) as never);
    const res = await resolverFor(['192.0.2.53']).resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1']);
  });

  it('compares IPv6 source addresses in canonical form', async () => {
    const { buildReply, parseQuestion } = await import('../helpers/fake-dns-server.js');
    const dgram = (await import('node:dgram')).default;
    const real = dgram.createSocket.bind(dgram);
    vi.spyOn(dgram, 'createSocket').mockImplementation(((type: 'udp6') => {
      const socket = real(type);
      socket.send = ((msg: Buffer, port: number) => {
        const genuine = buildReply(parseQuestion(msg, 'udp'), {
          answers: [{ type: T.A, rdata: rd.a('192.0.2.1') }],
        });
        setImmediate(() => {
          socket.emit('message', genuine, {
            address: '2001:db8:0:0:0:0:0:53',
            port,
            family: 'IPv6',
            size: genuine.length,
          });
        });
      }) as never;
      return socket;
    }) as never);
    const res = await resolverFor(['[2001:DB8::53]:5300']).resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1']);
  });
});

describe('resolver timeout above the timer range', () => {
  /** A reply held back until `release()`, i.e. until the client had time to time out */
  function heldReply() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const handler: Handler = async () => {
      await gate;
      return { answers: [{ type: T.A, rdata: rd.a('192.0.2.1') }] };
    };
    return { handler, release };
  }

  /** Lets 100 ms pass, then answers: a timer that fired at ~1 ms has rejected by then */
  async function settle<T>(query: Promise<T>, release: () => void): Promise<T> {
    query.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    return query;
  }

  for (const type of ['udp', 'tcp', 'doh'] as const) {
    it(`does not time out at once over ${type} for timeout: Infinity or 30 days`, async () => {
      for (const timeout of [Infinity, 30 * 24 * 3600 * 1000]) {
        const { handler, release } = heldReply();
        const r =
          type === 'doh'
            ? resolverFor([], { type, server: (await dohServer(handler)).url, timeout })
            : resolverFor([(await dnsServer(handler)).server], { type, timeout });
        const res = await settle(r.resolve('example.com', 'A'), release);
        expect(res.records).toEqual(['192.0.2.1']);
      }
    });
  }

  it('does not time out at once while queued behind maxConcurrent', async () => {
    const { handler, release } = heldReply();
    const s = await dnsServer(handler);
    const r = resolverFor([s.server], { timeout: Infinity, maxConcurrent: 1 });
    const first = r.resolve('example.com', 'A');
    const queued = r.resolve('example.org', 'A');
    await settle(first, release);
    expect((await queued).records).toEqual(['192.0.2.1']);
  });
});
