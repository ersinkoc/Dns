# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- An event listener (`kernel.on(...)`, including those plugins register) that threw or rejected was silently ignored by `kernel.emit()`, so a broken plugin listener left no trace while lookups carried on. The failure is now printed with `console.error` (prefixed `[@oxog/dns]`); it still does not fail the lookup or stop the other listeners.
- A plugin with an async `install()` that rejected after `init()` had already run (for example one added to `resolver.kernel`, which the resolver initializes itself) disappeared without any report: the error waited for an `init()` that never came. It is now printed with `console.error`; before `init()` it still makes `init()` reject.
- The logger plugin swallowed errors thrown by the function given to `setLogFunction()`. The entry is still stored and the caller still carries on, but the failure is now printed with `console.error`.
- Console messages for a failing `onDestroy` and a failed resolver initialization now start with `[@oxog/dns]`.

## [1.4.4] - 2026-12-04

### Fixed

- `kernel.use()` ignored the promise returned by an async `install()`, although the plugin type allows one: a rejecting install escaped as an unhandled promise rejection (which stops the process on Node 15 and later), the plugin stayed registered, and `await kernel.init()` resolved as if nothing had failed. `init()` now waits for async installs; a failed one unregisters the plugin and its listeners, as a throwing synchronous install does, and `init()` rejects with a `PluginError` (`Plugin installation failed: ...`).
- `kernel.unregister(name)` logged a throwing `onDestroy()` but let a rejecting async `onDestroy()` escape as an unhandled promise rejection; it is now logged the same way, as `kernel.destroy()` already did.

## [1.4.3] - 2026-12-04

### Fixed

- A query `timeout` above 2^31 - 1 ms (about 24.8 days), such as `timeout: Infinity` or 30 days, failed every query with `TIMEOUT` after about 1 ms: the value went straight to `setTimeout`, which fires such delays at once. This affected UDP, TCP and DoH queries and queries waiting for a `maxConcurrent` slot. Timeouts are now capped at 2^31 - 1 ms, so a huge or infinite timeout means practically no timeout.

## [1.4.2] - 2026-12-03

### Fixed

- `kernel.unregister(name)` left the plugin's event listeners registered unless each listener carried a `plugin` property, so an unregistered plugin (the documented `install()` + `kernel.on()` pattern) kept receiving `query`, `parsed-response`, … events. It now removes every listener the plugin registered in `install()`; so does a `use()` whose `install()` throws.
- `getRecordTypeValue(name)` returned an `Object.prototype` member for names such as `toString` or `constructor` (a function instead of a type number). Unknown names, these included, now return `undefined`.
- `resolver.clearCache()` did not stop lookups that were already in flight from caching their answer: a query sent before the clear stored its (possibly outdated) records right after it, so the next lookups were served the old answer until its TTL ran out. Answers of lookups started before a `clearCache()` call (full or for one name and type) are no longer cached.

## [1.4.1] - 2026-12-02

### Documentation

