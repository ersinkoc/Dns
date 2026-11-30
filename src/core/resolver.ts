/**
 * DNS Resolver Core
 *
 * Main resolver implementation using the micro-kernel architecture.
 *
 * @module
 */

import type {
  RecordType,
  ResolverOptions,
  QueryOptions,
  DnsResponse,
  RecordTypeMap,
  CacheStats,
  ResolverStats,
  DnsQuery,
  SrvRecord,
  CacheOptions,
  DnssecOptions,
} from '../types.js';
import { RECORD_TYPE_VALUES, DnsErrorCode } from '../types.js';
import { DnsKernel } from '../kernel.js';
import { DnsError } from '../errors.js';
import { isValidQueryName, toQueryName } from '../utils/domain.js';
import { expandIPv6, parseServerAddress, type ServerAddress } from '../utils/ip.js';
import { encodeQuery, decodeResponse } from './wire.js';
import { parseRecords, getMinTtl, sortSRVRecords } from './parser.js';
import { recordParserPlugin } from '../plugins/core/record-parser.js';
import { resolverChainPlugin, getNextResolver, markResolverFailed } from '../plugins/core/resolver-chain.js';
import { queryBuilderPlugin } from '../plugins/core/query-builder.js';
import { randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';

/** Default DoH endpoint used when `type: 'doh'` is set without `server`. */
const DEFAULT_DOH_SERVER = 'https://1.1.1.1/dns-query';

/** QR (response) flag. */
const FLAG_QR = 0x8000;
/** TC (truncated) flag. */
const FLAG_TC = 0x0200;
/** AD (authenticated data) flag. */
const FLAG_AD = 0x0020;

/** Names of non-zero RCODEs (RFC 1035 / RFC 6895). */
const RCODE_NAMES: Record<number, string> = {
  1: 'FORMERR',
  4: 'NOTIMP',
  5: 'REFUSED',
};

/** Error codes that are final and must not be retried on another server. */
const NON_RETRYABLE = new Set<DnsErrorCode>([
  DnsErrorCode.NXDOMAIN,
  DnsErrorCode.INVALID_QUERY,
  DnsErrorCode.DNSSEC_INVALID,
]);

/** Context used to build errors for a query. */
interface QueryContext {
  domain: string;
  type: RecordType;
  timeout: number;
}

/**
 * Check that a message is the response to `query`: same ID, QR bit set and
 * the same question (case-insensitive). Anything else is ignored, which
 * prevents stray or spoofed datagrams from settling the query.
 *
 * @internal
 */
function isResponseTo(msg: Buffer, query: Buffer): boolean {
  if (msg.length < 12 || msg.readUInt16BE(0) !== query.readUInt16BE(0)) return false;
  const flags = msg.readUInt16BE(2);
  if ((flags & FLAG_QR) === 0) return false;
  // Some servers omit the question in error responses (e.g. FORMERR)
  if (msg.readUInt16BE(4) === 0) return (flags & 0x0f) !== 0;
  const question = query.subarray(12);
  const echoed = msg.subarray(12, 12 + question.length);
  return echoed.toString('latin1').toLowerCase() === question.toString('latin1').toLowerCase();
}

/** Compare two IP addresses of the same family. @internal */
function sameAddress(a: string, b: string, family: 0 | 4 | 6): boolean {
  if (family !== 6) return a === b;
  const strip = (ip: string) => expandIPv6(ip.split('%')[0]!.toLowerCase());
  return strip(a) === strip(b);
}

/** @internal */
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Send a query over UDP and wait for the matching response.
 *
 * @internal
 */
function udpExchange(addr: ServerAddress, query: Buffer, ctx: QueryContext): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(addr.family === 6 ? 'udp6' : 'udp4');
    let settled = false;

    const finish = (error: Error | undefined, msg?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Socket may already be closed
      }
      if (error) reject(error);
      else resolve(msg!);
    };

    const timer = setTimeout(() => {
      finish(DnsError.timeout(ctx.domain, ctx.type, ctx.timeout));
    }, ctx.timeout);

    socket.on('message', (msg: Buffer, rinfo: { address: string; port: number }) => {
      if (!isResponseTo(msg, query)) return;
      // Only accept answers from the server we asked (source address and port)
      if (rinfo.port !== addr.port) return;
      if (addr.family !== 0 && !sameAddress(rinfo.address, addr.host, addr.family)) return;
      finish(undefined, msg);
    });

    socket.on('error', (err: Error) => {
      finish(DnsError.networkError(ctx.domain, err));
    });

    try {
      socket.send(query, addr.port, addr.host, (err?: Error | null) => {
        if (err) finish(DnsError.networkError(ctx.domain, err));
      });
    } catch (err) {
      finish(DnsError.networkError(ctx.domain, toError(err)));
    }
  });
}

