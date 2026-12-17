import { createMeshBuilder } from '@forgeax/engine/geometry';
import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import { Materials, SKYBOX_MODE_CUBEMAP, VisibilityStateValue } from '@forgeax/engine/render';
import {
  ok,
  type EquirectAsset,
  type MaterialRootAsset,
  type MeshAsset,
  type SamplerAsset,
  type TextureAsset,
} from '@forgeax/engine/types';
import { assetGuid, guidText, PACKAGE_IDS, SKY_GUIDS } from '../shared/asset-refs.ts';
import type { Vec3 } from '../shared/hall-layout.ts';

type Rgb = readonly [number, number, number];

export const OVERCAST_SKY_WIDTH = 1024;
export const OVERCAST_SKY_HEIGHT = 512;

function unit3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z);
  return Object.freeze([x / len, y / len, z / len] as const);
}

// From 01_master the disc sits at r = 0.62 R, 345 deg, centered in the shattered 330..0 deg sector.
// Its center clears each spoke by 1.28 m. The steeper shaft direction still lights the nave.
export const MOON_DISC_VISUAL_DIR = unit3(0.1315, 0.2393, -0.9620);
const [moonX, moonY, moonZ] = MOON_DISC_VISUAL_DIR;
const TAU = 2 * Math.PI;

const ZENITH_COLOR: Rgb = [0.015, 0.025, 0.055];
const HORIZON_SLATE_COLOR: Rgb = [0.022, 0.032, 0.058];
const NADIR_SLATE_COLOR: Rgb = [0.008, 0.011, 0.018];

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function mix3(a: Rgb, b: Rgb, t: number): [number, number, number] {
  const k = clamp01(t);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

// Deterministic integer lattice hash in [0, 1] (purely seeded, non-stochastic).
function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function valueNoise2(x: number, y: number, seed: number, periodX = 0): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const x0 = periodX ? ((ix % periodX) + periodX) % periodX : ix;
  const x1 = periodX ? (x0 + 1) % periodX : ix + 1;
  const n00 = hash2(x0, iy, seed);
  const n10 = hash2(x1, iy, seed);
  const n01 = hash2(x0, iy + 1, seed);
  const n11 = hash2(x1, iy + 1, seed);
  const nx0 = n00 + (n10 - n00) * ux;
  const nx1 = n01 + (n11 - n01) * ux;
  return nx0 + (nx1 - nx0) * uy;
}

function fbm2(x: number, y: number, octaves: number, seed: number, periodX = 0): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i += 1) {
    sum += valueNoise2(x * freq, y * freq, seed + i * 31, periodX * freq) * amp;
    norm += amp;
    freq *= 2;
    amp *= 0.5;
  }
  return norm > 0 ? sum / norm : 0.5;
}

// Periodic longitude keeps the painted 2D cloud veil continuous across the equirect seam.
function cloudVeil(u: number, latitude: number, dy: number): number {
  const warp = valueNoise2(u * 5, latitude * 3.2, 509, 5);
  const ribbons = fbm2(u * 8 + warp, latitude * 14 + 2.8 * warp, 4, 701, 8);
  return smoothstep(0.43, 0.74, ribbons) * smoothstep(0.0, 0.16, dy)
    * (1 - smoothstep(0.93, 1.0, dy));
}

// A latitude band has fewer cells near the pole, so stars stay sparse and round.
// Jitter stays inside the cell and the small footprint tapers to zero before its edge.
function addStars(rgb: [number, number, number], u: number, latitude: number, visibility: number): void {
  const bandHeight = Math.PI / 64;
  const band = Math.floor(latitude / bandHeight);
  if (band >= 31 || visibility <= 0) return;
  const columns = Math.round(128 * Math.cos((band + 0.5) * bandHeight));
  const column = Math.floor(u * columns);
  const seed = hash2(column, band, 1291);
  if (seed < 0.84) return;
  const fx = 0.22 + 0.56 * hash2(column, band, 1723);
  const fy = 0.22 + 0.56 * hash2(column, band, 3299);
  const x = (u * columns - column - fx) * (TAU / columns) * Math.cos(latitude);
  const y = latitude - (band + fy) * bandHeight;
  const d2 = x * x + y * y;
  const radius = 0.0058 + 0.002 * hash2(column, band, 4231);
  const spot = clamp01(1 - d2 / (radius * radius));
  const light = spot * spot * visibility * (0.20 + 0.82 * ((seed - 0.84) / 0.16) ** 2);
  const tint = hash2(column, band, 5381);
  rgb[0] += light * (0.74 + 0.23 * tint);
  rgb[1] += light * (0.85 + 0.14 * tint);
  rgb[2] += light;
}

