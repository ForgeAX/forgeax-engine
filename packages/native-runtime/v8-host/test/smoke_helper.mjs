// Helper module verifying relative ESM import + FXC2 batch encoding on standalone V8 Host.

export const EXPECTED_ABI_HASH = 0xea52024f6818f20fn;
export const EXPECTED_ABI_VERSION = 1;

// FXC2 opcodes from schema/native-abi.schema.json (matches abi-meta.generated.ts)
export const CANVAS2D_OP = {
  SET_FILL_COLOR: 11,
  CLEAR_RECT: 39,
  FILL_RECT: 40,
};

export function encodeFxc2FillRectBatch(colorCss, x, y, w, h) {
  const te = new TextEncoder();
  const colorBytes = te.encode(colorCss);
  // Header: 4 ("FXC2") + 1 (ver=1) + 4 (opCount=2) = 9
  // Op 1: 1 (SET_FILL_COLOR) + 4 (len) + colorBytes.length
  // Op 2: 1 (FILL_RECT) + 4 * 8 (f64 x, y, w, h) = 33
  const totalBytes = 9 + (1 + 4 + colorBytes.byteLength) + 33;
  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);

  let pos = 0;
  u8[pos++] = 0x46; // 'F'
  u8[pos++] = 0x58; // 'X'
  u8[pos++] = 0x43; // 'C'
  u8[pos++] = 0x32; // '2'
  u8[pos++] = 1;    // version
  dv.setUint32(pos, 2, true); // opCount = 2
  pos += 4;

  // SET_FILL_COLOR
  u8[pos++] = CANVAS2D_OP.SET_FILL_COLOR;
  dv.setUint32(pos, colorBytes.byteLength, true);
  pos += 4;
  u8.set(colorBytes, pos);
  pos += colorBytes.byteLength;

  // FILL_RECT
  u8[pos++] = CANVAS2D_OP.FILL_RECT;
  dv.setFloat64(pos, x, true); pos += 8;
  dv.setFloat64(pos, y, true); pos += 8;
  dv.setFloat64(pos, w, true); pos += 8;
  dv.setFloat64(pos, h, true); pos += 8;

  return u8;
}

export function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}
