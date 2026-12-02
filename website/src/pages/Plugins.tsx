import { Puzzle, Check, Plug } from 'lucide-react';
import { CodeBlock } from '@/components/code/CodeBlock';
import { cn } from '@/lib/utils';

const CORE_PLUGINS = [
  {
    name: 'query-builder',
    description: 'Tracks the queries a resolver sends. Its helpers build wire-format queries on a kernel and emit the query event.',
    code: `import { createResolver } from '@oxog/dns';

const resolver = createResolver();

// Every resolver registers the three core plugins on its kernel
console.log(resolver.kernel.list());
// ['query-builder', 'resolver-chain', 'record-parser']`,
  },
  {
    name: 'resolver-chain',
    description: 'Holds the server list and per-server health used for failover and rotation.',
    code: `import { createResolver } from '@oxog/dns';
import { getResolvers, getResolverHealth } from '@oxog/dns/plugins';

const resolver = createResolver({ servers: ['8.8.8.8', '1.1.1.1'] });
await resolver.healthCheck();

console.log(getResolvers(resolver.kernel));                 // ['8.8.8.8', '1.1.1.1']
console.log(getResolverHealth(resolver.kernel, '8.8.8.8')); // false after a failed probe or query`,
  },
  {
    name: 'record-parser',
    description: 'Decodes the responses a resolver receives and emits a parsed-response event with the records and TTL.',
    code: `import { createResolver } from '@oxog/dns';

const resolver = createResolver();

resolver.kernel.on('parsed-response', (data) => {
  const { query, records, ttl } = data as {
    query: { name: string; type: string };
    records: unknown[];
    ttl: number;
  };
  console.log(query.name, query.type, records, ttl);
});

await resolver.resolve('example.com', 'A');`,
  },
];

const OPTIONAL_PLUGINS = [
  {
    name: 'metrics',
    description: 'Collects query counts, answer counts, errors and query durations from the kernel events. Attach it to a resolver kernel.',
    code: `import { createResolver } from '@oxog/dns';
import { metricsPlugin, getMetricsSummary } from '@oxog/dns/plugins';

const resolver = createResolver();
resolver.kernel.use(metricsPlugin);

await resolver.resolve('example.com', 'A');

console.log(getMetricsSummary(resolver.kernel));
// { 'queries-total': {...}, 'answers-total': {...},
//   'query-duration': { count, min, max, avg, sum } }`,
  },
  {
    name: 'logger',
    description: 'Keeps an in-memory log of queries, responses, errors and retries. Attach it to a resolver kernel.',
    code: `import { createResolver } from '@oxog/dns';
import { loggerPlugin, getLogs, setLogFunction } from '@oxog/dns/plugins';

const resolver = createResolver();
resolver.kernel.use(loggerPlugin);

// Optional: forward entries as they are written
setLogFunction(resolver.kernel, (entry) => {
  console.log(\`[\${entry.level}] \${entry.message}\`);
});

await resolver.resolve('example.com', 'A');
console.log(getLogs(resolver.kernel, 'error')); // only errors`,
  },
  {
    name: 'cache',
    description:
      'A standalone LRU cache stored in kernel state. Resolvers do not use it: their built-in cache is configured with the cache option.',
    code: `import { createKernel } from '@oxog/dns';
import { cachePlugin, cacheSet, cacheGet, cacheGetStats } from '@oxog/dns/plugins';

// The plugin only activates when the kernel options enable caching
const kernel = createKernel({ cache: { enabled: true, maxSize: 100 } });
kernel.use(cachePlugin);

cacheSet(kernel, 'example.com:A', ['93.184.216.34'], 300); // TTL in seconds
console.log(cacheGet(kernel, 'example.com:A')); // ['93.184.216.34']
console.log(cacheGetStats(kernel)); // { hits: 1, misses: 0, evictions: 0, size: 1 }`,
  },
  {
    name: 'doh',
    description:
      'Low-level DNS-over-HTTPS helpers (POST and GET) that send a wire-format query you built, with the same response checks and DnsErrors as resolvers. Resolvers do not need it: use type: \'doh\'.',
    code: `import { createKernel, encodeQuery, decodeResponse } from '@oxog/dns';
import { dohPlugin, dohQuery } from '@oxog/dns/plugins';

const kernel = createKernel({ type: 'doh', server: 'https://dns.google/dns-query' });
kernel.use(dohPlugin);

const response = await dohQuery(kernel, encodeQuery(0x1234, 'example.com', 'A'));
console.log(decodeResponse(response).answers.length);`,
  },
  {
    name: 'dnssec',
    description:
      'Trust-anchor bookkeeping only. It does not verify signatures: validateDnssec() always reports secure: false. For DNSSEC, use the resolver dnssec option (upstream AD flag).',
    code: `import { createKernel } from '@oxog/dns';
import { dnssecPlugin, validateDnssec } from '@oxog/dns/plugins';

const kernel = createKernel({ dnssec: { enabled: true } });
kernel.use(dnssecPlugin);

console.log(await validateDnssec(kernel, 'example.com'));
// { secure: false, reason: 'validation-not-implemented' }`,
  },
  {
    name: 'retry',
    description:
      'A generic withRetry() helper using the kernel retry settings (delays capped at 30 s). Resolvers already retry on their own (retries, retryDelay, retryBackoff); the plugin does not retry failed lookups (that old behaviour is deprecated and only warns once).',
    code: `import { createKernel } from '@oxog/dns';
import { retryPlugin, withRetry } from '@oxog/dns/plugins';

const kernel = createKernel({ retries: 3, retryDelay: 100, retryBackoff: 'exponential' });
kernel.use(retryPlugin);

const status = await withRetry(kernel, async () => {
  const response = await fetch('https://example.com');
  if (!response.ok) throw new Error(\`HTTP \${response.status}\`);
  return response.status;
});`,
  },
];