/**
 * Send a query over TCP (RFC 1035 section 4.2.2, RFC 7766) and wait for the
 * matching response.
 *
 * @internal
 */
function tcpExchange(addr: ServerAddress, query: Buffer, ctx: QueryContext): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: addr.host, port: addr.port });
    let settled = false;
    let pending = Buffer.alloc(0);

    const finish = (error: Error | undefined, msg?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(msg!);
    };

    const timer = setTimeout(() => {
      finish(DnsError.timeout(ctx.domain, ctx.type, ctx.timeout));
    }, ctx.timeout);

    socket.on('connect', () => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(query.length, 0);
      socket.write(Buffer.concat([length, query]));
    });

    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const length = pending.readUInt16BE(0);
        if (pending.length < 2 + length) return;
        const msg = Buffer.from(pending.subarray(2, 2 + length));
        pending = pending.subarray(2 + length);
        if (isResponseTo(msg, query)) {
          finish(undefined, msg);
          return;
        }
      }
    });

    socket.on('error', (err: Error) => {
      finish(DnsError.networkError(ctx.domain, err));
    });

    socket.on('close', () => {
      finish(DnsError.networkError(ctx.domain, new Error('Connection closed before a response was received')));
    });
  });
}

/**
 * Send a query with DNS-over-HTTPS (RFC 8484, POST).
 *
 * @internal
 */
async function dohExchange(url: string, query: Buffer, ctx: QueryContext): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.timeout);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/dns-message',
        'Content-Type': 'application/dns-message',
      },
      body: query,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw DnsError.networkError(
        ctx.domain,
        new Error(`DoH request failed: ${response.status} ${response.statusText}`),
      );
    }

    const msg = Buffer.from(await response.arrayBuffer());
    if (!isResponseTo(msg, query)) {
      throw DnsError.networkError(ctx.domain, new Error('DoH response does not match the query'));
    }
    return msg;
  } catch (error) {
    if (error instanceof DnsError) throw error;
    if (controller.signal.aborted) {
      throw DnsError.timeout(ctx.domain, ctx.type, ctx.timeout);
    }
    throw DnsError.networkError(ctx.domain, toError(error));
    /* v8 ignore next 3 */
  } finally {
    clearTimeout(timer);
  }
}

/** @internal */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cache entry.
 *
 * @internal
 */
interface CacheEntry<T> {
  /** Cached records */
  records: T[];
  /** Time to live in seconds */
  ttl: number;
  /** Entry creation timestamp */
  createdAt: number;
  /** Entry expiration timestamp */
  expiresAt: number;
}

/**
 * Resolver state.
 *
 * @internal
 */
interface ResolverState {
  /** Response cache */
  cache: Map<string, CacheEntry<unknown>>;
  /** Cache statistics */
  cacheStats: { hits: number; misses: number };
  /** Resolver statistics */
  stats: {
    totalQueries: number;
    successfulQueries: number;
    failedQueries: number;
    totalDuration: number;
  };
  /** Pending requests */
  pending: Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>;
  /** Pending query IDs from query-builder plugin */
  pendingQueries: Map<number, DnsQuery>;
  /** Next query ID from query-builder plugin */
  nextId: number;
  /** DNS servers from resolver-chain plugin */
  servers: string[];
  /** Current server index from resolver-chain plugin */
  currentIndex: number;
  /** Failed servers from resolver-chain plugin */
  failed: Set<string>;
  /** Server health status from resolver-chain plugin */
  health: Map<string, boolean>;
}

/**
 * DNS Resolver class.
 *
 * Main entry point for DNS resolution.
 *
 * @example
 * ```typescript
 * import { dns } from '@oxog/dns';
 *
 * const records = await dns.resolve('example.com', 'A');
 * console.log(records); // ['93.184.216.34']
 *
 * // Create custom resolver
 * const resolver = dns.createResolver({
 *   servers: ['8.8.8.8', '1.1.1.1'],
 *   timeout: 5000,
 *   cache: { enabled: true }
 * });
 *
 * const result = await resolver.resolve('example.com', 'MX');
 * ```
 */
export class DnsResolver {
  /** DNS kernel */
  readonly kernel: DnsKernel<ResolverState>;

