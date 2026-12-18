// 100M+ Virtual Source Triangle Flagship Tier ("Hall of a Hundred Relic Statues & Grand Canyon")
// for the Ancient Canyon Sanctum GPU-Driven Cluster LOD & Visibility Buffer showcase.
//
// Drop-in contract compatible with `sanctum-archetypes.ts` and `sanctum-layout.ts`:
// - 6 watertight single-component closed 2-manifold archetypes (145k - 209k tris each; 1,037,028 unique tris)
// - 636 rigid + uniform-positive-scale instances (136 carved guardian statues, 148 32-flute columns,
//   116 canyon cliff massifs, 88 sculpted stone floor/gallery terraces, 64 coffered ribbed arches,
//   84 polyhedral canyon rock spires) = 110,818,208 real virtual source triangles across 2m..550m depth.

import {
  computeSanctumMeshBounds,
  SANCTUM_ARCHETYPE_IDS,
  SANCTUM_MATERIAL_IDS,
  type SanctumArchetypeBounds,
  type SanctumArchetypeId,
  type SanctumArchetypeSpec,
  type SanctumMaterialId,
  type SanctumMeshData,
} from './sanctum-archetypes.ts';
import {
  eulerYXZToQuat,
  SANCTUM_MATERIALS,
  type SanctumCameraId,
  type SanctumCameraPreset,
  type SanctumInstanceSpec,
  type SanctumMaterialSpec,
  type SanctumSceneStats,
  type SanctumZoneId,
} from './sanctum-layout.ts';

export {
  computeSanctumMeshBounds,
  eulerYXZToQuat,
  SANCTUM_ARCHETYPE_IDS,
  SANCTUM_MATERIAL_IDS,
  type SanctumArchetypeBounds,
  type SanctumArchetypeId,
  type SanctumArchetypeSpec,
  type SanctumCameraId,
  type SanctumCameraPreset,
  type SanctumInstanceSpec,
  type SanctumMaterialId,
  type SanctumMaterialSpec,
  type SanctumMeshData,
  type SanctumSceneStats,
  type SanctumZoneId,
};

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

  const nx00 = lerp(hash3i(ix, iy, iz), hash3i(ix + 1, iy, iz), ux);
  const nx10 = lerp(hash3i(ix, iy + 1, iz), hash3i(ix + 1, iy + 1, iz), ux);
  const nx01 = lerp(hash3i(ix, iy, iz + 1), hash3i(ix + 1, iy, iz + 1), ux);
  const nx11 = lerp(hash3i(ix, iy + 1, iz + 1), hash3i(ix + 1, iy + 1, iz + 1), ux);
  return lerp(lerp(nx00, nx10, uy), lerp(nx01, nx11, uy), uz) * 2 - 1;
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
  readonly u: number;
  readonly v: number;
  readonly w: number;
}

type SculptPointFn = (s: BoxSurfaceSample, out: [number, number, number]) => void;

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

function buildBoxBoundaryTable(nu: number, nv: number, nw: number) {
  const strideV = nu + 1;
  const strideW = (nu + 1) * (nv + 1);
  const gridToVert = new Int32Array((nu + 1) * (nv + 1) * (nw + 1)).fill(-1);
  const samples: BoxSurfaceSample[] = [];

  for (let iw = 0; iw <= nw; iw++) {
    const onW = iw === 0 || iw === nw;
    for (let iv = 0; iv <= nv; iv++) {
      const onV = iv === 0 || iv === nv;
      for (let iu = 0; iu <= nu; iu++) {
        if (!onW && !onV && iu !== 0 && iu !== nu) continue;
        gridToVert[iu + iv * strideV + iw * strideW] = samples.length;
        samples.push({
          u: (iu / nu) * 2 - 1,
          v: iv / nv,
          w: (iw / nw) * 2 - 1,
        });
      }
    }
  }

  const vertAt = (iu: number, iv: number, iw: number): number =>
    gridToVert[iu + iv * strideV + iw * strideW] as number;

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
    uvs[i * 2] = uvScale * (x + 0.61 * z);
    uvs[i * 2 + 1] = uvScale * (y + 0.53 * x - 0.47 * z);
  }

  const normals = computeSmoothOutwardNormals(positions, indices);
  return { positions, normals, uvs, indices };
}

function mapCrossSectionXZ(
  u: number,
  w: number,
  roundness: number,
  radius: number,
  profileScaleFn: (theta: number) => number,
): [number, number] {
  const maxAbs = Math.max(Math.abs(u), Math.abs(w));
  if (maxAbs < 1e-7) return [0, 0];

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
  const cornerTrim = 1 - 0.08 * (su * su * sw * sw);
  const qx = su * cornerTrim;
  const qz = sw * cornerTrim;

  const rimWeight = smoothstep(0.35, 0.95, maxAbs);
  const effRound = roundness * rimWeight;
  const rShell = maxAbs * radius * lerp(1.0, profileScaleFn(theta), rimWeight);
  return [lerp(qx, cx, effRound) * rShell, lerp(qz, cz, effRound) * rShell];
}

// ---------------------------------------------------------------------------
// 1. guardian-relic-monolith (209,300 tris): High-detail guardian deity statue & shrine obelisk
// ---------------------------------------------------------------------------
function build100mGuardianRelicMonolithMesh(): SanctumMeshData {
  // 4 * (65*370 + 65*370 + 65*65) = 209,300 triangles (7cm vertical micro-relief)
  return buildSculptedBoxManifold(65, 370, 65, 0.15, (s, out) => {
    const height = 26.0;
    const t = s.v;
    const y = t * height;
    const capFade = smoothstep(0.0, 0.03, t) * (1 - smoothstep(0.96, 1.0, t));
    const octBlend = smoothstep(0.19, 0.27, t) * (1 - 0.45 * smoothstep(0.93, 0.99, t)) * 0.42;

    // 4-tier stepped ceremonial altar pedestal with metope molding bands (t in [0, 0.22])
    const tier1 = (1 - smoothstep(0.05, 0.064, t)) * 1.52;
    const tier2 = (1 - smoothstep(0.105, 0.12, t)) * 1.06;
    const tier3 = (1 - smoothstep(0.16, 0.175, t)) * 0.68;
    const tier4 = (1 - smoothstep(0.205, 0.22, t)) * 0.34;

    // Sanctuary shaft + double dentil cavetto cornice (t ~ 0.69..0.77) + 8-ribbed pyramidion spire
    const bodyTaper = clamp((t - 0.22) / 0.5, 0, 1) * 0.56;
    const corniceA = Math.exp(-Math.pow((t - 0.705) * 44.0, 2)) * 0.54;
    const corniceB = Math.exp(-Math.pow((t - 0.758) * 48.0, 2)) * 0.72;
    const dentilMask = Math.exp(-Math.pow((t - 0.732) * 85.0, 2));
    const pyramidionT = smoothstep(0.775, 1.0, t);
    const spireRadius = lerp(2.68 - bodyTaper, 0.44, pyramidionT);
    const baseRadius = spireRadius + tier1 + tier2 + tier3 + tier4 + corniceA + corniceB;

    // Deep cardinal alcoves (t in [0.25, 0.66]) housing sculpted guardian colossus figure silhouette
    const nicheVert = smoothstep(0.245, 0.275, t) * (1 - smoothstep(0.63, 0.665, t));
    // Guardian statue silhouette inside each alcove: torso/shoulders (0.38..0.52), crossed arms (0.43), crown/head (0.54..0.63)
    const torsoBell = Math.exp(-Math.pow((t - 0.43) * 8.5, 2)) * 0.12;
    const armFold = Math.exp(-Math.pow((t - 0.41) * 28.0, 2)) * 0.055;
    const headCrest = Math.exp(-Math.pow((t - 0.575) * 22.0, 2)) * 0.11;
    const friezeWave = Math.sin(y * 5.2) * 0.032 * (1 - pyramidionT * 0.45) * capFade;

    const [px, pz] = mapCrossSectionXZ(s.u, s.w, octBlend, baseRadius, (theta) => {
      const aligned = theta - Math.PI * 0.25;
      const cardinal = Math.max(0, Math.cos(aligned * 4));
      const nicheRecess = nicheVert * Math.pow(cardinal, 2.8) * 0.24;
      // Guardian figure high-relief emerging from the recessed alcove center
      const statueFigure =
        nicheVert *
        Math.pow(cardinal, 10.0) *
        (0.065 + torsoBell + armFold + headCrest + 0.025 * Math.cos(y * 7.5));
      // Fluted pilaster frames flanking each alcove + corner buttress spurs
      const pilasterFrame =
        nicheVert * Math.exp(-Math.pow((cardinal - 0.62) * 9.0, 2)) * 0.055;
      const cornerSpur = Math.pow(Math.max(0, -Math.cos(aligned * 4)), 2.4) * 0.092 * capFade;
      const dentils = dentilMask * Math.max(0, Math.cos(aligned * 32)) * 0.048;
      const spireChannel =
        smoothstep(0.78, 0.83, t) * capFade * Math.pow(cardinal, 6.0) * 0.075;
      const rockWear =
        Math.max(0, ridged3(Math.cos(theta) * 3.1, y * 0.36, Math.sin(theta) * 3.1, 5)) *
        0.048 *
        capFade;
      return (
        1 -
        nicheRecess +
        statueFigure +
        pilasterFrame +
        cornerSpur +
        dentils -
        spireChannel +
        friezeWave / Math.max(1.0, baseRadius) -
        rockWear
      );
    });

    out[0] = px;
    out[1] = y;
    out[2] = pz;
  });
}

