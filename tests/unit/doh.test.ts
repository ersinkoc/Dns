/**
 * DNS-over-HTTPS (DoH) plugin tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DnsKernel } from '../../src/kernel.js';
import {
  dohPlugin,
  dohQuery,
  dohQueryGet,
  dohSetServer,
  dohGetServer,
  dohSetHeader,
  dohGetConfig,
} from '../../src/plugins/optional/doh.js';
import { encodeQuery } from '../../src/core/wire.js';
import { DnsError } from '../../src/errors.js';
import { DnsErrorCode } from '../../src/types.js';

// A fetch that never answers on its own: it only settles when its signal aborts
function hangingFetch() {
  return vi.spyOn(global, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => {
          const error = new Error('This operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      })
  );
}

// Each test spies on fetch afresh; restore so mock.calls never leak between tests
afterEach(() => {
  vi.restoreAllMocks();
});

describe('DoH Plugin', () => {
  let kernel: DnsKernel;

  beforeEach(() => {
    kernel = new DnsKernel({});
  });

  it('should install DoH plugin', () => {
    expect(() => kernel.use(dohPlugin)).not.toThrow();
  });

  it('should have plugin name and version', () => {
    expect(dohPlugin.name).toBe('doh');
    expect(dohPlugin.version).toBe('1.0.0');
  });
});

describe('DoH Plugin State', () => {
  it('should initialize with default Cloudflare server', () => {
    const kernel = new DnsKernel({});
    kernel.use(dohPlugin);

    expect(kernel.getState('server')).toBe('https://1.1.1.1/dns-query');
    expect(kernel.getState('timeout')).toBe(5000);
    expect(kernel.getState('headers')).toBeDefined();
  });

  it('should use Cloudflare server when type is doh', () => {
    const kernel = new DnsKernel({ type: 'doh' });
    kernel.use(dohPlugin);

    expect(kernel.getState('server')).toBe('https://1.1.1.1/dns-query');
  });

  it('should initialize with custom server from options', () => {
    const customServer = 'https://custom-doh.example.com/dns-query';
    const kernel = new DnsKernel({ server: customServer });
    kernel.use(dohPlugin);

    expect(kernel.getState('server')).toBe(customServer);
  });

  it('should initialize with custom timeout', () => {
    const kernel = new DnsKernel({ timeout: 10000 });
    kernel.use(dohPlugin);

    expect(kernel.getState('timeout')).toBe(10000);
  });

  it('should initialize with default headers', () => {
    const kernel = new DnsKernel({});
    kernel.use(dohPlugin);

    const headers = kernel.getState('headers') as Record<string, string>;
    expect(headers['Accept']).toBe('application/dns-message');
    expect(headers['Content-Type']).toBe('application/dns-message');
  });
});

describe('DoH Server Management', () => {
  let kernel: DnsKernel;

  beforeEach(() => {
    kernel = new DnsKernel({});
    kernel.use(dohPlugin);
  });

  it('should set DoH server', () => {
    dohSetServer(kernel, 'https://dns.google/dns-query');
    expect(dohGetServer(kernel)).toBe('https://dns.google/dns-query');
  });

  it('should get DoH server', () => {
    const server = dohGetServer(kernel);
    expect(server).toBe('https://1.1.1.1/dns-query');
  });

  it('should allow changing server multiple times', () => {
    dohSetServer(kernel, 'https://server1.com/dns-query');
    expect(dohGetServer(kernel)).toBe('https://server1.com/dns-query');

    dohSetServer(kernel, 'https://server2.com/dns-query');
    expect(dohGetServer(kernel)).toBe('https://server2.com/dns-query');
  });
});

describe('DoH Headers', () => {
  let kernel: DnsKernel;

  beforeEach(() => {
    kernel = new DnsKernel({});
    kernel.use(dohPlugin);
  });

  it('should set custom header', () => {
    dohSetHeader(kernel, 'X-Custom', 'custom-value');

    const config = dohGetConfig(kernel);
    expect(config.headers['X-Custom']).toBe('custom-value');
  });

  it('should overwrite existing header', () => {
    dohSetHeader(kernel, 'Accept', 'application/json');

    const config = dohGetConfig(kernel);
    expect(config.headers['Accept']).toBe('application/json');
  });

  it('should set multiple custom headers', () => {
    dohSetHeader(kernel, 'X-First', 'first');
    dohSetHeader(kernel, 'X-Second', 'second');

    const config = dohGetConfig(kernel);
    expect(config.headers['X-First']).toBe('first');
    expect(config.headers['X-Second']).toBe('second');
  });
});

describe('DoH Configuration', () => {
  it('should get complete DoH config', () => {
    const kernel = new DnsKernel({ timeout: 3000 });
    kernel.use(dohPlugin);
    dohSetServer(kernel, 'https://dns.quad9.net/dns-query');
    dohSetHeader(kernel, 'X-Test', 'test');

    const config = dohGetConfig(kernel);
    expect(config.server).toBe('https://dns.quad9.net/dns-query');
    expect(config.timeout).toBe(3000);
    expect(config.headers['Accept']).toBe('application/dns-message');
    expect(config.headers['X-Test']).toBe('test');
  });
});

describe('DoH Plugin Lifecycle', () => {
  it('should handle onInit hook', async () => {
    const kernel = new DnsKernel({});
    kernel.use(dohPlugin);
    await kernel.init();

    // Plugin should be initialized
    expect(kernel.context.initialized.has('doh')).toBe(true);
  });

  it('should handle onDestroy hook', async () => {
    const kernel = new DnsKernel({});
    kernel.use(dohPlugin);
    await kernel.init();
    await kernel.destroy();

    expect(kernel.context.plugins.size).toBe(0);
  });
});

// Answers the posted (or GET ?dns=) query like a DoH server: same ID and
// question, QR set, no records
function answeringFetch(
  overrides: { status?: number; contentType?: string; idDelta?: number; extra?: number } = {}
) {
  return vi.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const query = init?.body
      ? Buffer.from(init.body as Uint8Array)
      : Buffer.from(new URL(url).searchParams.get('dns')!, 'base64url');
    const reply = Buffer.concat([query, Buffer.alloc(overrides.extra ?? 0)]);
    reply.writeUInt16BE((query.readUInt16BE(0) + (overrides.idDelta ?? 0)) & 0xffff, 0);
    reply.writeUInt16BE(0x8180, 2);
    return new Response(reply, {
      status: overrides.status ?? 200,
      headers: { 'Content-Type': overrides.contentType ?? 'application/dns-message' },
    });
  });
}

describe('dohQuery function', () => {
  let kernel: DnsKernel;
  const query = encodeQuery(0x1234, 'example.com', 'A');

  beforeEach(() => {
    kernel = new DnsKernel({});
    kernel.use(dohPlugin);
  });

  it('should send POST request to DoH server and return the matching answer', async () => {
    const fetchSpy = answeringFetch();
    dohSetHeader(kernel, 'Authorization', 'Bearer x');
    const result = await dohQuery(kernel, query);

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://1.1.1.1/dns-query',
      expect.objectContaining({
        method: 'POST',
        body: query,
        headers: {
          Authorization: 'Bearer x',
          Accept: 'application/dns-message',
          'Content-Type': 'application/dns-message',
        },
      })
    );
    expect(result).toBeInstanceOf(Buffer);
    expect(result.readUInt16BE(0)).toBe(0x1234);
  });

  it('should reject HTTP errors, other content types, foreign IDs and oversized bodies', async () => {
    const cases: [Parameters<typeof answeringFetch>[0], string][] = [
      [{ status: 500 }, 'DoH request failed: 500'],
      [{ contentType: 'text/html' }, 'content-type "text/html"'],
      [{ idDelta: 1 }, 'does not match the query'],
      [{ extra: 70_000 }, 'larger than 65535 bytes'],
    ];
    for (const [overrides, message] of cases) {
      answeringFetch(overrides);
      const error = (await dohQuery(kernel, query).catch((e: unknown) => e)) as DnsError;
      expect(error).toBeInstanceOf(DnsError);
      expect(error.code).toBe(DnsErrorCode.NETWORK_ERROR);
      expect(error.message).toContain(message);
      vi.restoreAllMocks();
    }
  });

  it('should time out (TIMEOUT) and abort a POST request that outlasts the timeout', async () => {
    const fetchSpy = hangingFetch();
    const error = (await dohQuery(kernel, query, { timeout: 5 }).catch(
      (e: unknown) => e
    )) as DnsError;
    expect(error.code).toBe(DnsErrorCode.TIMEOUT);
    expect(error.message).toBe('Query timed out after 5ms: example.com A');
    expect(fetchSpy.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });

  it('should name the root in errors of root queries', async () => {
    hangingFetch();
    const root = encodeQuery(1, '.', 'NS');
    await expect(dohQuery(kernel, root, { timeout: 5 })).rejects.toThrow(
      'Query timed out after 5ms: . NS'
    );
  });

  it('should support cancellation through options.signal', async () => {
    hangingFetch();
    const controller = new AbortController();
    const pending = dohQuery(kernel, query, { signal: controller.signal });
    controller.abort();
    expect(((await pending.catch((e: unknown) => e)) as DnsError).code).toBe(DnsErrorCode.ABORTED);
  });

  it('should wrap fetch failures as NETWORK_ERROR', async () => {
    vi.spyOn(global, 'fetch').mockRejectedValueOnce(new Error('Network error'));
    const error = (await dohQuery(kernel, query).catch((e: unknown) => e)) as DnsError;
    expect(error.code).toBe(DnsErrorCode.NETWORK_ERROR);
    expect(error.cause?.message).toBe('Network error');
  });

  it('should reject a queryBuffer that is not a DNS query', async () => {
    const fetchSpy = answeringFetch();
    const error = (await dohQuery(kernel, Buffer.from([0x00, 0x01])).catch(
      (e: unknown) => e
    )) as DnsError;
    expect(error.code).toBe(DnsErrorCode.INVALID_QUERY);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('dohQueryGet function', () => {
  let kernel: DnsKernel;
  const query = encodeQuery(0xfbef, 'example.com', 'A');

  beforeEach(() => {
    kernel = new DnsKernel({});
    kernel.use(dohPlugin);
  });

  it('should send GET request with base64url encoded query', async () => {
    const fetchSpy = answeringFetch();
    const result = await dohQueryGet(kernel, query);

    expect(fetchSpy).toHaveBeenCalledWith(
      `https://1.1.1.1/dns-query?dns=${query.toString('base64url')}`,
      expect.objectContaining({
        method: 'GET',
        headers: { Accept: 'application/dns-message' },
      })
    );
    expect(fetchSpy.mock.calls[0]![1]!.body).toBeUndefined();
    expect(result.readUInt16BE(0)).toBe(0xfbef);
  });

  it('should correctly encode base64url (replace +, /, =)', async () => {
    const fetchSpy = answeringFetch();
    // ID 0xfbef + flags encode to "-+..." in base64
    await dohQueryGet(kernel, query);
    const dnsParam = (fetchSpy.mock.calls[0]![0] as string).split('?dns=')[1]!;
    expect(dnsParam).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(dnsParam.startsWith('--8')).toBe(true);
  });

  it('should append dns= with & when the server URL already has a query', async () => {
    const fetchSpy = answeringFetch();
    for (const server of [
      'https://doh.test/q?ct=1',
      'https://doh.test/q?',
      'https://doh.test/q?a=1&',
    ]) {
      dohSetServer(kernel, server);
      await dohQueryGet(kernel, query);
    }
    const urls = fetchSpy.mock.calls.map((c) => c[0] as string);
    const dns = query.toString('base64url');
    expect(urls).toEqual([
      `https://doh.test/q?ct=1&dns=${dns}`,
      `https://doh.test/q?dns=${dns}`,
      `https://doh.test/q?a=1&dns=${dns}`,
    ]);
  });

  it('should reject HTTP errors and mismatched answers like dohQuery', async () => {
    answeringFetch({ status: 404 });
    await expect(dohQueryGet(kernel, query)).rejects.toThrow('DoH request failed: 404');
    vi.restoreAllMocks();
    answeringFetch({ idDelta: 3 });
    await expect(dohQueryGet(kernel, query)).rejects.toThrow('does not match the query');
  });

  it('should time out (TIMEOUT) and abort a GET request that outlasts the timeout', async () => {
    const fetchSpy = hangingFetch();
    const error = (await dohQueryGet(kernel, query, { timeout: 5 }).catch(
      (e: unknown) => e
    )) as DnsError;
    expect(error.code).toBe(DnsErrorCode.TIMEOUT);
    expect(fetchSpy.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });

  it('should use the plugin timeout when options.timeout is not set', async () => {
    kernel = new DnsKernel({ timeout: 7 });
    kernel.use(dohPlugin);
    hangingFetch();
    const error = (await dohQueryGet(kernel, query).catch((e: unknown) => e)) as DnsError;
    expect(error.message).toContain('after 7ms');
  });
});

describe('DoH Default Servers', () => {
  it('should support Google DoH server', () => {
    const kernel = new DnsKernel({});
    kernel.use(dohPlugin);
    dohSetServer(kernel, 'https://dns.google/dns-query');

    expect(dohGetServer(kernel)).toBe('https://dns.google/dns-query');
  });

  it('should support Quad9 DoH server', () => {
    const kernel = new DnsKernel({});
    kernel.use(dohPlugin);
    dohSetServer(kernel, 'https://dns.quad9.net/dns-query');

    expect(dohGetServer(kernel)).toBe('https://dns.quad9.net/dns-query');
  });
});
