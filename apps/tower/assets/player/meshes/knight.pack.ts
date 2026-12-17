import { model, sel } from '@forgeax/engine/modeling';
import type { Model } from '@forgeax/engine/modeling';
import { definePack } from '@forgeax/engine/pack/source';
import { err, ok } from '@forgeax/engine/types';
import type { MeshAsset, Result } from '@forgeax/engine/types';
import { KIT_MATERIAL_SLOTS, KIT_PACKAGE_IDS } from '../contracts/package-guids.ts';

type Vec3 = [number, number, number];

const KNIGHT_MATERIAL_REFS = {
  [KIT_MATERIAL_SLOTS.knightArmor]: 'material/souls-knight-armor',
  [KIT_MATERIAL_SLOTS.knightTrim]: 'material/souls-knight-trim',
  [KIT_MATERIAL_SLOTS.knightCloak]: 'material/souls-knight-cloak',
  [KIT_MATERIAL_SLOTS.knightLeather]: 'material/souls-knight-leather',
} as const;

const TWO_PI = Math.PI * 2;

function assertValid(m: Model, label: string): void {
  const report = m.validate();
  if (!report.pass) {
    const first = report.issues[0];
    throw new Error(
      `Mesh validation failed for ${label}: ${first?.code ?? 'unknown'} (${JSON.stringify(first ?? {})})`,
    );
  }
}