// ---------------------------------------------------------------------------
// 2. canyon-cliff-wall (199,280 tris): Ultra-dense stratified eroded canyon massif
// ---------------------------------------------------------------------------
function build100mCanyonCliffWallMesh(): SanctumMeshData {
  // 4 * (250*166 + 20*166 + 250*20) = 199,280 triangles (~14cm rock facet spacing)
  return buildSculptedBoxManifold(250, 166, 20, 0.115, (s, out) => {
    const halfWidth = 18.0;
    const height = 28.8;
    const baseHalfDepth = 4.9;

    const x0 = s.u * halfWidth;
    const y0 = s.v * height;

    // 18 major sedimentary sandstone strata + cross-bedded micro-laminae
    const strataPhase = s.v * 18.0 + 0.38 * fbm3(x0 * 0.075, y0 * 0.045, 1.7, 4);
    const bedFrac = strataPhase - Math.floor(strataPhase);
    const stepLedge = smoothstep(0.06, 0.25, bedFrac) - 0.45 * smoothstep(0.74, 0.95, bedFrac);
    const fineLaminae =
      Math.sin(strataPhase * TWO_PI * 3.0) * 0.095 +
      Math.cos(strataPhase * TWO_PI * 7.0 + x0 * 0.35) * 0.035;

    // 3 deep tectonic fault chimneys + high-octave ridged crack network
    const faultA = Math.exp(-Math.pow((s.u + 0.48) * 5.8, 2)) * 1.18;
    const faultB = Math.exp(-Math.pow((s.u - 0.06) * 7.2, 2)) * 0.82;
    const faultC = Math.exp(-Math.pow((s.u - 0.54) * 6.0, 2)) * 1.05;
    const dihedral = ridged3(x0 * 0.13 + 2.3, y0 * 0.065, s.w * 0.4, 5);

    // Subtle rock-cut colonnade erosion bays in lower cliff zone + talus apron + craggy crown
    const rockCutBay =
      smoothstep(0.14, 0.22, s.v) *
      (1 - smoothstep(0.46, 0.54, s.v)) *
      Math.max(0, Math.cos(x0 * 0.78)) *
      0.38;
    const talusFlare = (1 - smoothstep(0.0, 0.24, s.v)) * 1.72;
    const rimSeamEase = 1 - 0.55 * smoothstep(0.85, 1.0, Math.abs(s.w));
    const rimErosion =
      smoothstep(0.83, 1.0, s.v) *
      rimSeamEase *
      (0.75 * ridged3(x0 * 0.16, 4.9, s.w * 0.45, 4) + 0.32);

    const microGrain = fbm3(x0 * 0.65, y0 * 0.65, s.w * 2.3 + 5.4, 5) * 0.16;
    const reliefDepth =
      0.88 * stepLedge +
      fineLaminae +
      0.74 * dihedral -
      faultA -
      faultB -
      faultC -
      rockCutBay +
      talusFlare +
      microGrain;

    const edgeEase =
      (1 - 0.5 * smoothstep(0.93, 1.0, Math.abs(s.u))) *
      smoothstep(0.0, 0.03, s.v) *
      (1 - 0.45 * smoothstep(0.96, 1.0, s.v));
    const effRelief = reliefDepth * (0.35 + 0.65 * edgeEase);
    const localHalfDepth = Math.max(2.2, baseHalfDepth + 0.52 * effRelief);
    const zCenterShift = 0.42 * effRelief * s.w * s.w * edgeEase;

    out[0] = x0 + 0.26 * fbm3(x0 * 0.16, y0 * 0.19, 9.1, 4);
    out[1] = y0 + rimErosion * s.v;
    out[2] = s.w * localHalfDepth + zCenterShift;
  });
}

// ---------------------------------------------------------------------------
// 3. ribbed-temple-arch (174,784 tris): 7-ribbed coffered temple archway & viaduct
// ---------------------------------------------------------------------------
function build100mRibbedTempleArchMesh(): SanctumMeshData {
  // 4 * (52*48 + 412*48 + 52*412) = 174,784 triangles
  return buildSculptedBoxManifold(52, 48, 412, 0.15, (s, out) => {
    const spineT = (s.w + 1) * 0.5;
    const depthU = s.v * 2 - 1;
    const radU = s.u;

    const pierTopY = 9.8;
    const archRadius = 8.8;
    let cx = 0;
    let cy = 0;
    let nx = 0;
    let ny = 0;
    let inVault = 0;

    if (spineT < 0.27) {
      cx = -archRadius;
      cy = (spineT / 0.27) * pierTopY;
      nx = -1;
    } else if (spineT <= 0.73) {
      const angle = Math.PI * (1 - (spineT - 0.27) / 0.46);
      cx = Math.cos(angle) * archRadius;
      cy = pierTopY + Math.sin(angle) * archRadius;
      nx = Math.cos(angle);
      ny = Math.sin(angle);
      inVault = 1;
    } else {
      cx = archRadius;
      cy = ((1 - spineT) / 0.27) * pierTopY;
      nx = 1;
    }

    const plinthBand = (1 - smoothstep(0.0, 2.0, cy)) * 0.64;
    const impostBand = Math.exp(-Math.pow((cy - pierTopY) * 1.5, 2)) * 0.44;

    // 7 transverse moulded arch ribs + 2-stage stepped rosette coffers on vaulted soffit
    const ribWave = Math.cos(depthU * Math.PI * 6.0);
    const ribMask = smoothstep(0.38, 0.86, ribWave);
    const cofferWave = Math.cos(spineT * TWO_PI * 24.0);
    const outerCoffer = smoothstep(0.05, 0.55, cofferWave);
    const innerRosette = smoothstep(0.72, 0.95, cofferWave) * smoothstep(-0.7, -0.2, -Math.abs(ribWave));
    const cofferRecess =
      inVault *
      smoothstep(-0.32, -0.95, radU) *
      (1 - ribMask) *
      (0.28 * outerCoffer + 0.1 * (1 - innerRosette));
    const soffitRib = smoothstep(-0.18, -0.95, radU) * ribMask * 0.27;

    // Fluted pier pilasters on lower vertical piers (1 - inVault)
    const pierPilaster =
      (1 - inVault) *
      smoothstep(2.1, 2.6, cy) *
      (1 - smoothstep(pierTopY - 1.0, pierTopY - 0.3, cy)) *
      Math.cos(depthU * Math.PI * 8.0) *
      0.065;

    // 3-stepped concentric archivolt moldings + radial voussoir joints + carved keystone
    const facadeMask = smoothstep(0.7, 0.98, Math.abs(depthU));
    const archivoltStep =
      facadeMask *
      (0.18 * smoothstep(-0.62, -0.5, radU) +
        0.16 * smoothstep(-0.18, -0.05, radU) +
        0.16 * smoothstep(0.24, 0.38, radU));
    const keystone = Math.exp(-Math.pow((spineT - 0.5) * 28.0, 2)) * 0.48;
    const voussoirGroove =
      (1 - smoothstep(0.0, 0.13, Math.abs(Math.sin(spineT * Math.PI * 44.0)))) * 0.055;
    const rockChip = fbm3(cx * 0.45 + 3.1, cy * 0.45, depthU * 2.6, 5) * 0.095;

    const halfThick =
      2.16 +
      plinthBand +
      impostBand +
      soffitRib -
      cofferRecess +
      pierPilaster +
      keystone * 0.55 -
      voussoirGroove;
    const halfDepth =
      3.56 + plinthBand * 0.75 + impostBand * 0.55 + archivoltStep + keystone * 0.35;

    let px = cx + radU * halfThick * nx;
    let py = cy + radU * halfThick * ny;

    const extradosMask =
      smoothstep(0.25, 1.0, radU) * smoothstep(pierTopY - 1.5, pierTopY + 3.5, cy);
    const dentilCornice =
      0.07 * Math.max(0, Math.cos(cx * 3.2)) * smoothstep(0.75, 0.96, Math.abs(depthU));
    const targetAtticY =
      pierTopY + archRadius + 2.45 + 0.28 * smoothstep(0.7, 0.95, Math.abs(depthU)) + dentilCornice;
    py = lerp(py, Math.max(py, targetAtticY), extradosMask * 0.78);
    px += nx * rockChip;
    py = Math.max(0, py + (cy > 0.4 ? rockChip * 0.6 : 0));

    out[0] = px;
    out[1] = py;
    out[2] = depthU * halfDepth + rockChip * 0.45 * Math.sign(depthU || 1);
  });
}

