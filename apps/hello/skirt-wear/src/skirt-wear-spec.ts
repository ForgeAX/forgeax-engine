/**
 * Skirt wear specification: shapes, fabric presets, procedural GPU weave recipes,
 * kinematic body motion, and wind field definitions.
 */

import { type BodyPose, bodySection, HIP_Y } from './skirt-wear-body';

export const SKIRT_DT = 1 / 60;
/** Shared baseline cloth mass (kg) baked into each shape ClothAsset; wind/memory scale per fabric mass. */
export const SKIRT_BASE_MASS = 0.72;

export type SkirtShapeId = 'straight' | 'pleat' | 'short' | 'pleat-short';
export type SkirtFabricId =
  | 'chiffon'
  | 'silk'
  | 'organza'
  | 'cotton'
  | 'twill'
  | 'denim'
  | 'knit'
  | 'leather'
  | 'wool'
  | 'linen';
export type SkirtTextureId =
  | 'plain'
  | 'twill'
  | 'quilt'
  | 'basket'
  | 'knit'
  | 'velvet'
  | 'check'
  | 'gauze'
  | 'tweed'
  | 'tartan'
  | 'leather';
export type SkirtSceneId = 'still' | 'leg-swing' | 'body-walk' | 'wind-cling' | 'ball-hit';

export interface SkirtTexturePreset {
  readonly id: SkirtTextureId;
  readonly label: string;
  readonly patternKind: number;
  readonly weaveScale: number;
  readonly contrast: number;
  readonly normalStrength: number;
  readonly colorA: readonly [number, number, number, number];
  readonly colorB: readonly [number, number, number, number];
  readonly colorC: readonly [number, number, number, number];
}

export interface SkirtShapeSpec {
  readonly id: SkirtShapeId;
  readonly label: string;
  readonly nu: number;
  readonly nv: number;
  /** Full simulated circumference. Matches `nu`; the page gears divide it. */
  readonly controlNu: number;
  /** Full simulated rows. Matches `nv`; the page gears divide it. */
  readonly controlNv: number;
  readonly hemY: number;
  readonly hemR: number;
  readonly pleats: number;
  readonly pleatAmp: number;
}

export interface SkirtFabricPreset {
  readonly id: SkirtFabricId;
  readonly name: string;
  readonly mass: number;
  readonly edgeHz: number;
  readonly bendHz: number;
  readonly damp: number;
  readonly memory: number;
  readonly denier: number;
  readonly ivory: number;
  readonly sheen: readonly [number, number, number];
  readonly depthWrite: boolean;
  readonly texture: SkirtTextureId;
}

export interface SkirtPropSpec {
  readonly shape: 'ball';
  readonly radius: number;
  readonly mass: number;
  readonly pos: readonly [number, number, number];
  readonly vel: readonly [number, number, number];
}

export interface SkirtSceneSpec {
  readonly id: SkirtSceneId;
  readonly label: string;
  readonly drive: 'still' | 'legs' | 'walk' | 'wind' | 'ball';
  readonly defaultShape: SkirtShapeId;
  readonly defaultFabric: SkirtFabricId;
  readonly hint: string;
  readonly camera: {
    readonly pos: readonly [number, number, number];
    readonly target: readonly [number, number, number];
  };
  readonly wind: number;
  readonly prop: SkirtPropSpec | null;
}

export interface ResolvedSkirtScene {
  readonly id: SkirtSceneId;
  readonly label: string;
  readonly drive: SkirtSceneSpec['drive'];
  readonly wind: number;
  readonly prop: SkirtPropSpec | null;
  readonly skirt: SkirtShapeSpec & { readonly waistY: number };
  readonly fabric: SkirtFabricPreset;
}

export interface SkirtTopology {
  readonly vertices: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  readonly structEdges: Uint32Array;
  readonly bendEdges: Uint32Array;
  readonly pinned: readonly number[];
  readonly numParticles: number;
  readonly nu: number;
  readonly nv: number;
}

