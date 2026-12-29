// Reusable zero-allocation-per-op FXU1 binary UiDocument mutation encoder.
// Matches `rust/src/batch/ui_batch.rs` and `schema/native-abi.schema.json`.
import { UI_BATCH_MAGIC, UI_BATCH_VERSION, UI_OP } from './abi-meta.generated.js';

const encoder = new TextEncoder();
const HEADER_BYTES = 9; // 4-byte magic ("FXU1") + 1-byte version + 4-byte opCount

export class UiMutationBatchEncoder {
  private buf: ArrayBuffer;
  private u8: Uint8Array;
  private view: DataView;
  private pos = HEADER_BYTES;
  private opCount = 0;

  constructor(initialCapacity = 4096) {
    const cap = Math.max(initialCapacity, 256);
    this.buf = new ArrayBuffer(cap);
    this.u8 = new Uint8Array(this.buf);
    this.view = new DataView(this.buf);
    this.writeHeader();
  }

  private writeHeader(): void {
    this.u8[0] = UI_BATCH_MAGIC.charCodeAt(0);
    this.u8[1] = UI_BATCH_MAGIC.charCodeAt(1);
    this.u8[2] = UI_BATCH_MAGIC.charCodeAt(2);
    this.u8[3] = UI_BATCH_MAGIC.charCodeAt(3);
    this.u8[4] = UI_BATCH_VERSION;
    this.view.setUint32(5, 0, true);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap);
    const nextU8 = new Uint8Array(nextBuf);
    nextU8.set(this.u8.subarray(0, this.pos));
    this.buf = nextBuf;
    this.u8 = nextU8;
    this.view = new DataView(nextBuf);
  }

  private op(code: number): void {
    this.ensure(1);
    this.u8[this.pos++] = code;
    this.opCount++;
  }

  private putU8(v: number): void {
    this.ensure(1);
    this.u8[this.pos++] = v & 0xff;
  }

  private putU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  private putI32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  private putU64(v: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.pos, v, true);
    this.pos += 8;
  }

  private putF64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  private putStr(text: string): void {
    const s = text == null ? '' : String(text);
    const len = s.length;
    if (len === 0) {
      this.putU32(0);
      return;
    }
    this.ensure(4 + len);
    const lenPos = this.pos;
    let outPos = lenPos + 4;
    for (let i = 0; i < len; i++) {
      const code = s.charCodeAt(i);
      if (code >= 0x80) {
        this.pos = outPos;
        this.ensure((len - i) * 3);
        const res = encoder.encodeInto(i === 0 ? s : s.slice(i), this.u8.subarray(outPos));
        const written = outPos - (lenPos + 4) + res.written;
        this.view.setUint32(lenPos, written >>> 0, true);
        this.pos = outPos + res.written;
        return;
      }
      this.u8[outPos++] = code;
    }
    this.view.setUint32(lenPos, len >>> 0, true);
    this.pos = outPos;
  }

  get pendingOps(): number {
    return this.opCount;
  }

  get byteLength(): number {
    return this.pos;
  }

  reset(): void {
    this.pos = HEADER_BYTES;
    this.opCount = 0;
    this.view.setUint32(5, 0, true);
  }

  finish(): Uint8Array {
    this.view.setUint32(5, this.opCount >>> 0, true);
    return this.u8.subarray(0, this.pos);
  }

  setAttribute(id: bigint, attr: string, value: string | null | undefined): this {
    if (value == null) {
      this.op(UI_OP.REMOVE_ATTRIBUTE);
      this.putU64(id);
      this.putStr(attr);
    } else {
      this.op(UI_OP.SET_ATTRIBUTE);
      this.putU64(id);
      this.putStr(attr);
      this.putStr(value);
    }
    return this;
  }

  insert(parent: bigint, child: bigint, before: bigint): this {
    this.op(UI_OP.INSERT);
    this.putU64(parent);
    this.putU64(child);
    this.putU64(before);
    return this;
  }

  remove(id: bigint): this {
    this.op(UI_OP.REMOVE);
    this.putU64(id);
    return this;
  }

  setTextContent(id: bigint, text: string): this {
    this.op(UI_OP.SET_TEXT_CONTENT);
    this.putU64(id);
    this.putStr(text);
    return this;
  }

  setInnerHtml(id: bigint, html: string): this {
    this.op(UI_OP.SET_INNER_HTML);
    this.putU64(id);
    this.putStr(html);
    return this;
  }

  setStyle(id: bigint, property: string, value: string, priority = ''): this {
    this.op(UI_OP.SET_STYLE);
    this.putU64(id);
    this.putStr(property);
    this.putStr(value);
    this.putStr(priority);
    return this;
  }

  setViewport(width: number, height: number, scale: number): this {
    this.op(UI_OP.SET_VIEWPORT);
    this.putU32(width);
    this.putU32(height);
    this.putF64(scale);
    return this;
  }

  setSafeAreaInsets(top: number, right: number, bottom: number, left: number): this {
    this.op(UI_OP.SET_SAFE_AREA_INSETS);
    this.putF64(top);
    this.putF64(right);
    this.putF64(bottom);
    this.putF64(left);
    return this;
  }

  setReducedMotion(reduce: boolean): this {
    this.op(UI_OP.SET_REDUCED_MOTION);
    this.putU8(reduce ? 1 : 0);
    return this;
  }

  setTime(timeMs: number): this {
    this.op(UI_OP.SET_TIME);
    this.putF64(timeMs);
    return this;
  }

  focus(id: bigint, byPointer = false): this {
    this.op(UI_OP.FOCUS);
    this.putU64(id);
    this.putU8(byPointer ? 1 : 0);
    return this;
  }

  setHover(id: bigint): this {
    this.op(UI_OP.SET_HOVER);
    this.putU64(id);
    return this;
  }

  setHoverAt(id: bigint, x: number, y: number): this {
    this.op(UI_OP.SET_HOVER_AT);
    this.putU64(id);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  setActive(id: bigint): this {
    this.op(UI_OP.SET_ACTIVE);
    this.putU64(id);
    return this;
  }

  scrollTo(id: bigint, x: number, y: number): this {
    this.op(UI_OP.SCROLL_TO);
    this.putU64(id);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  setSelectIndex(id: bigint, index: number): this {
    this.op(UI_OP.SET_SELECT_INDEX);
    this.putU64(id);
    this.putI32(index);
    return this;
  }

  setOptionSelected(id: bigint, selected: boolean): this {
    this.op(UI_OP.SET_OPTION_SELECTED);
    this.putU64(id);
    this.putU8(selected ? 1 : 0);
    return this;
  }

  setInputChecked(id: bigint, checked: boolean): this {
    this.op(UI_OP.SET_INPUT_CHECKED);
    this.putU64(id);
    this.putU8(checked ? 1 : 0);
    return this;
  }

  setInputValue(id: bigint, value: string): this {
    this.op(UI_OP.SET_INPUT_VALUE);
    this.putU64(id);
    this.putStr(value);
    return this;
  }

  setInputText(id: bigint, value: string): this {
    this.op(UI_OP.SET_INPUT_TEXT);
    this.putU64(id);
    this.putStr(value);
    return this;
  }

  setInputSelection(id: bigint, anchor: number, caret: number): this {
    this.op(UI_OP.SET_INPUT_SELECTION);
    this.putU64(id);
    this.putU32(anchor);
    this.putU32(caret);
    return this;
  }

  setCanvasLayerPromoted(id: bigint, promoted: boolean): this {
    this.op(UI_OP.SET_CANVAS_LAYER_PROMOTED);
    this.putU64(id);
    this.putU8(promoted ? 1 : 0);
    return this;
  }

  setCanvasTexture(id: bigint, texture: number, width: number, height: number): this {
    this.op(UI_OP.SET_CANVAS_TEXTURE);
    this.putU64(id);
    this.putU32(texture);
    this.putU32(width);
    this.putU32(height);
    return this;
  }

  syncCanvasNode(nodeId: bigint, canvasHandle: bigint): this {
    this.op(UI_OP.SYNC_CANVAS_NODE);
    this.putU64(nodeId);
    this.putU64(canvasHandle);
    return this;
  }
}