// Reusable scratch buffers for zero-allocation IEEE 754 binary16 conversion.
const HALF_F32 = new Float32Array(1);
const HALF_U32 = new Uint32Array(HALF_F32.buffer);

function floatToHalf(value: number): number {
  const clamped = Number.isFinite(value) ? Math.min(65000, Math.max(0, value)) : 0;
  HALF_F32[0] = clamped;
  const bits = HALF_U32[0] ?? 0;
  const exp = ((bits >>> 23) & 0xff) - 112;
  const mant = bits & 0x7fffff;
  if (exp <= 0) {
    return exp < -10 ? 0 : ((mant | 0x800000) >>> (14 - exp)) & 0x7fff;
  }
  if (exp >= 31) {
    return 0x7bff;
  }
  return ((exp << 10) | (mant >>> 13)) & 0x7fff;
}

/**
 * Evaluates the linear HDR night sky for unit direction `(dx, dy, dz)`.
 * Equirectangular convention (matching `skybox.wgsl` and `ibl-shared.wgsl`):
 *   - `-Z` (`u = 0.25`) sits directly behind the rose window.
 *   - `+Y` (`v = 0.0`) is zenith; `-Y` (`v = 1.0`) is nadir.
 */
export function evaluateOvercastSkyRadiance(
  dx: number,
  dy: number,
  dz: number,
): [number, number, number] {
  return sampleNightSky(dx, dy, dz);
}

function sampleNightSky(dx: number, dy: number, dz: number): [number, number, number] {
  if (dy <= 0) return mix3(HORIZON_SLATE_COLOR, NADIR_SLATE_COLOR, smoothstep(0, 0.65, -dy));
  const rgb = mix3(HORIZON_SLATE_COLOR, ZENITH_COLOR, smoothstep(0, 0.92, dy));
  const longitude = Math.atan2(dz, dx) / TAU + 0.5;
  const u = longitude - Math.floor(longitude);
  const latitude = Math.asin(Math.min(1, dy));
  const veil = cloudVeil(u, latitude, dy);
  const angle = Math.acos(Math.max(-1, Math.min(1, dx * moonX + dy * moonY + dz * moonZ)));
  const clear = 1 - 0.34 * veil;
  const sky = smoothstep(0, 0.14, dy);
  // Only broad, smooth moonlight belongs in the filtered cubemap.
  const corona = sky * Math.exp(-0.5 * (angle / 0.027) ** 2);
  const halo = sky * Math.exp(-0.5 * (angle / 0.11) ** 2);
  const silverLining = halo * veil * (1 - veil) * 4;
  rgb[0] = clear * (rgb[0] + 0.08 * corona + 0.028 * halo) + 0.018 * silverLining;
  rgb[1] = clear * (rgb[1] + 0.12 * corona + 0.044 * halo) + 0.026 * silverLining;
  rgb[2] = clear * (rgb[2] + 0.18 * corona + 0.078 * halo) + 0.042 * silverLining;
  addStars(rgb, u, latitude, sky * (1 - 0.94 * veil) * smoothstep(0.11, 0.48, angle));
  return rgb;
}

function buildOvercastEquirectBytes(
  width = OVERCAST_SKY_WIDTH,
  height = OVERCAST_SKY_HEIGHT,
): Uint8Array {
  const data = new Uint8Array(width * height * 8);
  const view = new DataView(data.buffer);
  const alphaHalf = floatToHalf(1.0);

  for (let y = 0; y < height; y += 1) {
    const polar = ((y + 0.5) / height) * Math.PI;
    const sinPolar = Math.sin(polar);
    const cosPolar = Math.cos(polar);

    for (let x = 0; x < width; x += 1) {
      const az = ((x + 0.5) / width) * Math.PI * 2 - Math.PI;
      const dx = sinPolar * Math.cos(az);
      const dy = cosPolar;
      const dz = sinPolar * Math.sin(az);
      const rgb = sampleNightSky(dx, dy, dz);
      const offset = (y * width + x) * 8;
      view.setUint16(offset, floatToHalf(rgb[0]), true);
      view.setUint16(offset + 2, floatToHalf(rgb[1]), true);
      view.setUint16(offset + 4, floatToHalf(rgb[2]), true);
      view.setUint16(offset + 6, alphaHalf, true);
    }
  }

  return data;
}

