/**
 * README examples, verbatim. Every ```typescript block of README.md is
 * reproduced below between `README` markers (imports omitted: they are hoisted
 * to the top of this file and point at the package source) and run. The drift
 * guard at the bottom fails when the README changes without this file.
 *
 * No network: `node:dgram` is replaced by a thin wrapper that sends every UDP
 * query to a local fake DNS server (and reports the answer as coming from the
 * server that was asked), and `fetch` sends DNS-over-HTTPS requests to a local
 * fake DoH endpoint. Servers listed in `routing.blackhole` never answer.
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import type * as nodeDgram from 'node:dgram';
import { dns, createResolver, createKernel, DnsKernel, DnsError, DnsErrorCode } from '../../src/index.js';
import { startFakeDns, startFakeDoh, rd, T, type FakeDns, type FakeDoh, type Handler } from '../helpers/fake-dns-server.js';

const routing = vi.hoisted(() => ({ port: 0, blackhole: new Set<string>() }));

vi.mock('node:dgram', async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof nodeDgram }>()).default;
  return {
    default: {
      createSocket: (type: nodeDgram.SocketType) => {
        // The fake servers themselves (started before routing.port is set) get real sockets
        if (routing.port === 0) return real.createSocket(type);
        const socket = real.createSocket('udp4');
        let asked = { address: '', port: 0 };
        const wrapper = {
          on(event: string, listener: (...args: any[]) => void) {
            if (event === 'message') socket.on('message', (msg: Buffer) => listener(msg, asked));
            else socket.on(event, listener);
            return wrapper;
          },
          send(msg: Buffer, port: number, host: string, cb: (err: Error | null) => void) {
            asked = { address: host, port };
            if (!routing.blackhole.has(host)) socket.send(msg, routing.port, '127.0.0.1', cb);
          },
          close() {
            socket.close();
          },
        };
        return wrapper;
      },
    },
  };
});

const zone: Handler = (q) => {
  if (q.name === 'nonexistent-domain.com') return { rcode: 3 };
  if (q.type === T.A && q.name === 'example.com') {
    return { ad: true, answers: [{ type: T.A, ttl: 3600, rdata: rd.a('93.184.216.34') }] };
  }
  if (q.type === T.MX && q.name === 'gmail.com') {
    return {
      answers: [
        { type: T.MX, rdata: rd.mx(5, 'gmail-smtp-in.l.google.com') },
        { type: T.MX, rdata: rd.mx(10, 'alt1.gmail-smtp-in.l.google.com') },
      ],
    };
  }
  if (q.type === T.PTR && q.name === '8.8.8.8.in-addr.arpa') {
    return { answers: [{ type: T.PTR, rdata: rd.name('dns.google') }] };
  }
  return { answers: [] }; // e.g. the health check probe `. NS`
};

let server: FakeDns;
let doh: FakeDoh;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  server = await startFakeDns(zone);
  doh = await startFakeDoh(zone);
  routing.port = server.port;
});

afterAll(async () => {
  await server.close();
  await doh.close();
});

afterEach(() => {
  routing.blackhole.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function captureLogs(): unknown[][] {
  const logs: unknown[][] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args);
  });
  return logs;
}

/** Send DoH requests for any `https://…/dns-query` URL to the fake endpoint. */
function stubDohFetch() {
  const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) =>
    realFetch((url instanceof Request ? url.url : url.toString()).replace(/^https:\/\/[^/]+\/dns-query/, doh.url), init)
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('README examples', () => {
  it('Quick Start', async () => {
    const logs = captureLogs();
    // README:begin
    // Simple A record lookup
    const ips = await dns.resolve('example.com', 'A');
    console.log(ips); // ['93.184.216.34']

    // MX record lookup
    const mx = await dns.resolve('gmail.com', 'MX');
    console.log(mx);
    // [{ priority: 5, exchange: 'gmail-smtp-in.l.google.com' }, ...]

    // Reverse DNS lookup
    const hostname = await dns.reverse('8.8.8.8');
    console.log(hostname); // 'dns.google'

    // Create custom resolver
    const resolver = dns.createResolver({
      servers: ['8.8.8.8', '1.1.1.1'],
      timeout: 5000,
      cache: { enabled: true }
    });

    const result = await resolver.resolve('example.com', 'A');
    console.log(result.records); // ['93.184.216.34']
    console.log(result.ttl); // 3600
    // README:end
    expect(logs).toEqual([
      [['93.184.216.34']],
      [
        [
          { priority: 5, exchange: 'gmail-smtp-in.l.google.com' },
          { priority: 10, exchange: 'alt1.gmail-smtp-in.l.google.com' },
        ],
      ],
      ['dns.google'],
      [['93.184.216.34']],
      [3600],
    ]);
    await resolver.destroy();
  });

  it('DNS-over-HTTPS', async () => {
    const fetch = stubDohFetch();
    // README:begin
    const resolver = createResolver({
      type: 'doh',
      server: 'https://1.1.1.1/dns-query' // Cloudflare
    });

    // Or use Google
    const googleResolver = createResolver({
      type: 'doh',
      server: 'https://dns.google/dns-query'
    });

    await resolver.resolve('example.com', 'A');
    // README:end
    await expect(googleResolver.resolve('example.com', 'A')).resolves.toMatchObject({
      records: ['93.184.216.34'],
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://1.1.1.1/dns-query',
      'https://dns.google/dns-query',
    ]);
    expect(doh.requests.slice(-2)).toMatchObject([
      { method: 'POST', contentType: 'application/dns-message' },
      { method: 'POST', contentType: 'application/dns-message' },
    ]);
    await resolver.destroy();
    await googleResolver.destroy();
  });

  it('Caching', async () => {
    const logs = captureLogs();
    // README:begin
    const resolver = createResolver({
      cache: {
        enabled: true,
        maxSize: 1000,        // Maximum entries
        respectTtl: true,      // Honor DNS TTL
        minTtl: 60,            // Minimum TTL (seconds)
        maxTtl: 86400          // Maximum TTL (seconds)
      }
    });

    // Check cache stats
    const stats = resolver.getCacheStats();
    console.log(stats);
    // { hits: 150, misses: 20, size: 45, hitRate: 0.882 }

    // Clear cache
    resolver.clearCache();
    resolver.clearCache('example.com', 'A');
    // README:end
    // The numbers in the README are illustrative; the shape is exact
    expect(logs).toEqual([[{ hits: 0, misses: 0, size: 0, hitRate: 0 }]]);
    await resolver.destroy();
  });

  it('Caching: stats after lookups', async () => {
    const resolver = createResolver({ cache: { enabled: true, maxSize: 1000 } });
    await resolver.resolve('example.com', 'A');
    await resolver.resolve('example.com', 'A');
    expect(resolver.getCacheStats()).toEqual({ hits: 1, misses: 1, size: 1, hitRate: 0.5 });
    resolver.clearCache('example.com', 'A');
    expect(resolver.getCacheStats().size).toBe(0);
    await resolver.destroy();
  });

  it('Multiple Resolvers', async () => {
    // README:begin
    const resolver = createResolver({
      servers: ['8.8.8.8', '1.1.1.1', '9.9.9.9'],
      rotationStrategy: 'failover',  // or 'round-robin', 'random'
      healthCheck: true,             // probe every server every 30 s (see Health Checks)
      retries: 3,
      retryDelay: 100,
      retryBackoff: 'exponential'
    });

    // Get active servers
    const servers = resolver.getServers();
    // README:end
    expect(servers).toEqual(['8.8.8.8', '1.1.1.1', '9.9.9.9']);
    await resolver.destroy();
  });

  it('Health Checks', async () => {
    routing.blackhole.add('9.9.9.9');
    const resolver = createResolver({ servers: ['8.8.8.8', '9.9.9.9'], timeout: 300 });
    // README:begin
    const report = await resolver.healthCheck();
    // [
    //   { server: '8.8.8.8', healthy: true, latency: 12 },
    //   { server: '9.9.9.9', healthy: false, latency: 2001, error: DnsError(TIMEOUT) }
    // ]

    // Probe a specific name/type with a custom per-server timeout
    await resolver.healthCheck({ name: 'example.com', type: 'A', timeout: 1000 });
    // README:end
    expect(report).toEqual([
      { server: '8.8.8.8', healthy: true, latency: expect.any(Number) },
      {
        server: '9.9.9.9',
        healthy: false,
        latency: expect.any(Number),
        error: expect.objectContaining({ code: DnsErrorCode.TIMEOUT }),
      },
    ]);
    expect(report[1]?.error).toBeInstanceOf(DnsError);
    // The default probe is the root zone NS record
    expect(server.queries).toContainEqual(expect.objectContaining({ name: '', type: T.NS }));
    expect(server.queries.at(-1)).toMatchObject({ name: 'example.com', type: T.A });
    await resolver.destroy();
  });

  it('Health Checks: background option', () => {
    const setInterval = vi.spyOn(globalThis, 'setInterval');
    // README:begin
    createResolver({ healthCheck: true }); // every 30 s, default probe
    createResolver({ healthCheck: { interval: 60_000, name: 'example.com', type: 'A', timeout: 1000 } });
    // README:end
    expect(setInterval.mock.calls.map(([, ms]) => ms)).toEqual([30_000, 60_000]);
    // The timers do not keep the process alive
    for (const { value } of setInterval.mock.results) {
      expect((value as NodeJS.Timeout).hasRef()).toBe(false);
      clearInterval(value as NodeJS.Timeout);
    }
  });

  it('Cancellation (AbortSignal)', async () => {
    const logs = captureLogs();
    const resolver = createResolver({ servers: ['8.8.8.8'] });
    const signal = new AbortController().signal;
    // README:begin
    const controller = new AbortController();
    const pending = resolver.resolve('example.com', 'A', { signal: controller.signal });
    controller.abort();
    await pending.catch((error) => console.log(error.code)); // 'ABORTED'

    await dns.resolve('example.com', 'MX', { signal: AbortSignal.timeout(1000) });
    await dns.reverse('8.8.8.8', { signal });
    await resolver.healthCheck({ signal });
    // README:end
    expect(logs).toEqual([['ABORTED']]);
    await resolver.destroy();
  });

  it('Concurrency Limit', async () => {
    // README:begin
    const resolver = createResolver({ maxConcurrent: 10 });
    // README:end
    expect(resolver.kernel.getOptions().maxConcurrent).toBe(10);
    await resolver.destroy();
  });

  it('Browser (run with the Node.js build here; tests/unit/browser.test.ts covers the DoH default)', async () => {
    stubDohFetch();
    // README:begin
    const resolver = createResolver({ server: 'https://dns.google/dns-query' }); // type: 'doh' by default
    const { records } = await resolver.resolve('example.com', 'A');
    // README:end
    expect(records).toEqual(['93.184.216.34']);
    await resolver.destroy();
  });

  it('TCP', async () => {
    // README:begin
    const resolver = createResolver({ type: 'tcp', servers: ['8.8.8.8'] });
    // README:end
    expect(resolver.kernel.getOptions().type).toBe('tcp');
    expect(resolver.getServers()).toEqual(['8.8.8.8']);
    await resolver.destroy();
  });

  it('DNSSEC', async () => {
    const logs = captureLogs();
    // README:begin
    const resolver = createResolver({ dnssec: { enabled: true, requireValid: true } });

    const result = await resolver.resolve('example.com', 'A');
    console.log(result.dnssecValid); // true when the upstream resolver validated the answer
    // README:end
    expect(logs).toEqual([[true]]);
    // An answer without the AD flag fails with DNSSEC_INVALID
    await expect(resolver.resolve('gmail.com', 'MX')).rejects.toMatchObject({
      code: DnsErrorCode.DNSSEC_INVALID,
    });
    await resolver.destroy();
  });

  it('Error Handling', async () => {
    const logs = captureLogs();
    // README:begin
    try {
      await dns.resolve('nonexistent-domain.com', 'A');
    } catch (error) {
      if (error instanceof DnsError) {
        if (error.code === DnsErrorCode.NXDOMAIN) {
          console.log('Domain does not exist');
        } else if (error.code === DnsErrorCode.TIMEOUT) {
          console.log('Query timed out');
        }
      }
    }
    // README:end
    expect(logs).toEqual([['Domain does not exist']]);
  });

  it('Advanced: Plugin System', async () => {
    const logs = captureLogs();
    // README:begin
    const kernel = createKernel({ timeout: 5000 });

    // Register custom plugin
    kernel.use({
      name: 'my-plugin',
      version: '1.0.0',
      install: (k: DnsKernel) => {
        k.on('query', async (data) => {
          console.log('Query:', data);
        });
      }
    });

    await kernel.init();
    // README:end
    expect(kernel).toBeInstanceOf(DnsKernel);
    expect(kernel.has('my-plugin')).toBe(true);
    await kernel.emit('query', { domain: 'example.com', type: 'A' });
    expect(logs).toEqual([['Query:', { domain: 'example.com', type: 'A' }]]);
    await kernel.destroy();
  });

  it('API Reference: dns.resolve', async () => {
    // README:begin
    const records = await dns.resolve('example.com', 'A');
    // README:end
    expect(records).toEqual(['93.184.216.34']);
  });

  it('API Reference: dns.reverse', async () => {
    // README:begin
    const hostname = await dns.reverse('8.8.8.8');
    // README:end
    expect(hostname).toBe('dns.google');
  });

  it('API Reference: dns.createResolver', async () => {
    // README:begin
    const resolver = dns.createResolver({
      servers: ['8.8.8.8'],
      timeout: 5000,
      cache: { enabled: true }
    });
    // README:end
    expect(resolver.getServers()).toEqual(['8.8.8.8']);
    expect(resolver.kernel.getOptions().timeout).toBe(5000);
    await resolver.destroy();
  });
});

describe('README drift guard', () => {
  it('every README example is reproduced verbatim in this file', () => {
    const readme = readFileSync(resolvePath(process.cwd(), 'README.md'), 'utf8');
    const source = readFileSync(
      resolvePath(process.cwd(), 'tests/readme/readme-examples.test.ts'),
      'utf8'
    );
    const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
    const reproduced = [...source.matchAll(/\/\/ README:begin\n([\s\S]*?)\/\/ README:end/g)].map(
      (m) => normalize(m[1]!)
    );
    const blocks = [...readme.matchAll(/```(?:typescript|ts|tsx|js|javascript)\n([\s\S]*?)```/g)].map(
      (m) => m[1]!
    );
    for (const block of blocks) {
      const code = normalize(
        block
          .split('\n')
          .filter((line) => !line.startsWith('import '))
          .join('\n')
      );
      expect(reproduced, code.slice(0, 60)).toContain(code);
    }
    expect(blocks).toHaveLength(16);
    expect(reproduced).toHaveLength(16);
  });
});
