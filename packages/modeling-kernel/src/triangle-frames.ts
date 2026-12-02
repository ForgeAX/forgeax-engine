/** Area-weighted (smooth across shared indices) unit normals; [0, 0, 1] where none exists. */
export function areaWeightedNormals(
  positions: Float32Array,
  triangles: Uint16Array | Uint32Array,
  /** Set to 1 for each vertex some triangle with area gives a normal. */
  surfaced?: Uint8Array,
): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let k = 0; k + 2 < triangles.length; k += 3) {
    const a = (triangles[k] ?? 0) * 3;
    const b = (triangles[k + 1] ?? 0) * 3;
    const c = (triangles[k + 2] ?? 0) * 3;
    const ax = positions[a] ?? 0;
    const ay = positions[a + 1] ?? 0;
    const az = positions[a + 2] ?? 0;
    const e1x = (positions[b] ?? 0) - ax;
    const e1y = (positions[b + 1] ?? 0) - ay;
    const e1z = (positions[b + 2] ?? 0) - az;
    const e2x = (positions[c] ?? 0) - ax;
    const e2y = (positions[c + 1] ?? 0) - ay;
    const e2z = (positions[c + 2] ?? 0) - az;
    // The unnormalized cross product weights each face by twice its area.
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    addVec3(normals, a, nx, ny, nz);
    addVec3(normals, b, nx, ny, nz);
    addVec3(normals, c, nx, ny, nz);
  }
  for (let offset = 0; offset < normals.length; offset += 3) {
    if (!normalizeFrameNormal(normals, offset)) normals.set(Z_AXIS, offset);
    else if (surfaced !== undefined) surfaced[offset / 3] = 1;
  }
  return normals;
}

const Z_AXIS = [0, 0, 1] as const;

function addVec3(values: Float32Array, offset: number, x: number, y: number, z: number): void {
  values[offset] = (values[offset] ?? 0) + x;
  values[offset + 1] = (values[offset + 1] ?? 0) + y;
  values[offset + 2] = (values[offset + 2] ?? 0) + z;
}

export function normalizeFrameNormal(values: Float32Array, offset: number): boolean {
  const x = values[offset] ?? 0;
  const y = values[offset + 1] ?? 0;
  const z = values[offset + 2] ?? 0;
  const length = Math.hypot(x, y, z);
  if (!(length > 1e-12) || !Number.isFinite(length)) return false;
  values[offset] = x / length;
  values[offset + 1] = y / length;
  values[offset + 2] = z / length;
  return true;
}

function accumulateCorner(
  accumT: Float32Array,
  accumSign: Float32Array,
  vertex: number,
  tx: number,
  ty: number,
  tz: number,
  signedWeight: number,
): void {
  accumT[vertex * 3] = (accumT[vertex * 3] ?? 0) + tx;
  accumT[vertex * 3 + 1] = (accumT[vertex * 3 + 1] ?? 0) + ty;
  accumT[vertex * 3 + 2] = (accumT[vertex * 3 + 2] ?? 0) + tz;
  accumSign[vertex] = (accumSign[vertex] ?? 0) + signedWeight;
}

/** Sum area-weighted UV tangents and signed weights into caller-owned vertex buffers. */
export function accumulateTriangleTangents(
  positions: Float32Array,
  uvs: Float32Array,
  indices: Uint16Array | Uint32Array | undefined,
  accumT: Float32Array,
  accumSign: Float32Array,
): number {
  let valid = 0;
  const count = indices === undefined ? positions.length / 3 : indices.length;
  for (let k = 0; k + 2 < count; k += 3) {
    const i0 = indices === undefined ? k : (indices[k] as number);
    const i1 = indices === undefined ? k + 1 : (indices[k + 1] as number);
    const i2 = indices === undefined ? k + 2 : (indices[k + 2] as number);
    const p0x = positions[i0 * 3] as number;
    const p0y = positions[i0 * 3 + 1] as number;
    const p0z = positions[i0 * 3 + 2] as number;
    const dp1x = (positions[i1 * 3] as number) - p0x;
    const dp1y = (positions[i1 * 3 + 1] as number) - p0y;
    const dp1z = (positions[i1 * 3 + 2] as number) - p0z;
    const dp2x = (positions[i2 * 3] as number) - p0x;
    const dp2y = (positions[i2 * 3 + 1] as number) - p0y;
    const dp2z = (positions[i2 * 3 + 2] as number) - p0z;
    const du1 = (uvs[i1 * 2] as number) - (uvs[i0 * 2] as number);
    const dv1 = (uvs[i1 * 2 + 1] as number) - (uvs[i0 * 2 + 1] as number);
    const du2 = (uvs[i2 * 2] as number) - (uvs[i0 * 2] as number);
    const dv2 = (uvs[i2 * 2 + 1] as number) - (uvs[i0 * 2 + 1] as number);
    const det = du1 * dv2 - du2 * dv1;
    if (Math.abs(det) < 1e-8) continue;
    const cx = dp1y * dp2z - dp1z * dp2y;
    const cy = dp1z * dp2x - dp1x * dp2z;
    const cz = dp1x * dp2y - dp1y * dp2x;
    const area = 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz);
    if (area < 1e-8) continue;
    valid++;
    const inv = 1 / det;
    const tx = inv * (dv2 * dp1x - dv1 * dp2x) * area;
    const ty = inv * (dv2 * dp1y - dv1 * dp2y) * area;
    const tz = inv * (dv2 * dp1z - dv1 * dp2z) * area;
    const sw = area * (det >= 0 ? 1 : -1);
    accumulateCorner(accumT, accumSign, i0, tx, ty, tz, sw);
    accumulateCorner(accumT, accumSign, i1, tx, ty, tz, sw);
    accumulateCorner(accumT, accumSign, i2, tx, ty, tz, sw);
  }
  return valid;
}
