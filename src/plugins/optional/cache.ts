/**
 * Cache Plugin
 *
 * TTL-aware response caching with LRU eviction.
 *
 * @module
 */

import type { DnsPlugin, CacheOptions, QueryOptions } from '../../types.js';
import type { DnsKernel, DnsKernelContext, PluginKernel } from '../../kernel.js';

/**
 * Cache entry.
 *
 * @internal
 */
interface CacheEntry<T = unknown> {
  /** Cached value */
  value: T;
  /** Entry creation timestamp */
  createdAt: number;
  /** Entry expiration timestamp */
  expiresAt: number;
}

/**
 * Cache plugin state.
 *
 * @internal
 */
interface CachePluginState {
  /** Cache storage */
  cache: Map<string, CacheEntry>;
  /** Access order for LRU */
  accessOrder: string[];
  /** Maximum cache size */
  maxSize: number;
  /** Minimum TTL in seconds */
  minTtl: number;
  /** Maximum TTL in seconds */
  maxTtl: number;
  /** Respect DNS TTL */
  respectTtl: boolean;
  /** Cache statistics */
  stats: {
    hits: number;
    misses: number;
    evictions: number;
  };
}

/** A kernel with the cache plugin state. */
type CacheKernel = DnsKernel<CachePluginState>;

/**
 * Default cache options.
 *
 * @internal
 */
const DEFAULT_OPTIONS: Required<CacheOptions> = {
  enabled: true,
  maxSize: 1000,
  respectTtl: true,
  minTtl: 60,
  maxTtl: 86400,
};

/**
 * Cache plugin.
 *
 * Provides intelligent caching with TTL-aware expiration.
 *
 * @example
 * ```typescript
 * import { cachePlugin } from '@oxog/dns/plugins';
 *
 * kernel.use(cachePlugin);
 * ```
 */
export const cachePlugin: DnsPlugin<CachePluginState & DnsKernelContext> = {
  name: 'cache',
  version: '1.0.0',

  install(kernel: CacheKernel) {
    const options = kernel.context.options.cache;

    if (!options || (typeof options === 'object' && !options.enabled)) {
      return; // Cache disabled
    }

    const opts = typeof options === 'boolean' ? DEFAULT_OPTIONS : { ...DEFAULT_OPTIONS, ...options };

    // Never take over state that someone else owns: a DnsResolver keeps its
    // own cache and statistics under these keys, and replacing them broke
    // `getStats()` and the built-in cache.
    if (kernel.getState('cache') !== undefined || kernel.getState('stats') !== undefined) {
      throw new Error(
        'the kernel already has "cache"/"stats" state (a DnsResolver has a built-in cache: use its `cache` option)',
      );
    }

    // Initialize state
    kernel.setState('cache', new Map());
    kernel.setState('accessOrder', []);
    kernel.setState('maxSize', opts.maxSize);
    kernel.setState('minTtl', opts.minTtl);
    kernel.setState('maxTtl', opts.maxTtl);
    kernel.setState('respectTtl', opts.respectTtl);
    kernel.setState('stats', { hits: 0, misses: 0, evictions: 0 });

    // Listen for query events to check cache
    kernel.on('query', async (event) => {
      const { query } = event as { query: { name: string; type: string; options?: QueryOptions } };

      // Skip cache if requested
      if (query.options?.noCache) {
        await kernel.emit('cache-miss', { key: `${query.name}:${query.type}` });
        return;
      }

      const cache = kernel.getState('cache');
      /* v8 ignore next */
      if (!cache) return;

      const key = `${query.name}:${query.type}`;
      const entry = cache.get(key);

      if (!entry) {
        await kernel.emit('cache-miss', { key });
        return;
      }

      // Check expiration
      if (Date.now() > entry.expiresAt) {
        cache.delete(key);
        await kernel.emit('cache-miss', { key });
        return;
      }

      // Update access order
      const accessOrder = kernel.getState('accessOrder') as string[];
      const index = accessOrder.indexOf(key);
      if (index > -1) {
        accessOrder.splice(index, 1);
      }
      accessOrder.push(key);

      // Update stats
      const stats = kernel.getState('stats') as { hits: number; misses: number; evictions: number };
      stats.hits++;

      await kernel.emit('cache-hit', { key, value: entry.value });
    });

    // Listen for parsed response events to cache results
    kernel.on(
      'parsed-response',
      (event) => {
        const data = event as { query: { name: string; type: string }; records: unknown[]; ttl: number };
        const cache = kernel.getState('cache');
        /* v8 ignore next */
        if (!cache) return;

        const key = `${data.query.name}:${data.query.type}`;
        const respectTtl = kernel.getState('respectTtl') as boolean;
        const minTtl = kernel.getState('minTtl') as number;
        const maxTtl = kernel.getState('maxTtl') as number;
        const maxSize = kernel.getState('maxSize') as number;

        // Calculate TTL
        let ttl = data.ttl;
        if (respectTtl) {
          ttl = Math.max(minTtl, Math.min(maxTtl, ttl));
        } else {
          ttl = maxTtl;
        }

        // Create cache entry
        const entry: CacheEntry = {
          value: data.records,
          createdAt: Date.now(),
          expiresAt: Date.now() + ttl * 1000,
        };

        // Check cache size
        if (cache.size >= maxSize && !cache.has(key)) {
          // Evict least recently used
          const accessOrder = kernel.getState('accessOrder') as string[];
          const lruKey = accessOrder.shift();
          if (lruKey) {
            cache.delete(lruKey);
            const stats = kernel.getState('stats') as { hits: number; misses: number; evictions: number };
            stats.evictions++;
          }
        }

        // Store entry
        cache.set(key, entry);

        // Update access order
        const accessOrder = kernel.getState('accessOrder') as string[];
        const index = accessOrder.indexOf(key);
        if (index > -1) {
          accessOrder.splice(index, 1);
        }
        accessOrder.push(key);

        // Update stats
        const stats = kernel.getState('stats') as { hits: number; misses: number; evictions: number };
        stats.misses++;
      },
    );
  },

  onDestroy() {
    // Cleanup handled by kernel
  },
};

