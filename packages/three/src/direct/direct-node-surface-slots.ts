// Authored TSL surface slot layout, bridge material prop propagation, and WGSL fragment
// surface-assignment emission for DirectNodeSurface compilation.

import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import type { Material } from 'three/src/Three.Core.js';
import {
  cameraViewMatrix,
  Fn,
  float,
  outputStruct,
  anisotropy as tslAnisotropy,
  anisotropyB as tslAnisotropyB,
  property as tslProperty,
  sheen as tslSheen,
  sheenRoughness as tslSheenRoughness,
  specularColor as tslSpecularColor,
  specularF90 as tslSpecularF90,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';

export interface CustomMaterialHookFlags {
  readonly hasCustomSpecular: boolean;
  readonly hasCustomVariants: boolean;
  readonly hasCustomLightingModel: boolean;
}

export function detectCustomMaterialHooks(material: Material): CustomMaterialHookFlags {
  const rec = material as unknown as Record<string, unknown>;
  const hasCustomSpecular =
    typeof rec.setupSpecular === 'function' &&
    rec.setupSpecular !==
      (MeshStandardNodeMaterial.prototype as unknown as Record<string, unknown>).setupSpecular &&
    rec.setupSpecular !==
      (MeshPhysicalNodeMaterial.prototype as unknown as Record<string, unknown>).setupSpecular &&
    rec.setupSpecular !==
      (NodeMaterial.prototype as unknown as Record<string, unknown>).setupSpecular;
  const hasCustomVariants =
    typeof rec.setupVariants === 'function' &&
    rec.setupVariants !==
      (MeshStandardNodeMaterial.prototype as unknown as Record<string, unknown>).setupVariants &&
    rec.setupVariants !==
      (MeshPhysicalNodeMaterial.prototype as unknown as Record<string, unknown>).setupVariants &&
    rec.setupVariants !==
      (MeshBasicNodeMaterial.prototype as unknown as Record<string, unknown>).setupVariants &&
    rec.setupVariants !==
      (NodeMaterial.prototype as unknown as Record<string, unknown>).setupVariants;
  const hasCustomLightingModel =
    typeof rec.setupLightingModel === 'function' &&
    rec.setupLightingModel !==
      (MeshStandardNodeMaterial.prototype as unknown as Record<string, unknown>)
        .setupLightingModel &&
    rec.setupLightingModel !==
      (MeshPhysicalNodeMaterial.prototype as unknown as Record<string, unknown>)
        .setupLightingModel &&
    rec.setupLightingModel !==
      (MeshBasicNodeMaterial.prototype as unknown as Record<string, unknown>).setupLightingModel &&
    rec.setupLightingModel !==
      (NodeMaterial.prototype as unknown as Record<string, unknown>).setupLightingModel;
  return { hasCustomSpecular, hasCustomVariants, hasCustomLightingModel };
}

export interface AuthoredSlotMap {
  readonly unlit: boolean;
  readonly hasColor: boolean;
  readonly hasOpacity: boolean;
  readonly hasNormal: boolean;
  readonly hasPbr: boolean;
  readonly hasRoughness: boolean;
  readonly hasMetalness: boolean;
  readonly hasAo: boolean;
  readonly hasAlphaTest: boolean;
  readonly hasMask: boolean;
  readonly hasEmissive: boolean;
  readonly hasPosition: boolean;
  readonly hasCastShadow: boolean;
  readonly hasCustomFrag: boolean;
  readonly colorSlot: number;
  readonly normalSlot: number;
  readonly pbrSlot: number;
  readonly maskSlot: number;
  readonly emissiveSlot: number;
  readonly castShadowSlot: number;
  readonly specularSlot: number;
  readonly anisoSlot: number;
  readonly sheenSlot: number;
  readonly fragmentNode: unknown;
}

const BRIDGE_BASE_PROP_KEYS = [
  'color',
  'opacity',
  'alphaTest',
  'roughness',
  'metalness',
  'emissive',
  'emissiveIntensity',
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
  'side',
  'vertexColors',
  'transparent',
  'fog',
  'userData',
  'normalScale',
  'normalMapType',
] as const;

export function copyBaseMaterialProps(src: Material, dst: MeshBasicNodeMaterial): void {
  const s = src as unknown as Record<string, unknown>;
  const d = dst as unknown as Record<string, unknown>;
  for (let i = 0; i < BRIDGE_BASE_PROP_KEYS.length; i++) {
    const k = BRIDGE_BASE_PROP_KEYS[i] as string;
    if (s[k] !== undefined) d[k] = s[k];
  }
  if (d.normalMapType === undefined) d.normalMapType = 0; // TangentSpaceNormalMap
}

function buildColorSlotNode(
  rec: Record<string, unknown>,
  hasColor: boolean,
  hasOpacity: boolean,
): unknown {
  if (hasColor && hasOpacity) {
    const col = vec4(rec.colorNode as never) as unknown as {
      readonly xyz: unknown;
      readonly w: { mul(rhs: unknown): unknown };
    };
    return vec4(col.xyz as never, col.w.mul(float(rec.opacityNode as never)) as never);
  }
  if (hasColor) return vec4(rec.colorNode as never);
  return vec4(1.0, 1.0, 1.0, float(rec.opacityNode as never));
}

function buildPbrSlotNode(
  rec: Record<string, unknown>,
  flags: {
    readonly hasRoughness: boolean;
    readonly hasMetalness: boolean;
    readonly hasAo: boolean;
    readonly hasAlphaTest: boolean;
  },
): unknown {
  return vec4(
    flags.hasRoughness ? float(rec.roughnessNode as never) : float(-1.0),
    flags.hasMetalness ? float(rec.metalnessNode as never) : float(-1.0),
    flags.hasAo ? float(rec.aoNode as never) : float(-1.0),
    flags.hasAlphaTest ? float(rec.alphaTestNode as never) : float(-1.0),
  );
}

function extractMrtOutputNodes(rec: Record<string, unknown>): Record<string, unknown> | undefined {
  const mrtObj = rec.mrtNode as
    | { readonly outputNodes?: Record<string, unknown> }
    | null
    | undefined;
  if (mrtObj == null || typeof mrtObj !== 'object') return undefined;
  const out = mrtObj.outputNodes;
  return out != null && typeof out === 'object' ? out : undefined;
}

function resolveEffectiveSurfaceRec(rec: Record<string, unknown>): Record<string, unknown> {
  const mrtOut = extractMrtOutputNodes(rec);
  if (mrtOut === undefined) return rec;
  return {
    ...rec,
    colorNode: rec.colorNode ?? mrtOut.output ?? mrtOut.diffuseColor,
    normalNode: rec.normalNode ?? mrtOut.normal,
    roughnessNode: rec.roughnessNode ?? mrtOut.roughness,
    metalnessNode: rec.metalnessNode ?? mrtOut.metalness,
    emissiveNode: rec.emissiveNode ?? mrtOut.emissive,
  };
}

function buildCustomFragSlotLayout(
  rec: Record<string, unknown>,
  customFrag: unknown,
  hasPosition: boolean,
  hasCastShadow: boolean,
): AuthoredSlotMap {
  const members: unknown[] = [vec4(customFrag as never)];
  let castShadowSlot = -1;
  let maskSlot = -1;
  const hasMask = rec.maskNode != null;
  if (hasCastShadow) {
    castShadowSlot = members.length;
    members.push(vec4(rec.castShadowNode as never));
  }
  if (hasMask) {
    maskSlot = members.length;
    members.push(vec4(float(rec.maskNode as never), 0.0, 0.0, 0.0));
  }
  return {
    unlit: true,
    hasColor: true,
    hasOpacity: true,
    hasNormal: false,
    hasPbr: false,
    hasRoughness: false,
    hasMetalness: false,
    hasAo: false,
    hasAlphaTest: false,
    hasMask,
    hasEmissive: false,
    hasPosition,
    hasCastShadow,
    hasCustomFrag: true,
    colorSlot: 0,
    normalSlot: -1,
    pbrSlot: -1,
    maskSlot,
    emissiveSlot: -1,
    castShadowSlot,
    specularSlot: -1,
    anisoSlot: -1,
    sheenSlot: -1,
    fragmentNode: outputStruct(...(members as [never, ...never[]])),
  };
}

function appendCustomHookSlots(
  material: Material,
  rec: Record<string, unknown>,
  hooks: CustomMaterialHookFlags,
  members: unknown[],
): { readonly specularSlot: number; readonly anisoSlot: number; readonly sheenSlot: number } {
  let specularSlot = -1;
  let anisoSlot = -1;
  let sheenSlot = -1;
  if (hooks.hasCustomSpecular) {
    try {
      const specNode = Fn(() => {
        tslSpecularColor.assign(vec3(-1.0, -1.0, -1.0));
        tslSpecularF90.assign(float(-1.0));
        (rec.setupSpecular as () => void).call(material);
        return vec4(tslSpecularColor, tslSpecularF90);
      })();
      specularSlot = members.length;
      members.push(specNode);
    } catch {
      // Fall back to standard specular if custom setupSpecular requires unavailable builder context.
    }
  }
  if (hooks.hasCustomVariants) {
    try {
      const sheenOutProp = tslProperty('vec4', 'variantsSheenOut');
      const anisoNode = Fn(() => {
        tslAnisotropy.assign(float(-1.0));
        tslAnisotropyB.assign(vec3(0.0, 0.0, 0.0));
        tslSheen.assign(vec3(-1.0, -1.0, -1.0));
        tslSheenRoughness.assign(float(-1.0));
        (rec.setupVariants as (builder: unknown) => void).call(material, { material });
        sheenOutProp.assign(vec4(tslSheen, tslSheenRoughness));
        const bWorld = (
          vec4(tslAnisotropyB as never, 0.0).mul(cameraViewMatrix) as unknown as { xyz: unknown }
        ).xyz;
        return vec4(bWorld as never, tslAnisotropy);
      })();
      anisoSlot = members.length;
      members.push(anisoNode);
      sheenSlot = members.length;
      members.push(sheenOutProp);
    } catch {
      // Fall back to standard variants if custom setupVariants requires unavailable builder context.
    }
  }
  return { specularSlot, anisoSlot, sheenSlot };
}

export function buildAuthoredSlotLayout(material: Material): AuthoredSlotMap {
  const rec = material as unknown as Record<string, unknown>;
  const customFrag = rec.fragmentNode ?? rec.outputNode;
  const hasPosition = rec.positionNode != null;
  const hasCastShadow = rec.castShadowNode != null;

  if (customFrag != null) {
    return buildCustomFragSlotLayout(rec, customFrag, hasPosition, hasCastShadow);
  }

  const effectiveRec = resolveEffectiveSurfaceRec(rec);
  const hooks = detectCustomMaterialHooks(material);
  const hasColor = effectiveRec.colorNode != null;
  const hasOpacity = effectiveRec.opacityNode != null;
  const hasNormal = effectiveRec.normalNode != null;
  const hasRoughness = effectiveRec.roughnessNode != null;
  const hasMetalness = effectiveRec.metalnessNode != null;
  const hasAo = effectiveRec.aoNode != null;
  const hasAlphaTest = effectiveRec.alphaTestNode != null;
  const hasMask = effectiveRec.maskNode != null;
  const hasPbr = hasRoughness || hasMetalness || hasAo || hasAlphaTest;
  const hasEmissive = effectiveRec.emissiveNode != null;

  const members: unknown[] = [];
  let colorSlot = -1;
  let normalSlot = -1;
  let pbrSlot = -1;
  let maskSlot = -1;
  let emissiveSlot = -1;
  let castShadowSlot = -1;

  if (hasColor || hasOpacity) {
    colorSlot = members.length;
    members.push(buildColorSlotNode(effectiveRec, hasColor, hasOpacity));
  }
  if (hasNormal) {
    normalSlot = members.length;
    const worldN = (
      vec4(effectiveRec.normalNode as never, 0.0).mul(cameraViewMatrix) as unknown as {
        xyz: { normalize(): unknown };
      }
    ).xyz.normalize();
    members.push(vec4(worldN as never, 0.0));
  }
  if (hasPbr) {
    pbrSlot = members.length;
    members.push(
      buildPbrSlotNode(effectiveRec, { hasRoughness, hasMetalness, hasAo, hasAlphaTest }),
    );
  }
  if (hasMask) {
    maskSlot = members.length;
    members.push(vec4(float(effectiveRec.maskNode as never), 0.0, 0.0, 0.0));
  }
  if (hasEmissive) {
    emissiveSlot = members.length;
    members.push(
      vec4((vec4(effectiveRec.emissiveNode as never) as { xyz: unknown }).xyz as never, 1.0),
    );
  }
  if (hasCastShadow) {
    castShadowSlot = members.length;
    members.push(vec4(rec.castShadowNode as never));
  }
  const { specularSlot, anisoSlot, sheenSlot } = appendCustomHookSlots(
    material,
    rec,
    hooks,
    members,
  );
  if (members.length === 0) members.push(vec4(1.0, 1.0, 1.0, 1.0));

  return {
    unlit: material.type === 'MeshBasicMaterial' || material.type === 'MeshBasicNodeMaterial',
    hasColor,
    hasOpacity,
    hasNormal,
    hasPbr,
    hasRoughness,
    hasMetalness,
    hasAo,
    hasAlphaTest,
    hasMask,
    hasEmissive,
    hasPosition,
    hasCastShadow,
    hasCustomFrag: false,
    colorSlot,
    normalSlot,
    pbrSlot,
    maskSlot,
    emissiveSlot,
    castShadowSlot,
    specularSlot,
    anisoSlot,
    sheenSlot,
    fragmentNode: outputStruct(...(members as [never, ...never[]])),
  };
}

function appendHijackedSlotResets(
  lines: string[],
  slots: AuthoredSlotMap,
  hijackedStdSlots: readonly [boolean, boolean, boolean, boolean, boolean],
): void {
  // Reset any standard PBR channels whose underlying texture slot (0..4) was reused
  // to carry an unrelated TSL texture rather than an authored map/normalMap/mrMap/emissiveMap/aoMap.
  // Must run BEFORE forgeax_tsl_eval so TSL nodes reading `n`/`base` see uncorrupted values.
  if (hijackedStdSlots[0] && !slots.hasColor) {
    lines.push('  base = u_mat.albedo.rgb * in.tint.rgb * v_col;');
    if (!slots.hasOpacity) {
      lines.push('  alpha = clamp(u_mat.albedo.a * in.tint.a, 0.0, 1.0);');
    }
  }
  if (hijackedStdSlots[1] && !slots.hasNormal) {
    lines.push('  n = geom_n;');
  }
  if (hijackedStdSlots[2]) {
    if (!slots.hasRoughness) lines.push('  roughness = clamp(u_mat.pbr_params.x, 0.045, 1.0);');
    if (!slots.hasMetalness) lines.push('  metallic = clamp(u_mat.pbr_params.y, 0.0, 1.0);');
  }
  if (hijackedStdSlots[3] && !slots.hasEmissive) {
    lines.push('  emissive = u_mat.emissive_occ.rgb;');
  }
  if (hijackedStdSlots[4] && !slots.hasAo) {
    lines.push('  ao = 1.0;');
  }
}

function appendPbrAndMaskAssignments(lines: string[], slots: AuthoredSlotMap): void {
  if (slots.pbrSlot >= 0) {
    const m = `tsl_out.m${slots.pbrSlot}`;
    if (slots.hasRoughness) lines.push(`  roughness = clamp(${m}.x, 0.045, 1.0);`);
    if (slots.hasMetalness) lines.push(`  metallic = clamp(${m}.y, 0.0, 1.0);`);
    if (slots.hasAo) lines.push(`  ao = clamp(${m}.z, 0.0, 1.0);`);
    if (slots.hasAlphaTest) {
      lines.push(`  alpha_cutoff = ${m}.w;`);
      lines.push('  if ((mat_flags & 512u) == 0u && alpha <= alpha_cutoff) { discard; }');
    }
  }
  if (slots.hasMask && slots.maskSlot >= 0) {
    lines.push(`  if (tsl_out.m${slots.maskSlot}.x < 0.5) { discard; }`);
  }
  if (slots.hasEmissive && slots.emissiveSlot >= 0) {
    lines.push(`  emissive = tsl_out.m${slots.emissiveSlot}.rgb;`);
  }
}

export function buildFsSurfaceAssignments(
  slots: AuthoredSlotMap,
  callArgs: readonly string[],
  hijackedStdSlots?: readonly [boolean, boolean, boolean, boolean, boolean],
): string {
  const lines: string[] = [];
  if (hijackedStdSlots !== undefined && !slots.hasCustomFrag) {
    appendHijackedSlotResets(lines, slots, hijackedStdSlots);
  }
  lines.push(`  let tsl_out = forgeax_tsl_eval(${callArgs.join(', ')});`);
  if (slots.hasCustomFrag) {
    if (slots.hasMask && slots.maskSlot >= 0) {
      lines.push(`  if (tsl_out.m${slots.maskSlot}.x < 0.5) { discard; }`);
    }
    lines.push('  base = tsl_out.m0.rgb;');
    lines.push('  alpha = clamp(tsl_out.m0.a, 0.0, 1.0);');
    return lines.join('\n');
  }
  if (slots.colorSlot >= 0) {
    const m = `tsl_out.m${slots.colorSlot}`;
    if (slots.hasColor) lines.push(`  base = ${m}.rgb * in.tint.rgb * v_col;`);
    if (slots.hasOpacity) {
      lines.push(`  alpha = clamp(${m}.a * in.tint.a, 0.0, 1.0);`);
    } else if (slots.hasColor) {
      lines.push(`  alpha = clamp(${m}.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);`);
    }
  }
  if (slots.normalSlot >= 0) {
    const m = `tsl_out.m${slots.normalSlot}`;
    lines.push(`  let tsl_n_len = length(${m}.xyz);`);
    lines.push(`  n = select(n, ${m}.xyz / tsl_n_len, tsl_n_len > 1e-5);`);
  }
  appendPbrAndMaskAssignments(lines, slots);
  return lines.join('\n');
}

export function buildFsSpecularOverrideWgsl(slots: AuthoredSlotMap): string | undefined {
  const lines: string[] = [];
  if (slots.specularSlot >= 0) {
    const m = `tsl_out.m${slots.specularSlot}`;
    lines.push(`  let _tsl_spec = ${m};`);
    lines.push('  if (_tsl_spec.x >= 0.0) {');
    lines.push('    f0_dielectric = _tsl_spec.rgb;');
    lines.push('    f0 = mix(f0_dielectric, base, metallic);');
    lines.push('  }');
    lines.push('  if (_tsl_spec.a >= 0.0) {');
    lines.push('    spec_f90 = mix(_tsl_spec.a, 1.0, metallic);');
    lines.push('  }');
  }
  if (slots.anisoSlot >= 0) {
    const m = `tsl_out.m${slots.anisoSlot}`;
    lines.push(`  let _tsl_aniso = ${m};`);
    lines.push('  if (_tsl_aniso.w >= 0.0) {');
    lines.push('    anisotropy = clamp(_tsl_aniso.w, 0.0, 1.0);');
    lines.push('    let _ab_len = length(_tsl_aniso.xyz);');
    lines.push('    if (_ab_len > 1e-5) {');
    lines.push('      aniso_b = _tsl_aniso.xyz / _ab_len;');
    lines.push('      let _at_raw = cross(aniso_b, n);');
    lines.push('      let _at_len = length(_at_raw);');
    lines.push('      aniso_t = select(aniso_t, _at_raw / _at_len, _at_len > 1e-5);');
    lines.push('    }');
    lines.push('  }');
  }
  if (slots.sheenSlot >= 0) {
    const m = `tsl_out.m${slots.sheenSlot}`;
    lines.push(`  let _tsl_sheen = ${m};`);
    lines.push('  if (_tsl_sheen.x >= 0.0) {');
    lines.push('    sheen_color = max(_tsl_sheen.rgb, vec3<f32>(0.0));');
    lines.push('    sheen = 1.0;');
    lines.push('  }');
    lines.push('  if (_tsl_sheen.a >= 0.0) {');
    lines.push('    sheen_rough = clamp(_tsl_sheen.a, 0.07, 1.0);');
    lines.push('  }');
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}
