/**
 * Byte helpers that work on plain `Uint8Array`s, so the wire format code runs
 * without Node's `Buffer` (browsers, workers). Node `Buffer`s take the native
 * fast path, which keeps results (and error messages) identical on Node.
 *
 * Functions that hand bytes back to callers return a real `Buffer` whenever
 * the global `Buffer` exists, and a plain `Uint8Array` otherwise.
 *
 * @module
 * @internal
 */

/** Node's `Buffer` constructor, when the runtime has one. @internal */
function nodeBuffer(): typeof Buffer | undefined {
  return (globalThis as { Buffer?: typeof Buffer }).Buffer;
}

/** Whether `bytes` is a Node `Buffer`. @internal */
function isNodeBuffer(bytes: Uint8Array): bytes is Buffer {
  const B = nodeBuffer();
  return B !== undefined && B.isBuffer(bytes);
}

/**
 * Wrap bytes as a `Buffer` when `Buffer` exists (sharing memory), otherwise
 * return them unchanged.
 *
 * @internal
 */
export function asBuffer(bytes: Uint8Array): Buffer {
  const B = nodeBuffer();
  if (!B || B.isBuffer(bytes)) return bytes as Buffer;
  return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Zero-filled bytes. @internal */
export function allocBytes(size: number): Buffer {
  return asBuffer(new Uint8Array(size));
}

/** Bytes from octet values (taken modulo 256, like `Buffer.from(array)`). @internal */
export function bytesFrom(values: ArrayLike<number>): Buffer {
  return asBuffer(Uint8Array.from(values));
}

/** Concatenate byte arrays. @internal */
export function concatBytes(list: readonly Uint8Array[]): Buffer {
  let size = 0;
  for (const part of list) size += part.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of list) {
    out.set(part, offset);
    offset += part.length;
  }
  return asBuffer(out);
}

/** Throw like Node does for an out-of-range read/write. @internal */
function checkOffset(bytes: Uint8Array, offset: number, size: number): void {
  if (!Number.isInteger(offset) || offset < 0 || offset + size > bytes.length) {
    const error = new RangeError(
      `The value of "offset" is out of range. It must be >= 0 and <= ${bytes.length - size}. Received ${offset}`
    );
    (error as RangeError & { code: string }).code = 'ERR_OUT_OF_RANGE';
    throw error;
  }
}

/** Read a big-endian unsigned 16-bit integer. @internal */
export function readU16(bytes: Uint8Array, offset: number): number {
  if (isNodeBuffer(bytes)) return bytes.readUInt16BE(offset);
  checkOffset(bytes, offset, 2);
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

/** Read a big-endian unsigned 32-bit integer. @internal */
export function readU32(bytes: Uint8Array, offset: number): number {
  if (isNodeBuffer(bytes)) return bytes.readUInt32BE(offset);
  checkOffset(bytes, offset, 4);
  return (
    bytes[offset]! * 0x1000000 +
    ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  );
}

/** Write a big-endian unsigned 16-bit integer. @internal */
export function writeU16(bytes: Uint8Array, value: number, offset: number): void {
  if (isNodeBuffer(bytes)) {
    bytes.writeUInt16BE(value, offset);
    return;
  }
  checkOffset(bytes, offset, 2);
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

/** Decode bytes as latin1 (one char per byte). @internal */
export function latin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  if (isNodeBuffer(bytes)) return bytes.toString('latin1', start, end);
  let text = '';
  for (const byte of bytes.subarray(start, end)) text += String.fromCharCode(byte);
  return text;
}

/** Decode bytes as 7-bit ASCII (high bit cleared, like Node's `'ascii'`). @internal */
export function ascii(bytes: Uint8Array, start = 0, end = bytes.length): string {
  if (isNodeBuffer(bytes)) return bytes.toString('ascii', start, end);
  let text = '';
  for (const byte of bytes.subarray(start, end)) text += String.fromCharCode(byte & 0x7f);
  return text;
}

/** Decode bytes as UTF-8 (invalid sequences become U+FFFD). @internal */
export function utf8(bytes: Uint8Array, start = 0, end = bytes.length): string {
  if (isNodeBuffer(bytes)) return bytes.toString('utf8', start, end);
  return new TextDecoder().decode(bytes.subarray(start, end));
}

/** Encode a string as latin1 (low byte of each UTF-16 code unit). @internal */
export function latin1Bytes(text: string): Buffer {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return asBuffer(out);
}

/** base64url encoding without padding (RFC 4648 section 5). @internal */
export function base64Url(bytes: Uint8Array): string {
  const B = nodeBuffer();
  const base64 = B
    ? B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
    : btoa(latin1(bytes));
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

/**
 * Offset of `part` inside `whole`: computed from the memory position when
 * `part` is a view into `whole` (e.g. `rdata` returned by `decodeResponse`),
 * otherwise the first occurrence of the same bytes (-1 if absent).
 *
 * @internal
 */
export function offsetOf(whole: Uint8Array, part: Uint8Array): number {
  if (whole.buffer === part.buffer) {
    const offset = part.byteOffset - whole.byteOffset;
    if (offset >= 0 && offset + part.length <= whole.length) return offset;
  }
  if (isNodeBuffer(whole)) return whole.indexOf(part);
  outer: for (let i = 0; i + part.length <= whole.length; i++) {
    for (let j = 0; j < part.length; j++) {
      if (whole[i + j] !== part[j]) continue outer;
    }
    return i;
  }
  return -1;
}
