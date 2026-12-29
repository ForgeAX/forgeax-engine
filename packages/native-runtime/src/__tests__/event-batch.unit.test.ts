import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { decodeWindowEventBatch } from '../event-batch.js';

// `rust/src/events.rs` asserts that its encoder produces these exact bytes.
const fixture = Uint8Array.from(
  Buffer.from(
    readFileSync(new URL('./fixtures/event-batch.hex', import.meta.url), 'utf8').trim(),
    'hex',
  ),
);

it('decodes the shared FXE1 fixture, omitting absent fields', () => {
  expect(decodeWindowEventBatch(fixture)).toEqual([
    { kind: 'resized', width: 800, height: 600 },
    { kind: 'key-down', code: 'KeyA', key: 'a', repeat: false, shiftKey: true },
    { kind: 'surface-lost', generation: 7 },
  ]);
});

it('decodes an empty batch and a view into a larger buffer', () => {
  const padded = new Uint8Array(fixture.length + 8);
  padded.set(fixture, 4);
  expect(decodeWindowEventBatch(padded.subarray(4, 4 + fixture.length))).toHaveLength(3);
  expect(decodeWindowEventBatch(Uint8Array.from([0x46, 0x58, 0x45, 0x31, 1, 0, 0, 0, 0]))).toEqual(
    [],
  );
});

it('rejects foreign, unsupported, truncated and over-long batches', () => {
  expect(() =>
    decodeWindowEventBatch(Uint8Array.from([0x46, 0x58, 0x43, 0x32, 1, 0, 0, 0, 0])),
  ).toThrow(TypeError);
  expect(() =>
    decodeWindowEventBatch(Uint8Array.from([0x46, 0x58, 0x45, 0x31, 9, 0, 0, 0, 0])),
  ).toThrow(TypeError);
  expect(() => decodeWindowEventBatch(fixture.subarray(0, fixture.length - 2))).toThrow(RangeError);
  const long = new Uint8Array(fixture.length + 1);
  long.set(fixture);
  expect(() => decodeWindowEventBatch(long)).toThrow(RangeError);
});

it('decodes single no-field redraw batches as fresh mutable objects and validates opcodes', () => {
  const redraw = Uint8Array.from([0x46, 0x58, 0x45, 0x31, 1, 1, 0, 0, 0, 4, 0, 0, 0, 0]);
  const a = decodeWindowEventBatch(redraw);
  const b = decodeWindowEventBatch(redraw);
  expect(a).toEqual([{ kind: 'redraw' }]);
  expect(a).not.toBe(b);
  expect(a[0]).not.toBe(b[0]);
  expect(() =>
    decodeWindowEventBatch(
      Uint8Array.from([0x46, 0x58, 0x45, 0x31, 1, 1, 0, 0, 0, 250, 0, 0, 0, 0]),
    ),
  ).toThrow(TypeError);
  expect(() =>
    decodeWindowEventBatch(Uint8Array.from([0x46, 0x58, 0x45, 0x31, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0])),
  ).toThrow(RangeError);
});

it('decodes f64 and custom-opcode string events accurately via lazy DataView', () => {
  const custom = new TextEncoder().encode('custom');
  const buf = new ArrayBuffer(9 + 1 + 4 + custom.length + 4 + 16);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  bytes.set([0x46, 0x58, 0x45, 0x31, 1], 0);
  dv.setUint32(5, 1, true);
  let off = 9;
  bytes[off++] = 0; // custom opcode string
  dv.setUint32(off, custom.length, true);
  off += 4;
  bytes.set(custom, off);
  off += custom.length;
  // bit 13 (x) and bit 14 (y) are f64 fields
  dv.setUint32(off, (1 << 13) | (1 << 14), true);
  off += 4;
  dv.setFloat64(off, 12.5, true);
  off += 8;
  dv.setFloat64(off, -34.25, true);
  expect(decodeWindowEventBatch(bytes)).toEqual([{ kind: 'custom', x: 12.5, y: -34.25 }]);
  // Non-zero byteOffset view (including unaligned f64 offset) must match identically.
  const padded = new Uint8Array(bytes.byteLength + 9);
  padded.fill(0x7c);
  padded.set(bytes, 3);
  expect(decodeWindowEventBatch(padded.subarray(3, 3 + bytes.byteLength))).toEqual([
    { kind: 'custom', x: 12.5, y: -34.25 },
  ]);
  // Every strict truncation prefix of a valid batch must throw RangeError, never TypeError.
  for (let len = 0; len < bytes.byteLength; len++) {
    expect(() => decodeWindowEventBatch(padded.subarray(3, 3 + len))).toThrow(RangeError);
  }
});

it('throws RangeError for truncated valid FXE1 prefixes and TypeError for invalid magic/version', () => {
  const validRedraw = Uint8Array.from([0x46, 0x58, 0x45, 0x31, 1, 1, 0, 0, 0, 4, 0, 0, 0, 0]);
  const padded = new Uint8Array(validRedraw.length + 9);
  padded.fill(0x7c);
  padded.set(validRedraw, 3);
  for (let len = 0; len < validRedraw.length; len++) {
    expect(() => decodeWindowEventBatch(padded.subarray(3, 3 + len))).toThrow(RangeError);
  }
  expect(() => decodeWindowEventBatch(Uint8Array.from([0x41]))).toThrow(TypeError);
  expect(() => decodeWindowEventBatch(Uint8Array.from([0x46, 0x58, 0x45, 0x31, 2]))).toThrow(
    TypeError,
  );
  expect(decodeWindowEventBatch(padded.subarray(3, 3 + validRedraw.length))).toEqual([
    { kind: 'redraw' },
  ]);
});
