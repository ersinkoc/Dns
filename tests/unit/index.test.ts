/**
 * Main index tests - dns export
 */

import { describe, it, expect, vi } from 'vitest';
import { dns } from '../../src/index.js';
import { DnsResolver } from '../../src/core/resolver.js';

describe('index.ts exports', () => {
  it('should export dns object', () => {
    expect(dns).toBeDefined();
    expect(typeof dns).toBe('object');
  });

  it('should have resolve method', () => {
    expect(dns.resolve).toBeDefined();
    expect(typeof dns.resolve).toBe('function');
  });

  it('should have reverse method', () => {
    expect(dns.reverse).toBeDefined();
    expect(typeof dns.reverse).toBe('function');
  });

  it('should have reverseAll method', () => {
    expect(dns.reverseAll).toBeDefined();
    expect(typeof dns.reverseAll).toBe('function');
  });

  it('should have createResolver method', () => {
    expect(dns.createResolver).toBeDefined();
    expect(typeof dns.createResolver).toBe('function');
  });

  it('should have clearCache method', () => {
    expect(dns.clearCache).toBeDefined();
    expect(typeof dns.clearCache).toBe('function');
  });

  it('should have getCacheStats method', () => {
    expect(dns.getCacheStats).toBeDefined();
    expect(typeof dns.getCacheStats).toBe('function');
  });

  it('should have getStats method', () => {
    expect(dns.getStats).toBeDefined();
    expect(typeof dns.getStats).toBe('function');
  });

  it('should have getServers method', () => {
    expect(dns.getServers).toBeDefined();
    expect(typeof dns.getServers).toBe('function');
  });

  it('should have destroy method', () => {
    expect(dns.destroy).toBeDefined();
    expect(typeof dns.destroy).toBe('function');
  });

  it('should be instanceof DnsResolver', () => {
    expect(dns).toBeInstanceOf(DnsResolver);
  });

  it('should have unique id', () => {
    expect(dns.id).toBeDefined();
    expect(typeof dns.id).toBe('string');
    expect(dns.id.length).toBeGreaterThan(0);
  });
});

describe('dns.createResolver', () => {
  it('should create new resolver instance', () => {
    const resolver = dns.createResolver();
    expect(resolver).toBeInstanceOf(DnsResolver);
    expect(resolver).not.toBe(dns);
  });

  it('should create resolver with custom options', () => {
    const resolver = dns.createResolver({
      servers: ['9.9.9.9'],
      timeout: 10000,
    });
    expect(resolver).toBeInstanceOf(DnsResolver);
    expect(resolver.getServers()).toEqual(['9.9.9.9']);
  });

  it('should create resolver with cache enabled', () => {
    const resolver = dns.createResolver({
      cache: { enabled: true },
    });
    expect(resolver).toBeInstanceOf(DnsResolver);
  });

  it('should create unique resolvers', () => {
    const r1 = dns.createResolver();
    const r2 = dns.createResolver();
    expect(r1.id).not.toBe(r2.id);
  });
});

// Network behaviour of dns.resolve / dns.reverse / dns.reverseAll is covered
// against a local fake DNS server in dns-default.test.ts.

describe('dns.clearCache', () => {
  it('should clear all cache entries', () => {
    expect(() => dns.clearCache()).not.toThrow();
  });

  it('should clear specific domain and type', () => {
    expect(() => dns.clearCache('example.com', 'A')).not.toThrow();
  });

  it('should handle domain only', () => {
    expect(() => dns.clearCache('example.com')).not.toThrow();
  });
});

describe('dns.getCacheStats', () => {
  it('should return cache stats', () => {
    const stats = dns.getCacheStats();
    expect(stats).toBeDefined();
    expect(typeof stats.hits).toBe('number');
    expect(typeof stats.misses).toBe('number');
    expect(typeof stats.size).toBe('number');
    expect(typeof stats.hitRate).toBe('number');
  });

  it('should have initial cache stats', () => {
    const stats = dns.getCacheStats();
    expect(stats.hits).toBe(0);
    expect(stats.misses).toBe(0);
    expect(stats.size).toBe(0);
    expect(stats.hitRate).toBe(0);
  });
});

describe('dns.getStats', () => {
  it('should return resolver stats', () => {
    const stats = dns.getStats();
    expect(stats).toBeDefined();
    expect(typeof stats.totalQueries).toBe('number');
    expect(typeof stats.successfulQueries).toBe('number');
    expect(typeof stats.failedQueries).toBe('number');
    expect(typeof stats.averageDuration).toBe('number');
  });

  it('should have initial stats', () => {
    const stats = dns.getStats();
    expect(stats.totalQueries).toBe(0);
    expect(stats.successfulQueries).toBe(0);
    expect(stats.failedQueries).toBe(0);
    expect(stats.averageDuration).toBe(0);
  });
});

describe('dns.getServers', () => {
  it('should return default servers', () => {
    const servers = dns.getServers();
    expect(Array.isArray(servers)).toBe(true);
    expect(servers.length).toBeGreaterThan(0);
  });

  it('should contain default DNS servers', () => {
    const servers = dns.getServers();
    expect(servers).toContain('8.8.8.8');
    expect(servers).toContain('1.1.1.1');
  });
});

describe('dns instance methods delegation', () => {
  it('should delegate clearCache to underlying resolver', () => {
    const clearCacheSpy = vi.spyOn(dns as any, 'clearCache');
    dns.clearCache('example.com', 'A');
    expect(clearCacheSpy).toHaveBeenCalledWith('example.com', 'A');
    clearCacheSpy.mockRestore();
  });

  it('should delegate getCacheStats to underlying resolver', () => {
    const stats = dns.getCacheStats();
    expect(stats).toBeDefined();
  });

  it('should delegate getStats to underlying resolver', () => {
    const stats = dns.getStats();
    expect(stats).toBeDefined();
  });

  it('should delegate getServers to underlying resolver', () => {
    const servers = dns.getServers();
    expect(servers).toBeDefined();
  });

  it('should delegate destroy to underlying resolver', async () => {
    // Create a separate resolver to test destroy
    const testResolver = dns.createResolver();
    await expect(testResolver.destroy()).resolves.toBeUndefined();
  });
});

describe('dns edge cases', () => {
  it('should handle rapid cache operations', () => {
    for (let i = 0; i < 10; i++) {
      dns.clearCache(`test${i}.com`, 'A');
    }
    const stats = dns.getCacheStats();
    expect(stats.size).toBe(0);
  });

  it('should handle multiple stat calls', () => {
    const stats1 = dns.getStats();
    const stats2 = dns.getStats();
    expect(stats1).toEqual(stats2);
  });

  it('should reject an invalid record type', async () => {
    await expect(dns.resolve('example.com', 'INVALID' as never)).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
  });
});
