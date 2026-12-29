import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CANVAS2D_BATCH_MAGIC,
  CANVAS2D_BATCH_VERSION,
  CANVAS2D_OP,
  Canvas2DBatchEncoder,
  FORGEAX_NATIVE_ABI_HASH,
  FORGEAX_NATIVE_ABI_VERSION,
  UI_BATCH_MAGIC,
  UI_BATCH_VERSION,
  UI_OP,
  UiMutationBatchEncoder,
} from '../batch.js';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('@forgeax/engine-native-runtime Phase 1a contracts', () => {
  it('passes single-source schema codegen drift check', () => {
    const res = spawnSync(process.execPath, [join(pkgRoot, 'codegen', 'generate.mjs'), '--check'], {
      encoding: 'utf8',
    });
    expect(res.status, res.stderr || res.stdout).toBe(0);
    expect(FORGEAX_NATIVE_ABI_VERSION).toBe(2);
    expect(FORGEAX_NATIVE_ABI_HASH).not.toBe(0n);
  });

  it('encodes FXC2 Canvas2D command batches with valid header, opcount, and payloads', () => {
    const enc = new Canvas2DBatchEncoder(64);
    enc
      .save()
      .translate(10, 20)
      .setFillColor('#ff0088')
      .fillRect(0, 0, 100, 50)
      .fillText('HUD 60fps', 4, 16, 120)
      .restore();

    const bytes = enc.finish();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe(CANVAS2D_BATCH_MAGIC);
    expect(bytes[4]).toBe(CANVAS2D_BATCH_VERSION);
    expect(view.getUint32(5, true)).toBe(6);
    expect(bytes[9]).toBe(CANVAS2D_OP.SAVE);
    expect(enc.pendingOps).toBe(6);

    enc.reset();
    expect(enc.pendingOps).toBe(0);
    expect(enc.finish().byteLength).toBe(9);
  });

  it('encodes FXU1 UiDocument mutation batches with valid header and opcodes', () => {
    const enc = new UiMutationBatchEncoder(64);
    enc
      .setAttribute(42n, 'class', 'hud-active')
      .setAttribute(42n, 'hidden', null)
      .setStyle(42n, 'opacity', '0.85', '')
      .setTextContent(43n, 'Score: 1200')
      .syncCanvasNode(44n, 0x0300000100000000n);

    const bytes = enc.finish();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe(UI_BATCH_MAGIC);
    expect(bytes[4]).toBe(UI_BATCH_VERSION);
    expect(view.getUint32(5, true)).toBe(5);
    expect(bytes[9]).toBe(UI_OP.SET_ATTRIBUTE);

    // Regression: undefined attribute value (Rust Option::None) must encode REMOVE_ATTRIBUTE
    // without leaving a half-written SET_ATTRIBUTE record in the stream.
    enc.reset();
    enc.setAttribute(99n, 'hidden', undefined);
    const rmBytes = enc.finish();
    expect(rmBytes[9]).toBe(UI_OP.REMOVE_ATTRIBUTE);
    expect(rmBytes.byteLength).toBe(9 + 1 + 8 + 4 + 6);
  });

  it('encodes empty, ASCII, multibyte UTF-8, surrogate pairs, lone surrogates, and buffer-growth strings identically to TextEncoder', () => {
    const samples = [
      '',
      'transform',
      'translate(12.5px, 24px)',
      'rgba(255, 0, 128, 0.5)',
      '\u5206\u6570: 1200 \u4E2D\u6587',
      '\u{1F680}\u{1F525}',
      'a\uD800b',
      `${'x'.repeat(240)}\u4E2D\u6587\u{1F680}${'y'.repeat(120)}`,
    ];
    const utf8 = new TextEncoder();
    const decodeLenPrefixed = (bytes: Uint8Array, start: number) => {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const len = dv.getUint32(start, true);
      return {
        raw: bytes.subarray(start + 4, start + 4 + len),
        next: start + 4 + len,
      };
    };

    const uiEnc = new UiMutationBatchEncoder(256);
    const c2dEnc = new Canvas2DBatchEncoder(256);
    for (const s of samples) {
      uiEnc.setTextContent(1n, s);
      c2dEnc.setFillColor(s);
    }

    const uiBytes = uiEnc.finish();
    const c2dBytes = c2dEnc.finish();
    let uiOff = 9;
    let c2dOff = 9;
    for (const s of samples) {
      const expected = utf8.encode(s);
      expect(uiBytes[uiOff]).toBe(UI_OP.SET_TEXT_CONTENT);
      const uiStr = decodeLenPrefixed(uiBytes, uiOff + 9);
      expect(Array.from(uiStr.raw)).toEqual(Array.from(expected));
      uiOff = uiStr.next;

      expect(c2dBytes[c2dOff]).toBe(CANVAS2D_OP.SET_FILL_COLOR);
      const c2dStr = decodeLenPrefixed(c2dBytes, c2dOff + 1);
      expect(Array.from(c2dStr.raw)).toEqual(Array.from(expected));
      c2dOff = c2dStr.next;
    }
    expect(uiOff).toBe(uiBytes.byteLength);
    expect(c2dOff).toBe(c2dBytes.byteLength);
  });
});
