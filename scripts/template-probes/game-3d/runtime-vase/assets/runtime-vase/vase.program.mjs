import { meshFromInterleaved } from '@forgeax/engine/geometry';
import { AssetGuid } from '@forgeax/engine/pack/source';

/** Minimal zero-WASM lathe builder keeping this RuntimePackProducer probe free of modeling WASM. */
function latheProfile(points, sides) {
  const rows = points.length;
  const cols = sides;
  const verts = new Float32Array(rows * (cols + 1) * 8);
  const arc = new Float32Array(rows);
  for (let r = 1; r < rows; r++) {
    const dx = points[r][0] - points[r - 1][0];
    const dy = points[r][1] - points[r - 1][1];
    arc[r] = arc[r - 1] + Math.hypot(dx, dy);
  }
  const totalArc = arc[rows - 1] || 1;
  let o = 0;
  for (let r = 0; r < rows; r++) {
    const [rad, y] = points[r];
    const prev = points[Math.max(0, r - 1)];
    const next = points[Math.min(rows - 1, r + 1)];
    const dr = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dr, dy) || 1;
    const nr = dy / len;
    const ny = -dr / len;
    const v = arc[r] / totalArc;
    for (let c = 0; c <= cols; c++) {
      const u = c / cols;
      const theta = u * Math.PI * 2;
      const ct = Math.cos(theta);
      const st = Math.sin(theta);
      verts[o++] = rad * ct;
      verts[o++] = y;
      verts[o++] = rad * st;
      verts[o++] = nr * ct;
      verts[o++] = ny;
      verts[o++] = nr * st;
      verts[o++] = u;
      verts[o++] = v;
    }
  }
  const indices = new Uint32Array((rows - 1) * cols * 6);
  const stride = cols + 1;
  let idx = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * stride + c;
      const b = a + stride;
      indices[idx++] = a;
      indices[idx++] = a + 1;
      indices[idx++] = b;
      indices[idx++] = a + 1;
      indices[idx++] = b + 1;
      indices[idx++] = b;
    }
  }
  return meshFromInterleaved(verts, indices);
}

/** Executed by RuntimePackProducer after admission; no mesh variant is prebuilt. */
export function build({ values }) {
  const { height, radius, sides } = values;
  const profile = [
    [0, 0],
    [0.55, 0],
    [0.65, 0.08],
    [1, 0.35],
    [0.9, 0.58],
    [0.4, 0.82],
    [0.42, 0.96],
    [0.55, 1],
    [0.47, 1],
    [0.34, 0.95],
    [0.32, 0.82],
    [0.82, 0.58],
    [0.9, 0.35],
    [0.55, 0.12],
    [0, 0.12],
  ];
  const material = AssetGuid.parse(values.material);
  if (!material.ok) return material;
  const mesh = latheProfile(
    profile.map(([x, y]) => [x * radius, y * height]),
    sides,
  ).unwrap();
  return {
    ok: true,
    value: {
      vase: {
        ...mesh,
        materialSlots: [
          { slotName: 'surface', sourceKey: 'game-3d:vase', defaultMaterial: material.value },
        ],
      },
    },
  };
}
