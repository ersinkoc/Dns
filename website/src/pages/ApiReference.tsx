import { CodeBlock } from '@/components/code/CodeBlock';

const API_SECTIONS = [
  {
    id: 'resolve',
    title: 'dns.resolve(domain, type, options?)',
    description:
      'Resolve DNS records with the default resolver (servers 8.8.8.8 and 1.1.1.1 over UDP in Node.js, https://1.1.1.1/dns-query in the browser build; no cache). Returns only the records: Promise<RecordTypeMap[T][]>.',
    code: `import { dns } from '@oxog/dns';

const ips = await dns.resolve('example.com', 'A');
// string[], e.g. ['93.184.216.34']

const mx = await dns.resolve('gmail.com', 'MX');
// MxRecord[], e.g. [{ priority: 5, exchange: 'gmail-smtp-in.l.google.com' }, ...]

// With options
const fresh = await dns.resolve('example.com', 'A', {
  timeout: 2000,                       // per-attempt timeout (ms)
  noCache: true,                       // bypass the cache (if enabled)
  signal: AbortSignal.timeout(5000)    // cancel the whole lookup
});`,
    params: [
      { name: 'domain', type: 'string', description: 'Domain name (a trailing dot, underscores and internationalized names are accepted)' },
      { name: 'type', type: 'RecordType', description: "'A' | 'AAAA' | 'MX' | 'TXT' | 'CNAME' | 'NS' | 'SRV' | 'PTR' | 'SOA' | 'CAA'" },
      { name: 'options', type: 'QueryOptions', description: '{ timeout?, noCache?, dnssec?, sortSrv?, signal? }' },
    ],
  },
  {
    id: 'reverse',
    title: 'dns.reverse(ip, options?) / dns.reverseAll(ip, options?)',
    description:
      "Reverse DNS lookup (PTR). reverse() returns the first host name (or '' if there is none), reverseAll() every PTR record. Resolvers created with createResolver() have the same methods.",
    code: `import { dns } from '@oxog/dns';

const hostname = await dns.reverse('8.8.8.8');
// 'dns.google'

const hostname6 = await dns.reverse('2001:4860:4860::8888');
// 'dns.google'

const names = await dns.reverseAll('8.8.8.8');
// ['dns.google']`,
    params: [
      { name: 'ip', type: 'string', description: 'IPv4 or IPv6 address' },
      { name: 'options', type: 'QueryOptions', description: 'Same options as resolve(), e.g. { signal }' },
    ],
  },
  {
    id: 'createResolver',
    title: 'createResolver(options?)',
    description:
      'Create a resolver with its own servers, transport, cache and retry policy (also available as dns.createResolver). Throws a ValidationError for an invalid maxConcurrent.',
    code: `import { createResolver } from '@oxog/dns';

const resolver = createResolver({
  servers: ['8.8.8.8', '1.1.1.1'],
  timeout: 5000,
  retries: 3,
  cache: { enabled: true },
  dnssec: { enabled: true },
  maxConcurrent: 50
});`,
    params: [
      { name: 'options', type: 'ResolverOptions', description: 'Resolver configuration (see Types)' },
    ],
  },
  {
    id: 'resolver-resolve',
    title: 'resolver.resolve(domain, type, options?)',
    description:
      'Resolve with a resolver. Unlike dns.resolve(), it returns the records with metadata: Promise<DnsResponse<RecordTypeMap[T]>>.',
    code: `import { createResolver } from '@oxog/dns';

const resolver = createResolver({ cache: true, dnssec: true });

const result = await resolver.resolve('example.com', 'A');
console.log(result.records);     // e.g. ['93.184.216.34']
console.log(result.ttl);         // lowest TTL of the answer (seconds)
console.log(result.cached);      // false on the first lookup
console.log(result.duration);    // milliseconds
console.log(result.resolver);    // server that answered, or 'cache'
console.log(result.dnssecValid); // upstream AD flag (only with dnssec enabled)`,
    params: [
      { name: 'domain', type: 'string', description: 'Domain name' },
      { name: 'type', type: 'RecordType', description: 'Record type' },
      { name: 'options', type: 'QueryOptions', description: '{ timeout?, noCache?, dnssec?, sortSrv?, signal? }' },
    ],
  },
  {
    id: 'healthCheck',
    title: 'resolver.healthCheck(options?)',
    description:
      'Send one probe to every configured server (or the DoH endpoint) in parallel. A server is healthy when it answers NOERROR or NXDOMAIN. Results also update the server health used for failover and rotation. Probes bypass the cache and maxConcurrent and are not retried.',
    code: `import { createResolver } from '@oxog/dns';

const resolver = createResolver({ servers: ['8.8.8.8', '9.9.9.9'] });

const report = await resolver.healthCheck();
// [
//   { server: '8.8.8.8', healthy: true, latency: 12 },
//   { server: '9.9.9.9', healthy: false, latency: 2001, error: DnsError (TIMEOUT) }
// ]

// Custom probe (default: root zone NS, timeout min(timeout, 2000) ms)
await resolver.healthCheck({ name: 'example.com', type: 'A', timeout: 1000 });`,
    params: [
      { name: 'options', type: 'HealthCheckOptions', description: '{ name?, type?, timeout?, signal? }' },
    ],
  },
  {
    id: 'resolver-methods',
    title: 'Other resolver methods',
    description:
      'Cache and statistics helpers, and destroy(), which stops background health checks and rejects queries in progress (and every later call) with a DESTROYED DnsError.',
    code: `import { createResolver } from '@oxog/dns';

const resolver = createResolver({ cache: { enabled: true } });

resolver.getCacheStats(); // { hits, misses, size, hitRate }
resolver.clearCache('example.com', 'A'); // one entry
resolver.clearCache();                   // everything
resolver.getStats();      // { totalQueries, successfulQueries, failedQueries, averageDuration }
                          // (averageDuration: ms per query answered over the network)
resolver.getServers();    // servers in use (a copy), e.g. ['8.8.8.8', '1.1.1.1']

await resolver.destroy();`,
    params: [] as { name: string; type: string; description: string }[],
  },
];

