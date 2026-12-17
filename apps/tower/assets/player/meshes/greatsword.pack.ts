import { model, sel } from '@forgeax/engine/modeling';
import type { Model } from '@forgeax/engine/modeling';
import { definePack } from '@forgeax/engine/pack/source';
import { err, ok } from '@forgeax/engine/types';
import type { MeshAsset, Result } from '@forgeax/engine/types';
import { KIT_MATERIAL_SLOTS, KIT_PACKAGE_IDS } from '../contracts/package-guids.ts';
import { WEAPON_GRIP_CONTRACT } from '../contracts/rig-contract.ts';

type Vec3 = [number, number, number];

const WEAPON_MATERIAL_REFS = {
  [KIT_MATERIAL_SLOTS.swordBlade]: 'material/souls-sword-blade',
  [KIT_MATERIAL_SLOTS.swordGuard]: 'material/souls-sword-guard',
  [KIT_MATERIAL_SLOTS.swordGrip]: 'material/souls-sword-grip',
} as const;

function assertValid(m: Model, label: string): void {
  const report = m.validate();
  if (!report.pass) {
    const first = report.issues[0];
    throw new Error(
      `Mesh validation failed for ${label}: ${first?.code ?? 'unknown'} (${JSON.stringify(first ?? {})})`,
    );
  }
}

/**
 * 8-vertex fullered diamond cross-section in XZ at height `y` (outward-wound for +Y loft).
 * Edges lie along +/-X (`halfWidth`), flat faces along +/-Z (`ridgeDepth`), and
 * recessed central fuller channel (`fullerDepth <= ridgeDepth`) spans +/-`fullerHalfW`.
 */
function fulleredBladeRing(
  y: number,
  halfWidth: number,
  ridgeDepth: number,
  fullerDepth: number,
  fullerHalfW: number,
): Vec3[] {
  const fw = Math.min(fullerHalfW, halfWidth * 0.45);
  return [
    [halfWidth, y, 0.0], // +X cutting edge
    [fw, y, ridgeDepth], // +X +Z fuller ridge
    [0.0, y, fullerDepth], // 0 +Z fuller channel center
    [-fw, y, ridgeDepth], // -X +Z fuller ridge
    [-halfWidth, y, 0.0], // -X cutting edge
    [-fw, y, -ridgeDepth], // -X -Z fuller ridge
    [0.0, y, -fullerDepth], // 0 -Z fuller channel center
    [fw, y, -ridgeDepth], // +X -Z fuller ridge
  ];
}

/**
 * `mesh/souls-claymore-2h`: 1.68 m Two-Handed Gothic Claymore Greatsword.
 * Strictly aligned to `WEAPON_GRIP_CONTRACT`:
 *   - Local +Y runs from pommel (y = -0.24 m) to razor blade tip (y = +1.44 m), total = 1.68 m.
 *   - Origin [0, 0, 0] is the primary right-hand upper grip point inside `weapon_r`.
 *   - `leftGripAnchorLocal` ([0, -0.20, 0]) sits on the lower wrapped leather grip.
 *   - `bladeBaseLocal` ([0, +0.14, 0]) sits just above the crossguard on the ricasso.
 *   - `bladeTipLocal` ([0, +1.44, 0]) sits exactly at the spear point.
 */
