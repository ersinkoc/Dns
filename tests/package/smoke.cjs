// Smoke test for the installed package (CommonJS).
const assert = require('node:assert/strict');
const {
  dns,
  createResolver,
  DnsError,
  DnsResolver,
  isValidIPv6,
  bufferToIPv6,
  ipToReverse,
} = require('@oxog/dns');
const plugins = require('@oxog/dns/plugins');
const { version } = require('@oxog/dns/package.json');

assert.match(version, /^\d+\.\d+\.\d+/);
assert.ok(dns instanceof DnsResolver);
assert.equal(typeof dns.resolve, 'function');
assert.equal(typeof plugins.cachePlugin.install, 'function');

assert.equal(bufferToIPv6(Buffer.from('00000000000000000000000000000001', 'hex')), '::1');
assert.equal(isValidIPv6('1::2::3'), false);
assert.equal(ipToReverse('192.0.2.1'), '1.2.0.192.in-addr.arpa');

(async () => {
  // Nothing listens on this port: the query must time out (not hang) with a DnsError
  const resolver = createResolver({
    servers: ['127.0.0.1:9'],
    timeout: 100,
    retries: 1,
    retryDelay: 1,
  });
  const err = await resolver.resolve('example.com', 'A').catch((e) => e);
  assert.ok(err instanceof DnsError);
  assert.equal(err.code, 'TIMEOUT');
  assert.equal(err.domain, 'example.com');
  console.log('CJS smoke ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