// ---------------------------------------------------------------------------
// 4. terraced-canyon-floor (159,216 tris): ~12.9cm micro-triangle carved stone steps & rock floor
// ---------------------------------------------------------------------------
function build100mTerracedCanyonFloorMesh(): SanctumMeshData {
  // 4 * (186*14 + 186*14 + 186*186) = 159,216 triangles (~12.9cm top surface spacing)
  return buildSculptedBoxManifold(186, 14, 186, 0.135, (s, out) => {
    const halfSpan = 12.0;
    const x = s.u * halfSpan;
    const z = s.w * halfSpan;

    // 6 dressed ceremonial terrace steps with chiselled nosings & subtle central tread wear
    const stepCoord = (-s.w + 1) * 3.0; // [0..6]
    const stepIdx = Math.floor(stepCoord);
    const stepFrac = stepCoord - stepIdx;
    const nosingLip = Math.exp(-Math.pow((stepFrac - 0.14) * 18.0, 2)) * 0.028;
    const treadWear = -Math.exp(-Math.pow(x * 0.22, 2)) * 0.045;
    const dressedStepY = (stepIdx + smoothstep(0.0, 0.13, stepFrac)) * 0.23 + nosingLip + treadWear;

    // Carved ceremonial drainage channels bordering the central avenue (|x| ~ 5.6m)
    const gutterGroove = Math.exp(-Math.pow((Math.abs(x) - 5.55) * 4.2, 2)) * 0.11;
    const shoulderMask = smoothstep(5.9, 8.5, Math.abs(x));

    // Fine running-bond ashlar flagstones (~1.6m x 1.2m) with chamfered joints & per-block relief
    const rowIdx = Math.floor((z + 24.0) / 1.2);
    const rowShift = (rowIdx & 1) * 0.8;
    const colIdx = Math.floor((x + 24.0 + rowShift) / 1.6);
    const cellU = ((x + 24.0 + rowShift) / 1.6) % 1;
    const cellW = ((z + 24.0) / 1.2) % 1;
    const edgeDist = Math.min(cellU, 1 - cellU, cellW, 1 - cellW);
    const slabGroove = (1 - smoothstep(0.0, 0.09, edgeDist)) * 0.072 * (1 - shoulderMask * 0.78);
    const slabJitter = (hash3i(colIdx, rowIdx, 29) - 0.5) * 0.042;

    const shoulderRock =
      shoulderMask *
      (0.68 +
        0.56 * ridged3(x * 0.2, 2.2, z * 0.2, 5) +
        0.24 * fbm3(x * 0.52, 1.1, z * 0.52, 4));
    const surfaceGrain = fbm3(x * 0.85, 3.7, z * 0.85, 5) * 0.048;

    const topY =
      dressedStepY -
      gutterGroove -
      slabGroove +
      slabJitter * (1 - shoulderMask) +
      shoulderRock +
      surfaceGrain;
    const bottomY = -3.2;
    const sideRelief =
      fbm3(x * 0.32, s.v * 2.6, z * 0.32, 4) * 0.2 * (1 - Math.abs(2 * s.v - 1));

    out[0] = x + sideRelief * s.u;
    out[1] = lerp(bottomY, topY, s.v);
    out[2] = z + sideRelief * s.w;
  });
}

// ---------------------------------------------------------------------------
// 5. eroded-rock-spire (164,720 tris): Sharp polyhedral canyon hoodoo pinnacle
// ---------------------------------------------------------------------------
function build100mErodedRockSpireMesh(): SanctumMeshData {
  // 4 * (58*326 + 58*326 + 58*58) = 164,720 triangles
  return buildSculptedBoxManifold(58, 326, 58, 0.145, (s, out) => {
    const height = 25.0;
    const t = s.v;
    const y = t * height;

    const roundness = lerp(
      0.28,
      0.91,
      smoothstep(0.045, 0.15, t) * (1 - smoothstep(0.915, 0.988, t)),
    );
    const baseCone = lerp(5.25, 1.12, Math.pow(t, 0.72));
    const strataBeds =
      0.46 * Math.sin(t * TWO_PI * 6.5 + 0.6) * (1 - t * 0.32) +
      0.22 * Math.cos(t * TWO_PI * 14.0);
    const neckPinch = -Math.exp(-Math.pow((t - 0.62) * 7.8, 2)) * 0.56;
    const baseRadius = Math.max(0.74, baseCone + strataBeds + neckPinch);

    const [px, pz] = mapCrossSectionXZ(s.u, s.w, roundness, baseRadius, (theta) => {
      const capFade = smoothstep(0.0, 0.045, t) * (1 - smoothstep(0.955, 1.0, t));
      const twisted = theta + t * 0.58;
      // Integer-periodic 9-fold and 5-fold sharp polyhedral rock facets
      const facet9 = (0.5 + 0.5 * Math.cos(twisted * 9.0)) * 0.13 * capFade;
      const facet5 = Math.cos(twisted * 5.0 - 0.85) * 0.095 * capFade;
      const ridge =
        ridged3(Math.cos(theta) * 2.3, y * 0.26, Math.sin(theta) * 2.3, 5) * 0.155 * capFade;
      return 1 - facet9 + facet5 + ridge;
    });

    const leanX = Math.sin(t * Math.PI * 1.15) * 0.84 * t;
    const leanZ = Math.cos(t * Math.PI * 0.9) * 0.54 * t;
    out[0] = px + leanX;
    out[1] = y;
    out[2] = pz + leanZ;
  });
}

