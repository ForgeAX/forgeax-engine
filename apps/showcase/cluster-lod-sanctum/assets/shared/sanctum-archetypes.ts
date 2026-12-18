// High-density procedural watertight 2-manifold architectural and geological archetypes
// for the Ancient Canyon Sanctum GPU-Driven Cluster LOD & Visibility Buffer showcase.

export type SanctumArchetypeId =
  | 'canyon-cliff-wall'
  | 'ribbed-temple-arch'
  | 'fluted-monolith-column'
  | 'guardian-relic-monolith'
  | 'terraced-canyon-floor'
  | 'eroded-rock-spire';

export type SanctumMaterialId =
  | 'canyon-sandstone'
  | 'temple-limestone'
  | 'volcanic-basalt'
  | 'weathered-bronze';

export interface SanctumMeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
}

export interface SanctumArchetypeBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly center: readonly [number, number, number];
  readonly radius: number;
}

export interface SanctumArchetypeSpec {
  readonly id: SanctumArchetypeId;
  readonly label: string;
  readonly defaultMaterial: SanctumMaterialId;
  readonly targetTriangles: number;
  readonly nominalBounds: SanctumArchetypeBounds;
  readonly buildMesh: () => SanctumMeshData;
}

export const SANCTUM_ARCHETYPE_IDS: readonly SanctumArchetypeId[] = [
  'canyon-cliff-wall',
  'ribbed-temple-arch',
  'fluted-monolith-column',
  'guardian-relic-monolith',
  'terraced-canyon-floor',
  'eroded-rock-spire',
] as const;

export const SANCTUM_MATERIAL_IDS: readonly SanctumMaterialId[] = [
  'canyon-sandstone',
  'temple-limestone',
  'volcanic-basalt',
  'weathered-bronze',
] as const;

const TWO_PI = Math.PI * 2;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function hash3i(ix: number, iy: number, iz: number): number {
  let h = Math.imul(ix, 0x9e3779b1) ^ Math.imul(iy, 0x85ebca6b) ^ Math.imul(iz, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 0xffffffff;
}

function valueNoise3(x: number, y: number, z: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);

  const n000 = hash3i(ix, iy, iz);
  const n100 = hash3i(ix + 1, iy, iz);
  const n010 = hash3i(ix, iy + 1, iz);
  const n110 = hash3i(ix + 1, iy + 1, iz);
  const n001 = hash3i(ix, iy, iz + 1);
  const n101 = hash3i(ix + 1, iy, iz + 1);
  const n011 = hash3i(ix, iy + 1, iz + 1);
  const n111 = hash3i(ix + 1, iy + 1, iz + 1);

  const nx00 = lerp(n000, n100, ux);
  const nx10 = lerp(n010, n110, ux);
  const nx01 = lerp(n001, n101, ux);
  const nx11 = lerp(n011, n111, ux);
  const nxy0 = lerp(nx00, nx10, uy);
  const nxy1 = lerp(nx01, nx11, uy);
  return lerp(nxy0, nxy1, uz) * 2 - 1;
}

function fbm3(x: number, y: number, z: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise3(x * freq, y * freq, z * freq);
    norm += amp;
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum / norm;
}

function ridged3(x: number, y: number, z: number, octaves: number): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise3(x * freq, y * freq, z * freq));
    sum += amp * (n * n);
    norm += amp;
    freq *= 2.07;
    amp *= 0.52;
  }
  return (sum / norm) * 2 - 1;
}

interface BoxSurfaceSample {
  readonly iu: number;
  readonly iv: number;
  readonly iw: number;
  readonly u: number;
  readonly v: number;
  readonly w: number;
}

type SculptPointFn = (s: BoxSurfaceSample, out: [number, number, number]) => void;

