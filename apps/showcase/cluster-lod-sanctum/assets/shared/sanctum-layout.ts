// Full-screen monumental scene layout ("Ancient Canyon Sanctum") for the GPU-Driven
// Cluster LOD & Visibility Buffer showcase. Every instance strictly satisfies single-mesh,
// single-opaque-material, rigid rotation + translation + positive uniformScale > 0.

import {
  getSanctumArchetype,
  SANCTUM_ARCHETYPE_IDS,
  SANCTUM_ARCHETYPES,
  SANCTUM_MATERIAL_IDS,
  type SanctumArchetypeId,
  type SanctumMaterialId,
} from './sanctum-archetypes.ts';

export type SanctumCameraId =
  | 'grand-vista'
  | 'monolith-closeup'
  | 'colonnade-sweep'
  | 'canyon-overlook';

export type SanctumZoneId = 'foreground' | 'midground' | 'background';

export interface SanctumMaterialSpec {
  readonly id: SanctumMaterialId;
  readonly label: string;
  readonly baseColor: readonly [number, number, number, number];
  readonly metallic: number;
  readonly roughness: number;
}

export interface SanctumCameraPreset {
  readonly id: SanctumCameraId;
  readonly label: string;
  readonly subtitle: string;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  /** ForgeaX right-handed -Z forward convention: fx = -sin(yaw)*cos(pitch), fz = -cos(yaw)*cos(pitch). */
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly fovDeg: number;
  readonly near: number;
  readonly far: number;
}

export interface SanctumInstanceSpec {
  readonly id: string;
  readonly archetypeId: SanctumArchetypeId;
  readonly materialId: SanctumMaterialId;
  readonly zone: SanctumZoneId;
  readonly position: readonly [number, number, number];
  /** Intrinsic Y-X-Z Euler angles in radians [pitchX, yawY, rollZ]. */
  readonly rotationEuler: readonly [number, number, number];
  /** Unit quaternion [x, y, z, w] corresponding to rotationEuler (Y * X * Z). */
  readonly rotationQuat: readonly [number, number, number, number];
  /** Strictly positive uniform scale factor (> 0). */
  readonly uniformScale: number;
}

export interface SanctumSceneStats {
  readonly instanceCount: number;
  readonly archetypeCounts: Readonly<Record<SanctumArchetypeId, number>>;
  readonly materialCounts: Readonly<Record<SanctumMaterialId, number>>;
  readonly zoneCounts: Readonly<Record<SanctumZoneId, number>>;
  readonly totalVirtualTriangles: number;
  readonly minDepthMeters: number;
  readonly maxDepthMeters: number;
  readonly worldBoundsMin: readonly [number, number, number];
  readonly worldBoundsMax: readonly [number, number, number];
}

export const SANCTUM_MATERIALS: readonly SanctumMaterialSpec[] = [
  {
    id: 'canyon-sandstone',
    label: 'Warm Stratified Canyon Sandstone',
    baseColor: [0.74, 0.47, 0.31, 1.0],
    metallic: 0.0,
    roughness: 0.86,
  },
  {
    id: 'temple-limestone',
    label: 'Carved Ochre Temple Limestone',
    baseColor: [0.83, 0.75, 0.61, 1.0],
    metallic: 0.0,
    roughness: 0.72,
  },
  {
    id: 'volcanic-basalt',
    label: 'Sculpted Obsidian Volcanic Basalt',
    baseColor: [0.2, 0.21, 0.24, 1.0],
    metallic: 0.06,
    roughness: 0.58,
  },
  {
    id: 'weathered-bronze',
    label: 'Patina Weathered Relic Bronze',
    baseColor: [0.58, 0.46, 0.26, 1.0],
    metallic: 0.82,
    roughness: 0.36,
  },
] as const;

const MATERIAL_BY_ID = new Map<SanctumMaterialId, SanctumMaterialSpec>(
  SANCTUM_MATERIALS.map((m) => [m.id, m]),
);

