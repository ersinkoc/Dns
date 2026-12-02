/**
 * DNSSEC Plugin
 *
 * DNSSEC helpers. Signatures are not verified: `validateDnssec()` always
 * returns `secure: false`; a resolver reports the upstream AD flag instead.
 *
 * @module
 */

import type { DnsPlugin, KernelEvent } from '../../types.js';
import type { DnsKernel, DnsKernelContext, PluginKernel } from '../../kernel.js';

/**
 * DNSSEC validation result.
 *
 * @example
 * ```typescript
 * const result: DnssecResult = {
 *   secure: true,
 *   reason: 'validated'
 * };
 * ```
 */
export interface DnssecResult {
  /** Whether validation succeeded */
  secure: boolean;
  /** Validation status or failure reason */
  reason: string;
  /** Signing key that validated */
  keyTag?: number;
}

/**
 * DNSSEC plugin state.
 *
 * @internal
 */
interface DnssecPluginState {
  /** Whether DNSSEC is enabled */
  enabled: boolean;
  /** Whether to reject invalid responses */
  requireValid: boolean;
  /** Trust anchors */
  trustAnchors: string[];
}

/**
 * Root DNSSEC trust anchors (simplified).
 *
 * In production, these would be the actual root KSK/ZSK keys.
 *
 * @internal
 */
const ROOT_TRUST_ANCHORS = [
  // Root key (simplified for demo purposes)
  '20326.8.192.32.68.145.8.161.52.122.252.10.199.111.118.137.234.149.50.175.82.132.25.2.86.107.253.241.180.56.61.202.83.23',
];

/**
 * DNSSEC plugin.
 *
 * Stores DNSSEC settings and trust anchors on a kernel. It does not verify
 * signatures (see `validateDnssec()`).
 *
 * @example
 * ```typescript
 * import { dnssecPlugin } from '@oxog/dns/plugins';
 *
 * kernel.use(dnssecPlugin);
 * ```
 */
export const dnssecPlugin: DnsPlugin<DnssecPluginState & DnsKernelContext> = {
  name: 'dnssec',
  version: '1.0.0',

  install(kernel: DnsKernel<DnssecPluginState>) {
    const options = kernel.context.options.dnssec;

    if (!options || (typeof options === 'object' && !options.enabled)) {
      return; // DNSSEC disabled
    }

    const opts =
      typeof options === 'boolean'
        ? { enabled: true, requireValid: true, trustAnchors: 'auto' as const }
        : {
            enabled: true,
            requireValid: options.requireValid ?? true,
            trustAnchors: options.trustAnchors ?? 'auto',
          };

    // Initialize state
    kernel.setState('enabled', opts.enabled);
    kernel.setState('requireValid', opts.requireValid);
    kernel.setState(
      'trustAnchors',
      opts.trustAnchors === 'auto' ? ROOT_TRUST_ANCHORS : opts.trustAnchors
    );

    // Listen for parsed response events
    // `dnssec-validated` is emitted by this plugin only and is not one of the
    // KernelEvent names, so it is cast where it is emitted.
    kernel.on('parsed-response', async (event) => {
      const data = event as { query: { name: string }; response: { flags: number } };
      const enabled = kernel.getState('enabled') as boolean;
      if (!enabled) return;

      // Check if AD (Authenticated Data) flag is set
      const adFlag = (data.response.flags & 0x0020) !== 0;

      if (adFlag) {
        // Response is DNSSEC validated
        await kernel.emit('dnssec-validated' as KernelEvent, {
          domain: data.query.name,
          result: { secure: true, reason: 'ad-flag-set' },
        });
      } else {
        // Response not validated
        await kernel.emit('dnssec-validated' as KernelEvent, {
          domain: data.query.name,
          result: { secure: false, reason: 'ad-flag-not-set' },
        });
      }
    });
  },

  onDestroy() {
    // Cleanup handled by kernel
  },
};

/**
 * Validate DNSSEC for a domain.
 *
 * Local signature (RRSIG/DNSKEY/DS) verification is not implemented yet, so
 * this always reports `secure: false` (`reason: 'validation-not-implemented'`
 * when enabled). Earlier versions returned `secure: true` without verifying
 * anything.
 *
 * @param kernel - DNS kernel
 * @param domain - Domain name
 * @returns Promise resolving to validation result
 *
 * @example
 * ```typescript
 * const result = await validateDnssec(kernel, 'example.com');
 * console.log(result); // { secure: false, reason: 'validation-not-implemented' }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/require-await -- public API returns a Promise; errors must reach callers as rejections
export async function validateDnssec(kernel: PluginKernel, _domain: string): Promise<DnssecResult> {
  const enabled = kernel.getState('enabled') as boolean;

  if (!enabled) {
    return { secure: false, reason: 'dnssec-disabled' };
  }

  // Local DNSSEC chain-of-trust validation (DNSKEY/DS/RRSIG verification) is
  // not implemented. Never report an unverified domain as secure: callers use
  // this result to make security decisions. To rely on an upstream validating
  // resolver, enable `dnssec` on the resolver and check `dnssecValid` (AD flag).
  return {
    secure: false,
    reason: 'validation-not-implemented',
  };
}

/**
 * Add a trust anchor.
 *
 * @param kernel - DNS kernel
 * @param anchor - Trust anchor key
 *
 * @example
 * ```typescript
 * addTrustAnchor(kernel, 'root-key-...'));
 * ```
 */
export function addTrustAnchor(kernel: PluginKernel, anchor: string): void {
  const trustAnchors = kernel.getState('trustAnchors') as string[];
  trustAnchors.push(anchor);
}

/**
 * Remove a trust anchor.
 *
 * @param kernel - DNS kernel
 * @param anchor - Trust anchor key
 * @returns True if anchor was removed
 *
 * @example
 * ```typescript
 * removeTrustAnchor(kernel, 'root-key-...');
 * ```
 */
export function removeTrustAnchor(kernel: PluginKernel, anchor: string): boolean {
  const trustAnchors = kernel.getState('trustAnchors') as string[];
  const index = trustAnchors.indexOf(anchor);
  if (index === -1) return false;
  trustAnchors.splice(index, 1);
  return true;
}

/**
 * Get all trust anchors.
 *
 * @param kernel - DNS kernel
 * @returns Array of trust anchors
 *
 * @example
 * ```typescript
 * const anchors = getTrustAnchors(kernel);
 * ```
 */
export function getTrustAnchors(kernel: PluginKernel): string[] {
  const trustAnchors = kernel.getState('trustAnchors') as string[];
  return [...trustAnchors];
}

/**
 * Check if DNSSEC is required.
 *
 * @param kernel - DNS kernel
 * @returns True if DNSSEC validation is required
 *
 * @example
 * ```typescript
 * if (isDnssecRequired(kernel)) {
 *   console.log('DNSSEC validation required');
 * }
 * ```
 */
export function isDnssecRequired(kernel: PluginKernel): boolean {
  return kernel.getState('requireValid') as boolean;
}

/**
 * Enable or disable DNSSEC.
 *
 * @param kernel - DNS kernel
 * @param enabled - Whether to enable DNSSEC
 *
 * @example
 * ```typescript
 * setDnssecEnabled(kernel, true);
 * ```
 */
export function setDnssecEnabled(kernel: PluginKernel, enabled: boolean): void {
  kernel.setState('enabled', enabled);
}