export const SKIRT_TEXTURES: readonly SkirtTexturePreset[] = [
  {
    id: 'plain',
    label: 'Ivory Plain Weave',
    patternKind: 0,
    weaveScale: 48,
    contrast: 0.75,
    normalStrength: 0.55,
    colorA: [0.91, 0.87, 0.8, 1],
    colorB: [0.84, 0.79, 0.71, 1],
    colorC: [0.76, 0.71, 0.62, 1],
  },
  {
    id: 'twill',
    label: 'Indigo Twill',
    patternKind: 1,
    weaveScale: 44,
    contrast: 0.9,
    normalStrength: 0.7,
    colorA: [0.27, 0.39, 0.56, 1],
    colorB: [0.68, 0.74, 0.82, 1],
    colorC: [0.18, 0.27, 0.42, 1],
  },
  {
    id: 'quilt',
    label: 'Diamond Quilt',
    patternKind: 2,
    weaveScale: 24,
    contrast: 0.85,
    normalStrength: 1.05,
    colorA: [0.78, 0.74, 0.7, 1],
    colorB: [0.46, 0.42, 0.4, 1],
    colorC: [0.62, 0.58, 0.54, 1],
  },
  {
    id: 'basket',
    label: 'Natural Basket Linen',
    patternKind: 3,
    weaveScale: 36,
    contrast: 0.85,
    normalStrength: 0.75,
    colorA: [0.83, 0.76, 0.64, 1],
    colorB: [0.71, 0.63, 0.51, 1],
    colorC: [0.58, 0.51, 0.41, 1],
  },
  {
    id: 'knit',
    label: 'Plum Rib Knit',
    patternKind: 4,
    weaveScale: 32,
    contrast: 0.9,
    normalStrength: 0.85,
    colorA: [0.52, 0.31, 0.64, 1],
    colorB: [0.33, 0.18, 0.44, 1],
    colorC: [0.68, 0.48, 0.78, 1],
  },
  {
    id: 'velvet',
    label: 'Midnight Silk Satin',
    patternKind: 5,
    weaveScale: 52,
    contrast: 0.55,
    normalStrength: 0.22,
    colorA: [0.16, 0.27, 0.52, 1],
    colorB: [0.12, 0.21, 0.42, 1],
    colorC: [0.28, 0.4, 0.66, 1],
  },
  {
    id: 'check',
    label: 'Ochre Check',
    patternKind: 6,
    weaveScale: 24,
    contrast: 0.85,
    normalStrength: 0.55,
    colorA: [0.92, 0.84, 0.52, 1],
    colorB: [0.78, 0.64, 0.31, 1],
    colorC: [0.54, 0.41, 0.19, 1],
  },
  {
    id: 'gauze',
    label: 'Sheer White Gauze',
    patternKind: 7,
    weaveScale: 56,
    contrast: 0.65,
    normalStrength: 0.4,
    colorA: [0.97, 0.94, 0.96, 1],
    colorB: [0.86, 0.83, 0.88, 1],
    colorC: [0.99, 0.97, 0.98, 1],
  },
  {
    id: 'tweed',
    label: 'Herringbone Tweed',
    patternKind: 8,
    weaveScale: 32,
    contrast: 0.95,
    normalStrength: 0.9,
    colorA: [0.58, 0.41, 0.31, 1],
    colorB: [0.36, 0.25, 0.19, 1],
    colorC: [0.84, 0.74, 0.61, 1],
  },
  {
    id: 'tartan',
    label: 'Crimson Tartan',
    patternKind: 9,
    weaveScale: 20,
    contrast: 0.9,
    normalStrength: 0.65,
    colorA: [0.64, 0.16, 0.18, 1],
    colorB: [0.14, 0.26, 0.22, 1],
    colorC: [0.91, 0.79, 0.42, 1],
  },
  {
    id: 'leather',
    label: 'Espresso Pebble Leather',
    patternKind: 10,
    weaveScale: 40,
    contrast: 0.8,
    normalStrength: 0.65,
    colorA: [0.34, 0.21, 0.14, 1],
    colorB: [0.24, 0.14, 0.09, 1],
    colorC: [0.42, 0.28, 0.19, 1],
  },
];

export function skirtTextureById(id: string): SkirtTexturePreset {
  return SKIRT_TEXTURES.find((t) => t.id === id) ?? SKIRT_TEXTURES[0]!;
}

export function fabricGeneratorValues(
  texture: SkirtTexturePreset,
): Readonly<Record<string, number | readonly number[]>> {
  return {
    colorA: texture.colorA,
    colorB: texture.colorB,
    colorC: texture.colorC,
    patternKind: texture.patternKind,
    weaveScale: texture.weaveScale,
    contrast: texture.contrast,
    normalStrength: texture.normalStrength,
  };
}

