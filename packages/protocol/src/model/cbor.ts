import { sha256 } from "./hash.ts";
import type { Hash } from "./identifiers.ts";

const encoder = new TextEncoder();

/**
 * A tagged CBOR value. The canonical subset forbids tags except where a
 * contract allows them: a page object's timestamps use tags 1004 and 0
 * (spec 01 §4.1). Decoding returns one only when the caller allows its tag.
 */
export class CBORTag {
  constructor(readonly tag: number, readonly value: unknown) {}
}

/** What a decode accepts beyond the canonical subset. */
export interface CBORDecodeOptions {
  /** Tags the caller's contract allows; any other tag is invalid. */
  tags?: readonly number[];
}

/** Where a value is written: one buffer kept and grown, so encoding allocates only its answer. */
let scratch = new Uint8Array(64 * 1024);
let view = new DataView(scratch.buffer);
let end = 0;

function reserve(size: number): void {
  if (end + size <= scratch.length) return;
  const grown = new Uint8Array(Math.max(scratch.length * 2, end + size));
  grown.set(scratch.subarray(0, end));
  scratch = grown;
  view = new DataView(scratch.buffer);
}

function headSize(value: number): number {
  return value < 24 ? 1 : value <= 0xff ? 2 : value <= 0xffff ? 3 : value <= 0xffffffff ? 5 : 9;
}

