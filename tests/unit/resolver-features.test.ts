/**
 * 1.2.0 resolver features against a local fake DNS server (loopback only):
 * AbortSignal support, `maxConcurrent`, `healthCheck()`, errors after
 * `destroy()`, and cleanup of per-query state.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createResolver, type DnsResolver } from '../../src/core/resolver.js';
import { dns } from '../../src/index.js';
import { DnsError, ValidationError } from '../../src/errors.js';
import { DnsErrorCode } from '../../src/types.js';
import { metricsPlugin, getMetrics } from '../../src/plugins/optional/metrics.js';
import { getResolverHealth } from '../../src/plugins/core/resolver-chain.js';
import {
  startFakeDns,
  startFakeDoh,
  unusedPort,
  rd,
  T,
  type FakeDns,
  type FakeDoh,
  type Handler,
} from '../helpers/fake-dns-server.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.restoreAllMocks();
});

async function dnsServer(handler: Handler): Promise<FakeDns> {
  const s = await startFakeDns(handler);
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

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `check()` is true (polling), failing after `ms`. */
async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await delay(5);
  }
}

const answerA: Handler = (q) =>
  q.type === T.A ? { answers: [{ type: T.A, rdata: rd.a('192.0.2.1') }] } : { answers: [] };

const drop: Handler = () => ({ drop: true });

/** Internal state that must be empty once nothing is in flight. */
function internals(r: DnsResolver) {
  const any = r as unknown as {
    _scopes: Map<unknown, unknown>;
    _limiter: { active: number; queued: number };
  };
  return {
    scopes: any._scopes.size,
    active: any._limiter.active,
    queued: any._limiter.queued,
    pending: r.kernel.context.customState.pendingQueries?.size ?? 0,
  };
}