const CUSTOM_PLUGIN_CODE = `import { createResolver, type DnsPlugin, type DnsQuery } from '@oxog/dns';

const timingPlugin: DnsPlugin = {
  name: 'timing',
  version: '1.0.0',

  // Called by kernel.use(): register event listeners here
  install(kernel) {
    const started = new Map<number, number>();

    kernel.on('query', (data: unknown) => {
      const { queryId } = data as { queryId: number };
      started.set(queryId, Date.now());
    });

    // Emitted once per query on every path (answer, error, timeout, abort)
    kernel.on('query-end', (data: unknown) => {
      const { queryId, query, error } = data as { queryId: number; query: DnsQuery; error?: Error };
      const ms = Date.now() - (started.get(queryId) ?? Date.now());
      started.delete(queryId);
      console.log(\`\${query.name} \${query.type}: \${error ? error.message : 'ok'} in \${ms} ms\`);
    });
  },

  // Called by kernel.unregister(name) and kernel.destroy()
  onDestroy() {
    console.log('timing plugin removed');
  }
};

const resolver = createResolver();
resolver.kernel.use(timingPlugin);

await resolver.resolve('example.com', 'A');
await resolver.destroy(); // destroys the kernel and its plugins`;

const LIFECYCLE_CODE = `// Plugin lifecycle
//
// 1. kernel.use(plugin)     <- dependencies checked, install(kernel) runs at once
//       |
//       v
// 2. await kernel.init()    <- onInit() of every plugin, in dependency order
//       |                      (a resolver calls init() when it is created)
//       v
// 3. [queries...]           <- events: query, response, parsed-response,
//       |                      error, retry, query-end
//       v
// 4. kernel.unregister(name) or kernel.destroy() (resolver.destroy())
//       |
//       v
// 5. onDestroy()            <- cleanup, in reverse registration order on destroy()`;

