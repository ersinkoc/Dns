/**
 * Record Parser Plugin
 *
 * Parses DNS wire format responses into structured data.
 *
 * @module
 */

import type { DnsPlugin } from '../../types.js';
import type { DnsKernel, DnsKernelContext, PluginKernel } from '../../kernel.js';
import type { DnsQuery } from '../../types.js';
import {
  parseRecords,
  isNXDOMAIN,
  isSERVFAIL,
  getMinTtl,
  sortSRVRecords,
} from '../../core/parser.js';
import { decodeResponse } from '../../core/wire.js';
import { DnsError } from '../../errors.js';

/**
 * Parsed response interface.
 *
 * @internal
 */
interface ParsedResponse {
  records: unknown[];
  ttl: number;
  answers: number;
}

/**
 * Record parser plugin context.
 *
 * @internal
 */
interface ParserState {
  /** Map of query IDs to original queries */
  queries: Map<number, DnsQuery>;
  /** Map of response keys to parsed responses */
  responses?: Map<string, ParsedResponse>;
}

/**
 * Record parser plugin.
 *
 * Automatically parses DNS wire format responses (`response` events) and
 * emits `parsed-response`. For NXDOMAIN, SERVFAIL and malformed responses it
 * emits `error`, unless the event carries `errorsHandled: true` (responses
 * emitted by a resolver: the resolver emits one `error` per failed lookup).
 *
 * @example
 * ```typescript
 * import { recordParserPlugin } from '@oxog/dns/plugins';
 *
 * kernel.use(recordParserPlugin);
 * ```
 */
export const recordParserPlugin: DnsPlugin<ParserState & DnsKernelContext> = {
  name: 'record-parser',
  version: '1.0.0',

  install(kernel: DnsKernel) {
    // Initialize state
    kernel.setState('queries', new Map());

    // Listen for query events to track query IDs
    kernel.on('query', (data: unknown) => {
      const state = kernel.getState('queries') as Map<number, DnsQuery> | undefined;
      if (state && data && typeof data === 'object' && 'queryId' in data && 'query' in data) {
        state.set((data as { queryId: number }).queryId, (data as { query: DnsQuery }).query);
      }
    });

    // Listen for response events to parse them
    kernel.on('response', async (data: unknown) => {
      const state = kernel.getState('queries') as Map<number, DnsQuery> | undefined;
      if (
        !state ||
        !data ||
        typeof data !== 'object' ||
        !('queryId' in data) ||
        !('buffer' in data)
      )
        return;

      const queryId = (data as { queryId: number }).queryId;
      const buffer = (data as { buffer: Buffer }).buffer;
      // A resolver reports a failed lookup itself (one 'error' event after
      // its retries) and marks its responses with `errorsHandled`; emitting
      // here too would count every failure twice.
      const reportErrors = !(data as { errorsHandled?: boolean }).errorsHandled;
      const query = state.get(queryId);
      if (!query) return;

      // A query receives one response; forget it on every path (including
      // NXDOMAIN/SERVFAIL/parse errors) so the map does not grow unbounded.
      state.delete(queryId);

      try {
        // Decode response
        const response = decodeResponse(buffer);

        // Check for NXDOMAIN
        if (isNXDOMAIN(response)) {
          if (reportErrors) await kernel.emit('error', DnsError.nxdomain(query.name));
          return;
        }

        // Check for SERVFAIL
        if (isSERVFAIL(response)) {
          if (reportErrors) await kernel.emit('error', DnsError.servfail(query.name, 'unknown'));
          return;
        }

        // Parse records
        let records = parseRecords(buffer, response, query.type);

        // Get minimum TTL
        const ttl = getMinTtl(response);

        // Sort SRV records if requested
        if (query.type === 'SRV' && query.options?.sortSrv) {
          records = sortSRVRecords(records as Parameters<typeof sortSRVRecords>[0]);
        }

        // Emit parsed response
        await kernel.emit('parsed-response', {
          query,
          records,
          ttl,
          response,
        });
      } catch (error) {
        if (reportErrors) await kernel.emit('error', error);
      }
    });
  },

  onDestroy() {
    // Cleanup handled by kernel
  },
};

/**
 * Get parsed response from kernel state.
 *
 * @param kernel - DNS kernel
 * @param key - Response key
 * @returns Parsed response or undefined
 *
 * @example
 * ```typescript
 * const parsed = getParsedResponse(kernel, 'example.com:A');
 * ```
 */
export function getParsedResponse(kernel: PluginKernel, key: string): ParsedResponse | undefined {
  const state = (kernel as DnsKernel<ParserState>).getState('responses');
  if (!state) return undefined;
  return state.get(key);
}

/**
 * Store parsed response in kernel state.
 *
 * @param kernel - DNS kernel
 * @param key - Response key
 * @param response - Parsed response
 *
 * @example
 * ```typescript
 * setParsedResponse(kernel, 'example.com:A', { records, ttl, answers });
 * ```
 */
export function setParsedResponse(
  kernel: PluginKernel,
  key: string,
  response: ParsedResponse
): void {
  let state = (kernel as DnsKernel<ParserState>).getState('responses');
  if (!state) {
    state = new Map();
    (kernel as DnsKernel<ParserState>).setState('responses', state);
  }
  state.set(key, response);
}

/**
 * Clear all parsed responses.
 *
 * @param kernel - DNS kernel
 *
 * @example
 * ```typescript
 * clearParsedResponses(kernel);
 * ```
 */
export function clearParsedResponses(kernel: PluginKernel): void {
  kernel.setState('responses', new Map());
}