// ---------------------------------------------------------------------------
// 6. fluted-monolith-column (162,816 tris): High-density 32-flute carved temple column
// ---------------------------------------------------------------------------
function build100mFlutedMonolithColumnMesh(): SanctumMeshData {
  // 4 * (64*286 + 64*286 + 64*64) = 162,816 triangles (256 perimeter stations = 8 per flute across 32 flutes!)
  return buildSculptedBoxManifold(64, 286, 64, 0.185, (s, out) => {
    const height = 18.0;
    const t = s.v;
    const y = t * height;

    const roundIn = smoothstep(0.08, 0.135, t);
    const roundOut = 1 - smoothstep(0.875, 0.93, t);
    const roundness = lerp(0.14, 1.0, roundIn * roundOut);

    const plinthR = (1 - smoothstep(0.075, 0.108, t)) * 0.64;
    const baseTorus =
      Math.exp(-Math.pow((t - 0.114) * 52.0, 2)) * 0.25 +
      Math.exp(-Math.pow((t - 0.148) * 60.0, 2)) * 0.17;
    const shaftT = clamp((t - 0.16) / 0.68, 0, 1);
    const entasisR = 1.35 - 0.22 * shaftT + 0.072 * Math.sin(shaftT * Math.PI);
    const neckRing =
      Math.exp(-Math.pow((t - 0.832) * 72.0, 2)) * 0.12 +
      Math.exp(-Math.pow((t - 0.848) * 80.0, 2)) * 0.08;
    const capitalFlare = smoothstep(0.842, 0.92, t) * 0.6;
    const abacusStep = smoothstep(0.925, 0.945, t) * 0.16;

    // 9 stacked stone drum joints along the column shaft
    const shaftMask = smoothstep(0.165, 0.188, t) * (1 - smoothstep(0.802, 0.828, t));
    const drumGroove =
      shaftMask *
      (1 - smoothstep(0.0, 0.11, Math.abs(Math.sin(shaftT * Math.PI * 9.0)))) *
      0.044;

    const baseRadius =
      entasisR + plinthR + baseTorus + neckRing + capitalFlare + abacusStep - drumGroove;
    const capitalMask = smoothstep(0.848, 0.892, t) * (1 - smoothstep(0.912, 0.936, t));

    const [px, pz] = mapCrossSectionXZ(s.u, s.w, roundness, baseRadius, (theta) => {
      // 32 razor-crisp concave flutes (exact 8 perimeter subdivisions per flute)
      const fluteWave = Math.max(0, Math.cos(theta * 32));
      const fluteDepth = shaftMask * 0.076 * Math.pow(fluteWave, 0.72);
      // 16 carved acanthus/lotus bell lobes on the capital
      const capitalLobe =
        capitalMask * (0.062 * Math.cos(theta * 16) + 0.024 * Math.cos(theta * 32));
      const chipNoise = fbm3(Math.cos(theta) * 2.5, y * 0.48, Math.sin(theta) * 2.5, 5);
      const chip = shaftMask * Math.max(0, chipNoise - 0.29) * 0.145;
      return 1 - fluteDepth + capitalLobe - chip;
    });

    const grain = fbm3(px * 1.1, y * 0.65, pz * 1.1 + 3.4, 4) * 0.022;
    out[0] = px * (1 + grain);
    out[1] = y;
    out[2] = pz * (1 + grain);
  });
}

export const SANCTUM_100M_SOURCE_TRIANGLES_BY_ARCHETYPE: Readonly<
  Record<SanctumArchetypeId, number>
> = {
  'canyon-cliff-wall': 199_280,
  'ribbed-temple-arch': 174_784,
  'fluted-monolith-column': 162_816,
  'guardian-relic-monolith': 209_300,
  'terraced-canyon-floor': 159_216,
  'eroded-rock-spire': 164_720,
} as const;

export const SANCTUM_100M_ARCHETYPES: readonly SanctumArchetypeSpec[] = [
  {
    id: 'canyon-cliff-wall',
    label: 'Ultra-Dense Stratified Canyon Cliff Massif',
    defaultMaterial: 'canyon-sandstone',
    targetTriangles: 199_280,
    nominalBounds: {
      min: [-18.2, 0.0, -5.2],
      max: [18.2, 30.0, 7.9],
      center: [0.0, 15.0, 1.35],
      radius: 24.5,
    },
    buildMesh: build100mCanyonCliffWallMesh,
  },
  {
    id: 'ribbed-temple-arch',
    label: '7-Ribbed Coffered Temple Viaduct Archway',
    defaultMaterial: 'temple-limestone',
    targetTriangles: 174_784,
    nominalBounds: {
      min: [-11.8, 0.0, -4.6],
      max: [11.8, 21.6, 4.6],
      center: [0.0, 10.8, 0.0],
      radius: 16.6,
    },
    buildMesh: build100mRibbedTempleArchMesh,
  },
  {
    id: 'fluted-monolith-column',
    label: '32-Flute Carved Temple Monolith Column',
    defaultMaterial: 'temple-limestone',
    targetTriangles: 162_816,
    nominalBounds: {
      min: [-2.05, 0.0, -2.05],
      max: [2.05, 18.0, 2.05],
      center: [0.0, 9.0, 0.0],
      radius: 9.5,
    },
    buildMesh: build100mFlutedMonolithColumnMesh,
  },
  {
    id: 'guardian-relic-monolith',
    label: 'Sculpted Guardian Deity Statue & Shrine Monolith',
    defaultMaterial: 'weathered-bronze',
    targetTriangles: 209_300,
    nominalBounds: {
      min: [-5.85, 0.0, -5.85],
      max: [5.85, 26.0, 5.85],
      center: [0.0, 13.0, 0.0],
      radius: 15.4,
    },
    buildMesh: build100mGuardianRelicMonolithMesh,
  },
  {
    id: 'terraced-canyon-floor',
    label: 'Micro-Sculpted Stepped Flagstone & Bedrock Terrace',
    defaultMaterial: 'canyon-sandstone',
    targetTriangles: 159_216,
    nominalBounds: {
      min: [-12.2, -3.2, -12.2],
      max: [12.2, 2.7, 12.2],
      center: [0.0, -0.25, 0.0],
      radius: 17.5,
    },
    buildMesh: build100mTerracedCanyonFloorMesh,
  },
  {
    id: 'eroded-rock-spire',
    label: 'Polyhedral Wind-Eroded Canyon Rock Tower',
    defaultMaterial: 'canyon-sandstone',
    targetTriangles: 164_720,
    nominalBounds: {
      min: [-5.9, 0.0, -5.9],
      max: [6.4, 25.0, 6.2],
      center: [0.25, 12.5, 0.15],
      radius: 15.1,
    },
    buildMesh: build100mErodedRockSpireMesh,
  },
] as const;

const ARCHETYPE_100M_BY_ID = new Map<SanctumArchetypeId, SanctumArchetypeSpec>(
  SANCTUM_100M_ARCHETYPES.map((spec) => [spec.id, spec]),
);

export function getSanctum100mArchetype(id: SanctumArchetypeId): SanctumArchetypeSpec {
  const found = ARCHETYPE_100M_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SanctumArchetypeId: ${String(id)}`);
  }
  return found;
}

export const SANCTUM_100M_MATERIALS: readonly SanctumMaterialSpec[] = SANCTUM_MATERIALS;

const MATERIAL_100M_BY_ID = new Map<SanctumMaterialId, SanctumMaterialSpec>(
  SANCTUM_100M_MATERIALS.map((m) => [m.id, m]),
);

export function getSanctum100mMaterial(id: SanctumMaterialId): SanctumMaterialSpec {
  const found = MATERIAL_100M_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SanctumMaterialId: ${String(id)}`);
  }
  return found;
}