function writeHead(major: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid CBOR length: ${value}`);
  reserve(9);
  const type = major << 5;
  if (value < 24) scratch[end++] = type | value;
  else if (value <= 0xff) { scratch[end++] = type | 24; scratch[end++] = value; }
  else if (value <= 0xffff) { scratch[end++] = type | 25; view.setUint16(end, value); end += 2; }
  else if (value <= 0xffffffff) { scratch[end++] = type | 26; view.setUint32(end, value); end += 4; }
  else {
    scratch[end++] = type | 27;
    view.setUint32(end, Math.floor(value / 0x1_0000_0000));
    view.setUint32(end + 4, value >>> 0);
    end += 8;
  }
}

function writeText(text: string): void {
  reserve(9 + text.length * 3);
  // Most text is ASCII, whose length in bytes is known before it is written.
  const guess = headSize(text.length);
  const { written } = encoder.encodeInto(text, scratch.subarray(end + guess));
  const size = headSize(written);
  if (size !== guess) scratch.copyWithin(end + size, end + guess, end + guess + written);
  writeHead(3, written);
  end += written;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== right.length) return left.length - right.length;
  for (let index = 0; index < left.length; index += 1) {
    const difference = left[index]! - right[index]!;
    if (difference) return difference;
  }
  return 0;
}

function isASCII(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) > 0x7f) return false;
  return true;
}

/** The order of two keys' encodings: the shorter first, then byte by byte. */
function compareKeys(left: string, right: string): number {
  if (isASCII(left) && isASCII(right)) return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
  return compareBytes(encoder.encode(left), encoder.encode(right));
}

function write(value: unknown): void {
  if (typeof value === "string") return writeText(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite numbers have no canonical CBOR encoding");
    if (Number.isSafeInteger(value)) return value >= 0 ? writeHead(0, value) : writeHead(1, -1 - value);
    reserve(9);
    scratch[end++] = 0xfb;
    view.setFloat64(end, value);
    end += 8;
    return;
  }
  if (value === null || value === false || value === true) {
    reserve(1);
    scratch[end++] = value === null ? 0xf6 : value ? 0xf5 : 0xf4;
    return;
  }
  if (value instanceof Uint8Array) {
    writeHead(2, value.length);
    reserve(value.length);
    scratch.set(value, end);
    end += value.length;
    return;
  }
  if (value instanceof CBORTag) {
    writeHead(6, value.tag);
    return write(value.value);
  }
  if (Array.isArray(value)) {
    writeHead(4, value.length);
    for (const item of value) write(item);
    return;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    // A decoded map keeps its order, so most need no sorting.
    for (let index = 1; index < keys.length; index += 1) {
      if (compareKeys(keys[index - 1]!, keys[index]!) > 0) { keys.sort(compareKeys); break; }
    }
    writeHead(5, keys.length);
    for (const key of keys) {
      writeText(key);
      write(record[key]);
    }
    return;
  }
  throw new Error(`Unsupported CBOR value: ${typeof value}`);
}

/**
 * Overstory's canonical CBOR subset: null, booleans, safe integers, other finite
 * numbers as 64-bit floats, UTF-8 text, byte strings, arrays, and string-keyed
 * maps with byte-ordered keys and minimal lengths. Object properties whose
 * value is `undefined` are omitted, as in JSON.
 */
export function encodeCanonicalCBOR(value: unknown): Uint8Array {
  end = 0;
  write(value);
  return scratch.slice(0, end);
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Reads one value, left to right. `canonical` also refuses what encoding its value again would
 * write differently; minimal lengths and the order of keys are always required. */
class Reader {
  offset = 0;
  private readonly view: DataView;
  constructor(private readonly bytes: Uint8Array, private readonly options: CBORDecodeOptions, private readonly canonical: boolean) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private length(additional: number): number {
    if (additional < 24) return additional;
    const size = additional === 24 ? 1 : additional === 25 ? 2 : additional === 26 ? 4 : additional === 27 ? 8 : 0;
    const at = this.offset;
    if (!size || at + size > this.bytes.length) throw new Error("Invalid CBOR length");
    const value = size === 1 ? this.bytes[at]! : size === 2 ? this.view.getUint16(at) : size === 4 ? this.view.getUint32(at)
      : this.view.getUint32(at) * 0x1_0000_0000 + this.view.getUint32(at + 4);
    if (!Number.isSafeInteger(value)) throw new Error("CBOR integer exceeds JavaScript safe range");
    if (headSize(value) !== size + 1) throw new Error("Non-minimal CBOR length");
    this.offset = at + size;
    return value;
  }

  private text(start: number, stop: number): string {
    const { bytes } = this;
    // The decoder drops a byte order mark, which then wouldn't be written again.
    if (this.canonical && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf) throw new Error("CBOR is not canonical");
    try {
      return utf8.decode(bytes.subarray(start, stop));
    } catch {
      throw new Error("Invalid CBOR UTF-8 string");
    }
  }

  value(depth = 0): unknown {
    const { bytes } = this;
    if (depth > 64) throw new Error("CBOR nesting too deep");
    if (this.offset >= bytes.length) throw new Error("Unexpected end of CBOR");
    const first = bytes[this.offset++]!;
    const major = first >> 5;
    if (first === 0xf4) return false;
    if (first === 0xf5) return true;
    if (first === 0xf6) return null;
    if (first === 0xfb) {
      if (this.offset + 8 > bytes.length) throw new Error("Invalid CBOR float");
      const value = this.view.getFloat64(this.offset);
      if (this.canonical && (!Number.isFinite(value) || Number.isSafeInteger(value))) throw new Error("CBOR is not canonical");
      this.offset += 8;
      return value;
    }
    const length = this.length(first & 31);
    if (major === 0) return length;
    if (major === 1) {
      if (this.canonical && !Number.isSafeInteger(-1 - length)) throw new Error("CBOR is not canonical");
      return -1 - length;
    }
    if (major === 2 || major === 3) {
      const start = this.offset, stop = start + length;
      if (stop > bytes.length) throw new Error("Invalid CBOR byte/string length");
      this.offset = stop;
      return major === 2 ? bytes.slice(start, stop) : this.text(start, stop);
    }
    if (major === 4) {
      const result: unknown[] = [];
      for (let index = 0; index < length; index += 1) result.push(this.value(depth + 1));
      return result;
    }
    if (major === 5) {
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      let previous = -1, previousStop = -1;
      for (let index = 0; index < length; index += 1) {
        const start = this.offset;
        const key = this.value(depth + 1);
        const stop = this.offset;
        if (typeof key !== "string") throw new Error("Overstory CBOR map keys must be strings");
        if (key in result) throw new Error("Duplicate CBOR map key");
        if (previous >= 0 && !this.ordered(previous, previousStop, start, stop)) throw new Error("Non-canonical CBOR map key order");
        result[key] = this.value(depth + 1);
        previous = start;
        previousStop = stop;
      }
      return result;
    }
    if (major === 6) {
      if (!this.options.tags?.includes(length)) throw new Error(`CBOR tag ${length} is not allowed here`);
      return new CBORTag(length, this.value(depth + 1));
    }
    throw new Error(`Unsupported CBOR major type ${major}`);
  }

  /** Whether the key at `left` comes strictly before the one at `right`. */
  private ordered(left: number, leftStop: number, right: number, rightStop: number): boolean {
    const size = leftStop - left, other = rightStop - right;
    if (size !== other) return size < other;
    for (let index = 0; index < size; index += 1) {
      const difference = this.bytes[left + index]! - this.bytes[right + index]!;
      if (difference) return difference < 0;
    }
    return false;
  }
}

function readWhole(bytes: Uint8Array, options: CBORDecodeOptions, canonical: boolean): unknown {
  const reader = new Reader(bytes, options, canonical);
  const value = reader.value();
  if (reader.offset !== bytes.length) throw new Error("Trailing CBOR bytes");
  return value;
}

export function decodeCBOR(bytes: Uint8Array, options: CBORDecodeOptions = {}): unknown {
  return readWhole(bytes, options, false);
}

/**
 * Decode bytes that must already be canonical: one value whose re-encoding is
 * byte-identical, so a non-minimal head, an integral float, or unsorted keys
 * fail rather than normalize. Request and response bodies use this.
 */
export function decodeCanonicalCBOR(bytes: Uint8Array, options: CBORDecodeOptions = {}): unknown {
  return readWhole(bytes, options, true);
}

/** SHA-256 of the canonical CBOR encoding: the one hash rule for every Overstory identity. */
export function canonicalCBORHash(value: unknown): Hash {
  return `sha256:${sha256(encodeCanonicalCBOR(value))}`;
}