const TYPES_CODE = `interface ResolverOptions {
  /** DNS servers (default: ['8.8.8.8', '1.1.1.1']); 'host', 'host:port' or '[ipv6]:port' */
  servers?: string[];

  /** Per-attempt timeout in milliseconds (default: 5000) */
  timeout?: number;

  /** Number of retries on failure (default: 2) */
  retries?: number;

  /** Delay between retries in milliseconds (default: 100) */
  retryDelay?: number;

  /** Retry backoff strategy (default: 'exponential') */
  retryBackoff?: 'exponential' | 'linear' | 'constant';

  /** Response caching (default: disabled) */
  cache?: CacheOptions | boolean;

  /** Request and report the upstream AD flag (default: disabled) */
  dnssec?: DnssecOptions | boolean;

  /** Transport (default: 'udp' in Node.js, 'doh' in the browser build) */
  type?: 'udp' | 'tcp' | 'doh';

  /** DoH endpoint (default: 'https://1.1.1.1/dns-query') */
  server?: string;

  /** Server rotation strategy (default: 'failover') */
  rotationStrategy?: 'failover' | 'round-robin' | 'random';

  /** Background health checks: true (every 30 s) or options (default: off) */
  healthCheck?: boolean | HealthCheckOptions;

  /** Maximum queries in flight; the rest wait in a FIFO queue (default: Infinity) */
  maxConcurrent?: number;
}

interface CacheOptions {
  enabled: boolean;
  maxSize?: number;      // Maximum entries; the least recently used one is dropped (default: 1000)
  respectTtl?: boolean;  // false: keep entries for maxTtl instead of the TTL (default: true)
  minTtl?: number;       // Lower bound for the TTL, in seconds (default: 0)
  maxTtl?: number;       // Upper bound for the TTL, in seconds (default: none)
}

interface DnssecOptions {
  enabled: boolean;
  requireValid?: boolean; // Reject answers without the AD flag (DNSSEC_INVALID)
  trustAnchors?: 'auto' | string[]; // Accepted but not used: no local validation
}

interface HealthCheckOptions {
  enabled?: boolean;     // Periodic checks (default: true when an object is given)
  interval?: number;     // ms between periodic checks (default: 30000)
  name?: string;         // Probe name (default: '.', the root zone)
  type?: RecordType;     // Probe type (default: 'NS')
  timeout?: number;      // Per-server timeout (default: min(timeout, 2000))
  signal?: AbortSignal;  // Cancel an on-demand check
}

interface DnsResponse<T> {
  records: T[];
  ttl: number;           // Lowest TTL of the answer, in seconds
  cached: boolean;
  duration: number;      // Milliseconds
  dnssecValid?: boolean; // AD flag, only when DNSSEC is enabled
  resolver: string;      // Server that answered, or 'cache'
}

interface ServerHealth {
  server: string;
  healthy: boolean;
  latency: number;       // Milliseconds until the answer or failure
  error?: DnsError;      // Why the server is unhealthy
}`;