function deriveYawPitchDeg(
  position: readonly [number, number, number],
  target: readonly [number, number, number],
): { yawDeg: number; pitchDeg: number } {
  const dx = target[0] - position[0];
  const dy = target[1] - position[1];
  const dz = target[2] - position[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  const fx = dx / len;
  const fy = dy / len;
  const fz = dz / len;
  const pitchRad = Math.asin(clamp(fy, -1, 1));
  const yawRad = Math.atan2(-fx, -fz);
  return {
    yawDeg: Number(((yawRad * 180) / Math.PI).toFixed(3)),
    pitchDeg: Number(((pitchRad * 180) / Math.PI).toFixed(3)),
  };
}

function makeCamera(spec: {
  readonly id: SanctumCameraId;
  readonly label: string;
  readonly subtitle: string;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly fovDeg: number;
  readonly near?: number;
  readonly far?: number;
}): SanctumCameraPreset {
  const { yawDeg, pitchDeg } = deriveYawPitchDeg(spec.position, spec.target);
  return {
    id: spec.id,
    label: spec.label,
    subtitle: spec.subtitle,
    position: spec.position,
    target: spec.target,
    up: [0, 1, 0],
    yawDeg,
    pitchDeg,
    fovDeg: spec.fovDeg,
    near: spec.near ?? 0.35,
    far: spec.far ?? 950,
  };
}

export const SANCTUM_100M_CAMERAS: readonly SanctumCameraPreset[] = [
  makeCamera({
    id: 'grand-vista',
    label: 'F1 · Hundred-Statue Grand Sanctum',
    subtitle: '110.8M-triangle sanctuary axis (2m..550m) framing 136 guardian statues, double-tier colonnades, and canyon cliffs',
    position: [0.0, 8.4, 18.0],
    target: [0.0, 21.0, -175.0],
    fovDeg: 54,
  }),
  makeCamera({
    id: 'monolith-closeup',
    label: 'F2 · Guardian Statue Micro-Relief',
    subtitle: 'Close inspection of carved bronze/basalt guardian colossi, 32-flute columns, and 13cm incised flagstones',
    position: [-1.2, 6.0, -18.5],
    target: [-8.8, 9.6, -34.0],
    fovDeg: 52,
  }),
  makeCamera({
    id: 'colonnade-sweep',
    label: 'F3 · Double-Tier Gallery Waterfall',
    subtitle: 'Diagonal sweep along the two-story hypostyle statue galleries and coffered arches across 11 DAG levels',
    position: [-4.5, 6.5, 3.5],
    target: [5.5, 19.0, -180.0],
    fovDeg: 55,
  }),
  makeCamera({
    id: 'canyon-overlook',
    label: 'F4 · High Pantheon Citadel Overlook',
    subtitle: 'Elevated upper-gallery vantage spanning all 636 instances from foreground steps to 550m citadel towers',
    position: [8.8, 25.5, 25.5],
    target: [-1.4, 17.5, -210.0],
    fovDeg: 56,
  }),
] as const;

const CAMERA_100M_BY_ID = new Map<SanctumCameraId, SanctumCameraPreset>(
  SANCTUM_100M_CAMERAS.map((c) => [c.id, c]),
);

export function getSanctum100mCamera(id: SanctumCameraId): SanctumCameraPreset {
  const found = CAMERA_100M_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SanctumCameraId: ${String(id)}`);
  }
  return found;
}

const HERO_CAMERA_POS: readonly [number, number, number] = [0.0, 8.4, 18.0];

function classifyZoneByPosition(pos: readonly [number, number, number]): SanctumZoneId {
  const dist = Math.hypot(
    pos[0] - HERO_CAMERA_POS[0],
    pos[1] - HERO_CAMERA_POS[1],
    pos[2] - HERO_CAMERA_POS[2],
  );
  if (dist <= 28) return 'foreground';
  if (dist <= 165) return 'midground';
  return 'background';
}

interface RawPlacement {
  readonly id: string;
  readonly archetypeId: SanctumArchetypeId;
  readonly materialId: SanctumMaterialId;
  readonly pos: readonly [number, number, number];
  readonly rotDeg?: readonly [number, number, number];
  readonly scale: number;
}

function makeInstance(p: RawPlacement): SanctumInstanceSpec {
  const rx = ((p.rotDeg?.[0] ?? 0) * Math.PI) / 180;
  const ry = ((p.rotDeg?.[1] ?? 0) * Math.PI) / 180;
  const rz = ((p.rotDeg?.[2] ?? 0) * Math.PI) / 180;
  return {
    id: p.id,
    archetypeId: p.archetypeId,
    materialId: p.materialId,
    zone: classifyZoneByPosition(p.pos),
    position: p.pos,
    rotationEuler: [rx, ry, rz],
    rotationQuat: eulerYXZToQuat(rx, ry, rz),
    uniformScale: p.scale,
  };
}

function causewayElevationAtZ(z: number): number {
  if (z >= 0) return 0;
  // Monumental rising sanctuary axis from y = 0m at z = 0 up to y = 52m at z = -520m
  const t = Math.min(1, -z / 520);
  return Number((52.0 * Math.pow(t, 1.16)).toFixed(2));
}

function add100mFloorsAndGalleryDecks(list: RawPlacement[]): void {
  // 1. Foreground stone overlook threshold step 2m ahead/below hero eye [0, 8.4, 18.0] + 27 causeway blocks = 28
  list.push({
    id: 'floor-overlook-threshold',
    archetypeId: 'terraced-canyon-floor',
    materialId: 'temple-limestone',
    pos: [0.0, 5.1, 16.4],
    rotDeg: [8, 0, 0],
    scale: 0.48,
  });

  for (let i = 0; i < 27; i++) {
    const z = 14.0 - i * 19.4;
    const y = causewayElevationAtZ(z);
    const scale = i < 4 ? 1.06 : i < 15 ? 1.24 : 1.65;
    const mat: SanctumMaterialId =
      i % 4 === 2 ? 'volcanic-basalt' : i >= 1 && i <= 18 ? 'temple-limestone' : 'canyon-sandstone';
    list.push({
      id: `floor-causeway-${String(i).padStart(2, '0')}`,
      archetypeId: 'terraced-canyon-floor',
      materialId: mat,
      pos: [0, y, z],
      rotDeg: [0, (i % 2) * 180, 0],
      scale,
    });
  }

  // 2. Lower hypostyle hall lateral stone plazas (16 pairs = 32)
  for (let i = 0; i < 16; i++) {
    const z = 10.0 - i * 21.0;
    const y = causewayElevationAtZ(z) + 0.5;
    const mat: SanctumMaterialId = i % 3 === 1 ? 'volcanic-basalt' : 'canyon-sandstone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `floor-lower-aisle-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'terraced-canyon-floor',
        materialId: mat,
        pos: [side * 19.5, y, z],
        rotDeg: [0, side * 90, 0],
        scale: 1.18,
      });
    }
  }

  // 3. Elevated second-story gallery stone decks supporting the upper statue & column rows (14 pairs = 28)
  for (let i = 0; i < 14; i++) {
    const z = -6.0 - i * 23.5;
    const y = causewayElevationAtZ(z) + 13.8;
    const xBase = 26.5 + i * 0.45;
    const mat: SanctumMaterialId = i % 3 === 0 ? 'volcanic-basalt' : 'temple-limestone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `floor-upper-gallery-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'terraced-canyon-floor',
        materialId: mat,
        pos: [side * xBase, y, z],
        rotDeg: [0, side * 90, 0],
        scale: 1.22,
      });
    }
  }
}