function buildBoxBoundaryTable(nu: number, nv: number, nw: number) {
  const strideU = 1;
  const strideV = nu + 1;
  const strideW = (nu + 1) * (nv + 1);
  const totalGrid = (nu + 1) * (nv + 1) * (nw + 1);
  const gridToVert = new Int32Array(totalGrid).fill(-1);
  const samples: BoxSurfaceSample[] = [];

  for (let iw = 0; iw <= nw; iw++) {
    const onW = iw === 0 || iw === nw;
    for (let iv = 0; iv <= nv; iv++) {
      const onV = iv === 0 || iv === nv;
      for (let iu = 0; iu <= nu; iu++) {
        if (!onW && !onV && iu !== 0 && iu !== nu) continue;
        const idx = iu * strideU + iv * strideV + iw * strideW;
        gridToVert[idx] = samples.length;
        samples.push({
          iu,
          iv,
          iw,
          u: (iu / nu) * 2 - 1,
          v: iv / nv,
          w: (iw / nw) * 2 - 1,
        });
      }
    }
  }

  const vertAt = (iu: number, iv: number, iw: number): number =>
    gridToVert[iu * strideU + iv * strideV + iw * strideW] as number;

  const triCount = 4 * (nu * nv + nw * nv + nu * nw);
  const indices = new Uint32Array(triCount * 3);
  let cursor = 0;
  const pushQuad = (a: number, b: number, c: number, d: number) => {
    indices[cursor++] = a;
    indices[cursor++] = b;
    indices[cursor++] = c;
    indices[cursor++] = a;
    indices[cursor++] = c;
    indices[cursor++] = d;
  };

  emitBoxFaces(nu, nv, nw, vertAt, pushQuad);
  return { samples, indices };
}

function emitBoxFaces(
  nu: number,
  nv: number,
  nw: number,
  vertAt: (iu: number, iv: number, iw: number) => number,
  pushQuad: (a: number, b: number, c: number, d: number) => void,
): void {
  for (let iv = 0; iv < nv; iv++) {
    for (let iu = 0; iu < nu; iu++) {
      pushQuad(
        vertAt(iu, iv, nw),
        vertAt(iu + 1, iv, nw),
        vertAt(iu + 1, iv + 1, nw),
        vertAt(iu, iv + 1, nw),
      );
      pushQuad(
        vertAt(iu + 1, iv, 0),
        vertAt(iu, iv, 0),
        vertAt(iu, iv + 1, 0),
        vertAt(iu + 1, iv + 1, 0),
      );
    }
  }
  for (let iv = 0; iv < nv; iv++) {
    for (let iw = 0; iw < nw; iw++) {
      pushQuad(
        vertAt(nu, iv, iw + 1),
        vertAt(nu, iv, iw),
        vertAt(nu, iv + 1, iw),
        vertAt(nu, iv + 1, iw + 1),
      );
      pushQuad(
        vertAt(0, iv, iw),
        vertAt(0, iv, iw + 1),
        vertAt(0, iv + 1, iw + 1),
        vertAt(0, iv + 1, iw),
      );
    }
  }
  for (let iw = 0; iw < nw; iw++) {
    for (let iu = 0; iu < nu; iu++) {
      pushQuad(
        vertAt(iu, nv, iw + 1),
        vertAt(iu + 1, nv, iw + 1),
        vertAt(iu + 1, nv, iw),
        vertAt(iu, nv, iw),
      );
      pushQuad(
        vertAt(iu, 0, iw),
        vertAt(iu + 1, 0, iw),
        vertAt(iu + 1, 0, iw + 1),
        vertAt(iu, 0, iw + 1),
      );
    }
  }
}

function computeSmoothOutwardNormals(
  positions: Float32Array,
  indices: Uint32Array,
): Float32Array {
  const vertexCount = positions.length / 3;
  const normals = new Float32Array(positions.length);

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = (indices[i] as number) * 3;
    const i1 = (indices[i + 1] as number) * 3;
    const i2 = (indices[i + 2] as number) * 3;
    const e1x = (positions[i1] as number) - (positions[i0] as number);
    const e1y = (positions[i1 + 1] as number) - (positions[i0 + 1] as number);
    const e1z = (positions[i1 + 2] as number) - (positions[i0 + 2] as number);
    const e2x = (positions[i2] as number) - (positions[i0] as number);
    const e2y = (positions[i2 + 1] as number) - (positions[i0 + 1] as number);
    const e2z = (positions[i2 + 2] as number) - (positions[i0 + 2] as number);
    let fnx = e1y * e2z - e1z * e2y;
    let fny = e1z * e2x - e1x * e2z;
    let fnz = e1x * e2y - e1y * e2x;
    const fLen = Math.hypot(fnx, fny, fnz);
    if (fLen > 1e-12) {
      fnx /= fLen;
      fny /= fLen;
      fnz /= fLen;
    }

    normals[i0] = (normals[i0] as number) + fnx;
    normals[i0 + 1] = (normals[i0 + 1] as number) + fny;
    normals[i0 + 2] = (normals[i0 + 2] as number) + fnz;
    normals[i1] = (normals[i1] as number) + fnx;
    normals[i1 + 1] = (normals[i1 + 1] as number) + fny;
    normals[i1 + 2] = (normals[i1 + 2] as number) + fnz;
    normals[i2] = (normals[i2] as number) + fnx;
    normals[i2 + 1] = (normals[i2 + 1] as number) + fny;
    normals[i2 + 2] = (normals[i2 + 2] as number) + fnz;
  }

  for (let v = 0; v < vertexCount; v++) {
    const base = v * 3;
    const nx = normals[base] as number;
    const ny = normals[base + 1] as number;
    const nz = normals[base + 2] as number;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      normals[base] = nx / len;
      normals[base + 1] = ny / len;
      normals[base + 2] = nz / len;
    } else {
      normals[base] = 0;
      normals[base + 1] = 1;
      normals[base + 2] = 0;
    }
  }
  return normals;
}

