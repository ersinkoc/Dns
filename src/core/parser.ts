/**
 * DNS response parser.
 *
 * Parses DNS wire format responses into structured data.
 *
 * @module
 */

import type {
  RecordType,
  RecordTypeMap,
  MxRecord,
  SrvRecord,
  SoaRecord,
  CaaRecord,
} from '../types.js';
import { DnsError } from '../errors.js';
import { DnsErrorCode } from '../types.js';
import { decodeName, getRecordTypeName, type decodeResponse } from './wire.js';
import { bufferToIPv4, bufferToIPv6 } from '../utils/ip.js';
import { ascii, offsetOf, readU16, readU32, utf8 } from '../utils/bytes.js';

/**
 * Decode a domain name stored at `offset` inside the record data `rdata`
 * (a view into `buffer`) and check that it ends inside the record data, so a
 * malformed record never takes bytes from the record that follows it.
 *
 * @returns Tuple of [domainName, offset after the name]
 * @internal
 */
function decodeRdataName(
  buffer: Buffer,
  rdata: Buffer,
  rdataOffset: number,
  offset: number
): [string, number] {
  const [name, end] = decodeName(buffer, offset);
  checkRdataEnd(rdata, rdataOffset, end);
  return [name, end];
}

/**
 * Throw when a read that ends at `end` goes past the record data.
 *
 * @internal
 */
function checkRdataEnd(rdata: Buffer, rdataOffset: number, end: number): void {
  if (end > rdataOffset + rdata.length) {
    throw new Error('Record data shorter than its contents');
  }
}

/**
 * Parse A record data.
 *
 * @param rdata - Record data buffer
 * @returns IPv4 address string
 *
 * @example
 * ```typescript
 * const rdata = Buffer.from([0x08, 0x08, 0x08, 0x08]);
 * parseARecord(rdata); // '8.8.8.8'
 * ```
 */
export function parseARecord(rdata: Buffer): string {
  return bufferToIPv4(rdata);
}

/**
 * Parse AAAA record data.
 *
 * @param rdata - Record data buffer
 * @returns IPv6 address string
 *
 * @example
 * ```typescript
 * const rdata = Buffer.from([0x20, 0x01, ...]); // 16 bytes
 * parseAAAARecord(rdata); // '2001::...'
 * ```
 */
export function parseAAAARecord(rdata: Buffer): string {
  return bufferToIPv6(rdata);
}

/**
 * Parse CNAME record data.
 *
 * @param buffer - Full response buffer
 * @param rdata - Record data buffer (contains offset to name)
 * @returns Canonical name
 *
 * @example
 * ```typescript
 * const cname = parseCNAMERecord(buffer, record.rdata);
 * // 'example.com'
 * ```
 */
export function parseCNAMERecord(buffer: Buffer, rdata: Buffer): string {
  // rdata contains the compressed domain name
  // We need to decode it from the full buffer
  const rdataOffset = offsetOf(buffer, rdata);
  const [name] = decodeRdataName(buffer, rdata, rdataOffset, rdataOffset);
  return name;
}

/**
 * Parse NS record data.
 *
 * @param buffer - Full response buffer
 * @param rdata - Record data buffer
 * @returns Nameserver hostname
 *
 * @example
 * ```typescript
 * const ns = parseNSRecord(buffer, record.rdata);
 * // 'ns1.example.com'
 * ```
 */
export function parseNSRecord(buffer: Buffer, rdata: Buffer): string {
  const rdataOffset = offsetOf(buffer, rdata);
  const [name] = decodeRdataName(buffer, rdata, rdataOffset, rdataOffset);
  return name;
}

/**
 * Parse PTR record data.
 *
 * @param buffer - Full response buffer
 * @param rdata - Record data buffer
 * @returns Pointer domain name
 *
 * @example
 * ```typescript
 * const ptr = parsePTRRecord(buffer, record.rdata);
 * // 'dns.google'
 * ```
 */
export function parsePTRRecord(buffer: Buffer, rdata: Buffer): string {
  const rdataOffset = offsetOf(buffer, rdata);
  const [name] = decodeRdataName(buffer, rdata, rdataOffset, rdataOffset);
  return name;
}

/**
 * Parse MX record data.
 *
 * @param buffer - Full response buffer
 * @param rdata - Record data buffer
 * @returns MX record with priority and exchange
 *
 * @example
 * ```typescript
 * const mx = parseMXRecord(buffer, record.rdata);
 * // { priority: 5, exchange: 'gmail-smtp-in.l.google.com' }
 * ```
 */