function add100mHundredGuardianStatues(list: RawPlacement[]): void {
  // 1. Lower Processional Avenue of Guardian Statues: 22 pairs = 44 statues (z = -10m .. -262m)
  for (let i = 0; i < 22; i++) {
    const z = -10.0 - i * 12.0;
    const y = causewayElevationAtZ(z);
    const scale = 0.68 + Math.min(0.42, i * 0.018);
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      const mat: SanctumMaterialId =
        (i + (side < 0 ? 0 : 1)) % 3 === 0
          ? 'weathered-bronze'
          : (i + (side < 0 ? 0 : 1)) % 3 === 1
            ? 'volcanic-basalt'
            : 'temple-limestone';
      list.push({
        id: `statue-avenue-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'guardian-relic-monolith',
        materialId: mat,
        pos: [side * 8.8, y, z],
        rotDeg: [0, side < 0 ? 74 : -74, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  addUpperAndRotundaStatues(list);
  addRotundaStatues(list);
  addColossalCitadelStatues(list);
}

function addUpperAndRotundaStatues(list: RawPlacement[]): void {
  // 2. Upper Double-Tier Gallery Statues overlooking the sanctuary nave: 28 pairs = 56 statues
  for (let i = 0; i < 28; i++) {
    const z = -8.0 - i * 11.8;
    const y = causewayElevationAtZ(z) + 14.8;
    const xPos = 19.2 + i * 0.35;
    const scale = 0.78 + Math.min(0.55, i * 0.02);
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      const mat: SanctumMaterialId = i % 2 === 0 ? 'weathered-bronze' : 'volcanic-basalt';
      list.push({
        id: `statue-upper-gallery-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'guardian-relic-monolith',
        materialId: mat,
        pos: [side * Number(xPos.toFixed(2)), y, z],
        rotDeg: [0, side < 0 ? 82 : -82, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

}

function addRotundaStatues(list: RawPlacement[]): void {
  // 3. Inner Sanctum Rotunda & High Terrace Semicircular Pantheon Rings: 20 statues
  for (let i = 0; i < 10; i++) {
    const ringIdx = i < 5 ? 0 : 1;
    const slot = i % 5;
    const zCenter = ringIdx === 0 ? -136.0 : -286.0;
    const radius = ringIdx === 0 ? 22.0 : 34.0;
    const angle = ((slot + 0.5) / 5) * 0.85 + 0.25; // flanking arc on both sides
    const baseY = causewayElevationAtZ(zCenter) + (ringIdx === 0 ? 3.5 : 18.0);
    const scale = ringIdx === 0 ? 1.18 : 1.75;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      const px = side * Math.sin(angle) * radius;
      const pz = zCenter - Math.cos(angle) * radius * 0.45;
      list.push({
        id: `statue-rotunda-r${ringIdx}-${tag}-${slot}`,
        archetypeId: 'guardian-relic-monolith',
        materialId: slot % 2 === 0 ? 'weathered-bronze' : 'volcanic-basalt',
        pos: [Number(px.toFixed(2)), baseY, Number(pz.toFixed(2))],
        rotDeg: [0, side * -38, 0],
        scale,
      });
    }
  }

  // Completed rotunda rings
}

function addColossalCitadelStatues(list: RawPlacement[]): void {
  const heroes: readonly RawPlacement[] = [
    // Grand Central Hero Bronze Colossus framed dead-center through the nested viaduct arches
    {
      id: 'statue-hero-central-colossus',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [0.0, causewayElevationAtZ(-124) - 0.3, -124.0],
      rotDeg: [0, 0, 0],
      scale: 1.48,
    },
    {
      id: 'statue-hero-flank-west',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [-13.2, causewayElevationAtZ(-128), -128.0],
      rotDeg: [0, 16, 0],
      scale: 1.15,
    },
    {
      id: 'statue-hero-flank-east',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [13.2, causewayElevationAtZ(-128), -128.0],
      rotDeg: [0, -16, 0],
      scale: 1.15,
    },
    {
      id: 'statue-high-altar-crown',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [0.0, 44.0, -312.0],
      rotDeg: [0, 45, 0],
      scale: 2.65,
    },
  ];
  list.push(...heroes);

  // 12 towering Pantheon Citadel colossi across z = -220m, -350m, -455m (6 pairs)
  const tiers: readonly { z: number; x: number; yAdd: number; scale: number; mat: SanctumMaterialId }[] = [
    { z: -214.0, x: 18.0, yAdd: 10.0, scale: 1.82, mat: 'weathered-bronze' },
    { z: -252.0, x: 26.0, yAdd: 16.0, scale: 2.05, mat: 'volcanic-basalt' },
    { z: -342.0, x: 24.0, yAdd: 22.0, scale: 2.55, mat: 'volcanic-basalt' },
    { z: -388.0, x: 34.0, yAdd: 32.0, scale: 2.85, mat: 'weathered-bronze' },
    { z: -436.0, x: 28.0, yAdd: 42.0, scale: 3.1, mat: 'weathered-bronze' },
    { z: -476.0, x: 42.0, yAdd: 54.0, scale: 3.35, mat: 'volcanic-basalt' },
  ];
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i] as (typeof tiers)[number];
    const y = causewayElevationAtZ(t.z) + t.yAdd;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `statue-citadel-pantheon-${tag}-${i}`,
        archetypeId: 'guardian-relic-monolith',
        materialId: t.mat,
        pos: [side * t.x, y, t.z],
        rotDeg: [0, side * -18, 0],
        scale: t.scale,
      });
    }
  }
}

function add100mMonolithColumns(list: RawPlacement[]): void {
  // 1. Inner Hypostyle Nave Colonnade: 24 pairs = 48 columns (z = +2m .. -262m)
  for (let i = 0; i < 24; i++) {
    const z = 2.0 - i * 11.5;
    const y = causewayElevationAtZ(z) - 0.2;
    const mat: SanctumMaterialId = i % 4 === 3 ? 'weathered-bronze' : 'temple-limestone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `column-nave-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'fluted-monolith-column',
        materialId: mat,
        pos: [side * 13.4, y, z],
        rotDeg: [0, (i * 33 + (side < 0 ? 0 : 90)) % 360, 0],
        scale: 1.15,
      });
    }
  }

  // 2. Outer Hypostyle Aisle Columns: 20 pairs = 40 columns (creating deep double-colonnade parallax)
  for (let i = 0; i < 20; i++) {
    const z = -6.0 - i * 13.0;
    const y = causewayElevationAtZ(z) + 0.3;
    const mat: SanctumMaterialId = i % 5 === 2 ? 'volcanic-basalt' : 'temple-limestone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `column-aisle-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'fluted-monolith-column',
        materialId: mat,
        pos: [side * 18.0, y, z],
        rotDeg: [0, (i * 47) % 360, 0],
        scale: 1.18,
      });
    }
  }

  addUpperAndCitadelColumns(list);
}

function addUpperAndCitadelColumns(list: RawPlacement[]): void {
  // 3. Second-Tier Upper Gallery Peristyle Columns: 20 pairs = 40 columns
  for (let i = 0; i < 20; i++) {
    const z = -10.0 - i * 14.5;
    const y = causewayElevationAtZ(z) + 14.8;
    const xPos = 22.8 + i * 0.35;
    const mat: SanctumMaterialId = i % 4 === 1 ? 'weathered-bronze' : 'temple-limestone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `column-upper-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'fluted-monolith-column',
        materialId: mat,
        pos: [side * Number(xPos.toFixed(2)), y, z],
        rotDeg: [0, (i * 29) % 360, 0],
        scale: 1.26,
      });
    }
  }

  // 4. Distant Acropolis Citadel Peristyle Rows: 20 giant columns across 2 elevated sanctuary ridges
  for (let r = 0; r < 2; r++) {
    const z = r === 0 ? -244.0 : -368.0;
    const y = causewayElevationAtZ(z) + (r === 0 ? 26.0 : 48.0);
    const scale = r === 0 ? 1.85 : 2.45;
    for (let c = 0; c < 10; c++) {
      const side = c < 5 ? -1 : 1;
      const slot = c % 5;
      const px = side * (10.0 + slot * 9.5);
      list.push({
        id: `column-citadel-r${r}-c${c}`,
        archetypeId: 'fluted-monolith-column',
        materialId: slot === 0 ? 'weathered-bronze' : 'temple-limestone',
        pos: [px, y, z],
        rotDeg: [0, c * 36, 0],
        scale,
      });
    }
  }
}