export const SKIRT_SHAPES: readonly SkirtShapeSpec[] = [
  { id: 'straight', label: 'Long Straight', nu: 36, nv: 14, controlNu: 36, controlNv: 14, hemY: 0.4, hemR: 0.48, pleats: 0, pleatAmp: 0 },
  { id: 'pleat', label: 'Long Pleated', nu: 48, nv: 16, controlNu: 48, controlNv: 16, hemY: 0.34, hemR: 0.52, pleats: 12, pleatAmp: 0.11 },
  { id: 'short', label: 'Short Straight', nu: 32, nv: 7, controlNu: 32, controlNv: 7, hemY: 0.78, hemR: 0.4, pleats: 0, pleatAmp: 0 },
  { id: 'pleat-short', label: 'Short Pleated', nu: 40, nv: 8, controlNu: 40, controlNv: 8, hemY: 0.72, hemR: 0.44, pleats: 10, pleatAmp: 0.075 },
];

/** Simulated shell relative to the display ring. Full keeps every column and row. */
export const CONTROL_GEARS = ['full', 'half', 'quarter'] as const;
export type ControlGear = (typeof CONTROL_GEARS)[number];

export function controlGearOf(value: string): ControlGear {
  return value === 'half' || value === 'quarter' ? value : 'full';
}

export function controlResolution(
  shape: Pick<SkirtShapeSpec, 'nu' | 'nv'>,
  gear: ControlGear,
): { readonly controlNu: number; readonly controlNv: number } {
  const div = gear === 'quarter' ? 4 : gear === 'half' ? 2 : 1;
  return {
    controlNu: Math.max(8, Math.round(shape.nu / div)),
    controlNv: Math.max(4, Math.round(shape.nv / div)),
  };
}

export function skirtMeshKey(shapeId: string, _gear?: ControlGear): string {
  return `mesh/${shapeId}`;
}

export function skirtClothKey(shapeId: string, gear: ControlGear): string {
  return gear === 'full' ? `cloth/${shapeId}` : `cloth/${shapeId}-${gear}`;
}

export const SKIRT_FABRICS: readonly SkirtFabricPreset[] = [
  { id: 'chiffon', name: 'Chiffon', mass: 0.42, edgeHz: 26, bendHz: 3.6, damp: 0.32, memory: 5, denier: 28, ivory: 0.72, sheen: [0.68, 0.63, 0.66], depthWrite: false, texture: 'gauze' },
  { id: 'silk', name: 'Silk', mass: 0.36, edgeHz: 32, bendHz: 5, damp: 0.3, memory: 4.5, denier: 18, ivory: 0.95, sheen: [0.45, 0.58, 0.82], depthWrite: true, texture: 'velvet' },
  { id: 'organza', name: 'Organza', mass: 0.3, edgeHz: 38, bendHz: 7, damp: 0.28, memory: 4, denier: 22, ivory: 0.4, sheen: [0.65, 0.7, 0.78], depthWrite: false, texture: 'gauze' },
  { id: 'cotton', name: 'Cotton', mass: 0.78, edgeHz: 28, bendHz: 5, damp: 0.4, memory: 4.5, denier: 48, ivory: 0.12, sheen: [0.38, 0.36, 0.33], depthWrite: true, texture: 'plain' },
  { id: 'twill', name: 'Twill', mass: 0.85, edgeHz: 28, bendHz: 4.5, damp: 0.4, memory: 4, denier: 55, ivory: 0.08, sheen: [0.28, 0.34, 0.44], depthWrite: true, texture: 'twill' },
  { id: 'denim', name: 'Denim', mass: 1.15, edgeHz: 36, bendHz: 10, damp: 0.48, memory: 7, denier: 72, ivory: 0.02, sheen: [0.22, 0.28, 0.4], depthWrite: true, texture: 'twill' },
  { id: 'knit', name: 'Knit', mass: 0.68, edgeHz: 16, bendHz: 2.2, damp: 0.46, memory: 4, denier: 62, ivory: 0.1, sheen: [0.46, 0.32, 0.56], depthWrite: true, texture: 'knit' },
  { id: 'leather', name: 'Leather', mass: 1.25, edgeHz: 42, bendHz: 13, damp: 0.55, memory: 8, denier: 80, ivory: 0.82, sheen: [0, 0, 0], depthWrite: true, texture: 'leather' },
  { id: 'wool', name: 'Wool', mass: 0.95, edgeHz: 24, bendHz: 6.5, damp: 0.42, memory: 6, denier: 58, ivory: 0.08, sheen: [0.48, 0.36, 0.3], depthWrite: true, texture: 'tweed' },
  { id: 'linen', name: 'Linen', mass: 0.8, edgeHz: 32, bendHz: 8, damp: 0.38, memory: 5, denier: 44, ivory: 0.22, sheen: [0.4, 0.36, 0.3], depthWrite: true, texture: 'basket' },
];