const RECORD_TYPES_CODE = `type RecordType =
  | 'A'      // IPv4 address -> string[]
  | 'AAAA'   // IPv6 address -> string[]
  | 'MX'     // Mail server -> { priority: number; exchange: string; }[]
  | 'TXT'    // Text record -> string[] (multi-string records are joined)
  | 'CNAME'  // Alias -> string[]
  | 'NS'     // Nameserver -> string[]
  | 'SRV'    // Service -> { priority: number; weight: number; port: number; target: string; }[]
  | 'PTR'    // Reverse DNS -> string[]
  | 'SOA'    // Zone authority -> { nsname, hostmaster, serial, refresh, retry, expire, minttl }[]
  | 'CAA';   // CA authorization -> { critical: boolean; tag: string; value: string; }[]`;

const DNSSEC_CODE = `import { createResolver, DnsError, DnsErrorCode } from '@oxog/dns';

// Use a validating resolver over a trusted path, e.g. DoH
const resolver = createResolver({
  type: 'doh',
  server: 'https://1.1.1.1/dns-query',
  dnssec: { enabled: true, requireValid: true }
});

try {
  const result = await resolver.resolve('example.com', 'A');
  console.log(result.dnssecValid); // true: the upstream resolver validated the answer
} catch (error) {
  if (error instanceof DnsError && error.code === DnsErrorCode.DNSSEC_INVALID) {
    console.log('Answer is not authenticated (AD flag not set)');
  }
}`;

const ERROR_CODE = `import { dns, DnsError, DnsErrorCode } from '@oxog/dns';

try {
  await dns.resolve('nonexistent-domain.example', 'A');
} catch (error) {
  if (error instanceof DnsError) {
    console.log(error.code, error.domain, error.recordType);
    switch (error.code) {
      case DnsErrorCode.NXDOMAIN:
        console.log('Domain does not exist');
        break;
      case DnsErrorCode.TIMEOUT:
        console.log('Query timed out');
        break;
      case DnsErrorCode.SERVFAIL:
        console.log('Server failed');
        break;
      case DnsErrorCode.ABORTED:
        console.log('Cancelled through the AbortSignal');
        break;
    }
  }
}

// DnsErrorCode values
// NXDOMAIN        The name does not exist (not retried)
// SERVFAIL        The server failed to answer (retried)
// TIMEOUT         No answer within timeout, including time queued for maxConcurrent
// NETWORK_ERROR   Socket or HTTP failure
// INVALID_QUERY   Invalid name or unsupported record type
// DNSSEC_INVALID  requireValid is set and the answer has no AD flag
// ABORTED         Cancelled through options.signal
// DESTROYED       resolver.destroy() was called before or during the call
// NOT_SUPPORTED   UDP/TCP requested in the browser build
// UNKNOWN         Other RCODEs (REFUSED, FORMERR, ...) and malformed answers`;