export function parseMXRecord(buffer: Buffer, rdata: Buffer): MxRecord {
  const rdataOffset = offsetOf(buffer, rdata);
  const priority = readU16(rdata, 0);
  const [exchange] = decodeRdataName(buffer, rdata, rdataOffset, rdataOffset + 2);
  return { priority, exchange };
}

/**
 * Parse SRV record data.
 *
 * @param buffer - Full response buffer
 * @param rdata - Record data buffer
 * @returns SRV record with priority, weight, port, and target
 *
 * @example
 * ```typescript
 * const srv = parseSRVRecord(buffer, record.rdata);
 * // { priority: 10, weight: 5, port: 5060, target: 'sipserver.example.com' }
 * ```
 */
export function parseSRVRecord(buffer: Buffer, rdata: Buffer): SrvRecord {
  const rdataOffset = offsetOf(buffer, rdata);
  const priority = readU16(rdata, 0);
  const weight = readU16(rdata, 2);
  const port = readU16(rdata, 4);
  const [target] = decodeRdataName(buffer, rdata, rdataOffset, rdataOffset + 6);
  return { priority, weight, port, target };
}

/**
 * Parse SOA record data.
 *
 * @param buffer - Full response buffer
 * @param rdata - Record data buffer
 * @returns SOA record
 *
 * @example
 * ```typescript
 * const soa = parseSOARecord(buffer, record.rdata);
 * // { nsname: 'ns1.example.com', hostmaster: 'hostmaster.example.com', ... }
 * ```
 */
export function parseSOARecord(buffer: Buffer, rdata: Buffer): SoaRecord {
  const rdataOffset = offsetOf(buffer, rdata);
  let offset = rdataOffset;

  const [nsname, newOffset1] = decodeRdataName(buffer, rdata, rdataOffset, offset);
  offset = newOffset1;

  const [hostmaster, newOffset2] = decodeRdataName(buffer, rdata, rdataOffset, offset);
  offset = newOffset2;
  checkRdataEnd(rdata, rdataOffset, offset + 20);

  const serial = readU32(buffer, offset);
  const refresh = readU32(buffer, offset + 4);
  const retry = readU32(buffer, offset + 8);
  const expire = readU32(buffer, offset + 12);
  const minttl = readU32(buffer, offset + 16);

  return { nsname, hostmaster, serial, refresh, retry, expire, minttl };
}

/**
 * Parse TXT record data.
 *
 * @param rdata - Record data buffer
 * @returns Array of text strings
 *
 * @example
 * ```typescript
 * const txt = parseTXTRecord(rdata);
 * // ['v=spf1 -all', 'google-site-verification=...']
 * ```
 */
export function parseTXTRecord(rdata: Buffer): string[] {
  const texts: string[] = [];
  let offset = 0;

  while (offset < rdata.length) {
    const length = rdata[offset]!;
    offset++;
    // An empty <character-string> is legal; skip it instead of dropping the rest.
    if (length === 0) continue;
    if (offset + length > rdata.length) break;

    const text = utf8(rdata, offset, offset + length);
    texts.push(text);
    offset += length;
  }

  return texts;
}

/**
 * Parse CAA record data.
 *
 * @param rdata - Record data buffer
 * @returns CAA record
 *
 * @example
 * ```typescript
 * const caa = parseCAARecord(rdata);
 * // { critical: false, tag: 'issue', value: 'letsencrypt.org' }
 * ```
 */
export function parseCAARecord(rdata: Buffer): CaaRecord {
  // RFC 8659 section 4.1: flags (1 octet), tag length (1 octet), tag, value
  const flags = rdata[0] ?? 0;
  const critical = (flags & 0x80) === 0x80;
  const tagLength = rdata[1] ?? 0;
  const tagEnd = Math.min(2 + tagLength, rdata.length);

  const tag = ascii(rdata, Math.min(2, rdata.length), tagEnd);
  const value = utf8(rdata, tagEnd);

  return { critical, tag, value };
}

/**
 * Parse a single DNS record from wire format.
 *
 * @param buffer - Full response buffer
 * @param record - Raw record from decodeResponse
 * @returns Parsed record value
 *
 * @example
 * ```typescript
 * const parsed = parseRecord(buffer, wireRecord);
 * // Returns parsed value based on record type
 * ```
 */
