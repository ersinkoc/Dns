/**
 * Regression tests for wire-format, parsing and utility bugs fixed in 1.1.0.
 * Each test failed on 1.0.0.
 */

import { describe, it, expect } from 'vitest';
import {
  encodeName,
  decodeName,
  encodeQuery,
  decodeResponse,
  buildQuery,
  parseCAARecord,
  parseRecords,
  bufferToIPv6,
  compressIPv6,
  expandIPv6,
  isValidIPv6,
  ipv6ToReverse,
  ipToReverse,
  ipv6ToBuffer,
  toPunycode,
  createKernel,
  ValidationError,
  type PluginKernel,
} from '../../src/index.js';
import {
  resolverChainPlugin,
  markResolverFailed,
  getNextResolver,
  getResolverHealth,
  addResolver,
  queryBuilderPlugin,
  buildQueryWithKernel,
  retryPlugin,
  getRetryCount,
  cachePlugin,
  cacheSet,
  cacheGet,
} from '../../src/plugins/index.js';
import { parseServerAddress } from '../../src/utils/ip.js';
import { isValidQueryName, toQueryName } from '../../src/utils/domain.js';

describe('encodeName / encodeQuery', () => {
  it('terminates names with the root label', () => {
    expect(encodeName('example.com').toString('hex')).toBe('076578616d706c6503636f6d00');
    expect(encodeName('example.com.').toString('hex')).toBe('076578616d706c6503636f6d00');
    expect(encodeName('.').toString('hex')).toBe('00');
  });

  it('round-trips through decodeName', () => {
    for (const name of ['example.com', 'a.b.c.d', '_sip._tcp.example.org', 'xn--mnchen-3ya.de']) {
      expect(decodeName(encodeName(name), 0)).toEqual([name, encodeName(name).length]);
    }
  });

  it('uses compression pointers from the map and records label offsets', () => {
    const map = new Map<string, number>([['example.com', 12]]);
    expect(encodeName('www.example.com', map).toString('hex')).toBe('03777777c00c');
    expect(map.get('www.example.com')).toBe(0);

    const fresh = new Map<string, number>();
    encodeName('www.example.com', fresh);
    expect([...fresh]).toEqual([
      ['www.example.com', 0],
      ['example.com', 4],
      ['com', 12],
    ]);
  });

  it('rejects names longer than 255 octets on the wire', () => {
    const name = Array.from({ length: 5 }, () => 'a'.repeat(63)).join('.');
    expect(() => encodeName(name)).toThrow(ValidationError);
  });

  it('writes QTYPE and QCLASS as 16-bit fields (CAA = 257)', () => {
    const q = encodeQuery(0x1234, 'example.com', 'CAA');
    expect(q.length).toBe(12 + 13 + 4);
    expect(q.readUInt16BE(q.length - 4)).toBe(257);
    expect(q.readUInt16BE(q.length - 2)).toBe(1);

    const a = buildQuery('example.com', 'A');
    expect(a.subarray(-4).toString('hex')).toBe('00010001');
  });

  it('rejects unsupported record types', () => {
    expect(() => encodeQuery(1, 'example.com', 'ANY' as never)).toThrow(ValidationError);
    expect(() => encodeQuery(1, 'example.com', 'toString' as never)).toThrow(ValidationError);
  });

  it('produces a query that decodes back to the same question', () => {
    const q = encodeQuery(7, 'mail.example.com', 'MX');
    const decoded = decodeResponse(q);
    expect(decoded.questions).toEqual([{ name: 'mail.example.com', type: 15, class_: 1 }]);
  });
});

describe('decodeResponse bounds', () => {
  it('rejects records whose RDLENGTH runs past the end of the message', () => {
    const msg = Buffer.concat([
      Buffer.from('000181800000000100000000', 'hex'),
      Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0, 0, 0, 60, 0x00, 0x08, 1, 2, 3, 4]),
    ]);
    expect(() => decodeResponse(msg)).toThrow('Record data exceeds response length');
  });
});

