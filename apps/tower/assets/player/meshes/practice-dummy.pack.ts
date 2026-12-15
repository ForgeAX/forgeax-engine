import { model, sel } from '@forgeax/engine/modeling';
import type { Model } from '@forgeax/engine/modeling';
import { definePack } from '@forgeax/engine/pack/source';
import { err, ok } from '@forgeax/engine/types';
import type { MeshAsset, Result } from '@forgeax/engine/types';
import { KIT_MATERIAL_SLOTS, KIT_PACKAGE_IDS } from '../contracts/package-guids.ts';

type Vec3 = [number, number, number];

const DUMMY_MATERIAL_REFS = {
  [KIT_MATERIAL_SLOTS.dummyIron]: 'material/souls-dummy-iron',
  [KIT_MATERIAL_SLOTS.dummyWood]: 'material/souls-dummy-wood',
  [KIT_MATERIAL_SLOTS.knightTrim]: 'material/souls-knight-trim',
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

function finishDummyMesh(
  m: Model,
  key: string,
  sharpAngleDeg = 36,
  uvScale = 1.4,
): Result<MeshAsset, Error> {
  m.markSharp(sel.edges.dihedral('>', sharpAngleDeg));
  m.uv.project({ mode: 'box', scale: uvScale });
  assertValid(m, `mesh/${key}`);
  const finished = m.finish({
    key,
    packageId: KIT_PACKAGE_IDS.materials,
    materials: DUMMY_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) {
    return err(new Error(`${key}: ${finished.error.message}`));
  }
  return ok(finished.value[`mesh/${key}`] as MeshAsset);
}

function ringXZ(y: number, rx: number, rz: number, segments: number): Vec3[] {
  const pts: Vec3[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * TWO_PI;
    pts.push([Math.cos(a) * rx, y, Math.sin(a) * rz]);
  }
  return pts;
}

/**
 * `mesh/souls-practice-dummy`: Iron-armored Gothic training pell dummy.
 * Origin [0, 0, 0] rests on the floor; torso lock socket aligns to y = 1.35 m,
 * head lock socket aligns to y = 1.75 m, total height = 1.90 m.
 */
function buildPracticeDummy(scale: number): Result<MeshAsset, Error> {
  const m = model();
  const s = scale;

  // 1. Heavy cruciform oak timber base with iron end brackets (y in [0, 0.10]).
  m.box({
    size: [0.88 * s, 0.095 * s, 0.16 * s],
    center: [0, 0.048 * s, 0],
    tag: 'dummy-base-x',
    label: 'dummy-base-x',
    material: KIT_MATERIAL_SLOTS.dummyWood,
  });
  m.box({
    size: [0.16 * s, 0.095 * s, 0.88 * s],
    center: [0, 0.048 * s, 0],
    tag: 'dummy-base-z',
    label: 'dummy-base-z',
    material: KIT_MATERIAL_SLOTS.dummyWood,
  });
  // Iron base hub collar & diagonal timber braces.
  m.cylinder({
    radiusTop: 0.155 * s,
    radiusBottom: 0.185 * s,
    height: 0.14 * s,
    radialSegments: 8,
    center: [0, 0.13 * s, 0],
    tag: 'dummy-base-collar',
    label: 'dummy-base-collar',
    material: KIT_MATERIAL_SLOTS.dummyIron,
  });

  // 2. Central vertical oak training pell post (y = 0.08 .. 1.66).
  m.cylinder({
    radiusTop: 0.082 * s,
    radiusBottom: 0.098 * s,
    height: 1.58 * s,
    radialSegments: 10,
    center: [0, 0.87 * s, 0],
    tag: 'dummy-post',
    label: 'dummy-post',
    material: KIT_MATERIAL_SLOTS.dummyWood,
  });

  // 3. Riveted dark-iron armored torso cuirass barrel (y = 0.96 .. 1.56, centered on y = 1.35 socket).
  const torsoStations: readonly [number, number, number][] = [
    [0.96, 0.165, 0.135],
    [1.14, 0.195, 0.155],
    [1.36, 0.24, 0.185],
    [1.54, 0.215, 0.165],
    [1.59, 0.145, 0.125],
  ];
  m.loft({
    profiles: torsoStations.map(([y, rx, rz]) => ringXZ(y * s, rx * s, rz * s, 12)),
    caps: true,
    match: 'index',
    tag: 'dummy-cuirass',
    label: 'dummy-cuirass',
    material: KIT_MATERIAL_SLOTS.dummyIron,
  });

  // Iron chest reinforcing bands & aged-bronze target emblem on front (+Z) at y = 1.35 m.
  m.cylinder({
    radiusTop: 0.246 * s,
    radiusBottom: 0.242 * s,
    height: 0.045 * s,
    radialSegments: 12,
    center: [0, 1.35 * s, 0],
    tag: 'dummy-chest-band',
    label: 'dummy-chest-band',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });
  m.scale(sel.tag('dummy-chest-band'), [1.0, 1.0, 0.78], [0, 1.35 * s, 0]);
  m.cylinder({
    radiusTop: 0.188 * s,
    radiusBottom: 0.182 * s,
    height: 0.045 * s,
    radialSegments: 12,
    center: [0, 1.06 * s, 0],
    tag: 'dummy-waist-band',
    label: 'dummy-waist-band',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });
  m.scale(sel.tag('dummy-waist-band'), [1.0, 1.0, 0.8], [0, 1.06 * s, 0]);

  // 4. Broad oak cross-spar arms + iron training pauldrons (y = 1.43).
  m.box({
    size: [0.92 * s, 0.105 * s, 0.105 * s],
    center: [0, 1.43 * s, 0],
    tag: 'dummy-arm-spar',
    label: 'dummy-arm-spar',
    material: KIT_MATERIAL_SLOTS.dummyWood,
  });
  for (const side of [-1, 1] as const) {
    const tag = `dummy-pauldron-${side < 0 ? 'r' : 'l'}`;
    m.cylinder({
      radiusTop: 0.095 * s,
      radiusBottom: 0.125 * s,
      height: 0.11 * s,
      radialSegments: 10,
      center: [0, 0, 0],
      tag,
      label: tag,
      material: KIT_MATERIAL_SLOTS.dummyIron,
    });
    m.rotate(sel.tag(tag), 'z', side * -28, [0, 0, 0]);
    m.translate(sel.tag(tag), [side * 0.285 * s, 1.46 * s, 0]);

    const capTag = `dummy-arm-cap-${side < 0 ? 'r' : 'l'}`;
    m.box({
      size: [0.06 * s, 0.13 * s, 0.13 * s],
      center: [side * 0.45 * s, 1.43 * s, 0],
      tag: capTag,
      label: capTag,
      material: KIT_MATERIAL_SLOTS.dummyIron,
    });
  }

  // 5. Cylindrical flat-top Gothic iron Great Helm head (y = 1.60 .. 1.90, centered on y = 1.75 socket).
  m.cylinder({
    radiusTop: 0.125 * s,
    radiusBottom: 0.136 * s,
    height: 0.285 * s,
    radialSegments: 12,
    center: [0, 1.755 * s, 0],
    tag: 'dummy-helm',
    label: 'dummy-helm',
    material: KIT_MATERIAL_SLOTS.dummyIron,
  });
  // Aged-bronze Gothic cruciform faceplate strips on front (+Z) of the great helm.
  m.box({
    size: [0.026 * s, 0.24 * s, 0.028 * s],
    center: [0, 1.755 * s, 0.132 * s],
    tag: 'dummy-helm-cross-v',
    label: 'dummy-helm-cross-v',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });
  m.box({
    size: [0.21 * s, 0.028 * s, 0.028 * s],
    center: [0, 1.775 * s, 0.13 * s],
    tag: 'dummy-helm-cross-h',
    label: 'dummy-helm-cross-h',
    material: KIT_MATERIAL_SLOTS.knightTrim,
  });

  return finishDummyMesh(m, 'souls-practice-dummy', 36, 1.4);
}

/**
 * `mesh/souls-dummy-sword`: Heavy timber & iron-banded practice greatsword
 * swung by the Practice Dummy during timed telegraph/block drills.
 * Origin [0, 0, 0] at grip; total length 1.55 m (y in [-0.20, +1.35]).
 */
function buildPracticeDummySword(scale: number): Result<MeshAsset, Error> {
  const m = model();
  const s = scale;

  // Iron counterweight pommel.
  m.cylinder({
    radiusTop: 0.028 * s,
    radiusBottom: 0.022 * s,
    height: 0.055 * s,
    radialSegments: 8,
    center: [0, -0.175 * s, 0],
    tag: 'dsword-pommel',
    label: 'dsword-pommel',
    material: KIT_MATERIAL_SLOTS.dummyIron,
  });

  // Wooden grip.
  m.cylinder({
    radiusTop: 0.022 * s,
    radiusBottom: 0.02 * s,
    height: 0.26 * s,
    radialSegments: 8,
    center: [0, -0.025 * s, 0],
    tag: 'dsword-grip',
    label: 'dsword-grip',
    material: KIT_MATERIAL_SLOTS.dummyWood,
  });

  // Heavy straight iron crossguard.
  m.box({
    size: [0.3 * s, 0.036 * s, 0.042 * s],
    center: [0, 0.11 * s, 0],
    tag: 'dsword-guard',
    label: 'dsword-guard',
    material: KIT_MATERIAL_SLOTS.dummyIron,
  });

  // Thick tapered timber practice blade (y in [0.12, 1.35]).
  const bladeStations: readonly [number, number, number][] = [
    [0.12, 0.048, 0.018],
    [0.62, 0.044, 0.017],
    [1.1, 0.036, 0.014],
    [1.35, 0.012, 0.008],
  ];
  m.loft({
    profiles: bladeStations.map(([y, hw, hd]) => [
      [hw * s, y * s, 0],
      [0, y * s, hd * s],
      [-hw * s, y * s, 0],
      [0, y * s, -hd * s],
    ]),
    caps: true,
    match: 'index',
    tag: 'dsword-blade',
    label: 'dsword-blade',
    material: KIT_MATERIAL_SLOTS.dummyWood,
  });

  // Three iron reinforcement bands along the timber practice blade.
  for (const [idx, by] of [0.32, 0.72, 1.08].entries()) {
    const tag = `dsword-band-${idx}`;
    m.box({
      size: [0.096 * s, 0.034 * s, 0.038 * s],
      center: [0, by * s, 0],
      tag,
      label: tag,
      material: KIT_MATERIAL_SLOTS.dummyIron,
    });
  }

  return finishDummyMesh(m, 'souls-dummy-sword', 32, 1.4);
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: KIT_PACKAGE_IDS.meshDummy,
  name: 'Souls Greatsword Player / Practice Dummy Meshes',
  parameters: [
    {
      name: 'dummyScale',
      type: 'f32',
      default: 1.0,
      minimum: 0.85,
      maximum: 1.2,
    },
  ],
  build: ({ values }) => {
    const dummy = buildPracticeDummy(values.dummyScale);
    if (!dummy.ok) return err(dummy.error);

    const sword = buildPracticeDummySword(values.dummyScale);
    if (!sword.ok) return err(sword.error);

    return ok({
      'mesh/souls-practice-dummy': dummy.value,
      'mesh/souls-dummy-sword': sword.value,
    });
  },
});
