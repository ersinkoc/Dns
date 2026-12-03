/**
 * DNS wire format encoding/decoding utilities.
 *
 * @module
 * @see {@link https://datatracker.ietf.org/doc/html/rfc1035 | RFC 1035}
 */

import { RECORD_TYPE_VALUES, RECORD_TYPE_NAMES, type RecordType } from '../types.js';
import { ValidationError } from '../errors.js';
import {
  allocBytes,
  bytesFrom,
  concatBytes,
  latin1,
  latin1Bytes,
  readU16,
  readU32,
  writeU16,
} from '../utils/bytes.js';

/**
 * DNS compression pointer mask.
 *
 * @internal
 */
const POINTER_MASK = 0xc0;

/**
 * Maximum length of an encoded domain name (RFC 1035 section 2.3.4).
 *
 * @internal
 */
const MAX_NAME_LENGTH = 255;

/**
 * Maximum number of compression pointers followed while decoding one name:
 * a name of at most 255 octets has at most 127 labels, so a valid message
 * never needs more.
 *
 * @internal
 */
const MAX_POINTERS = 128;

/**
 * Encode a domain name to DNS wire format.
 *
 * Supports label compression if an optional compression map is provided.
 *
 * @param name - Domain name to encode
 * @param compression - Optional compression map
 * @returns Encoded buffer
 *
 * @example
 * ```typescript
 * const encoded = encodeName('example.com');
 * // Buffer <07 65 78 61 6d 70 6c 65 03 63 6f 6d 00>
 * ```
 */
export function encodeName(name: string, compression?: Map<string, number>): Buffer {
  // A single trailing dot marks a fully-qualified name; it is not a label.
  const fqdn = name.endsWith('.') ? name.slice(0, -1) : name;
  if (!fqdn) {
    return bytesFrom([0]);
  }

  const buffers: Uint8Array[] = [];
  const labels = fqdn.split('.');
  let length = 0;

  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]!;
    const fullName = labels.slice(i).join('.');

    // Check if we can use a compression pointer
    if (compression?.has(fullName)) {
      const pointer = compression.get(fullName)!;
      buffers.push(bytesFrom([POINTER_MASK | ((pointer >> 8) & 0x3f), pointer & 0xff]));
      return concatBytes(buffers);
    }

    // Encode label length and label
    const labelBuffer = latin1Bytes(label);
    if (labelBuffer.length === 0) {
      throw new ValidationError(`Empty label in domain name: ${name}`, name);
    }
    if (labelBuffer.length > 63) {
      throw new ValidationError(`Label too long: ${label}`, label);
    }

    // Store position (relative to the start of this name) for future compression
    if (compression) {
      compression.set(fullName, length);
    }

    buffers.push(bytesFrom([labelBuffer.length]), labelBuffer);
    length += 1 + labelBuffer.length;
  }

  // Root label terminates every uncompressed name
  buffers.push(bytesFrom([0]));
  length += 1;

  if (length > MAX_NAME_LENGTH) {
    throw new ValidationError(`Domain name too long: ${name}`, name);
  }

  return concatBytes(buffers);
}

/**
 * Decode a domain name from DNS wire format.
 *
 * Handles compression pointers.
 *
 * @param buffer - Buffer to decode from
 * @param offset - Starting offset
 * @returns Tuple of [domainName, newOffset]
 *
 * @example
 * ```typescript
 * const buffer = Buffer.from([0x07, 0x65, 0x78, 0x61, 0x6d, 0x70, 0x6c, 0x65, 0x03, 0x63, 0x6f, 0x6d, 0x00]);
 * const [name, offset] = decodeName(buffer, 0);
 * // name = 'example.com', offset = 13
 * ```
 */
export function decodeName(buffer: Buffer, offset: number): [string, number] {
  const labels: string[] = [];
  const seen = new Set<number>();
  let originalOffset = offset;
  let compressed = false;
  // Octets of the name so far, counting the root label (RFC 1035 section 3.1)
  let nameLength = 1;

  while (true) {
    // Check for buffer overflow
    if (offset >= buffer.length) {
      throw new Error('Buffer overflow while decoding name');
    }

    const length = buffer[offset]!;

    // End of name
    if (length === 0) {
      offset++;
      break;
    }

    // Check for compression pointer
    if ((length & POINTER_MASK) === POINTER_MASK) {
      if (!compressed) {
        originalOffset = offset + 2;
        compressed = true;
      }

      // Get pointer offset
      const pointer = ((length & 0x3f) << 8) | buffer[offset + 1]!;

      // Check for compression loop
      if (seen.has(pointer)) {
        throw new Error('Compression loop detected');
      }
      seen.add(pointer);
      if (seen.size > MAX_POINTERS) {
        throw new Error('Too many compression pointers');
      }

      offset = pointer;
      continue;
    }

    // 0x40 and 0x80 label types are reserved (RFC 6891 section 5)
    if (length > 63) {
      throw new Error(`Invalid label length: ${length}`);
    }
    nameLength += 1 + length;
    if (nameLength > MAX_NAME_LENGTH) {
      throw new Error('Domain name too long');
    }

    // Read label
    const label = latin1(buffer, offset + 1, offset + 1 + length);
    labels.push(label);
    offset += 1 + length;
  }

  return [labels.join('.'), compressed ? originalOffset : offset];
}

