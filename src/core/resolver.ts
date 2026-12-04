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
  HealthCheckOptions,
  ServerHealth,
} from '../types.js';
import { RECORD_TYPE_VALUES, DnsErrorCode } from '../types.js';
import { DnsKernel } from '../kernel.js';
import { DnsError, ValidationError } from '../errors.js';
import { isValidQueryName, toQueryName } from '../utils/domain.js';
import { ipToReverse, parseServerAddress } from '../utils/ip.js';
import { readU16, writeU16 } from '../utils/bytes.js';
import { encodeQuery, decodeResponse } from './wire.js';
import { parseRecords, getMinTtl, sortSRVRecords } from './parser.js';
import {
  FLAG_AD,
  FLAG_TC,
  MAX_RETRY_DELAY,
  cancelReason,
  dohExchange,
  sleep,
  toError,
  type QueryContext,
} from './transport.js';
import { Limiter } from './limiter.js';
import { recordParserPlugin } from '../plugins/core/record-parser.js';
import {
  resolverChainPlugin,
  getNextResolver,
  markResolverFailed,
} from '../plugins/core/resolver-chain.js';
import { queryBuilderPlugin } from '../plugins/core/query-builder.js';
import {
  DEFAULT_TRANSPORT,
  randomQueryId,
  tcpExchange,
  udpExchange,
} from '../platform/node/transport.js';

/** Default DoH endpoint used when `type: 'doh'` is set without `server`. */
const DEFAULT_DOH_SERVER = 'https://1.1.1.1/dns-query';

/** Default interval of periodic health checks (ms). */
const DEFAULT_HEALTH_INTERVAL = 30_000;

/** Upper bound of the default health check timeout (ms). */
const DEFAULT_HEALTH_TIMEOUT = 2000;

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
  DnsErrorCode.ABORTED,
  DnsErrorCode.DESTROYED,
  DnsErrorCode.NOT_SUPPORTED,
]);

/** Whether `error` comes from cancellation (abort or destroy). @internal */
function isCancellation(error: unknown): boolean {
  return (
    error instanceof DnsError &&
    (error.code === DnsErrorCode.ABORTED || error.code === DnsErrorCode.DESTROYED)
  );
}

/**
 * Error for a response with a non-zero RCODE other than NXDOMAIN.
 *
 * @internal
 */
function rcodeError(
  rcode: number,
  server: string,
  ctx: Pick<QueryContext, 'domain' | 'type'>
): DnsError {
  if (rcode === 2) return DnsError.servfail(ctx.domain, server);
  return new DnsError(
    DnsErrorCode.UNKNOWN,
    `DNS server ${server} answered ${RCODE_NAMES[rcode] ?? `RCODE ${rcode}`} for ${ctx.domain}`,
    { domain: ctx.domain, recordType: ctx.type }
  );
}

/**
 * Copy of a record list (records are strings or flat objects such as MX), so
 * that results handed to callers never share objects with the cache.
 *
 * @internal
 */