function buildSculptedBoxManifold(
  nu: number,
  nv: number,
  nw: number,
  uvScale: number,
  sculpt: SculptPointFn,
): SanctumMeshData {
  const { samples, indices } = buildBoxBoundaryTable(nu, nv, nw);
  const vertexCount = samples.length;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const pt: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < vertexCount; i++) {
    sculpt(samples[i] as BoxSurfaceSample, pt);
    const x = pt[0];
    const y = pt[1];
    const z = pt[2];
    positions[i * 3] = x;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = z;
    // Smooth full-rank metric UV projection without seam discontinuities.
    uvs[i * 2] = uvScale * (x + 0.61 * z);
    uvs[i * 2 + 1] = uvScale * (y + 0.53 * x - 0.47 * z);
  }

  const normals = computeSmoothOutwardNormals(positions, indices);
  return { positions, normals, uvs, indices };
}

/**
 * Maps a square layer `(u, w) in [-1, 1]^2` onto a blend between a chamfered square
 * (`roundness = 0`) and an exact radial circle (`roundness = 1`), parameterized so
 * perimeter samples sit at uniform arc angles when `roundness > 0`.
 */
function mapCrossSectionXZ(
  u: number,
  w: number,
  roundness: number,
  radius: number,
  profileScaleFn: (theta: number) => number,
): [number, number] {
  const maxAbs = Math.max(Math.abs(u), Math.abs(w));
  if (maxAbs < 1e-7) return [0, 0];

  // Uniform perimeter angle around the 4 sides of the square [-1, 1]^2.
  const su = u / maxAbs;
  const sw = w / maxAbs;
  let perimT = 0;
  if (Math.abs(sw - 1) < 1e-6) {
    perimT = (su + 1) * 0.125;
  } else if (Math.abs(su - 1) < 1e-6) {
    perimT = 0.25 + (1 - sw) * 0.125;
  } else if (Math.abs(sw + 1) < 1e-6) {
    perimT = 0.5 + (1 - su) * 0.125;
  } else {
    perimT = 0.75 + (sw + 1) * 0.125;
  }
  const theta = perimT * TWO_PI;
  const cx = Math.sin(theta - Math.PI * 0.25);
  const cz = Math.cos(theta - Math.PI * 0.25);

  // Chamfered square point at unit radial shell.
  const cornerTrim = 1 - 0.08 * (su * su * sw * sw);
  const qx = su * cornerTrim;
  const qz = sw * cornerTrim;

  const rimWeight = smoothstep(0.35, 0.95, maxAbs);
  const effRound = roundness * rimWeight;
  const rShell = maxAbs * radius * lerp(1.0, profileScaleFn(theta), rimWeight);
  const bx = lerp(qx, cx, effRound);
  const bz = lerp(qz, cz, effRound);
  return [bx * rShell, bz * rShell];
}

