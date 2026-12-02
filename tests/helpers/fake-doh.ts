/**
 * Local DNS-over-HTTPS endpoint (plain HTTP on loopback) for tests. Only needs
 * `node:http`, so browser-environment tests can use it while `node:dgram` and
 * `node:net` are mocked away.
 */

import http from 'node:http';
import { Buffer } from 'node:buffer';
import type { AddressInfo } from 'node:net';
import { buildReply, parseQuestion, type Handler } from './dns-message.js';

export interface FakeDoh {
  url: string;
  requests: { method: string; contentType: string | undefined; accept: string | undefined }[];
  close(): Promise<void>;
}

/** Start a DNS-over-HTTPS endpoint (plain HTTP on loopback). */
export async function startFakeDoh(
  handler: Handler,
  options: {
    status?: number;
    mangle?: (body: Buffer) => Buffer;
    hang?: boolean;
    contentType?: string;
  } = {}
): Promise<FakeDoh> {
  const requests: FakeDoh['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      requests.push({
        method: req.method ?? '',
        contentType: req.headers['content-type'],
        accept: req.headers.accept,
      });
      if (options.hang) return;
      if (options.status && options.status !== 200) {
        res.writeHead(options.status, 'Bad Gateway');
        res.end();
        return;
      }
      // POST: the query is the body; GET: base64url in the `dns` parameter
      const raw =
        req.method === 'GET'
          ? Buffer.from(
              new URL(req.url ?? '', 'http://localhost').searchParams.get('dns') ?? '',
              'base64url'
            )
          : Buffer.concat(chunks);
      const q = parseQuestion(raw, 'doh');
      const body = buildReply(q, await handler(q));
      res.writeHead(200, { 'content-type': options.contentType ?? 'application/dns-message' });
      res.end(options.mangle ? options.mangle(body) : body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/dns-query`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