function finishKnightMesh(
  m: Model,
  key: string,
  sharpAngleDeg = 38,
  uvScale = 1.6,
): Result<MeshAsset, Error> {
  m.markSharp(sel.edges.dihedral('>', sharpAngleDeg));
  m.uv.project({ mode: 'box', scale: uvScale });
  assertValid(m, `mesh/${key}`);
  const finished = m.finish({
    key,
    packageId: KIT_PACKAGE_IDS.materials,
    materials: KNIGHT_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) {
    return err(new Error(`${key}: ${finished.error.message}`));
  }
  return ok(finished.value[`mesh/${key}`] as MeshAsset);
}

/**
 * Generates an outward-wound XZ ring for upward (+Y) lofts.
 * Positive Z is character forward, positive X is character left.
 */
function ellipseRingXZ(
  y: number,
  rx: number,
  rzFront: number,
  rzBack: number,
  segments: number,
  cz = 0,
  frontRidge = 0,
): Vec3[] {
  const ring: Vec3[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * TWO_PI;
    const cosA = Math.cos(a);
    const sinA = Math.sin(a);
    const rz = sinA >= 0 ? rzFront : rzBack;
    const ridgeBoost = sinA > 0 ? frontRidge * Math.pow(sinA, 4) : 0;
    ring.push([cosA * rx, y, cz + sinA * rz + ridgeBoost]);
  }
  return ring;
}

/**
 * `mesh/souls-knight-head`: Gothic pointed Sallet / Elite Knight helmet.
 * Origin [0, 0, 0] sits at the `head` joint ([0, 1.64, 0] model space);
 * helmet crest rises to y = +0.24 m (total standing height 1.88 m).
 */
function buildKnightHead(scale: number): Result<MeshAsset, Error> {
  const m = model();
  const s = scale;

  // 1. Main sculpted Gothic sallet dome & swept rear lobster-tail neck guard.
  const domeStations: readonly {
    y: number;
    rx: number;
    rzF: number;
    rzB: number;
    cz: number;
    ridge: number;
  }[] = [
    { y: -0.055, rx: 0.088, rzF: 0.085, rzB: 0.165, cz: -0.015, ridge: 0.012 },
    { y: 0.0, rx: 0.098, rzF: 0.112, rzB: 0.152, cz: -0.008, ridge: 0.02 },
    { y: 0.065, rx: 0.106, rzF: 0.128, rzB: 0.128, cz: 0.0, ridge: 0.022 },
    { y: 0.135, rx: 0.102, rzF: 0.118, rzB: 0.115, cz: 0.0, ridge: 0.016 },
    { y: 0.195, rx: 0.072, rzF: 0.085, rzB: 0.085, cz: -0.004, ridge: 0.01 },
    { y: 0.232, rx: 0.02, rzF: 0.032, rzB: 0.036, cz: -0.006, ridge: 0.005 },
  ];
  m.loft({
    profiles: domeStations.map((st) =>
      ellipseRingXZ(st.y * s, st.rx * s, st.rzF * s, st.rzB * s, 12, st.cz * s, st.ridge * s),
    ),
    caps: true,
    match: 'index',
    tag: 'helm-dome',
    label: 'helm-dome',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });

  // 2. Angular Gothic pointed visor beak protruding forward along +Z.
  const visorProfiles: Vec3[][] = [
    [
      [-0.082 * s, -0.042 * s, 0.055 * s],
      [0.0, -0.052 * s, 0.145 * s],
      [0.082 * s, -0.042 * s, 0.055 * s],
      [0.075 * s, -0.042 * s, 0.03 * s],
      [-0.075 * s, -0.042 * s, 0.03 * s],
    ],
    [
      [-0.095 * s, 0.018 * s, 0.065 * s],
      [0.0, 0.022 * s, 0.162 * s],
      [0.095 * s, 0.018 * s, 0.065 * s],
      [0.085 * s, 0.018 * s, 0.03 * s],
      [-0.085 * s, 0.018 * s, 0.03 * s],
    ],
    [
      [-0.088 * s, 0.058 * s, 0.07 * s],
      [0.0, 0.065 * s, 0.148 * s],
      [0.088 * s, 0.058 * s, 0.07 * s],
      [0.078 * s, 0.058 * s, 0.032 * s],
      [-0.078 * s, 0.058 * s, 0.032 * s],
    ],
  ];
  m.loft({
    profiles: visorProfiles,
    caps: true,
    match: 'index',
    tag: 'helm-visor',
    label: 'helm-visor',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });

  // 3. Narrow recessed dark eye slit beneath brow overhang.
  m.box({
    size: [0.155 * s, 0.017 * s, 0.045 * s],
    center: [0, 0.066 * s, 0.125 * s],
    tag: 'helm-eye-slit',
    label: 'helm-eye-slit',
    material: KIT_MATERIAL_SLOTS.knightLeather,
  });

  // 4. Aged-bronze Gothic medial crest fin & brow trim band.
  m.box({
    size: [0.016 * s, 0.036 * s, 0.175 * s],
    center: [0, 0.218 * s, -0.008 * s],
    tag: 'helm-crest',
    label: 'helm-crest',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });
  m.box({
    size: [0.185 * s, 0.014 * s, 0.042 * s],
    center: [0, 0.078 * s, 0.128 * s],
    tag: 'helm-brow-trim',
    label: 'helm-brow-trim',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });

  // 5. Armored bevor / gorget neck ring at base.
  m.cylinder({
    radiusTop: 0.088 * s,
    radiusBottom: 0.104 * s,
    height: 0.068 * s,
    radialSegments: 10,
    center: [0, -0.065 * s, 0.008 * s],
    tag: 'helm-gorget',
    label: 'helm-gorget',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });

  return finishKnightMesh(m, 'souls-knight-head', 36, 2.2);
}

/**
 * `mesh/souls-knight-body`: Articulated Gothic cuirass, asymmetric standing collar,
 * layered curved pauldrons, leather belt, and laminated tasset skirt.
 * Origin [0, 0, 0] sits at `spine_02` ([0, 1.32, 0] model space); spans y in [-0.52, +0.24].
 */
function buildKnightBody(scale: number): Result<MeshAsset, Error> {
  const m = model();
  const s = scale;

  // 1. Hourglass Gothic cuirass with medial breastplate ridge (y = -0.24 .. +0.19).
  const cuirassStations: readonly {
    y: number;
    rx: number;
    rzF: number;
    rzB: number;
    ridge: number;
  }[] = [
    { y: -0.24, rx: 0.145, rzF: 0.115, rzB: 0.108, ridge: 0.008 },
    { y: -0.14, rx: 0.155, rzF: 0.125, rzB: 0.118, ridge: 0.016 },
    { y: -0.02, rx: 0.185, rzF: 0.148, rzB: 0.132, ridge: 0.028 },
    { y: 0.1, rx: 0.205, rzF: 0.146, rzB: 0.136, ridge: 0.022 },
    { y: 0.185, rx: 0.155, rzF: 0.112, rzB: 0.112, ridge: 0.008 },
  ];
  m.loft({
    profiles: cuirassStations.map((st) =>
      ellipseRingXZ(st.y * s, st.rx * s, st.rzF * s, st.rzB * s, 12, 0, st.ridge * s),
    ),
    caps: true,
    match: 'index',
    tag: 'body-cuirass',
    label: 'body-cuirass',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });

  // 2. Central aged-bronze chest rib filigree & waist trim.
  m.box({
    size: [0.022 * s, 0.28 * s, 0.026 * s],
    center: [0, 0.01 * s, 0.162 * s],
    tag: 'body-chest-rib',
    label: 'body-chest-rib',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });

  // 3. Asymmetric high standing Gothic gorget collar protecting neck & left jawline.
  m.cylinder({
    radiusTop: 0.118 * s,
    radiusBottom: 0.135 * s,
    height: 0.08 * s,
    radialSegments: 10,
    center: [0, 0.2 * s, -0.005 * s],
    tag: 'body-gorget-base',
    label: 'body-gorget-base',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });
  // Elevated left high-collar shield plate (classic Souls asymmetric silhouette).
  m.box({
    size: [0.032 * s, 0.095 * s, 0.145 * s],
    center: [0.112 * s, 0.215 * s, 0.012 * s],
    tag: 'body-high-collar-l',
    label: 'body-high-collar-l',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });
  m.rotate(sel.tag('body-high-collar-l'), 'z', -14, [0.112 * s, 0.215 * s, 0.012 * s]);

  // 4. Layered curved shoulder pauldrons (left has taller haute-piece ridge).
  for (const side of [-1, 1] as const) {
    const sideName = side < 0 ? 'r' : 'l';
    for (let lame = 0; lame < 2; lame++) {
      const tag = `body-pauldron-${sideName}-${lame}`;
      const yOff = (0.145 - lame * 0.068) * s;
      const xOff = side * (0.215 + lame * 0.024) * s;
      const rTop = (0.092 - lame * 0.008) * s;
      const rBot = (0.115 - lame * 0.005) * s;
      m.cylinder({
        radiusTop: rTop,
        radiusBottom: rBot,
        height: 0.072 * s,
        radialSegments: 10,
        center: [0, 0, 0],
        tag,
        label: tag,
        material: KIT_MATERIAL_SLOTS.knightArmor,
      });
      m.scale(sel.tag(tag), [0.88, 1.0, 1.18], [0, 0, 0]);
      m.rotate(sel.tag(tag), 'z', side * (-26 - lame * 10), [0, 0, 0]);
      m.translate(sel.tag(tag), [xOff, yOff, 0]);
    }
    // Bronze pauldron trim ridge.
    const trimTag = `body-pauldron-trim-${sideName}`;
    m.box({
      size: [0.024 * s, 0.028 * s, 0.19 * s],
      center: [side * 0.215 * s, 0.188 * s, 0],
      tag: trimTag,
      label: trimTag,
      material: KIT_MATERIAL_SLOTS.knightTrim,
    });
    m.rotate(sel.tag(trimTag), 'z', side * -22, [side * 0.215 * s, 0.188 * s, 0]);
  }
  // Left shoulder haute-piece upright neck guard blade.
  m.box({
    size: [0.02 * s, 0.078 * s, 0.135 * s],
    center: [0.168 * s, 0.225 * s, 0],
    tag: 'body-haute-piece',
    label: 'body-haute-piece',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });
  m.rotate(sel.tag('body-haute-piece'), 'z', -18, [0.168 * s, 0.225 * s, 0]);

  // 5. Heavy dark leather sword belt + bronze buckle at waist (y = -0.24).
  m.cylinder({
    radiusTop: 0.158 * s,
    radiusBottom: 0.162 * s,
    height: 0.056 * s,
    radialSegments: 12,
    center: [0, -0.24 * s, 0],
    tag: 'body-belt',
    label: 'body-belt',
    material: KIT_MATERIAL_SLOTS.knightLeather,
  });
  m.scale(sel.tag('body-belt'), [1.0, 1.0, 0.82], [0, -0.24 * s, 0]);
  m.box({
    size: [0.068 * s, 0.064 * s, 0.032 * s],
    center: [0, -0.24 * s, 0.138 * s],
    tag: 'body-belt-buckle',
    label: 'body-belt-buckle',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });

  // 6. Flared chainmail / leather under-skirt & 4 laminated hip tasset plates (y = -0.26 .. -0.50).
  const skirtStations: readonly [number, number, number][] = [
    [-0.26, 0.155, 0.125],
    [-0.38, 0.185, 0.148],
    [-0.5, 0.21, 0.168],
  ];
  m.loft({
    profiles: skirtStations.map(([y, rx, rz]) => ellipseRingXZ(y * s, rx * s, rz * s, rz * s, 12)),
    caps: true,
    match: 'index',
    tag: 'body-underskirt',
    label: 'body-underskirt',
    material: KIT_MATERIAL_SLOTS.knightLeather,
  });

  const tassetConfigs: readonly { name: string; x: number; z: number; yawDeg: number; tiltAxis: 'x' | 'z'; tiltDeg: number }[] = [
    { name: 'fl', x: 0.105, z: 0.128, yawDeg: 22, tiltAxis: 'x', tiltDeg: -10 },
    { name: 'fr', x: -0.105, z: 0.128, yawDeg: -22, tiltAxis: 'x', tiltDeg: -10 },
    { name: 'sl', x: 0.175, z: 0.0, yawDeg: 90, tiltAxis: 'z', tiltDeg: 14 },
    { name: 'sr', x: -0.175, z: 0.0, yawDeg: -90, tiltAxis: 'z', tiltDeg: -14 },
  ];
  for (const t of tassetConfigs) {
    const tag = `body-tasset-${t.name}`;
    m.box({
      size: [0.135 * s, 0.21 * s, 0.026 * s],
      center: [0, 0, 0],
      tag,
      label: tag,
      material: KIT_MATERIAL_SLOTS.knightArmor,
    });
    if (t.tiltAxis === 'x') {
      m.rotate(sel.tag(tag), 'x', t.tiltDeg, [0, 0, 0]);
      m.rotate(sel.tag(tag), 'y', t.yawDeg, [0, 0, 0]);
    } else {
      m.rotate(sel.tag(tag), 'y', t.yawDeg, [0, 0, 0]);
      m.rotate(sel.tag(tag), 'z', t.tiltDeg, [0, 0, 0]);
    }
    m.translate(sel.tag(tag), [t.x * s, -0.37 * s, t.z * s]);
  }

  return finishKnightMesh(m, 'souls-knight-body', 38, 1.5);
}

/**
 * `mesh/souls-knight-cloak`: Tattered deep-crimson Gothic mantle and cloak.
 * Origin [0, 0, 0] sits at `cloak_01` ([0, 1.46, -0.14] model space);
 * drapes downward along -Y to y = -1.14 m with 5 jagged battle-torn swallowtail tatters.
 */
function buildKnightCloak(scale: number): Result<MeshAsset, Error> {
  const m = model();
  const s = scale;

  // 1. Draped shoulder cowl mantle wrapping slightly forward over clavicle clasps.
  m.box({
    size: [0.44 * s, 0.075 * s, 0.12 * s],
    center: [0, 0.03 * s, 0.03 * s],
    tag: 'cloak-mantle',
    label: 'cloak-mantle',
    material: KIT_MATERIAL_SLOTS.knightCloak,
  });

  // Aged-bronze shoulder mantle clasp medallions.
  for (const side of [-1, 1] as const) {
    const tag = `cloak-clasp-${side < 0 ? 'r' : 'l'}`;
    m.cylinder({
      radiusTop: 0.032 * s,
      radiusBottom: 0.036 * s,
      height: 0.022 * s,
      radialSegments: 8,
      center: [side * 0.165 * s, 0.045 * s, 0.085 * s],
      tag,
      label: tag,
      material: KIT_MATERIAL_SLOTS.knightTrim,
    });
    m.rotate(sel.tag(tag), 'x', 78, [side * 0.165 * s, 0.045 * s, 0.085 * s]);
  }

  // 2. Five vertical pleated cloak strips flaring downward into distinct tattered swallowtails.
  // Built as thin solid extruded-like loft panels so silhouette & backface lighting are crisp.
  const strips: readonly {
    id: string;
    xTop: number;
    xBot: number;
    wTop: number;
    wBot: number;
    len: number;
    zArch: number;
    thick: number;
  }[] = [
    { id: 'far-l', xTop: 0.18, xBot: 0.31, wTop: 0.095, wBot: 0.115, len: 1.06, zArch: 0.035, thick: 0.018 },
    { id: 'mid-l', xTop: 0.09, xBot: 0.155, wTop: 0.105, wBot: 0.125, len: 0.96, zArch: -0.015, thick: 0.018 },
    { id: 'center', xTop: 0.0, xBot: 0.0, wTop: 0.11, wBot: 0.135, len: 1.14, zArch: -0.045, thick: 0.02 },
    { id: 'mid-r', xTop: -0.09, xBot: -0.155, wTop: 0.105, wBot: 0.125, len: 0.99, zArch: -0.015, thick: 0.018 },
    { id: 'far-r', xTop: -0.18, xBot: -0.31, wTop: 0.095, wBot: 0.115, len: 1.09, zArch: 0.035, thick: 0.018 },
  ];

  const vSteps = 5;
  for (const st of strips) {
    const profiles: Vec3[][] = [];
    for (let i = 0; i <= vSteps; i++) {
      // Loft from bottom (t = 1) to top (t = 0) so Y increases along profiles -> standard outward winding.
      const t = 1.0 - i / vSteps;
      const y = -t * st.len * s;
      const xC = (st.xTop + (st.xBot - st.xTop) * t) * s;
      // Taper the bottom 25% of each strip into a sharp battle-torn tatter tip.
      const tipTaper = t > 0.74 ? Math.max(0.14, 1.0 - ((t - 0.74) / 0.26) * 0.86) : 1.0;
      const hw = (st.wTop + (st.wBot - st.wTop) * t) * 0.5 * tipTaper * s;
      const zC = (st.zArch - t * 0.12 - Math.sin(t * Math.PI) * 0.04) * s;
      const ht = st.thick * 0.5 * (t > 0.8 ? 0.65 : 1.0) * s;

      profiles.push([
        [xC - hw, y, zC - ht],
        [xC + hw, y, zC - ht],
        [xC + hw, y, zC + ht],
        [xC - hw, y, zC + ht],
      ]);
    }
    const tag = `cloak-strip-${st.id}`;
    m.loft({
      profiles,
      caps: true,
      match: 'index',
      tag,
      label: tag,
      material: KIT_MATERIAL_SLOTS.knightCloak,
    });
  }

  return finishKnightMesh(m, 'souls-knight-cloak', 42, 1.2);
}

/**
 * `mesh/souls-knight-limb`: Unit-length (1.0 m) armored Gothic limb segment along -Y
 * (`y in [-1.0, 0.0]`, proximal joint at [0, 0, 0]). Uniformly scaled by bone length
 * (or non-uniformly by [width, length, width]) to render armored upperarms, forearms, thighs, and greaves.
 */
function buildKnightLimbSegment(): Result<MeshAsset, Error> {
  const m = model();

  // 1. Articulated rounded joint cop / couter / poleyn cap at proximal origin y = 0.
  const capStations: readonly [number, number][] = [
    [-0.14, 0.2],
    [-0.04, 0.225],
    [0.04, 0.205],
    [0.11, 0.12],
  ];
  m.loft({
    profiles: capStations.map(([y, r]) => ellipseRingXZ(y, r, r * 1.08, r * 0.96, 10, 0, 0.025)),
    caps: true,
    match: 'index',
    tag: 'limb-joint-cap',
    label: 'limb-joint-cap',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });

  // 2. Main tapered Gothic plate armor tube (y = -0.94 .. -0.10) with sharp anterior ridge.
  const plateStations: readonly [number, number, number][] = [
    [-0.95, 0.155, 0.014],
    [-0.72, 0.178, 0.022],
    [-0.42, 0.205, 0.028],
    [-0.12, 0.212, 0.02],
  ];
  m.loft({
    profiles: plateStations.map(([y, r, ridge]) => ellipseRingXZ(y, r, r * 1.04, r * 0.98, 10, 0, ridge)),
    caps: true,
    match: 'index',
    tag: 'limb-plate',
    label: 'limb-plate',
    material: KIT_MATERIAL_SLOTS.knightArmor,
  });

  // 3. Dark leather binding straps around upper and lower articulation cuffs.
  m.cylinder({
    radiusTop: 0.186,
    radiusBottom: 0.18,
    height: 0.08,
    radialSegments: 10,
    center: [0, -0.26, 0],
    tag: 'limb-strap-upper',
    label: 'limb-strap-upper',
    material: KIT_MATERIAL_SLOTS.knightLeather,
  });
  m.cylinder({
    radiusTop: 0.168,
    radiusBottom: 0.16,
    height: 0.075,
    radialSegments: 10,
    center: [0, -0.82, 0],
    tag: 'limb-strap-lower',
    label: 'limb-strap-lower',
    material: KIT_MATERIAL_SLOTS.knightLeather,
  });

  // 4. Aged-bronze Gothic cuff & joint trim rings.
  m.cylinder({
    radiusTop: 0.222,
    radiusBottom: 0.218,
    height: 0.042,
    radialSegments: 10,
    center: [0, -0.11, 0],
    tag: 'limb-trim-top',
    label: 'limb-trim-top',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });
  m.cylinder({
    radiusTop: 0.162,
    radiusBottom: 0.158,
    height: 0.045,
    radialSegments: 10,
    center: [0, -0.94, 0],
    tag: 'limb-trim-bot',
    label: 'limb-trim-bot',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });

  return finishKnightMesh(m, 'souls-knight-limb', 38, 1.4);
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: KIT_PACKAGE_IDS.meshKnight,
  name: 'Souls Greatsword Player / Gothic Knight Meshes',
  parameters: [
    {
      name: 'knightScale',
      type: 'f32',
      default: 1.0,
      minimum: 0.8,
      maximum: 1.25,
    },
  ],
  build: ({ values }) => {
    const head = buildKnightHead(values.knightScale);
    if (!head.ok) return err(head.error);

    const body = buildKnightBody(values.knightScale);
    if (!body.ok) return err(body.error);

    const cloak = buildKnightCloak(values.knightScale);
    if (!cloak.ok) return err(cloak.error);

    const limb = buildKnightLimbSegment();
    if (!limb.ok) return err(limb.error);

    return ok({
      'mesh/souls-knight-head': head.value,
      'mesh/souls-knight-body': body.value,
      'mesh/souls-knight-cloak': cloak.value,
      'mesh/souls-knight-limb': limb.value,
    });
  },
});
