// Decoder for the `FXE1` window and input event batch produced by Layer 1
// (`rust/src/events.rs`). Kind names and the field table come from the schema.
import {
  EVENT_BATCH_MAGIC,
  EVENT_BATCH_VERSION,
  EVENT_FIELDS,
  EVENT_KIND_NAMES,
} from './abi-meta.generated.js';

type EventFieldType = { u32: number; f64: number; bool: boolean; str: string };

export type NativeWindowEventRecord = { readonly kind: string } & {
  readonly [Field in (typeof EVENT_FIELDS)[number] as Field[0]]?: EventFieldType[Field[1]];
};

const textDecoder = new TextDecoder();

function readUint32Le(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function validateBatchHeader(bytes: Uint8Array): void {
  for (let index = 0; index < 4; index++) {
    if (index >= bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
    if (bytes[index] !== EVENT_BATCH_MAGIC.charCodeAt(index)) {
      throw new TypeError('Not an FXE1 event batch');
    }
  }
  if (4 >= bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
  const version = bytes[4];
  if (version !== EVENT_BATCH_VERSION) {
    throw new TypeError(`Unsupported FXE1 event batch version ${version}`);
  }
}

function isEmptyWindowEventBatch(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength === 9 &&
    bytes[0] === EVENT_BATCH_MAGIC.charCodeAt(0) &&
    bytes[1] === EVENT_BATCH_MAGIC.charCodeAt(1) &&
    bytes[2] === EVENT_BATCH_MAGIC.charCodeAt(2) &&
    bytes[3] === EVENT_BATCH_MAGIC.charCodeAt(3) &&
    bytes[4] === EVENT_BATCH_VERSION &&
    bytes[5] === 0 &&
    bytes[6] === 0 &&
    bytes[7] === 0 &&
    bytes[8] === 0
  );
}

function decodeBatchString(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
  return textDecoder.decode(bytes.subarray(offset, offset + length));
}

function decodeSingleNoFieldEvent(bytes: Uint8Array): NativeWindowEventRecord[] | undefined {
  if (
    bytes.byteLength !== 14 ||
    bytes[5] !== 1 ||
    bytes[6] !== 0 ||
    bytes[7] !== 0 ||
    bytes[8] !== 0 ||
    bytes[10] !== 0 ||
    bytes[11] !== 0 ||
    bytes[12] !== 0 ||
    bytes[13] !== 0
  ) {
    return undefined;
  }
  const opcode = bytes[9] ?? 0;
  if (opcode === 0) return undefined;
  const kind = EVENT_KIND_NAMES[opcode];
  if (kind === undefined) throw new TypeError(`Unknown FXE1 event kind ${opcode}`);
  return [{ kind }];
}

function readEventFieldValue(
  bytes: Uint8Array,
  type: (typeof EVENT_FIELDS)[number][1],
  state: { offset: number; view: DataView | undefined },
): number | boolean | string {
  if (type === 'u32') {
    const value = readUint32Le(bytes, state.offset);
    state.offset += 4;
    return value;
  }
  if (type === 'f64') {
    state.view ??= new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const value = state.view.getFloat64(state.offset, true);
    state.offset += 8;
    return value;
  }
  if (type === 'bool') {
    if (state.offset >= bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
    return bytes[state.offset++] !== 0;
  }
  const length = readUint32Le(bytes, state.offset);
  state.offset += 4;
  const value = decodeBatchString(bytes, state.offset, length);
  state.offset += length;
  return value;
}

/** Decodes one poll's events. Throws on a foreign or truncated batch. */
export function decodeWindowEventBatch(bytes: Uint8Array): NativeWindowEventRecord[] {
  if (isEmptyWindowEventBatch(bytes)) return [];
  validateBatchHeader(bytes);
  const count = readUint32Le(bytes, 5);
  if (count === 1) {
    const single = decodeSingleNoFieldEvent(bytes);
    if (single !== undefined) return single;
  }
  const state: { offset: number; view: DataView | undefined } = { offset: 9, view: undefined };
  const events: NativeWindowEventRecord[] = [];
  for (let index = 0; index < count; index++) {
    if (state.offset >= bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
    const opcode = bytes[state.offset++] ?? 0;
    let kind: string | undefined;
    if (opcode === 0) {
      const length = readUint32Le(bytes, state.offset);
      state.offset += 4;
      kind = decodeBatchString(bytes, state.offset, length);
      state.offset += length;
    } else {
      kind = EVENT_KIND_NAMES[opcode];
    }
    if (kind === undefined) throw new TypeError(`Unknown FXE1 event kind ${opcode}`);
    const mask = readUint32Le(bytes, state.offset);
    state.offset += 4;
    const event: Record<string, unknown> = { kind };
    if (mask !== 0) {
      for (let bit = 0; bit < EVENT_FIELDS.length; bit++) {
        if ((mask & (1 << bit)) === 0) continue;
        const field = EVENT_FIELDS[bit];
        if (field === undefined) continue;
        event[field[0]] = readEventFieldValue(bytes, field[1], state);
      }
    }
    events.push(event as NativeWindowEventRecord);
  }
  if (state.offset !== bytes.byteLength) throw new RangeError('FXE1 batch has trailing bytes');
  return events;
}