export function getSanctumMaterial(id: SanctumMaterialId): SanctumMaterialSpec {
  const found = MATERIAL_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SanctumMaterialId: ${String(id)}`);
  }
  return found;
}

export function eulerYXZToQuat(
  rx: number,
  ry: number,
  rz: number,
): [number, number, number, number] {
  const hx = rx * 0.5;
  const hy = ry * 0.5;
  const hz = rz * 0.5;
  const sx = Math.sin(hx);
  const cx = Math.cos(hx);
  const sy = Math.sin(hy);
  const cy = Math.cos(hy);
  const sz = Math.sin(hz);
  const cz = Math.cos(hz);

  // q = qY * qX * qZ
  const qx = cy * sx * cz + sy * cx * sz;
  const qy = sy * cx * cz - cy * sx * sz;
  const qz = cy * cx * sz - sy * sx * cz;
  const qw = cy * cx * cz + sy * sx * sz;
  const len = Math.hypot(qx, qy, qz, qw) || 1;
  return [qx / len, qy / len, qz / len, qw / len];
}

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
  const pitchRad = Math.asin( Math.max(-1, Math.min(1, fy)) );
  // fx = -sin(yaw)*cos(pitch), fz = -cos(yaw)*cos(pitch) => yaw = atan2(-fx, -fz)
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
    far: spec.far ?? 800,
  };
}

export const SANCTUM_CAMERAS: readonly SanctumCameraPreset[] = [
  makeCamera({
    id: 'grand-vista',
    label: 'F1 · Grand Sanctum Vista',
    subtitle: 'Full-screen canyon sanctum axis (2.5m..415m) framing nested arches, bronze obelisk, and towering cliffs',
    position: [0.0, 8.2, 18.0],
    target: [0.0, 18.0, -135.0],
    fovDeg: 54,
  }),
  makeCamera({
    id: 'monolith-closeup',
    label: 'F2 · Relic Monolith Micro-Detail',
    subtitle: 'Close-range inspection of carved shrine niches, weathered 24-flute limestone, and incised flagstones',
    position: [-1.6, 6.0, -18.5],
    target: [-6.8, 9.2, -34.0],
    fovDeg: 50,
  }),
  makeCamera({
    id: 'colonnade-sweep',
    label: 'F3 · Colonnade LOD Waterfall',
    subtitle: 'Grazing perspective down the twin 24-flute temple colonnade and coffered arch vaults across 9 DAG levels',
    position: [-4.6, 6.2, 3.5],
    target: [4.8, 15.5, -140.0],
    fovDeg: 55,
  }),
  makeCamera({
    id: 'canyon-overlook',
    label: 'F4 · High Citadel Overlook',
    subtitle: 'Elevated sanctuary terrace looking across the entire 6.5M-triangle gorge and distant citadel towers',
    position: [8.6, 24.5, 25.0],
    target: [-1.2, 14.5, -170.0],
    fovDeg: 56,
  }),
] as const;

const CAMERA_BY_ID = new Map<SanctumCameraId, SanctumCameraPreset>(
  SANCTUM_CAMERAS.map((c) => [c.id, c]),
);

export function getSanctumCamera(id: SanctumCameraId): SanctumCameraPreset {
  const found = CAMERA_BY_ID.get(id);
  if (!found) {
    throw new Error(`Unknown SanctumCameraId: ${String(id)}`);
  }
  return found;
}

const HERO_CAMERA_POS: readonly [number, number, number] = [0.0, 8.2, 18.0];

function classifyZoneByPosition(pos: readonly [number, number, number]): SanctumZoneId {
  const dist = Math.hypot(
    pos[0] - HERO_CAMERA_POS[0],
    pos[1] - HERO_CAMERA_POS[1],
    pos[2] - HERO_CAMERA_POS[2],
  );
  if (dist <= 26) return 'foreground';
  if (dist <= 135) return 'midground';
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
  // Gentle monumental terraced ascent from y = 0m at z = 0 up to y = 34m at z = -380m
  const t = Math.min(1, -z / 380);
  return Number((34.0 * Math.pow(t, 1.18)).toFixed(2));
}

function addFloorAndTerraces(list: RawPlacement[]): void {
  // Foreground stone overlook threshold step 2.4m below/ahead of grand-vista eye [0, 8.2, 18.0]
  list.push({
    id: 'floor-overlook-threshold',
    archetypeId: 'terraced-canyon-floor',
    materialId: 'temple-limestone',
    pos: [0.0, 4.9, 16.4],
    rotDeg: [8, 0, 0],
    scale: 0.48,
  });

  // 18 central stepped causeway blocks from z = +14m (2m ahead of hero camera) to z = -360m
  for (let i = 0; i < 18; i++) {
    const z = 14.0 - i * 21.5;
    const y = causewayElevationAtZ(z);
    const scale = i < 4 ? 1.05 : i < 11 ? 1.2 : 1.55;
    const mat: SanctumMaterialId =
      i % 4 === 2 ? 'volcanic-basalt' : i >= 2 && i <= 12 ? 'temple-limestone' : 'canyon-sandstone';
    list.push({
      id: `floor-causeway-${String(i).padStart(2, '0')}`,
      archetypeId: 'terraced-canyon-floor',
      materialId: mat,
      pos: [0, y, z],
      rotDeg: [0, (i % 2) * 180, 0],
      scale,
    });
  }

  // 10 lateral canyon shelf terraces widening the foreground & midground sanctum plazas
  const lateralZ = [10, -14, -42, -74, -108];
  for (let i = 0; i < lateralZ.length; i++) {
    const z = lateralZ[i] as number;
    const baseY = causewayElevationAtZ(z) + 0.6;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `floor-shelf-${tag}-${i}`,
        archetypeId: 'terraced-canyon-floor',
        materialId: i === 3 ? 'volcanic-basalt' : 'canyon-sandstone',
        pos: [side * 20.5, baseY, z],
        rotDeg: [0, side * 90, side * -3],
        scale: 1.15,
      });
    }
  }
}

function addCanyonCliffWalls(list: RawPlacement[]): void {
  // Lower gorge walls tightly framing foreground (z = +16m) through far canyon (z = -310m): 11 pairs = 22
  for (let i = 0; i < 11; i++) {
    const z = 16.0 - i * 31.0;
    const progress = i / 10;
    const halfGorge = 21.5 + progress * 16.0;
    const y = causewayElevationAtZ(z) - 2.0;
    const scale = 1.05 + progress * 0.85;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      const yaw = side < 0 ? 86 - (i % 3) * 4 : -86 + (i % 3) * 4;
      list.push({
        id: `cliff-lower-${tag}-${String(i).padStart(2, '0')}`,
        archetypeId: 'canyon-cliff-wall',
        materialId: 'canyon-sandstone',
        pos: [side * (halfGorge + (i % 2) * 1.8), y, z],
        rotDeg: [0, yaw, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  // Upper overhanging canyon wall tier sealing the left & right upper viewport sky edges: 6 pairs = 12
  for (let i = 0; i < 6; i++) {
    const z = 2.0 - i * 56.0;
    const progress = i / 5;
    const halfSpan = 29.0 + progress * 24.0;
    const y = causewayElevationAtZ(z) + 23.0 + progress * 18.0;
    const scale = 1.35 + progress * 1.15;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      const yaw = side < 0 ? 82 : -82;
      list.push({
        id: `cliff-upper-${tag}-${i}`,
        archetypeId: 'canyon-cliff-wall',
        materialId: 'canyon-sandstone',
        pos: [side * halfSpan, y, z],
        rotDeg: [side * 2, yaw, 0],
        scale: Number(scale.toFixed(2)),
      });
    }
  }

  // 4 colossal far-horizon amphitheater headwalls at z = -345..-398m carving a dramatic narrow V-sky cleft
  const headwalls: readonly RawPlacement[] = [
    {
      id: 'cliff-amphitheater-west-mid',
      archetypeId: 'canyon-cliff-wall',
      materialId: 'canyon-sandstone',
      pos: [-52.0, 32.0, -358.0],
      rotDeg: [0, 38, 0],
      scale: 2.95,
    },
    {
      id: 'cliff-amphitheater-east-mid',
      archetypeId: 'canyon-cliff-wall',
      materialId: 'canyon-sandstone',
      pos: [52.0, 32.0, -358.0],
      rotDeg: [0, -38, 0],
      scale: 2.95,
    },
    {
      id: 'cliff-amphitheater-west-high',
      archetypeId: 'canyon-cliff-wall',
      materialId: 'canyon-sandstone',
      pos: [-58.0, 112.0, -388.0],
      rotDeg: [0, 26, -5],
      scale: 3.45,
    },
    {
      id: 'cliff-amphitheater-east-high',
      archetypeId: 'canyon-cliff-wall',
      materialId: 'canyon-sandstone',
      pos: [58.0, 112.0, -388.0],
      rotDeg: [0, -26, 5],
      scale: 3.45,
    },
  ];
  list.push(...headwalls);
}

function addTempleArches(list: RawPlacement[]): void {
  // 6 nested processional viaduct portals spanning the central sanctum gorge (26m..310m depth)
  const mainArches: readonly { z: number; scale: number; mat: SanctumMaterialId; yOffset: number }[] = [
    { z: -24.0, scale: 1.24, mat: 'temple-limestone', yOffset: -0.4 },
    { z: -56.0, scale: 1.34, mat: 'temple-limestone', yOffset: -0.3 },
    { z: -88.0, scale: 1.44, mat: 'volcanic-basalt', yOffset: -0.2 },
    { z: -134.0, scale: 1.68, mat: 'temple-limestone', yOffset: 0.0 },
    { z: -196.0, scale: 2.1, mat: 'temple-limestone', yOffset: 2.0 },
    { z: -272.0, scale: 2.65, mat: 'volcanic-basalt', yOffset: 6.0 },
  ];
  for (let i = 0; i < mainArches.length; i++) {
    const a = mainArches[i] as (typeof mainArches)[number];
    list.push({
      id: `arch-portal-${i}`,
      archetypeId: 'ribbed-temple-arch',
      materialId: a.mat,
      pos: [0, causewayElevationAtZ(a.z) + a.yOffset, a.z],
      rotDeg: [0, (i % 2) * 180, 0],
      scale: a.scale,
    });
  }

  // 8 cliff-embedded lateral gallery & upper sanctuary arches (4 pairs)
  const galleryZ = [-32.0, -70.0, -112.0, -168.0];
  for (let i = 0; i < galleryZ.length; i++) {
    const z = galleryZ[i] as number;
    const s = 1.05 + i * 0.16;
    const xDist = 17.5 + i * 2.8;
    const y = causewayElevationAtZ(z) + (i >= 2 ? 12.5 : 1.2);
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `arch-gallery-${tag}-${i}`,
        archetypeId: 'ribbed-temple-arch',
        materialId: i % 2 === 0 ? 'temple-limestone' : 'volcanic-basalt',
        pos: [side * xDist, y, z],
        rotDeg: [0, side * 90, 0],
        scale: Number(s.toFixed(2)),
      });
    }
  }
}

function addMonolithColumns(list: RawPlacement[]): void {
  // 16 main processional colonnade 24-flute columns (8 pairs marching from z = -2m to z = -96m)
  for (let i = 0; i < 8; i++) {
    const z = -2.0 - i * 13.5;
    const y = causewayElevationAtZ(z) - 0.2;
    const mat: SanctumMaterialId = i === 3 || i === 7 ? 'weathered-bronze' : 'temple-limestone';
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `column-main-${tag}-${i}`,
        archetypeId: 'fluted-monolith-column',
        materialId: mat,
        pos: [side * 9.8, y, z],
        rotDeg: [0, (i * 37 + (side < 0 ? 0 : 90)) % 360, 0],
        scale: 1.14,
      });
    }
  }

  // 10 upper citadel peristyle columns crowning the distant sanctuary terraces (z = -152m & z = -224m)
  const citadelX = [-22, -11, 0, 11, 22];
  for (let r = 0; r < 2; r++) {
    const z = r === 0 ? -156.0 : -232.0;
    const baseY = causewayElevationAtZ(z) + (r === 0 ? 18.5 : 32.0);
    const scale = r === 0 ? 1.55 : 2.05;
    for (let c = 0; c < citadelX.length; c++) {
      // Leave central slot open at r === 0 so central obelisk silhouette stays unobstructed
      const xOffset = r === 0 && c === 2 ? 5.8 : (citadelX[c] as number);
      list.push({
        id: `column-citadel-r${r}-c${c}`,
        archetypeId: 'fluted-monolith-column',
        materialId: c === 2 ? 'weathered-bronze' : 'temple-limestone',
        pos: [xOffset, baseY, z],
        rotDeg: [0, c * 45, 0],
        scale,
      });
    }
  }
}

function addGuardianRelicMonoliths(list: RawPlacement[]): void {
  // 12 hero carved obelisks & shrines providing strong bronze / basalt ShadingBin material contrast
  const specs: readonly RawPlacement[] = [
    // Foreground-midground twin guardian shrines at z = -34m (framed directly in monolith-closeup!)
    {
      id: 'monolith-guardian-west',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [-6.8, causewayElevationAtZ(-34), -34.0],
      rotDeg: [0, 18, 0],
      scale: 0.72,
    },
    {
      id: 'monolith-guardian-east',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [6.8, causewayElevationAtZ(-34), -34.0],
      rotDeg: [0, -18, 0],
      scale: 0.72,
    },
    // Inner plaza basalt sentinel shrines at z = -68m
    {
      id: 'monolith-sentinel-west',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [-7.4, causewayElevationAtZ(-68), -68.0],
      rotDeg: [0, 32, 0],
      scale: 0.86,
    },
    {
      id: 'monolith-sentinel-east',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [7.4, causewayElevationAtZ(-68), -68.0],
      rotDeg: [0, -32, 0],
      scale: 0.86,
    },
    // Grand Central Hero Obelisk at z = -108m (dead-center focal point through the nested arches!)
    {
      id: 'monolith-central-sanctum-hero',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [0.0, causewayElevationAtZ(-108) - 0.3, -108.0],
      rotDeg: [0, 0, 0],
      scale: 1.42,
    },
    {
      id: 'monolith-central-flank-west',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [-12.5, causewayElevationAtZ(-112), -112.0],
      rotDeg: [0, 14, 0],
      scale: 1.05,
    },
    {
      id: 'monolith-central-flank-east',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [12.5, causewayElevationAtZ(-112), -112.0],
      rotDeg: [0, -14, 0],
      scale: 1.05,
    },
    // Upper sanctuary & far horizon megalithic citadel towers (z = -176m .. -348m)
    {
      id: 'monolith-upper-west',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [-16.5, causewayElevationAtZ(-178) + 8.0, -178.0],
      rotDeg: [0, 22, 0],
      scale: 1.65,
    },
    {
      id: 'monolith-upper-east',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [16.5, causewayElevationAtZ(-178) + 8.0, -178.0],
      rotDeg: [0, -22, 0],
      scale: 1.65,
    },
    {
      id: 'monolith-citadel-crown',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'weathered-bronze',
      pos: [0.0, 42.0, -298.0],
      rotDeg: [0, 45, 0],
      scale: 2.85,
    },
    {
      id: 'monolith-citadel-bastion-west',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [-26.0, 44.0, -318.0],
      rotDeg: [0, 15, 0],
      scale: 2.45,
    },
    {
      id: 'monolith-citadel-bastion-east',
      archetypeId: 'guardian-relic-monolith',
      materialId: 'volcanic-basalt',
      pos: [26.0, 44.0, -318.0],
      rotDeg: [0, -15, 0],
      scale: 2.45,
    },
  ];
  list.push(...specs);
}

function addErodedRockSpires(list: RawPlacement[]): void {
  // 4 foreground rocky outcrops crowding the bottom-left and bottom-right viewport margins (depth 6m..15m!)
  const fgSpires: readonly RawPlacement[] = [
    {
      id: 'spire-fg-west-near',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [-14.2, -5.8, 11.5],
      rotDeg: [4, 28, -6],
      scale: 0.78,
    },
    {
      id: 'spire-fg-east-near',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [14.4, -5.8, 11.2],
      rotDeg: [3, -34, 5],
      scale: 0.8,
    },
    {
      id: 'spire-fg-west-mid',
      archetypeId: 'eroded-rock-spire',
      materialId: 'volcanic-basalt',
      pos: [-16.6, -4.2, 2.5],
      rotDeg: [0, 115, -4],
      scale: 0.94,
    },
    {
      id: 'spire-fg-east-mid',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [16.8, -4.2, 2.0],
      rotDeg: [0, -125, 4],
      scale: 0.96,
    },
  ];
  list.push(...fgSpires);

  // 10 canyon-rim hoodoo pinnacles crowning the midground cliffs
  for (let i = 0; i < 5; i++) {
    const z = -22.0 - i * 44.0;
    const xBase = 24.5 + i * 3.8;
    const y = causewayElevationAtZ(z) + 18.0 + i * 4.5;
    const s = 1.2 + i * 0.25;
    for (const side of [-1, 1] as const) {
      const tag = side < 0 ? 'west' : 'east';
      list.push({
        id: `spire-rim-${tag}-${i}`,
        archetypeId: 'eroded-rock-spire',
        materialId: i === 2 ? 'volcanic-basalt' : 'canyon-sandstone',
        pos: [side * xBase, y, z],
        rotDeg: [0, side * (42 + i * 29), side * -3],
        scale: Number(s.toFixed(2)),
      });
    }
  }

  // 6 towering far-horizon skyline pinnacles closing the 340m..400m backdrop while preserving the central sky slit
  const farSpires: readonly RawPlacement[] = [
    {
      id: 'spire-horizon-west-inner',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [-25.0, 108.0, -356.0],
      rotDeg: [0, 64, -3],
      scale: 3.3,
    },
    {
      id: 'spire-horizon-east-inner',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [25.0, 108.0, -356.0],
      rotDeg: [0, -64, 3],
      scale: 3.3,
    },
    {
      id: 'spire-horizon-center-backdrop',
      archetypeId: 'eroded-rock-spire',
      materialId: 'volcanic-basalt',
      pos: [21.0, 88.0, -386.0],
      rotDeg: [0, 15, 0],
      scale: 2.85,
    },
    {
      id: 'spire-horizon-west-outer',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [-44.0, 116.0, -394.0],
      rotDeg: [0, 140, -4],
      scale: 3.9,
    },
    {
      id: 'spire-horizon-east-outer',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [44.0, 116.0, -394.0],
      rotDeg: [0, -140, 4],
      scale: 3.9,
    },
    {
      id: 'spire-horizon-deep-sentinel',
      archetypeId: 'eroded-rock-spire',
      materialId: 'canyon-sandstone',
      pos: [-20.5, 86.0, -398.0],
      rotDeg: [0, -48, 2],
      scale: 2.85,
    },
  ];
  list.push(...farSpires);
}

function buildSanctumInstances(): readonly SanctumInstanceSpec[] {
  const raw: RawPlacement[] = [];
  addFloorAndTerraces(raw); // 28
  addCanyonCliffWalls(raw); // 38
  addTempleArches(raw); // 14
  addMonolithColumns(raw); // 26
  addGuardianRelicMonoliths(raw); // 12
  addErodedRockSpires(raw); // 20
  return raw.map(makeInstance);
}

export const SANCTUM_INSTANCES: readonly SanctumInstanceSpec[] = buildSanctumInstances();

export function computeInstanceWorldAabb(instance: SanctumInstanceSpec): {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
} {
  const bounds = getSanctumArchetype(instance.archetypeId).nominalBounds;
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
    const wx = (m[0] as number) * lx + (m[4] as number) * ly + (m[8] as number) * lz + (m[12] as number);
    const wy = (m[1] as number) * lx + (m[5] as number) * ly + (m[9] as number) * lz + (m[13] as number);
    const wz = (m[2] as number) * lx + (m[6] as number) * ly + (m[10] as number) * lz + (m[14] as number);
    if (wx < minX) minX = wx;
    if (wy < minY) minY = wy;
    if (wz < minZ) minZ = wz;
    if (wx > maxX) maxX = wx;
    if (wy > maxY) maxY = wy;
    if (wz > maxZ) maxZ = wz;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

export function computeSanctumStats(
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
  for (const spec of SANCTUM_ARCHETYPES) {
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

  for (const inst of SANCTUM_INSTANCES) {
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

    // Measure closest & farthest surface distance along hero camera axis
    const dx = Math.max(aabb.min[0] - HERO_CAMERA_POS[0], 0, HERO_CAMERA_POS[0] - aabb.max[0]);
    const dy = Math.max(aabb.min[1] - HERO_CAMERA_POS[1], 0, HERO_CAMERA_POS[1] - aabb.max[1]);
    const dz = Math.max(aabb.min[2] - HERO_CAMERA_POS[2], 0, HERO_CAMERA_POS[2] - aabb.max[2]);
    const nearDist = Math.hypot(dx, dy, dz);
    const farCornerDist = Math.hypot(
      Math.max(Math.abs(aabb.min[0] - HERO_CAMERA_POS[0]), Math.abs(aabb.max[0] - HERO_CAMERA_POS[0])),
      Math.max(Math.abs(aabb.min[1] - HERO_CAMERA_POS[1]), Math.abs(aabb.max[1] - HERO_CAMERA_POS[1])),
      Math.max(Math.abs(aabb.min[2] - HERO_CAMERA_POS[2]), Math.abs(aabb.max[2] - HERO_CAMERA_POS[2])),
    );
    if (nearDist < minDepth) minDepth = nearDist;
    if (farCornerDist > maxDepth) maxDepth = farCornerDist;
  }

  for (const id of SANCTUM_ARCHETYPE_IDS) {
    archetypeCounts[id] = archetypeCounts[id] ?? 0;
  }
  for (const id of SANCTUM_MATERIAL_IDS) {
    materialCounts[id] = materialCounts[id] ?? 0;
  }

  return {
    instanceCount: SANCTUM_INSTANCES.length,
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