function buildClaymoreGreatsword(scale: number): Result<MeshAsset, Error> {
  const m = model();
  const s = scale;

  const bladeTipY = WEAPON_GRIP_CONTRACT.bladeTipLocal[1] * s; // 1.44 m
  const bladeStartY = (WEAPON_GRIP_CONTRACT.bladeTipLocal[1] - WEAPON_GRIP_CONTRACT.bladeLengthM) * s; // 0.12 m
  const pommelBottomY = (bladeTipY - WEAPON_GRIP_CONTRACT.totalLengthM * s); // -0.24 m
  const guardHalfSpan = WEAPON_GRIP_CONTRACT.crossguardWidthM * 0.5 * s; // 0.17 m

  // 1. Faceted Gothic counterweight pommel (y in [-0.24, -0.19]).
  const pommelStations: readonly [number, number, number][] = [
    [pommelBottomY, 0.01, 0.01],
    [pommelBottomY + 0.015 * s, 0.032 * s, 0.025 * s],
    [pommelBottomY + 0.034 * s, 0.034 * s, 0.026 * s],
    [pommelBottomY + 0.05 * s, 0.018 * s, 0.015 * s],
  ];
  m.loft({
    profiles: pommelStations.map(([y, rx, rz]) => [
      [rx, y, 0],
      [rx * 0.707, y, rz * 0.707],
      [0, y, rz],
      [-rx * 0.707, y, rz * 0.707],
      [-rx, y, 0],
      [-rx * 0.707, y, -rz * 0.707],
      [0, y, -rz],
      [rx * 0.707, y, -rz * 0.707],
    ]),
    caps: true,
    match: 'index',
    tag: 'sword-pommel',
    label: 'sword-pommel',
    material: KIT_MATERIAL_SLOTS.swordGuard,
  });

  // 2. Wrapped two-handed leather grip (y in [-0.195, +0.095], covering right hand 0.0 & left hand -0.20).
  const gripStations: readonly [number, number, number][] = [
    [-0.195 * s, 0.018 * s, 0.014 * s],
    [-0.13 * s, 0.019 * s, 0.015 * s],
    [-0.08 * s, 0.023 * s, 0.018 * s], // central leather waist riser between hands
    [-0.03 * s, 0.02 * s, 0.015 * s],
    [0.05 * s, 0.022 * s, 0.017 * s],
    [0.095 * s, 0.024 * s, 0.018 * s],
  ];
  m.loft({
    profiles: gripStations.map(([y, rx, rz]) => [
      [rx, y, 0],
      [rx * 0.707, y, rz * 0.707],
      [0, y, rz],
      [-rx * 0.707, y, rz * 0.707],
      [-rx, y, 0],
      [-rx * 0.707, y, -rz * 0.707],
      [0, y, -rz],
      [rx * 0.707, y, -rz * 0.707],
    ]),
    caps: true,
    match: 'index',
    tag: 'sword-grip',
    label: 'sword-grip',
    material: KIT_MATERIAL_SLOTS.swordGrip,
  });

  // Bronze grip ferrule collars at upper & lower ends.
  m.cylinder({
    radiusTop: 0.026 * s,
    radiusBottom: 0.024 * s,
    height: 0.018 * s,
    radialSegments: 8,
    center: [0, 0.088 * s, 0],
    tag: 'sword-ferrule-top',
    label: 'sword-ferrule-top',
    material: KIT_MATERIAL_SLOTS.swordGuard,
  });
  m.cylinder({
    radiusTop: 0.021 * s,
    radiusBottom: 0.023 * s,
    height: 0.016 * s,
    radialSegments: 8,
    center: [0, -0.188 * s, 0],
    tag: 'sword-ferrule-bot',
    label: 'sword-ferrule-bot',
    material: KIT_MATERIAL_SLOTS.swordGuard,
  });

  // 3. Swept Gothic Claymore Crossguard (quillons angled gently forward toward +Y, span = 0.34 m).
  // Central ecusson block & triangular blade-hugging langet collar.
  m.box({
    size: [0.095 * s, 0.042 * s, 0.044 * s],
    center: [0, 0.105 * s, 0],
    tag: 'sword-guard-hub',
    label: 'sword-guard-hub',
    material: KIT_MATERIAL_SLOTS.swordGuard,
  });
  m.box({
    size: [0.048 * s, 0.064 * s, 0.036 * s],
    center: [0, 0.132 * s, 0],
    tag: 'sword-guard-langet',
    label: 'sword-guard-langet',
    material: KIT_MATERIAL_SLOTS.swordGuard,
  });

  // Swept left & right quillon arms with classic Claymore quatrefoil tips.
  for (const side of [-1, 1] as const) {
    const sideName = side < 0 ? 'r' : 'l';
    const armLen = guardHalfSpan - 0.03 * s;
    const armTag = `sword-quillon-${sideName}`;
    m.box({
      size: [armLen, 0.024 * s, 0.028 * s],
      center: [0, 0, 0],
      tag: armTag,
      label: armTag,
      material: KIT_MATERIAL_SLOTS.swordGuard,
    });
    // Angle quillons slightly upward (+14 deg) toward blade tip in classic Claymore fashion.
    m.rotate(sel.tag(armTag), 'z', side * 14, [0, 0, 0]);
    m.translate(sel.tag(armTag), [side * (0.042 * s + armLen * 0.45), 0.122 * s, 0]);

    // Decorative quatrefoil finial diamond at quillon tip.
    const tipTag = `sword-quillon-tip-${sideName}`;
    m.box({
      size: [0.034 * s, 0.034 * s, 0.024 * s],
      center: [0, 0, 0],
      tag: tipTag,
      label: tipTag,
      material: KIT_MATERIAL_SLOTS.swordGuard,
    });
    m.rotate(sel.tag(tipTag), 'z', 45, [0, 0, 0]);
    m.translate(sel.tag(tipTag), [side * (guardHalfSpan - 0.008 * s), 0.142 * s, 0]);
  }

  // 4. Fullered diamond-section double-edged blade (y in [0.12, 1.44], length = 1.32 m).
  const bladeStations: readonly {
    y: number;
    hw: number;
    ridgeZ: number;
    fullerZ: number;
    fullerW: number;
  }[] = [
    // Ricasso base above guard (thick, unfullered).
    { y: bladeStartY, hw: 0.044 * s, ridgeZ: 0.0115 * s, fullerZ: 0.011 * s, fullerW: 0.015 * s },
    // Fuller channel begins cleanly above ricasso.
    { y: bladeStartY + 0.07 * s, hw: 0.043 * s, ridgeZ: 0.011 * s, fullerZ: 0.006 * s, fullerW: 0.014 * s },
    { y: bladeStartY + 0.36 * s, hw: 0.04 * s, ridgeZ: 0.0102 * s, fullerZ: 0.0052 * s, fullerW: 0.0125 * s },
    { y: bladeStartY + 0.68 * s, hw: 0.036 * s, ridgeZ: 0.0092 * s, fullerZ: 0.0048 * s, fullerW: 0.0105 * s },
    // Fuller fades out into strong solid diamond medial spine for thrusting stiffness.
    { y: bladeStartY + 0.9 * s, hw: 0.032 * s, ridgeZ: 0.0085 * s, fullerZ: 0.0082 * s, fullerW: 0.008 * s },
    { y: bladeStartY + 1.12 * s, hw: 0.024 * s, ridgeZ: 0.0068 * s, fullerZ: 0.0072 * s, fullerW: 0.005 * s },
    { y: bladeStartY + 1.25 * s, hw: 0.012 * s, ridgeZ: 0.0042 * s, fullerZ: 0.0046 * s, fullerW: 0.0025 * s },
    // Razor spear point at exact bladeTipLocal y = 1.44 m.
    { y: bladeTipY, hw: 0.0012 * s, ridgeZ: 0.0008 * s, fullerZ: 0.001 * s, fullerW: 0.0004 * s },
  ];

  m.loft({
    profiles: bladeStations.map((st) =>
      fulleredBladeRing(st.y, st.hw, st.ridgeZ, st.fullerZ, st.fullerW),
    ),
    caps: true,
    match: 'index',
    tag: 'sword-blade',
    label: 'sword-blade',
    material: KIT_MATERIAL_SLOTS.swordBlade,
  });

  m.markSharp(sel.edges.dihedral('>', 24));
  m.uv.project({ mode: 'box', scale: 1.5 });
  assertValid(m, 'mesh/souls-claymore-2h');

  const finished = m.finish({
    key: 'souls-claymore-2h',
    packageId: KIT_PACKAGE_IDS.materials,
    materials: WEAPON_MATERIAL_REFS,
    normals: { mode: 'weighted' },
  });
  if (!finished.ok) {
    return err(new Error(`souls-claymore-2h: ${finished.error.message}`));
  }
  return ok(finished.value['mesh/souls-claymore-2h'] as MeshAsset);
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: KIT_PACKAGE_IDS.meshWeapon,
  name: 'Souls Greatsword Player / 1.68 m Claymore Greatsword',
  parameters: [
    {
      name: 'weaponScale',
      type: 'f32',
      default: 1.0,
      minimum: 0.85,
      maximum: 1.2,
    },
  ],
  build: ({ values }) => {
    const sword = buildClaymoreGreatsword(values.weaponScale);
    if (!sword.ok) return err(sword.error);
    return ok({
      'mesh/souls-claymore-2h': sword.value,
    });
  },
});