describe('AbortSignal', () => {
  it('rejects immediately with ABORTED for an already-aborted signal, sending nothing', async () => {
    const s = await dnsServer(answerA);
    const r = resolverFor([s.server], { cache: true });
    await r.resolve('example.com', 'A'); // cached now

    const reason = new Error('user gave up');
    const controller = new AbortController();
    controller.abort(reason);
    const err = await rejection(r.resolve('example.com', 'A', { signal: controller.signal }));
    expect(err).toBeInstanceOf(DnsError);
    expect(err.code).toBe(DnsErrorCode.ABORTED);
    expect(err.domain).toBe('example.com');
    expect(err.recordType).toBe('A');
    expect(err.cause).toBe(reason);
    expect(s.queries).toHaveLength(1);

    // Non-Error reasons are not used as `cause`
    const plain = await rejection(
      r.resolve('other.example', 'A', { signal: AbortSignal.abort('nope') })
    );
    expect(plain.code).toBe(DnsErrorCode.ABORTED);
    expect(plain.cause).toBeUndefined();
    expect(s.queries).toHaveLength(1);
  });

  it('cancels an in-flight UDP query promptly, without retrying or blaming the server', async () => {
    const s = await dnsServer(drop);
    const r = resolverFor([s.server], { timeout: 5000, retries: 3 });
    const errors: unknown[] = [];
    r.kernel.on('error', (e) => {
      errors.push(e);
    });

    const controller = new AbortController();
    const started = Date.now();
    const pending = r.resolve('example.com', 'A', { signal: controller.signal });
    await until(() => s.queries.length === 1);
    controller.abort();
    const err = await rejection(pending);

    expect(err.code).toBe(DnsErrorCode.ABORTED);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(s.queries).toHaveLength(1);
    expect(getResolverHealth(r.kernel, s.server)).toBe(true);
    expect(r.getStats()).toMatchObject({ totalQueries: 1, failedQueries: 1 });
    await until(() => errors.length === 1);
    expect(errors[0]).toBe(err);
    expect(internals(r)).toEqual({ scopes: 0, active: 0, queued: 0, pending: 0 });
  });

  it('cancels in-flight TCP and DoH queries', async () => {
    const s = await dnsServer(drop);
    const tcp = resolverFor([s.server], { type: 'tcp', timeout: 5000 });
    const c1 = new AbortController();
    const p1 = tcp.resolve('example.com', 'A', { signal: c1.signal });
    await until(() => s.queries.length === 1);
    c1.abort();
    expect((await rejection(p1)).code).toBe(DnsErrorCode.ABORTED);

    const d = await dohServer(answerA, { hang: true });
    const doh = resolverFor([], { type: 'doh', server: d.url, timeout: 5000 });
    const c2 = new AbortController();
    const p2 = doh.resolve('example.com', 'A', { signal: c2.signal });
    await until(() => d.requests.length === 1);
    c2.abort();
    expect((await rejection(p2)).code).toBe(DnsErrorCode.ABORTED);
    expect(internals(doh)).toMatchObject({ scopes: 0, active: 0 });
  });

  it('cancels the wait between retries', async () => {
    const s = await dnsServer(() => ({ rcode: 2 }));
    const r = resolverFor([s.server], { retries: 3, retryDelay: 10_000 });
    const controller = new AbortController();
    const pending = r.resolve('example.com', 'A', { signal: controller.signal });
    await until(() => s.queries.length === 1);
    await delay(20);
    controller.abort();
    const err = await rejection(pending);
    expect(err.code).toBe(DnsErrorCode.ABORTED);
    expect(s.queries).toHaveLength(1);
  });

  it('does not react to aborts after the query finished', async () => {
    const s = await dnsServer(answerA);
    const r = resolverFor([s.server]);
    const controller = new AbortController();
    const res = await r.resolve('example.com', 'A', { signal: controller.signal });
    controller.abort();
    expect(res.records).toEqual(['192.0.2.1']);
    expect(internals(r).scopes).toBe(0);
  });

  it('is supported by reverse(), reverseAll() and the default instance', async () => {
    const s = await dnsServer((q) => ({
      answers: q.type === T.PTR ? [{ type: T.PTR, rdata: rd.name('host.example.com') }] : [],
    }));
    const r = resolverFor([s.server]);
    expect(await r.reverse('192.0.2.1')).toBe('host.example.com');
    expect(await r.reverseAll('192.0.2.1', { signal: new AbortController().signal })).toEqual([
      'host.example.com',
    ]);
    expect(s.queries[0]!.name).toBe('1.2.0.192.in-addr.arpa');

    const aborted = AbortSignal.abort();
    expect((await rejection(r.reverse('192.0.2.1', { signal: aborted }))).code).toBe(
      DnsErrorCode.ABORTED
    );
    expect((await rejection(dns.resolve('example.com', 'A', { signal: aborted }))).code).toBe(
      DnsErrorCode.ABORTED
    );
    expect((await rejection(dns.reverse('8.8.8.8', { signal: aborted }))).code).toBe(
      DnsErrorCode.ABORTED
    );
    expect((await rejection(dns.reverseAll('8.8.8.8', { signal: aborted }))).code).toBe(
      DnsErrorCode.ABORTED
    );
  });

  it('resolves PTR lookups without answers to an empty string', async () => {
    const s = await dnsServer(() => ({ answers: [] }));
    expect(await resolverFor([s.server]).reverse('2001:db8::1')).toBe('');
  });
});