// ---------------------------------------------------------------------------
// 1. canyon-cliff-wall (53,952 tris): Stratified eroded canyon cliff massif
// ---------------------------------------------------------------------------
function buildCanyonCliffWallMesh(): SanctumMeshData {
  // 4 * (130*84 + 12*84 + 130*12) = 53,952 triangles
  return buildSculptedBoxManifold(130, 84, 12, 0.11, (s, out) => {
    const halfWidth = 18.0;
    const height = 28.5;
    const baseHalfDepth = 4.8;

    const x0 = s.u * halfWidth;
    const y0 = s.v * height;

    // 13 distinct horizontal sedimentary rock strata with overhanging ledges
    const strataPhase = s.v * 13.0 + 0.35 * fbm3(x0 * 0.07, y0 * 0.04, 1.3, 3);
    const bedFrac = strataPhase - Math.floor(strataPhase);
    const stepLedge = smoothstep(0.08, 0.28, bedFrac) - 0.42 * smoothstep(0.76, 0.96, bedFrac);
    const fineLaminae = Math.sin(strataPhase * TWO_PI * 3.0) * 0.11;

    // Deep vertical tectonic joints and erosion chutes
    const faultA = Math.exp(-Math.pow((s.u + 0.38) * 5.2, 2)) * 1.15;
    const faultB = Math.exp(-Math.pow((s.u - 0.31) * 6.0, 2)) * 0.95;
    const dihedral = ridged3(x0 * 0.11 + 2.1, y0 * 0.055, s.w * 0.35, 4);

    // Flared talus apron near canyon floor (s.v < 0.22) + craggy skyline crown (s.v > 0.88)
    const talusFlare = (1 - smoothstep(0.0, 0.24, s.v)) * 1.65;
    const rimErosion =
      smoothstep(0.84, 1.0, s.v) * (0.85 * ridged3(x0 * 0.16, 4.7, s.w * 0.5, 3) + 0.35);

    const microGrain = fbm3(x0 * 0.48, y0 * 0.48, s.w * 1.9 + 5.2, 4) * 0.18;
    const reliefDepth =
      0.85 * stepLedge +
      fineLaminae +
      0.72 * dihedral -
      faultA -
      faultB +
      talusFlare +
      microGrain;

    const localHalfDepth = Math.max(2.1, baseHalfDepth + 0.55 * reliefDepth);
    const zCenterShift = 0.48 * reliefDepth * s.w * s.w;

    out[0] = x0 + 0.28 * fbm3(x0 * 0.15, y0 * 0.18, 9.1, 3);
    out[1] = y0 + rimErosion * s.v;
    out[2] = s.w * localHalfDepth + zCenterShift;
  });
}

// ---------------------------------------------------------------------------
// 2. ribbed-temple-arch (50,432 tris): Multi-ribbed temple archway & viaduct
// ---------------------------------------------------------------------------
function buildRibbedTempleArchMesh(): SanctumMeshData {
  // Spine-swept box: u = radial ring thickness [-1..1], v = depth [-1..1], w = arch spine [-1..1]
  // 4 * (28*26 + 220*26 + 28*220) = 50,432 triangles
  return buildSculptedBoxManifold(28, 26, 220, 0.14, (s, out) => {
    const spineT = (s.w + 1) * 0.5; // 0 = left pier base, 0.5 = crown, 1 = right pier base
    const depthU = s.v * 2 - 1; // [-1..1] along Z depth
    const radU = s.u; // -1 = inner soffit (intrados), +1 = outer cornice (extrados)

    const pierTopY = 9.8;
    const archRadius = 8.8;

    let cx = 0;
    let cy = 0;
    let nx = 0;
    let ny = 0;
    let inVault = 0;

    if (spineT < 0.27) {
      const t = spineT / 0.27;
      cx = -archRadius;
      cy = t * pierTopY;
      nx = -1;
      ny = 0;
    } else if (spineT <= 0.73) {
      const uVault = (spineT - 0.27) / 0.46;
      const angle = Math.PI * (1 - uVault); // pi (left) -> 0 (right)
      cx = Math.cos(angle) * archRadius;
      cy = pierTopY + Math.sin(angle) * archRadius;
      nx = Math.cos(angle);
      ny = Math.sin(angle);
      inVault = 1;
    } else {
      const t = (1 - spineT) / 0.27;
      cx = archRadius;
      cy = t * pierTopY;
      nx = 1;
      ny = 0;
    }

    // Pier plinth flare near ground (cy < 2.2m) & impost capital molding near springline
    const plinthBand = (1 - smoothstep(0.0, 2.0, cy)) * 0.62;
    const impostBand = Math.exp(-Math.pow((cy - pierTopY) * 1.45, 2)) * 0.42;

    // 5 transverse stone arch ribs + recessed soffit coffers on intrados (radU < 0)
    const ribWave = Math.cos(depthU * Math.PI * 4.0);
    const ribMask = smoothstep(0.35, 0.85, ribWave);
    const cofferSpineWave = Math.cos(spineT * TWO_PI * 18.0);
    const cofferRecess =
      inVault *
      smoothstep(-0.35, -0.95, radU) *
      (1 - ribMask) *
      smoothstep(0.1, 0.75, cofferSpineWave) *
      0.34;
    const soffitRib = smoothstep(-0.2, -0.95, radU) * ribMask * 0.26;

    // Stepped concentric archivolt moldings on front/back faces (|depthU| near 1)
    const facadeMask = smoothstep(0.72, 0.98, Math.abs(depthU));
    const archivoltStep =
      facadeMask * (0.22 * smoothstep(-0.55, -0.42, radU) + 0.2 * smoothstep(0.15, 0.3, radU));

    // Keystone projection at arch crown (spineT ~ 0.5)
    const keystone = Math.exp(-Math.pow((spineT - 0.5) * 26.0, 2)) * 0.45;

    // Ashlar stone block joints + weathered limestone erosion
    const ashlarGroove =
      (1 - smoothstep(0.0, 0.14, Math.abs(Math.sin(spineT * Math.PI * 36.0)))) * 0.06;
    const rockChip = fbm3(cx * 0.35 + 3.1, cy * 0.35, depthU * 2.2, 4) * 0.11;

    const halfThick =
      2.15 + plinthBand + impostBand + soffitRib - cofferRecess + keystone * 0.55 - ashlarGroove;
    const halfDepth = 3.55 + plinthBand * 0.75 + impostBand * 0.55 + archivoltStep + keystone * 0.35;

    let px = cx + radU * halfThick * nx;
    let py = cy + radU * halfThick * ny;

    // Sculpt extrados top into a monumental stepped horizontal temple attic entablature
    const extradosMask = smoothstep(0.25, 1.0, radU) * smoothstep(pierTopY - 1.5, pierTopY + 3.5, cy);
    const targetAtticY = pierTopY + archRadius + 2.45 + 0.28 * smoothstep(0.7, 0.95, Math.abs(depthU));
    py = lerp(py, Math.max(py, targetAtticY), extradosMask * 0.78);
    px += nx * rockChip;
    py = Math.max(0, py + (cy > 0.4 ? rockChip * 0.65 : 0));

    out[0] = px;
    out[1] = py;
    out[2] = depthU * halfDepth + rockChip * 0.5 * Math.sign(depthU || 1);
  });
}

