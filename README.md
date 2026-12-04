# @oxog/dns

<div align="center">

Zero-dependency DNS resolver for Node.js and browsers: UDP, TCP and DNS-over-HTTPS, with caching, retries and failover

[![npm version](https://badge.fury.io/js/%40oxog%2Fdns.svg)](https://www.npmjs.com/package/@oxog/dns)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E=18-green)](https://nodejs.org/)
[![License](https://img.shields.io/badge/License-MIT-yellow)](LICENSE)

[Documentation](https://dns.oxog.dev) · [GitHub](https://github.com/ersinkoc/Dns)

</div>

## Features

- **Zero Runtime Dependencies** - No external dependencies in production
- **All Major Record Types** - A, AAAA, MX, TXT, CNAME, NS, SRV, SOA, CAA
- **DNS-over-HTTPS (DoH)** - Secure, privacy-preserving DNS queries
- **Intelligent Caching** - TTL-aware caching; the least recently used entry is dropped at `maxSize`
- **DNSSEC (AD flag)** - Optionally request and report upstream DNSSEC validation
- **Multiple Resolvers** - Configure multiple DNS servers (IPv4, IPv6, custom ports) with failover and retries
- **UDP, TCP and DoH** - Automatic TCP fallback for truncated UDP answers
- **Cancellation** - `AbortSignal` support for every lookup
- **Concurrency Limit** - Optional `maxConcurrent` queue for in-flight queries
- **Health Checks** - Per-server status and latency, optionally in the background
- **Browser Support** - DNS-over-HTTPS in browsers with only `fetch` and `Uint8Array`
- **Plugin Architecture** - Extensible micro-kernel design
- **100% TypeScript** - Full type safety with strict mode
- **100% Test Coverage** - Comprehensive test suite

## Installation

```bash
npm install @oxog/dns
```

## Quick Start

```typescript
import { dns } from '@oxog/dns';

// Simple A record lookup
const ips = await dns.resolve('example.com', 'A');
console.log(ips); // ['93.184.216.34']

// MX record lookup
const mx = await dns.resolve('gmail.com', 'MX');
console.log(mx);
// [{ priority: 5, exchange: 'gmail-smtp-in.l.google.com' }, ...]

// Reverse DNS lookup
const hostname = await dns.reverse('8.8.8.8');
console.log(hostname); // 'dns.google'

// Create custom resolver
const resolver = dns.createResolver({
  servers: ['8.8.8.8', '1.1.1.1'],
  timeout: 5000,
  cache: { enabled: true }
});

const result = await resolver.resolve('example.com', 'A');
console.log(result.records); // ['93.184.216.34']
console.log(result.ttl); // 3600
```

## Record Types

| Type | Description | Example Output |
|------|-------------|----------------|
| `A` | IPv4 address | `['93.184.216.34']` |
| `AAAA` | IPv6 address | `['2606:2800:220:1:248:1893:25c8:1946']` |
| `MX` | Mail server | `[{ priority: 5, exchange: '...' }]` |
| `TXT` | Text record | `['v=spf1 -all']` |
| `CNAME` | Alias | `['example.com']` |
| `NS` | Nameserver | `['ns1.example.com']` |
| `SRV` | Service | `[{ priority, weight, port, target }]` |
| `SOA` | Zone authority | `[{ nsname, hostmaster, serial, ... }]` |
| `CAA` | CA authorization | `[{ critical, tag, value }]` |

## DNS-over-HTTPS

```typescript
import { createResolver } from '@oxog/dns';

const resolver = createResolver({
  type: 'doh',
  server: 'https://1.1.1.1/dns-query' // Cloudflare
});

// Or use Google
const googleResolver = createResolver({
  type: 'doh',
  server: 'https://dns.google/dns-query'
});

await resolver.resolve('example.com', 'A');
```

DoH answers must be `Content-Type: application/dns-message` and at most 65,535 bytes
(the largest DNS message); anything else fails with `NETWORK_ERROR`.

## Caching

```typescript
const resolver = createResolver({
  cache: {
    enabled: true,
    maxSize: 1000,        // Maximum entries
    respectTtl: true,      // Honor DNS TTL
    minTtl: 60,            // Minimum TTL (seconds)
    maxTtl: 86400          // Maximum TTL (seconds)
  }
});

// Check cache stats
const stats = resolver.getCacheStats();
console.log(stats);
// { hits: 150, misses: 20, size: 45, hitRate: 0.882 }

// Clear cache
resolver.clearCache();
resolver.clearCache('example.com', 'A');
```

## Multiple Resolvers

```typescript
const resolver = createResolver({
  servers: ['8.8.8.8', '1.1.1.1', '9.9.9.9'],
  rotationStrategy: 'failover',  // or 'round-robin', 'random'
  healthCheck: true,             // probe every server every 30 s (see Health Checks)
  retries: 3,
  retryDelay: 100,
  retryBackoff: 'exponential'
});

// Get active servers
const servers = resolver.getServers();
```

Servers may be IPv4 or IPv6 addresses or host names, optionally with a port:
`'1.1.1.1'`, `'2606:4700:4700::1111'`, `'127.0.0.1:5353'`, `'[::1]:5353'`.
Timeouts, network errors, `SERVFAIL` and `REFUSED` answers are retried (on the
next server when there is one) up to `retries` times; `NXDOMAIN` is not retried.

## Health Checks

`resolver.healthCheck()` sends one query to every configured server (or the DoH
endpoint) in parallel and reports whether it answered and how fast:

```typescript
const report = await resolver.healthCheck();
// [
//   { server: '8.8.8.8', healthy: true, latency: 12 },
//   { server: '9.9.9.9', healthy: false, latency: 2001, error: DnsError(TIMEOUT) }
// ]

// Probe a specific name/type with a custom per-server timeout
await resolver.healthCheck({ name: 'example.com', type: 'A', timeout: 1000 });
```

A server is healthy when it answers with NOERROR or NXDOMAIN; timeouts, network
errors, SERVFAIL, REFUSED and other RCODEs make it unhealthy (`error` says why).
The default probe is the root zone NS record (`name: '.'`, `type: 'NS'`) with a
timeout of `min(timeout, 2000)` ms. Results also update the server health used
by `rotationStrategy`: unhealthy servers are skipped until a later check (or
the reset after every server failed) marks them healthy again. Probes are not
retried, bypass the cache and do not count towards `maxConcurrent`.

The `healthCheck` option runs checks in the background (the timer does not keep
the process alive and stops on `destroy()`):

```typescript
createResolver({ healthCheck: true }); // every 30 s, default probe
createResolver({ healthCheck: { interval: 60_000, name: 'example.com', type: 'A', timeout: 1000 } });
```

## Cancellation (AbortSignal)

Every lookup accepts a `signal`. When it aborts, the lookup rejects with a
`DnsError` whose code is `ABORTED` (the signal's reason is kept as `cause` when it
is an `Error`), and its socket, timers and queue slot are released at once. An
already-aborted signal rejects immediately without sending anything. Aborted
lookups are not retried.

```typescript
const controller = new AbortController();
const pending = resolver.resolve('example.com', 'A', { signal: controller.signal });
controller.abort();
await pending.catch((error) => console.log(error.code)); // 'ABORTED'

await dns.resolve('example.com', 'MX', { signal: AbortSignal.timeout(1000) });
await dns.reverse('8.8.8.8', { signal });
await resolver.healthCheck({ signal });
```

## Concurrency Limit

```typescript
const resolver = createResolver({ maxConcurrent: 10 });
```

At most `maxConcurrent` queries are in flight at once (default: `Infinity`, no
limit); the rest wait in a FIFO queue. Time spent in the queue counts towards the
query's `timeout` (a query that cannot start in time rejects with `TIMEOUT`), and
queued queries can be aborted. Cache hits do not take a slot; each retry
attempt takes one.

## Browser

The package has a `browser` export condition (picked by bundlers such as Vite,
webpack and esbuild for browser targets) and an explicit `@oxog/dns/browser`
entry (ESM, and CommonJS for `require()`). The browser build has no Node
built-ins and does not need `Buffer`: DNS-over-HTTPS works with the global
`fetch` and `Uint8Array`, and it is the default transport there.

```typescript
import { createResolver } from '@oxog/dns'; // or '@oxog/dns/browser'

const resolver = createResolver({ server: 'https://dns.google/dns-query' }); // type: 'doh' by default
const { records } = await resolver.resolve('example.com', 'A');
```

In the browser build, `type: 'udp'` and `type: 'tcp'` reject with a `DnsError`
whose code is `NOT_SUPPORTED`. Functions that return bytes (`encodeQuery`,
`ipv4ToBuffer`, ...) return a plain `Uint8Array` when no global `Buffer` exists;
the `Buffer utilities` (`concatBuffers`, `hexToBuffer`, ...) still need a
`Buffer` implementation. The DoH server must allow cross-origin requests (the
public Cloudflare and Google endpoints do).

## TCP

```typescript
const resolver = createResolver({ type: 'tcp', servers: ['8.8.8.8'] });
```

Over UDP (the default), truncated answers are retried over TCP automatically.

## DNSSEC

```typescript
const resolver = createResolver({ dnssec: { enabled: true, requireValid: true } });

const result = await resolver.resolve('example.com', 'A');
console.log(result.dnssecValid); // true when the upstream resolver validated the answer
```

With `dnssec` enabled the resolver asks the upstream (validating) server to report
validation and exposes its AD flag as `dnssecValid`; `requireValid: true` turns
unauthenticated answers into a `DNSSEC_INVALID` error. Signatures are not verified
locally, so only rely on this with a trusted resolver over a trusted path (e.g. DoH).

## Error Handling

```typescript
import { DnsError, DnsErrorCode } from '@oxog/dns';

try {
  await dns.resolve('nonexistent-domain.com', 'A');
} catch (error) {
  if (error instanceof DnsError) {
    if (error.code === DnsErrorCode.NXDOMAIN) {
      console.log('Domain does not exist');
    } else if (error.code === DnsErrorCode.TIMEOUT) {
      console.log('Query timed out');
    }
  }
}
```

| Code | Meaning |
|------|---------|
| `NXDOMAIN` | The name does not exist |
| `SERVFAIL` | The server failed to answer |
| `TIMEOUT` | No answer within `timeout` (including time queued for `maxConcurrent`) |
| `NETWORK_ERROR` | Socket/HTTP failure |
| `INVALID_QUERY` | Invalid name or record type |
| `DNSSEC_INVALID` | `requireValid` and the answer is not authenticated |
| `ABORTED` | Cancelled through `signal` |
| `DESTROYED` | The resolver was destroyed (`resolver.destroy()`) before or during the call |
| `NOT_SUPPORTED` | UDP/TCP requested in the browser build |
| `UNKNOWN` | Other RCODEs (REFUSED, FORMERR, ...) and malformed answers |

## Advanced: Plugin System

```typescript
import { DnsKernel, createKernel } from '@oxog/dns';

const kernel = createKernel({ timeout: 5000 });

// Register custom plugin
kernel.use({
  name: 'my-plugin',
  version: '1.0.0',
  install: (k: DnsKernel) => {
    k.on('query', async (data) => {
      console.log('Query:', data);
    });
  }
});

await kernel.init();
```

Errors thrown by your plugin callbacks: a throwing `install()` makes `use()` throw, and a
rejecting async `install()` or a failing `onInit()` rejects `init()`. Where nobody is waiting, they
are printed with `console.error`, prefixed `[@oxog/dns]`: an event listener that throws or rejects
(it never fails the lookup that emitted the event, nor stops the other listeners), an `onDestroy`
failure, an async `install()` that fails after `init()` has run, and a failing logger-plugin log
function.

## API Reference

### dns.resolve(domain, type, options?)

Resolve DNS records for a domain.

```typescript
const records = await dns.resolve('example.com', 'A');
```

`options`: `timeout`, `noCache`, `dnssec`, `sortSrv` and `signal` (`AbortSignal`).

### dns.reverse(ip, options?) / dns.reverseAll(ip, options?)

Reverse DNS lookup from IP to hostname (`reverseAll` returns every PTR record).
Resolvers created with `createResolver()` have the same methods.

```typescript
const hostname = await dns.reverse('8.8.8.8');
```

### dns.createResolver(options?)

Create a custom DNS resolver.

```typescript
const resolver = dns.createResolver({
  servers: ['8.8.8.8'],
  timeout: 5000,
  cache: { enabled: true }
});
```

| Option | Default | Description |
|--------|---------|-------------|
| `servers` | `['8.8.8.8', '1.1.1.1']` | DNS servers (`host`, `host:port`, `[ipv6]:port`) |
| `type` | `'udp'` (`'doh'` in the browser build) | `'udp'`, `'tcp'` or `'doh'` |
| `server` | `'https://1.1.1.1/dns-query'` | DoH endpoint |
| `timeout` | `5000` | Per-attempt timeout in ms |
| `retries` / `retryDelay` / `retryBackoff` | `2` / `100` / `'exponential'` | Retry policy (each delay is capped at 30 s) |
| `cache` | `false` | `true` or `{ enabled, maxSize, respectTtl, minTtl, maxTtl }` |
| `dnssec` | `false` | `true` or `{ enabled, requireValid }` |
| `rotationStrategy` | `'failover'` | `'failover'`, `'round-robin'` or `'random'` |
| `healthCheck` | `false` | `true` or `{ enabled, interval, name, type, timeout }` |
| `maxConcurrent` | `Infinity` | Maximum queries in flight (a number >= 1) |

### resolver.healthCheck(options?)

Check every server; returns `ServerHealth[]` (`{ server, healthy, latency, error? }`).
See [Health Checks](#health-checks).

### resolver.destroy()

Stops background health checks and rejects queries in progress (and every later
call) with a `DESTROYED` `DnsError`.

## License

MIT © 2025 Ersin Koç

---

[Documentation](https://dns.oxog.dev) · [GitHub](https://github.com/ersinkoc/Dns)