describe('destroy()', () => {
  it('makes later calls reject with DESTROYED instead of a TypeError', async () => {
    const r = createResolver({ servers: ['127.0.0.1:9'] });
    await r.destroy();
    await r.destroy(); // idempotent

    for (const call of [
      () => r.resolve('example.com', 'A'),
      () => r.reverse('192.0.2.1'),
      () => r.reverseAll('192.0.2.1'),
      () => r.healthCheck(),
    ]) {
      const err = await rejection(call());
      expect(err).toBeInstanceOf(DnsError);
      expect(err.code).toBe(DnsErrorCode.DESTROYED);
    }
    const err = await rejection(r.resolve('example.com', 'MX'));
    expect(err.message).toBe('Resolver has been destroyed: example.com MX');
    expect(err.domain).toBe('example.com');
  });

  it('rejects in-flight and queued queries with DESTROYED', async () => {
    const s = await dnsServer(drop);
    const r = createResolver({ servers: [s.server], timeout: 5000, retries: 0, maxConcurrent: 1 });
    const first = r.resolve('one.example', 'A');
    const second = r.resolve('two.example', 'A');
    await until(() => s.queries.length === 1);
    expect(internals(r).queued).toBe(1);

    await r.destroy();
    const [e1, e2] = await Promise.all([rejection(first), rejection(second)]);
    expect(e1.code).toBe(DnsErrorCode.DESTROYED);
    expect(e1.domain).toBe('one.example');
    expect(e2.code).toBe(DnsErrorCode.DESTROYED);
    expect(internals(r)).toMatchObject({ scopes: 0, active: 0, queued: 0 });
    expect(s.queries).toHaveLength(1);
  });

  it('skips caching and server bookkeeping when destroyed while an answer is processed', async () => {
    const s = await dnsServer(answerA);
    const r = createResolver({ servers: [s.server], retries: 0, cache: true });
    const internal = r as unknown as { _exchange: (...args: unknown[]) => Promise<Buffer> };
    const real = internal._exchange.bind(r);

    // The answer arrives, then the resolver is destroyed before it is cached
    vi.spyOn(internal, '_exchange').mockImplementationOnce(async (...args: unknown[]) => {
      const response = await real(...args);
      void r.destroy();
      return response;
    });
    const res = await r.resolve('example.com', 'A');
    expect(res.records).toEqual(['192.0.2.1']);
  });

  it('does not mark servers failed after destroy', async () => {
    const r = createResolver({ servers: ['192.0.2.53'], retries: 0 });
    const internal = r as unknown as { _exchange: () => Promise<Buffer> };
    vi.spyOn(internal, '_exchange').mockImplementation(async () => {
      void r.destroy();
      throw DnsError.timeout('example.com', 'A', 1);
    });
    expect((await rejection(r.resolve('example.com', 'A'))).code).toBe(DnsErrorCode.TIMEOUT);

    const r2 = createResolver({ servers: ['192.0.2.53'] });
    vi.spyOn(r2 as unknown as { _exchange: () => Promise<Buffer> }, '_exchange').mockImplementation(
      async () => {
        void r2.destroy();
        throw DnsError.timeout('.', 'NS', 1);
      }
    );
    const report = await r2.healthCheck();
    expect(report[0]).toMatchObject({ server: '192.0.2.53', healthy: false });
  });
});