- README examples are now tested (`tests/readme/`): each code block runs against local fake DNS/DoH servers and a drift guard fails when the README changes without the test. Two examples were fixed: the plugin example did not compile under `strict` (`install: (k) =>` left `k` and the `query` listener's `data` implicitly `any`; it is now `install: (k: DnsKernel) =>`), and the cancellation example left the aborted lookup's rejection unhandled (it now ends with `await pending.catch(...)`, which logs `'ABORTED'`).

## [1.4.0] - 2026-12-02

### Changed

- DNS-over-HTTPS answers must have `Content-Type: application/dns-message` (RFC 8484; parameters and letter case are ignored) and be at most 65,535 bytes, the largest DNS message. Other answers fail with `NETWORK_ERROR`; an oversized body is cancelled as soon as it passes the limit instead of being read to the end.
- `dohQuery()` and `dohQueryGet()` (`@oxog/dns/plugins`) now use the resolver's DoH transport: the answer must match the query (ID and question), pass the checks above, and errors are `DnsError`s (`NETWORK_ERROR`, `TIMEOUT` "Query timed out after …ms: name type", `ABORTED` through the new `options.signal`, `INVALID_QUERY` for a buffer that is not a DNS query) instead of plain `Error`s ("DoH request timed out after …ms"). `dohQueryGet()` also sends the headers set with `dohSetHeader()` (except `Content-Type`).
- Retry delays (the resolver's `retryDelay`/`retryBackoff`, and `calculateDelay()`/`withRetry()` of the retry plugin) are capped at 30 s.
- All-numeric server names that are not IPv4 addresses (`1.2.3`, `127.1`, `8.8.8.08`) are rejected as invalid servers. They used to reach the system resolver, which reads them as IPv4 shorthand (`127.1` is `127.0.0.1`).

### Deprecated

- `retryPlugin` reacting to kernel `error` events. It never retried anything: the event comes after a lookup has failed and cannot re-run it, so the plugin emitted a `retry` event for a retry that never happened. It now ignores `error` events and warns once per kernel. Use the resolver's `retries`, `retryDelay` and `retryBackoff` options, or `withRetry()` for your own calls. The plugin itself stays (it holds the settings `withRetry()` uses).

### Fixed

- After a truncated (TC) UDP answer, the TCP retry got the full `timeout` again, so one attempt could take almost twice `timeout`. The TCP retry now only gets the time that is left (also for `healthCheck()` probes).
- IPv4 addresses with leading zeros (`192.168.001.010`, `8.8.8.08`) were accepted: `reverse()`/`reverseAll()`/`ipToReverse()` queried a name no zone contains (`010.001.168.192.in-addr.arpa`) and such strings were used as IPv4 server addresses. `isValidIPv4()` (and `isValidIP()`, `isValidHost()`, `ipv4ToReverse()`) now reject them, like Node's `net.isIPv4()`.
- MX, SRV, SOA, CNAME, NS and PTR records whose data was shorter than their contents were completed with bytes of the following record (for example an MX record without an exchange name returned the next record's owner name). Such responses are now rejected as malformed (`UNKNOWN`, "Malformed DNS response", retried like other malformed answers).
- Names in responses were not checked against the DNS limits: `decodeName()` accepted names longer than 255 octets and the reserved label types (length bytes `0x40`–`0xBF`), and followed any number of compression pointers, so a hostile 64 KiB response could expand into tens of megabytes of names. Such responses are now rejected as malformed.
- `dohQueryGet()` appended `?dns=` to a server URL that already had a query string (`…/dns-query?ct=1?dns=…`); it now appends `&dns=`.
- Large retry delays (for example `retryDelay` above about 24.8 days, or many `retries` with exponential backoff) exceeded the `setTimeout` limit, so Node fired the timer after 1 ms and retried at once.

## [1.3.1] - 2026-12-02

### Fixed

- Resolvers with `cache` enabled returned the cached records array itself: changing a result (`records.push()`, `records.sort()`, editing an MX object, ...) changed what later cache hits returned. Results are now copies.
- `resolver.kernel.use(cachePlugin)` on a resolver with `cache` enabled replaced the resolver's own `cache` and `stats` state, so `getStats()` returned `undefined`/`NaN` counts. The cache plugin now refuses to install over existing `cache`/`stats` state (`PluginError`); the resolver's built-in cache (`cache` option) is the one to use. On a bare kernel nothing changes.

## [1.3.0] - 2026-12-02

### Added

- `require('@oxog/dns/browser')` loads a CommonJS copy of the browser build (`dist/browser/*.cjs`, types from `dist/index.d.cts`). The entry was ESM-only, so `require()` failed on Node 18 (`ERR_REQUIRE_ESM`) and on Node 20/22 it loaded the ESM build. `import` and the `browser` condition of `@oxog/dns` and `@oxog/dns/plugins` are unchanged.
- `typesVersions` for TypeScript projects with `moduleResolution: "node"` (node10), which ignores `exports`: `@oxog/dns/plugins` and `@oxog/dns/browser` now resolve to their type declarations there.

### Changed

- The timeout errors of the `doh` plugin helpers (`dohQuery()`, `dohQueryGet()`: "DoH request timed out after …ms") keep the `AbortError` as `cause`.
- Tooling: the repo follows the shared @oxog standard (ESLint 10 with typescript-eslint type-checked rules, TypeScript 5.9, publint and Are The Types Wrong in `test:package`, CI and release workflows). Lint fixes in the sources are type-only or do not change behaviour: kernel event listeners without an `await` are no longer `async` functions (the kernel calls them the same way), and fire-and-forget promises are marked with `void`.

## [1.2.1] - 2026-12-01

### Fixed

- A failed lookup emits one `error` kernel event instead of two: the `record-parser` core plugin also emitted `error` for NXDOMAIN, SERVFAIL and malformed responses (once per attempt, so retried failures were counted several times), which doubled the `errors-total` count of the `metrics` plugin and the error entries of the `logger` plugin. `response` events emitted by a resolver now carry `errorsHandled: true`, and the plugin leaves error reporting to the resolver for those; on a kernel without a resolver it still emits `error` as before.
- `getStats().averageDuration` is the mean duration of the queries answered over the network. It divided their total time by `totalQueries`, which also counts cache hits and failed queries (one 200 ms query plus one cache hit reported 101 ms instead of 200 ms).
- The built-in resolver cache evicts the least recently used entry when `maxSize` is exceeded, as documented; it evicted the oldest inserted entry even if it had just been served.
- `buildQueryWithKernel()` from `@oxog/dns/plugins` works in the browser build without a global `Buffer` (it threw `TypeError: buffer.writeUInt16BE is not a function`).
- `resolver.getServers()` returns a copy of the servers in use, including changes made with `addResolver()`/`removeResolver()`. The resolver no longer shares the `servers` array passed to `createResolver()`, so those helpers no longer modify the caller's array, and changing the returned array no longer changes the resolver.
- `cacheGet()` from the `cache` plugin counts hits and misses in `cacheGetStats()` and marks the entry as recently used.
- Quad9's DoH endpoint (`https://dns.quad9.net/dns-query`) does not work from Node.js: it answers Node's `fetch` (HTTP/1.1) with `505 HTTP Version Not Supported`, so `type: 'doh'` resolvers and the `doh` plugin helpers fail with it. It is removed from the `doh` plugin's internal server list (it was never selected as a default); use Cloudflare (`https://1.1.1.1/dns-query`, the default) or Google (`https://dns.google/dns-query`). In browsers, Quad9 may work.
- Package description, README and API docs no longer claim DNSSEC validation (the library reports the upstream AD flag and does not verify signatures) and no longer say the default `dns` instance uses the system DNS settings (it queries 8.8.8.8 and 1.1.1.1, or `https://1.1.1.1/dns-query` in the browser build).

## [1.2.0] - 2026-11-30

### Added

- Cancellation: `resolve()`, `reverse()`, `reverseAll()` (resolvers and the default `dns` instance) and `healthCheck()` accept `{ signal }` (`AbortSignal`). Aborting rejects with a `DnsError` with the new code `ABORTED` (the signal's reason is kept as `cause` when it is an `Error`) and releases the socket, timers, queue slot and pending-query entries at once; an already-aborted signal rejects before anything is sent. Aborted queries are not retried and do not mark the server as failed.
- `maxConcurrent` resolver option (default `Infinity`, i.e. unchanged behavior): at most that many queries are in flight; the rest wait in a FIFO queue. Queue time counts towards the query `timeout`, and queued queries can be aborted. Invalid values throw a `ValidationError`.
- `resolver.healthCheck(options?)` probes every configured server (or the DoH endpoint) in parallel and returns `ServerHealth[]` (`{ server, healthy, latency, error? }`); results update the server health used for failover/rotation. The `healthCheck` option, previously accepted but ignored, now runs these checks in the background: `true` every 30 seconds, or `{ interval, name, type, timeout }` (unref'd timer, stopped by `destroy()`).
- `DnsResolver#reverse(ip, options?)` and `DnsResolver#reverseAll(ip, options?)` on every resolver (previously only on the default `dns` instance).
- Browser build: a `browser` export condition for `@oxog/dns` and `@oxog/dns/plugins`, and an explicit `@oxog/dns/browser` entry. It contains no Node built-ins and does not need `Buffer`; DNS-over-HTTPS works with the global `fetch` and `Uint8Array` and is the default transport there. UDP/TCP reject with the new `NOT_SUPPORTED` code. The Node entries are unchanged.
- New `DnsErrorCode` values `ABORTED`, `DESTROYED` and `NOT_SUPPORTED`; `DnsError.aborted()` and `DnsError.destroyed()` factories; `HealthCheckOptions` and `ServerHealth` types; a `query-end` kernel event emitted when a query finishes on any path.
- The `metrics` plugin records `query-duration` for every answered query.

### Fixed

- Calling `resolve()` (or `reverse()`, `reverseAll()`, `healthCheck()`) after `destroy()` rejects with a `DnsError` (`DESTROYED`) instead of a `TypeError`; queries in progress when `destroy()` is called reject with `DESTROYED` instead of running to their timeout.
- The `metrics` plugin no longer leaks one timer entry per query: entries are removed when the query is answered, fails, times out or is aborted.
- The wire-format code (`encodeQuery`, `decodeResponse`, the record parsers, `bufferToIPv6`, `ipv4ToBuffer`, `ipv6ToBuffer`) and the DoH plugin helpers work on plain `Uint8Array`s when no global `Buffer` exists (they return `Buffer`s on Node, as before).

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