export function parseRecord(
  buffer: Buffer,
  record: {
    name: string;
    type: number;
    class_: number;
    ttl: number;
    rdlength: number;
    rdata: Buffer;
  }
): RecordTypeMap[RecordType] {
  const typeName = getRecordTypeName(record.type) as RecordType;

  switch (record.type) {
    case 1: // A
      return parseARecord(record.rdata);
    case 28: // AAAA
      return parseAAAARecord(record.rdata);
    case 5: // CNAME
      return parseCNAMERecord(buffer, record.rdata);
    case 2: // NS
      return parseNSRecord(buffer, record.rdata);
    case 12: // PTR
      return parsePTRRecord(buffer, record.rdata);
    case 15: // MX
      return parseMXRecord(buffer, record.rdata);
    case 33: // SRV
      return parseSRVRecord(buffer, record.rdata);
    case 6: // SOA
      return parseSOARecord(buffer, record.rdata);
    case 16: // TXT
      // A TXT record may consist of several <character-string>s (e.g. long
      // SPF/DKIM values); they form one logical value (RFC 7208 section 3.3).
      return parseTXTRecord(record.rdata).join('');
    case 257: // CAA
      return parseCAARecord(record.rdata);
    default:
      throw new DnsError(DnsErrorCode.UNKNOWN, `Unsupported record type: ${typeName}`, {
        recordType: typeName,
      });
  }
}

/**
 * Parse all records of a specific type from a DNS response.
 *
 * @param buffer - Full response buffer
 * @param response - Decoded response from decodeResponse
 * @param type - Record type to parse
 * @returns Array of parsed records
 *
 * @example
 * ```typescript
 * const response = decodeResponse(buffer);
 * const records = parseRecords(buffer, response, 'A');
 * // ['93.184.216.34']
 * ```
 */
export function parseRecords<T extends RecordType>(
  buffer: Buffer,
  response: ReturnType<typeof decodeResponse>,
  type: T
): RecordTypeMap[T][] {
  const typeValue = {
    A: 1,
    AAAA: 28,
    MX: 15,
    TXT: 16,
    CNAME: 5,
    NS: 2,
    SRV: 33,
    PTR: 12,
    SOA: 6,
    CAA: 257,
  }[type];

  const records: RecordTypeMap[T][] = [];

  for (const answer of response.answers) {
    if (answer.type === typeValue) {
      records.push(parseRecord(buffer, answer) as RecordTypeMap[T]);
    }
  }

  return records;
}

/**
 * Get the minimum TTL from a DNS response.
 *
 * @param response - Decoded response
 * @returns Minimum TTL value
 *
 * @example
 * ```typescript
 * const minTtl = getMinTtl(response);
 * // 300
 * ```
 */
export function getMinTtl(response: ReturnType<typeof decodeResponse>): number {
  let minTtl = Number.MAX_SAFE_INTEGER;

  for (const answer of response.answers) {
    if (answer.ttl < minTtl) {
      minTtl = answer.ttl;
    }
  }

  return minTtl === Number.MAX_SAFE_INTEGER ? 0 : minTtl;
}

/**
 * Check if a response indicates an NXDOMAIN error.
 *
 * @param response - Decoded response
 * @returns True if NXDOMAIN
 *
 * @example
 * ```typescript
 * if (isNXDOMAIN(response)) {
 *   throw DnsError.nxdomain('example.com');
 * }
 * ```
 */
export function isNXDOMAIN(response: ReturnType<typeof decodeResponse>): boolean {
  // RCODE is in the lower 4 bits of byte 3 (flags)
  const rcode = response.flags & 0x0f;
  return rcode === 3; // 3 = NXDOMAIN
}

/**
 * Check if a response indicates a SERVFAIL error.
 *
 * @param response - Decoded response
 * @returns True if SERVFAIL
 *
 * @example
 * ```typescript
 * if (isSERVFAIL(response)) {
 *   throw DnsError.servfail('example.com', '8.8.8.8');
 * }
 * ```
 */
export function isSERVFAIL(response: ReturnType<typeof decodeResponse>): boolean {
  const rcode = response.flags & 0x0f;
  return rcode === 2; // 2 = SERVFAIL
}

/**
 * Sort SRV records by priority and weight.
 *
 * @param records - SRV records to sort
 * @returns Sorted SRV records
 *
 * @example
 * ```typescript
 * const sorted = sortSRVRecords(srvRecords);
 * ```
 */
export function sortSRVRecords(records: SrvRecord[]): SrvRecord[] {
  // Group by priority
  const groups = new Map<number, SrvRecord[]>();

  for (const record of records) {
    if (!groups.has(record.priority)) {
      groups.set(record.priority, []);
    }
    groups.get(record.priority)!.push(record);
  }

  // Sort priorities
  const sortedPriorities = Array.from(groups.keys()).sort((a, b) => a - b);

  // Sort within each priority group by weight (descending)
  const result: SrvRecord[] = [];
  for (const priority of sortedPriorities) {
    const group = groups.get(priority)!;
    group.sort((a, b) => b.weight - a.weight);
    result.push(...group);
  }

  return result;
}