/**
 * Get a value from the cache. Counts a hit or a miss in `cacheGetStats()`
 * and marks the entry as recently used.
 *
 * @param kernel - DNS kernel
 * @param key - Cache key
 * @returns Cached value or undefined
 *
 * @example
 * ```typescript
 * const value = cacheGet(kernel, 'example.com:A');
 * ```
 */
export function cacheGet<T = unknown>(
  kernel: PluginKernel,
  key: string,
): T | undefined {
  const cache = (kernel as CacheKernel).getState('cache');
  /* v8 ignore next */
  if (!cache) return undefined;

  const stats = (kernel as CacheKernel).getState('stats');
  const accessOrder = (kernel as CacheKernel).getState('accessOrder');
  const index = accessOrder ? accessOrder.indexOf(key) : -1;
  if (index > -1) accessOrder!.splice(index, 1);

  const entry = cache.get(key);

  // Missing or expired
  if (!entry || Date.now() > entry.expiresAt) {
    cache.delete(key);
    if (stats) stats.misses++;
    return undefined;
  }

  // Hit: mark as most recently used
  if (stats) stats.hits++;
  accessOrder?.push(key);

  return entry.value as T;
}

/**
 * Set a value in the cache.
 *
 * @param kernel - DNS kernel
 * @param key - Cache key
 * @param value - Value to cache
 * @param ttl - Time to live in seconds
 *
 * @example
 * ```typescript
 * cacheSet(kernel, 'example.com:A', records, 3600);
 * ```
 */
export function cacheSet(
  kernel: PluginKernel,
  key: string,
  value: unknown,
  ttl: number,
): void {
  const cache = (kernel as CacheKernel).getState('cache');
  /* v8 ignore next */
  if (!cache) return;

  const maxTtl = (kernel as CacheKernel).getState('maxTtl') as number;
  const entry: CacheEntry = {
    value,
    createdAt: Date.now(),
    expiresAt: Date.now() + Math.min(ttl, maxTtl) * 1000,
  };

  cache.set(key, entry);

  // Update access order
  const accessOrder = (kernel as CacheKernel).getState('accessOrder') as string[];
  const index = accessOrder.indexOf(key);
  if (index > -1) {
    accessOrder.splice(index, 1);
  }
  accessOrder.push(key);
}

/**
 * Delete a value from the cache.
 *
 * @param kernel - DNS kernel
 * @param key - Cache key
 * @returns True if value was deleted
 *
 * @example
 * ```typescript
 * cacheDelete(kernel, 'example.com:A');
 * ```
 */
export function cacheDelete(
  kernel: PluginKernel,
  key: string,
): boolean {
  const cache = (kernel as CacheKernel).getState('cache');
  /* v8 ignore next */
  if (!cache) return false;

  const deleted = cache.delete(key);

  // Update access order
  const accessOrder = (kernel as CacheKernel).getState('accessOrder') as string[];
  const index = accessOrder.indexOf(key);
  if (index > -1) {
    accessOrder.splice(index, 1);
  }

  return deleted;
}

/**
 * Clear all cache entries.
 *
 * @param kernel - DNS kernel
 *
 * @example
 * ```typescript
 * cacheClear(kernel);
 * ```
 */
export function cacheClear(kernel: PluginKernel): void {
  const cache = (kernel as CacheKernel).getState('cache');
  /* v8 ignore next */
  if (!cache) return;

  cache.clear();
  (kernel as CacheKernel).setState('accessOrder', []);
}

/**
 * Get cache statistics.
 *
 * @param kernel - DNS kernel
 * @returns Cache statistics
 *
 * @example
 * ```typescript
 * const stats = cacheGetStats(kernel);
 * console.log(stats); // { hits: 100, misses: 20, evictions: 5, size: 75 }
 * ```
 */
export function cacheGetStats(kernel: PluginKernel): {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
} {
  const cache = (kernel as CacheKernel).getState('cache');
  const stats = (kernel as CacheKernel).getState('stats');

  return {
    hits: stats?.hits ?? 0,
    misses: stats?.misses ?? 0,
    evictions: stats?.evictions ?? 0,
    size: cache?.size ?? 0,
  };
}

/**
 * Clean expired entries from the cache.
 *
 * @param kernel - DNS kernel
 * @returns Number of entries cleaned
 *
 * @example
 * ```typescript
 * const cleaned = cacheClean(kernel);
 * console.log(`Cleaned ${cleaned} expired entries`);
 * ```
 */
export function cacheClean(kernel: PluginKernel): number {
  const cache = (kernel as CacheKernel).getState('cache');
  if (!cache) return 0;

  const now = Date.now();
  let cleaned = 0;

  for (const [key, entry] of cache) {
    if (now > entry.expiresAt) {
      cache.delete(key);
      cleaned++;

      // Update access order
      const accessOrder = (kernel as CacheKernel).getState('accessOrder') as string[];
      const index = accessOrder.indexOf(key);
      if (index > -1) {
        accessOrder.splice(index, 1);
      }
    }
  }

  return cleaned;
}