export function buildOvercastEquirectAsset(
  width = OVERCAST_SKY_WIDTH,
  height = OVERCAST_SKY_HEIGHT,
): EquirectAsset {
  return {
    kind: 'equirect',
    width,
    height,
    format: 'rgba16float',
    colorSpace: 'linear',
    data: buildOvercastEquirectBytes(width, height),
  };
}

const overcastSkyboxSampler: SamplerAsset = {
  kind: 'sampler',
  addressModeU: 'repeat',
  addressModeV: 'clamp-to-edge',
  addressModeW: 'clamp-to-edge',
  magFilter: 'linear',
  minFilter: 'linear',
  mipmapFilter: 'linear',
  maxAnisotropy: 1,
};

const FULL_MOON_KEYS = {
  mesh: 'mesh/full-moon-disc',
  texture: 'texture/full-moon-disc',
  sampler: 'sampler/full-moon-disc',
  material: 'material/full-moon-disc',
} as const;

export const FULL_MOON_DISC_GUIDS = Object.freeze({
  mesh: assetGuid(PACKAGE_IDS.skyOvercast, FULL_MOON_KEYS.mesh),
  texture: assetGuid(PACKAGE_IDS.skyOvercast, FULL_MOON_KEYS.texture),
  sampler: assetGuid(PACKAGE_IDS.skyOvercast, FULL_MOON_KEYS.sampler),
  material: assetGuid(PACKAGE_IDS.skyOvercast, FULL_MOON_KEYS.material),
});

// Near-side maria, north up: center, east-west and north-south radii, and darkness.
const LUNAR_MARIA = [
  [-0.60,  0.12, 0.27, 0.44, 0.86], // Oceanus Procellarum
  [-0.26,  0.52, 0.34, 0.25, 0.95], // Mare Imbrium
  [-0.28,  0.13, 0.21, 0.13, 0.60], // Mare Insularum
  [-0.36, -0.12, 0.18, 0.14, 0.71], // Mare Cognitum
  [ 0.26,  0.39, 0.21, 0.22, 0.81], // Mare Serenitatis
  [ 0.47,  0.13, 0.25, 0.23, 1.00], // Mare Tranquillitatis
  [ 0.81,  0.30, 0.12, 0.15, 0.97], // Mare Crisium
  [ 0.68, -0.11, 0.16, 0.17, 0.78], // Mare Fecunditatis
  [ 0.43, -0.23, 0.12, 0.11, 0.77], // Mare Nectaris
  [-0.23, -0.32, 0.22, 0.18, 0.79], // Mare Nubium
  [-0.54, -0.36, 0.14, 0.12, 0.87], // Mare Humorum
] as const;

function craterRelief(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const radius = 0.08 + 0.25 * hash2(ix, iy, seed) ** 2;
  const margin = 1.25 * radius; // Keep the whole rim inside its own jittered cell.
  const dx = x - ix - margin - (1 - 2 * margin) * hash2(ix, iy, seed + 1);
  const dy = y - iy - margin - (1 - 2 * margin) * hash2(ix, iy, seed + 2);
  const d = Math.hypot(dx, dy) / radius;
  const rim = 1 - smoothstep(0.02, 0.25, Math.abs(d - 1));
  const floor = 1 - smoothstep(0.60, 0.96, d);
  const sunward = (0.6 * dx + 0.8 * dy) / radius;
  const freshness = 0.35 + 0.65 * hash2(ix, iy, seed + 3);
  return freshness * ((0.070 + 0.035 * sunward) * rim - 0.060 * floor);
}

