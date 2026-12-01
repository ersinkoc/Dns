import { DocsLayout } from './DocsLayout';
import { CodeBlock } from '@/components/code/CodeBlock';

const BASIC_EXAMPLE = `import { dns } from '@oxog/dns';

// A record lookup
const ips = await dns.resolve('example.com', 'A');
console.log(ips);
// e.g. ['93.184.216.34']

// AAAA record lookup
const ipv6 = await dns.resolve('example.com', 'AAAA');
console.log(ipv6);
// e.g. ['2606:2800:220:1:248:1893:25c8:1946']`;

const MX_EXAMPLE = `import { dns } from '@oxog/dns';

// MX record lookup
const mx = await dns.resolve('gmail.com', 'MX');
console.log(mx);
// e.g. [
//   { priority: 20, exchange: 'alt2.gmail-smtp-in.l.google.com' },
//   { priority: 5, exchange: 'gmail-smtp-in.l.google.com' },
//   ...
// ]  (in the order the server returned them)

// Sort by priority yourself (lowest value first)
const ordered = [...mx].sort((a, b) => a.priority - b.priority);
console.log(ordered[0]?.exchange); // 'gmail-smtp-in.l.google.com'`;

const TXT_EXAMPLE = `import { dns } from '@oxog/dns';

// TXT record lookup (e.g., for SPF, DKIM)
// A record made of several strings is returned joined into one string
const txt = await dns.resolve('google.com', 'TXT');
console.log(txt);
// ['v=spf1 include:_spf.google.com ~all', ...]`;

const REVERSE_EXAMPLE = `import { dns } from '@oxog/dns';

// Reverse DNS lookup (first PTR record, or '' if there is none)
const hostname = await dns.reverse('8.8.8.8');
console.log(hostname);
// 'dns.google'

// Every PTR record
const names = await dns.reverseAll('8.8.8.8');
console.log(names);
// ['dns.google']`;

const RESOLVER_EXAMPLE = `import { createResolver } from '@oxog/dns';

// Create a custom resolver
const resolver = createResolver({
  servers: ['8.8.8.8', '1.1.1.1'],
  timeout: 5000,
  retries: 3,
  cache: {
    enabled: true,
    maxSize: 1000
  }
});

// Use the resolver: it returns the records plus metadata
const result = await resolver.resolve('example.com', 'A');
console.log(result.records);  // e.g. ['93.184.216.34']
console.log(result.ttl);      // lowest TTL of the answer, in seconds
console.log(result.cached);   // false (first request)
console.log(result.resolver); // server that answered, e.g. '8.8.8.8'

const again = await resolver.resolve('example.com', 'A');
console.log(again.cached);    // true (served from the cache until the TTL expires)`;

const DOH_EXAMPLE = `import { createResolver } from '@oxog/dns';

// Use DNS-over-HTTPS with Cloudflare
const resolver = createResolver({
  type: 'doh',
  server: 'https://1.1.1.1/dns-query'
});

// Or use Google's DoH
const googleResolver = createResolver({
  type: 'doh',
  server: 'https://dns.google/dns-query'
});

const result = await resolver.resolve('example.com', 'A');
console.log(result.records);`;

const ABORT_EXAMPLE = `import { createResolver, DnsError, DnsErrorCode } from '@oxog/dns';

const resolver = createResolver({ maxConcurrent: 10 }); // at most 10 queries in flight

try {
  // Give up after one second, whatever the retry settings
  await resolver.resolve('example.com', 'A', { signal: AbortSignal.timeout(1000) });
} catch (error) {
  if (error instanceof DnsError && error.code === DnsErrorCode.ABORTED) {
    console.log('Lookup cancelled');
  }
}

// Stop background work and reject pending queries with DESTROYED
await resolver.destroy();`;

export function QuickStart() {
  return (
    <DocsLayout
      title="Quick Start"
      description="Learn the basics of @oxog/dns with hands-on examples."
    >
      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Basic DNS Lookup</h2>
        <p className="text-muted-foreground mb-4">
          The simplest way to perform a DNS lookup is using the <code className="px-1.5 py-0.5 rounded bg-muted text-sm">dns</code> helper:
        </p>
        <CodeBlock code={BASIC_EXAMPLE} language="typescript" filename="basic.ts" />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">MX Records</h2>
        <p className="text-muted-foreground mb-4">
          Look up mail server records for email validation:
        </p>
        <CodeBlock code={MX_EXAMPLE} language="typescript" filename="mx.ts" />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">TXT Records</h2>
        <p className="text-muted-foreground mb-4">
          Retrieve TXT records for SPF, DKIM, domain verification, etc:
        </p>
        <CodeBlock code={TXT_EXAMPLE} language="typescript" filename="txt.ts" />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Reverse DNS</h2>
        <p className="text-muted-foreground mb-4">
          Get the hostname for an IP address:
        </p>
        <CodeBlock code={REVERSE_EXAMPLE} language="typescript" filename="reverse.ts" />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Custom Resolver</h2>
        <p className="text-muted-foreground mb-4">
          Create a custom resolver with specific settings like custom DNS servers,
          caching, timeouts, and retries:
        </p>
        <CodeBlock code={RESOLVER_EXAMPLE} language="typescript" filename="resolver.ts" />
      </section>

      <section>
        <h2 className="text-2xl font-bold mb-4">DNS-over-HTTPS</h2>
        <p className="text-muted-foreground mb-4">
          Send queries as RFC 8484 DNS-over-HTTPS (POST, <code className="px-1.5 py-0.5 rounded bg-muted text-sm">application/dns-message</code>)
          so they are encrypted on the way to the resolver. Without <code className="px-1.5 py-0.5 rounded bg-muted text-sm">server</code>,{' '}
          <code className="px-1.5 py-0.5 rounded bg-muted text-sm">https://1.1.1.1/dns-query</code> is used:
        </p>
        <CodeBlock code={DOH_EXAMPLE} language="typescript" filename="doh.ts" />
      </section>

      <section className="mt-12">
        <h2 className="text-2xl font-bold mb-4">Cancellation and Limits</h2>
        <p className="text-muted-foreground mb-4">
          Every lookup accepts an <code className="px-1.5 py-0.5 rounded bg-muted text-sm">AbortSignal</code>. Aborting rejects with an{' '}
          <code className="px-1.5 py-0.5 rounded bg-muted text-sm">ABORTED</code> error and releases the socket, timers and queue slot at once.
          Note that <code className="px-1.5 py-0.5 rounded bg-muted text-sm">timeout</code> applies to each attempt, so with retries a lookup can take longer:
        </p>
        <CodeBlock code={ABORT_EXAMPLE} language="typescript" filename="abort.ts" />
      </section>
    </DocsLayout>
  );
}