function add100mTempleArches(list: RawPlacement[]): void {
  // 1. 10 Nested Central Processional Viaduct Portals spanning the nave (z = -24m .. -430m)
  const mainArches: readonly { z: number; scale: number; mat: SanctumMaterialId; yAdd: number }[] = [
    { z: -24.0, scale: 1.25, mat: 'temple-limestone', yAdd: -0.4 },
    { z: -56.0, scale: 1.35, mat: 'temple-limestone', yAdd: -0.3 },
    { z: -90.0, scale: 1.46, mat: 'volcanic-basalt', yAdd: -0.2 },
    { z: -142.0, scale: 1.72, mat: 'temple-limestone', yAdd: 0.5 },
    { z: -192.0, scale: 1.98, mat: 'volcanic-basalt', yAdd: 2.0 },
    { z: -248.0, scale: 2.25, mat: 'temple-limestone', yAdd: 4.5 },
    { z: -304.0, scale: 2.55, mat: 'volcanic-basalt', yAdd: 8.0 },
    { z: -358.0, scale: 2.8, mat: 'temple-limestone', yAdd: 14.0 },
    { z: -406.0, scale: 3.05, mat: 'volcanic-basalt', yAdd: 22.0 },
    { z: -454.0, scale: 3.25, mat: 'temple-limestone', yAdd: 30.0 },
  ];
  for (let i = 0; i < mainArches.length; i++) {
    const a = mainArches[i] as (typeof mainArches)[number];
    list.push({
      id: `arch-nave-portal-${i}`,
      archetypeId: 'ribbed-temple-arch',
      materialId: a.mat,
      pos: [0, causewayElevationAtZ(a.z) + a.yAdd, a.z],
      rotDeg: [0, (i % 2) * 180, 0],
      scale: a.scale,
    });
  }

  // 2. 36 Longitudinal Lateral Gallery Arcade Arches (18 pairs framing the lower & upper statue bays)
  for (let i = 0; i < 18; i++) {
    const upper = i >= 9;
    const slot = i % 9;
    const z = -18.0 - slot * 28.0;
    const y = causewayElevationAtZ(z) + (upper ? 14.6 : 0.8);
    const xPos = upper ? 24.5 + slot * 0.8 : 17.6 + slot * 0.4;
    const scale = upper ? 1.18 : 1.08;
    const mat: SanctumMaterialId = i % 3 === 1 ? 'volcanic-basalt' : 'temple-limestone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `arch-arcade-${upper ? 'upper' : 'lower'}-${tag}-${slot}`,
        archetypeId: 'ribbed-temple-arch',
        materialId: mat,
        pos: [side * Number(xPos.toFixed(2)), y, z],
        rotDeg: [0, side * 90, 0],
        scale,
      });
    }
  }

  // 3. 18 High Flanking Citadel Aqueduct Arches bridging upper canyon ledges (9 pairs)
  for (let i = 0; i < 9; i++) {
    const z = -110.0 - i * 42.0;
    const y = causewayElevationAtZ(z) + 27.0 + i * 3.8;
    const xPos = 32.0 + i * 2.2;
    const scale = 1.45 + i * 0.16;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `arch-aqueduct-${tag}-${i}`,
        archetypeId: 'ribbed-temple-arch',
        materialId: i % 2 === 0 ? 'temple-limestone' : 'weathered-bronze',
        pos: [side * xPos, y, z],
        rotDeg: [0, side * 72, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }
}

