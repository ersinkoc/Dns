/**
 * Byte helpers (`src/utils/bytes.ts`) on plain `Uint8Array`s, i.e. the code
 * paths used where Node's `Buffer` does not exist; plus the transport and
 * limiter building blocks.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  allocBytes,
  asBuffer,
  ascii,
  base64Url,
  bytesFrom,
  concatBytes,
  latin1,
  latin1Bytes,
  offsetOf,
  readU16,
  readU32,
  utf8,
  writeU16,
} from '../../src/utils/bytes.js';
import { cancelReason, dohExchange, onCancel, sleep } from '../../src/core/transport.js';
import { Limiter } from '../../src/core/limiter.js';
import { tcpExchange, udpExchange } from '../../src/platform/node/transport.js';
import { DnsError } from '../../src/errors.js';
import { DnsErrorCode } from '../../src/types.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('byte helpers on Uint8Array', () => {
  const u8 = (...values: number[]) => Uint8Array.from(values);

  it('reads and writes big-endian integers', () => {
    const bytes = u8(0x12, 0x34, 0xff, 0xfe, 0xfd, 0xfc);
    expect(readU16(bytes, 0)).toBe(0x1234);
    expect(readU32(bytes, 2)).toBe(0xfffefdfc);
    writeU16(bytes, 0xabcd, 4);
    expect([...bytes.subarray(4)]).toEqual([0xab, 0xcd]);
  });

  it('throws RangeError (ERR_OUT_OF_RANGE) outside the array, like Buffer', () => {
    const bytes = u8(1, 2, 3);
    for (const fn of [
      () => readU16(bytes, 2),
      () => readU32(bytes, 0),
      () => writeU16(bytes, 1, -1),
      () => readU16(bytes, 0.5),
    ]) {
      expect(fn).toThrow(RangeError);
    }
    try {
      readU16(bytes, 5);
    } catch (error) {
      expect((error as { code: string }).code).toBe('ERR_OUT_OF_RANGE');
      expect((error as Error).message).toContain('It must be >= 0 and <= 1. Received 5');
    }
    // Same class of error as Node's own Buffer
    expect(() => Buffer.from([1]).readUInt16BE(0)).toThrow(RangeError);
  });

  it('decodes latin1, ascii and utf8 text', () => {
    const bytes = u8(0x68, 0xe9, 0x6c, 0x6c, 0x6f);
    expect(latin1(bytes)).toBe('héllo');
    expect(latin1(bytes, 1, 3)).toBe('él');
    expect(ascii(bytes)).toBe('hillo');
    expect(utf8(Uint8Array.from(Buffer.from('müller ✓')))).toBe('müller ✓');
    expect(utf8(u8(0x61, 0xff, 0x62), 1)).toBe('�b');
    // Same results as Buffer
    expect(ascii(bytes)).toBe(Buffer.from(bytes).toString('ascii'));
  });

  it('encodes latin1 and concatenates', () => {
    expect([...latin1Bytes('aéā')]).toEqual([0x61, 0xe9, 0x01]);
    expect([...concatBytes([u8(1), u8(), u8(2, 3)])]).toEqual([1, 2, 3]);
  });

  it('finds the offset of a view, or searches for a copy', () => {
    const whole = u8(9, 1, 2, 3, 1, 2, 4);
    expect(offsetOf(whole, whole.subarray(4, 6))).toBe(4); // view: exact position
    expect(offsetOf(whole, u8(1, 2, 4))).toBe(4); // copy: first match
    expect(offsetOf(whole, u8(2, 9))).toBe(-1);
    expect(offsetOf(whole.subarray(2), whole.subarray(0, 2))).toBe(-1); // view outside
    const buf = Buffer.from(whole);
    expect(offsetOf(buf, Buffer.from([3, 1]))).toBe(3);
  });

  it('returns Buffers when Buffer exists and plain Uint8Arrays when it does not', () => {
    const view = asBuffer(u8(1, 2));
    expect(Buffer.isBuffer(view)).toBe(true);
    expect(Buffer.isBuffer(allocBytes(2))).toBe(true);
    expect(base64Url(u8(0xfb, 0xff))).toBe('-_8');

    vi.stubGlobal('Buffer', undefined);
    const plain = bytesFrom([1, 2, 258]);
    expect(plain.constructor).toBe(Uint8Array);
    expect([...plain]).toEqual([1, 2, 2]);
    expect(allocBytes(3).constructor).toBe(Uint8Array);
    expect(base64Url(u8(0xfb, 0xff))).toBe('-_8');
    expect(readU16(u8(0, 5), 0)).toBe(5);
  });
});

describe('transport helpers', () => {
  const ctx = { domain: 'example.com', type: 'A' as const, timeout: 1000 };

  it('maps abort reasons to DnsErrors', () => {
    const dnsErr = DnsError.destroyed('example.com', 'A');
    expect(cancelReason(AbortSignal.abort(dnsErr), ctx)).toBe(dnsErr);
    const other = cancelReason(AbortSignal.abort(new Error('x')), ctx);
    expect(other.code).toBe(DnsErrorCode.ABORTED);
    expect(other.message).toBe('Query aborted: example.com A');
    expect(DnsError.aborted('example.com').message).toBe('Query aborted: example.com');
    expect(DnsError.destroyed().message).toBe('Resolver has been destroyed');
    expect(DnsError.destroyed('example.com').message).toBe(
      'Resolver has been destroyed: example.com'
    );
  });

  it('onCancel without a signal is a no-op', () => {
    expect(onCancel(undefined, () => undefined)()).toBeUndefined();
  });

  it('rejects at once when the signal is already aborted', async () => {
    const signal = AbortSignal.abort();
    const aborted = { ...ctx, signal };
    const addr = { host: '127.0.0.1', port: 9, family: 4 as const };
    const query = Buffer.alloc(12);
    for (const p of [
      sleep(10_000, aborted),
      dohExchange('http://127.0.0.1:9/', query, aborted),
      udpExchange(addr, query, aborted),
      tcpExchange(addr, query, aborted),
    ]) {
      await expect(p).rejects.toMatchObject({ code: DnsErrorCode.ABORTED });
    }
    await expect(sleep(1)).resolves.toBeUndefined();
  });
});

describe('Limiter', () => {
  it('queues in order, hands slots over and releases idempotently', async () => {
    const limiter = new Limiter(1);
    const timeout = () => new Error('timeout');
    const first = await limiter.acquire(1000, timeout);
    expect(first.waited).toBe(0);
    const order: number[] = [];
    const second = limiter.acquire(1000, timeout).then((slot) => {
      order.push(2);
      return slot;
    });
    const third = limiter.acquire(1000, timeout).then((slot) => {
      order.push(3);
      return slot;
    });
    expect(limiter.queued).toBe(2);

    first.release();
    first.release(); // no effect
    const slot2 = await second;
    expect(limiter.active).toBe(1);
    expect(limiter.queued).toBe(1);
    slot2.release();
    (await third).release();
    expect(order).toEqual([2, 3]);
    expect(limiter.active).toBe(0);
  });

  it('rejects waiters on timeout and abort', async () => {
    const limiter = new Limiter(1);
    const slot = await limiter.acquire(1000, () => new Error('t'));
    await expect(limiter.acquire(10, () => new Error('waited too long'))).rejects.toThrow(
      'waited too long'
    );
    const controller = new AbortController();
    const waiting = limiter.acquire(
      1000,
      () => new Error('t'),
      controller.signal,
      () => new Error('aborted')
    );
    controller.abort();
    await expect(waiting).rejects.toThrow('aborted');
    await expect(
      limiter.acquire(
        1000,
        () => new Error('t'),
        AbortSignal.abort(),
        () => new Error('pre-aborted')
      )
    ).rejects.toThrow('pre-aborted');
    expect(limiter.queued).toBe(0);
    slot.release();
    expect(limiter.active).toBe(0);
  });
});
