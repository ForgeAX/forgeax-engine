import type { ClothAsset, FleshAsset } from '@forgeax/engine-types';

/** Floats per display vertex: position(3) + normal(3) + uv(2) + tangent(4). */
const DEFORMED_VERTEX_FLOATS = 12;
const BINDING_FLOATS = 10;
const MAX_CLOTH_INFLUENCES = 5;

/**
 * Retained evaluator that rebuilds a display mesh from a cloth or flesh control pose.
 *
 * `vertices` is owned by the evaluator and rewritten in place by `evaluate`, so a consumer
 * can upload the same array every time the pose changes without allocating.
 */
export interface DeformationEvaluator {
  readonly kind: 'cloth' | 'flesh';
  readonly vertexCount: number;
  readonly nodeCount: number;
  /** Interleaved display vertices in the current pose. */
  readonly vertices: Float32Array;
  /** `[minX, minY, minZ, maxX, maxY, maxZ]` of the current display positions. */
  readonly bounds: Float32Array;
  /**
   * Rebuild positions, normals and tangents from mesh-local control positions.
   * Returns false and leaves `vertices` unchanged when the pose is incomplete or non-finite.
   */
  evaluate(positions: ArrayLike<number>): boolean;
}

function computeControlNormals(
  p: ArrayLike<number>,
  cellIds: Uint32Array,
  normals: Float32Array,
  first: Float32Array,
): boolean {
  normals.fill(0);
  first.fill(0);
  let mx = 0;
  let my = 0;
  let mz = 0;
  let haveMeshNormal = false;
  for (let t = 0; t < cellIds.length; t += 3) {
    const a = (cellIds[t] as number) * 3;
    const b = (cellIds[t + 1] as number) * 3;
    const c = (cellIds[t + 2] as number) * 3;
    const ux = (p[b] as number) - (p[a] as number);
    const uy = (p[b + 1] as number) - (p[a + 1] as number);
    const uz = (p[b + 2] as number) - (p[a + 2] as number);
    const vx = (p[c] as number) - (p[a] as number);
    const vy = (p[c + 1] as number) - (p[a + 1] as number);
    const vz = (p[c + 2] as number) - (p[a + 2] as number);
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const area = Math.hypot(nx, ny, nz);
    if (!(area > 1e-10)) continue;
    if (!haveMeshNormal) {
      mx = nx / area;
      my = ny / area;
      mz = nz / area;
      haveMeshNormal = true;
    }
    for (let k = 0; k < 3; k++) {
      const id = (cellIds[t + k] as number) * 3;
      normals[id] = (normals[id] as number) + nx;
      normals[id + 1] = (normals[id + 1] as number) + ny;
      normals[id + 2] = (normals[id + 2] as number) + nz;
      if (first[id] === 0 && first[id + 1] === 0 && first[id + 2] === 0) {
        first[id] = nx / area;
        first[id + 1] = ny / area;
        first[id + 2] = nz / area;
      }
    }
  }
  if (!haveMeshNormal) return false;
  for (let i = 0; i < normals.length; i += 3) {
    let x = normals[i] as number;
    let y = normals[i + 1] as number;
    let z = normals[i + 2] as number;
    let length = Math.hypot(x, y, z);
    if (!(length > 1e-10)) {
      x = first[i] as number;
      y = first[i + 1] as number;
      z = first[i + 2] as number;
      length = Math.hypot(x, y, z);
      if (!(length > 1e-10)) {
        x = mx;
        y = my;
        z = mz;
        length = 1;
      }
    }
    normals[i] = x / length;
    normals[i + 1] = y / length;
    normals[i + 2] = z / length;
  }
  return true;
}

function writeVertexFrame(
  scratch: Float32Array,
  rest: Float32Array,
  out: number,
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  tx: number,
  ty: number,
  tz: number,
): void {
  scratch[out] = px;
  scratch[out + 1] = py;
  scratch[out + 2] = pz;
  let ox = rest[out + 3] as number;
  let oy = rest[out + 4] as number;
  let oz = rest[out + 5] as number;
  let sx = rest[out + 8] as number;
  let sy = rest[out + 9] as number;
  let sz = rest[out + 10] as number;
  const nn = nx * nx + ny * ny + nz * nz;
  if (nn > 1e-12) {
    const inv = 1 / Math.sqrt(nn);
    ox = nx * inv;
    oy = ny * inv;
    oz = nz * inv;
    const along = ox * tx + oy * ty + oz * tz;
    const qx = tx - ox * along;
    const qy = ty - oy * along;
    const qz = tz - oz * along;
    const qq = qx * qx + qy * qy + qz * qz;
    if (qq > 1e-12) {
      const qi = 1 / Math.sqrt(qq);
      sx = qx * qi;
      sy = qy * qi;
      sz = qz * qi;
    }
  }
  scratch[out + 3] = ox;
  scratch[out + 4] = oy;
  scratch[out + 5] = oz;
  scratch[out + 8] = sx;
  scratch[out + 9] = sy;
  scratch[out + 10] = sz;
}