  /** Resolver ID */
  readonly id: string;

  /** Constructor options */
  private _options: ResolverOptions;

  /**
   * Create a new DNS resolver.
   *
   * @param options - Resolver options
   *
   * @example
   * ```typescript
   * const resolver = new DnsResolver({
   *   servers: ['8.8.8.8'],
   *   timeout: 5000
   * });
   * ```
   */
  constructor(options: ResolverOptions = {}) {
    this._options = this._normalizeOptions(options);
    this.id = Math.random().toString(36).substring(2, 15);
    this.kernel = new DnsKernel<ResolverState>(this._options);

    // Initialize state
    this.kernel.setState('cache', new Map());
    this.kernel.setState('cacheStats', { hits: 0, misses: 0 });
    this.kernel.setState('stats', {
      totalQueries: 0,
      successfulQueries: 0,
      failedQueries: 0,
      totalDuration: 0,
    });
    this.kernel.setState('pending', new Map());
    this.kernel.setState('pendingQueries', new Map());
    this.kernel.setState('nextId', 0);
    /* v8 ignore next */
    this.kernel.setState('servers', this._options.servers ?? ['8.8.8.8', '1.1.1.1']);
    this.kernel.setState('currentIndex', 0);
    this.kernel.setState('failed', new Set());
    this.kernel.setState('health', new Map());

    // Register core plugins
    this.kernel.use(queryBuilderPlugin);
    this.kernel.use(resolverChainPlugin);
    this.kernel.use(recordParserPlugin);

    // Initialize plugins
    /* v8 ignore next 3 */
    this.kernel.init().catch((error) => {
      console.error('Failed to initialize resolver:', error);
    });
  }

  /**
   * Normalize resolver options.
   *
   * @param options - Raw options
   * @returns Normalized options
   *
   * @internal
   */
  private _normalizeOptions(options: ResolverOptions): ResolverOptions {
    return {
      servers: options.servers ?? ['8.8.8.8', '1.1.1.1'],
      timeout: options.timeout ?? 5000,
      retries: options.retries ?? 2,
      retryDelay: options.retryDelay ?? 100,
      retryBackoff: options.retryBackoff ?? 'exponential',
      cache: options.cache === true ? { enabled: true } : options.cache ?? { enabled: false },
      dnssec: options.dnssec === true ? { enabled: true } : options.dnssec ?? { enabled: false },
      type: options.type ?? 'udp',
      server: options.server,
      rotationStrategy: options.rotationStrategy ?? 'failover',
      healthCheck: options.healthCheck ?? false,
    };
  }

  /**
   * Resolve DNS records for a domain.
   *
   * @param domain - Domain name to resolve
   * @param type - Record type
   * @param options - Query options
   * @returns Promise resolving to DNS response
   *
   * @example
   * ```typescript
   * const response = await resolver.resolve('example.com', 'A');
   * console.log(response.records); // ['93.184.216.34']
   * console.log(response.ttl); // 3600
   * ```
   */
  async resolve<T extends RecordType>(
    domain: string,
    type: T,
    options?: QueryOptions,
  ): Promise<DnsResponse<RecordTypeMap[T]>> {
    const startTime = Date.now();

    if (typeof domain !== 'string') {
      throw DnsError.invalidQuery(String(domain), 'Domain must be a string');
    }
    const normalizedDomain = toQueryName(domain);

    // Validate domain
    if (!isValidQueryName(normalizedDomain)) {
      throw DnsError.invalidQuery(domain, 'Invalid domain name');
    }

    // Validate record type
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(RECORD_TYPE_VALUES, type)) {
      throw DnsError.invalidQuery(domain, `Unsupported record type: ${String(type)}`);
    }

    // Update stats
    const state = this.kernel.context.customState;
    (state.stats.totalQueries as number)++;

    // Check cache
    const cacheKey = `${normalizedDomain}:${type}`;
    const cacheEntry = this._isCacheEnabled() && !options?.noCache ? this._checkCache(cacheKey) : undefined;
    if (cacheEntry) {
      (state.cacheStats.hits as number)++;
      return {
        records: cacheEntry.records as RecordTypeMap[T][],
        ttl: cacheEntry.ttl,
        cached: true,
        duration: Date.now() - startTime,
        resolver: 'cache',
      };
    }

    (state.cacheStats.misses as number)++;

