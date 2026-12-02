/**
 * Default `dns` object against a local fake DNS server.
 *
 * Regression: `dns.resolve`, `dns.reverse` and `dns.reverseAll` replaced
 * `resolve` on the default resolver instance and then called
 * `_resolver.resolve` from inside it, i.e. themselves: every call failed with
 * "RangeError: Maximum call stack size exceeded".
 */

import { describe, it, expect, beforeAll, afterAll, expectTypeOf } from 'vitest';
import { dns, DnsResolver, DnsError, DnsErrorCode, ValidationError } from '../../src/index.js';
import { addResolver, getResolvers, removeResolver } from '../../src/plugins/index.js';
import { startFakeDns, rd, T, type FakeDns } from '../helpers/fake-dns-server.js';

let server: FakeDns;

beforeAll(async () => {
  server = await startFakeDns((q) => {
    if (q.name === 'missing.example.com') return { rcode: 3 };
    if (q.type === T.A) return { answers: [{ type: T.A, rdata: rd.a('192.0.2.10') }] };
    if (q.type === T.MX) return { answers: [{ type: T.MX, rdata: rd.mx(5, 'mx.example.com') }] };
    if (q.type === T.PTR && q.name === '8.8.8.8.in-addr.arpa') {
      return {
        answers: [
          { type: T.PTR, rdata: rd.name('dns.google') },
          { type: T.PTR, rdata: rd.name('alias.google') },
        ],
      };
    }
    if (q.type === T.PTR && q.name.endsWith('.ip6.arpa')) {
      return { answers: [{ type: T.PTR, rdata: rd.name('v6.example.net') }] };
    }
    return { answers: [] };
  });
  // Point the default resolver at the fake server via the public plugin API
  for (const s of getResolvers(dns.kernel)) removeResolver(dns.kernel, s);
  addResolver(dns.kernel, server.server);
});

afterAll(async () => {
  await server.close();
});

describe('dns.resolve', () => {
  it('returns just the records', async () => {
    await expect(dns.resolve('example.com', 'A')).resolves.toEqual(['192.0.2.10']);
    await expect(dns.resolve('example.com', 'MX')).resolves.toEqual([
      { priority: 5, exchange: 'mx.example.com' },
    ]);
  });

  it('accepts query options', async () => {
    await expect(
      dns.resolve('example.com', 'A', { noCache: true, timeout: 1000 })
    ).resolves.toEqual(['192.0.2.10']);
  });

  it('is typed as returning the record array', () => {
    expectTypeOf(dns.resolve('example.com', 'A')).resolves.toEqualTypeOf<string[]>();
    expectTypeOf(dns.resolve('example.com', 'MX')).resolves.items.toHaveProperty('priority');
    // `dns` is still usable wherever a DnsResolver is expected
    expectTypeOf(dns).toMatchTypeOf<DnsResolver>();
    expect(dns).toBeInstanceOf(DnsResolver);
  });

  it('propagates DnsError codes', async () => {
    const err = await dns.resolve('missing.example.com', 'A').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DnsError);
    expect((err as DnsError).code).toBe(DnsErrorCode.NXDOMAIN);
  });

  it('rejects invalid input', async () => {
    await expect(dns.resolve('', 'A')).rejects.toBeInstanceOf(DnsError);
    await expect(dns.resolve('.example.com', 'A')).rejects.toBeInstanceOf(DnsError);
    await expect(dns.resolve('example$.com', 'A')).rejects.toBeInstanceOf(DnsError);
  });
});

describe('dns.reverse / dns.reverseAll', () => {
  it('returns the first / all PTR records for IPv4', async () => {
    await expect(dns.reverse('8.8.8.8')).resolves.toBe('dns.google');
    await expect(dns.reverseAll('8.8.8.8')).resolves.toEqual(['dns.google', 'alias.google']);
  });

  it('builds the nibble-reversed ip6.arpa name for IPv6', async () => {
    await expect(dns.reverse('2001:db8::1')).resolves.toBe('v6.example.net');
    expect(server.queries.at(-1)!.name).toBe(
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa'
    );
  });

  it("returns '' / [] when there is no PTR record", async () => {
    await expect(dns.reverse('192.0.2.1')).resolves.toBe('');
    await expect(dns.reverseAll('192.0.2.1')).resolves.toEqual([]);
  });

  it('rejects invalid IP addresses with ValidationError', async () => {
    await expect(dns.reverse('')).rejects.toBeInstanceOf(ValidationError);
    await expect(dns.reverse('not-an-ip')).rejects.toBeInstanceOf(ValidationError);
    await expect(dns.reverseAll('1::2::3')).rejects.toBeInstanceOf(ValidationError);
  });
});
