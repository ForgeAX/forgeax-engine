// Authored TSL surface slot layout, bridge material prop propagation, and WGSL fragment
// surface-assignment emission for DirectNodeSurface compilation.

import {
  MeshBasicNodeMaterial,
  MeshLambertNodeMaterial,
  MeshPhongNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import WGSLNodeBuilder from 'three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js';
import { type Material, PerspectiveCamera, Scene } from 'three/src/Three.Core.js';
import {
  cameraViewMatrix,
  Fn,
  float,
  outputStruct,
  anisotropy as tslAnisotropy,
  anisotropyB as tslAnisotropyB,
  diffuseColor as tslDiffuseColor,
  normalView as tslNormalView,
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

const NO_CUSTOM_MATERIAL_HOOKS: CustomMaterialHookFlags = {
  hasCustomSpecular: false,
  hasCustomVariants: false,
  hasCustomLightingModel: false,
};

const STD_SETUP_SPECULAR = (
  MeshStandardNodeMaterial.prototype as unknown as Record<string, unknown>
).setupSpecular;
const PHYS_SETUP_SPECULAR = (
  MeshPhysicalNodeMaterial.prototype as unknown as Record<string, unknown>
).setupSpecular;
const NODE_SETUP_SPECULAR = (NodeMaterial.prototype as unknown as Record<string, unknown>)
  .setupSpecular;

const STD_SETUP_VARIANTS = (
  MeshStandardNodeMaterial.prototype as unknown as Record<string, unknown>
).setupVariants;
const PHYS_SETUP_VARIANTS = (
  MeshPhysicalNodeMaterial.prototype as unknown as Record<string, unknown>
).setupVariants;
const LAMB_SETUP_VARIANTS = (
  MeshLambertNodeMaterial.prototype as unknown as Record<string, unknown>
).setupVariants;
const PHONG_SETUP_VARIANTS = (MeshPhongNodeMaterial.prototype as unknown as Record<string, unknown>)
  .setupVariants;
const BASIC_SETUP_VARIANTS = (MeshBasicNodeMaterial.prototype as unknown as Record<string, unknown>)
  .setupVariants;
const NODE_SETUP_VARIANTS = (NodeMaterial.prototype as unknown as Record<string, unknown>)
  .setupVariants;

const STD_SETUP_LIGHTING_MODEL = (
  MeshStandardNodeMaterial.prototype as unknown as Record<string, unknown>
).setupLightingModel;
const PHYS_SETUP_LIGHTING_MODEL = (
  MeshPhysicalNodeMaterial.prototype as unknown as Record<string, unknown>
).setupLightingModel;
const LAMB_SETUP_LIGHTING_MODEL = (
  MeshLambertNodeMaterial.prototype as unknown as Record<string, unknown>
).setupLightingModel;
const PHONG_SETUP_LIGHTING_MODEL = (
  MeshPhongNodeMaterial.prototype as unknown as Record<string, unknown>
).setupLightingModel;
const BASIC_SETUP_LIGHTING_MODEL = (
  MeshBasicNodeMaterial.prototype as unknown as Record<string, unknown>
).setupLightingModel;
const NODE_SETUP_LIGHTING_MODEL = (NodeMaterial.prototype as unknown as Record<string, unknown>)
  .setupLightingModel;

export function detectCustomMaterialHooks(material: Material): CustomMaterialHookFlags {
  const rec = material as unknown as {
    readonly setupSpecular?: unknown;
    readonly setupVariants?: unknown;
    readonly setupLightingModel?: unknown;
  };
  const spec = rec.setupSpecular;
  const variants = rec.setupVariants;
  const lm = rec.setupLightingModel;
  const hasCustomSpecular =
    typeof spec === 'function' &&
    spec !== STD_SETUP_SPECULAR &&
    spec !== PHYS_SETUP_SPECULAR &&
    spec !== NODE_SETUP_SPECULAR;
  const hasCustomVariants =
    typeof variants === 'function' &&
    variants !== STD_SETUP_VARIANTS &&
    variants !== PHYS_SETUP_VARIANTS &&
    variants !== LAMB_SETUP_VARIANTS &&
    variants !== PHONG_SETUP_VARIANTS &&
    variants !== BASIC_SETUP_VARIANTS &&
    variants !== NODE_SETUP_VARIANTS;
  const hasCustomLightingModel =
    typeof lm === 'function' &&
    lm !== STD_SETUP_LIGHTING_MODEL &&
    lm !== PHYS_SETUP_LIGHTING_MODEL &&
    lm !== LAMB_SETUP_LIGHTING_MODEL &&
    lm !== PHONG_SETUP_LIGHTING_MODEL &&
    lm !== BASIC_SETUP_LIGHTING_MODEL &&
    lm !== NODE_SETUP_LIGHTING_MODEL;
  if (!hasCustomSpecular && !hasCustomVariants && !hasCustomLightingModel) {
    return NO_CUSTOM_MATERIAL_HOOKS;
  }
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
  readonly clearcoatSlot: number;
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

let sharedTypeProbeBuilder: WGSLNodeBuilder | undefined;

function buildCastShadowSlotMember(csNode: unknown): unknown {
  let nodeType: string | null | undefined;
  if (csNode !== null && typeof csNode === 'object') {
    const typed = csNode as {
      readonly nodeType?: string | null;
      getNodeType?(builder: WGSLNodeBuilder): string | null;
    };
    nodeType = typed.nodeType;
    if (nodeType == null && typeof typed.getNodeType === 'function') {
      try {
        sharedTypeProbeBuilder ??= new WGSLNodeBuilder(undefined as never, undefined as never);
        nodeType = typed.getNodeType(sharedTypeProbeBuilder);
      } catch {
        nodeType = undefined;
      }
    }
  }
  if (nodeType === 'float' || nodeType === 'bool' || nodeType === 'int' || nodeType === 'uint') {
    return vec4(0.0, 0.0, 0.0, float(csNode as never));
  }
  if (nodeType === 'vec3' || nodeType === 'color') {
    return vec4(vec3(csNode as never), 1.0);
  }
  return vec4(csNode as never);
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
    members.push(buildCastShadowSlotMember(rec.castShadowNode));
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
    clearcoatSlot: -1,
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

export function buildCastShadowSlotWgsl(fsSurfaceWgsl: string, castShadowSlot: number): string {
  // Match Three.js Renderer._getShadowNodes(): multiply castShadowNode.a into existing alpha
  // (preserving map/opacity cutout) and honor castShadowNode.rgb shadow transmittance on a
  // depth-only shadow map via deterministic spatial IGN stochastic discard so PCF averages
  // to the authored foliage/translucent transmittance without solid black shadow blocks.
  return `${fsSurfaceWgsl}
  let _tsl_cs = tsl_out.m${castShadowSlot};
  alpha = clamp(alpha * clamp(_tsl_cs.a, 0.0, 1.0), 0.0, 1.0);
  alpha_cutoff = select(alpha_cutoff, 0.5, alpha_cutoff <= 0.0);
  let _tsl_cs_trans = clamp(max(_tsl_cs.r, max(_tsl_cs.g, _tsl_cs.b)), 0.0, 1.0);
  if (_tsl_cs_trans > 0.001) {
    let _cs_ign = fract(52.9829189 * fract(dot(floor(in.pos.xy), vec2<f32>(0.06711056, 0.00583715))));
    if (_cs_ign < _tsl_cs_trans) {
      discard;
    }
  }`;
}

function buildClearcoatSlotNode(effectiveRec: Record<string, unknown>): unknown {
  const ccNode =
    effectiveRec.clearcoatNode != null ? float(effectiveRec.clearcoatNode as never) : float(-1.0);
  const ccRoughNode =
    effectiveRec.clearcoatRoughnessNode != null
      ? float(effectiveRec.clearcoatRoughnessNode as never)
      : float(-1.0);
  return vec4(ccNode, ccRoughNode, 0.0, 0.0);
}

function buildColorSlotWithDiffuseSeed(
  effectiveRec: Record<string, unknown>,
  hasColor: boolean,
  hasOpacity: boolean,
  hasEmissive: boolean,
): unknown {
  const rawCol = buildColorSlotNode(effectiveRec, hasColor, hasOpacity);
  if (!hasColor || !hasEmissive) return rawCol;
  return Fn(() => {
    const c = (vec4(rawCol as never) as unknown as { toVar(): unknown }).toVar();
    tslDiffuseColor.assign(c as never);
    return c;
  })();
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
  let clearcoatSlot = -1;
  const hasClearcoat =
    effectiveRec.clearcoatNode != null || effectiveRec.clearcoatRoughnessNode != null;

  // Evaluate material.normalNode first and assign `normalView` so downstream colorNode,
  // opacityNode, emissiveNode, and PBR nodes reading `normalView` / `normalWorld` observe
  // the authored shading normal (matching Three.js NodeMaterial.setupNormal ordering).
  if (hasNormal) {
    normalSlot = members.length;
    const normalSlotNode = Fn(() => {
      const nView = (
        vec3(effectiveRec.normalNode as never) as unknown as {
          normalize(): { toVar(): unknown };
        }
      )
        .normalize()
        .toVar();
      tslNormalView.assign(nView as never);
      const worldN = (
        vec4(nView as never, 0.0).mul(cameraViewMatrix) as unknown as {
          xyz: { normalize(): unknown };
        }
      ).xyz.normalize();
      return vec4(worldN as never, 0.0);
    })();
    members.push(normalSlotNode);
  }
  if (hasColor || hasOpacity) {
    colorSlot = members.length;
    members.push(buildColorSlotWithDiffuseSeed(effectiveRec, hasColor, hasOpacity, hasEmissive));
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
    members.push(buildCastShadowSlotMember(rec.castShadowNode));
  }
  if (hasClearcoat) {
    clearcoatSlot = members.length;
    members.push(buildClearcoatSlotNode(effectiveRec));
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
    clearcoatSlot,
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
      lines.push(
        '  if (((mat_flags & 512u) == 0u || (u_view.view_flags.x & 128u) == 0u) && alpha <= alpha_cutoff) { discard; }',
      );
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
  seedDiffuseColor = false,
): string {
  const lines: string[] = [];
  if (hijackedStdSlots !== undefined && !slots.hasCustomFrag) {
    appendHijackedSlotResets(lines, slots, hijackedStdSlots);
  }
  if (seedDiffuseColor) {
    lines.push('  DiffuseColor = vec4<f32>(base, alpha);');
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
    lines.push('      let _ab_unit = _tsl_aniso.xyz / _ab_len;');
    lines.push('      let _at_raw = cross(_ab_unit, n);');
    lines.push('      let _at_len = length(_at_raw);');
    lines.push('      if (_at_len > 1e-5) {');
    lines.push('        aniso_t = _at_raw / _at_len;');
    lines.push('        aniso_b = normalize(cross(n, aniso_t));');
    lines.push('      }');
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
  if (slots.clearcoatSlot >= 0) {
    const m = `tsl_out.m${slots.clearcoatSlot}`;
    lines.push(`  let _tsl_cc = ${m};`);
    lines.push('  if (_tsl_cc.x >= 0.0) {');
    lines.push('    clearcoat = clamp(_tsl_cc.x, 0.0, 1.0);');
    lines.push('  }');
    lines.push('  if (_tsl_cc.y >= 0.0) {');
    lines.push('    cc_rough = clamp(_tsl_cc.y, 0.045, 1.0);');
    lines.push('  }');
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}

export interface ThreeModelTransformNodeLike {
  readonly isModelNode?: boolean;
  readonly isObject3DNode?: boolean;
  readonly object3d?: unknown;
  readonly scope?: unknown;
  readonly uniformNode?: unknown;
  readonly object?: unknown;
  readonly property?: unknown;
  readonly uniformType?: unknown;
  readonly node?: unknown;
  readonly constructor?: { readonly type?: string; readonly name?: string };
}

export function collectObjectReferenceMap(updateNodes: readonly unknown[]): Map<object, string> {
  const out = new Map<object, string>();
  for (let i = 0; i < updateNodes.length; i++) {
    const n = updateNodes[i] as ThreeModelTransformNodeLike | null | undefined;
    if (
      n != null &&
      n.object === null &&
      typeof n.property === 'string' &&
      typeof n.uniformType === 'string' &&
      n.node !== null &&
      n.node !== undefined &&
      typeof n.node === 'object'
    ) {
      out.set(n.node, n.property);
    }
  }
  return out;
}

/**
 * Maps `ModelNode.uniformNode` (and unbound `Object3DNode.uniformNode`) to its transform scope
 * (`worldMatrix`, `normalMatrix`, `position`) so `InstancedMesh` vertex shaders read per-instance `world_mat`.
 */
export function isModelTransformNode(n: ThreeModelTransformNodeLike): boolean {
  if (n.isModelNode === true) return true;
  const t = n.constructor?.type ?? n.constructor?.name;
  if (t === 'ModelNode') return true;
  return (n.isObject3DNode === true || t === 'Object3DNode') && n.object3d == null;
}

export function collectModelScopeMap(updateNodes: readonly unknown[]): Map<object, string> {
  const out = new Map<object, string>();
  for (let i = 0; i < updateNodes.length; i++) {
    const n = updateNodes[i] as ThreeModelTransformNodeLike | null | undefined;
    if (
      n != null &&
      isModelTransformNode(n) &&
      typeof n.scope === 'string' &&
      n.uniformNode !== null &&
      n.uniformNode !== undefined &&
      typeof n.uniformNode === 'object'
    ) {
      out.set(n.uniformNode, n.scope);
    }
  }
  return out;
}

export function emitObjectRefRead(t: string): string | undefined {
  if (t === 'uint') return 'u32(max(obj_ref_val, 0.0) + 0.5)';
  if (t === 'int') return 'i32(round(obj_ref_val))';
  if (t === 'float') return 'obj_ref_val';
  if (t === 'bool') return '(obj_ref_val != 0.0)';
  return undefined;
}

export function buildActiveFloatRanges(
  floatLength: number,
  skipped: readonly (readonly [number, number])[],
): readonly number[] | undefined {
  if (skipped.length === 0) return undefined;
  const sorted = [...skipped].sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  let cursor = 0;
  for (let i = 0; i < sorted.length; i++) {
    const [start, end] = sorted[i] as readonly [number, number];
    if (start > cursor) out.push(cursor, Math.min(start, floatLength));
    if (end > cursor) cursor = end;
  }
  if (cursor < floatLength) out.push(cursor, floatLength);
  return out;
}

function uniformSmallFloatCount(t: string): number {
  if (t === 'float' || t === 'int' || t === 'uint' || t === 'bool') return 1;
  if (t === 'vec2' || t === 'ivec2' || t === 'uvec2' || t === 'bvec2') return 2;
  return 0;
}

function uniformWideFloatCount(t: string): number {
  if (t === 'vec3' || t === 'ivec3' || t === 'uvec3' || t === 'bvec3' || t === 'color') return 3;
  if (t === 'vec4' || t === 'ivec4' || t === 'uvec4' || t === 'bvec4') return 4;
  return 0;
}

export function uniformItemFloatCount(t: string): number {
  if (t === 'mat2') return 8;
  if (t === 'mat3') return 12;
  if (t === 'mat4') return 16;
  return uniformSmallFloatCount(t) || uniformWideFloatCount(t);
}

export const DIRECT_SURFACE_ROOTS = [
  'colorNode',
  'opacityNode',
  'alphaTestNode',
  'maskNode',
  'normalNode',
  'roughnessNode',
  'metalnessNode',
  'emissiveNode',
  'aoNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'lightsNode',
  'positionNode',
  'castShadowNode',
  'mrtNode',
  'fragmentNode',
  'outputNode',
] as const;

let sharedFallbackScene: Scene | undefined;
let sharedFallbackCamera: PerspectiveCamera | undefined;

export function getFallbackSceneAndCamera(): {
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
} {
  if (sharedFallbackScene === undefined) sharedFallbackScene = new Scene();
  if (sharedFallbackCamera === undefined) {
    sharedFallbackCamera = new PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    sharedFallbackCamera.updateMatrixWorld();
  }
  return { scene: sharedFallbackScene, camera: sharedFallbackCamera };
}

export function snapshotSurfaceRoots(material: Material): readonly unknown[] {
  const rec = material as unknown as Record<string, unknown>;
  return DIRECT_SURFACE_ROOTS.map((r) => rec[r]);
}