/**
 * Encode a DNS query to wire format.
 *
 * @param id - Query ID
 * @param name - Domain name
 * @param type - Record type
 * @param recursionDesired - Set RD flag
 * @returns Encoded query buffer
 *
 * @example
 * ```typescript
 * const query = encodeQuery(1234, 'example.com', 'A', true);
 * ```
 */
export function encodeQuery(
  id: number,
  name: string,
  type: RecordType,
  recursionDesired = true
): Buffer {
  const parts: Uint8Array[] = [];

  // Header (ANCOUNT, NSCOUNT and ARCOUNT stay 0)
  const header = allocBytes(12);
  writeU16(header, id, 0); // ID
  writeU16(header, recursionDesired ? 0x0100 : 0, 2); // Flags
  writeU16(header, 1, 4); // QDCOUNT
  parts.push(header);

  // Question section
  if (!Object.prototype.hasOwnProperty.call(RECORD_TYPE_VALUES, type)) {
    throw new ValidationError(`Unsupported record type: ${String(type)}`, type);
  }
  const typeValue = RECORD_TYPE_VALUES[type];
  parts.push(encodeName(name));
  const question = allocBytes(4);
  writeU16(question, typeValue, 0); // QTYPE (16 bits)
  writeU16(question, 1, 2); // QCLASS = IN (16 bits)
  parts.push(question);

  return concatBytes(parts);
}

/**
 * Decode a DNS response from wire format.
 *
 * @param buffer - Buffer to decode
 * @returns Decoded DNS response
 *
 * @example
 * ```typescript
 * const response = decodeResponse(buffer);
 * console.log(response.answers);
 * ```
 */
export function decodeResponse(buffer: Buffer) {
  if (buffer.length < 12) {
    throw new Error('Response too short');
  }

  const id = readU16(buffer, 0);
  const flags = readU16(buffer, 2);
  const qdcount = readU16(buffer, 4);
  const ancount = readU16(buffer, 6);
  const nscount = readU16(buffer, 8);
  const arcount = readU16(buffer, 10);

  let offset = 12;

  // Decode questions
  const questions: { name: string; type: number; class_: number }[] = [];
  for (let i = 0; i < qdcount; i++) {
    const [name, newOffset] = decodeName(buffer, offset);
    offset = newOffset;
    const type = readU16(buffer, offset);
    const class_ = readU16(buffer, offset + 2);
    offset += 4;
    questions.push({ name, type, class_ });
  }

  // Decode answer, authority and additional sections
  const readSection = (count: number) => {
    const records: {
      name: string;
      type: number;
      class_: number;
      ttl: number;
      rdlength: number;
      rdata: Buffer;
    }[] = [];
    for (let i = 0; i < count; i++) {
      const [name, newOffset] = decodeName(buffer, offset);
      offset = newOffset;
      const type = readU16(buffer, offset);
      const class_ = readU16(buffer, offset + 2);
      const ttl = readU32(buffer, offset + 4);
      const rdlength = readU16(buffer, offset + 8);
      if (offset + 10 + rdlength > buffer.length) {
        throw new Error('Record data exceeds response length');
      }
      const rdata = buffer.subarray(offset + 10, offset + 10 + rdlength);
      offset += 10 + rdlength;
      records.push({ name, type, class_, ttl, rdlength, rdata });
    }
    return records;
  };

  const answers = readSection(ancount);
  const authorities = readSection(nscount);
  const additionals = readSection(arcount);

  return {
    id,
    flags,
    questions,
    answers,
    authorities,
    additionals,
  };
}

/**
 * Get record type name from type number.
 *
 * @param type - Record type number
 * @returns Record type name
 *
 * @example
 * ```typescript
 * const name = getRecordTypeName(1); // 'A'
 * ```
 */
export function getRecordTypeName(type: number): string {
  return RECORD_TYPE_NAMES[type] || `TYPE${type}`;
}

/**
 * Get record type number from name.
 *
 * @param name - Record type name
 * @returns Record type number
 *
 * @example
 * ```typescript
 * const value = getRecordTypeValue('A'); // 1
 * ```
 */
export function getRecordTypeValue(name: RecordType): number {
  // Own keys only: an unknown name such as `toString` must not resolve through Object.prototype
  return Object.prototype.hasOwnProperty.call(RECORD_TYPE_VALUES, name)
    ? RECORD_TYPE_VALUES[name]
    : (undefined as unknown as number);
}