// ---------------------------------------------------------------------------
// 3. fluted-monolith-column (38,640 tris): 24-flute temple monolith column
// ---------------------------------------------------------------------------
function buildFlutedMonolithColumnMesh(): SanctumMeshData {
  // 4 * (30*146 + 30*146 + 30*30) = 38,640 triangles; 120 perimeter stations = 5 per flute
  return buildSculptedBoxManifold(30, 146, 30, 0.18, (s, out) => {
    const height = 18.0;
    const t = s.v; // [0..1] bottom plinth to top abacus
    const y = t * height;

    // Square plinth at base (t < 0.085) & square abacus at top (t > 0.92), circular shaft between
    const roundIn = smoothstep(0.08, 0.135, t);
    const roundOut = 1 - smoothstep(0.875, 0.93, t);
    const roundness = lerp(0.14, 1.0, roundIn * roundOut);

    // Architectural radius profile: plinth -> torus/scotia -> entasis shaft -> echinus -> abacus
    const plinthR = (1 - smoothstep(0.075, 0.11, t)) * 0.62;
    const baseTorus =
      Math.exp(-Math.pow((t - 0.115) * 48.0, 2)) * 0.24 +
      Math.exp(-Math.pow((t - 0.15) * 56.0, 2)) * 0.16;
    const shaftT = clamp((t - 0.16) / 0.68, 0, 1);
    const entasisR = 1.34 - 0.22 * shaftT + 0.07 * Math.sin(shaftT * Math.PI);
    const neckRing = Math.exp(-Math.pow((t - 0.835) * 65.0, 2)) * 0.12;
    const capitalFlare = smoothstep(0.84, 0.92, t) * 0.58;
    const abacusStep = smoothstep(0.925, 0.945, t) * 0.16;

    // 7 stacked stone drum seams along the column shaft
    const shaftMask = smoothstep(0.165, 0.19, t) * (1 - smoothstep(0.8, 0.83, t));
    const drumGroove =
      shaftMask * (1 - smoothstep(0.0, 0.12, Math.abs(Math.sin(shaftT * Math.PI * 7.0)))) * 0.045;

    const baseRadius = entasisR + plinthR + baseTorus + neckRing + capitalFlare + abacusStep - drumGroove;
    const capitalMask = smoothstep(0.845, 0.89, t) * (1 - smoothstep(0.91, 0.935, t));

    const [px, pz] = mapCrossSectionXZ(s.u, s.w, roundness, baseRadius, (theta) => {
      // 24 deep concave Doric/Corinthian flutes along shaft
      const fluteWave = Math.max(0, Math.cos(theta * 24));
      const fluteDepth = shaftMask * 0.082 * Math.pow(fluteWave, 0.75);
      // 12 carved lotus/volute lobes on the capital bell
      const capitalLobe = capitalMask * 0.065 * Math.cos(theta * 12);
      // Asymmetric ancient weathering chips on column arrises
      const chipNoise = fbm3(Math.cos(theta) * 2.1, y * 0.42, Math.sin(theta) * 2.1, 4);
      const chip = shaftMask * Math.max(0, chipNoise - 0.28) * 0.16;
      return 1 - fluteDepth + capitalLobe - chip;
    });

    const grain = fbm3(px * 0.9, y * 0.55, pz * 0.9 + 3.4, 3) * 0.025;
    out[0] = px * (1 + grain);
    out[1] = y;
    out[2] = pz * (1 + grain);
  });
}