describe('maxConcurrent', () => {
  it('never has more than maxConcurrent queries in flight', async () => {
    let inflight = 0;
    let peak = 0;
    const s = await dnsServer(async (q) => {
      inflight++;
      peak = Math.max(peak, inflight);
      await delay(30);
      inflight--;
      return answerA(q);
    });
    const r = resolverFor([s.server], { maxConcurrent: 2, timeout: 2000 });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => r.resolve(`h${i}.example`, 'A'))
    );
    expect(results.every((x) => x.records[0] === '192.0.2.1')).toBe(true);
    expect(peak).toBe(2);
    expect(s.queries).toHaveLength(6);
    expect(internals(r)).toEqual({ scopes: 0, active: 0, queued: 0, pending: 0 });
  });

  it('is unlimited by default', async () => {
    let inflight = 0;
    let peak = 0;
    const s = await dnsServer(async (q) => {
      inflight++;
      peak = Math.max(peak, inflight);
      await delay(30);
      inflight--;
      return answerA(q);
    });
    const r = resolverFor([s.server]);
    await Promise.all(Array.from({ length: 20 }, (_, i) => r.resolve(`h${i}.example`, 'A')));
    expect(peak).toBe(20);
    expect(r.kernel.getOptions().maxConcurrent).toBe(Number.POSITIVE_INFINITY);
  });

  it('times out queued queries (the wait counts towards the timeout)', async () => {
    const s = await dnsServer(drop);
    const r = resolverFor([s.server], { maxConcurrent: 1, timeout: 300 });
    const first = r.resolve('one.example', 'A');
    await until(() => s.queries.length === 1);
    const started = Date.now();
    const err = await rejection(r.resolve('two.example', 'A', { timeout: 50 }));
    expect(err.code).toBe(DnsErrorCode.TIMEOUT);
    expect(err.domain).toBe('two.example');
    expect(Date.now() - started).toBeLessThan(250);
    expect((await rejection(first)).code).toBe(DnsErrorCode.TIMEOUT);
    expect(s.queries).toHaveLength(1);
    expect(internals(r)).toMatchObject({ active: 0, queued: 0 });
  });

  it('lets queued queries be aborted', async () => {
    const s = await dnsServer(drop);
    const r = resolverFor([s.server], { maxConcurrent: 1, timeout: 2000 });
    const first = r.resolve('one.example', 'A');
    await until(() => s.queries.length === 1);
    const controller = new AbortController();
    const second = r.resolve('two.example', 'A', { signal: controller.signal });
    await delay(10);
    expect(internals(r).queued).toBe(1);
    controller.abort();
    expect((await rejection(second)).code).toBe(DnsErrorCode.ABORTED);
    expect(internals(r).queued).toBe(0);
    await r.destroy();
    expect((await rejection(first)).code).toBe(DnsErrorCode.DESTROYED);
    expect(s.queries).toHaveLength(1);
  });

  it('gives the remaining time budget to a query that waited', async () => {
    const s = await dnsServer(async (q) => {
      if (q.name === 'slow.example') await delay(120);
      return q.name === 'dropped.example' ? { drop: true } : answerA(q);
    });
    const r = resolverFor([s.server], { maxConcurrent: 1, timeout: 200 });
    const slow = r.resolve('slow.example', 'A');
    await until(() => s.queries.length === 1);
    const started = Date.now();
    const err = await rejection(r.resolve('dropped.example', 'A'));
    await slow;
    // Waited ~120 ms for the slot, then only the rest of the 200 ms timeout
    expect(err.code).toBe(DnsErrorCode.TIMEOUT);
    expect(Date.now() - started).toBeLessThan(330);
  });

  it('does not use a slot for cache hits', async () => {
    const s = await dnsServer(drop);
    const r = resolverFor([s.server], { maxConcurrent: 1, cache: true, timeout: 2000 });
    (
      r as unknown as { _cacheResult: (k: string, rec: unknown[], ttl: number) => void }
    )._cacheResult('cached.example:A', ['192.0.2.9'], 60);
    const inFlight = r.resolve('one.example', 'A');
    await until(() => s.queries.length === 1);
    expect((await r.resolve('cached.example', 'A')).records).toEqual(['192.0.2.9']);
    await r.destroy();
    await rejection(inFlight);
  });

  it('rejects invalid values', () => {
    for (const value of [0, -1, 0.5, Number.NaN, '2' as unknown as number]) {
      expect(() => createResolver({ maxConcurrent: value })).toThrow(ValidationError);
    }
    expect(createResolver({ maxConcurrent: 2.9 }).kernel.getOptions().maxConcurrent).toBe(2);
  });
});

