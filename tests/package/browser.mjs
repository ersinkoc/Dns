// Smoke test for the installed browser build: `@oxog/dns/browser` and the
// `browser` export condition. The global Buffer is removed before the library
// is loaded; DNS-over-HTTPS must work with only fetch and Uint8Array, and
// UDP/TCP must fail with NOT_SUPPORTED. Runs against a local HTTP endpoint.
import assert from 'node:assert/strict';
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const browserDir = join(dirname(require.resolve('@oxog/dns/package.json')), 'dist/browser');

// The browser bundle must not import Node built-ins
const files = readdirSync(browserDir, { recursive: true }).filter((name) =>
  String(name).endsWith('.js')
);
assert.ok(files.length >= 3, 'browser build files are present');
for (const name of files) {
  const code = readFileSync(join(browserDir, String(name)), 'utf8');
  assert.doesNotMatch(
    code,
    /from\s*["']node:|import\(["']node:|require\(/,
    `${name} imports a Node module`
  );
}
// Its CommonJS copy (require('@oxog/dns/browser')) only requires its own chunks
const cjsFiles = readdirSync(browserDir, { recursive: true }).filter((name) =>
  String(name).endsWith('.cjs')
);
assert.ok(cjsFiles.length >= 3, 'browser CommonJS build files are present');
for (const name of cjsFiles) {
  const code = readFileSync(join(browserDir, String(name)), 'utf8');
  for (const [, target] of code.matchAll(/require\(["']([^"']+)["']\)/g)) {
    assert.match(target, /^\.\.?\/chunk-[\w-]+\.cjs$/, `${name} requires ${target}`);
  }
}

// Minimal DoH endpoint: A -> 192.0.2.7, anything else -> NXDOMAIN
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const q = Buffer.concat(chunks);
    let offset = 12;
    while (q[offset] !== 0) offset += 1 + q[offset];
    const qtype = q.readUInt16BE(offset + 1);
    const question = q.subarray(12, offset + 5);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(q.readUInt16BE(0), 0);
    header.writeUInt16BE(0x8180 | (qtype === 1 ? 0 : 3), 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(qtype === 1 ? 1 : 0, 6);
    const answer =
      qtype === 1
        ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 7])
        : Buffer.alloc(0);
    res.writeHead(200, { 'content-type': 'application/dns-message' });
    res.end(Buffer.concat([header, question, answer]));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/dns-query`;

// Node's own fetch needs the global Buffer (a browser's does not): use a tiny
// node:http based fetch that only relies on the imported Buffer.
globalThis.fetch = (target, init = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      target,
      { method: init.method ?? 'GET', headers: init.headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage,
            headers: { get: (name) => res.headers[name.toLowerCase()] ?? null },
            body: null,
            arrayBuffer: async () =>
              body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
          });
        });
      }
    );
    init.signal?.addEventListener('abort', () => {
      req.destroy();
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
    req.on('error', reject);
    req.end(init.body ? Buffer.from(init.body) : undefined);
  });

// Browsers have Web Crypto as a global; Node 18 only through node:crypto
globalThis.crypto ??= (await import('node:crypto')).webcrypto;
delete globalThis.Buffer;

try {
  const { createResolver, DnsError, DnsErrorCode, encodeQuery, toPunycode } =
    await import('@oxog/dns/browser');

  assert.equal(encodeQuery(1, 'example.com', 'A').constructor, Uint8Array);
  assert.equal(toPunycode('münchen.de'), 'xn--mnchen-3ya.de');

  // DoH is the default transport of the browser build
  const resolver = createResolver({ server: url, retries: 0 });
  const result = await resolver.resolve('example.com', 'A');
  assert.deepEqual(result.records, ['192.0.2.7']);
  assert.equal(result.ttl, 60);
  const nx = await resolver.resolve('example.com', 'MX').catch((e) => e);
  assert.ok(nx instanceof DnsError);
  assert.equal(nx.code, DnsErrorCode.NXDOMAIN);
  const aborted = await resolver
    .resolve('example.com', 'A', { signal: AbortSignal.abort() })
    .catch((e) => e);
  assert.equal(aborted.code, 'ABORTED');
  assert.deepEqual(
    (await resolver.healthCheck()).map((h) => h.healthy),
    [true]
  );
  await resolver.destroy();
  assert.equal((await resolver.resolve('example.com', 'A').catch((e) => e)).code, 'DESTROYED');

  // UDP and TCP are not available in browsers
  for (const type of ['udp', 'tcp']) {
    const err = await createResolver({ type, servers: ['192.0.2.53'] })
      .resolve('example.com', 'A')
      .catch((e) => e);
    assert.ok(err instanceof DnsError);
    assert.equal(err.code, 'NOT_SUPPORTED');
  }
} finally {
  server.close();
}

// The `browser` condition selects the browser build for `.` and `./plugins`,
// and both share one DnsError class
const probe = `
  const main = await import('@oxog/dns');
  const plugins = await import('@oxog/dns/plugins');
  const browser = await import('@oxog/dns/browser');
  if (main.DnsError !== browser.DnsError) throw new Error('browser condition not applied');
  if (main.createResolver().kernel.getOptions().type !== 'doh') throw new Error('browser default is not DoH');
  const kernel = main.createKernel();
  kernel.use(plugins.recordParserPlugin);
  let emitted;
  kernel.on('error', (e) => { emitted = e; });
  await kernel.emit('query', { queryId: 1, query: { name: 'example.com', type: 'A' } });
  await kernel.emit('response', { queryId: 1, buffer: Uint8Array.from([0, 1, 0x81, 0x83, 0, 0, 0, 0, 0, 0, 0, 0]) });
  if (!(emitted instanceof main.DnsError)) throw new Error('plugins and main do not share DnsError');
  console.log('browser condition ok');
`;
execFileSync(process.execPath, ['--conditions=browser', '--input-type=module', '-e', probe], {
  stdio: 'inherit',
});

// Without the condition, Node keeps the Node build (UDP default)
const node = await import('@oxog/dns');
assert.equal(node.createResolver().kernel.getOptions().type, 'udp');

// require('@oxog/dns/browser') loads the CommonJS copy of the browser build
const browserCjs = require('@oxog/dns/browser');
assert.equal(browserCjs.createResolver().kernel.getOptions().type, 'doh');
assert.equal(browserCjs.encodeQuery(1, 'example.com', 'A').constructor, Uint8Array);
console.log('browser smoke ok');