export function ApiReference() {
  return (
    <div className="container mx-auto px-4 py-12">
      <div className="max-w-4xl mx-auto">
        <header className="mb-12">
          <h1 className="text-4xl font-bold mb-4">API Reference</h1>
          <p className="text-lg text-muted-foreground">
            Complete API documentation for @oxog/dns.
          </p>
        </header>

        {/* Table of contents */}
        <nav className="mb-12 p-6 rounded-xl border border-border bg-card">
          <h2 className="font-semibold mb-4">Contents</h2>
          <ul className="space-y-2 text-sm">
            <li>
              <a href="#functions" className="text-muted-foreground hover:text-foreground transition-colors">
                Functions
              </a>
              <ul className="ml-4 mt-2 space-y-1">
                {API_SECTIONS.map((section) => (
                  <li key={section.id}>
                    <a href={`#${section.id}`} className="text-muted-foreground hover:text-foreground transition-colors">
                      {section.title.split('(')[0]}
                    </a>
                  </li>
                ))}
              </ul>
            </li>
            <li>
              <a href="#types" className="text-muted-foreground hover:text-foreground transition-colors">
                Types
              </a>
            </li>
            <li>
              <a href="#record-types" className="text-muted-foreground hover:text-foreground transition-colors">
                Record Types
              </a>
            </li>
            <li>
              <a href="#dnssec" className="text-muted-foreground hover:text-foreground transition-colors">
                DNSSEC
              </a>
            </li>
            <li>
              <a href="#errors" className="text-muted-foreground hover:text-foreground transition-colors">
                Error Handling
              </a>
            </li>
          </ul>
        </nav>

        {/* Functions */}
        <section id="functions" className="mb-16">
          <h2 className="text-2xl font-bold mb-8">Functions</h2>
          <div className="space-y-12">
            {API_SECTIONS.map((section) => (
              <div key={section.id} id={section.id}>
                <h3 className="text-xl font-semibold font-mono mb-2">{section.title}</h3>
                <p className="text-muted-foreground mb-4">{section.description}</p>

                {/* Parameters table */}
                {section.params.length > 0 && (
                <div className="mb-4 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border">
                        <th className="text-left py-2 pr-4 font-medium">Parameter</th>
                        <th className="text-left py-2 pr-4 font-medium">Type</th>
                        <th className="text-left py-2 font-medium">Description</th>
                      </tr>
                    </thead>
                    <tbody>
                      {section.params.map((param) => (
                        <tr key={param.name} className="border-b border-border/50">
                          <td className="py-2 pr-4">
                            <code className="text-primary">{param.name}</code>
                          </td>
                          <td className="py-2 pr-4">
                            <code className="text-muted-foreground">{param.type}</code>
                          </td>
                          <td className="py-2 text-muted-foreground">{param.description}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                )}

                <CodeBlock code={section.code} language="typescript" />
              </div>
            ))}
          </div>
        </section>

        {/* Types */}
        <section id="types" className="mb-16">
          <h2 className="text-2xl font-bold mb-4">Types</h2>
          <p className="text-muted-foreground mb-4">
            Resolver options with their defaults, and the shapes returned by the resolver.
          </p>
          <CodeBlock code={TYPES_CODE} language="typescript" filename="types.ts" />
        </section>

        {/* Record Types */}
        <section id="record-types" className="mb-16">
          <h2 className="text-2xl font-bold mb-4">Record Types</h2>
          <p className="text-muted-foreground mb-4">
            Supported DNS record types and their return values.
          </p>
          <CodeBlock code={RECORD_TYPES_CODE} language="typescript" filename="types.ts" />
        </section>

        {/* DNSSEC */}
        <section id="dnssec" className="mb-16">
          <h2 className="text-2xl font-bold mb-4">DNSSEC</h2>
          <p className="text-muted-foreground mb-4">
            With <code className="px-1.5 py-0.5 rounded bg-muted text-sm">dnssec</code> enabled the resolver sets the AD bit in its queries
            and reports the AD flag of the answer as <code className="px-1.5 py-0.5 rounded bg-muted text-sm">dnssecValid</code>;{' '}
            <code className="px-1.5 py-0.5 rounded bg-muted text-sm">requireValid: true</code> turns unauthenticated answers into a{' '}
            <code className="px-1.5 py-0.5 rounded bg-muted text-sm">DNSSEC_INVALID</code> error. Signatures (RRSIG, DNSKEY, DS) are not
            verified locally, so this is only as trustworthy as the upstream resolver and the path to it.
          </p>
          <CodeBlock code={DNSSEC_CODE} language="typescript" filename="dnssec.ts" />
        </section>

        {/* Error Handling */}
        <section id="errors">
          <h2 className="text-2xl font-bold mb-4">Error Handling</h2>
          <p className="text-muted-foreground mb-4">
            @oxog/dns throws <code className="px-1.5 py-0.5 rounded bg-muted text-sm">DnsError</code> with
            specific error codes for different failure scenarios.
          </p>
          <CodeBlock code={ERROR_CODE} language="typescript" filename="errors.ts" />
        </section>
      </div>
    </div>
  );
}