function lunarSurface(x: number, y: number): number {
  const mu = Math.sqrt(Math.max(0, 1 - x * x - y * y));
  // Map the visible hemisphere to a plane so grain and crater rims narrow at the limb.
  const s = 2 * x / (1 + mu);
  const t = 2 * y / (1 + mu);
  const warpX = fbm2(s * 5, t * 5, 4, 157) - 0.5;
  const warpY = fbm2(s * 5, t * 5, 4, 389) - 0.5;
  const grain = fbm2((s + 0.10 * warpY) * 19, (t + 0.10 * warpX) * 19, 4, 617) - 0.5;
  let maria = 0;
  for (const [cx, cy, rx, ry, darkness] of LUNAR_MARIA) {
    const bx = (x + 0.28 * warpX - cx) / rx;
    const by = (y + 0.28 * warpY - cy) / ry;
    const coast = bx * bx + by * by + 0.48 * grain;
    maria = Math.max(maria, darkness * (1 - smoothstep(0.68, 1.10, coast)));
  }

  const craters = craterRelief((0.8 * s + 0.6 * t) * 5 + 0.19, (0.8 * t - 0.6 * s) * 5, 863)
    + 0.70 * craterRelief(s * 13, t * 13, 981);
  const highlands = 0.89 + 0.32 * grain + 0.19 * warpX + craters;
  const plains = 0.55 + 0.16 * grain + 0.13 * warpY + 0.22 * craters;

  // Tycho's bright rim and uneven ejecta rays cross the older southern highlands.
  const tx = x + 0.16;
  const ty = (y + 0.69) * 1.30;
  const distance = Math.hypot(tx, ty);
  const az = Math.atan2(ty, tx) + 0.08 * warpX;
  const rays = smoothstep(0.55, 0.92, 0.55 * Math.cos(9 * az) + 0.45 * Math.sin(16 * az));
  const ejecta = (0.095 + 0.12 * grain) * rays * (1 - smoothstep(0.03, 0.68, distance));
  const rim = 0.12 * (1 - smoothstep(0.002, 0.012, Math.abs(distance - 0.026)));
  const albedo = highlands + (plains - highlands) * maria + ejecta + rim;
  return Math.max(0.48, Math.min(1.00, albedo * (0.82 + 0.18 * mu)));
}

function linearToSrgbByte(linear: number): number {
  const srgb = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.round(255 * srgb);
}