describe('record parsing', () => {
  it('parses CAA with the RFC 8659 tag-length octet', () => {
    const rdata = Buffer.concat([
      Buffer.from([0x80, 9]),
      Buffer.from('issuewild'),
      Buffer.from(';'),
    ]);
    expect(parseCAARecord(rdata)).toEqual({ critical: true, tag: 'issuewild', value: ';' });
  });

  it('does not throw on truncated CAA data', () => {
    expect(parseCAARecord(Buffer.alloc(0))).toEqual({ critical: false, tag: '', value: '' });
    expect(parseCAARecord(Buffer.from([0, 10, 0x61]))).toEqual({
      critical: false,
      tag: 'a',
      value: '',
    });
  });

  it('joins TXT character-strings and keeps strings after an empty one', () => {
    const txt = Buffer.from([3, 0x61, 0x62, 0x63, 0, 3, 0x64, 0x65, 0x66]);
    const msg = Buffer.concat([
      Buffer.from('000181800001000100000000', 'hex'),
      Buffer.from([1, 0x78, 0, 0, 16, 0, 1]),
      Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 60, 0, txt.length]),
      txt,
    ]);
    expect(parseRecords(msg, decodeResponse(msg), 'TXT')).toEqual(['abcdef']);
  });
});

describe('IPv6 utilities', () => {
  it('keeps the :: of leading/trailing/all-zero runs', () => {
    expect(bufferToIPv6(Buffer.from('00000000000000000000000000000001', 'hex'))).toBe('::1');
    expect(bufferToIPv6(Buffer.from('20010db8000000000000000000000000', 'hex'))).toBe('2001:db8::');
    expect(bufferToIPv6(Buffer.alloc(16))).toBe('::');
    expect(compressIPv6('2001:db8:0:0:1:0:0:1')).toBe('2001:db8::1:0:0:1');
  });

  it('round-trips buffer -> string -> buffer', () => {
    for (const hex of [
      '00000000000000000000000000000001',
      '20010db8000000000000000000000000',
      'fe800000000000000202b3fffe1e8329',
    ]) {
      const buf = Buffer.from(hex, 'hex');
      expect(ipv6ToBuffer(bufferToIPv6(buf)).toString('hex')).toBe(hex);
    }
  });

  it('rejects malformed IPv6 addresses', () => {
    for (const bad of [
      '1::2::3',
      '1:2:3',
      ':::',
      '1:2:3:4:5:6:7:8:9',
      '12345::',
      'g::1',
      ':1:2:3:4:5:6:7',
      'x:1.2.3.4',
      '1.2.3.4',
      '::1.2.3',
    ]) {
      expect(isValidIPv6(bad), bad).toBe(false);
    }
    for (const good of [
      '::',
      '::1',
      '1::',
      '2001:db8::8a2e:370:7334',
      '1:2:3:4:5:6:7:8',
      '::ffff:192.0.2.1',
      '64:ff9b::192.0.2.33',
      '1:2:3:4:5:6:1.2.3.4',
    ]) {
      expect(isValidIPv6(good), good).toBe(true);
    }
  });

  it('expands IPv4-embedded addresses for reverse lookups', () => {
    expect(expandIPv6('::ffff:192.0.2.1')).toBe('0000:0000:0000:0000:0000:ffff:c000:0201');
    expect(ipv6ToReverse('::ffff:1.2.3.4')).toBe(
      '4.0.3.0.2.0.1.0.f.f.f.f.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa'
    );
    expect(() => ipToReverse('1::2::3')).toThrow(ValidationError);
  });
});