export function skirtShapeById(id: string): SkirtShapeSpec {
  return SKIRT_SHAPES.find((s) => s.id === id) ?? SKIRT_SHAPES[0]!;
}

export function skirtFabricById(id: string): SkirtFabricPreset {
  return SKIRT_FABRICS.find((f) => f.id === id) ?? SKIRT_FABRICS[0]!;
}

export function fabricMaterialValues(fabric: SkirtFabricPreset): {
  readonly baseColor: readonly [number, number, number, number];
  readonly roughness: number;
  readonly sheenColor: readonly [number, number, number];
  readonly sheenRoughness: number;
  readonly clothWeight: number;
} {
  const opacity = fabric.depthWrite
    ? 1
    : Math.max(0.38, Math.min(0.85, 0.32 + 0.006 * fabric.denier));
  const isLeather = fabric.id === 'leather';
  const isSilk = fabric.id === 'silk';
  return {
    baseColor: [1, 1, 1, opacity],
    roughness: isLeather ? 0.42 : isSilk ? 0.44 : 0.86 - 0.28 * fabric.ivory,
    sheenColor: fabric.sheen,
    sheenRoughness: isSilk ? 0.36 : 0.68 - 0.22 * fabric.ivory,
    clothWeight: isLeather ? 0 : isSilk ? 0.72 : fabric.depthWrite ? 0.88 : 0.75,
  };
}

const SHAPE_CAM = { pos: [1.85, 1.36, 3.25] as const, target: [0, 0.94, 0] as const };

export const SKIRT_SCENES: readonly SkirtSceneSpec[] = [
  {
    id: 'still',
    label: 'Still Drape',
    drive: 'still',
    defaultShape: 'pleat',
    defaultFabric: 'silk',
    hint: 'Stationary mannequin. Compare skirt shapes, fabric stiffness, and GPU-generated weave textures.',
    camera: SHAPE_CAM,
    wind: 0.15,
    prop: null,
  },
  {
    id: 'leg-swing',
    label: 'Leg Swing',
    drive: 'legs',
    defaultShape: 'straight',
    defaultFabric: 'twill',
    hint: 'Kinematic legs swing ±30° in place while waist pins track the pelvis; leg collisions lift the hem.',
    camera: SHAPE_CAM,
    wind: 0.35,
    prop: null,
  },
  {
    id: 'body-walk',
    label: 'Walk Cycle',
    drive: 'walk',
    defaultShape: 'straight',
    defaultFabric: 'cotton',
    hint: 'Pelvis strides forward and back along the leg-swing plane while waist pins carry the skirt.',
    camera: { pos: [2.05, 1.38, 3.45], target: [0, 0.94, 0] },
    wind: 0.25,
    prop: null,
  },
  {
    id: 'wind-cling',
    label: 'Wind Cling',
    drive: 'wind',
    defaultShape: 'straight',
    defaultFabric: 'linen',
    hint: 'Strong wind presses the hem symmetrically against both legs without exposing gaps across the silhouette.',
    camera: SHAPE_CAM,
    wind: 0.65,
    prop: null,
  },
  {
    id: 'ball-hit',
    label: 'Ball Impact',
    drive: 'ball',
    defaultShape: 'straight',
    defaultFabric: 'wool',
    hint: 'A dynamic sphere launches into the front of the skirt to demonstrate rigid-body impact on cloth. Press Space to launch another.',
    camera: SHAPE_CAM,
    wind: 0.5,
    prop: { shape: 'ball', radius: 0.1, mass: 0.85, pos: [0.02, 0.88, 0.78], vel: [0, 0.25, -1.55] },
  },
];

