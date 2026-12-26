import { buildArmMesh } from '../assets/geometry/hand-mesh.ts';

function report(label: string, mesh) {
  const pos = mesh.attributes.position;
  const nor = mesh.attributes.normal;
  const idx = mesh.indices;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    minX = Math.min(minX, pos[i]); maxX = Math.max(maxX, pos[i]);
    minY = Math.min(minY, pos[i + 1]); maxY = Math.max(maxY, pos[i + 1]);
    minZ = Math.min(minZ, pos[i + 2]); maxZ = Math.max(maxZ, pos[i + 2]);
  }
  let agree = 0, disagree = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const p0 = [pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2]];
    const p1 = [pos[b * 3], pos[b * 3 + 1], pos[b * 3 + 2]];
    const p2 = [pos[c * 3], pos[c * 3 + 1], pos[c * 3 + 2]];
    const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    const vn = [nor[a * 3], nor[a * 3 + 1], nor[a * 3 + 2]];
    const dot = n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2];
    if (dot >= 0) agree++; else disagree++;
  }
  console.log(label, {
    verts: pos.length / 3,
    tris: idx.length / 3,
    bounds: {
      x: [+minX.toFixed(4), +maxX.toFixed(4)],
      y: [+minY.toFixed(4), +maxY.toFixed(4)],
      z: [+minZ.toFixed(4), +maxZ.toFixed(4)],
    },
    windingAgree: agree,
    windingDisagree: disagree,
  });
}

report('right', buildArmMesh({ curl: 0.55, gripRod: true }));
report('left ', buildArmMesh({ curl: 0.42, mirror: true }));
