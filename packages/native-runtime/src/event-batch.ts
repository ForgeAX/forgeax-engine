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

/** Decodes one poll's events. Throws on a foreign or truncated batch. */
export function decodeWindowEventBatch(bytes: Uint8Array): NativeWindowEventRecord[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const readString = (): string => {
    const length = view.getUint32(offset, true);
    offset += 4;
    if (offset + length > bytes.byteLength) throw new RangeError('FXE1 batch is truncated');
    const value = textDecoder.decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  };
  for (let index = 0; index < 4; index++) {
    if (view.getUint8(offset++) !== EVENT_BATCH_MAGIC.charCodeAt(index))
      throw new TypeError('Not an FXE1 event batch');
  }
  const version = view.getUint8(offset++);
  if (version !== EVENT_BATCH_VERSION)
    throw new TypeError(`Unsupported FXE1 event batch version ${version}`);
  const count = view.getUint32(offset, true);
  offset += 4;
  const events: NativeWindowEventRecord[] = [];
  for (let index = 0; index < count; index++) {
    const opcode = view.getUint8(offset++);
    const kind = opcode === 0 ? readString() : EVENT_KIND_NAMES[opcode];
    if (kind === undefined) throw new TypeError(`Unknown FXE1 event kind ${opcode}`);
    const mask = view.getUint32(offset, true);
    offset += 4;
    const event: Record<string, unknown> = { kind };
    for (let bit = 0; bit < EVENT_FIELDS.length; bit++) {
      if ((mask & (1 << bit)) === 0) continue;
      const [name, type] = EVENT_FIELDS[bit] as (typeof EVENT_FIELDS)[number];
      if (type === 'u32') {
        event[name] = view.getUint32(offset, true);
        offset += 4;
      } else if (type === 'f64') {
        event[name] = view.getFloat64(offset, true);
        offset += 8;
      } else if (type === 'bool') {
        event[name] = view.getUint8(offset++) !== 0;
      } else {
        event[name] = readString();
      }
    }
    events.push(event as NativeWindowEventRecord);
  }
  if (offset !== bytes.byteLength) throw new RangeError('FXE1 batch has trailing bytes');
  return events;
}