// ---------------------------------------------------------------------------
// 4. guardian-relic-monolith (55,860 tris): Stepped shrine obelisk & niches
// ---------------------------------------------------------------------------
function buildGuardianRelicMonolithMesh(): SanctumMeshData {
  // 4 * (35*182 + 35*182 + 35*35) = 55,860 triangles
  return buildSculptedBoxManifold(35, 182, 35, 0.14, (s, out) => {
    const height = 26.0;
    const t = s.v;
    const y = t * height;

    // Chamfered octagonal shrine transition: square stepped podium -> octagonal spire
    const octBlend = smoothstep(0.2, 0.28, t) * 0.36;

    // 3-tier monumental altar podium (t in [0, 0.22])
    const tier1 = (1 - smoothstep(0.065, 0.08, t)) * 1.45;
    const tier2 = (1 - smoothstep(0.135, 0.15, t)) * 0.95;
    const tier3 = (1 - smoothstep(0.205, 0.22, t)) * 0.55;

    // Sanctuary body taper + cantilevered double cornice collar (t ~ 0.68..0.77) + pyramidion apex
    const bodyTaper = clamp((t - 0.22) / 0.52, 0, 1) * 0.58;
    const corniceA = Math.exp(-Math.pow((t - 0.71) * 38.0, 2)) * 0.52;
    const corniceB = Math.exp(-Math.pow((t - 0.76) * 42.0, 2)) * 0.68;
    const pyramidionT = smoothstep(0.775, 1.0, t);
    const spireRadius = lerp(2.65 - bodyTaper, 0.42, pyramidionT);

    const baseRadius = spireRadius + tier1 + tier2 + tier3 + corniceA + corniceB;

    // Recessed cardinal shrine niches on the 4 faces (t in [0.27, 0.64])
    const nicheVert = smoothstep(0.26, 0.29, t) * (1 - smoothstep(0.61, 0.65, t));
    // Sculpted chevron / sun-disc relief bands insidebody & spire
    const friezeBands = Math.sin(y * 3.4) * 0.045 * (1 - pyramidionT * 0.5);

    const [px, pz] = mapCrossSectionXZ(s.u, s.w, octBlend, baseRadius, (theta) => {
      // Cardinal alignment: cos(4 * theta) peaks at 4 faces or 4 corners depending on phase
      const cardinalFace = Math.max(0, Math.cos((theta - Math.PI * 0.25) * 4));
      const nicheRecess = nicheVert * Math.pow(cardinalFace, 3.0) * 0.22;
      // Central pilaster emblem raised inside each niche
      const innerEmblem =
        nicheVert *
        Math.pow(cardinalFace, 12.0) *
        (0.09 + 0.04 * Math.cos(y * 5.0));
      // Corner buttress ribs running up the monolith
      const cornerRib = Math.pow(Math.max(0, -Math.cos((theta - Math.PI * 0.25) * 4)), 2.5) * 0.085;
      const fracture = Math.max(0, ridged3(Math.cos(theta) * 2.4, y * 0.28, Math.sin(theta) * 2.4, 4)) * 0.055;
      return 1 - nicheRecess + innerEmblem + cornerRib + friezeBands / Math.max(1.0, baseRadius) - fracture;
    });

    out[0] = px;
    out[1] = y;
    out[2] = pz;
  });
}

