export const PACKAGE_NAME = '@oxog/dns';
export const PACKAGE_SHORT_NAME = 'dns';
export const GITHUB_REPO = 'ersinkoc/Dns';
export const NPM_PACKAGE = '@oxog/dns';
export const VERSION = '1.3.1';
export const DESCRIPTION = 'Zero-dependency DNS resolver for Node.js and browsers: UDP, TCP and DNS-over-HTTPS, with caching, retries and failover';
export const DOMAIN = 'dns.oxog.dev';
export const AUTHOR = 'Ersin KOC';
export const AUTHOR_GITHUB = 'https://github.com/ersinkoc';

export const NAV_LINKS = [
  { href: '/docs', label: 'Docs' },
  { href: '/api', label: 'API' },
  { href: '/examples', label: 'Examples' },
  { href: '/plugins', label: 'Plugins' },
  { href: '/playground', label: 'Playground' },
] as const;

export const DOCS_SIDEBAR = [
  {
    title: 'Getting Started',
    items: [
      { href: '/docs', label: 'Introduction' },
      { href: '/docs/installation', label: 'Installation' },
      { href: '/docs/quick-start', label: 'Quick Start' },
    ],
  },
  {
    title: 'Reference',
    items: [
      { href: '/api', label: 'API Reference' },
      { href: '/examples', label: 'Examples' },
      { href: '/plugins', label: 'Plugin System' },
    ],
  },
] as const;

export const RECORD_TYPES = [
  { type: 'A', description: 'IPv4 address', example: "['93.184.216.34']" },
  { type: 'AAAA', description: 'IPv6 address', example: "['2606:2800:220:1:248:1893:25c8:1946']" },
  { type: 'MX', description: 'Mail server', example: "[{ priority: 5, exchange: '...' }]" },
  { type: 'TXT', description: 'Text record', example: "['v=spf1 -all']" },
  { type: 'CNAME', description: 'Alias', example: "['example.com']" },
  { type: 'NS', description: 'Nameserver', example: "['ns1.example.com']" },
  { type: 'SRV', description: 'Service record', example: "[{ priority, weight, port, target }]" },
  { type: 'SOA', description: 'Zone authority', example: "[{ nsname, hostmaster, serial, ... }]" },
  { type: 'CAA', description: 'CA authorization', example: "[{ critical, tag, value }]" },
  { type: 'PTR', description: 'Reverse DNS', example: "['dns.google']" },
] as const;

export const FEATURES = [
  {
    icon: 'Zap',
    title: 'Zero Dependencies',
    description: 'No runtime dependencies. The DNS wire format, record parsers and transports are implemented in the package, on top of Node built-ins or fetch in the browser.',
  },
  {
    icon: 'Shield',
    title: 'UDP, TCP & DNS-over-HTTPS',
    description: 'UDP with automatic TCP fallback for truncated answers, plain TCP, or RFC 8484 DoH (e.g. Cloudflare, Google). DoH is the default in browsers.',
  },
  {
    icon: 'Database',
    title: 'TTL-Aware Caching',
    description: 'Optional cache (off by default) that expires answers with their TTL, clamps it with minTtl/maxTtl and drops the least recently used entry at maxSize.',
  },
  {
    icon: 'Lock',
    title: 'DNSSEC (AD Flag)',
    description: "Ask a validating upstream resolver for its DNSSEC verdict and optionally reject unauthenticated answers. Signatures are not verified locally.",
  },
  {
    icon: 'Puzzle',
    title: 'Failover, Health Checks & Abort',
    description: 'Multiple servers with failover, round-robin or random rotation, retries with backoff, health checks, AbortSignal and a concurrency limit.',
  },
  {
    icon: 'FileCode',
    title: 'TypeScript Native',
    description: 'Written in strict TypeScript. Record types map to typed results, e.g. MX to { priority, exchange }.',
  },
] as const;