function copyRecords(records: readonly unknown[]): unknown[] {
  return records.map((record) =>
    typeof record === 'object' && record !== null ? { ...record } : record
  );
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
 * Cancellation scope of one `resolve()` / `healthCheck()` call: aborts when
 * the caller's signal aborts (`ABORTED`) or the resolver is destroyed
 * (`DESTROYED`).
 *
 * @internal
 */
interface Scope {
  signal: AbortSignal;
  close(): void;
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

  /** Limits queries in flight (`maxConcurrent`) */
  private readonly _limiter: Limiter;

  /** Cancellation controllers of the calls in progress */
  private readonly _scopes = new Map<AbortController, { domain: string; type: RecordType }>();

  /** Set by `destroy()` */
  private _destroyed = false;

  /** Bumped by `clearCache()`: lookups started before a clear do not cache their answer */
  private _cacheGeneration = 0;

  /** Periodic health check timer (`healthCheck` option) */
  private _healthTimer: ReturnType<typeof setInterval> | undefined;

  /** Whether a periodic health check is running */
  private _healthRunning = false;

  /**
   * Create a new DNS resolver.
   *
   * @param options - Resolver options
   * @throws {ValidationError} If `maxConcurrent` is not a number >= 1
   * @throws {DnsError} `INVALID_QUERY` if `healthCheck.name`/`healthCheck.type` is invalid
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
    /* v8 ignore next */
    this._limiter = new Limiter(this._options.maxConcurrent ?? Number.POSITIVE_INFINITY);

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
      console.error('[@oxog/dns] Failed to initialize resolver:', error);
    });

    this._startHealthChecks();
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
    const maxConcurrent = options.maxConcurrent ?? Number.POSITIVE_INFINITY;
    if (typeof maxConcurrent !== 'number' || !(maxConcurrent >= 1)) {
      throw new ValidationError(
        'maxConcurrent must be a number >= 1 (or Infinity)',
        options.maxConcurrent
      );
    }

    return {
      // Copy: the resolver-chain helpers (addResolver/removeResolver) edit
      // the server list in place and must not change the caller's array.
      servers: options.servers ? [...options.servers] : ['8.8.8.8', '1.1.1.1'],
      timeout: options.timeout ?? 5000,
      retries: options.retries ?? 2,
      retryDelay: options.retryDelay ?? 100,
      retryBackoff: options.retryBackoff ?? 'exponential',
      cache: options.cache === true ? { enabled: true } : (options.cache ?? { enabled: false }),
      dnssec: options.dnssec === true ? { enabled: true } : (options.dnssec ?? { enabled: false }),
      type: options.type ?? DEFAULT_TRANSPORT,
      server: options.server,
      rotationStrategy: options.rotationStrategy ?? 'failover',
      healthCheck: options.healthCheck ?? false,
      maxConcurrent: Math.floor(maxConcurrent),
    };
  }

  /**
   * Resolve DNS records for a domain.
   *
   * @param domain - Domain name to resolve
   * @param type - Record type
   * @param options - Query options (`signal` cancels the query)
   * @returns Promise resolving to DNS response
   * @throws {DnsError} `ABORTED` when `options.signal` aborts, `DESTROYED` after `destroy()`
   *
   * @example
   * ```typescript
   * const response = await resolver.resolve('example.com', 'A');
   * console.log(response.records); // ['93.184.216.34']
   * console.log(response.ttl); // 3600
   *
   * // Cancel after 1 second
   * await resolver.resolve('example.com', 'A', { signal: AbortSignal.timeout(1000) });
   * ```
   */
  async resolve<T extends RecordType>(
    domain: string,
    type: T,
    options?: QueryOptions
  ): Promise<DnsResponse<RecordTypeMap[T]>> {
    return this._resolve(domain, type, options);
  }

  /**
   * Reverse DNS lookup (first PTR record, or `''` if there is none).
   *
   * @param ip - IPv4 or IPv6 address
   * @param options - Query options (`signal` cancels the lookup)
   * @returns Promise resolving to the host name
   *
   * @example
   * ```typescript
   * const hostname = await resolver.reverse('8.8.8.8'); // 'dns.google'
   * ```
   */
  async reverse(ip: string, options?: QueryOptions): Promise<string> {
    const result = await this._resolve(ipToReverse(ip), 'PTR', options);
    return result.records[0] ?? '';
  }

  /**
   * Reverse DNS lookup returning every PTR record.
   *
   * @param ip - IPv4 or IPv6 address
   * @param options - Query options (`signal` cancels the lookup)
   * @returns Promise resolving to the host names
   *
   * @example
   * ```typescript
   * const names = await resolver.reverseAll('8.8.8.8'); // ['dns.google']
   * ```
   */
  async reverseAll(ip: string, options?: QueryOptions): Promise<string[]> {
    const result = await this._resolve(ipToReverse(ip), 'PTR', options);
    return result.records;
  }

  /**
   * Implementation of `resolve()` (the default `dns` instance replaces
   * `resolve` on itself, so internal callers use this method).
   *
   * @internal
   */
  private async _resolve<T extends RecordType>(
    domain: string,
    type: T,
    options?: QueryOptions
  ): Promise<DnsResponse<RecordTypeMap[T]>> {
    const startTime = Date.now();

    if (this._destroyed) {
      throw DnsError.destroyed(String(domain), String(type));
    }
    if (options?.signal?.aborted) {
      throw DnsError.aborted(String(domain), String(type), options.signal.reason);
    }

    if (typeof domain !== 'string') {
      throw DnsError.invalidQuery(String(domain), 'Domain must be a string');
    }
    const normalizedDomain = toQueryName(domain);

    // Validate domain
    if (!isValidQueryName(normalizedDomain)) {
      throw DnsError.invalidQuery(domain, 'Invalid domain name');
    }

    // Validate record type
    if (
      typeof type !== 'string' ||
      !Object.prototype.hasOwnProperty.call(RECORD_TYPE_VALUES, type)
    ) {
      throw DnsError.invalidQuery(domain, `Unsupported record type: ${String(type)}`);
    }

    // Update stats
    const state = this.kernel.context.customState;
    state.stats.totalQueries++;

    // Check cache
    const cacheKey = `${normalizedDomain}:${type}`;
    const cacheEntry =
      this._isCacheEnabled() && !options?.noCache ? this._checkCache(cacheKey) : undefined;
    if (cacheEntry) {
      state.cacheStats.hits++;
      return {
        // A copy: the caller may modify its result without changing the cache
        records: copyRecords(cacheEntry.records) as RecordTypeMap[T][],
        ttl: cacheEntry.ttl,
        cached: true,
        duration: Date.now() - startTime,
        resolver: 'cache',
      };
    }

    state.cacheStats.misses++;

    // Execute query, retrying on transient failures (timeouts, network
    // errors, SERVFAIL/REFUSED, malformed responses) with backoff.
    /* v8 ignore next */
    const retries = Math.max(0, this._options.retries ?? 2);
    const tried = new Set<string>();
    const cacheGeneration = this._cacheGeneration;
    const scope = this._openScope(normalizedDomain, type, options?.signal);
    const sleepCtx: QueryContext = {
      domain: normalizedDomain,
      type,
      timeout: 0,
      signal: scope.signal,
    };
    let lastError: unknown;

    try {
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt > 0) {
          const delay = this._retryDelay(attempt - 1);
          await this.kernel.emit('retry', {
            attempt,
            maxRetries: retries,
            delay,
            error: lastError,
          });
          await sleep(delay, sleepCtx);
        }

        try {
          const result = await this._executeQuery(
            normalizedDomain,
            type,
            options,
            tried,
            scope.signal
          );
          const duration = Date.now() - startTime;

          // Cache result (unless the resolver was destroyed or the cache cleared meanwhile)
          if (
            this._isCacheEnabled() &&
            !this._destroyed &&
            this._cacheGeneration === cacheGeneration
          ) {
            this._cacheResult(
              cacheKey,
              copyRecords(result.records),
              result.ttl,
              this._cacheLifetime(result.ttl)
            );
          }

          // Update stats
          state.stats.successfulQueries++;
          state.stats.totalDuration += duration;

          return { ...result, cached: false, duration } as DnsResponse<RecordTypeMap[T]>;
        } catch (error) {
          lastError = error;
          if (error instanceof DnsError && NON_RETRYABLE.has(error.code)) {
            break;
          }
        }
      }
    } catch (error) {
      // Cancelled while waiting to retry
      lastError = error;
    } finally {
      scope.close();
    }

    state.stats.failedQueries++;
    void this.kernel.emit('error', lastError);
    throw lastError;
  }

  /**
   * Open the cancellation scope of a call.
   *
   * @internal
   */
  private _openScope(domain: string, type: RecordType, signal: AbortSignal | undefined): Scope {
    const controller = new AbortController();
    const onAbort = () => controller.abort(DnsError.aborted(domain, type, signal!.reason));
    signal?.addEventListener('abort', onAbort, { once: true });
    this._scopes.set(controller, { domain, type });
    return {
      signal: controller.signal,
      close: () => {
        signal?.removeEventListener('abort', onAbort);
        this._scopes.delete(controller);
      },
    };
  }

  /**
   * Execute a single DNS query attempt over the configured transport.
   *
   * @param name - Normalized query name
   * @param type - Record type
   * @param options - Query options
   * @param tried - Servers already tried for this resolution
   * @param signal - Cancellation signal of the resolution
   * @returns Parsed response (without `cached`/`duration`)
   *
   * @internal
   */
  private async _executeQuery(
    name: string,
    type: RecordType,
    options: QueryOptions | undefined,
    tried: Set<string>,
    signal: AbortSignal
  ): Promise<Omit<DnsResponse, 'cached' | 'duration'>> {
    /* v8 ignore next */
    const timeout = options?.timeout ?? this._options.timeout ?? 5000;
    const base: QueryContext = { domain: name, type, timeout, signal };

    // Wait for a free slot (`maxConcurrent`); the wait counts towards the timeout.
    // Rejects at once if the call was cancelled meanwhile.
    const slot = await this._limiter.acquire(
      timeout,
      () => DnsError.timeout(name, type, timeout),
      signal,
      () => cancelReason(signal, base)
    );
    const ctx: QueryContext = { ...base, budget: Math.max(1, timeout - slot.waited) };
    const dnssec = this._dnssecSettings(options);

    // Random 16-bit ID: predictable IDs make spoofed responses easier to forge
    const id = randomQueryId();
    const query = encodeQuery(id, name, type, true);
    if (dnssec.enabled) {
      // Ask the (validating) upstream resolver to report AD (RFC 6840 section 5.7)
      writeU16(query, readU16(query, 2) | FLAG_AD, 2);
    }

    // Plugin hooks (query-builder / record-parser / metrics bookkeeping)
    const state = this.kernel.context.customState as ResolverState & {
      queries?: Map<number, DnsQuery>;
    };
    const dnsQuery: DnsQuery = { name, type, options };
    state.pendingQueries.set(id, dnsQuery);
    void this.kernel.emit('query', { queryId: id, query: dnsQuery, buffer: query });

    let failed = false;
    let failure: unknown;
    let result: Omit<DnsResponse, 'cached' | 'duration'> | undefined;
    try {
      result = await this._attempt(id, query, ctx, tried, options, dnssec);
    } catch (error) {
      failed = true;
      failure = error;
    }

    slot.release();
    state.pendingQueries.delete(id);
    state.queries?.delete(id);
    void this.kernel.emit('query-end', { queryId: id, query: dnsQuery, error: failure });
    if (failed) throw failure;
    return result!;
  }

  /**
   * Pick the server, exchange the query and parse the answer.
   *
   * @internal
   */
  private async _attempt(
    id: number,
    query: Buffer,
    ctx: QueryContext,
    tried: Set<string>,
    options: QueryOptions | undefined,
    dnssec: { enabled: boolean; requireValid: boolean }
  ): Promise<Omit<DnsResponse, 'cached' | 'duration'>> {
    let server: string;
    if (this._options.type === 'doh') {
      server = this._options.server ?? DEFAULT_DOH_SERVER;
    } else {
      server = this._pickServer(tried);
      tried.add(server);
    }

    let response: Buffer;
    try {
      response = await this._exchange(server, query, ctx);
    } catch (error) {
      // Cancellation says nothing about the server
      if (this._options.type !== 'doh' && !isCancellation(error) && !this._destroyed) {
        markResolverFailed(this.kernel as never, server);
      }
      throw error;
    }

    // errorsHandled: the resolver emits one 'error' per failed lookup itself
    void this.kernel.emit('response', { queryId: id, buffer: response, errorsHandled: true });
    return this._parseResponse(response, ctx, server, options, dnssec);
  }

  /**
   * Send `query` to `server` over the configured transport (UDP with TCP
   * fallback for truncated answers, TCP, or DoH).
   *
   * @internal
   */
  private async _exchange(server: string, query: Buffer, ctx: QueryContext): Promise<Buffer> {
    if (this._options.type === 'doh') {
      return dohExchange(server, query, ctx);
    }

    const addr = parseServerAddress(server);
    if (!addr) {
      throw DnsError.networkError(ctx.domain, new Error(`Invalid DNS server: ${String(server)}`));
    }
    if (this._options.type === 'tcp') {
      return tcpExchange(addr, query, ctx);
    }
    const started = Date.now();
    const response = await udpExchange(addr, query, ctx);
    // Truncated UDP answer: repeat the query over TCP (RFC 7766), within
    // what is left of the time budget
    if ((readU16(response, 2) & FLAG_TC) !== 0) {
      const budget = Math.max(1, (ctx.budget ?? ctx.timeout) - (Date.now() - started));
      return tcpExchange(addr, query, { ...ctx, budget });
    }
    return response;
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
    dnssec: { enabled: boolean; requireValid: boolean }
  ): Omit<DnsResponse, 'cached' | 'duration'> {
    let decoded: ReturnType<typeof decodeResponse>;
    let records: unknown[];
    try {
      decoded = decodeResponse(buffer);
      const rcode = decoded.flags & 0x0f;
      if (rcode === 3) throw DnsError.nxdomain(ctx.domain);
      if (rcode !== 0) throw rcodeError(rcode, server, ctx);
      records = parseRecords(buffer, decoded, ctx.type);
    } catch (error) {
      if (error instanceof DnsError) throw error;
      throw new DnsError(
        DnsErrorCode.UNKNOWN,
        `Malformed DNS response from ${server} for ${ctx.domain}: ${toError(error).message}`,
        { domain: ctx.domain, recordType: ctx.type, cause: toError(error) }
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
   * Check every configured server (or the DoH endpoint) with one query and
   * report whether it answers and how fast.
   *
   * A server is healthy when it answers the probe with NOERROR or NXDOMAIN.
   * The result also updates the health used for server selection: healthy
   * servers are used again, unhealthy ones are skipped (until every server is
   * unhealthy, see `rotationStrategy`). Probes are sent in parallel, bypass
   * `maxConcurrent` and the cache, and are not retried.
   *
   * @param options - Probe name/type, per-server timeout and an abort signal
   * @returns One entry per server, in configuration order
   * @throws {DnsError} `ABORTED` when `options.signal` aborts, `DESTROYED` after `destroy()`,
   *   `INVALID_QUERY` for an invalid probe name or type
   *
   * @example
   * ```typescript
   * const report = await resolver.healthCheck();
   * // [{ server: '8.8.8.8', healthy: true, latency: 12 },
   * //  { server: '1.1.1.1', healthy: false, latency: 2001, error: DnsError(TIMEOUT) }]
   * ```
   */
  async healthCheck(options: HealthCheckOptions = {}): Promise<ServerHealth[]> {
    const { name, queryName, type, timeout } = this._healthSpec(options);
    if (this._destroyed) throw DnsError.destroyed(name, type);
    if (options.signal?.aborted) throw DnsError.aborted(name, type, options.signal.reason);

    const state = this.kernel.context.customState;
    const doh = this._options.type === 'doh';
    const servers = doh ? [this._options.server ?? DEFAULT_DOH_SERVER] : [...state.servers];
    const scope = this._openScope(name, type, options.signal);

    try {
      const ctx: QueryContext = { domain: name, type, timeout, signal: scope.signal };
      const report = await Promise.all(
        servers.map((server) => this._probe(server, queryName, ctx))
      );

      if (!doh && !this._destroyed) {
        for (const entry of report) {
          if (entry.healthy) {
            state.failed.delete(entry.server);
            state.health.set(entry.server, true);
          } else {
            markResolverFailed(this.kernel as never, entry.server);
          }
        }
      }
      return report;
    } finally {
      scope.close();
    }
  }

  /**
   * Probe name, type and timeout of a health check: per-call options, then
   * the `healthCheck` resolver option, then defaults.
   *
   * @throws {DnsError} `INVALID_QUERY` for an invalid name or type
   * @internal
   */
  private _healthSpec(options: HealthCheckOptions): {
    name: string;
    queryName: string;
    type: RecordType;
    timeout: number;
  } {
    const config: HealthCheckOptions =
      typeof this._options.healthCheck === 'object' ? this._options.healthCheck : {};
    const name = options.name ?? config.name ?? '.';
    const type = options.type ?? config.type ?? 'NS';
    /* v8 ignore next */
    const resolverTimeout = this._options.timeout ?? 5000;
    const timeout =
      options.timeout ?? config.timeout ?? Math.min(resolverTimeout, DEFAULT_HEALTH_TIMEOUT);

    // '.' (root) or a regular name
    const queryName = name === '.' ? '' : toQueryName(String(name));
    if (queryName !== '' && !isValidQueryName(queryName)) {
      throw DnsError.invalidQuery(String(name), 'Invalid domain name');
    }
    if (
      typeof type !== 'string' ||
      !Object.prototype.hasOwnProperty.call(RECORD_TYPE_VALUES, type)
    ) {
      throw DnsError.invalidQuery(String(name), `Unsupported record type: ${String(type)}`);
    }
    return { name, queryName, type, timeout };
  }

  /**
   * Probe one server for `healthCheck()`. Rejects only on cancellation.
   *
   * @internal
   */
  private async _probe(server: string, name: string, ctx: QueryContext): Promise<ServerHealth> {
    const started = Date.now();
    try {
      const response = await this._exchange(
        server,
        encodeQuery(randomQueryId(), name, ctx.type, true),
        ctx
      );
      const rcode = readU16(response, 2) & 0x0f;
      const latency = Date.now() - started;
      if (rcode === 0 || rcode === 3) return { server, healthy: true, latency };
      return { server, healthy: false, latency, error: rcodeError(rcode, server, ctx) };
    } catch (error) {
      if (isCancellation(error)) throw error;
      return { server, healthy: false, latency: Date.now() - started, error: error as DnsError };
    }
  }

  /**
   * Start periodic health checks when the `healthCheck` option asks for them.
   *
   * @internal
   */
  private _startHealthChecks(): void {
    const option = this._options.healthCheck;
    const config: HealthCheckOptions | undefined =
      option === true
        ? {}
        : typeof option === 'object' && option.enabled !== false
          ? option
          : undefined;
    if (!config) return;
    // Reject an invalid probe name/type now rather than failing every check later
    this._healthSpec({});

    const interval =
      config.interval !== undefined && config.interval > 0
        ? config.interval
        : DEFAULT_HEALTH_INTERVAL;
    this._healthTimer = setInterval(() => {
      if (this._healthRunning) return;
      this._healthRunning = true;
      // Per-server failures are part of the report (and of the server health);
      // the check itself only rejects when the resolver is destroyed meanwhile.
      this.healthCheck()
        .catch(() => undefined)
        .finally(() => {
          this._healthRunning = false;
        });
    }, interval);
    // Background checks must not keep the process alive
    (this._healthTimer as { unref?: () => void }).unref?.();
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
   * Delay before retry number `attempt` (0-based), at most `MAX_RETRY_DELAY`.
   *
   * @internal
   */
  private _retryDelay(attempt: number): number {
    /* v8 ignore next */
    const base = Math.max(0, this._options.retryDelay ?? 100);
    let delay: number;
    switch (this._options.retryBackoff) {
      case 'constant':
        delay = base;
        break;
      case 'linear':
        delay = base * (attempt + 1);
        break;
      default:
        delay = base * 2 ** attempt;
    }
    return Math.min(delay, MAX_RETRY_DELAY);
  }

  /**
   * Effective DNSSEC settings for a query.
   *
   * @internal
   */
  private _dnssecSettings(options?: QueryOptions): { enabled: boolean; requireValid: boolean } {
    // `_normalizeOptions` turns `true`/`undefined` into an object; `false` stays false
    const config: Partial<DnssecOptions> =
      typeof this._options.dnssec === 'object' ? this._options.dnssec : {};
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
    const cache = state.cache;

    const entry = cache.get(key);
    if (!entry) return undefined;

    // Check if expired (an entry with TTL 0 is never served)
    if (Date.now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }

    // LRU: move the entry to the end of the (insertion-ordered) map
    cache.delete(key);
    cache.set(key, entry);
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
    const cache = state.cache;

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

    // Re-insert so the entry becomes the most recently used one
    cache.delete(key);
    cache.set(key, entry);

    // Check cache size limit
    // Note: _options.cache is always normalized to an object, so outer else branch is defensive
    /* v8 ignore next 3 */
    const maxSize =
      this._options.cache === true ||
      (this._options.cache && typeof this._options.cache === 'object')
        ? this._options.cache === true
          ? 1000
          : (this._options.cache.maxSize ?? 1000)
        : 1000;
    if (cache.size > maxSize) {
      // Evict the least recently used entry (first in map order)
      cache.delete(cache.keys().next().value as string);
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
    const cache = state.cache;
    this._cacheGeneration++;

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
    const cacheStats = state.cacheStats;
    const cache = state.cache;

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
    const stats = state.stats;

    return {
      totalQueries: stats.totalQueries,
      successfulQueries: stats.successfulQueries,
      failedQueries: stats.failedQueries,
      // Only answered network queries add to totalDuration (cache hits and
      // failures do not), so average over those.
      averageDuration:
        stats.successfulQueries > 0 ? stats.totalDuration / stats.successfulQueries : 0,
    };
  }

  /**
   * Get the DNS servers in use, including changes made with `addResolver()`
   * / `removeResolver()` from `@oxog/dns/plugins`.
   *
   * @returns Copy of the server addresses
   *
   * @example
   * ```typescript
   * const servers = resolver.getServers();
   * // ['8.8.8.8', '1.1.1.1']
   * ```
   */
  getServers(): string[] {
    return [...this.kernel.context.customState.servers];
  }

  /**
   * Destroy the resolver and cleanup resources.
   *
   * Queries and health checks in progress (including queued ones) reject with
   * a `DnsError` whose code is `DESTROYED`, and so does every later call to
   * `resolve()`, `reverse()`, `reverseAll()` and `healthCheck()`. Periodic
   * health checks stop.
   *
   * @example
   * ```typescript
   * await resolver.destroy();
   * ```
   */
  async destroy(): Promise<void> {
    if (!this._destroyed) {
      this._destroyed = true;
      clearInterval(this._healthTimer);
      this._healthTimer = undefined;
      for (const [controller, call] of this._scopes) {
        controller.abort(DnsError.destroyed(call.domain, call.type));
      }
      this._scopes.clear();
    }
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