export function Plugins() {
  return (
    <div className="container mx-auto px-4 py-12">
      <div className="max-w-4xl mx-auto">
        <header className="mb-12">
          <h1 className="text-4xl font-bold mb-4">Plugins</h1>
          <p className="text-lg text-muted-foreground">
            Every resolver is built on a small event kernel, exposed as <code className="px-1.5 py-0.5 rounded bg-muted text-sm">resolver.kernel</code>. Plugins register listeners on it.
          </p>
        </header>

        {/* Architecture overview */}
        <section className="mb-16 p-6 rounded-xl border border-border bg-card">
          <div className="flex items-center gap-3 mb-4">
            <div className="p-2 rounded-lg bg-primary/10">
              <Puzzle className="w-5 h-5 text-primary" />
            </div>
            <h2 className="text-xl font-semibold">Micro-Kernel Architecture</h2>
          </div>
          <p className="text-muted-foreground mb-4">
            The kernel stores plugins, shared state and event listeners. The resolver itself sends the
            queries, applies the cache, retries and DNSSEC settings, and emits events
            (<code className="px-1.5 py-0.5 rounded bg-muted text-sm">query</code>, <code className="px-1.5 py-0.5 rounded bg-muted text-sm">response</code>,{' '}
            <code className="px-1.5 py-0.5 rounded bg-muted text-sm">parsed-response</code>, <code className="px-1.5 py-0.5 rounded bg-muted text-sm">error</code>,{' '}
            <code className="px-1.5 py-0.5 rounded bg-muted text-sm">retry</code>, <code className="px-1.5 py-0.5 rounded bg-muted text-sm">query-end</code>)
            that plugins observe. Plugins and their helper functions are imported from{' '}
            <code className="px-1.5 py-0.5 rounded bg-muted text-sm">@oxog/dns/plugins</code>.
          </p>
          <div className="flex flex-wrap gap-2">
            {['Event-based', 'Per-resolver', 'Typed helpers', 'Optional'].map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-primary/10 text-primary text-sm"
              >
                <Check className="w-3 h-3" />
                {tag}
              </span>
            ))}
          </div>
        </section>

        {/* Core Plugins */}
        <section className="mb-16">
          <h2 className="text-2xl font-bold mb-6">Core Plugins</h2>
          <p className="text-muted-foreground mb-6">
            Every resolver registers these plugins on its kernel automatically.
          </p>
          <div className="space-y-6">
            {CORE_PLUGINS.map((plugin) => (
              <div
                key={plugin.name}
                className={cn(
                  'rounded-xl border border-border bg-card p-6',
                  'hover:border-primary/50 transition-colors'
                )}
              >
                <div className="flex items-center gap-2 mb-2">
                  <Plug className="w-4 h-4 text-primary" />
                  <h3 className="font-semibold font-mono">{plugin.name}</h3>
                  <span className="px-2 py-0.5 rounded bg-green-500/10 text-green-600 dark:text-green-400 text-xs">
                    Core
                  </span>
                </div>
                <p className="text-sm text-muted-foreground mb-4">{plugin.description}</p>
                <CodeBlock code={plugin.code} language="typescript" showLineNumbers={false} />
              </div>
            ))}
          </div>
        </section>

        {/* Optional Plugins */}
        <section className="mb-16">
          <h2 className="text-2xl font-bold mb-6">Optional Plugins</h2>
          <p className="text-muted-foreground mb-6">
            Register these yourself with <code className="px-1.5 py-0.5 rounded bg-muted text-sm">kernel.use(plugin)</code>. metrics and logger
            observe a resolver; cache, doh, dnssec and retry are standalone helpers on a kernel and do not change how a resolver resolves.
          </p>
          <div className="grid gap-6 sm:grid-cols-2">
            {OPTIONAL_PLUGINS.map((plugin) => (
              <div
                key={plugin.name}
                className={cn(
                  'rounded-xl border border-border bg-card p-6',
                  'hover:border-primary/50 transition-colors'
                )}
              >
                <div className="flex items-center gap-2 mb-2">
                  <Plug className="w-4 h-4 text-muted-foreground" />
                  <h3 className="font-semibold font-mono">{plugin.name}</h3>
                </div>
                <p className="text-sm text-muted-foreground mb-4">{plugin.description}</p>
                <CodeBlock
                  code={plugin.code}
                  language="typescript"
                  showLineNumbers={false}
                  className="text-xs"
                />
              </div>
            ))}
          </div>
        </section>

        {/* Custom Plugins */}
        <section className="mb-16">
          <h2 className="text-2xl font-bold mb-6">Creating Custom Plugins</h2>
          <p className="text-muted-foreground mb-6">
            A plugin is an object with a name and an install function. Event payloads are typed as{' '}
            <code className="px-1.5 py-0.5 rounded bg-muted text-sm">unknown</code>, so narrow them in your listeners.
          </p>
          <CodeBlock code={CUSTOM_PLUGIN_CODE} language="typescript" filename="my-plugin.ts" />
        </section>

        {/* Plugin Lifecycle */}
        <section>
          <h2 className="text-2xl font-bold mb-6">Plugin Lifecycle</h2>
          <p className="text-muted-foreground mb-6">
            When each plugin hook runs.
          </p>
          <CodeBlock code={LIFECYCLE_CODE} language="typescript" filename="lifecycle.ts" />
        </section>
      </div>
    </div>
  );
}
