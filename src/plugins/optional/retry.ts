/**
 * Retry Plugin
 *
 * Retry settings and the `withRetry()` helper with backoff strategies.
 *
 * @module
 */

import type { DnsPlugin } from '../../types.js';
import type { DnsKernel, DnsKernelContext, PluginKernel } from '../../kernel.js';
import { MAX_RETRY_DELAY } from '../../core/transport.js';

/**
 * Retry plugin state.
 *
 * @internal
 */
interface RetryPluginState {
  /** Maximum number of retries */
  maxRetries: number;
  /** Delay between retries in milliseconds */
  retryDelay: number;
  /** Backoff strategy */
  backoff: 'exponential' | 'linear' | 'constant';
  /** Current retry count */
  currentRetry: number;
}

/**
 * Retry plugin.
 *
 * Holds the retry settings (`retries`, `retryDelay`, `retryBackoff`) used by
 * `withRetry()` and `calculateDelay()`.
 *
 * **Deprecated behaviour:** the plugin does not retry failed lookups. A
 * kernel `'error'` event is emitted after a lookup has already failed and
 * cannot re-run it; earlier versions answered it with a `'retry'`
 * event for a retry that never happened. It now ignores `'error'` events and
 * warns once. Resolvers retry on their own: use the `retries`, `retryDelay`
 * and `retryBackoff` resolver options, or wrap your own calls in `withRetry()`.
 *
 * @example
 * ```typescript
 * import { retryPlugin, withRetry } from '@oxog/dns/plugins';
 *
 * kernel.use(retryPlugin);
 * const result = await withRetry(kernel, () => fetchSomething());
 * ```
 */
export const retryPlugin: DnsPlugin<RetryPluginState & DnsKernelContext> = {
  name: 'retry',
  version: '1.0.0',

  install(kernel: DnsKernel<RetryPluginState>) {
    const options = kernel.context.options;

    // Initialize state
    kernel.setState('maxRetries', options.retries ?? 2);
    kernel.setState('retryDelay', options.retryDelay ?? 100);
    kernel.setState('backoff', options.retryBackoff ?? 'exponential');
    kernel.setState('currentRetry', 0);

    // 'error' events cannot be retried (see above): warn once, do nothing
    let warned = false;
    kernel.on('error', () => {
      if (warned) return;
      warned = true;
      console.warn(
        '[@oxog/dns] retryPlugin does not retry failed lookups; use the resolver options retries/retryDelay/retryBackoff or withRetry().'
      );
    });
  },

  onDestroy() {
    // Cleanup handled by kernel
  },
};

/**
 * Calculate retry delay based on backoff strategy (at most 30 000 ms).
 *
 * @param kernel - DNS kernel
 * @param attempt - Current attempt number (0-indexed)
 * @returns Delay in milliseconds
 *
 * @example
 * ```typescript
 * const delay = calculateDelay(kernel, 0); // First retry
 * ```
 */
export function calculateDelay(kernel: PluginKernel, attempt: number): number {
  const baseDelay = kernel.getState('retryDelay') as number;
  const backoff = kernel.getState('backoff') as 'exponential' | 'linear' | 'constant';

  let delay: number;
  switch (backoff) {
    case 'exponential':
      delay = baseDelay * 2 ** attempt;
      break;
    case 'linear':
      delay = baseDelay * (attempt + 1);
      break;
    case 'constant':
    default:
      delay = baseDelay;
  }
  // Capped like the resolver's own retries (30 s)
  return Math.min(delay, MAX_RETRY_DELAY);
}

/**
 * Sleep for a specified duration.
 *
 * @param ms - Milliseconds to sleep
 * @returns Promise that resolves after the delay
 *
 * @example
 * ```typescript
 * await sleep(1000); // Sleep for 1 second
 * ```
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reset the retry counter.
 *
 * @param kernel - DNS kernel
 *
 * @example
 * ```typescript
 * resetRetryCounter(kernel);
 * ```
 */
export function resetRetryCounter(kernel: PluginKernel): void {
  kernel.setState('currentRetry', 0);
}

/**
 * Get the current retry count.
 *
 * @param kernel - DNS kernel
 * @returns Current retry count
 *
 * @example
 * ```typescript
 * const count = getRetryCount(kernel);
 * ```
 */
export function getRetryCount(kernel: PluginKernel): number {
  return kernel.getState('currentRetry') as number;
}

/**
 * Set the maximum number of retries.
 *
 * @param kernel - DNS kernel
 * @param maxRetries - Maximum retry count
 *
 * @example
 * ```typescript
 * setMaxRetries(kernel, 5);
 * ```
 */
export function setMaxRetries(kernel: PluginKernel, maxRetries: number): void {
  kernel.setState('maxRetries', Math.max(0, maxRetries));
}

/**
 * Set the retry delay.
 *
 * @param kernel - DNS kernel
 * @param delay - Delay in milliseconds
 *
 * @example
 * ```typescript
 * setRetryDelay(kernel, 200);
 * ```
 */
export function setRetryDelay(kernel: PluginKernel, delay: number): void {
  kernel.setState('retryDelay', Math.max(0, delay));
}

/**
 * Set the backoff strategy.
 *
 * @param kernel - DNS kernel
 * @param backoff - Backoff strategy
 *
 * @example
 * ```typescript
 * setBackoffStrategy(kernel, 'exponential');
 * ```
 */
export function setBackoffStrategy(
  kernel: PluginKernel,
  backoff: 'exponential' | 'linear' | 'constant'
): void {
  kernel.setState('backoff', backoff);
}

/**
 * Execute a function with retry logic.
 *
 * @param kernel - DNS kernel
 * @param fn - Function to execute
 * @returns Promise resolving to the function result
 *
 * @example
 * ```typescript
 * const result = await withRetry(kernel, async () => {
 *   return await fetch('https://example.com');
 * });
 * ```
 */
export async function withRetry<T>(kernel: PluginKernel, fn: () => Promise<T>): Promise<T> {
  const maxRetries = kernel.getState('maxRetries') as number;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt === maxRetries) {
        throw error;
      }

      // Calculate delay
      const delay = calculateDelay(kernel, attempt);

      // Update retry count
      kernel.setState('currentRetry', attempt + 1);

      // Emit retry event
      await kernel.emit('retry', {
        attempt: attempt + 1,
        maxRetries,
        delay,
        error,
      });

      // Wait before retry
      await sleep(delay);
    }
    /* v8 ignore next */
  }

  // This point is only reached if maxRetries is negative (which should not happen)
  // but TypeScript requires a return/throw after the loop
  /* v8 ignore next 2 */
  throw new Error('Retry logic failed');
}