function evaluateClothSingle(
  p: ArrayLike<number>,
  cellIds: Uint32Array,
  bindings: Float32Array,
  vertexCount: number,
  normals: Float32Array,
  rest: Float32Array,
  scratch: Float32Array,
): void {
  for (let v = 0; v < vertexCount; v++) {
    const row = v * BINDING_FLOATS;
    const out = v * DEFORMED_VERTEX_FLOATS;
    const cell = (bindings[row] as number) * 3;
    const a = (cellIds[cell] as number) * 3;
    const b = (cellIds[cell + 1] as number) * 3;
    const c = (cellIds[cell + 2] as number) * 3;
    // Evaluate position on the extruded shell and transform normal/tangent by the
    // local Jacobian [e1, e2, nBar] at (wb, wc, lift) to avoid 1m cross-term distortion.
    const wb = bindings[row + 1] as number;
    const wc = bindings[row + 2] as number;
    const lift = bindings[row + 3] as number;
    const wa = 1 - wb - wc;
    const ax = p[a] as number;
    const ay = p[a + 1] as number;
    const az = p[a + 2] as number;
    const bx = p[b] as number;
    const by = p[b + 1] as number;
    const bz = p[b + 2] as number;
    const cx = p[c] as number;
    const cy = p[c + 1] as number;
    const cz = p[c + 2] as number;
    const nax = normals[a] as number;
    const nay = normals[a + 1] as number;
    const naz = normals[a + 2] as number;
    const nbx = normals[b] as number;
    const nby = normals[b + 1] as number;
    const nbz = normals[b + 2] as number;
    const ncx = normals[c] as number;
    const ncy = normals[c + 1] as number;
    const ncz = normals[c + 2] as number;
    const mbarX = wa * nax + wb * nbx + wc * ncx;
    const mbarY = wa * nay + wb * nby + wc * ncy;
    const mbarZ = wa * naz + wb * nbz + wc * ncz;
    const px = wa * ax + wb * bx + wc * cx + lift * mbarX;
    const py = wa * ay + wb * by + wc * cy + lift * mbarY;
    const pz = wa * az + wb * bz + wc * cz + lift * mbarZ;
    const e1x = bx - ax + lift * (nbx - nax);
    const e1y = by - ay + lift * (nby - nay);
    const e1z = bz - az + lift * (nbz - naz);
    const e2x = cx - ax + lift * (ncx - nax);
    const e2y = cy - ay + lift * (ncy - nay);
    const e2z = cz - az + lift * (ncz - naz);
    const dnb = (bindings[row + 4] as number) - wb;
    const dnc = (bindings[row + 5] as number) - wc;
    const dnd = (bindings[row + 6] as number) - lift;
    const nx = dnb * e1x + dnc * e2x + dnd * mbarX;
    const ny = dnb * e1y + dnc * e2y + dnd * mbarY;
    const nz = dnb * e1z + dnc * e2z + dnd * mbarZ;
    const dtb = (bindings[row + 7] as number) - wb;
    const dtc = (bindings[row + 8] as number) - wc;
    const dtd = (bindings[row + 9] as number) - lift;
    const tx = dtb * e1x + dtc * e2x + dtd * mbarX;
    const ty = dtb * e1y + dtc * e2y + dtd * mbarY;
    const tz = dtb * e1z + dtc * e2z + dtd * mbarZ;
    writeVertexFrame(scratch, rest, out, px, py, pz, nx, ny, nz, tx, ty, tz);
  }
}