export function skirtSceneById(id: string): SkirtSceneSpec {
  return SKIRT_SCENES.find((s) => s.id === id) ?? SKIRT_SCENES[0]!;
}

export function resolveSkirtScene(
  sceneId: string,
  shapeId?: string,
  fabricId?: string,
): ResolvedSkirtScene {
  const scene = skirtSceneById(sceneId);
  const shape = skirtShapeById(shapeId ?? scene.defaultShape);
  const fabric = skirtFabricById(fabricId ?? scene.defaultFabric);
  return {
    id: scene.id,
    label: scene.label,
    drive: scene.drive,
    wind: scene.wind,
    prop: scene.prop,
    skirt: { ...shape, waistY: 1.12 },
    fabric,
  };
}

export function sampleSkirtDrive(scene: ResolvedSkirtScene, t: number): BodyPose {
  if (scene.drive === 'legs') {
    const leg = Math.sin(t * 2.5) * 0.52;
    return { kind: 'legs', x: 0, z: 0, yaw: 0, left: leg, right: -leg };
  }
  if (scene.drive === 'walk') {
    const leg = Math.sin(t * 2.8) * 0.52;
    return {
      kind: 'walk',
      x: 0,
      z: Math.sin(t * 0.75) * 0.55,
      yaw: 0,
      left: leg,
      right: -leg,
    };
  }
  return { kind: scene.drive, x: 0, z: 0, yaw: 0, left: 0, right: 0 };
}

/** Particle centers and drawn valleys stay this far outside the body section. */
const BODY_CLEARANCE = 0.02;

/**
 * Shape memory stays off for the first stretch under the pins, then ramps in.
 * The waist can sit on the body. Further down, the still-drape hold comes back.
 */
const JUNCTION_FREE = 0.06;
const JUNCTION_RAMP = 0.08;

/** 0 beside the waist pins, 1 once the cloth has left the junction. */
export function waistJunction(fromWaist: number): number {
  if (fromWaist <= JUNCTION_FREE) return 0;
  return Math.min(1, (fromWaist - JUNCTION_FREE) / JUNCTION_RAMP);
}

function pleatDepth(
  y: number,
  ring: { readonly rx: number; readonly rz: number; readonly v: number },
  pleats: number,
  pleatAmp: number,
): number {
  if (pleats <= 0 || pleatAmp <= 0) return 0;
  let scale = pleatAmp * ring.v ** 1.25;
  if (y >= HIP_Y) {
    const body = bodySection(y);
    const room = Math.min(ring.rx - (body.rx + BODY_CLEARANCE), ring.rz - (body.rz + BODY_CLEARANCE));
    scale = Math.min(scale, Math.max(0, room));
  }
  return scale;
}

function flaredSection(
  waistY: number,
  hemY: number,
  hemR: number,
  y: number,
): { readonly rx: number; readonly rz: number; readonly v: number } {
  const waist = bodySection(waistY);
  const waistRx = waist.rx + BODY_CLEARANCE;
  const waistRz = waist.rz + BODY_CLEARANCE;
  const v = Math.max(0, Math.min(1, (waistY - y) / Math.max(1e-4, waistY - hemY)));
  const flare = v ** 1.35;
  let rx = waistRx + (hemR - waistRx) * flare;
  let rz = waistRz + (hemR * 0.88 - waistRz) * flare;
  if (y >= HIP_Y) {
    const body = bodySection(y);
    rx = Math.max(rx, body.rx + BODY_CLEARANCE);
    rz = Math.max(rz, body.rz + BODY_CLEARANCE);
  }
  return { rx, rz, v };
}

function liftOutOfHip(x: number, y: number, z: number): readonly [number, number, number] {
  if (y < HIP_Y) return [x, y, z];
  const body = bodySection(y);
  const rx = body.rx + BODY_CLEARANCE;
  const rz = body.rz + BODY_CLEARANCE;
  const n = Math.hypot(x / rx, z / rz);
  if (n >= 1 || n < 1e-6) return [x, y, z];
  return [x / n, y, z / n];
}