    // Execute query, retrying on transient failures (timeouts, network
    // errors, SERVFAIL/REFUSED, malformed responses) with backoff.
    /* v8 ignore next */
    const retries = Math.max(0, this._options.retries ?? 2);
    const tried = new Set<string>();
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        const delay = this._retryDelay(attempt - 1);
        await this.kernel.emit('retry', { attempt, maxRetries: retries, delay, error: lastError });
        await sleep(delay);
      }

      try {
        const result = await this._executeQuery(normalizedDomain, type, options, tried);
        const duration = Date.now() - startTime;

        // Cache result
        if (this._isCacheEnabled()) {
          this._cacheResult(cacheKey, result.records, result.ttl, this._cacheLifetime(result.ttl));
        }

        // Update stats
        (state.stats.successfulQueries as number)++;
        (state.stats.totalDuration as number) += duration;

        return { ...result, cached: false, duration } as DnsResponse<RecordTypeMap[T]>;
      } catch (error) {
        lastError = error;
        if (error instanceof DnsError && NON_RETRYABLE.has(error.code)) {
          break;
        }
      }
    }

    (state.stats.failedQueries as number)++;
    void this.kernel.emit('error', lastError);
    throw lastError;
  }

  /**
   * Execute a single DNS query attempt over the configured transport.
   *
   * @param name - Normalized query name
   * @param type - Record type
   * @param options - Query options
   * @param tried - Servers already tried for this resolution
   * @returns Parsed response (without `cached`/`duration`)
   *
   * @internal
   */
  private async _executeQuery(
    name: string,
    type: RecordType,
    options: QueryOptions | undefined,
    tried: Set<string>,
  ): Promise<Omit<DnsResponse, 'cached' | 'duration'>> {
    /* v8 ignore next */
    const timeout = options?.timeout ?? this._options.timeout ?? 5000;
    const ctx: QueryContext = { domain: name, type, timeout };
    const dnssec = this._dnssecSettings(options);

    // Random 16-bit ID: predictable IDs make spoofed responses easier to forge
    const id = randomInt(0, 0x10000);
    const query = encodeQuery(id, name, type, true);
    if (dnssec.enabled) {
      // Ask the (validating) upstream resolver to report AD (RFC 6840 section 5.7)
      query.writeUInt16BE(query.readUInt16BE(2) | FLAG_AD, 2);
    }

    // Plugin hooks (query-builder / record-parser bookkeeping)
    const state = this.kernel.context.customState as ResolverState & { queries?: Map<number, DnsQuery> };
    const dnsQuery: DnsQuery = { name, type, options };
    state.pendingQueries.set(id, dnsQuery);
    void this.kernel.emit('query', { queryId: id, query: dnsQuery, buffer: query });

    try {
      let server: string;
      let response: Buffer;

      if (this._options.type === 'doh') {
        server = this._options.server ?? DEFAULT_DOH_SERVER;
        response = await dohExchange(server, query, ctx);
      } else {
        server = this._pickServer(tried);
        tried.add(server);
        const addr = parseServerAddress(server);
        if (!addr) {
          throw DnsError.networkError(name, new Error(`Invalid DNS server: ${String(server)}`));
        }

        try {
          if (this._options.type === 'tcp') {
            response = await tcpExchange(addr, query, ctx);
          } else {
            response = await udpExchange(addr, query, ctx);
            // Truncated UDP answer: repeat the query over TCP (RFC 7766)
            if ((response.readUInt16BE(2) & FLAG_TC) !== 0) {
              response = await tcpExchange(addr, query, ctx);
            }
          }
        } catch (error) {
          markResolverFailed(this.kernel as never, server);
          throw error;
        }
      }

      void this.kernel.emit('response', { queryId: id, buffer: response });
      return this._parseResponse(response, ctx, server, options, dnssec);
    } finally {
      state.pendingQueries.delete(id);
      state.queries?.delete(id);
    }
  }

  /**
   * Turn a raw DNS response into records, mapping RCODEs to errors.
   *
   * @internal
   */
  private _parseResponse(
    buffer: Buffer,
    ctx: QueryContext,
    server: string,
    options: QueryOptions | undefined,
    dnssec: { enabled: boolean; requireValid: boolean },
  ): Omit<DnsResponse, 'cached' | 'duration'> {
    let decoded: ReturnType<typeof decodeResponse>;
    let records: unknown[];
    try {
      decoded = decodeResponse(buffer);
      const rcode = decoded.flags & 0x0f;
      if (rcode === 3) throw DnsError.nxdomain(ctx.domain);
      if (rcode === 2) throw DnsError.servfail(ctx.domain, server);
      if (rcode !== 0) {
        throw new DnsError(
          DnsErrorCode.UNKNOWN,
          `DNS server ${server} answered ${RCODE_NAMES[rcode] ?? `RCODE ${rcode}`} for ${ctx.domain}`,
          { domain: ctx.domain, recordType: ctx.type },
        );
      }
      records = parseRecords(buffer, decoded, ctx.type);
    } catch (error) {
      if (error instanceof DnsError) throw error;
      throw new DnsError(
        DnsErrorCode.UNKNOWN,
        `Malformed DNS response from ${server} for ${ctx.domain}: ${toError(error).message}`,
        { domain: ctx.domain, recordType: ctx.type, cause: toError(error) },
      );
    }

    if (ctx.type === 'SRV' && options?.sortSrv) {
      records = sortSRVRecords(records as SrvRecord[]);
    }

    const result: Omit<DnsResponse, 'cached' | 'duration'> = {
      records,
      ttl: getMinTtl(decoded),
      resolver: server,
    };

    if (dnssec.enabled) {
      result.dnssecValid = (decoded.flags & FLAG_AD) !== 0;
      if (dnssec.requireValid && !result.dnssecValid) {
        throw DnsError.dnssecInvalid(ctx.domain, 'response is not authenticated (AD flag not set)');
      }
    }

    return result;
  }

  /**
   * Choose the server for the next attempt, preferring servers that have not
   * been tried yet for this resolution.
   *
   * @internal
   */
  private _pickServer(tried: Set<string>): string {
    const state = this.kernel.context.customState;
    let server = getNextResolver(this.kernel as never);
    if (tried.has(server)) {
      const alternative = state.servers.find((s) => !tried.has(s) && !state.failed.has(s));
      if (alternative) server = alternative;
    }
    return server;
  }

  /**
   * Delay before retry number `attempt` (0-based).
   *
   * @internal
   */
  private _retryDelay(attempt: number): number {
    /* v8 ignore next */
    const base = Math.max(0, this._options.retryDelay ?? 100);
    switch (this._options.retryBackoff) {
      case 'constant':
        return base;
      case 'linear':
        return base * (attempt + 1);
      default:
        return base * 2 ** attempt;
    }
  }

  /**
   * Effective DNSSEC settings for a query.
   *
   * @internal
   */
  private _dnssecSettings(options?: QueryOptions): { enabled: boolean; requireValid: boolean } {
    // `_normalizeOptions` turns `true`/`undefined` into an object; `false` stays false
    const config: Partial<DnssecOptions> = typeof this._options.dnssec === 'object' ? this._options.dnssec : {};
    return {
      enabled: options?.dnssec ?? config.enabled === true,
      requireValid: config.enabled === true && config.requireValid === true,
    };
  }

  /**
   * Whether response caching is enabled.
   *
   * @internal
   */
  private _isCacheEnabled(): boolean {
    // `_normalizeOptions` turns `true`/`undefined` into an object; `false` stays false
    const cache = this._options.cache;
    return typeof cache === 'object' && cache.enabled === true;
  }

  /**
   * Cache lifetime (seconds) for a response TTL, applying `respectTtl`,
   * `minTtl` and `maxTtl`.
   *
   * @internal
   */
  private _cacheLifetime(ttl: number): number {
    // Only called when the cache is enabled, i.e. `cache` is an object
    const cache = this._options.cache as CacheOptions;
    const maxTtl = cache.maxTtl ?? Number.POSITIVE_INFINITY;
    if (cache.respectTtl === false) {
      return Number.isFinite(maxTtl) ? maxTtl : ttl;
    }
    return Math.min(maxTtl, Math.max(cache.minTtl ?? 0, ttl));
  }

  /**
   * Check cache for an entry.
   *
   * @param key - Cache key
   * @returns Cache entry or undefined
   *
   * @internal
   */
  private _checkCache(key: string): CacheEntry<unknown> | undefined {
    const state = this.kernel.context.customState;
    const cache = state.cache as Map<string, CacheEntry<unknown>>;

    const entry = cache.get(key);
    if (!entry) return undefined;

    // Check if expired (an entry with TTL 0 is never served)
    if (Date.now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }

    return entry;
  }

  /**
   * Cache a result.
   *
   * @param key - Cache key
   * @param records - Records to cache
   * @param ttl - Time to live in seconds (as reported by DNS)
   * @param lifetime - How long to keep the entry, in seconds (defaults to `ttl`)
   *
   * @internal
   */
  private _cacheResult(key: string, records: unknown[], ttl: number, lifetime: number = ttl): void {
    const state = this.kernel.context.customState;
    const cache = state.cache as Map<string, CacheEntry<unknown>>;

    if (!(lifetime > 0)) {
      cache.delete(key);
      return;
    }

    const now = Date.now();
    const entry: CacheEntry<unknown> = {
      records,
      ttl,
      createdAt: now,
      expiresAt: now + lifetime * 1000,
    };

    cache.set(key, entry);

    // Check cache size limit
    // Note: _options.cache is always normalized to an object, so outer else branch is defensive
    /* v8 ignore next 3 */
    const maxSize = (this._options.cache === true || (this._options.cache && typeof this._options.cache === 'object'))
      ? (this._options.cache === true ? 1000 : (this._options.cache.maxSize ?? 1000))
      : 1000;
    if (cache.size > maxSize) {
      // Remove oldest entry
      let oldestKey = '';
      let oldestTime = Number.MAX_SAFE_INTEGER;

      for (const [k, v] of cache) {
        if (v.createdAt < oldestTime) {
          oldestTime = v.createdAt;
          oldestKey = k;
        }
      }

      if (oldestKey) {
        cache.delete(oldestKey);
      }
    }
  }

  /**
   * Clear the cache.
   *
   * @param domain - Optional domain to clear
   * @param type - Optional record type to clear
   *
   * @example
   * ```typescript
   * resolver.clearCache();
   * resolver.clearCache('example.com', 'A');
   * ```
   */
  clearCache(domain?: string, type?: RecordType): void {
    const state = this.kernel.context.customState;
    const cache = state.cache as Map<string, CacheEntry<unknown>>;

    if (domain && type) {
      const key = `${toQueryName(domain)}:${type}`;
      cache.delete(key);
    } else {
      cache.clear();
    }
  }

  /**
   * Get cache statistics.
   *
   * @returns Cache statistics
   *
   * @example
   * ```typescript
   * const stats = resolver.getCacheStats();
   * console.log(stats); // { hits: 150, misses: 20, size: 45, hitRate: 0.882 }
   * ```
   */
  getCacheStats(): CacheStats {
    const state = this.kernel.context.customState;
    const cacheStats = state.cacheStats as { hits: number; misses: number };
    const cache = state.cache as Map<string, CacheEntry<unknown>>;

    const total = cacheStats.hits + cacheStats.misses;
    const hitRate = total > 0 ? cacheStats.hits / total : 0;

    return {
      hits: cacheStats.hits,
      misses: cacheStats.misses,
      size: cache.size,
      hitRate,
    };
  }

  /**
   * Get resolver statistics.
   *
   * @returns Resolver statistics
   *
   * @example
   * ```typescript
   * const stats = resolver.getStats();
   * console.log(stats); // { totalQueries: 1000, successfulQueries: 980, ... }
   * ```
   */
  getStats(): ResolverStats {
    const state = this.kernel.context.customState;
    const stats = state.stats as {
      totalQueries: number;
      successfulQueries: number;
      failedQueries: number;
      totalDuration: number;
    };

    return {
      totalQueries: stats.totalQueries,
      successfulQueries: stats.successfulQueries,
      failedQueries: stats.failedQueries,
      averageDuration: stats.totalQueries > 0 ? stats.totalDuration / stats.totalQueries : 0,
    };
  }

  /**
   * Get configured DNS servers.
   *
   * @returns Array of server addresses
   *
   * @example
   * ```typescript
   * const servers = resolver.getServers();
   * // ['8.8.8.8', '1.1.1.1']
   * ```
   */
  getServers(): string[] {
    /* v8 ignore next */
    return this._options.servers ?? [];
  }

  /**
   * Destroy the resolver and cleanup resources.
   *
   * @example
   * ```typescript
   * await resolver.destroy();
   * ```
   */
  async destroy(): Promise<void> {
    await this.kernel.destroy();
  }
}

/**
 * Create a new DNS resolver.
 *
 * @param options - Resolver options
 * @returns New resolver instance
 *
 * @example
 * ```typescript
 * const resolver = createResolver({
 *   servers: ['8.8.8.8', '1.1.1.1'],
 *   timeout: 5000,
 *   cache: { enabled: true }
 * });
 *
 * const records = await resolver.resolve('example.com', 'A');
 * ```
 */
export function createResolver(options?: ResolverOptions): DnsResolver {
  return new DnsResolver(options);
}