function evaluateClothMulti(
  p: ArrayLike<number>,
  cellIds: Uint32Array,
  bindings: Float32Array,
  weights: Float32Array,
  influences: number,
  vertexCount: number,
  normals: Float32Array,
  rest: Float32Array,
  scratch: Float32Array,
): void {
  for (let v = 0; v < vertexCount; v++) {
    const baseInfl = v * influences;
    let px = 0;
    let py = 0;
    let pz = 0;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let tx = 0;
    let ty = 0;
    let tz = 0;
    for (let j = 0; j < influences; j++) {
      const w = weights[baseInfl + j] as number;
      if (!(w > 0)) continue;
      const row = (baseInfl + j) * BINDING_FLOATS;
      const cell = (bindings[row] as number) * 3;
      const a = (cellIds[cell] as number) * 3;
      const b = (cellIds[cell + 1] as number) * 3;
      const c = (cellIds[cell + 2] as number) * 3;
      const wb = bindings[row + 1] as number;
      const wc = bindings[row + 2] as number;
      const lift = bindings[row + 3] as number;
      const wa = 1 - wb - wc;
      const ax = p[a] as number;
      const ay = p[a + 1] as number;
      const az = p[a + 2] as number;
      const bx = p[b] as number;
      const by = p[b + 1] as number;
      const bz = p[b + 2] as number;
      const cx = p[c] as number;
      const cy = p[c + 1] as number;
      const cz = p[c + 2] as number;
      const nax = normals[a] as number;
      const nay = normals[a + 1] as number;
      const naz = normals[a + 2] as number;
      const nbx = normals[b] as number;
      const nby = normals[b + 1] as number;
      const nbz = normals[b + 2] as number;
      const ncx = normals[c] as number;
      const ncy = normals[c + 1] as number;
      const ncz = normals[c + 2] as number;
      const mbarX = wa * nax + wb * nbx + wc * ncx;
      const mbarY = wa * nay + wb * nby + wc * ncy;
      const mbarZ = wa * naz + wb * nbz + wc * ncz;
      px += w * (wa * ax + wb * bx + wc * cx + lift * mbarX);
      py += w * (wa * ay + wb * by + wc * cy + lift * mbarY);
      pz += w * (wa * az + wb * bz + wc * cz + lift * mbarZ);
      const e1x = bx - ax + lift * (nbx - nax);
      const e1y = by - ay + lift * (nby - nay);
      const e1z = bz - az + lift * (nbz - naz);
      const e2x = cx - ax + lift * (ncx - nax);
      const e2y = cy - ay + lift * (ncy - nay);
      const e2z = cz - az + lift * (ncz - naz);
      const dnb = (bindings[row + 4] as number) - wb;
      const dnc = (bindings[row + 5] as number) - wc;
      const dnd = (bindings[row + 6] as number) - lift;
      const jnx = dnb * e1x + dnc * e2x + dnd * mbarX;
      const jny = dnb * e1y + dnc * e2y + dnd * mbarY;
      const jnz = dnb * e1z + dnc * e2z + dnd * mbarZ;
      const jnn = jnx * jnx + jny * jny + jnz * jnz;
      if (jnn > 1e-12) {
        const inv = w / Math.sqrt(jnn);
        nx += jnx * inv;
        ny += jny * inv;
        nz += jnz * inv;
      }
      const dtb = (bindings[row + 7] as number) - wb;
      const dtc = (bindings[row + 8] as number) - wc;
      const dtd = (bindings[row + 9] as number) - lift;
      const jtx = dtb * e1x + dtc * e2x + dtd * mbarX;
      const jty = dtb * e1y + dtc * e2y + dtd * mbarY;
      const jtz = dtb * e1z + dtc * e2z + dtd * mbarZ;
      const jtt = jtx * jtx + jty * jty + jtz * jtz;
      if (jtt > 1e-12) {
        const inv = w / Math.sqrt(jtt);
        tx += jtx * inv;
        ty += jty * inv;
        tz += jtz * inv;
      }
    }
    writeVertexFrame(scratch, rest, v * DEFORMED_VERTEX_FLOATS, px, py, pz, nx, ny, nz, tx, ty, tz);
  }
}

function validateClothWeights(
  asset: ClothAsset | FleshAsset,
  influences: number,
  totalRows: number,
): Float32Array | null | undefined {
  if (influences <= 1) return undefined;
  const rawWeights = asset.kind === 'cloth' ? asset.bindingWeights : undefined;
  if (!rawWeights || rawWeights.length !== totalRows) return null;
  const weights = Float32Array.from(rawWeights);
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i] as number;
    if (!Number.isFinite(w) || w < 0) return null;
  }
  return weights;
}

