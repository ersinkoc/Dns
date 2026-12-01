import { DocsLayout } from './DocsLayout';
import { CodeBlock } from '@/components/code/CodeBlock';
import { InstallTabs } from '@/components/common/InstallTabs';

const IMPORT_EXAMPLE = `// ESM
import { dns, createResolver } from '@oxog/dns';

// CommonJS
const { dns, createResolver } = require('@oxog/dns');

// Plugins and their helpers live in a separate entry point
import { metricsPlugin, getMetricsSummary } from '@oxog/dns/plugins';`;

const BROWSER_EXAMPLE = `// Bundlers (Vite, webpack, esbuild, ...) pick the browser build automatically
// through the "browser" export condition; '@oxog/dns/browser' selects it explicitly.
import { createResolver } from '@oxog/dns';

// DNS-over-HTTPS is the default (and only) transport in the browser build
const resolver = createResolver({ server: 'https://dns.google/dns-query' });
const { records } = await resolver.resolve('example.com', 'A');`;

const TYPESCRIPT_EXAMPLE = `import { dns, DnsError, DnsErrorCode } from '@oxog/dns';
import type { ResolverOptions, MxRecord, DnsResponse } from '@oxog/dns';

// Results are typed by record type
const ips = await dns.resolve('example.com', 'A');
// ips: string[]

const mx = await dns.resolve('example.com', 'MX');
// mx: MxRecord[]  ({ priority: number; exchange: string })

const options: ResolverOptions = { servers: ['1.1.1.1'], timeout: 2000 };
const response: DnsResponse<MxRecord> = await dns
  .createResolver(options)
  .resolve('example.com', 'MX');`;

export function Installation() {
  return (
    <DocsLayout
      title="Installation"
      description="Install @oxog/dns in a Node.js or browser project."
    >
      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Requirements</h2>
        <ul className="list-disc list-inside text-muted-foreground space-y-2">
          <li>Node.js 18.0 or higher (UDP, TCP and DNS-over-HTTPS)</li>
          <li>Or a browser with <code className="px-1.5 py-0.5 rounded bg-muted text-sm">fetch</code> (DNS-over-HTTPS only; the DoH server must allow cross-origin requests)</li>
          <li>TypeScript 5.0+ (for TypeScript users)</li>
        </ul>
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Install</h2>
        <p className="text-muted-foreground mb-4">
          Install @oxog/dns using your preferred package manager:
        </p>
        <InstallTabs />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Import</h2>
        <p className="text-muted-foreground mb-4">
          @oxog/dns supports both ESM and CommonJS:
        </p>
        <CodeBlock code={IMPORT_EXAMPLE} language="typescript" />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">Browser</h2>
        <p className="text-muted-foreground mb-4">
          The browser build contains no Node built-ins and does not need a <code className="px-1.5 py-0.5 rounded bg-muted text-sm">Buffer</code> polyfill.
          Browsers cannot open UDP or TCP sockets, so <code className="px-1.5 py-0.5 rounded bg-muted text-sm">type: 'udp'</code> and{' '}
          <code className="px-1.5 py-0.5 rounded bg-muted text-sm">type: 'tcp'</code> reject with a <code className="px-1.5 py-0.5 rounded bg-muted text-sm">NOT_SUPPORTED</code> error there.
        </p>
        <CodeBlock code={BROWSER_EXAMPLE} language="typescript" />
      </section>

      <section className="mb-12">
        <h2 className="text-2xl font-bold mb-4">TypeScript</h2>
        <p className="text-muted-foreground mb-4">
          @oxog/dns is written in TypeScript and includes full type definitions.
          You get complete type safety and IDE autocompletion out of the box:
        </p>
        <CodeBlock code={TYPESCRIPT_EXAMPLE} language="typescript" />
      </section>

      <section>
        <h2 className="text-2xl font-bold mb-4">Zero Dependencies</h2>
        <p className="text-muted-foreground">
          @oxog/dns has no runtime dependencies. When you install it, you're only
          installing the package itself - no transitive dependencies to worry about.
          This means smaller node_modules, faster installs, and reduced security
          surface area.
        </p>
      </section>
    </DocsLayout>
  );
}