describe('server address parsing', () => {
  it('accepts IPs, IPv6 and host names with optional ports', () => {
    expect(parseServerAddress('8.8.8.8')).toEqual({ host: '8.8.8.8', port: 53, family: 4 });
    expect(parseServerAddress('127.0.0.1:5353')).toEqual({
      host: '127.0.0.1',
      port: 5353,
      family: 4,
    });
    expect(parseServerAddress('2606:4700:4700::1111')).toEqual({
      host: '2606:4700:4700::1111',
      port: 53,
      family: 6,
    });
    expect(parseServerAddress('[::1]:5353')).toEqual({ host: '::1', port: 5353, family: 6 });
    expect(parseServerAddress('[::1]')).toEqual({ host: '::1', port: 53, family: 6 });
    expect(parseServerAddress('dns.google')).toEqual({ host: 'dns.google', port: 53, family: 0 });
    expect(parseServerAddress('dns.google:853')).toEqual({
      host: 'dns.google',
      port: 853,
      family: 0,
    });
  });

  it('rejects invalid servers and ports', () => {
    for (const bad of [
      '',
      'invalid server!',
      '1.2.3.4:0',
      '1.2.3.4:65536',
      '[1.2.3.4]:53',
      '[::1]:x',
      'a..b',
      // all-numeric but not IPv4: getaddrinfo would read them as inet_aton shorthand
      '8.8.8.08',
      '1.2.3',
      '127.1:53',
      '1234',
      42 as unknown as string,
    ]) {
      expect(parseServerAddress(bad), String(bad)).toBeUndefined();
    }
  });
});

describe('domain helpers', () => {
  it('toPunycode performs real IDNA conversion', () => {
    expect(toPunycode('münchen.de')).toBe('xn--mnchen-3ya.de');
    expect(toPunycode('müller.com')).toBe('xn--mller-kva.com');
    expect(toPunycode('example.com')).toBe('example.com');
    // Unconvertible input is returned unchanged
    expect(toPunycode('ü:')).toBe('ü:');
  });

  it('isValidQueryName allows underscores but not empty labels', () => {
    expect(isValidQueryName('_dmarc.example.com')).toBe(true);
    expect(isValidQueryName('s1._domainkey.example.com')).toBe(true);
    expect(isValidQueryName('a..b')).toBe(false);
    expect(isValidQueryName('-a.com')).toBe(false);
    expect(isValidQueryName('')).toBe(false);
  });

  it('toQueryName normalizes case, whitespace, IDN and a trailing dot', () => {
    expect(toQueryName(' WWW.Example.COM. ')).toBe('www.example.com');
    expect(toQueryName('MÜNCHEN.de')).toBe('xn--mnchen-3ya.de');
    expect(toQueryName('.')).toBe('.');
  });
});

describe('plugin helpers', () => {
  it('resolver-chain restores health once every server has failed', () => {
    const k = createKernel({ servers: ['10.0.0.1', '10.0.0.2'], rotationStrategy: 'round-robin' });
    k.use(resolverChainPlugin);
    markResolverFailed(k, '10.0.0.1');
    markResolverFailed(k, '10.0.0.2');
    expect(getNextResolver(k)).toBe('10.0.0.1');
    expect(getResolverHealth(k, '10.0.0.2')).toBe(true);
    // Rotation works again instead of being pinned to servers[0]
    expect([getNextResolver(k), getNextResolver(k), getNextResolver(k)]).toEqual([
      '10.0.0.1',
      '10.0.0.2',
      '10.0.0.1',
    ]);
  });

  it('resolver-chain accepts IPv6 and host:port servers', () => {
    const k = createKernel({ servers: ['2001:4860:4860::8888', '127.0.0.1:5353'] });
    expect(() => k.use(resolverChainPlugin)).not.toThrow();
    expect(() => addResolver(k, '[::1]:53')).not.toThrow();
  });

  it('buildQueryWithKernel returns the ID that is on the wire', () => {
    const k = createKernel();
    k.use(queryBuilderPlugin);
    for (let i = 0; i < 3; i++) {
      const [id, buffer] = buildQueryWithKernel(k, 'example.com', 'A');
      expect(buffer.readUInt16BE(0)).toBe(id);
    }
  });

  it('helper functions accept a kernel from createKernel() without casts', () => {
    const k: PluginKernel = createKernel();
    k.use(retryPlugin);
    k.use(cachePlugin);
    expect(getRetryCount(createKernelWith(retryPlugin))).toBe(0);
    expect(cacheGet(k, 'missing')).toBeUndefined();
    cacheSet(k, 'x', 1, 60);
    expect(cacheGet(k, 'x')).toBeUndefined(); // cache disabled by default: no state
  });
});

function createKernelWith(plugin: Parameters<ReturnType<typeof createKernel>['use']>[0]) {
  const k = createKernel();
  k.use(plugin);
  return k;
}