/** Closed horizontal waist-to-hem ring loops for lofting the smooth high-res display skirt in `@forgeax/engine/modeling`. */
export function skirtDisplayProfiles(
  spec: Pick<SkirtShapeSpec, 'nu' | 'nv' | 'hemY' | 'hemR' | 'pleats' | 'pleatAmp'> & {
    readonly waistY: number;
  },
): [number, number, number][][] {
  const { nu, nv, waistY, hemY, hemR, pleats, pleatAmp } = spec;
  const profiles: [number, number, number][][] = [];
  for (let j = 0; j <= nv; j += 1) {
    const vNorm = j / nv;
    const y = waistY + (hemY - waistY) * vNorm;
    const ring = flaredSection(waistY, hemY, hemR, y);
    const pleatScale = pleatDepth(y, ring, pleats, pleatAmp);
    const loop: [number, number, number][] = [];
    for (let i = 0; i < nu; i += 1) {
      const ang = -Math.PI + (i / nu) * Math.PI * 2;
      const sa = Math.sin(ang);
      const ca = Math.cos(ang);
      const bx = ring.rx * sa;
      const bz = ring.rz * ca;
      let nx = sa / Math.max(ring.rx, 1e-4);
      let nz = ca / Math.max(ring.rz, 1e-4);
      const nLen = Math.hypot(nx, nz) || 1;
      nx /= nLen;
      nz /= nLen;
      const wave = pleats > 0 ? Math.cos(ang * pleats) : 0;
      const lift = pleatScale * (wave + 1);
      const [x, py, z] = liftOutOfHip(bx + nx * lift, y, bz + nz * lift);
      loop.push([x, py, z]);
    }
    profiles.push(loop);
  }
  return profiles;
}

/**
 * Simulated control shell: smooth inner surface, welded, outside the hip.
 * Display meshes are lofted separately via `@forgeax/engine/modeling` from `skirtDisplayProfiles`.
 */
export function buildSkirtTopology(
  spec: Pick<
    SkirtShapeSpec,
    'controlNu' | 'controlNv' | 'hemY' | 'hemR'
  > & {
    readonly waistY: number;
  },
): SkirtTopology {
  const { controlNu, controlNv, waistY, hemY, hemR } = spec;
  const numParticles = controlNu * (controlNv + 1);
  const vertices = new Float32Array(numParticles * 3);
  const uvs = new Float32Array(numParticles * 2);

  for (let j = 0; j <= controlNv; j += 1) {
    const vNorm = j / controlNv;
    const y = waistY + (hemY - waistY) * vNorm;
    const ring = flaredSection(waistY, hemY, hemR, y);
    for (let i = 0; i < controlNu; i += 1) {
      const u = i / controlNu;
      const ang = -Math.PI + u * Math.PI * 2;
      const idx = j * controlNu + i;
      vertices[idx * 3] = ring.rx * Math.sin(ang);
      vertices[idx * 3 + 1] = y;
      vertices[idx * 3 + 2] = ring.rz * Math.cos(ang);
      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = ring.v;
    }
  }

  const indices: number[] = [];
  const structEdges: number[] = [];
  const bendEdges: number[] = [];
  const idx = (i: number, j: number) => j * controlNu + (((i % controlNu) + controlNu) % controlNu);

  for (let j = 0; j < controlNv; j += 1) {
    for (let i = 0; i < controlNu; i += 1) {
      const a = idx(i, j);
      const b = idx(i + 1, j);
      const c = idx(i, j + 1);
      const d = idx(i + 1, j + 1);
      if ((i + j) % 2 === 0) {
        indices.push(a, c, b, b, c, d);
        structEdges.push(b, c);
      } else {
        indices.push(a, c, d, a, d, b);
        structEdges.push(a, d);
      }
      structEdges.push(a, c);
    }
  }
  for (let j = 0; j <= controlNv; j += 1) {
    for (let i = 0; i < controlNu; i += 1) {
      structEdges.push(idx(i, j), idx(i + 1, j));
      bendEdges.push(idx(i, j), idx(i + 2, j));
      if (j + 2 <= controlNv) bendEdges.push(idx(i, j), idx(i, j + 2));
    }
  }

  const pinned: number[] = [];
  for (let i = 0; i < controlNu; i += 1) pinned.push(i);

  return {
    vertices,
    uvs,
    indices: Uint32Array.from(indices),
    structEdges: Uint32Array.from(structEdges),
    bendEdges: Uint32Array.from(bendEdges),
    pinned,
    numParticles,
    nu: controlNu,
    nv: controlNv,
  };
}
