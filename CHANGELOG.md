# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-11-30

### Fixed

- `dns.resolve()`, `dns.reverse()` and `dns.reverseAll()` on the default instance no longer fail with "Maximum call stack size exceeded" (they called themselves). `dns.resolve()` is now also typed as returning the record array.
- Resolvers actually resolve: queries were malformed (names had no root label, QTYPE/QCLASS were written as single bytes, CAA was sent as type 1), the ID waited for differed from the ID on the wire (every query hung forever), and responses were never parsed (`records` was always `[]`).
- Responses are matched on ID, question and source address/port; stray or forged datagrams are ignored instead of ending the query.
- NXDOMAIN and SERVFAIL answers are reported as `DnsError` with `NXDOMAIN`/`SERVFAIL` codes; other RCODEs (REFUSED, FORMERR, ...) and malformed responses as `UNKNOWN`. Timeout and network errors now carry the real domain and record type instead of `example.com A`.
- `retries`, `retryDelay` and `retryBackoff` are honoured: timeouts, network errors, SERVFAIL/REFUSED and malformed answers are retried, on the next server when one is configured.
- `type: 'tcp'` and `type: 'doh'` are honoured (they were ignored); truncated UDP answers are retried over TCP.
- `cache: { enabled: false }` (the default) no longer caches; `minTtl`, `maxTtl` and `respectTtl` are applied; answers with TTL 0 are not served from the cache.
- Names with a trailing dot (`example.com.`), underscores (`_sip._tcp.example.com`, `_dmarc.example.com`) and internationalized names are accepted by `resolve()`.
- IPv6 DNS servers can be configured (previously rejected as invalid) and are queried over IPv6.
- TXT records made of several strings are returned joined instead of only the first string; an empty string no longer drops the rest (`parseTXTRecord`).
- CAA records are parsed per RFC 8659 (tag-length octet) instead of as a NUL-terminated tag.
- `bufferToIPv6` / `compressIPv6` keep `::` for leading, trailing and all-zero runs (`::1` was returned as `1`, `2001:db8::` as `2001:db8`).
- `isValidIPv6` rejects malformed addresses such as `1::2::3` and `1:2:3`; `expandIPv6` / `ipv6ToReverse` handle IPv4-embedded addresses (`::ffff:192.0.2.1`).
- `toPunycode` performs real IDNA conversion (it returned base64 text with an `xn--` prefix).
- `encodeName` always appends the root label and rejects empty labels (`a..b` was encoded as `a`) and names longer than 255 octets; compression offsets are correct.
- `encodeQuery` rejects unsupported record types.
- `decodeResponse` rejects records whose RDLENGTH runs past the end of the message.
- `buildQueryWithKernel` returns the ID that is written into the query.
- `getNextResolver` restores server health once every server has failed, instead of staying pinned to the first server.
- The `record-parser` plugin applies `sortSrv` (it discarded the sorted result) and forgets queries after error responses (unbounded growth).
- `validateDnssec` no longer reports `secure: true` without verifying anything; it returns `secure: false` with reason `validation-not-implemented`.
- `@oxog/dns` and `@oxog/dns/plugins` share one copy of the library code, so `instanceof DnsError` works for errors raised by plugins.
- Plugin helper functions (`cacheGet`, `getRetryCount`, `getNextResolver`, ...) accept a kernel created with `createKernel()` without casts.

### Added

- DNS servers may include a port (`'127.0.0.1:5353'`, `'[::1]:5353'`, `'dns.google:53'`).
- DNSSEC: with `dnssec` enabled the resolver requests and reports the upstream AD flag as `dnssecValid`; `requireValid: true` rejects unauthenticated answers with `DNSSEC_INVALID`.
- Query IDs are random.
- Type exports: `DnsPlugin`, `EventListener`, `DnsKernelContext`, `PluginKernel`, `DefaultDns`.
- `./package.json` export.

### Changed

- Repository and bug tracker URLs point to `github.com/ersinkoc/Dns`.
- CI runs lint, type checks (source and tests), tests with coverage, build and an installed-package check on Node 18-24; npm publishing is a manual workflow.

## [1.0.0] - 2026-01-04

### Added

- Initial release of `@oxog/dns`
- Zero-dependency DNS resolution library
- Support for all major DNS record types (A, AAAA, MX, TXT, CNAME, NS, SRV, SOA, CAA)
- DNS-over-HTTPS (DoH) support with Cloudflare, Google, and Quad9
- Intelligent TTL-aware caching with LRU eviction
- DNSSEC validation support
- Multiple resolver support with failover, round-robin, and random strategies
- Configurable timeouts and retry logic with exponential backoff
- Micro-kernel plugin architecture for extensibility
- Reverse DNS lookup (IP to hostname)
- Full TypeScript support with strict mode
- 100% test coverage with Vitest
- 20+ example files organized by category
- Comprehensive API documentation
- LLM-native design with llms.txt

### Core Plugins

- `record-parser` - DNS wire format parser
- `resolver-chain` - Resolver selection and failover
- `query-builder` - DNS query construction

### Optional Plugins

- `cache` - TTL-aware response caching
- `doh` - DNS-over-HTTPS transport
- `dnssec` - DNSSEC signature validation
- `retry` - Automatic retry with backoff
- `metrics` - Query timing and statistics
- `logger` - Query/response logging

### Documentation

- Complete README with quick start guide
- API reference for all public methods
- 20+ working examples
- Interactive website (https://dns.oxog.dev)

## [Unreleased]

### Planned

- EDNS0 support
- DNS over TLS (DoT)
- DNS over QUIC (DoQ)
- Zone transfer (AXFR/IXFR)
- DNS update support
- More caching strategies
- Persistent cache storage
