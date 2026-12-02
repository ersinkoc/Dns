/**
 * DNS-over-HTTPS (DoH) Plugin
 *
 * Secure DNS resolution using HTTPS.
 *
 * @module
 */

import { DnsErrorCode, type DnsPlugin, type QueryOptions, type RecordType } from '../../types.js';
import type { DnsKernel, DnsKernelContext, PluginKernel } from '../../kernel.js';
import { DnsError } from '../../errors.js';
import { readU16 } from '../../utils/bytes.js';
import { decodeName, getRecordTypeName } from '../../core/wire.js';
import { dohExchange, type QueryContext } from '../../core/transport.js';

/**
 * DoH plugin state.
 *
 * @internal
 */
interface DohPluginState {
  /** DoH server URL */
  server: string;
  /** Request timeout in milliseconds */
  timeout: number;
  /** Custom headers */
  headers: Record<string, string>;
}

/**
 * Default DoH servers.
 *
 * @internal
 */
const DEFAULT_SERVERS = {
  cloudflare: 'https://1.1.1.1/dns-query',
  google: 'https://dns.google/dns-query',
  // Not Quad9: https://dns.quad9.net/dns-query answers Node's fetch (HTTP/1.1)
  // with "505 HTTP Version Not Supported".
};

/**
 * DNS-over-HTTPS plugin.
 *
 * Provides secure DNS resolution via HTTPS.
 *
 * @example
 * ```typescript
 * import { dohPlugin } from '@oxog/dns/plugins';
 *
 * kernel.use(dohPlugin);
 * ```
 */
export const dohPlugin: DnsPlugin<DohPluginState & DnsKernelContext> = {
  name: 'doh',
  version: '1.0.0',

  install(kernel: DnsKernel<DohPluginState>) {
    const options = kernel.context.options;

    // Determine DoH server
    let server = options.server;
    if (!server) {
      const type = options.type;
      if (type === 'doh') {
        server = DEFAULT_SERVERS.cloudflare;
      }
    }

    // Initialize state
    kernel.setState('server', server ?? DEFAULT_SERVERS.cloudflare);
    kernel.setState('timeout', options.timeout ?? 5000);
    kernel.setState('headers', {
      Accept: 'application/dns-message',
      'Content-Type': 'application/dns-message',
    });
  },

  async onInit() {
    // Plugin initialized
  },

  onDestroy() {
    // Cleanup handled by kernel
  },
};

/**
 * Exchange context of a helper query: name and type come from the query's
 * question (used in errors), the timeout from `options` or the plugin state.
 *
 * @throws {DnsError} `INVALID_QUERY` when `query` is not a DNS query message
 * @internal
 */
function helperContext(
  kernel: PluginKernel,
  query: Uint8Array,
  options: QueryOptions | undefined
): QueryContext {
  let domain: string;
  let type: RecordType;
  try {
    const [name, end] = decodeName(query as Buffer, 12);
    domain = name || '.';
    type = getRecordTypeName(readU16(query, end)) as RecordType;
  } catch (error) {
    throw new DnsError(DnsErrorCode.INVALID_QUERY, 'queryBuffer is not a DNS query message', {
      cause: error as Error,
    });
  }
  return {
    domain,
    type,
    timeout: options?.timeout ?? (kernel.getState('timeout') as number),
    signal: options?.signal,
  };
}

/**
 * Execute a DoH query (POST).
 *
 * Uses the resolver's DoH transport: the response must be a 2xx
 * `application/dns-message` of at most 65,535 bytes that answers
 * `queryBuffer` (same ID and question). Custom headers set with
 * `dohSetHeader()` are sent along.
 *
 * @param kernel - DNS kernel
 * @param queryBuffer - DNS query message (e.g. from `encodeQuery()`)
 * @param options - `timeout` (ms) and `signal`
 * @returns Promise resolving to the response message
 * @throws {DnsError} `NETWORK_ERROR` (HTTP error, wrong content type, oversized or
 *   non-matching response, fetch failure), `TIMEOUT`, `ABORTED`, `INVALID_QUERY`
 *
 * @example
 * ```typescript
 * const buffer = await dohQuery(kernel, encodeQuery(1, 'example.com', 'A'));
 * ```
 */
export async function dohQuery(
  kernel: PluginKernel,
  queryBuffer: Buffer,
  options?: QueryOptions
): Promise<Buffer> {
  const ctx = helperContext(kernel, queryBuffer, options);
  return dohExchange(kernel.getState('server') as string, queryBuffer, ctx, {
    method: 'POST',
    headers: kernel.getState('headers') as Record<string, string>,
  });
}

/**
 * Execute a DoH query via GET (query base64url-encoded in the `dns`
 * parameter, appended with `&` when the server URL already has a query).
 *
 * Same checks and errors as `dohQuery()`.
 *
 * @param kernel - DNS kernel
 * @param queryBuffer - DNS query message (e.g. from `encodeQuery()`)
 * @param options - `timeout` (ms) and `signal`
 * @returns Promise resolving to the response message
 *
 * @example
 * ```typescript
 * const buffer = await dohQueryGet(kernel, encodeQuery(1, 'example.com', 'A'));
 * ```
 */
export async function dohQueryGet(
  kernel: PluginKernel,
  queryBuffer: Buffer,
  options?: QueryOptions
): Promise<Buffer> {
  const ctx = helperContext(kernel, queryBuffer, options);
  return dohExchange(kernel.getState('server') as string, queryBuffer, ctx, {
    method: 'GET',
    headers: kernel.getState('headers') as Record<string, string>,
  });
}

/**
 * Set the DoH server URL.
 *
 * @param kernel - DNS kernel
 * @param server - Server URL
 *
 * @example
 * ```typescript
 * dohSetServer(kernel, 'https://dns.google/dns-query');
 * ```
 */
export function dohSetServer(kernel: PluginKernel, server: string): void {
  kernel.setState('server', server);
}

/**
 * Get the DoH server URL.
 *
 * @param kernel - DNS kernel
 * @returns Server URL
 *
 * @example
 * ```typescript
 * const server = dohGetServer(kernel);
 * ```
 */
export function dohGetServer(kernel: PluginKernel): string {
  return kernel.getState('server') as string;
}

/**
 * Set a custom header for DoH requests.
 *
 * @param kernel - DNS kernel
 * @param name - Header name
 * @param value - Header value
 *
 * @example
 * ```typescript
 * dohSetHeader(kernel, 'X-Custom', 'value');
 * ```
 */
export function dohSetHeader(kernel: PluginKernel, name: string, value: string): void {
  const headers = kernel.getState('headers') as Record<string, string>;
  headers[name] = value;
}

/**
 * Get DoH configuration.
 *
 * @param kernel - DNS kernel
 * @returns DoH configuration
 *
 * @example
 * ```typescript
 * const config = dohGetConfig(kernel);
 * console.log(config); // { server: '...', timeout: 5000, headers: {...} }
 * ```
 */
export function dohGetConfig(kernel: PluginKernel): {
  server: string;
  timeout: number;
  headers: Record<string, string>;
} {
  return {
    server: kernel.getState('server') as string,
    timeout: kernel.getState('timeout') as number,
    headers: kernel.getState('headers') as Record<string, string>,
  };
}
