/**
 * Minimal `fetch` on top of `node:http`, for tests that remove the global
 * `Buffer`: Node's built-in fetch (undici) relies on that global itself, while
 * a browser's native fetch does not. It implements only what the library
 * uses: method, headers, `Uint8Array` body, `AbortSignal`, `ok`/`status`/
 * `statusText` and `arrayBuffer()`.
 */

import http from 'node:http';
import { Buffer } from 'node:buffer';

export interface MiniResponse {
  ok: boolean;
  status: number;
  statusText: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export function httpFetch(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    signal?: AbortSignal;
  } = {}
): Promise<MiniResponse> {
  return new Promise((resolve, reject) => {
    const abortError = () =>
      Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    if (init.signal?.aborted) {
      reject(abortError());
      return;
    }
    const req = http.request(
      url,
      { method: init.method ?? 'GET', headers: init.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage ?? '',
            arrayBuffer: async () =>
              body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
          });
        });
      }
    );
    init.signal?.addEventListener('abort', () => {
      req.destroy();
      reject(abortError());
    });
    req.on('error', reject);
    req.end(
      init.body
        ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
        : undefined
    );
  });
}
