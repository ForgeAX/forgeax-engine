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
