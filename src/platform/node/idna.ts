/**
 * IDNA (UTS #46) conversion on Node.js.
 *
 * The browser build replaces this module with `../browser/idna.ts`.
 *
 * @module
 * @internal
 */

import { domainToASCII } from 'node:url';

/**
 * Convert a (Unicode) domain to its ASCII form; `''` if it is invalid.
 *
 * @internal
 */
export function toASCII(domain: string): string {
  return domainToASCII(domain);
}