describe('healthCheck()', () => {
  it('probes every server and reports status and latency', async () => {
    const good = await dnsServer(() => ({ answers: [] }));
    const dead = `127.0.0.1:${await unusedPort()}`;
    const r = resolverFor([dead, good.server], { timeout: 5000 });

    const report = await r.healthCheck({ timeout: 100 });
    expect(report).toHaveLength(2);
    expect(report[0]).toMatchObject({ server: dead, healthy: false });
    expect(report[0]!.error).toBeInstanceOf(DnsError);
    expect(report[0]!.latency).toBeGreaterThanOrEqual(90);
    expect(report[1]).toEqual({ server: good.server, healthy: true, latency: expect.any(Number) });

    // Default probe: root zone NS
    expect(good.queries[0]).toMatchObject({ name: '', type: T.NS });

    // Unhealthy servers are skipped by failover until they recover
    expect(getResolverHealth(r.kernel, dead)).toBe(false);
    expect((await r.resolve('example.com', 'NS')).resolver).toBe(good.server);
  });

  it('marks a recovered server healthy again', async () => {
    let fail = true;
    const s = await dnsServer(() => (fail ? { rcode: 2 } : { answers: [] }));
    const other = await dnsServer(() => ({ answers: [] }));
    const r = resolverFor([s.server, other.server]);

    const [bad] = await r.healthCheck();
    expect(bad).toMatchObject({ healthy: false });
    expect(bad!.error!.code).toBe(DnsErrorCode.SERVFAIL);
    expect(r.kernel.context.customState.failed.has(s.server)).toBe(true);

    fail = false;
    const [ok] = await r.healthCheck();
    expect(ok!.healthy).toBe(true);
    expect(r.kernel.context.customState.failed.has(s.server)).toBe(false);
    expect(getResolverHealth(r.kernel, s.server)).toBe(true);
  });

  it('treats NXDOMAIN as healthy and REFUSED as unhealthy', async () => {
    const nx = await dnsServer(() => ({ rcode: 3 }));
    const refused = await dnsServer(() => ({ rcode: 5 }));
    const report = await resolverFor([nx.server, refused.server]).healthCheck({
      name: 'probe.example',
      type: 'A',
    });
    expect(report[0]!.healthy).toBe(true);
    expect(report[1]!.healthy).toBe(false);
    expect(report[1]!.error!.code).toBe(DnsErrorCode.UNKNOWN);
    expect(report[1]!.error!.message).toContain('REFUSED');
    expect(nx.queries[0]).toMatchObject({ name: 'probe.example', type: T.A });
  });

  it('uses the healthCheck option for name, type and timeout', async () => {
    const s = await dnsServer(() => ({ answers: [] }));
    const r = resolverFor([s.server], {
      healthCheck: { enabled: false, name: 'Health.Example.', type: 'SOA', timeout: 50 },
    });
    await r.healthCheck();
    expect(s.queries[0]).toMatchObject({ name: 'health.example', type: T.SOA });
  });

  it('works over TCP and DoH (DoH does not touch the UDP server health)', async () => {
    const s = await dnsServer(() => ({ answers: [] }));
    expect((await resolverFor([s.server], { type: 'tcp' }).healthCheck())[0]!.healthy).toBe(true);
    expect(s.queries[0]!.transport).toBe('tcp');

    const d = await dohServer(() => ({ answers: [] }));
    const doh = resolverFor(['192.0.2.53'], { type: 'doh', server: d.url });
    expect(await doh.healthCheck()).toEqual([
      { server: d.url, healthy: true, latency: expect.any(Number) },
    ]);
    const broken = await dohServer(() => ({ answers: [] }), { status: 502 });
    const report = await resolverFor(['192.0.2.53'], {
      type: 'doh',
      server: broken.url,
    }).healthCheck();
    expect(report[0]!.healthy).toBe(false);
    expect(report[0]!.error!.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(getResolverHealth(doh.kernel, '192.0.2.53')).toBe(true);
  });

  it('probes the default DoH endpoint when no server is set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const [entry] = await resolverFor([], { type: 'doh' }).healthCheck();
    expect(entry).toMatchObject({ server: 'https://1.1.1.1/dns-query', healthy: false });
    expect(entry!.error!.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(fetchSpy.mock.calls[0]![0]).toBe('https://1.1.1.1/dns-query');
  });

  it('rejects invalid probe names and types', async () => {
    const r = resolverFor(['192.0.2.53']);
    expect((await rejection(r.healthCheck({ name: 'bad..name' }))).code).toBe(
      DnsErrorCode.INVALID_QUERY
    );
    expect((await rejection(r.healthCheck({ type: 'BOGUS' as never }))).code).toBe(
      DnsErrorCode.INVALID_QUERY
    );
    expect(() => createResolver({ healthCheck: { name: 'bad..name' } })).toThrow(DnsError);
  });

  it('can be aborted', async () => {
    const s = await dnsServer(drop);
    const r = resolverFor([s.server]);
    expect((await rejection(r.healthCheck({ signal: AbortSignal.abort() }))).code).toBe(
      DnsErrorCode.ABORTED
    );
    expect(s.queries).toHaveLength(0);

    const controller = new AbortController();
    const pending = r.healthCheck({ signal: controller.signal, timeout: 5000 });
    await until(() => s.queries.length === 1);
    controller.abort();
    expect((await rejection(pending)).code).toBe(DnsErrorCode.ABORTED);
    expect(getResolverHealth(r.kernel, s.server)).toBe(true);
    expect(internals(r).scopes).toBe(0);
  });

  it('runs periodically in the background when enabled, without keeping the process alive', async () => {
    const s = await dnsServer(async () => {
      await delay(40);
      return { answers: [] };
    });
    const r = resolverFor([s.server], { healthCheck: { interval: 10, timeout: 500 } });
    const timer = (r as unknown as { _healthTimer: NodeJS.Timeout })._healthTimer;
    expect(timer.hasRef()).toBe(false);

    await until(() => s.queries.length >= 2);
    // Overlapping ticks are skipped: one probe at a time
    expect(s.queries.length).toBeLessThan(5);
    await r.destroy();
    const seen = s.queries.length;
    await delay(80);
    expect(s.queries.length).toBeLessThanOrEqual(seen + 1);
    expect((r as unknown as { _healthTimer: unknown })._healthTimer).toBeUndefined();
  });

  it('uses a 30 s interval for `true` and stays off by default or when disabled', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    resolverFor(['192.0.2.53'], { healthCheck: true });
    resolverFor(['192.0.2.53'], { healthCheck: { interval: 0 } });
    expect(spy.mock.calls.map((c) => c[1])).toEqual([30_000, 30_000]);

    spy.mockClear();
    resolverFor(['192.0.2.53']);
    resolverFor(['192.0.2.53'], { healthCheck: false });
    resolverFor(['192.0.2.53'], { healthCheck: { enabled: false } });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('metrics plugin timers', () => {
  it('leaves no timer entries after many queries on every path', async () => {
    const s = await dnsServer((q) => {
      if (q.name.startsWith('ok')) return answerA(q);
      if (q.name.startsWith('nx')) return { rcode: 3 };
      if (q.name.startsWith('fail')) return { rcode: 2 };
      return { drop: true };
    });
    const r = resolverFor([s.server], { timeout: 2000, maxConcurrent: 16 });
    r.kernel.use(metricsPlugin);
    const timers = r.kernel.getState('timers' as never) as unknown as Map<string, unknown>;

    const aborter = new AbortController();
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      calls.push(r.resolve(`ok${i}.example`, 'A'));
      calls.push(r.resolve(`nx${i}.example`, 'A').catch((e) => e));
      if (i % 4 === 0) calls.push(r.resolve(`fail${i}.example`, 'A').catch((e) => e));
      if (i % 8 === 0)
        calls.push(r.resolve(`timeout${i}.example`, 'A', { timeout: 50 }).catch((e) => e));
      if (i % 8 === 4)
        calls.push(r.resolve(`abort${i}.example`, 'A', { signal: aborter.signal }).catch((e) => e));
    }
    await until(() => timers.size > 0);
    setTimeout(() => aborter.abort(), 5);
    const results = await Promise.all(calls);

    const codes = new Set(results.filter((x) => x instanceof DnsError).map((x) => x.code));
    expect(codes).toEqual(
      new Set([
        DnsErrorCode.NXDOMAIN,
        DnsErrorCode.SERVFAIL,
        DnsErrorCode.TIMEOUT,
        DnsErrorCode.ABORTED,
      ])
    );
    await delay(0);
    expect(timers.size).toBe(0);
    expect(getMetrics(r.kernel, 'query-duration').length).toBeGreaterThanOrEqual(40);
    expect(internals(r)).toEqual({ scopes: 0, active: 0, queued: 0, pending: 0 });
  });

  it('emits query-end for every query', async () => {
    const s = await dnsServer((q) => (q.name === 'nx.example' ? { rcode: 3 } : answerA(q)));
    const r = resolverFor([s.server]);
    const ends: { queryId: number; error?: unknown }[] = [];
    r.kernel.on('query-end', (data) => {
      ends.push(data as { queryId: number; error?: unknown });
    });
    await r.resolve('example.com', 'A');
    await rejection(r.resolve('nx.example', 'A'));
    expect(ends).toHaveLength(2);
    expect(ends[0]!.error).toBeUndefined();
    expect((ends[1]!.error as DnsError).code).toBe(DnsErrorCode.NXDOMAIN);
  });
});
