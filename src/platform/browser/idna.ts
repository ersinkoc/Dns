/**
 * IDNA (UTS #46) conversion in browsers, through the WHATWG URL host parser
 * (the same algorithm Node's `url.domainToASCII` uses).
 *
 * Replaces `../node/idna.ts` in the browser build.
 *
 * @module
 * @internal
 */

/** Characters that would end the host part of a URL. @internal */
const NOT_A_HOST = /[\s/?#@:\\%[\]]/;

/**
 * Convert a (Unicode) domain to its ASCII form; `''` if it is invalid.
 *
 * @internal
 */
export function toASCII(domain: string): string {
  if (NOT_A_HOST.test(domain)) return '';
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return '';
  }
}