function validateCellReferences(
  bindings: Float32Array,
  cellIds: Uint32Array,
  totalRows: number,
  cellCount: number,
  nodeCount: number,
): boolean {
  for (let r = 0; r < totalRows; r++) {
    const cell = bindings[r * BINDING_FLOATS] ?? -1;
    if (!Number.isInteger(cell) || cell < 0 || cell >= cellCount) return false;
  }
  for (let i = 0; i < cellIds.length; i++) {
    if ((cellIds[i] ?? nodeCount) >= nodeCount) return false;
  }
  return true;
}

function validateBindings(
  asset: ClothAsset | FleshAsset,
  restVertices: ArrayLike<number>,
):
  | {
      readonly influences: number;
      readonly vertexCount: number;
      readonly nodeCount: number;
      readonly bindings: Float32Array;
      readonly bindingWeights: Float32Array | undefined;
      readonly cellIds: Uint32Array;
    }
  | undefined {
  const influences = asset.kind === 'cloth' ? (asset.influencesPerVertex ?? 1) : 1;
  if (!Number.isInteger(influences) || influences < 1 || influences > MAX_CLOTH_INFLUENCES)
    return undefined;
  const totalRows = asset.bindings.length / BINDING_FLOATS;
  const vertexCount = totalRows / influences;
  const cellSize = asset.kind === 'cloth' ? 3 : 4;
  const cells = asset.kind === 'cloth' ? asset.triangles : asset.tetrahedra;
  const nodeCount = asset.rest.length / 3;
  if (
    !Number.isInteger(vertexCount) ||
    vertexCount <= 0 ||
    restVertices.length !== vertexCount * DEFORMED_VERTEX_FLOATS ||
    !Number.isInteger(nodeCount) ||
    cells.length % cellSize !== 0
  )
    return undefined;
  const bindingWeights = validateClothWeights(asset, influences, totalRows);
  if (bindingWeights === null) return undefined;
  const bindings = Float32Array.from(asset.bindings);
  const cellIds = Uint32Array.from(cells);
  if (!validateCellReferences(bindings, cellIds, totalRows, cells.length / cellSize, nodeCount))
    return undefined;
  return { influences, vertexCount, nodeCount, bindings, bindingWeights, cellIds };
}

/**
 * Create an evaluator for `asset` over `restVertices`, the display mesh in the
 * 12-float interleaved layout. Returns undefined when the vertex data does not match the
 * binding table.
 */
