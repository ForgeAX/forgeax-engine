import {
  computeTangentVec4,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
} from '../../../../packages/geometry/dist/index.mjs';

// Hard edges have separate normals and UVs. Both sides of an eave evaluate the
// same position so the importer can keep the wall/roof material seam intact.
export function createChalet({
  gridSegments,
  halfWidth: w,
  halfLength: d,
  eaveHeight: e,
  ridgeHeight: h,
}) {
  const p = [],
    n = [],
    tex = [],
    indices = [];
  const steps = 2 * Math.ceil(gridSegments / 4);
  const ground = -1.4;
  function patch(cols, rows, flip, emit) {
    const start = p.length / 3,
      stride = cols + 1;
    for (let j = 0; j <= rows; j++)
      for (let i = 0; i <= cols; i++) {
        emit(i / cols, j / rows);
        if (!i || !j) continue;
        const c = start + j * stride + i,
          a = c - stride - 1,
          b = a + 1,
          f = c - 1;
        if (flip) indices.push(a, f, c, a, c, b);
        else indices.push(a, b, c, a, c, f);
      }
  }
  const ridge = (x) => e + (1 - Math.abs(x)) * (h - e);
  function wallUv(u, y) {
    // The lower third of the atlas contains the roof. Leave room for the gable.
    tex.push(0.01 + 0.98 * u, Math.min(0.633, 0.365 - (0.318 * y) / e));
  }
  for (const sign of [-1, 1]) {
    patch(steps, Math.ceil(steps / 2), sign < 0, (u, v) => {
      const x = 2 * u - 1,
        y = ground + (ridge(x) - ground) * v;
      p.push(x * w, y, sign * d);
      n.push(0, 0, sign);
      wallUv(u, y);
    });
    patch(steps, Math.ceil(steps / 2), sign > 0, (u, v) => {
      const y = ground + (e - ground) * v;
      p.push(sign * w, y, (2 * u - 1) * d);
      n.push(sign, 0, 0);
      wallUv(u, y);
    });
  }
  const wallCount = indices.length;
  const slope = Math.hypot(h - e, w);
  for (const side of [-1, 1]) {
    patch(steps / 2, steps, true, (u, v) => {
      const x = side < 0 ? u - 1 : u;
      p.push(x * w, ridge(x), (2 * v - 1) * d);
      n.push((side * (h - e)) / slope, w / slope, 0);
      tex.push(0.01 + 0.98 * v, 0.682 + 0.302 * Math.abs(x));
    });
  }
  const position = Float32Array.from(p),
    normal = Float32Array.from(n),
    uv = Float32Array.from(tex);
  const triangleIds = Uint32Array.from(indices),
    vertexCount = p.length / 3;
  const tangent = computeTangentVec4(position, normal, uv, triangleIds).unwrap();
  const packed = packInterleavedVertexAttributes(
    { position, normal, uv, tangent },
    vertexCount,
  ).unwrap();
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: packed.vertices,
    indices: triangleIds,
    attributes: meshAttributeLayout(packed.projection),
    aabb: Float32Array.of(-w, ground, -d, w, h, d),
    materialSlots: [{ slotName: 'wall' }, { slotName: 'roof' }],
    submeshes: [
      {
        indexOffset: 0,
        indexCount: wallCount,
        materialSlot: 0,
        vertexCount,
        topology: 'triangle-list',
      },
      {
        indexOffset: wallCount,
        indexCount: indices.length - wallCount,
        materialSlot: 1,
        vertexCount,
        topology: 'triangle-list',
      },
    ],
  };
}

// Baked once. The two instance variants use the same UV layout and different
// tints, so swapping material slots never projects a brick wall over a roof.
export function chaletAtlas() {
  const size = 1024,
    pixels = new Uint8Array(size * size * 4);
  let seed = 627;
  const noise = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296 - 0.5;
  function rect(x, y, w, h, rgb, grain = 0) {
    for (let j = Math.max(0, y); j < Math.min(size, y + h); j++) {
      for (let i = Math.max(0, x); i < Math.min(size, x + w); i++) {
        const o = (j * size + i) * 4,
          v = noise() * grain;
        pixels[o] = (rgb >> 16) + v;
        pixels[o + 1] = ((rgb >> 8) & 255) + v;
        pixels[o + 2] = (rgb & 255) + v;
        pixels[o + 3] = 255;
      }
    }
  }
  rect(0, 0, 1024, 684, 0xe0c69e, 14);
  // Timber cladding and exposed beams below the gable.
  for (let i = 0; i < 1024; i += 22) {
    rect(i, 0, 22, 48, 0x44322d);
    rect(i, 0, 19, 44, 0x80523a, 18);
  }
  rect(0, 48, 1024, 13, 0x452f26, 10);
  rect(0, 61, 1024, 6, 0xad8c6c, 10);
  for (const x of [10, 326, 684, 993]) rect(x, 45, 19, 346, 0x744232, 18);
  rect(0, 198, 1024, 16, 0x5f372b, 18);
  rect(0, 214, 1024, 4, 0xb99779, 14);
  for (let j = 0; j < 8; j++) {
    rect(0, 352 + j * 40, 1024, 40, 0x514842, 10);
    for (let i = -1; i < 10; i++) rect(i * 110 + (j % 2) * 55, 353 + j * 40, 107, 37, 0x927d68, 18);
  }
  function windowBay(cx, top) {
    rect(cx - 63, top - 5, 126, 116, 0xac8661, 8);
    for (const side of [-1, 1]) {
      const x = side < 0 ? cx - 103 : cx + 58;
      rect(x, top, 45, 100, 0x213e38, 12);
      for (let j = 0; j < 12; j++) rect(x + 4, top + 5 + j * 8, 36, 3, 0x36574a, 8);
    }
    rect(cx - 57, top - 3, 114, 106, 0x51372b, 18);
    for (let j = 0; j < 2; j++)
      for (let k = 0; k < 3; k++) {
        const x = cx - 48 + 33 * k,
          y = top + 6 + j * 45;
        rect(x, y, 29, 41, j === 0 ? 0x24313b : 0x382e26, 6);
        rect(x + 2, y + 1, 25, 5, 0x475053, 5);
      }
    rect(cx - 71, top + 101, 142, 8, 0x49302a, 9);
    rect(cx - 69, top + 109, 138, 6, 0x84644c, 5);
  }
  for (const x of [175, 512, 849]) windowBay(x, 80);
  for (const x of [175, 849]) windowBay(x, 237);
  rect(428, 223, 168, 151, 0x623928, 15);
  for (let j = 0; j < 8; j++) rect(436 + j * 19, 232, 16, 141, 0x805138, 16);
  rect(442, 235, 140, 44, 0x2b2525, 9);
  rect(544, 302, 9, 10, 0xc4a973, 5);
  rect(0, 668, 1024, 356, 0x472c25, 7);
  for (let j = 0; j < 19; j++)
    for (let i = -1; i < 28; i++) {
      const x = i * 38 + 19 * (j % 2),
        y = 668 + j * 19;
      rect(x, y, 37, 17, noise() > 0 ? 0x98412d : 0x87402e, 16);
      rect(x + 1, y + 2, 3, 14, 0xb05940, 15);
      rect(x + 5, y + 13, 30, 3, 0x6b332a, 9);
    }
  return pixels;
}