// ---------------------------------------------------------------------------
// 5. terraced-canyon-floor (46,256 tris): Stepped flagstones & rock slab
// ---------------------------------------------------------------------------
function buildTerracedCanyonFloorMesh(): SanctumMeshData {
  // 4 * (98*10 + 98*10 + 98*98) = 46,256 triangles (~24 cm top-surface micro-triangle spacing)
  return buildSculptedBoxManifold(98, 10, 98, 0.125, (s, out) => {
    const halfSpan = 12.0; // 24m x 24m watertight bedrock block
    const x = s.u * halfSpan;
    const z = s.w * halfSpan;

    // 4 carved ceremonial terrace steps rising gently toward -Z along the central causeway
    const stepCoord = (-s.w + 1) * 2.0; // [0..4]
    const stepIdx = Math.floor(stepCoord);
    const stepFrac = stepCoord - stepIdx;
    const dressedStepY = (stepIdx + smoothstep(0.0, 0.16, stepFrac)) * 0.34;

    // Central dressed flagstone causeway (|x| < 6.8m) transitioning to rugged canyon rock shoulders
    const shoulderMask = smoothstep(5.8, 8.6, Math.abs(x));

    // Staggered running-bond ashlar flagstone slabs (~2.4m x 1.6m) with incised mortar grooves
    const rowIdx = Math.floor((z + 24.0) / 1.6);
    const rowShift = (rowIdx & 1) * 1.2;
    const cellU = ((x + 24.0 + rowShift) / 2.4) % 1;
    const cellW = ((z + 24.0) / 1.6) % 1;
    const edgeDist = Math.min(cellU, 1 - cellU, cellW, 1 - cellW);
    const slabGroove = (1 - smoothstep(0.0, 0.085, edgeDist)) * 0.075 * (1 - shoulderMask * 0.75);
    const slabJitter = (hash3i(Math.floor((x + 24.0 + rowShift) / 2.4), rowIdx, 17) - 0.5) * 0.045;

    // Natural shattered rock shelves & curb outcrops on shoulders
    const shoulderRock =
      shoulderMask *
      (0.65 + 0.55 * ridged3(x * 0.18, 2.2, z * 0.18, 4) + 0.25 * fbm3(x * 0.45, 1.1, z * 0.45, 3));
    const surfaceGrain = fbm3(x * 0.65, 3.7, z * 0.65, 4) * 0.055;

    const topY = dressedStepY - slabGroove + slabJitter * (1 - shoulderMask) + shoulderRock + surfaceGrain;
    const bottomY = -3.2;

    // Side edge rock bevels so block walls look like natural fractured stone slabs
    const sideRelief = fbm3(x * 0.28, s.v * 2.4, z * 0.28, 3) * 0.22 * (1 - Math.abs(2 * s.v - 1));

    out[0] = x + sideRelief * s.u;
    out[1] = lerp(bottomY, topY, s.v);
    out[2] = z + sideRelief * s.w;
  });
}

// ---------------------------------------------------------------------------
// 6. eroded-rock-spire (40,768 tris): Polyhedral layered canyon rock pinnacle
// ---------------------------------------------------------------------------
function buildErodedRockSpireMesh(): SanctumMeshData {
  // 4 * (28*168 + 28*168 + 28*28) = 40,768 triangles
  return buildSculptedBoxManifold(28, 168, 28, 0.14, (s, out) => {
    const height = 25.0;
    const t = s.v;
    const y = t * height;

    // Smoothly transition from wide rocky base block to faceted polyhedral pinnacle
    const roundness = lerp(0.28, 0.9, smoothstep(0.05, 0.16, t) * (1 - smoothstep(0.91, 0.985, t)));

    // Differential sandstone hoodoo erosion: wide talus base + overhanging harder caprock beds
    const baseCone = lerp(5.2, 1.15, Math.pow(t, 0.72));
    const strataBeds =
      0.48 * Math.sin(t * TWO_PI * 5.5 + 0.6) * (1 - t * 0.35) +
      0.24 * Math.cos(t * TWO_PI * 11.0);
    const neckPinch = -Math.exp(-Math.pow((t - 0.62) * 7.5, 2)) * 0.55;
    const baseRadius = Math.max(0.75, baseCone + strataBeds + neckPinch);

    const [px, pz] = mapCrossSectionXZ(s.u, s.w, roundness, baseRadius, (theta) => {
      const twisted = theta + t * 0.55;
      // Sharp 7-fold & 5-fold periodic polyhedral fracture facets (attenuated cleanly at cap rims)
      const capFade = smoothstep(0.0, 0.05, t) * (1 - smoothstep(0.95, 1.0, t));
      const facet7 = (0.5 + 0.5 * Math.cos(twisted * 7.0)) * 0.14 * capFade;
      const facet5 = Math.cos(twisted * 5.0 - 0.9) * 0.1 * capFade;
      const ridge = ridged3(Math.cos(theta) * 1.9, y * 0.22, Math.sin(theta) * 1.9, 4) * 0.15 * capFade;
      return 1 - facet7 + facet5 + ridge;
    });

    // Subtle natural geological lean with height
    const leanX = Math.sin(t * Math.PI * 1.15) * 0.85 * t;
    const leanZ = Math.cos(t * Math.PI * 0.9) * 0.55 * t;

    out[0] = px + leanX;
    out[1] = y;
    out[2] = pz + leanZ;
  });
}

