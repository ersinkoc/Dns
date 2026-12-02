// Smoke test for the installed package (ESM). Runs against a local UDP DNS
// responder on 127.0.0.1, so no Internet access is needed.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {
  dns,
  createResolver,
  DnsError,
  DnsErrorCode,
  encodeQuery,
  toPunycode,
  createKernel,
} from '@oxog/dns';
import { addResolver, getResolvers, removeResolver, recordParserPlugin } from '@oxog/dns/plugins';
import { createRequire } from 'node:module';

const pkg = createRequire(import.meta.url)('@oxog/dns/package.json');

assert.match(pkg.version, /^\d+\.\d+\.\d+/);

// Minimal responder: A -> 192.0.2.1, MX -> 10 mail.example.com, "missing.*" -> NXDOMAIN
const server = dgram.createSocket('udp4');
server.on('message', (msg, rinfo) => {
  let offset = 12;
  const labels = [];
  while (msg[offset] !== 0) {
    labels.push(msg.toString('latin1', offset + 1, offset + 1 + msg[offset]));
    offset += 1 + msg[offset];
  }
  const qtype = msg.readUInt16BE(offset + 1);
  const question = msg.subarray(12, offset + 5);
  const nx = labels[0] === 'missing';
  let rdata = null;
  if (!nx && qtype === 1) rdata = Buffer.from([192, 0, 2, 1]);
  if (!nx && qtype === 15)
    rdata = Buffer.from([
      0,
      10,
      4,
      ...Buffer.from('mail'),
      7,
      ...Buffer.from('example'),
      3,
      ...Buffer.from('com'),
      0,
    ]);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(msg.readUInt16BE(0), 0);
  header.writeUInt16BE(0x8180 | (nx ? 3 : 0), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(rdata ? 1 : 0, 6);
  const answer = rdata
    ? Buffer.concat([
        Buffer.from([0xc0, 0x0c, 0, qtype, 0, 1, 0, 0, 1, 44, 0, rdata.length]),
        rdata,
      ])
    : Buffer.alloc(0);
  server.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address);
});
await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
const target = `127.0.0.1:${server.address().port}`;

try {
  const resolver = createResolver({ servers: [target], timeout: 2000, retries: 0, cache: true });
  const a = await resolver.resolve('example.com', 'A');
  assert.deepEqual(a.records, ['192.0.2.1']);
  assert.equal(a.ttl, 300);
  assert.equal((await resolver.resolve('example.com.', 'A')).cached, true);
  assert.deepEqual((await resolver.resolve('example.com', 'MX')).records, [
    { priority: 10, exchange: 'mail.example.com' },
  ]);

  const err = await resolver.resolve('missing.example.com', 'A').catch((e) => e);
  assert.ok(err instanceof DnsError);
  assert.equal(err.code, DnsErrorCode.NXDOMAIN);

  // Default instance: dns.resolve returns the records (used to overflow the stack)
  for (const s of getResolvers(dns.kernel)) removeResolver(dns.kernel, s);
  addResolver(dns.kernel, target);
  assert.deepEqual(await dns.resolve('example.com', 'A'), ['192.0.2.1']);

  // Errors created by the plugins entry are instances of the main entry's DnsError
  const kernel = createKernel();
  kernel.use(recordParserPlugin);
  let emitted;
  kernel.on('error', (e) => {
    emitted = e;
  });
  await kernel.emit('query', { queryId: 1, query: { name: 'example.com', type: 'A' } });
  await kernel.emit('response', {
    queryId: 1,
    buffer: Buffer.from('000181830000000000000000', 'hex'),
  });
  assert.ok(emitted instanceof DnsError);

  // 1.2.0: AbortSignal, maxConcurrent, healthCheck, DESTROYED
  const limited = createResolver({
    servers: [target],
    timeout: 2000,
    retries: 0,
    maxConcurrent: 2,
  });
  const many = await Promise.all(
    Array.from({ length: 5 }, (_, i) => limited.resolve(`h${i}.example.com`, 'A'))
  );
  assert.ok(many.every((r) => r.records[0] === '192.0.2.1'));
  const aborted = await limited
    .resolve('example.com', 'A', { signal: AbortSignal.abort() })
    .catch((e) => e);
  assert.ok(aborted instanceof DnsError);
  assert.equal(aborted.code, DnsErrorCode.ABORTED);
  assert.equal(await limited.reverse('192.0.2.1', { signal: new AbortController().signal }), '');
  const [health] = await limited.healthCheck({ name: 'example.com', type: 'A' });
  assert.equal(health.server, target);
  assert.equal(health.healthy, true);
  assert.equal(typeof health.latency, 'number');
  await limited.destroy();
  const destroyed = await limited.resolve('example.com', 'A').catch((e) => e);
  assert.ok(destroyed instanceof DnsError);
  assert.equal(destroyed.code, DnsErrorCode.DESTROYED);

  assert.equal(
    encodeQuery(1, 'example.com', 'CAA').subarray(12).toString('hex'),
    '076578616d706c6503636f6d0001010001'
  );
  assert.equal(toPunycode('münchen.de'), 'xn--mnchen-3ya.de');
  console.log('ESM smoke ok');
} finally {
  server.close();
}