function buildFullMoonDiscTexture(): TextureAsset {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  for (let row = 0; row < size; row += 1) {
    const v = (row + 0.5) / size;
    const ny = (0.5 - v) * 2;
    for (let col = 0; col < size; col += 1) {
      const u = (col + 0.5) / size;
      const nx = (u - 0.5) * 2;
      const distance = Math.hypot(nx, ny);
      // Extend the nearest limb color into texels outside the disc.
      const r = Math.min(1, distance);
      const scale = distance > 0 ? r / distance : 1;
      const shade = lunarSurface(nx * scale, ny * scale);
      const i = 4 * (row * size + col);
      data[i] = data[i + 1] = data[i + 2] = Math.round(255 * clamp01(shade));
      data[i + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data,
  };
}

function buildFullMoonDiscMesh(): MeshAsset {
  const sides = 64;
  const positions = [0, 0, 0];
  const normals = [0, 0, -1];
  const uvs = [0.5, 0.5];
  const indices: number[] = [];
  for (let i = 0; i < sides; i += 1) {
    const a = TAU * i / sides;
    const x = 0.5 * Math.cos(a);
    const y = 0.5 * Math.sin(a);
    positions.push(x, y, 0);
    normals.push(0, 0, -1);
    uvs.push(0.5 + x, 0.5 - y);
    indices.push(0, i + 1, ((i + 1) % sides) + 1);
  }
  return createMeshBuilder({
    attributes: {
      position: new Float32Array(positions),
      normal: new Float32Array(normals),
      uv: new Float32Array(uvs),
    },
    indices,
    materialSlots: [{ slotName: 'full-moon-disc', defaultMaterial: FULL_MOON_DISC_GUIDS.material }],
  }).build().unwrap();
}

function buildFullMoonDiscMaterial(): MaterialRootAsset {
  const surface = { texture: FULL_MOON_DISC_GUIDS.texture, sampler: FULL_MOON_DISC_GUIDS.sampler };
  return Materials.standard({
    baseColor: [0, 0, 0, 1],
    emissive: [0.95, 1.02, 1.14],
    emissiveTexture: surface,
    emissiveIntensity: 1.25,
    metallic: 0,
    roughness: 1,
    renderState: { cullMode: 'none' },
  });
}

export const FULL_MOON_DISC_PLACEMENT = (() => {
  const masterEye = Object.freeze([0, 2.6, 15.8] as const);
  const pos = Object.freeze([
    masterEye[0] + 165 * moonX, masterEye[1] + 165 * moonY, masterEye[2] + 165 * moonZ,
  ] as const);
  const q = quat.fromLookAt(quat.create(), pos, masterEye, [0, 1, 0]);
  const transform = Object.freeze({
    pos,
    quat: Object.freeze([q[0], q[1], q[2], q[3]] as const),
    scale: Object.freeze([7.4, 7.4, 1] as const),
  });
  const entityName = 'env/full-moon-disc';
  const meshGuid = guidText(FULL_MOON_DISC_GUIDS.mesh);
  const materialGuid = guidText(FULL_MOON_DISC_GUIDS.material);
  return Object.freeze({
    masterEye, ...transform, entityName, meshGuid, materialGuid,
    components: Object.freeze({
      Name: Object.freeze({ value: entityName }),
      Transform: transform,
      MeshFilter: Object.freeze({ assetHandle: meshGuid }),
      MeshRenderer: Object.freeze({ materials: Object.freeze([materialGuid]), frustumCulled: false }),
      ShadowParticipation: Object.freeze({ cast: false, receive: false }),
      Visibility: Object.freeze({ state: VisibilityStateValue.visible }),
    }),
  });
})();

/** Metadata & ready-to-spread SceneEntity component configs for `scene-integrator`. */
export const OVERCAST_SKY_SPECS = Object.freeze({
  width: OVERCAST_SKY_WIDTH,
  height: OVERCAST_SKY_HEIGHT,
  format: 'rgba16float' as const,
  colorSpace: 'linear' as const,
  byteLength: OVERCAST_SKY_WIDTH * OVERCAST_SKY_HEIGHT * 8,
  equirectGuid: guidText(SKY_GUIDS.overcastEquirect),
  textureGuid: guidText(SKY_GUIDS.overcastTexture),
  samplerGuid: guidText(SKY_GUIDS.overcastSampler),
  roseBreakDirection: MOON_DISC_VISUAL_DIR,
  volumetricCloudsUsed: false as const,
});

/** Ready-to-spread `SkyboxBackground` component data using native `equirect` (`origin/main`). */
export const SANCTUARY_SKYBOX_CONFIG = Object.freeze({
  equirect: guidText(SKY_GUIDS.overcastEquirect),
  mode: SKYBOX_MODE_CUBEMAP,
  rotation: Object.freeze([0, 0, 0, 1] as const),
});

/** Cool indirect fill keeps the midnight ribs and arches readable. */
export const SANCTUARY_SKYLIGHT_CONFIG = Object.freeze({
  equirect: guidText(SKY_GUIDS.overcastEquirect),
  color: Object.freeze([0.56, 0.68, 0.92] as const),
  groundColor: Object.freeze([0.088, 0.11, 0.16] as const),
  intensity: 0.48,
  ambientIrradiance: Object.freeze([0.095, 0.125, 0.185] as const),
  rotation: Object.freeze([0, 0, 0, 1] as const),
});

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.skyOvercast,
  name: 'Astral Clocktower / Full Moon HDR Skybox',
  build: () => {
    const data = buildOvercastEquirectBytes(OVERCAST_SKY_WIDTH, OVERCAST_SKY_HEIGHT);
    const equirect: EquirectAsset = {
      kind: 'equirect',
      width: OVERCAST_SKY_WIDTH,
      height: OVERCAST_SKY_HEIGHT,
      format: 'rgba16float',
      colorSpace: 'linear',
      data,
    };
    const texture: TextureAsset = {
      kind: 'texture',
      shape: {
        viewDimension: '2d',
        extent: { width: OVERCAST_SKY_WIDTH, height: OVERCAST_SKY_HEIGHT },
      },
      format: 'rgba16float',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: data.slice(),
    };

    return ok({
      'equirect/sky-overcast': equirect,
      'texture/sky-overcast': texture,
      'sampler/sky-overcast': overcastSkyboxSampler,
      [FULL_MOON_KEYS.mesh]: buildFullMoonDiscMesh(),
      [FULL_MOON_KEYS.texture]: buildFullMoonDiscTexture(),
      [FULL_MOON_KEYS.sampler]: { ...overcastSkyboxSampler, addressModeU: 'clamp-to-edge' },
      [FULL_MOON_KEYS.material]: buildFullMoonDiscMaterial(),
    });
  },
});