export function computeSanctumMeshBounds(positions: Float32Array): SanctumArchetypeBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i] as number;
    const y = positions[i + 1] as number;
    const z = positions[i + 2] as number;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let maxDistSq = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = (positions[i] as number) - cx;
    const dy = (positions[i + 1] as number) - cy;
    const dz = (positions[i + 2] as number) - cz;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq > maxDistSq) maxDistSq = dSq;
  }

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [cx, cy, cz],
    radius: Math.sqrt(maxDistSq),
  };
}

export const SANCTUM_ARCHETYPES: readonly SanctumArchetypeSpec[] = [
  {
    id: 'canyon-cliff-wall',
    label: 'Stratified Canyon Cliff Wall',
    defaultMaterial: 'canyon-sandstone',
    targetTriangles: 53952,
    nominalBounds: {
      min: [-18.6, 0.0, -7.2],
      max: [18.6, 29.8, 7.2],
      center: [0.0, 14.9, 0.0],
      radius: 24.8,
    },
    buildMesh: buildCanyonCliffWallMesh,
  },
  {
    id: 'ribbed-temple-arch',
    label: 'Multi-Ribbed Temple Archway',
    defaultMaterial: 'temple-limestone',
    targetTriangles: 50432,
    nominalBounds: {
      min: [-12.2, 0.0, -4.6],
      max: [12.2, 21.6, 4.6],
      center: [0.0, 10.8, 0.0],
      radius: 16.9,
    },
    buildMesh: buildRibbedTempleArchMesh,
  },
  {
    id: 'fluted-monolith-column',
    label: '24-Flute Temple Monolith Column',
    defaultMaterial: 'temple-limestone',
    targetTriangles: 38640,
    nominalBounds: {
      min: [-2.2, 0.0, -2.2],
      max: [2.2, 18.0, 2.2],
      center: [0.0, 9.0, 0.0],
      radius: 9.6,
    },
    buildMesh: buildFlutedMonolithColumnMesh,
  },
  {
    id: 'guardian-relic-monolith',
    label: 'Carved Guardian Relic Monolith',
    defaultMaterial: 'weathered-bronze',
    targetTriangles: 55860,
    nominalBounds: {
      min: [-5.8, 0.0, -5.8],
      max: [5.8, 26.0, 5.8],
      center: [0.0, 13.0, 0.0],
      radius: 15.3,
    },
    buildMesh: buildGuardianRelicMonolithMesh,
  },
  {
    id: 'terraced-canyon-floor',
    label: 'Sculpted Terraced Canyon Floor',
    defaultMaterial: 'canyon-sandstone',
    targetTriangles: 46256,
    nominalBounds: {
      min: [-12.3, -3.2, -12.3],
      max: [12.3, 2.7, 12.3],
      center: [0.0, -0.25, 0.0],
      radius: 17.7,
    },
    buildMesh: buildTerracedCanyonFloorMesh,
  },
  {
    id: 'eroded-rock-spire',
    label: 'Wind-Eroded Canyon Rock Spire',
    defaultMaterial: 'canyon-sandstone',
    targetTriangles: 40768,
    nominalBounds: {
      min: [-6.8, 0.0, -6.8],
      max: [7.5, 25.0, 7.3],
      center: [0.35, 12.5, 0.25],
      radius: 15.8,
    },
    buildMesh: buildErodedRockSpireMesh,
  },
] as const;

const ARCHETYPE_BY_ID = new Map<SanctumArchetypeId, SanctumArchetypeSpec>(
  SANCTUM_ARCHETYPES.map((spec) => [spec.id, spec]),
);

export function getSanctumArchetype(id: SanctumArchetypeId): SanctumArchetypeSpec {
  const found = ARCHETYPE_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SanctumArchetypeId: ${String(id)}`);
  }
  return found;
}