export function createDeformationEvaluator(
  asset: ClothAsset | FleshAsset,
  restVertices: ArrayLike<number>,
): DeformationEvaluator | undefined {
  const checked = validateBindings(asset, restVertices);
  if (!checked) return undefined;
  const { influences, vertexCount, nodeCount, bindings, bindingWeights, cellIds } = checked;

  const rest = Float32Array.from(restVertices);
  const vertices = Float32Array.from(restVertices);
  const bounds = new Float32Array(6);
  const nodeNormals = asset.kind === 'cloth' ? new Float32Array(nodeCount * 3) : undefined;
  const incident = asset.kind === 'cloth' ? new Float32Array(nodeCount * 3) : undefined;
  const scratch = new Float32Array(vertexCount * DEFORMED_VERTEX_FLOATS);

  const evaluateCloth = (p: ArrayLike<number>): boolean => {
    const normals = nodeNormals as Float32Array;
    if (!computeControlNormals(p, cellIds, normals, incident as Float32Array)) return false;
    if (influences > 1 && bindingWeights) {
      evaluateClothMulti(
        p,
        cellIds,
        bindings,
        bindingWeights,
        influences,
        vertexCount,
        normals,
        rest,
        scratch,
      );
    } else {
      evaluateClothSingle(p, cellIds, bindings, vertexCount, normals, rest, scratch);
    }
    return true;
  };

  const evaluateFlesh = (p: ArrayLike<number>): boolean => {
    for (let v = 0; v < vertexCount; v++) {
      const row = v * BINDING_FLOATS;
      const out = v * DEFORMED_VERTEX_FLOATS;
      const cell = (bindings[row] as number) * 4;
      const o = (cellIds[cell] as number) * 3;
      const i1 = (cellIds[cell + 1] as number) * 3;
      const i2 = (cellIds[cell + 2] as number) * 3;
      const i3 = (cellIds[cell + 3] as number) * 3;
      const ox = p[o] as number;
      const oy = p[o + 1] as number;
      const oz = p[o + 2] as number;
      const ax = (p[i1] as number) - ox;
      const ay = (p[i1 + 1] as number) - oy;
      const az = (p[i1 + 2] as number) - oz;
      const bx = (p[i2] as number) - ox;
      const by = (p[i2 + 1] as number) - oy;
      const bz = (p[i2 + 2] as number) - oz;
      const cx = (p[i3] as number) - ox;
      const cy = (p[i3 + 1] as number) - oy;
      const cz = (p[i3 + 2] as number) - oz;
      const p0 = bindings[row + 1] as number;
      const p1 = bindings[row + 2] as number;
      const p2 = bindings[row + 3] as number;
      scratch[out] = ox + ax * p0 + bx * p1 + cx * p2;
      scratch[out + 1] = oy + ay * p0 + by * p1 + cy * p2;
      scratch[out + 2] = oz + az * p0 + bz * p1 + cz * p2;
      const t0 = bindings[row + 4] as number;
      const t1 = bindings[row + 5] as number;
      const t2 = bindings[row + 6] as number;
      const tx = ax * t0 + bx * t1 + cx * t2;
      const ty = ay * t0 + by * t1 + cy * t2;
      const tz = az * t0 + bz * t1 + cz * t2;
      const s0 = bindings[row + 7] as number;
      const s1 = bindings[row + 8] as number;
      const s2 = bindings[row + 9] as number;
      const ux = ax * s0 + bx * s1 + cx * s2;
      const uy = ay * s0 + by * s1 + cy * s2;
      const uz = az * s0 + bz * s1 + cz * s2;
      const h = rest[out + 11] as number;
      const nx = h * (ty * uz - tz * uy);
      const ny = h * (tz * ux - tx * uz);
      const nz = h * (tx * uy - ty * ux);
      const nn = nx * nx + ny * ny + nz * nz;
      const tt = tx * tx + ty * ty + tz * tz;
      if (nn > 1e-12 && tt > 1e-12) {
        const ni = 1 / Math.sqrt(nn);
        const ti = 1 / Math.sqrt(tt);
        scratch[out + 3] = nx * ni;
        scratch[out + 4] = ny * ni;
        scratch[out + 5] = nz * ni;
        scratch[out + 8] = tx * ti;
        scratch[out + 9] = ty * ti;
        scratch[out + 10] = tz * ti;
      } else {
        scratch[out + 3] = rest[out + 3] as number;
        scratch[out + 4] = rest[out + 4] as number;
        scratch[out + 5] = rest[out + 5] as number;
        scratch[out + 8] = rest[out + 8] as number;
        scratch[out + 9] = rest[out + 9] as number;
        scratch[out + 10] = rest[out + 10] as number;
      }
    }
    return true;
  };

  const run = asset.kind === 'cloth' ? evaluateCloth : evaluateFlesh;
  const publish = (): void => {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let out = 0; out < vertices.length; out += DEFORMED_VERTEX_FLOATS) {
      const x = scratch[out] as number;
      const y = scratch[out + 1] as number;
      const z = scratch[out + 2] as number;
      vertices[out] = x;
      vertices[out + 1] = y;
      vertices[out + 2] = z;
      vertices[out + 3] = scratch[out + 3] as number;
      vertices[out + 4] = scratch[out + 4] as number;
      vertices[out + 5] = scratch[out + 5] as number;
      vertices[out + 8] = scratch[out + 8] as number;
      vertices[out + 9] = scratch[out + 9] as number;
      vertices[out + 10] = scratch[out + 10] as number;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    bounds[0] = minX;
    bounds[1] = minY;
    bounds[2] = minZ;
    bounds[3] = maxX;
    bounds[4] = maxY;
    bounds[5] = maxZ;
  };

  const evaluator: DeformationEvaluator = {
    kind: asset.kind,
    vertexCount,
    nodeCount,
    vertices,
    bounds,
    evaluate(positions) {
      if (positions.length !== nodeCount * 3) return false;
      for (let i = 0; i < positions.length; i++)
        if (!Number.isFinite(positions[i] as number)) return false;
      if (!run(positions)) return false;
      for (let out = 0; out < scratch.length; out += DEFORMED_VERTEX_FLOATS)
        if (
          !Number.isFinite(scratch[out] as number) ||
          !Number.isFinite(scratch[out + 1] as number) ||
          !Number.isFinite(scratch[out + 2] as number)
        )
          return false;
      publish();
      return true;
    },
  };
  // Start in the rest pose so bounds are valid before the first published pose.
  if (!evaluator.evaluate(asset.rest)) return undefined;
  return evaluator;
}