function add100mCanyonCliffWalls(list: RawPlacement[]): void {
  // Tier 1: Lower canyon gorge walls (18 pairs = 36, z = +16m .. -494m)
  for (let i = 0; i < 18; i++) {
    const z = 16.0 - i * 30.0;
    const p = i / 17;
    const halfGorge = 23.5 + p * 24.0;
    const y = causewayElevationAtZ(z) - 2.0;
    const scale = 1.08 + p * 1.1;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      const yaw = side < 0 ? 86 - (i % 3) * 4 : -86 + (i % 3) * 4;
      list.push({
        id: `cliff-t1-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'canyon-cliff-wall',
        materialId: 'canyon-sandstone',
        pos: [side * Number(halfGorge.toFixed(2)), y, z],
        rotDeg: [0, yaw, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  // Tier 2: Mid-elevation overhanging canyon escarpments (18 pairs = 36)
  for (let i = 0; i < 18; i++) {
    const z = 6.0 - i * 30.5;
    const p = i / 17;
    const halfSpan = 31.5 + p * 28.0;
    const y = causewayElevationAtZ(z) + 24.0 + p * 26.0;
    const scale = 1.38 + p * 1.25;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `cliff-t2-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'canyon-cliff-wall',
        materialId: i % 6 === 4 ? 'volcanic-basalt' : 'canyon-sandstone',
        pos: [side * Number(halfSpan.toFixed(2)), y, z],
        rotDeg: [side * 2, side < 0 ? 82 : -82, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  addUpperRimAndHeadwallCliffs(list);
}

function addUpperRimAndHeadwallCliffs(list: RawPlacement[]): void {
  // Tier 3: High canyon rim massifs sealing left & right upper skyline (16 pairs = 32)
  for (let i = 0; i < 16; i++) {
    const z = -18.0 - i * 33.5;
    const p = i / 15;
    const halfSpan = 42.0 + p * 34.0;
    const y = causewayElevationAtZ(z) + 54.0 + p * 48.0;
    const scale = 1.85 + p * 1.45;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `cliff-t3-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'canyon-cliff-wall',
        materialId: 'canyon-sandstone',
        pos: [side * Number(halfSpan.toFixed(2)), y, z],
        rotDeg: [0, side < 0 ? 78 : -78, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  // 12 Colossal Far-Horizon Amphitheater Headwalls (z = -465m .. -532m, depth up to 550m!)
  for (let i = 0; i < 6; i++) {
    const z = -468.0 - i * 12.5;
    const high = i >= 3;
    const xBase = high ? 72.0 - (i - 3) * 8.0 : 58.0 - i * 6.0;
    const y = high ? 136.0 + (i - 3) * 14.0 : 54.0 + i * 16.0;
    const scale = high ? 3.65 : 3.2;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `cliff-headwall-${tag}-${i}`,
        archetypeId: 'canyon-cliff-wall',
        materialId: 'canyon-sandstone',
        pos: [side * xBase, y, z],
        rotDeg: [0, side * (34 - i * 4), 0],
        scale,
      });
    }
  }
}

function add100mErodedRockSpires(list: RawPlacement[]): void {
  // 1. 8 Foreground framing boulders & crags anchoring lower-left/right screen edges (6m..22m)
  for (let i = 0; i < 4; i++) {
    const z = 11.5 - i * 6.8;
    const xPos = 14.4 + i * 1.4;
    const y = -5.6 + i * 0.8;
    const scale = 0.78 + i * 0.12;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `spire-fg-${tag}-${i}`,
        archetypeId: 'eroded-rock-spire',
        materialId: i === 1 && side < 0 ? 'volcanic-basalt' : 'canyon-sandstone',
        pos: [side * xPos, y, z],
        rotDeg: [side * 3, side * (28 + i * 41), side * -4],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  // 2. 44 Midground Canyon-Rim & Gallery Buttress Pinnacles (22 pairs)
  for (let i = 0; i < 22; i++) {
    const z = -18.0 - i * 19.5;
    const p = i / 21;
    const xPos = 28.0 + p * 26.0 + (i % 2) * 3.5;
    const y = causewayElevationAtZ(z) + 22.0 + p * 34.0;
    const scale = 1.25 + p * 1.35;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `spire-rim-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'eroded-rock-spire',
        materialId: i % 4 === 2 ? 'volcanic-basalt' : 'canyon-sandstone',
        pos: [side * Number(xPos.toFixed(2)), y, z],
        rotDeg: [0, side * (37 + i * 29), side * -3],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  // 3. 32 Towering Far-Horizon Skyline Pinnacles (16 pairs across z = -370m .. -534m, preserving narrow V-sky cleft)
  for (let i = 0; i < 16; i++) {
    const z = -372.0 - i * 10.5;
    const p = i / 15;
    const xPos = 22.0 + (i % 4) * 14.5 + p * 12.0;
    const y = 84.0 + p * 56.0 + (i % 3) * 8.0;
    const scale = 2.75 + p * 1.45;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `spire-horizon-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'eroded-rock-spire',
        materialId: i % 5 === 0 ? 'volcanic-basalt' : 'canyon-sandstone',
        pos: [side * Number(xPos.toFixed(2)), y, z],
        rotDeg: [0, side * (52 + i * 31), side * 3],
        scale: Number(scale.toFixed(2)),
      });
    }
  }
}

function buildSanctum100mInstances(): readonly SanctumInstanceSpec[] {
  const raw: RawPlacement[] = [];
  add100mFloorsAndGalleryDecks(raw); // 88
  add100mHundredGuardianStatues(raw); // 136
  add100mMonolithColumns(raw); // 148
  add100mTempleArches(raw); // 64
  add100mCanyonCliffWalls(raw); // 116
  add100mErodedRockSpires(raw); // 84
  return raw.map(makeInstance);
}

export const SANCTUM_100M_INSTANCES: readonly SanctumInstanceSpec[] = buildSanctum100mInstances();

export function composeSanctumInstanceMatrix(instance: SanctumInstanceSpec): Float32Array {
  const [x, y, z, w] = instance.rotationQuat;
  const s = instance.uniformScale;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;

  const out = new Float32Array(16);
  out[0] = (1 - (yy + zz)) * s;
  out[1] = (xy + wz) * s;
  out[2] = (xz - wy) * s;
  out[3] = 0;
  out[4] = (xy - wz) * s;
  out[5] = (1 - (xx + zz)) * s;
  out[6] = (yz + wx) * s;
  out[7] = 0;
  out[8] = (xz + wy) * s;
  out[9] = (yz - wx) * s;
  out[10] = (1 - (xx + yy)) * s;
  out[11] = 0;
  out[12] = instance.position[0];
  out[13] = instance.position[1];
  out[14] = instance.position[2];
  out[15] = 1;
  return out;
}

export function computeInstanceWorldAabb(instance: SanctumInstanceSpec): {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
} {
  const bounds = getSanctum100mArchetype(instance.archetypeId).nominalBounds;
  const m = composeSanctumInstanceMatrix(instance);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let mask = 0; mask < 8; mask++) {
    const lx = mask & 1 ? bounds.max[0] : bounds.min[0];
    const ly = mask & 2 ? bounds.max[1] : bounds.min[1];
    const lz = mask & 4 ? bounds.max[2] : bounds.min[2];
    const wx =
      (m[0] as number) * lx + (m[4] as number) * ly + (m[8] as number) * lz + (m[12] as number);
    const wy =
      (m[1] as number) * lx + (m[5] as number) * ly + (m[9] as number) * lz + (m[13] as number);
    const wz =
      (m[2] as number) * lx + (m[6] as number) * ly + (m[10] as number) * lz + (m[14] as number);
    if (wx < minX) minX = wx;
    if (wy < minY) minY = wy;
    if (wz < minZ) minZ = wz;
    if (wx > maxX) maxX = wx;
    if (wy > maxY) maxY = wy;
    if (wz > maxZ) maxZ = wz;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

export function computeSanctum100mStats(
  triangleCountsByArchetype?: Partial<Record<SanctumArchetypeId, number>>,
): SanctumSceneStats {
  const archetypeCounts: Record<SanctumArchetypeId, number> = {
    'canyon-cliff-wall': 0,
    'ribbed-temple-arch': 0,
    'fluted-monolith-column': 0,
    'guardian-relic-monolith': 0,
    'terraced-canyon-floor': 0,
    'eroded-rock-spire': 0,
  };
  const materialCounts: Record<SanctumMaterialId, number> = {
    'canyon-sandstone': 0,
    'temple-limestone': 0,
    'volcanic-basalt': 0,
    'weathered-bronze': 0,
  };
  const zoneCounts: Record<SanctumZoneId, number> = {
    foreground: 0,
    midground: 0,
    background: 0,
  };

  const triMap = new Map<SanctumArchetypeId, number>();
  for (const spec of SANCTUM_100M_ARCHETYPES) {
    triMap.set(spec.id, triangleCountsByArchetype?.[spec.id] ?? spec.targetTriangles);
  }

  let totalVirtualTriangles = 0;
  let minDepth = Number.POSITIVE_INFINITY;
  let maxDepth = 0;
  let wMinX = Number.POSITIVE_INFINITY;
  let wMinY = Number.POSITIVE_INFINITY;
  let wMinZ = Number.POSITIVE_INFINITY;
  let wMaxX = Number.NEGATIVE_INFINITY;
  let wMaxY = Number.NEGATIVE_INFINITY;
  let wMaxZ = Number.NEGATIVE_INFINITY;

  for (const inst of SANCTUM_100M_INSTANCES) {
    archetypeCounts[inst.archetypeId]++;
    materialCounts[inst.materialId]++;
    zoneCounts[inst.zone]++;
    totalVirtualTriangles += triMap.get(inst.archetypeId) ?? 0;

    const aabb = computeInstanceWorldAabb(inst);
    if (aabb.min[0] < wMinX) wMinX = aabb.min[0];
    if (aabb.min[1] < wMinY) wMinY = aabb.min[1];
    if (aabb.min[2] < wMinZ) wMinZ = aabb.min[2];
    if (aabb.max[0] > wMaxX) wMaxX = aabb.max[0];
    if (aabb.max[1] > wMaxY) wMaxY = aabb.max[1];
    if (aabb.max[2] > wMaxZ) wMaxZ = aabb.max[2];

    const dx = Math.max(aabb.min[0] - HERO_CAMERA_POS[0], 0, HERO_CAMERA_POS[0] - aabb.max[0]);
    const dy = Math.max(aabb.min[1] - HERO_CAMERA_POS[1], 0, HERO_CAMERA_POS[1] - aabb.max[1]);
    const dz = Math.max(aabb.min[2] - HERO_CAMERA_POS[2], 0, HERO_CAMERA_POS[2] - aabb.max[2]);
    const nearDist = Math.hypot(dx, dy, dz);
    const farCornerDist = Math.hypot(
      Math.max(
        Math.abs(aabb.min[0] - HERO_CAMERA_POS[0]),
        Math.abs(aabb.max[0] - HERO_CAMERA_POS[0]),
      ),
      Math.max(
        Math.abs(aabb.min[1] - HERO_CAMERA_POS[1]),
        Math.abs(aabb.max[1] - HERO_CAMERA_POS[1]),
      ),
      Math.max(
        Math.abs(aabb.min[2] - HERO_CAMERA_POS[2]),
        Math.abs(aabb.max[2] - HERO_CAMERA_POS[2]),
      ),
    );
    if (nearDist < minDepth) minDepth = nearDist;
    if (farCornerDist > maxDepth) maxDepth = farCornerDist;
  }

  return {
    instanceCount: SANCTUM_100M_INSTANCES.length,
    archetypeCounts,
    materialCounts,
    zoneCounts,
    totalVirtualTriangles,
    minDepthMeters: Number(minDepth.toFixed(2)),
    maxDepthMeters: Number(maxDepth.toFixed(2)),
    worldBoundsMin: [Number(wMinX.toFixed(2)), Number(wMinY.toFixed(2)), Number(wMinZ.toFixed(2))],
    worldBoundsMax: [Number(wMaxX.toFixed(2)), Number(wMaxY.toFixed(2)), Number(wMaxZ.toFixed(2))],
  };
}

// Drop-in hot-swap aliases matching `sanctum-archetypes.ts` + `sanctum-layout.ts` + `presets.ts`
export const SANCTUM_ARCHETYPES = SANCTUM_100M_ARCHETYPES;
export const BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE = SANCTUM_100M_SOURCE_TRIANGLES_BY_ARCHETYPE;
export const getSanctumArchetype = getSanctum100mArchetype;
export { SANCTUM_MATERIALS };
export const getSanctumMaterial = getSanctum100mMaterial;
export const SANCTUM_CAMERAS = SANCTUM_100M_CAMERAS;
export const getSanctumCamera = getSanctum100mCamera;
export const SANCTUM_INSTANCES = SANCTUM_100M_INSTANCES;
export const computeSanctumStats = computeSanctum100mStats;
