/**
 * Browser build: the library is loaded with the browser platform modules (as
 * the `browser` export condition does), Node's socket/crypto/url modules are
 * made unloadable, and the global `Buffer` is removed while queries run.
 * DNS-over-HTTPS must work with only `fetch` and `Uint8Array`; UDP and TCP
 * must fail with a clear `NOT_SUPPORTED` error.
 *
 * `fetch` is replaced by a small `node:http` client because Node's built-in
 * fetch itself depends on the global `Buffer` (a browser's fetch does not).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as nodeCrypto from 'node:crypto';

// (vi.mock factories are hoisted, so they cannot share a helper)
vi.mock('node:dgram', () => {
  throw new Error('node:dgram must not be loaded in the browser build');
});
vi.mock('node:net', () => {
  throw new Error('node:net must not be loaded in the browser build');
});
vi.mock('node:crypto', () => {
  throw new Error('node:crypto must not be loaded in the browser build');
});
vi.mock('node:url', () => {
  throw new Error('node:url must not be loaded in the browser build');
});
vi.mock(
  '../../src/platform/node/transport.js',
  () => import('../../src/platform/browser/transport.js')
);
vi.mock('../../src/platform/node/idna.js', () => import('../../src/platform/browser/idna.js'));

import {
  createResolver,
  dns,
  DnsError,
  DnsErrorCode,
  encodeQuery,
  decodeResponse,
  toPunycode,
} from '../../src/index.js';
import {
  dohQuery,
  dohQueryGet,
  dohPlugin,
  dohSetServer,
  queryBuilderPlugin,
  buildQueryWithKernel,
} from '../../src/plugins/index.js';
import { DnsKernel } from '../../src/kernel.js';
import { toASCII } from '../../src/platform/browser/idna.js';
import { randomQueryId } from '../../src/platform/browser/transport.js';
import { startFakeDoh, type FakeDoh } from '../helpers/fake-doh.js';
import { rd, T, type Handler } from '../helpers/dns-message.js';
import { httpFetch } from '../helpers/http-fetch.js';

const answers: Handler = (q) => {
  switch (q.type) {
    case T.A:
      return { answers: [{ type: T.A, ttl: 120, rdata: rd.a('192.0.2.1') }] };
    case T.AAAA:
      return { answers: [{ type: T.AAAA, rdata: rd.aaaa('20010db8000000000000000000000001') }] };
    case T.MX:
      return { answers: [{ type: T.MX, rdata: rd.mx(10, 'mail.example.com') }] };
    case T.TXT:
      return { answers: [{ type: T.TXT, rdata: rd.txt('v=spf1 ', 'müller -all') }] };
    case T.SOA:
      return {
        answers: [
          {
            type: T.SOA,
            rdata: rd.soa('ns1.example.com', 'hostmaster.example.com', 1, 2, 3, 4, 5),
          },
        ],
      };
    case T.SRV:
      return { answers: [{ type: T.SRV, rdata: rd.srv(10, 5, 5060, 'sip.example.com') }] };
    case T.CAA:
      return { answers: [{ type: T.CAA, rdata: rd.caa(128, 'issue', 'ca.example') }] };
    case T.PTR:
      return { answers: [{ type: T.PTR, rdata: rd.pointerToQuestion() }] };
    default:
      return { rcode: 3 };
  }
};

let doh: FakeDoh;

beforeEach(async () => {
  // Browsers have Web Crypto as a global; Node 18 only through node:crypto
  if (!(globalThis as { crypto?: unknown }).crypto) {
    vi.stubGlobal('crypto', (await vi.importActual<typeof nodeCrypto>('node:crypto')).webcrypto);
  }
  doh = await startFakeDoh(answers, {});
  // Node's own fetch (undici) needs the global Buffer; a browser's does not
  vi.stubGlobal('fetch', httpFetch);
  // From here on, the library code runs without Node's Buffer
  vi.stubGlobal('Buffer', undefined);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await doh.close();
});

describe('browser build: DNS-over-HTTPS without Buffer', () => {
  it('runs without a global Buffer', () => {
    expect((globalThis as { Buffer?: unknown }).Buffer).toBeUndefined();
    const query = encodeQuery(0x1234, 'example.com', 'A');
    expect(query.constructor).toBe(Uint8Array);
    expect(
      decodeResponse(Uint8Array.from([0x12, 0x34, 0x81, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]) as Buffer).id
    ).toBe(0x1234);
  });

  it('resolves every record type over DoH and defaults to DoH', async () => {
    const r = createResolver({ server: doh.url, retries: 0 });
    expect(r.kernel.getOptions().type).toBe('doh');

    const a = await r.resolve('example.com', 'A');
    expect(a).toMatchObject({ records: ['192.0.2.1'], ttl: 120, resolver: doh.url, cached: false });
    expect((await r.resolve('example.com', 'AAAA')).records).toEqual(['2001:db8::1']);
    expect((await r.resolve('example.com', 'MX')).records).toEqual([
      { priority: 10, exchange: 'mail.example.com' },
    ]);
    expect((await r.resolve('example.com', 'TXT')).records).toEqual(['v=spf1 müller -all']);
    expect((await r.resolve('example.com', 'SOA')).records[0]).toMatchObject({
      nsname: 'ns1.example.com',
      serial: 1,
      minttl: 5,
    });
    expect((await r.resolve('_sip._tcp.example.com', 'SRV')).records).toEqual([
      { priority: 10, weight: 5, port: 5060, target: 'sip.example.com' },
    ]);
    expect((await r.resolve('example.com', 'CAA')).records).toEqual([
      { critical: true, tag: 'issue', value: 'ca.example' },
    ]);
    expect(await r.reverse('192.0.2.1')).toBe('1.2.0.192.in-addr.arpa');
    expect(
      doh.requests.every(
        (req) => req.method === 'POST' && req.contentType === 'application/dns-message'
      )
    ).toBe(true);

    const nx = await r.resolve('example.com', 'NS').catch((e: unknown) => e);
    expect(nx).toBeInstanceOf(DnsError);
    expect((nx as DnsError).code).toBe(DnsErrorCode.NXDOMAIN);
    await r.destroy();
  });

  it('converts internationalized names with the URL parser', async () => {
    expect(toPunycode('münchen.de')).toBe('xn--mnchen-3ya.de');
    expect(toASCII('Bücher.example')).toBe('xn--bcher-kva.example');
    expect(toASCII('a/b')).toBe('');
    expect(toASCII('ü<b')).toBe('');
    const r = createResolver({ server: doh.url, retries: 0 });
    await r.resolve('bücher.example', 'A');
    await r.destroy();
  });

  it('supports abort, maxConcurrent and healthCheck over DoH', async () => {
    const r = createResolver({ server: doh.url, retries: 0, maxConcurrent: 1 });
    const aborted = await r
      .resolve('example.com', 'A', { signal: AbortSignal.abort() })
      .catch((e: unknown) => e);
    expect((aborted as DnsError).code).toBe(DnsErrorCode.ABORTED);
    const results = await Promise.all([r.resolve('a.example', 'A'), r.resolve('b.example', 'A')]);
    expect(results.map((x) => x.records[0])).toEqual(['192.0.2.1', '192.0.2.1']);
    expect(await r.healthCheck()).toEqual([
      { server: doh.url, healthy: true, latency: expect.any(Number) },
    ]);
    await r.destroy();
  });

  it('works with the DoH plugin helpers', async () => {
    const kernel = new DnsKernel({ server: doh.url });
    kernel.use(dohPlugin);
    const query = encodeQuery(7, 'example.com', 'A');
    const post = await dohQuery(kernel, query);
    expect(post.constructor).toBe(Uint8Array);
    expect(decodeResponse(post).answers).toHaveLength(1);
    // GET: the query is base64url-encoded without Buffer, `dns=` appended to an existing query
    const urls: string[] = [];
    vi.stubGlobal('fetch', (url: string, init: Parameters<typeof httpFetch>[1]) => {
      urls.push(url);
      return httpFetch(url, init);
    });
    dohSetServer(kernel, `${doh.url}?x=1`);
    const getQuery = encodeQuery(0xfbff, 'example.com', 'A');
    const get = await dohQueryGet(kernel, getQuery);
    expect(get.constructor).toBe(Uint8Array);
    expect(decodeResponse(get).id).toBe(0xfbff);
    expect(urls).toEqual([`${doh.url}?x=1&dns=-_8BAAABAAAAAAAAB2V4YW1wbGUDY29tAAABAAE`]);
  });

  it('checks size and content type with fetch implementations without body streams', async () => {
    const big = await startFakeDoh(answers, {
      mangle: (b) => new Uint8Array([...b, ...new Uint8Array(70_000)]) as typeof b,
    });
    const html = await startFakeDoh(answers, { contentType: 'text/html' });
    try {
      const tooBig = await createResolver({ type: 'doh', server: big.url, retries: 0 })
        .resolve('example.com', 'A')
        .catch((e: unknown) => e as DnsError);
      expect((tooBig as DnsError).message).toContain('larger than 65535 bytes');
      const wrongType = await createResolver({ type: 'doh', server: html.url, retries: 0 })
        .resolve('example.com', 'A')
        .catch((e: unknown) => e as DnsError);
      expect((wrongType as DnsError).message).toContain('content-type "text/html"');
    } finally {
      await big.close();
      await html.close();
    }
  });

  it('builds queries with buildQueryWithKernel (regression: used Buffer#writeUInt16BE)', () => {
    const kernel = new DnsKernel();
    kernel.use(queryBuilderPlugin);
    kernel.setState('nextId', 0x1234);
    const [id, query] = buildQueryWithKernel(kernel, 'example.com', 'A');
    expect(id).toBe(0x1234);
    expect(query.constructor).toBe(Uint8Array);
    expect(decodeResponse(query).id).toBe(0x1234);
  });

  it('uses Web Crypto for query IDs', () => {
    for (let i = 0; i < 50; i++) {
      const id = randomQueryId();
      expect(Number.isInteger(id) && id >= 0 && id <= 0xffff).toBe(true);
    }
  });
});

describe('browser build: UDP and TCP', () => {
  it('fail with NOT_SUPPORTED, without retries', async () => {
    for (const type of ['udp', 'tcp'] as const) {
      const r = createResolver({ type, servers: ['192.0.2.53'], retries: 3, retryDelay: 10_000 });
      const err = (await r.resolve('example.com', 'A').catch((e: unknown) => e)) as DnsError;
      expect(err).toBeInstanceOf(DnsError);
      expect(err.code).toBe(DnsErrorCode.NOT_SUPPORTED);
      expect(err.message).toContain(
        `${type.toUpperCase()} transport is not available in this environment`
      );
      expect(err.message).toContain("type: 'doh'");
      const [health] = await r.healthCheck();
      expect(health!.error!.code).toBe(DnsErrorCode.NOT_SUPPORTED);
      await r.destroy();
    }
  });

  it('keeps the default instance importable', async () => {
    expect(typeof dns.resolve).toBe('function');
    const err = (await dns
      .resolve('example.com', 'A', { signal: AbortSignal.abort() })
      .catch((e: unknown) => e)) as DnsError;
    expect(err.code).toBe(DnsErrorCode.ABORTED);
  });
});
