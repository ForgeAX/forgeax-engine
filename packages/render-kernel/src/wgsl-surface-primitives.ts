import { SURFACE_HOST_WGSL } from '@forgeax/engine-shader';

export { SURFACE_HOST_WGSL };

import { ok } from '@forgeax/engine-types';
import type { WgslCustomAttrBinding, WgslCustomAttrSlot } from './asset-primitives.js';
import {
  type BindingSetId,
  buildKernel4BglCustomGBufferWgsl,
  buildKernel4BglCustomShadowWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  compileSurfaceWgslModule,
  type Kernel4BglCustomSurfaceOptions,
  type Kernel4BglCustomVarying,
  type KernelAssetApi,
  type KernelCustomMaterialLayoutEntry,
  type KernelGraphFrameResources,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelRenderFeature,
  type KernelSamplerDesc,
  type KernelStandardPipelineFrame,
  RENDER_PATH_ORDER,
  type RenderPathFeature,
  type RenderPathFrameContext,
  type ShaderProgramId,
  type SurfaceTextureBinding,
  type SurfaceUniformBinding,
  type SurfaceUniformKind,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureFormatCode,
  type TextureId,
} from './index.js';

export const TSL_TEMPLATE_DISK_CACHE_VERSION = 28;
export const TSL_TEMPLATE_CACHE_HASH = 'forgeax-tsl-v28-earlyz-tbdr';

export function readMaterialPropertyPath(
  owner: WgslRecord | null | undefined,
  propPath: string,
): unknown {
  if (!owner || !propPath) return undefined;
  let dot = propPath.indexOf('.');
  if (dot < 0) return owner[propPath];
  let cur: unknown = owner;
  let start = 0;
  while (dot >= 0) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as WgslRecord)[propPath.slice(start, dot)];
    start = dot + 1;
    dot = propPath.indexOf('.', start);
  }
  return cur && typeof cur === 'object' ? (cur as WgslRecord)[propPath.slice(start)] : undefined;
}
export const TSL_POST_FEATURE_NAME = 'three.tsl-post';

export type WgslRecord = Record<string, unknown>;
export type WgslStageVisibility = 'vertex' | 'fragment' | 'vertex-fragment';
export type WgslBindingLike = WgslRecord &
  Partial<{
    name: string;
    texture: unknown;
    buffer: ArrayBufferView;
    update: () => boolean;
  }>;

export interface WgslMaterialRef {
  readonly prop: string;
  readonly props?: readonly string[] | undefined;
  readonly explicitMat?: WgslRecord | undefined;
}

export interface WgslSamplerSlot {
  readonly group1Binding: number;
  readonly samplerKey: string;
  readonly desc: KernelSamplerDesc;
}

export interface WgslTextureNodeLike {
  readonly value?: unknown;
  readonly isViewportDepthTextureNode?: boolean;
}

export interface WgslTextureSlot<TTex = unknown> {
  readonly name: string;
  readonly group1Binding: number;
  readonly samplerGroup1Binding: number | undefined;
  readonly isViewportDepth: boolean;
  readonly mergeable: boolean;
  readonly materialRefProperty: string | undefined;
  readonly explicitMaterial: WgslRecord | undefined;
  readonly texture: TTex | undefined;
  readonly textureNode: WgslTextureNodeLike | undefined;
  readonly samplerDesc: KernelSamplerDesc;
}

export interface WgslTemplateStore {
  loadReadOnlySeed?(): string | null;
  load(): string | null;
  save(payload: string): void;
}

export interface WgslBuilderSnapshot {
  readonly vertexShader: string;
  readonly fragmentShader: string;
  readonly globals: readonly string[];
  readonly global4BglLoads: readonly string[];
  readonly rawTextures: ReadonlyMap<string, WgslBindingLike>;
  readonly objectUniformItems: readonly WgslRecord[];
  readonly matRefs: ReadonlyMap<object, WgslMaterialRef>;
  readonly modelScopes: ReadonlyMap<object, string>;
  readonly refSalt: string;
  readonly hasExtRef: boolean;
  readonly customInstAttrs?: readonly WgslCustomAttrSlot[] | undefined;
  readonly customVertAttrs?: readonly WgslCustomAttrSlot[] | undefined;
  readonly hasCustomPosition?: boolean | undefined;
}

const DEPTH_CALL_RE = /\b(texture(?:Load|Sample(?:Level)?|Gather))\s*\(\s*(\w+)\b/g;
const DEPTH_DECL_RE =
  /@(?:binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)|group\(\s*(\d+)\s*\)\s*@binding\(\s*(\d+)\s*\))\s*var\s+(\w+)\s*:\s*texture_depth(?:_multisampled)?_2d\b/g;

const WRAP_MODE_BY_CODE: Readonly<Record<number, 'repeat' | 'mirror-repeat'>> = {
  1000: 'repeat',
  1002: 'mirror-repeat',
};

const MODEL_SCOPE_WGSL_EXPR: Readonly<Record<string, string>> = {
  worldMatrix: 'world_mat',
  worldMatrixInverse: 'forgeax_inv_affine_mat4(world_mat)',
  normalMatrix: 'normal_mat',
  position: 'world_mat[3].xyz',
  scale: 'vec3<f32>(length(world_mat[0].xyz), length(world_mat[1].xyz), length(world_mat[2].xyz))',
  direction: 'normalize(world_mat[2].xyz)',
  viewPosition: '(u_view.view_mat * vec4<f32>(world_mat[3].xyz, 1.0)).xyz',
  viewMatrix: '(u_view.view_mat * world_mat)',
};

const TEXTURE_LAYOUT_KIND_BY_WGSL: Readonly<
  Record<string, KernelCustomMaterialLayoutEntry['kind']>
> = {
  'texture_cube<f32>': 'texture-cube',
  'texture_2d_array<f32>': 'texture-2d-array',
  'texture_3d<f32>': 'texture-3d',
  texture_depth_2d: 'texture-depth-2d',
};

export const WGSL_GLOBAL_VIEW_EXPRS: Readonly<Record<string, string>> = {
  time: 'u_view.frame_time_viewport.x',
  deltaTime:
    'select(u_view.frame_time_viewport.x - u_view.frame_time_viewport.y, 0.01666667, abs(u_view.frame_time_viewport.x - u_view.frame_time_viewport.y) < 1e-7)',
  frameId: '((u_view.view_flags.x >> 16u) & 0xffu)',
  cameraPosition: 'u_view.camera_pos_exposure.xyz',
  cameraViewMatrix: 'u_view.view_mat',
  cameraNormalMatrix:
    'mat3x3<f32>(u_view.view_mat[0].xyz, u_view.view_mat[1].xyz, u_view.view_mat[2].xyz)',
  cameraProjectionMatrix: 'forgeax_camera_proj_4bgl()',
  cameraProjectionMatrixInverse: '(u_view.view_mat * u_view.inv_view_proj)',
  cameraWorldMatrix: 'forgeax_inv_view_4bgl()',
  cameraNear: 'u_view.ssr_proj_meta.x',
  cameraFar: 'u_view.ssr_proj_meta.y',
  screenSize: 'forgeax_screen_size_4bgl()',
  viewport: 'vec4<f32>(u_view.frame_time_viewport.zw, forgeax_screen_size_4bgl())',
  screenDPR: '1.0',
};

const HOST_VIEW_STUB_WGSL =
  'struct ForgeaxHostViewUBO { view_proj: mat4x4<f32>, view_mat: mat4x4<f32>, inv_view_proj: mat4x4<f32>, camera_pos_exposure: vec4<f32>, ssr_proj_meta: vec4<f32>, frame_time_viewport: vec4<f32>, view_flags: vec4<u32>, };\n@group(0) @binding(0) var<uniform> u_view: ForgeaxHostViewUBO;';

const VIEW_HELPERS_WGSL =
  'fn forgeax_safe_norm3(v: vec3<f32>) -> vec3<f32> { let l2 = dot(v, v); return select(vec3<f32>(0.0), v * inverseSqrt(max(l2, 1e-20)), l2 > 1e-12); }\nfn forgeax_screen_size_4bgl() -> vec2<f32> { return vec2<f32>(max(f32(u_view.view_flags.y & 0xffffu), 1.0), max(f32((u_view.view_flags.y >> 16u) & 0xffffu), 1.0)); }\nfn forgeax_inv_view_4bgl() -> mat4x4<f32> { let r0 = vec3<f32>(u_view.view_mat[0].x, u_view.view_mat[1].x, u_view.view_mat[2].x); let r1 = vec3<f32>(u_view.view_mat[0].y, u_view.view_mat[1].y, u_view.view_mat[2].y); let r2 = vec3<f32>(u_view.view_mat[0].z, u_view.view_mat[1].z, u_view.view_mat[2].z); let t = u_view.view_mat[3].xyz; return mat4x4<f32>(vec4<f32>(r0, 0.0), vec4<f32>(r1, 0.0), vec4<f32>(r2, 0.0), vec4<f32>(-(r0 * t.x + r1 * t.y + r2 * t.z), 1.0)); }\nfn forgeax_camera_proj_4bgl() -> mat4x4<f32> { return u_view.view_proj * forgeax_inv_view_4bgl(); }\nfn forgeax_cofactor_normal_mat(m: mat4x4<f32>) -> mat3x3<f32> { let c0 = m[0].xyz; let c1 = m[1].xyz; let c2 = m[2].xyz; let r0 = cross(c1, c2); let r1 = cross(c2, c0); let r2 = cross(c0, c1); let det = dot(c0, r0); let inv_det = select(1.0, -1.0, det < 0.0) / max(abs(det), 1e-12); return mat3x3<f32>(r0 * inv_det, r1 * inv_det, r2 * inv_det); }\nfn forgeax_inv_affine_mat4(m: mat4x4<f32>) -> mat4x4<f32> { let n = forgeax_cofactor_normal_mat(m); let c0 = vec3<f32>(n[0].x, n[1].x, n[2].x); let c1 = vec3<f32>(n[0].y, n[1].y, n[2].y); let c2 = vec3<f32>(n[0].z, n[1].z, n[2].z); let t = m[3].xyz; return mat4x4<f32>(vec4<f32>(c0, 0.0), vec4<f32>(c1, 0.0), vec4<f32>(c2, 0.0), vec4<f32>(-(c0 * t.x + c1 * t.y + c2 * t.z), 1.0)); }';

const SLOTS_OUT_WGSL =
  'struct ForgeaxTslSlotsOut { m0: vec4<f32>, m1: vec4<f32>, m2: vec4<f32>, m3: vec4<f32>, m4: vec4<f32>, };';
const SLOTS_OUT_RS_WGSL =
  'struct ForgeaxTslSlotsOut { m0: vec4<f32>, m1: vec4<f32>, m2: vec4<f32>, m3: vec4<f32>, m4: vec4<f32>, m5: vec4<f32>, m6: vec4<f32>, };';

const PBR_FS4_STATEMENTS: readonly (readonly [string, string])[] = [
  [
    'normalNode',
    '  let _tsl_n = _tsl.m0.xyz; n = select(geom_n, _tsl_n * inverseSqrt(max(dot(_tsl_n, _tsl_n), 1e-20)), dot(_tsl_n, _tsl_n) > 1e-12);',
  ],
  ['roughnessNode', '  roughness = clamp(_tsl.m2.x, 0.045, 1.0);'],
  ['metalnessNode', '  metallic = saturate(_tsl.m2.y);'],
  ['aoNode', '  ao = saturate(_tsl.m2.z);'],
  [
    'alphaTestNode',
    '  alpha_cutoff = _tsl.m2.w; if (alpha_cutoff > 0.0 && alpha <= alpha_cutoff) { discard; }',
  ],
  ['maskNode', '  if (_tsl.m4.z <= 0.0) { discard; }'],
  ['emissiveNode', '  emissive = _tsl.m3.rgb;'],
];

export function resolveFlattenedDepthVarNames(
  wgsl: string,
  targets: ReadonlySet<number>,
  group = 0,
): Set<string> {
  const names = new Set<string>();
  for (const match of wgsl.matchAll(DEPTH_DECL_RE)) {
    const matchedGroup = Number(match[2] ?? match[3]);
    const matchedBinding = Number(match[1] ?? match[4]);
    if (matchedGroup === group && match[5] && targets.has(matchedBinding)) {
      names.add(match[5]);
    }
  }
  return names;
}

export function restoreStandardZInWgsl(wgsl: string, depthVars?: ReadonlySet<string>): string {
  if (!depthVars || depthVars.size === 0) return wgsl;
  let output = '';
  let cursor = 0;
  for (const match of wgsl.matchAll(DEPTH_CALL_RE)) {
    const start = match.index ?? 0;
    if (start < cursor || !depthVars.has(match[2] ?? '')) continue;
    let end = start + match[0].length;
    let depth = 1;
    while (end < wgsl.length && depth > 0) {
      depth += wgsl[end] === '(' ? 1 : wgsl[end] === ')' ? -1 : 0;
      end += 1;
    }
    if (depth !== 0) break;
    const call = wgsl.slice(start, end);
    const wrapped = match[1] === 'textureGather' ? `(vec4<f32>(1.0) - ${call})` : `(1.0 - ${call})`;
    output += wgsl.slice(cursor, start) + wrapped;
    cursor = end;
  }
  return output + wgsl.slice(cursor);
}

function canonicalizeWgslFnIds(wgsl: string): string {
  if (!wgsl.includes('fn')) return wgsl;
  const map = new Map<string, string>();
  return wgsl.replace(/\bfn\d+\b/g, (token) => {
    let mapped = map.get(token);
    if (mapped === undefined) {
      mapped = `fn_${map.size}`;
      map.set(token, mapped);
    }
    return mapped;
  });
}

function isPhysicalSurfaceRecord(material: WgslRecord): boolean {
  return (
    material.isMeshPhysicalMaterial === true ||
    material.isMeshPhysicalNodeMaterial === true ||
    material.type === 'MeshPhysicalMaterial' ||
    material.type === 'MeshPhysicalNodeMaterial'
  );
}

function isSurfaceMaterialTransparent(material: WgslRecord): boolean {
  return (
    material.transparent === true ||
    material.transmissionNode != null ||
    (typeof material.transmission === 'number' && material.transmission > 0)
  );
}

export function hashWgslContentKey(
  material: WgslRecord,
  vertexShader: string,
  fragmentShader: string,
  salt: string,
): string {
  const matType = typeof material.type === 'string' ? material.type : 'Material';
  let h0 = 0x811c_9dc5;
  let h1 = 0x9e37_79b9;
  const normVs = canonicalizeWgslFnIds(vertexShader);
  const normFs = canonicalizeWgslFnIds(fragmentShader);
  const source = `${matType}|${material.side ?? 0}|${material.flatShading === true}|${material.toneMapped !== false}|${material.vertexColors === true}|${material.alphaTest ?? 0}|${isSurfaceMaterialTransparent(material)}|${material.alphaHash === true}|${material.alphaMap != null}|${isPhysicalSurfaceRecord(material)}|${salt}|${normVs}|${normFs}`;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source.charCodeAt(i);
    h0 = Math.imul(h0 ^ ch, 0x0100_0193);
    h1 = Math.imul(h1 ^ (ch + (h0 >>> 7)), 0x85eb_ca6b);
  }
  const hex0 = (h0 >>> 0).toString(16).padStart(8, '0');
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  return `tsl-v${TSL_TEMPLATE_DISK_CACHE_VERSION}:${matType}:${hex0}${hex1}`;
}

interface SamplerTextureProps {
  readonly minFilter?: number;
  readonly magFilter?: number;
  readonly wrapS?: number;
  readonly wrapT?: number;
  readonly anisotropy?: number;
  readonly compareFunction?: number;
}

function resolveSamplerCompareMode(
  compareFunction: number | undefined,
  isComparison: boolean,
): KernelSamplerDesc['compare'] {
  if (!isComparison) return undefined;
  return compareFunction === 515 || compareFunction === undefined ? 'less-equal' : 'greater-equal';
}

export function mapWgslSamplerDesc(
  texture: unknown,
  isComparison: boolean,
): { readonly key: string; readonly desc: KernelSamplerDesc } {
  const tex = (typeof texture === 'object' && texture !== null ? texture : undefined) as
    | SamplerTextureProps
    | undefined;
  const minCode = tex?.minFilter ?? 1006;
  const minFilter = minCode === 1003 || minCode === 1004 || minCode === 1005 ? 'nearest' : 'linear';
  const mipmapFilter = minCode === 1008 || minCode === 1005 ? 'linear' : 'nearest';
  const magFilter = (tex?.magFilter ?? 1006) === 1006 ? 'linear' : 'nearest';
  const addressModeU = WRAP_MODE_BY_CODE[tex?.wrapS ?? 0] ?? 'clamp-to-edge';
  const addressModeV = WRAP_MODE_BY_CODE[tex?.wrapT ?? 0] ?? 'clamp-to-edge';
  const maxAnisotropy = Math.max(1, Math.min(16, Math.floor(tex?.anisotropy ?? 1)));
  const compare = resolveSamplerCompareMode(tex?.compareFunction, isComparison);
  const desc: KernelSamplerDesc = {
    addressModeU,
    addressModeV,
    magFilter,
    minFilter,
    mipmapFilter,
    maxAnisotropy,
    ...(compare ? { compare } : {}),
  };
  return {
    key: `${addressModeU}:${addressModeV}:${magFilter}:${minFilter}:${mipmapFilter}:${maxAnisotropy}:${compare ?? 'none'}`,
    desc,
  };
}

function cutBetweenMarkers(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) return '';
  const bodyStart = start + startMarker.length;
  const end = source.indexOf(endMarker, bodyStart);
  return (end < 0 ? source.slice(bodyStart) : source.slice(bodyStart, end)).trim();
}

interface ParsedWgslStage {
  readonly hasDiag: boolean;
  readonly structs: string;
  readonly uniforms: string;
  readonly vars: string;
  readonly codes: string;
  readonly mainHeader: string;
  readonly body: string;
}

function parseWgslStage(wgsl: string, stageAttr: '@fragment' | '@vertex'): ParsedWgslStage {
  const mainSrc = wgsl.slice(Math.max(0, wgsl.indexOf(stageAttr)));
  const resultIndex = mainSrc.indexOf('// result');
  const flow = cutBetweenMarkers(mainSrc, '// flow', '// result')
    .replace(/^\/\/\s*(?:flow|code)\s*$/gm, '')
    .trim();
  const resultBody =
    resultIndex >= 0
      ? mainSrc
          .slice(resultIndex + 9, mainSrc.lastIndexOf('}'))
          .replace(/\breturn\s+(?:output|varyings)\s*;/g, '')
          .trim()
      : '';
  const outputStructRe =
    /struct\s+OutputStruct\s*\{[\s\S]*?\};\s*(?:var<private>\s+output\s*:\s*OutputStruct\s*;)?/g;
  const hasDiag = /\bdiagnostic\s*\(\s*off\s*,\s*derivative_uniformity\s*\)/.test(wgsl);
  const structs = cutBetweenMarkers(wgsl, '// structs', '// uniforms')
    .replace(outputStructRe, '')
    .trim();
  const uniforms = cutBetweenMarkers(
    wgsl,
    '// uniforms',
    stageAttr === '@vertex' ? '// varyings' : '// vars',
  );
  const vars = cutBetweenMarkers(wgsl, '// vars', '// codes');
  const codes = cutBetweenMarkers(wgsl, '// codes', stageAttr);
  const mainHeader =
    new RegExp(`${stageAttr}\\s+fn\\s+main\\s*\\(([\\s\\S]*?)\\)\\s*->`)
      .exec(mainSrc)?.[1]
      ?.trim() ?? '';
  return {
    hasDiag,
    structs,
    uniforms,
    vars,
    codes,
    mainHeader,
    body: `${flow}\n${resultBody}`.trim(),
  };
}

type UniformSlotTuple = readonly [
  vec4Count: number,
  packOp: number,
  kind: SurfaceUniformKind,
  wgslExpr: string,
];

function resolveUniformSlotInfo(wgslType: string, vec4Offset: number): UniformSlotTuple {
  const extraAt = (index: number) => `u_mat.extra[${vec4Offset + index}u]`;
  if (wgslType === 'i32' || wgslType === 'u32') {
    return [1, wgslType === 'i32' ? 2 : 3, 'f32', `bitcast<${wgslType}>(${extraAt(0)}.x)`];
  }
  if (wgslType.startsWith('vec2')) return [1, 4, 'vec2', `${extraAt(0)}.xy`];
  if (wgslType.startsWith('vec3')) return [1, 4, 'vec3', `${extraAt(0)}.xyz`];
  if (wgslType.startsWith('vec4')) return [1, 4, 'vec4', extraAt(0)];
  if (wgslType.startsWith('mat3')) {
    return [3, 8, 'mat4', `mat3x3<f32>(${extraAt(0)}.xyz, ${extraAt(1)}.xyz, ${extraAt(2)}.xyz)`];
  }
  if (wgslType.startsWith('mat4')) {
    return [
      4,
      4,
      'mat4',
      `mat4x4<f32>(${extraAt(0)}, ${extraAt(1)}, ${extraAt(2)}, ${extraAt(3)})`,
    ];
  }
  return [1, 1, 'f32', `${extraAt(0)}.x`];
}

function packExtraUniformValue(
  packOp: number,
  value: unknown,
  out: Float32Array,
  dstOffset: number,
): void {
  if (packOp <= 3) {
    const num = typeof value === 'number' ? value : value === true ? 1 : 0;
    if (packOp === 2) {
      new Int32Array(out.buffer, out.byteOffset, out.length)[dstOffset] = num | 0;
    } else if (packOp === 3) {
      new Uint32Array(out.buffer, out.byteOffset, out.length)[dstOffset] = num >>> 0;
    } else {
      out[dstOffset] = num;
    }
    return;
  }
  const obj = value as
    | { toArray?: (dst: Float32Array, offset: number) => unknown; elements?: ArrayLike<number> }
    | null
    | undefined;
  if (packOp === 8) {
    const elems = obj?.elements;
    for (let col = 0; col < 3; col += 1) {
      for (let row = 0; row < 3; row += 1) {
        out[dstOffset + col * 4 + row] = elems ? (elems[col * 3 + row] ?? 0) : col === row ? 1 : 0;
      }
    }
  } else {
    obj?.toArray?.(out, dstOffset);
  }
}

function extractCustomAttrWgslExpr(readExpr: string, wgslType: string): string {
  const t = wgslType.replace(/\s+/g, '');
  if (t === 'f32') return `${readExpr}.x`;
  if (t === 'vec2<f32>' || t === 'vec2f') return `${readExpr}.xy`;
  if (t === 'vec3<f32>' || t === 'vec3f') return `${readExpr}.xyz`;
  if (t === 'i32') return `i32(${readExpr}.x)`;
  if (t === 'u32') return `u32(${readExpr}.x)`;
  return readExpr;
}

function buildCustomAttrPrologue(
  instAttrs: readonly WgslCustomAttrSlot[],
  vertAttrs: readonly WgslCustomAttrSlot[],
): string {
  const lines: string[] = [];
  if (instAttrs.length > 0) {
    lines.push(`  let _fx_ia_base: u32 = _fx_inst_idx * ${instAttrs.length}u;`);
    for (let i = 0; i < instAttrs.length; i++) {
      const slot = instAttrs[i] as WgslCustomAttrSlot;
      const expr = extractCustomAttrWgslExpr(
        `forgeax_custom_inst_attrs[_fx_ia_base + ${i}u]`,
        slot.wgslType,
      );
      lines.push(`  let ${slot.name}: ${slot.wgslType} = ${expr};`);
    }
  }
  if (vertAttrs.length > 0) {
    lines.push(`  let _fx_va_base: u32 = _fx_vert_idx * ${vertAttrs.length}u;`);
    for (let i = 0; i < vertAttrs.length; i++) {
      const slot = vertAttrs[i] as WgslCustomAttrSlot;
      const expr = extractCustomAttrWgslExpr(
        `forgeax_custom_vert_attrs[_fx_va_base + ${i}u]`,
        slot.wgslType,
      );
      lines.push(`  let ${slot.name}: ${slot.wgslType} = ${expr};`);
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

interface ParsedFragVaryingParam {
  readonly builtin: string | undefined;
  readonly interp: string | undefined;
  readonly name: string;
  readonly type: string;
}

function parseFragVaryingParams(mainHeader: string): ParsedFragVaryingParam[] {
  const out: ParsedFragVaryingParam[] = [];
  for (const rawPart of mainHeader.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const nameType = /(\w+)\s*:\s*([\w<>]+)\s*$/.exec(part);
    if (!nameType) continue;
    const builtin = /@builtin\(\s*(\w+)\s*\)/.exec(part)?.[1];
    const interp = /@interpolate\(\s*([^)]+)\s*\)/.exec(part)?.[1]?.trim();
    out.push({
      builtin,
      interp,
      name: nameType[1] ?? '',
      type: nameType[2] ?? 'vec4<f32>',
    });
  }
  return out;
}

const KNOWN_VARYING_BY_NAME: Readonly<Record<string, string>> = {
  v_uv: '_uv0',
  v_uv1: '_uv1',
  v_normalView: '_view_n',
  v_normalViewGeometry: 'forgeax_safe_norm3((u_view.view_mat * vec4<f32>(_raw_n, 0.0)).xyz)',
  v_normalWorld: '_geom_n',
  v_normalWorldGeometry: '_raw_n',
  v_tangentWorld: '_world_t',
  v_tangentView: 'forgeax_safe_norm3((u_view.view_mat * vec4<f32>(_world_t, 0.0)).xyz)',
  v_bitangentWorld: '_world_b',
  v_bitangentView: 'forgeax_safe_norm3((u_view.view_mat * vec4<f32>(_world_b, 0.0)).xyz)',
  v_positionWorld: '_world_pos',
  v_positionLocal: '_local_pos',
  v_positionView: '(u_view.view_mat * vec4<f32>(_world_pos, 1.0)).xyz',
  v_positionViewDirection:
    'forgeax_safe_norm3(-(u_view.view_mat * vec4<f32>(_world_pos, 1.0)).xyz)',
};

const KNOWN_VARYING_BY_RHS: Readonly<Record<string, string>> = {
  uv: '_uv0',
  uv1: '_uv1',
  v_normalView: '_view_n',
  normalView: '_view_n',
  normalViewGeometry: 'forgeax_safe_norm3((u_view.view_mat * vec4<f32>(_raw_n, 0.0)).xyz)',
  normalWorld: '_geom_n',
  normalWorldGeometry: '_raw_n',
  tangentWorld: '_world_t',
  tangentView: 'forgeax_safe_norm3((u_view.view_mat * vec4<f32>(_world_t, 0.0)).xyz)',
  bitangentWorld: '_world_b',
  bitangentView: 'forgeax_safe_norm3((u_view.view_mat * vec4<f32>(_world_b, 0.0)).xyz)',
  positionWorld: '_world_pos',
  position: '_local_pos',
  positionLocal: '_local_pos',
  positionView: '(u_view.view_mat * vec4<f32>(_world_pos, 1.0)).xyz',
};

function isVertexColorVarying(name: string, rhs: string): boolean {
  return (
    rhs === 'color' || name === 'v_color' || /^vec4<f32>\(\s*color\s*,\s*1(?:\.0)?\s*\)$/.test(rhs)
  );
}

function mapKnownBuiltinVarying(param: ParsedFragVaryingParam, rhs: string): string | undefined {
  if (param.builtin === 'position') return '_frag_pos';
  if (param.builtin === 'front_facing') return '_is_front';
  if (isVertexColorVarying(param.name, rhs)) {
    return param.type === 'vec3<f32>' ? '_vcol.rgb' : '_vcol';
  }
  return KNOWN_VARYING_BY_NAME[param.name] ?? KNOWN_VARYING_BY_RHS[rhs];
}

function mapFallbackVaryingParam(param: ParsedFragVaryingParam, rhs: string): string {
  if (rhs === 'uv1') return '_uv1';
  if (rhs === 'uv' || param.type.startsWith('vec2')) return '_uv0';
  if (rhs === 'color' || param.type.startsWith('vec4')) return '_vcol';
  return param.name.includes('position') || rhs.includes('position') ? '_world_pos' : '_view_n';
}

function rewritePrivateStageVars(
  varsWgsl: string,
  bodyWgsl: string,
  prefix: string,
): { readonly decls: string; readonly body: string } {
  const vsVars = Array.from(varsWgsl.matchAll(/var<private>\s+(\w+)\s*:\s*([\w<>]+)\s*;/g)).filter(
    (match) => match[1] && match[1] !== 'varyings' && match[1] !== 'output',
  );
  let body = bodyWgsl;
  const sortedNames = vsVars.map((match) => match[1] ?? '').sort((a, b) => b.length - a.length);
  for (const varName of sortedNames) {
    body = body.replace(new RegExp(`\\b${varName}\\b`, 'g'), `${prefix}${varName}`);
  }
  const decls = vsVars.map((match) => `  var ${prefix}${match[1]}: ${match[2]};`).join('\n');
  return { decls, body };
}

function collectDeduplicatedStageCodes(primaryCodes: string, secondaryCodes: string): string {
  if (!secondaryCodes) return '';
  const declaredFns = new Set(
    Array.from(primaryCodes.matchAll(/\bfn\s+(\w+)\s*\(/g), (m) => m[1] ?? ''),
  );
  if (declaredFns.size === 0) return `${secondaryCodes}\n`;
  let out = '';
  let pos = 0;
  while (pos < secondaryCodes.length) {
    const fnMatch = /\bfn\s+(\w+)\s*\(/.exec(secondaryCodes.slice(pos));
    if (!fnMatch || fnMatch.index === undefined) {
      out += secondaryCodes.slice(pos);
      break;
    }
    const fnStart = pos + fnMatch.index;
    out += secondaryCodes.slice(pos, fnStart);
    const braceStart = secondaryCodes.indexOf('{', fnStart + fnMatch[0].length);
    if (braceStart < 0) {
      out += secondaryCodes.slice(fnStart);
      break;
    }
    let depth = 1;
    let end = braceStart + 1;
    while (end < secondaryCodes.length && depth > 0) {
      depth += secondaryCodes[end] === '{' ? 1 : secondaryCodes[end] === '}' ? -1 : 0;
      end += 1;
    }
    const fnName = fnMatch[1] ?? '';
    if (!declaredFns.has(fnName)) {
      declaredFns.add(fnName);
      out += secondaryCodes.slice(fnStart, end);
    }
    pos = end;
  }
  const trimmed = out.trim();
  return trimmed ? `${trimmed}\n` : '';
}

function buildVertexDeformWgsl(
  vsStage: ParsedWgslStage,
  fsCodes: string,
  customAttrPrologue: string,
): {
  readonly vsHelper: string;
  readonly evalVertexOffsetWgsl: string;
} {
  const { decls, body } = rewritePrivateStageVars(
    vsStage.vars,
    vsStage.body.replace(/\bvaryings\.\w+\s*=[^;]+;/g, ''),
    '_fx_vs_',
  );
  const codePrefix = collectDeduplicatedStageCodes(fsCodes, vsStage.codes);
  const hasPosVar = /\b_fx_vs_positionLocal\b/.test(decls);
  const hasNrmVar = /\b_fx_vs_normalLocal\b/.test(decls);
  const initPos =
    hasPosVar && !/\b_fx_vs_positionLocal\s*=\s*position\s*;/.test(body)
      ? '  _fx_vs_positionLocal = position;\n'
      : '';
  const initNrm =
    hasNrmVar && !/\b_fx_vs_normalLocal\s*=\s*normal\s*;/.test(body)
      ? '  _fx_vs_normalLocal = normal;\n'
      : '';
  const retPos = hasPosVar ? '_fx_vs_positionLocal' : 'position';
  const retNrm = hasNrmVar ? '_fx_vs_normalLocal' : 'normal';
  const vsHelper = `${codePrefix}struct ForgeaxVsDeformOut { pos: vec3<f32>, nrm: vec3<f32>, };\nfn forgeax_eval_vs_deform(position: vec3<f32>, normal: vec3<f32>, uv: vec2<f32>, tangent: vec4<f32>, _fx_inst_idx: u32, _fx_vert_idx: u32, world_mat: mat4x4<f32>, normal_mat: mat3x3<f32>) -> ForgeaxVsDeformOut {\n  forgeax_load_globals_4bgl(); forgeax_load_object_4bgl(world_mat, normal_mat); let uv1 = uv; let color = vec4<f32>(1.0); let instanceIndex = _fx_inst_idx; let vertexIndex = _fx_vert_idx;\n${customAttrPrologue}${decls}\n${initPos}${initNrm}${body}\n  return ForgeaxVsDeformOut(${retPos}, ${retNrm});\n}`;
  const evalVertexOffsetWgsl =
    'fn eval_vertex_offset(in_v: SurfaceVertexInput) -> vec3<f32> {\n  let id4 = mat4x4<f32>(vec4<f32>(1.0,0.0,0.0,0.0),vec4<f32>(0.0,1.0,0.0,0.0),vec4<f32>(0.0,0.0,1.0,0.0),vec4<f32>(0.0,0.0,0.0,1.0));\n  let id3 = mat3x3<f32>(vec3<f32>(1.0,0.0,0.0),vec3<f32>(0.0,1.0,0.0),vec3<f32>(0.0,0.0,1.0));\n  return forgeax_eval_vs_deform(in_v.world_pos, in_v.world_normal, in_v.uv0, in_v.world_tangent, 0u, 0u, id4, id3).pos - in_v.world_pos;\n}';
  return { vsHelper, evalVertexOffsetWgsl };
}

function buildVertexVaryingsWgsl(
  vertexShader: string,
  vsStage: ParsedWgslStage,
  alreadyEmittedCodes: string,
  customAttrPrologue: string,
): string | undefined {
  const structBody = /struct\s+VaryingsStruct\s*\{([\s\S]*?)\};/.exec(vertexShader)?.[1];
  if (!structBody) return undefined;
  const cleanedFields = structBody
    .replace(/@location\(\s*\d+\s*\)/g, '')
    .replace(/@interpolate\([^)]*\)/g, '')
    .replace(/@builtin\([^)]*\)/g, '')
    .replace(/@invariant\b/g, '')
    .trim();
  if (!cleanedFields) return undefined;
  const { decls, body } = rewritePrivateStageVars(vsStage.vars, vsStage.body, '_fx_vv_');
  const codePrefix = collectDeduplicatedStageCodes(alreadyEmittedCodes, vsStage.codes);
  return `${codePrefix}struct ForgeaxTslVsVaryings {\n  ${cleanedFields}\n};\nfn forgeax_eval_vs_varyings(position: vec3<f32>, normal: vec3<f32>, uv: vec2<f32>, tangent: vec4<f32>, color: vec4<f32>, _fx_inst_idx: u32, _fx_vert_idx: u32, world_mat: mat4x4<f32>, normal_mat: mat3x3<f32>) -> ForgeaxTslVsVaryings {\n  forgeax_load_globals_4bgl(); forgeax_load_object_4bgl(world_mat, normal_mat); let uv1 = uv; let instanceIndex = _fx_inst_idx; let vertexIndex = _fx_vert_idx;\n${customAttrPrologue}  var varyings: ForgeaxTslVsVaryings;\n${decls}\n${body}\n  return varyings;\n}`;
}

function wgslZeroLiteral(wgslType: string): string {
  const t = wgslType.replace(/\s+/g, '');
  if (t === 'f32') return '0.0';
  if (t === 'i32') return '0i';
  if (t === 'u32') return '0u';
  return `${wgslType}(0)`;
}

function buildHostSurfaceBody(
  material: WgslRecord,
  standalone: boolean,
  extraVaryings: readonly Kernel4BglCustomVarying[],
): string {
  const normalAssign =
    !standalone && material.normalNode != null
      ? 's.normal_ws = select(in_v.world_normal, forgeax_safe_norm3(_tsl.m0.xyz), dot(_tsl.m0.xyz, _tsl.m0.xyz) > 1e-12);'
      : '';
  const maskDiscard = material.maskNode != null ? 'if (_tsl.m4.z <= 0.0) { discard; }' : '';
  const extraZeros = extraVaryings.map((v) => `, ${wgslZeroLiteral(v.type)}`).join('');
  return `  let _host_id4 = mat4x4<f32>(vec4<f32>(1.0,0.0,0.0,0.0),vec4<f32>(0.0,1.0,0.0,0.0),vec4<f32>(0.0,0.0,1.0,0.0),vec4<f32>(0.0,0.0,0.0,1.0));\n  let _host_b = cross(in_v.world_normal, in_v.world_tangent.xyz) * in_v.world_tangent.w;\n  let _tsl = forgeax_eval_slots(in_v.uv0, in_v.uv1, in_v.vertex_color, in_v.world_normal, in_v.world_normal, in_v.world_normal, in_v.world_tangent.xyz, _host_b, in_v.world_pos, in_v.world_pos, vec4<f32>(in_v.uv0 * vec2<f32>(1280.0, 720.0), 0.5, 1.0), true, _host_id4${extraZeros});\n  var s = default_surface_output(in_v);\n  ${normalAssign} s.base_color = _tsl.m1.rgb; s.alpha = _tsl.m1.a; s.roughness = clamp(_tsl.m2.x, 0.045, 1.0); s.metalness = saturate(_tsl.m2.y); s.ao = saturate(_tsl.m2.z); s.alpha_cutoff = _tsl.m2.w;\n  ${maskDiscard} s.emissive = _tsl.m3.rgb; s.unlit = ${standalone ? 1 : 0}u; s.tone_mapped = ${material.toneMapped === false ? 0 : 1}u;\n  return s;`;
}

function buildFs4SurfaceBody(
  material: WgslRecord,
  standalone: boolean,
  hasClearcoat: boolean,
  extraVaryings: readonly Kernel4BglCustomVarying[],
): string {
  const useVertexColors = material.vertexColors === true;
  const extraArgs = extraVaryings.map((v) => `, in.${v.name}`).join('');
  const lines = [
    `\n  let _tsl = forgeax_eval_slots(mat_uv, in.uv, vec4<f32>(in.v_color, in.v_alpha), normalize((u_view.view_mat * vec4<f32>(geom_n, 0.0)).xyz), raw_n, geom_n, in.world_t.xyz, in.world_b, in.world_pos, in.local_pos, in.pos, eff_front, s_objects[in.obj_meta.w].world${extraArgs});`,
  ];
  if (standalone || material.colorNode != null || useVertexColors) {
    lines.push(`  base = _tsl.m1.rgb * in.tint.rgb${useVertexColors ? '' : ' * v_col'};`);
  }
  if (standalone || material.opacityNode != null || material.colorNode != null || useVertexColors) {
    lines.push(`  alpha = saturate(_tsl.m1.a * in.tint.a${useVertexColors ? '' : ' * v_a'});`);
  }
  for (const [key, statement] of PBR_FS4_STATEMENTS) {
    if (material[key] != null && (!standalone || key === 'alphaTestNode' || key === 'maskNode')) {
      lines.push(statement);
    }
  }
  if (!standalone && hasClearcoat) {
    lines.push('  _fx_tsl_cc = _tsl.m4.xy;');
  }
  if (!standalone && material.receivedShadowNode != null) {
    lines.push('  _fx_tsl_rs0 = _tsl.m5.rgb; _fx_tsl_rs1 = _tsl.m6.rgb;');
  }
  return lines.join('\n');
}

function scanWgslBindingDecls(vsUniforms: string, fsUniforms: string) {
  const texDecls = new Map<string, { type: string; vis: WgslStageVisibility }>();
  const smpDecls = new Map<string, { isCmp: boolean; vis: WgslStageVisibility }>();
  const declRe = /@binding\(\s*\d+\s*\)\s*@group\(\s*\d+\s*\)\s*var\s+(\w+)\s*:\s*([\w<>]+)\s*;/g;
  for (const match of `${vsUniforms}\n${fsUniforms}`.matchAll(declRe)) {
    const varName = match[1] ?? '';
    const varType = match[2] ?? '';
    const stage: WgslStageVisibility =
      (match.index ?? 0) <= vsUniforms.length ? 'vertex' : 'fragment';
    if (varType === 'sampler' || varType === 'sampler_comparison') {
      const prev = smpDecls.get(varName);
      smpDecls.set(varName, {
        isCmp: varType === 'sampler_comparison',
        vis: prev && prev.vis !== stage ? 'vertex-fragment' : stage,
      });
    } else if (varType.startsWith('texture_')) {
      const prev = texDecls.get(varName);
      texDecls.set(varName, {
        type: varType,
        vis: prev && prev.vis !== stage ? 'vertex-fragment' : stage,
      });
    }
  }
  return { texDecls, smpDecls };
}

interface TextureAuxEntry<TTex> {
  readonly op: 8 | 1;
  readonly slotIndex: number;
  readonly resolve: (mat: WgslRecord) => TTex | undefined;
}

interface TextureEmitContext<TTex> {
  readonly rawTextures: ReadonlyMap<string, WgslBindingLike>;
  readonly matRefs: ReadonlyMap<object, WgslMaterialRef>;
  readonly material: WgslRecord;
  readonly smpByVar: ReadonlyMap<string, WgslSamplerSlot>;
  readonly group1Lines: string[];
  readonly layout: KernelCustomMaterialLayoutEntry[];
  readonly texAux: Map<object, TextureAuxEntry<TTex>>;
  readonly vpDepthVars: Set<string>;
}

function resolveWgslTextureSlotNodes<TTex>(
  ctx: TextureEmitContext<TTex>,
  rawBind: WgslBindingLike | undefined,
) {
  const texNode = rawBind?.textureNode as
    | (WgslTextureNodeLike & { getBase?: () => unknown })
    | undefined;
  const unwrapped = typeof texNode?.getBase === 'function' ? texNode.getBase() : undefined;
  const baseNode = (unwrapped ?? texNode) as WgslTextureNodeLike | undefined;
  const matRef =
    (texNode ? ctx.matRefs.get(texNode as object) : undefined) ??
    (baseNode ? ctx.matRefs.get(baseNode as object) : undefined);
  const fallbackTex = rawBind?.texture as TTex | undefined;
  const resolve = (mat: WgslRecord): TTex | undefined => {
    if (matRef) {
      return (
        (readMaterialPropertyPath(matRef.explicitMat ?? mat, matRef.prop) as TTex | undefined) ??
        fallbackTex
      );
    }
    return ((baseNode?.value ?? texNode?.value) as TTex | undefined) ?? fallbackTex;
  };
  const isViewportDepth = Boolean(
    texNode?.isViewportDepthTextureNode ||
      baseNode?.isViewportDepthTextureNode ||
      (texNode?.constructor as { name?: string })?.name === 'ViewportDepthTextureNode',
  );
  return { texNode, auxOwner: baseNode ?? texNode, matRef, resolve, isViewportDepth };
}

function registerTextureAuxUniforms<TTex>(
  texAux: Map<object, TextureAuxEntry<TTex>>,
  auxOwner: WgslTextureNodeLike | undefined,
  resolve: (mat: WgslRecord) => TTex | undefined,
  slotIndex: number,
): void {
  if (!auxOwner) return;
  const matUniform = Reflect.get(auxOwner, '_matrixUniform');
  const flipUniform = Reflect.get(auxOwner, '_flipYUniform');
  if (typeof matUniform === 'object' && matUniform !== null) {
    texAux.set(matUniform, { op: 8, slotIndex, resolve });
  }
  if (typeof flipUniform === 'object' && flipUniform !== null) {
    texAux.set(flipUniform, { op: 1, slotIndex, resolve });
  }
}

function emitSingleTextureSlot<TTex>(
  ctx: TextureEmitContext<TTex>,
  texVar: string,
  decl: { type: string; vis: WgslStageVisibility },
  group1Binding: number,
  slotIndex: number,
): WgslTextureSlot<TTex> {
  const rawBind = ctx.rawTextures.get(texVar);
  const pairedSampler = ctx.smpByVar.get(`${texVar}_sampler`);
  const { texNode, auxOwner, matRef, resolve, isViewportDepth } = resolveWgslTextureSlotNodes(
    ctx,
    rawBind,
  );
  const texture = resolve(ctx.material);
  const wgslType =
    isViewportDepth || decl.type === 'texture_depth_2d' || rawBind?.isDepthTexture === true
      ? 'texture_depth_2d'
      : decl.type;
  ctx.group1Lines.push(`@group(1) @binding(${group1Binding}) var ${texVar}: ${wgslType};`);
  ctx.layout.push({
    binding: group1Binding,
    visibility: decl.vis,
    kind: TEXTURE_LAYOUT_KIND_BY_WGSL[wgslType] ?? 'texture-2d',
  });
  if (isViewportDepth) ctx.vpDepthVars.add(texVar);
  registerTextureAuxUniforms(ctx.texAux, auxOwner, resolve, slotIndex);
  const mergeable = texNode ? Reflect.get(texNode, '_mergeable') !== false : true;
  const samplerDesc = pairedSampler?.desc ?? mapWgslSamplerDesc(texture, false).desc;
  return {
    name: matRef ? `matRef:${matRef.prop}` : texVar,
    group1Binding,
    samplerGroup1Binding: pairedSampler?.group1Binding,
    isViewportDepth,
    mergeable,
    materialRefProperty: matRef?.prop,
    explicitMaterial: matRef?.explicitMat,
    texture,
    textureNode: texNode,
    samplerDesc,
  };
}

function collectWgslStageTextures<TTex>(
  vsUniforms: string,
  fsUniforms: string,
  snapshot: WgslBuilderSnapshot,
  material: WgslRecord,
) {
  const { texDecls, smpDecls } = scanWgslBindingDecls(vsUniforms, fsUniforms);
  const samplerSlots: WgslSamplerSlot[] = [];
  const smpByVar = new Map<string, WgslSamplerSlot>();
  const group1Lines: string[] = [];
  const layout: KernelCustomMaterialLayoutEntry[] = [];
  let nextBinding = 7;
  let samplerVisibility: WgslStageVisibility = 'fragment';
  for (const [smpVar, smpInfo] of smpDecls) {
    const pairedTex = smpVar.endsWith('_sampler')
      ? snapshot.rawTextures.get(smpVar.slice(0, -8))?.texture
      : undefined;
    const mapped = mapWgslSamplerDesc(pairedTex, smpInfo.isCmp);
    const binding = nextBinding++;
    const slot: WgslSamplerSlot = {
      group1Binding: binding,
      samplerKey: mapped.key,
      desc: mapped.desc,
    };
    samplerSlots.push(slot);
    smpByVar.set(smpVar, slot);
    if (smpInfo.vis !== 'fragment') samplerVisibility = 'vertex-fragment';
    group1Lines.push(
      `@group(1) @binding(${binding}) var ${smpVar}: ${smpInfo.isCmp ? 'sampler_comparison' : 'sampler'};`,
    );
    layout.push({
      binding,
      visibility: smpInfo.vis,
      kind: smpInfo.isCmp ? 'sampler-comparison' : 'sampler-filtering',
    });
  }
  const emitCtx: TextureEmitContext<TTex> = {
    rawTextures: snapshot.rawTextures,
    matRefs: snapshot.matRefs,
    material,
    smpByVar,
    group1Lines,
    layout,
    texAux: new Map(),
    vpDepthVars: new Set(),
  };
  const textureSlots: readonly WgslTextureSlot<TTex>[] = Array.from(
    texDecls,
    ([texVar, decl], slotIndex) =>
      emitSingleTextureSlot(emitCtx, texVar, decl, nextBinding++, slotIndex),
  );
  let customInstAttrBinding: WgslCustomAttrBinding | undefined;
  if (snapshot.customInstAttrs && snapshot.customInstAttrs.length > 0) {
    const binding = nextBinding++;
    group1Lines.push(
      `@group(1) @binding(${binding}) var<storage, read> forgeax_custom_inst_attrs: array<vec4<f32>>;`,
    );
    layout.push({ binding, visibility: 'vertex', kind: 'read-only-storage-buffer' });
    customInstAttrBinding = { group1Binding: binding, slots: snapshot.customInstAttrs };
  }
  let customVertAttrBinding: WgslCustomAttrBinding | undefined;
  if (snapshot.customVertAttrs && snapshot.customVertAttrs.length > 0) {
    const binding = nextBinding++;
    group1Lines.push(
      `@group(1) @binding(${binding}) var<storage, read> forgeax_custom_vert_attrs: array<vec4<f32>>;`,
    );
    layout.push({ binding, visibility: 'vertex', kind: 'read-only-storage-buffer' });
    customVertAttrBinding = { group1Binding: binding, slots: snapshot.customVertAttrs };
  }
  let customMaterialLayout: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  if (layout.length > 0) {
    for (const stdBinding of [1, 3, 4, 5, 6]) {
      layout.push({ binding: stdBinding, visibility: 'fragment', kind: 'texture-2d' });
    }
    customMaterialLayout = [
      { binding: 2, visibility: samplerVisibility, kind: 'sampler-filtering' },
      ...layout,
    ];
  }
  return {
    samplerSlots: samplerSlots as readonly WgslSamplerSlot[],
    textureSlots,
    customInstAttrBinding,
    customVertAttrBinding,
    texAux: emitCtx.texAux,
    vpDepthVars: emitCtx.vpDepthVars,
    extraGroup1Wgsl: group1Lines.join('\n'),
    customMaterialLayout,
  };
}

interface TextureAuxReadable {
  readonly flipY?: boolean;
  readonly matrixAutoUpdate?: boolean;
  readonly matrix?: unknown;
  readonly offset?: { readonly x: number; readonly y: number };
  readonly repeat?: { readonly x: number; readonly y: number };
  readonly rotation?: number;
  updateMatrix?(): void;
}

function isDefaultAutoUvTexture(tex: TextureAuxReadable): boolean {
  return (
    tex.offset !== undefined &&
    tex.repeat !== undefined &&
    tex.offset.x === 0 &&
    tex.offset.y === 0 &&
    tex.repeat.x === 1 &&
    tex.repeat.y === 1 &&
    (tex.rotation ?? 0) === 0
  );
}

function readTextureAuxMatrixValue(tex: TextureAuxReadable | undefined): unknown {
  if (!tex) return undefined;
  if (tex.matrixAutoUpdate) {
    if (isDefaultAutoUvTexture(tex)) return undefined;
    tex.updateMatrix?.();
  }
  return tex.matrix;
}

function createUniformValueReader<TTex>(
  texAux: TextureAuxEntry<TTex> | undefined,
  matRef: WgslMaterialRef | undefined,
  node: WgslRecord | undefined,
): (mat: WgslRecord) => unknown {
  if (texAux) {
    return (mat: WgslRecord) => {
      const tex = texAux.resolve(mat) as TextureAuxReadable | undefined;
      return texAux.op === 1 ? (tex?.flipY === true ? 1 : 0) : readTextureAuxMatrixValue(tex);
    };
  }
  if (matRef) {
    const propPath =
      matRef.prop || (matRef.props && matRef.props.length > 0 ? matRef.props.join('.') : '');
    return (mat: WgslRecord) => readMaterialPropertyPath(matRef.explicitMat ?? mat, propPath);
  }
  return () => node?.value;
}

interface UniformGroupStructEntry {
  readonly varName: string;
  readonly structName: string;
  readonly fields: readonly (readonly [string, string])[];
  readonly fieldMap: ReadonlyMap<string, string>;
}

function parseStructFields(uniformWgsl: string, structName: string): [string, string][] {
  const out = new Map<string, string>();
  const re = new RegExp(`struct\\s+${structName}\\s*\\{([\\s\\S]*?)\\};`, 'g');
  for (const structMatch of uniformWgsl.matchAll(re)) {
    const body = structMatch[1] ?? '';
    for (const fieldMatch of body.matchAll(/(\w+)\s*:\s*([\w<>]+)/g)) {
      const name = fieldMatch[1] ?? '';
      if (name && !out.has(name)) out.set(name, fieldMatch[2] ?? 'f32');
    }
  }
  return Array.from(out);
}

function parseAllUniformGroupStructs(uniformWgsl: string): Map<string, UniformGroupStructEntry> {
  const groups = new Map<string, UniformGroupStructEntry>();
  const declRe =
    /@binding\(\s*\d+\s*\)\s*@group\(\s*\d+\s*\)\s*var<uniform>\s+(\w+)\s*:\s*(\w+)\s*;/g;
  for (const match of uniformWgsl.matchAll(declRe)) {
    const varName = match[1] ?? '';
    const structName = match[2] ?? '';
    if (!varName || !structName || groups.has(varName)) continue;
    const fields = parseStructFields(uniformWgsl, structName);
    if (fields.length === 0) continue;
    groups.set(varName, {
      varName,
      structName,
      fields,
      fieldMap: new Map(fields),
    });
  }
  for (const [varName, structName] of [
    ['render', 'renderStruct'],
    ['frame', 'frameStruct'],
    ['object', 'objectStruct'],
  ] as const) {
    if (groups.has(varName)) continue;
    const fields = parseStructFields(uniformWgsl, structName);
    if (fields.length > 0) {
      groups.set(varName, { varName, structName, fields, fieldMap: new Map(fields) });
    }
  }
  return groups;
}

function collectWgslStageUniforms<TTex>(
  snapshot: WgslBuilderSnapshot,
  uniformGroups: ReadonlyMap<string, UniformGroupStructEntry>,
  textures: ReturnType<typeof collectWgslStageTextures<TTex>>,
) {
  const surfaceUniforms: SurfaceUniformBinding[] = [];
  const readers: { op: number; dst: number; read: (mat: WgslRecord) => unknown }[] = [];
  const rawReaders: {
    readonly op: number;
    readonly dst: number;
    readonly name: string;
    readonly kind: SurfaceUniformKind;
    readonly byteOffset: number;
    readonly dynamic: boolean;
    readonly texAuxSlot?: number | undefined;
    readonly matRef?: WgslMaterialRef | undefined;
    readonly node?: object | undefined;
  }[] = [];
  const objectLoads: string[] = [];
  let vec4Count = 0;
  let requiresRepack = false;
  for (const item of snapshot.objectUniformItems) {
    const uniformName = typeof item.name === 'string' ? item.name : '';
    const structVar =
      typeof item.structVar === 'string' && item.structVar ? item.structVar : 'object';
    const node = (item.node ?? (item.nodeUniform as { node?: WgslRecord } | undefined)?.node) as
      | WgslRecord
      | undefined;
    const modelExpr = node
      ? MODEL_SCOPE_WGSL_EXPR[snapshot.modelScopes.get(node) ?? '']
      : undefined;
    if (modelExpr) {
      objectLoads.push(`  ${structVar}.${uniformName} = ${modelExpr};`);
      continue;
    }
    const vec4Index = vec4Count;
    const wgslType = uniformGroups.get(structVar)?.fieldMap.get(uniformName) ?? 'f32';
    const slotInfo = resolveUniformSlotInfo(wgslType, vec4Index);
    vec4Count += slotInfo[0];
    const matRef = node ? snapshot.matRefs.get(node) : undefined;
    const texAux = node ? textures.texAux.get(node) : undefined;
    const isDynamic = Boolean(matRef?.explicitMat) || (!matRef && !texAux);
    requiresRepack = requiresRepack || isDynamic;
    objectLoads.push(`  ${structVar}.${uniformName} = ${slotInfo[3]};`);
    readers.push({
      op: texAux ? texAux.op : slotInfo[1],
      dst: vec4Index * 4,
      read: createUniformValueReader(texAux, matRef, node),
    });
    const bindingName = structVar === 'object' ? uniformName : `${structVar}.${uniformName}`;
    surfaceUniforms.push({
      name: bindingName,
      kind: slotInfo[2],
      byteOffset: vec4Index * 16,
      dynamic: isDynamic,
    });
    rawReaders.push({
      op: texAux ? texAux.op : slotInfo[1],
      dst: vec4Index * 4,
      name: bindingName,
      kind: slotInfo[2],
      byteOffset: vec4Index * 16,
      dynamic: isDynamic,
      texAuxSlot: texAux?.slotIndex,
      matRef,
      node: node as object | undefined,
    });
  }
  const packExtraUniforms = (mat: WgslRecord, scratchBuffer?: Float32Array): Float32Array => {
    const floatLen = Math.max(4, vec4Count * 4);
    const buf =
      scratchBuffer && scratchBuffer.length >= floatLen
        ? scratchBuffer
        : new Float32Array(floatLen);
    const dst = buf.length === floatLen ? buf : buf.subarray(0, floatLen);
    dst.fill(0);
    for (const reader of readers) {
      packExtraUniformValue(reader.op, reader.read(mat), dst, reader.dst);
    }
    return dst;
  };
  return {
    surfaceUniforms: surfaceUniforms as readonly SurfaceUniformBinding[],
    rawReaders,
    objectLoads,
    vec4Count,
    requiresRepack,
    packExtraUniforms,
    uniformTrackSpec: buildUniformTrackSpecFromRawReaders(rawReaders, textures.textureSlots),
  };
}

function buildUniformTrackSpecFromRawReaders<TTex>(
  rawReaders: readonly {
    readonly texAuxSlot?: number | undefined;
    readonly matRef?: WgslMaterialRef | undefined;
    readonly node?: object | undefined;
  }[],
  textureSlots: readonly WgslTextureSlot<TTex>[],
): CompiledUniformTrackSpec {
  const seenNodes = new Set<object>();
  const uniformNodes: object[] = [];
  const texAuxReaders: ((mat: WgslRecord) => unknown)[] = [];
  const matRefReaders: ((mat: WgslRecord) => unknown)[] = [];
  let allTrackable = true;
  for (const raw of rawReaders) {
    if (raw.texAuxSlot !== undefined) {
      const slot = textureSlots[raw.texAuxSlot];
      texAuxReaders.push((mat: WgslRecord) =>
        slot?.materialRefProperty
          ? readMaterialPropertyPath(
              (slot.explicitMaterial ?? mat) as WgslRecord,
              slot.materialRefProperty,
            )
          : (slot?.textureNode?.value ?? slot?.texture),
      );
    } else if (raw.matRef) {
      matRefReaders.push(createUniformValueReader(undefined, raw.matRef, undefined));
    } else if (raw.node && typeof raw.node === 'object') {
      if (!seenNodes.has(raw.node)) {
        seenNodes.add(raw.node);
        uniformNodes.push(raw.node);
      }
    } else {
      allTrackable = false;
    }
  }
  return { uniformNodes, texAuxReaders, matRefReaders, allTrackable };
}

function splitTopLevelWgslFunctions(codes: string): readonly string[] {
  const blocks: string[] = [];
  let i = 0;
  while (i < codes.length) {
    const fnStart = codes.indexOf('fn ', i);
    if (fnStart < 0) break;
    const openBrace = codes.indexOf('{', fnStart);
    if (openBrace < 0) break;
    let depth = 1;
    let cursor = openBrace + 1;
    while (cursor < codes.length && depth > 0) {
      const ch = codes[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      cursor += 1;
    }
    blocks.push(codes.slice(fnStart, cursor).trim());
    i = cursor;
  }
  return blocks;
}

function canonicalizeStageCodesAndBody(codes: string, body: string): string {
  const blocks = splitTopLevelWgslFunctions(codes);
  const sigByFn = new Map<string, string>();
  for (const block of blocks) {
    const nameMatch = /^fn\s+(fn\d+)\b/.exec(block);
    if (nameMatch?.[1]) {
      sigByFn.set(nameMatch[1], hashString64Hex(block.replace(/\bfn\d+\b/g, 'fn_')));
    }
  }
  const rewrite = (text: string): string =>
    text.replace(/\bfn\d+\b/g, (tok) => `fn_${sigByFn.get(tok) ?? tok}`);
  const sortedBlocks = blocks.map(rewrite).sort();
  return `${sortedBlocks.join('\n')}\n${rewrite(body)}`;
}

function computeSemanticSurfaceKey(
  material: WgslRecord,
  vsStage: ParsedWgslStage,
  fsStage: ParsedWgslStage,
  salt: string,
): string {
  const vsCanon = canonicalizeStageCodesAndBody(vsStage.codes, vsStage.body);
  const fsCanon = canonicalizeStageCodesAndBody(fsStage.codes, fsStage.body);
  return hashWgslContentKey(material, vsCanon, fsCanon, salt);
}

export function buildWgslSurfaceStageState<TTex>(
  snapshot: WgslBuilderSnapshot,
  material: WgslRecord,
  standalone: boolean,
) {
  const vsStage = parseWgslStage(snapshot.vertexShader, '@vertex');
  const fsStage = parseWgslStage(snapshot.fragmentShader, '@fragment');
  const allUniforms = `${vsStage.uniforms}\n${fsStage.uniforms}`;
  const uniformGroups = parseAllUniformGroupStructs(allUniforms);
  const renderFields = uniformGroups.get('render')?.fields ?? [];
  const objectFields = uniformGroups.get('object')?.fields ?? [];
  const textures = collectWgslStageTextures<TTex>(
    vsStage.uniforms,
    fsStage.uniforms,
    snapshot,
    material,
  );
  const uniforms = collectWgslStageUniforms(snapshot, uniformGroups, textures);
  const samplerSalt = textures.samplerSlots.map((slot) => slot.samplerKey).join(',');
  const instSalt = (snapshot.customInstAttrs ?? []).map((s) => `${s.name}:${s.wgslType}`).join(',');
  const vertSalt = (snapshot.customVertAttrs ?? []).map((s) => `${s.name}:${s.wgslType}`).join(',');
  const fullSalt = `${snapshot.refSalt}|${samplerSalt}|ia:${instSalt}|va:${vertSalt}|cp:${Boolean(snapshot.hasCustomPosition)}`;
  const key = hashWgslContentKey(
    material,
    snapshot.vertexShader,
    snapshot.fragmentShader,
    fullSalt,
  );
  const semanticKey = computeSemanticSurfaceKey(material, vsStage, fsStage, fullSalt);
  return {
    material,
    standalone,
    snapshot,
    vsStage,
    fsStage,
    uniformGroups,
    renderFields,
    objectFields,
    textures,
    uniforms,
    key,
    semanticKey,
  };
}

export type WgslSurfaceStageState<TTex = unknown> = ReturnType<
  typeof buildWgslSurfaceStageState<TTex>
>;

export interface PersistedWgslTextureSlotSpec {
  readonly kind: 'viewport-depth' | 'material-ref' | 'texture-leaf';
  readonly name: string;
  readonly group1Binding: number;
  readonly samplerGroup1Binding?: number | undefined;
  readonly mergeable: boolean;
  readonly samplerDesc: KernelSamplerDesc;
  readonly prop?: string | undefined;
  readonly leafIndex?: number | undefined;
}

export interface PersistedWgslUniformReaderSpec {
  readonly op: number;
  readonly dst: number;
  readonly name: string;
  readonly kind: SurfaceUniformKind;
  readonly byteOffset: number;
  readonly dynamic: boolean;
  readonly sourceKind: 'tex-aux' | 'mat-ref' | 'uniform-leaf';
  readonly slotIndex?: number | undefined;
  readonly prop?: string | undefined;
  readonly props?: readonly string[] | undefined;
  readonly leafIndex?: number | undefined;
}

export const COMPACT_WGSL_FLAG_STANDALONE = 1 << 0;
export const COMPACT_WGSL_FLAG_DIAG = 1 << 1;
export const COMPACT_WGSL_FLAG_POSITION_NODE = 1 << 2;
export const COMPACT_WGSL_FLAG_CLEARCOAT = 1 << 3;
export const COMPACT_WGSL_FLAG_VERT_IDX = 1 << 4;
export const COMPACT_WGSL_FLAG_INST_IDX = 1 << 5;
export const COMPACT_WGSL_FLAG_SHADOW_FRAG = 1 << 6;
export const COMPACT_WGSL_FLAG_OPAQUE_NO_DISCARD = 1 << 7;
export const COMPACT_WGSL_FLAG_NO_TRANSPARENT_AERIAL = 1 << 8;
export const COMPACT_WGSL_FLAG_STANDARD_PBR_ONLY = 1 << 9;
export const COMPACT_WGSL_FLAG_SKIP_ALBEDO = 1 << 10;
export const COMPACT_WGSL_FLAG_SKIP_NORMAL = 1 << 11;
export const COMPACT_WGSL_FLAG_SKIP_MR = 1 << 12;
export const COMPACT_WGSL_FLAG_SKIP_OCCLUSION = 1 << 13;
export const COMPACT_WGSL_FLAG_SKIP_EMISSIVE = 1 << 14;
export const COMPACT_WGSL_FLAG_SKIP_UV_DERIV = 1 << 15;

export interface PersistedWgslCompactRecipe {
  readonly sharedCore: string;
  readonly fs4Body: string;
  readonly hostBody: string;
  readonly extraGroup1Wgsl: string;
  readonly extraVaryings?: readonly Kernel4BglCustomVarying[] | undefined;
  readonly vec4Count: number;
  readonly flags: number;
}

export interface PersistedWgslSurfaceBundle {
  readonly evalSurfaceWgsl: string;
  readonly evalVertexOffsetWgsl: string | undefined;
  readonly standaloneWgsl: string | undefined;
  readonly surfaceWgsl: string;
  readonly skinnedSurfaceWgsl: string;
  readonly shadowWgsl: string | undefined;
  readonly shadowHasFragment: boolean;
  readonly gbufferWgsl: string | undefined;
  readonly compact?: PersistedWgslCompactRecipe | undefined;
  readonly fnVerifiedPure?: boolean | undefined;
  readonly shaderKey?: string | undefined;
  readonly semanticKey?: string | undefined;
  readonly attrSignature?: string | undefined;
  readonly wgsl?: string | undefined;
  readonly standalone?: boolean | undefined;
  readonly extraVec4Count?: number | undefined;
  readonly maxTextureSlot?: number | undefined;
  readonly uniformCount?: number | undefined;
  readonly textureCount?: number | undefined;
  readonly storageCount?: number | undefined;
  readonly usesViewportDepth?: boolean | undefined;
  readonly requiresPerFrameCpuRepack?: boolean | undefined;
  readonly redirectedGlobals?: readonly string[] | undefined;
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  readonly samplerSlots?: readonly WgslSamplerSlot[] | undefined;
  readonly customInstAttrBinding?: WgslCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: WgslCustomAttrBinding | undefined;
  readonly textureSpecs?: readonly PersistedWgslTextureSlotSpec[] | undefined;
  readonly storageSpecs?: readonly never[] | undefined;
  readonly readerSpecs?: readonly PersistedWgslUniformReaderSpec[] | undefined;
  readonly fnHashes?: readonly string[] | undefined;
}

function formatPrivateStructDecl(
  structName: string,
  varName: string,
  fields: readonly (readonly [string, string])[],
): string {
  if (fields.length === 0) return '';
  const body = fields.map(([name, type]) => `  ${name}: ${type},\n`).join('');
  return `struct ${structName} {\n${body}};\nvar<private> ${varName}: ${structName};\n`;
}

function classifyFragmentVaryings(
  fragParams: readonly ParsedFragVaryingParam[],
  varyingRhs: ReadonlyMap<string, string>,
  vsVaryingFields: ReadonlySet<string>,
): {
  readonly extraVaryings: readonly Kernel4BglCustomVarying[];
  readonly slotVarLines: readonly string[];
  readonly extraFormalParams: string;
} {
  const extraVaryings: Kernel4BglCustomVarying[] = [];
  const slotVarLines: string[] = [];
  const extraParams: string[] = [];
  for (const param of fragParams) {
    const rhs = varyingRhs.get(param.name) ?? '';
    const builtinExpr = mapKnownBuiltinVarying(param, rhs);
    if (builtinExpr !== undefined) {
      slotVarLines.push(`  let ${param.name}: ${param.type} = ${builtinExpr};`);
      continue;
    }
    if (vsVaryingFields.has(param.name) && extraVaryings.length < 16) {
      const idx = extraVaryings.length;
      const needsFlat =
        param.interp !== undefined ||
        param.type === 'u32' ||
        param.type === 'i32' ||
        param.type.includes('<u32>') ||
        param.type.includes('<i32>');
      extraVaryings.push({
        name: param.name,
        type: param.type,
        ...(needsFlat
          ? { interpolate: (param.interp as Kernel4BglCustomVarying['interpolate']) ?? 'flat' }
          : {}),
      });
      extraParams.push(`, _ev_${idx}: ${param.type}`);
      slotVarLines.push(`  let ${param.name}: ${param.type} = _ev_${idx};`);
      continue;
    }
    slotVarLines.push(
      `  let ${param.name}: ${param.type} = ${mapFallbackVaryingParam(param, rhs)};`,
    );
  }
  return { extraVaryings, slotVarLines, extraFormalParams: extraParams.join('') };
}

function decodeSkipStdSamplesFromFlags(
  flags: number,
): Kernel4BglCustomSurfaceOptions['skipStdSamples'] {
  const skipMask =
    COMPACT_WGSL_FLAG_SKIP_ALBEDO |
    COMPACT_WGSL_FLAG_SKIP_NORMAL |
    COMPACT_WGSL_FLAG_SKIP_MR |
    COMPACT_WGSL_FLAG_SKIP_OCCLUSION |
    COMPACT_WGSL_FLAG_SKIP_EMISSIVE |
    COMPACT_WGSL_FLAG_SKIP_UV_DERIV;
  if ((flags & skipMask) === 0) return undefined;
  return {
    albedo: (flags & COMPACT_WGSL_FLAG_SKIP_ALBEDO) !== 0,
    normal: (flags & COMPACT_WGSL_FLAG_SKIP_NORMAL) !== 0,
    mr: (flags & COMPACT_WGSL_FLAG_SKIP_MR) !== 0,
    occlusion: (flags & COMPACT_WGSL_FLAG_SKIP_OCCLUSION) !== 0,
    emissive: (flags & COMPACT_WGSL_FLAG_SKIP_EMISSIVE) !== 0,
    uvDeriv: (flags & COMPACT_WGSL_FLAG_SKIP_UV_DERIV) !== 0,
  };
}

function buildCustomSurfaceOptionsFromRecipe(
  recipe: PersistedWgslCompactRecipe,
  skinned: boolean,
): Kernel4BglCustomSurfaceOptions {
  const { flags, extraVaryings = [] } = recipe;
  const standalone = (flags & COMPACT_WGSL_FLAG_STANDALONE) !== 0;
  const hasPositionNode = (flags & COMPACT_WGSL_FLAG_POSITION_NODE) !== 0;
  const hasClearcoat = (flags & COMPACT_WGSL_FLAG_CLEARCOAT) !== 0;
  const needsVertIdx = (flags & COMPACT_WGSL_FLAG_VERT_IDX) !== 0;
  const needsInstIdx = (flags & COMPACT_WGSL_FLAG_INST_IDX) !== 0;
  const opaqueNoDiscard = (flags & COMPACT_WGSL_FLAG_OPAQUE_NO_DISCARD) !== 0;
  const noTransparentAerial = (flags & COMPACT_WGSL_FLAG_NO_TRANSPARENT_AERIAL) !== 0;
  const standardPbrOnly = (flags & COMPACT_WGSL_FLAG_STANDARD_PBR_ONLY) !== 0;
  const skipStdSamples = decodeSkipStdSamplesFromFlags(flags);
  const worldExpr = skinned ? 'skin_mat' : 'obj.world';
  const nMatExpr = `forgeax_cofactor_normal_mat(${worldExpr})`;
  const vertIdxExpr = needsVertIdx ? 'vertex_idx' : '0u';
  const posInExpr = hasPositionNode ? 'local_pos, local_n' : 'pos, normal';
  const safeTanExpr = 'select(tangent, vec4<f32>(0.0), tangent.w > 1.5)';
  const vsExtraVaryingsWgsl =
    extraVaryings.length > 0
      ? [
          '  let _tsl_vvcol = vec4<f32>(out.v_color, out.v_alpha);',
          '  let _tsl_vinst = u32(max(obj.params1.x, 0.0) + 0.5);',
          `  let _tsl_vs_var = forgeax_eval_vs_varyings(${posInExpr}, uv, ${safeTanExpr}, _tsl_vvcol, _tsl_vinst, ${vertIdxExpr}, ${worldExpr}, ${nMatExpr});`,
          ...extraVaryings.map((v) => `  out.${v.name} = _tsl_vs_var.${v.name};`),
        ].join('\n')
      : undefined;
  return {
    skinned,
    extraVec4Count: recipe.vec4Count,
    helperWgsl: recipe.sharedCore,
    fsSurfaceWgsl: recipe.fs4Body,
    unlit: standalone,
    passLocalPos: true,
    ...(opaqueNoDiscard ? { opaqueNoDiscard: true } : {}),
    ...(noTransparentAerial ? { noTransparentAerial: true } : {}),
    ...(standardPbrOnly ? { standardPbrOnly: true } : {}),
    ...(skipStdSamples !== undefined ? { skipStdSamples } : {}),
    ...(needsVertIdx ? { passVertexIndex: true } : {}),
    ...(needsInstIdx ? { customObjectParamsXY: true } : {}),
    ...(recipe.extraGroup1Wgsl ? { extraGroup1BindingsWgsl: recipe.extraGroup1Wgsl } : {}),
    ...(vsExtraVaryingsWgsl !== undefined ? { extraVaryings, vsExtraVaryingsWgsl } : {}),
    ...(hasPositionNode
      ? {
          vsDeformWgsl: `  let _fx_def = forgeax_eval_vs_deform(local_pos, local_n, uv, ${safeTanExpr}, u32(max(obj.params1.x, 0.0) + 0.5), ${vertIdxExpr}, ${worldExpr}, ${nMatExpr});\n  local_pos = _fx_def.pos;\n  local_n = _fx_def.nrm;`,
        }
      : {}),
    ...(hasClearcoat
      ? {
          fsSpecularOverrideWgsl:
            '\n  clearcoat = saturate(_fx_tsl_cc.x);\n  cc_rough = clamp(_fx_tsl_cc.y, 0.045, 1.0);',
        }
      : {}),
  };
}

function extractStageVaryingMetadata(vertexShader: string, fsMainHeader: string) {
  const varyingRhs = new Map(
    Array.from(vertexShader.matchAll(/\bvaryings\.(\w+)\s*=\s*([^;]+);/g), (match) => [
      match[1] ?? '',
      (match[2] ?? '').trim(),
    ]),
  );
  const vsVaryingBody = /struct\s+VaryingsStruct\s*\{([\s\S]*?)\};/.exec(vertexShader)?.[1] ?? '';
  const vsVaryingFields = new Set(
    Array.from(vsVaryingBody.matchAll(/(\w+)\s*:\s*[\w<>]+/g), (m) => m[1] ?? ''),
  );
  return classifyFragmentVaryings(
    parseFragVaryingParams(fsMainHeader),
    varyingRhs,
    vsVaryingFields,
  );
}

function buildSharedSurfaceCoreWgsl<TTex>(
  state: WgslSurfaceStageState<TTex>,
  hasClearcoat: boolean,
  codesWgsl: string,
  bodyWgsl: string,
  vsDeformHelper: string,
  vsVaryingsHelper: string,
  slotVars: string,
  extraFormalParams: string,
): string {
  const { vsStage, fsStage, uniformGroups, snapshot } = state;
  const groupStructDecls = Array.from(uniformGroups.values(), (g) =>
    formatPrivateStructDecl(g.structName, g.varName, g.fields),
  ).join('');
  const hasReceivedShadow = !state.standalone && state.material.receivedShadowNode != null;
  const clearcoatDecl = hasClearcoat ? 'var<private> _fx_tsl_cc: vec2<f32>;\n' : '';
  const rsDecl = hasReceivedShadow
    ? 'var<private> _fx_tsl_rs0: vec3<f32>;\nvar<private> _fx_tsl_rs1: vec3<f32>;\n'
    : '';
  const slotsStructWgsl = hasReceivedShadow ? SLOTS_OUT_RS_WGSL : SLOTS_OUT_WGSL;
  const vsStructsDecl =
    vsStage.structs && vsStage.structs !== fsStage.structs ? `${vsStage.structs}\n` : '';
  return `${VIEW_HELPERS_WGSL}\n${groupStructDecls}${clearcoatDecl}${rsDecl}fn forgeax_load_globals_4bgl() {\n${snapshot.global4BglLoads.join('\n')}\n}\nfn forgeax_load_object_4bgl(world_mat: mat4x4<f32>, normal_mat: mat3x3<f32>) {\n${state.uniforms.objectLoads.join('\n')}\n}\n${slotsStructWgsl}\n${fsStage.structs}\n${vsStructsDecl}${fsStage.vars}\n${codesWgsl}\n${vsDeformHelper}${vsVaryingsHelper}fn forgeax_eval_slots(_uv0: vec2<f32>, _uv1: vec2<f32>, _vcol: vec4<f32>, _view_n: vec3<f32>, _raw_n: vec3<f32>, _geom_n: vec3<f32>, _world_t: vec3<f32>, _world_b: vec3<f32>, _world_pos: vec3<f32>, _local_pos: vec3<f32>, _frag_pos: vec4<f32>, _is_front: bool, _world_mat: mat4x4<f32>${extraFormalParams}) -> ForgeaxTslSlotsOut {\n  forgeax_load_globals_4bgl();\n  forgeax_load_object_4bgl(_world_mat, forgeax_cofactor_normal_mat(_world_mat));\n  var output: ForgeaxTslSlotsOut;\n${slotVars}\n${bodyWgsl}\n  return output;\n}`;
}

export function assembleWgslSurfaceBundle<TTex>(
  state: WgslSurfaceStageState<TTex>,
): PersistedWgslSurfaceBundle {
  const { vsStage, fsStage, snapshot, material } = state;
  const hasPositionNode = Boolean(material.positionNode != null || snapshot.hasCustomPosition);
  const instAttrs = snapshot.customInstAttrs ?? [];
  const vertAttrs = snapshot.customVertAttrs ?? [];
  const customAttrPrologue = buildCustomAttrPrologue(instAttrs, vertAttrs);
  const { extraVaryings, slotVarLines, extraFormalParams } = extractStageVaryingMetadata(
    snapshot.vertexShader,
    fsStage.mainHeader,
  );
  const codesWgsl = restoreStandardZInWgsl(fsStage.codes, state.textures.vpDepthVars);
  const bodyWgsl = rewriteSafeTbnNormalizeWgsl(
    restoreStandardZInWgsl(fsStage.body, state.textures.vpDepthVars),
  );
  const vsDeform = hasPositionNode
    ? buildVertexDeformWgsl(vsStage, codesWgsl, customAttrPrologue)
    : undefined;
  const rawVsVaryings =
    extraVaryings.length > 0
      ? buildVertexVaryingsWgsl(
          snapshot.vertexShader,
          vsStage,
          `${codesWgsl}\n${vsDeform?.vsHelper ?? ''}`,
          customAttrPrologue,
        )
      : undefined;
  const vsVaryingsHelper = rawVsVaryings ? rewriteSafeTbnNormalizeWgsl(rawVsVaryings) : undefined;
  const hasClearcoat = Boolean(
    material.clearcoatNode || material.clearcoatRoughnessNode || material.clearcoatNormalNode,
  );
  const sharedCore = buildSharedSurfaceCoreWgsl(
    state,
    hasClearcoat,
    codesWgsl,
    bodyWgsl,
    vsDeform ? `${vsDeform.vsHelper}\n` : '',
    vsVaryingsHelper ? `${vsVaryingsHelper}\n` : '',
    slotVarLines.join('\n'),
    extraFormalParams,
  );
  const activeExtraVaryings = vsVaryingsHelper ? extraVaryings : [];
  const fs4Body = buildFs4SurfaceBody(
    material,
    state.standalone,
    hasClearcoat,
    activeExtraVaryings,
  );
  const compact = buildCompactWgslRecipe(
    state,
    sharedCore,
    fs4Body,
    activeExtraVaryings,
    hasPositionNode,
    hasClearcoat,
  );
  return expandCompactWgslRecipe(compact, vsDeform?.evalVertexOffsetWgsl);
}

function hasPhysicalSurfaceNodes(material: WgslRecord, hasClearcoat: boolean): boolean {
  return Boolean(
    hasClearcoat ||
      material.sheenNode != null ||
      material.sheenRoughnessNode != null ||
      material.anisotropyNode != null ||
      material.transmissionNode != null ||
      material.thicknessNode != null ||
      material.iridescenceNode != null ||
      material.iridescenceIORNode != null ||
      material.iridescenceThicknessNode != null,
  );
}

function computeCompactSkipSampleFlags(
  material: WgslRecord,
  standalone: boolean,
  standardPbrOnly: boolean,
): number {
  const skipAlbedo = standalone || material.colorNode != null || material.vertexColors === true;
  const skipNormal = standalone || material.normalNode != null;
  const skipMr = standalone || (material.roughnessNode != null && material.metalnessNode != null);
  const skipOcc =
    standalone || (material.aoNode != null && (skipAlbedo || material.alphaMap == null));
  const skipEmissive = standalone || material.emissiveNode != null;
  const skipUvDeriv = (standalone || standardPbrOnly) && skipNormal;
  return (
    (skipAlbedo ? COMPACT_WGSL_FLAG_SKIP_ALBEDO : 0) |
    (skipNormal ? COMPACT_WGSL_FLAG_SKIP_NORMAL : 0) |
    (skipMr ? COMPACT_WGSL_FLAG_SKIP_MR : 0) |
    (skipOcc ? COMPACT_WGSL_FLAG_SKIP_OCCLUSION : 0) |
    (skipEmissive ? COMPACT_WGSL_FLAG_SKIP_EMISSIVE : 0) |
    (skipUvDeriv ? COMPACT_WGSL_FLAG_SKIP_UV_DERIV : 0)
  );
}

function computeCompactSurfaceOptimizationFlags(
  material: WgslRecord,
  standalone: boolean,
  hasClearcoat: boolean,
  shadowHasFragment: boolean,
  sharedCore: string,
  fs4Body: string,
): number {
  const isTransparent = isSurfaceMaterialTransparent(material);
  const hasDiscard =
    shadowHasFragment ||
    material.depthNode != null ||
    material.alphaHash === true ||
    fs4Body.includes('discard;') ||
    sharedCore.includes('discard;');
  const standardPbrOnly =
    !standalone &&
    !isPhysicalSurfaceRecord(material) &&
    !hasPhysicalSurfaceNodes(material, hasClearcoat);
  const modeFlags =
    (!isTransparent && !hasDiscard ? COMPACT_WGSL_FLAG_OPAQUE_NO_DISCARD : 0) |
    (!isTransparent ? COMPACT_WGSL_FLAG_NO_TRANSPARENT_AERIAL : 0) |
    (standardPbrOnly ? COMPACT_WGSL_FLAG_STANDARD_PBR_ONLY : 0);
  return modeFlags | computeCompactSkipSampleFlags(material, standalone, standardPbrOnly);
}

function computeCompactWgslFlags<TTex>(
  state: WgslSurfaceStageState<TTex>,
  sharedCore: string,
  fs4Body: string,
  hasPositionNode: boolean,
  hasClearcoat: boolean,
): number {
  const { vsStage, fsStage, snapshot, material } = state;
  const alphaCutoff = typeof material.alphaTest === 'number' ? material.alphaTest : 0;
  const shadowHasFragment =
    material.maskNode != null || material.alphaTestNode != null || alphaCutoff > 0;
  const needsVertIdx =
    (snapshot.customVertAttrs?.length ?? 0) > 0 || /\bvertexIndex\b/.test(snapshot.vertexShader);
  const needsInstIdx =
    (snapshot.customInstAttrs?.length ?? 0) > 0 || /\binstanceIndex\b/.test(snapshot.vertexShader);
  let flags = state.standalone ? COMPACT_WGSL_FLAG_STANDALONE : 0;
  if (fsStage.hasDiag || vsStage.hasDiag) flags |= COMPACT_WGSL_FLAG_DIAG;
  if (hasPositionNode) flags |= COMPACT_WGSL_FLAG_POSITION_NODE;
  if (hasClearcoat) flags |= COMPACT_WGSL_FLAG_CLEARCOAT;
  if (needsVertIdx) flags |= COMPACT_WGSL_FLAG_VERT_IDX;
  if (needsInstIdx) flags |= COMPACT_WGSL_FLAG_INST_IDX;
  if (shadowHasFragment) flags |= COMPACT_WGSL_FLAG_SHADOW_FRAG;
  return (
    flags |
    computeCompactSurfaceOptimizationFlags(
      material,
      state.standalone,
      hasClearcoat,
      shadowHasFragment,
      sharedCore,
      fs4Body,
    )
  );
}

function buildCompactWgslRecipe<TTex>(
  state: WgslSurfaceStageState<TTex>,
  sharedCore: string,
  fs4Body: string,
  activeExtraVaryings: readonly Kernel4BglCustomVarying[],
  hasPositionNode: boolean,
  hasClearcoat: boolean,
): PersistedWgslCompactRecipe {
  return {
    sharedCore,
    fs4Body,
    hostBody: buildHostSurfaceBody(state.material, state.standalone, activeExtraVaryings),
    extraGroup1Wgsl: state.textures.extraGroup1Wgsl,
    ...(activeExtraVaryings.length > 0 ? { extraVaryings: activeExtraVaryings } : {}),
    vec4Count: state.uniforms.vec4Count,
    flags: computeCompactWgslFlags(state, sharedCore, fs4Body, hasPositionNode, hasClearcoat),
  };
}

const COMPACT_STRIP_BUNDLE_KEYS = new Set([
  'evalSurfaceWgsl',
  'standaloneWgsl',
  'surfaceWgsl',
  'skinnedSurfaceWgsl',
  'shadowWgsl',
  'gbufferWgsl',
  'wgsl',
]);

function cloneKeepingOwnDescriptors<T extends object>(
  source: object,
  extra: Record<string, unknown>,
): T {
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(source),
      ...Object.getOwnPropertyDescriptors(extra),
    },
  ) as T;
}

function expandCompactWgslRecipe(
  compact: PersistedWgslCompactRecipe,
  evalVertexOffsetWgsl: string | undefined,
): PersistedWgslSurfaceBundle {
  const standalone = (compact.flags & COMPACT_WGSL_FLAG_STANDALONE) !== 0;
  const hasDiag = (compact.flags & COMPACT_WGSL_FLAG_DIAG) !== 0;
  const hasPositionNode = (compact.flags & COMPACT_WGSL_FLAG_POSITION_NODE) !== 0;
  const shadowHasFragment = (compact.flags & COMPACT_WGSL_FLAG_SHADOW_FRAG) !== 0;
  const diagPrefix = hasDiag ? 'diagnostic(off, derivative_uniformity);\n' : '';
  let unskinnedOpts: ReturnType<typeof buildCustomSurfaceOptionsFromRecipe> | undefined;
  const getUnskinnedOpts = () => {
    if (unskinnedOpts === undefined) {
      unskinnedOpts = buildCustomSurfaceOptionsFromRecipe(compact, false);
    }
    return unskinnedOpts;
  };
  let evalMemo: string | undefined;
  let surfaceMemo: string | undefined;
  let skinnedMemo: string | undefined;
  let shadowMemo: string | null | undefined;
  let gbufMemo: string | null | undefined;
  const hasRsHook = compact.fs4Body.includes('_fx_tsl_rs0');
  const applyRs = (src: string): string =>
    hasRsHook
      ? src
          .replace(
            '    var dir_solar_trans = vec3<f32>(1.0);',
            '    var dir_solar_trans = max(_fx_tsl_rs1, vec3<f32>(0.0));',
          )
          .replace(
            '          atten = mix(1.0, d_vis, dir_sh.x);',
            '          dir_solar_trans = max(mix(_fx_tsl_rs0, _fx_tsl_rs1, mix(1.0, d_vis, dir_sh.x)), vec3<f32>(0.0));',
          )
      : src;
  const getSurface = (): string => {
    if (surfaceMemo === undefined) {
      surfaceMemo = applyRs(`${diagPrefix}${buildKernel4BglCustomSurfaceWgsl(getUnskinnedOpts())}`);
    }
    return surfaceMemo;
  };
  return {
    get evalSurfaceWgsl(): string {
      if (evalMemo === undefined) {
        const hostPrefix = `${HOST_VIEW_STUB_WGSL}\nstruct ForgeaxHostMatUBO { extra: array<vec4<f32>, ${Math.max(1, compact.vec4Count)}>, };\n@group(1) @binding(0) var<uniform> u_mat: ForgeaxHostMatUBO;\n${compact.extraGroup1Wgsl}\n${compact.sharedCore}`;
        evalMemo = `${hostPrefix}\n\nfn eval_surface(in_v: SurfaceVertexInput) -> SurfaceOutput {\n${compact.hostBody}\n}`;
      }
      return evalMemo;
    },
    evalVertexOffsetWgsl,
    get standaloneWgsl(): string | undefined {
      return standalone ? getSurface() : undefined;
    },
    get surfaceWgsl(): string {
      return getSurface();
    },
    get skinnedSurfaceWgsl(): string {
      if (skinnedMemo === undefined) {
        skinnedMemo = applyRs(
          `${diagPrefix}${buildKernel4BglCustomSurfaceWgsl(buildCustomSurfaceOptionsFromRecipe(compact, true))}`,
        );
      }
      return skinnedMemo;
    },
    get shadowWgsl(): string | undefined {
      if (shadowMemo === undefined) {
        shadowMemo =
          hasPositionNode || shadowHasFragment
            ? `${diagPrefix}${buildKernel4BglCustomShadowWgsl({ ...getUnskinnedOpts(), alphaTest: shadowHasFragment })}`
            : null;
      }
      return shadowMemo ?? undefined;
    },
    shadowHasFragment,
    get gbufferWgsl(): string | undefined {
      if (gbufMemo === undefined) {
        gbufMemo = standalone
          ? null
          : `${diagPrefix}${buildKernel4BglCustomGBufferWgsl(getUnskinnedOpts())}`;
      }
      return gbufMemo ?? undefined;
    },
    compact,
  };
}

export function compactPersistedWgslBundle(
  bundle: PersistedWgslSurfaceBundle,
): PersistedWgslSurfaceBundle {
  if (!bundle.compact) return bundle;
  const descs = Object.getOwnPropertyDescriptors(bundle) as Record<string, PropertyDescriptor>;
  for (const key of COMPACT_STRIP_BUNDLE_KEYS) delete descs[key];
  return Object.defineProperties({}, descs) as PersistedWgslSurfaceBundle;
}

const TSL_SAFE_TBN_LINE_RE =
  /^\s*(?:varyings\.)?(?:_fx_\w+_)?(?:v_)?(?:tangent|bitangent|normal)(?:View|World|Local)?(?:Geometry)?\s*=|\bTBN(?:View|World)Matrix\b|\boutput\.m0\s*=\s*vec4<f32>\(\s*normalize\b/;

function rewriteSafeTbnNormalizeWgsl(wgsl: string): string {
  if (!wgsl.includes('normalize')) return wgsl;
  return wgsl
    .split('\n')
    .map((line) =>
      line.includes('normalize') && TSL_SAFE_TBN_LINE_RE.test(line)
        ? line.replace(/\bnormalize\s*\(/g, 'forgeax_safe_norm3(')
        : line,
    )
    .join('\n');
}

const EXTRA_GROUP1_BINDING_RE =
  /@group\(1\)\s*@binding\((\d+)\)\s*var(?:<(storage),\s*read>)?\s+(\w+)\s*:\s*([^;]+);/g;

function reconstructCompactCustomMaterialLayout(
  compact: PersistedWgslCompactRecipe,
): readonly KernelCustomMaterialLayoutEntry[] | undefined {
  if (!compact.extraGroup1Wgsl) return undefined;
  const hasVs =
    compact.sharedCore.includes('fn forgeax_eval_vs_deform(') ||
    compact.sharedCore.includes('fn forgeax_eval_vs_varyings(');
  const slotsIdx = hasVs ? compact.sharedCore.indexOf('fn forgeax_eval_slots(') : -1;
  const preSlots = slotsIdx > 0 ? compact.sharedCore.slice(0, slotsIdx) : '';
  const layout: KernelCustomMaterialLayoutEntry[] = [];
  let samplerVisibility: WgslStageVisibility = 'fragment';
  for (const match of compact.extraGroup1Wgsl.matchAll(EXTRA_GROUP1_BINDING_RE)) {
    const binding = Number(match[1]);
    if (match[2] === 'storage') {
      layout.push({ binding, visibility: 'vertex', kind: 'read-only-storage-buffer' });
      continue;
    }
    const varName = match[3] ?? '';
    const wgslType = (match[4] ?? '').trim();
    const visibility: WgslStageVisibility =
      preSlots && new RegExp(`\\b${varName}\\b`).test(preSlots) ? 'vertex-fragment' : 'fragment';
    if (wgslType === 'sampler' || wgslType === 'sampler_comparison') {
      if (visibility !== 'fragment') samplerVisibility = 'vertex-fragment';
      layout.push({
        binding,
        visibility,
        kind: wgslType === 'sampler_comparison' ? 'sampler-comparison' : 'sampler-filtering',
      });
    } else {
      layout.push({
        binding,
        visibility,
        kind: TEXTURE_LAYOUT_KIND_BY_WGSL[wgslType] ?? 'texture-2d',
      });
    }
  }
  if (layout.length === 0) return undefined;
  for (const stdBinding of [1, 3, 4, 5, 6]) {
    layout.push({ binding: stdBinding, visibility: 'fragment', kind: 'texture-2d' });
  }
  return [{ binding: 2, visibility: samplerVisibility, kind: 'sampler-filtering' }, ...layout];
}

const expandedPersistedBundleMemo = new WeakMap<
  PersistedWgslSurfaceBundle,
  PersistedWgslSurfaceBundle
>();

export function expandPersistedWgslBundle(
  bundle: PersistedWgslSurfaceBundle,
): PersistedWgslSurfaceBundle {
  const surfDesc = Object.getOwnPropertyDescriptor(bundle, 'surfaceWgsl');
  if (
    surfDesc &&
    (surfDesc.get || (typeof surfDesc.value === 'string' && surfDesc.value.length > 0))
  ) {
    return bundle;
  }
  const memoized = expandedPersistedBundleMemo.get(bundle);
  if (memoized) return memoized;
  if (!bundle.compact) return bundle;
  const expanded = expandCompactWgslRecipe(bundle.compact, bundle.evalVertexOffsetWgsl);
  const extra: Record<string, unknown> = {};
  if (!bundle.customMaterialLayout && bundle.compact.extraGroup1Wgsl) {
    const inferredLayout = reconstructCompactCustomMaterialLayout(bundle.compact);
    if (inferredLayout) extra.customMaterialLayout = inferredLayout;
  }
  if (bundle.shaderKey) {
    Object.defineProperty(extra, 'wgsl', {
      get: () => expanded.surfaceWgsl,
      enumerable: true,
      configurable: true,
    });
  }
  const hydrated = cloneKeepingOwnDescriptors<PersistedWgslSurfaceBundle>(
    cloneKeepingOwnDescriptors(bundle, {}),
    Object.defineProperties(extra, Object.getOwnPropertyDescriptors(expanded)),
  );
  expandedPersistedBundleMemo.set(bundle, hydrated);
  expandedPersistedBundleMemo.set(hydrated, hydrated);
  return hydrated;
}

export interface CompiledUniformTrackSpec {
  readonly uniformNodes: readonly object[];
  readonly texAuxReaders: readonly ((mat: WgslRecord) => unknown)[];
  readonly matRefReaders: readonly ((mat: WgslRecord) => unknown)[];
  readonly allTrackable: boolean;
}

export interface CompiledKernelSurfacePlan<TTex = unknown> extends PersistedWgslSurfaceBundle {
  readonly shaderKey: string;
  readonly customMaterialLayout: readonly KernelCustomMaterialLayoutEntry[] | undefined;
  readonly extraVec4Count: number;
  readonly usesViewportDepth: boolean;
  readonly requiresPerFrameCpuRepack: boolean;
  readonly textureSlots: readonly WgslTextureSlot<TTex>[];
  readonly samplerSlots: readonly WgslSamplerSlot[];
  readonly customInstAttrBinding?: WgslCustomAttrBinding | undefined;
  readonly customVertAttrBinding?: WgslCustomAttrBinding | undefined;
  readonly packExtraUniforms: (mat: WgslRecord, scratchBuffer?: Float32Array) => Float32Array;
  readonly uniformTrackSpec?: CompiledUniformTrackSpec | undefined;
}

export interface CompiledWgslSurfaceResult<TTex = unknown> {
  readonly mode: 'builtin-standard' | 'surface-wgsl' | 'standalone-wgsl';
  readonly cacheKey: string;
  readonly compiled: ReturnType<typeof compileSurfaceWgslModule> | undefined;
  readonly standaloneWgsl: string | undefined;
  readonly kernelPlan: CompiledKernelSurfacePlan<TTex> | undefined;
  readonly uniforms: readonly SurfaceUniformBinding[];
  readonly textures: readonly SurfaceTextureBinding[];
  readonly liveTextures: readonly TTex[];
  readonly redirectedGlobals: readonly string[];
  readonly requiresPerFrameCpuRepack: boolean;
}

export const EMPTY_COMPILED_WGSL_SURFACE_RESULT = {
  compiled: undefined,
  standaloneWgsl: undefined,
  kernelPlan: undefined,
  uniforms: [],
  textures: [],
  liveTextures: [],
  redirectedGlobals: [],
  requiresPerFrameCpuRepack: false,
} as const;

export function buildCompiledWgslSurfaceResult<TTex>(
  state: WgslSurfaceStageState<TTex>,
  rawBundle: PersistedWgslSurfaceBundle,
  hostWgsl = SURFACE_HOST_WGSL,
): CompiledWgslSurfaceResult<TTex> {
  const bundle = expandPersistedWgslBundle(rawBundle);
  const matType = typeof state.material.type === 'string' ? state.material.type : 'Material';
  const toneMapped = state.material.toneMapped !== false;
  const kernelPlan = cloneKeepingOwnDescriptors<CompiledKernelSurfacePlan<TTex>>(bundle, {
    shaderKey: state.key,
    customMaterialLayout: state.textures.customMaterialLayout,
    extraVec4Count: state.uniforms.vec4Count,
    usesViewportDepth: state.textures.vpDepthVars.size > 0,
    requiresPerFrameCpuRepack: state.uniforms.requiresRepack,
    textureSlots: state.textures.textureSlots,
    samplerSlots: state.textures.samplerSlots,
    customInstAttrBinding: state.textures.customInstAttrBinding,
    customVertAttrBinding: state.textures.customVertAttrBinding,
    packExtraUniforms: state.uniforms.packExtraUniforms,
    uniformTrackSpec: state.uniforms.uniformTrackSpec,
  });
  const textures: readonly SurfaceTextureBinding[] = state.textures.textureSlots.map(
    (slot, idx) => ({
      name: slot.name,
      textureBinding: idx * 2 + 1,
      samplerBinding: idx * 2 + 2,
    }),
  );
  let compiledMemo: ReturnType<typeof compileSurfaceWgslModule> | null | undefined;
  const getCompiled = () => {
    if (compiledMemo === undefined) {
      compiledMemo = state.standalone
        ? null
        : compileSurfaceWgslModule(hostWgsl, {
            key: `three-tsl:${matType}`,
            evalSurfaceWgsl: bundle.evalSurfaceWgsl,
            ...(bundle.evalVertexOffsetWgsl
              ? { evalVertexOffsetWgsl: bundle.evalVertexOffsetWgsl }
              : {}),
            uniforms: state.uniforms.surfaceUniforms,
            textures,
            unlit: false,
            toneMapped,
          });
    }
    return compiledMemo ?? undefined;
  };
  const liveTextures: TTex[] = [];
  for (let i = 0; i < state.textures.textureSlots.length; i++) {
    const slot = state.textures.textureSlots[i];
    if (slot && !slot.isViewportDepth && slot.texture) liveTextures.push(slot.texture);
  }
  return {
    mode: state.standalone ? 'standalone-wgsl' : 'surface-wgsl',
    cacheKey: state.standalone ? state.key : `${state.key}:${toneMapped ? 1 : 0}`,
    get compiled() {
      return getCompiled();
    },
    get standaloneWgsl() {
      return state.standalone ? bundle.standaloneWgsl : undefined;
    },
    kernelPlan,
    uniforms: state.uniforms.surfaceUniforms,
    textures,
    liveTextures,
    redirectedGlobals: state.snapshot.globals,
    requiresPerFrameCpuRepack: state.uniforms.requiresRepack,
  };
}

const AST_SKIP_NODE_KEYS = new Set<string>([
  'id',
  'uuid',
  '_uuid',
  '_cacheKey',
  '_cacheKeyVersion',
  '_inspectorNode',
  '_matrixUniform',
  '_flipYUniform',
  '_samplerComparison',
  'version',
  'updateType',
  'updateBeforeType',
  'updateAfterType',
  'global',
  'stackTrace',
  'parents',
  'isNode',
]);

const AST_ROOT_NAMES = [
  'colorNode',
  'opacityNode',
  'maskNode',
  'alphaTestNode',
  'normalNode',
  'roughnessNode',
  'metalnessNode',
  'aoNode',
  'emissiveNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'clearcoatNormalNode',
  'positionNode',
  'vertexNode',
  'fragmentNode',
  'outputNode',
] as const;

const astF64Scratch = new Float64Array(1);
const astU32Scratch = new Uint32Array(astF64Scratch.buffer);
const astFnIds = new WeakMap<object, number>();
const astFnSourceHashes = new WeakMap<object, string>();
const astFnFirstInstance = new Map<string, WeakRef<object>>();
const verifiedPureAstFnHashes = new Set<string>();
const taintedAstFnHashes = new Set<string>();
const ctorFilteredKeysCache = new WeakMap<object, readonly string[]>();
let nextAstFnId = 1;

export interface WgslAstTemplateWalk {
  readonly memoryKey: string;
  readonly diskKey: string | undefined;
  readonly fnHashes: readonly string[];
  readonly hasUnverifiedDuplicateFn: boolean;
  readonly uniformNodes: readonly WgslRecord[];
  readonly textureNodes: readonly WgslRecord[];
  readonly uniformLeafMap: ReadonlyMap<object, number>;
  readonly textureLeafMap: ReadonlyMap<object, number>;
}

interface AstHashState {
  readonly material: WgslRecord;
  readonly builtinNodeTags: ReadonlyMap<object, string> | undefined;
  readonly visited: Map<object, number>;
  readonly uniformNodes: WgslRecord[];
  readonly textureNodes: WgslRecord[];
  readonly uniformLeafMap: Map<object, number>;
  readonly textureLeafMap: Map<object, number>;
  readonly fnHashes: string[];
  diskEligible: boolean;
  hasUnverifiedDuplicateFn: boolean;
  h0: number;
  h1: number;
  h2: number;
  h3: number;
  fnMem: number;
  fnDisk: number;
}

function feedAstU32(st: AstHashState, value: number): void {
  const u = value | 0;
  const h0 = Math.imul(st.h0 ^ u, 0x0100_0193);
  const h1 = Math.imul(st.h1 ^ (u + h0), 0x85eb_ca6b);
  st.h0 = h0;
  st.h1 = h1;
  st.h2 = ((st.h2 + h0) ^ (h1 >>> 11)) | 0;
  st.h3 = ((st.h3 ^ h1) + (st.h2 >>> 13)) | 0;
}

function feedAstStr(st: AstHashState, text: string): void {
  feedAstU32(st, text.length);
  for (let i = 0; i < text.length; i += 1) {
    feedAstU32(st, text.charCodeAt(i));
  }
}

function feedAstF64(st: AstHashState, num: number): void {
  astF64Scratch[0] = Number.isNaN(num) ? Number.NaN : num;
  feedAstU32(st, astU32Scratch[0] ?? 0);
  feedAstU32(st, astU32Scratch[1] ?? 0);
}

function hashString64Hex(text: string): string {
  let h0 = 0x811c_9dc5;
  let h1 = 0x9e37_79b9;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h0 = Math.imul(h0 ^ ch, 0x0100_0193);
    h1 = Math.imul(h1 ^ (ch + (h0 >>> 7)), 0x85eb_ca6b);
  }
  return `${(h0 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

function resolveAstFnDiskHash(
  fnObj: object,
): { readonly hash: string; readonly unverifiedDuplicate: boolean } | undefined {
  let hash = astFnSourceHashes.get(fnObj);
  if (hash === undefined) {
    let src = '';
    try {
      src = Function.prototype.toString.call(fnObj);
    } catch {
      return undefined;
    }
    if (src.includes('[native code]')) return undefined;
    hash = `${hashString64Hex(src)}:${src.length}`;
    astFnSourceHashes.set(fnObj, hash);
  }
  if (taintedAstFnHashes.has(hash)) return undefined;
  const first = astFnFirstInstance.get(hash)?.deref();
  let unverifiedDuplicate = false;
  if (first === undefined) {
    astFnFirstInstance.set(hash, new WeakRef(fnObj));
  } else if (first !== fnObj && !verifiedPureAstFnHashes.has(hash)) {
    unverifiedDuplicate = true;
  }
  return { hash, unverifiedDuplicate };
}

export function isTaintedWgslTemplateFnHash(fnHash: string): boolean {
  return taintedAstFnHashes.has(fnHash);
}

export function taintWgslTemplateFnHashes(fnHashes: readonly string[]): void {
  for (const fnHash of fnHashes) {
    taintedAstFnHashes.add(fnHash);
    verifiedPureAstFnHashes.delete(fnHash);
    astFnFirstInstance.delete(fnHash);
  }
}

export function markVerifiedPureWgslTemplateFnHashes(fnHashes: readonly string[]): void {
  for (const fnHash of fnHashes) {
    if (!taintedAstFnHashes.has(fnHash)) {
      verifiedPureAstFnHashes.add(fnHash);
    }
  }
}

function feedAstFunction(fnObj: object, st: AstHashState): void {
  feedAstU32(st, 0x71);
  let fnId = astFnIds.get(fnObj);
  if (fnId === undefined) {
    fnId = nextAstFnId++;
    astFnIds.set(fnObj, fnId);
  }
  st.fnMem = Math.imul(st.fnMem ^ (fnId + st.h0), 0x0100_0193);
  const resolved = resolveAstFnDiskHash(fnObj);
  if (resolved === undefined) {
    st.diskEligible = false;
    return;
  }
  if (resolved.unverifiedDuplicate) {
    st.hasUnverifiedDuplicateFn = true;
  }
  for (let i = 0; i < resolved.hash.length; i += 1) {
    st.fnDisk = Math.imul(st.fnDisk ^ (resolved.hash.charCodeAt(i) + st.h1), 0x85eb_ca6b);
  }
  if (!st.fnHashes.includes(resolved.hash)) st.fnHashes.push(resolved.hash);
}

function feedAstTextureSig(texVal: unknown, st: AstHashState): void {
  feedAstU32(st, 0x72);
  if (!texVal || typeof texVal !== 'object') {
    feedAstU32(st, 0);
    return;
  }
  const tex = texVal as WgslRecord;
  if (tex.isTexture !== true) {
    feedAstU32(st, 1);
    return;
  }
  const kind =
    tex.isCubeTexture === true
      ? 2
      : tex.isDepthTexture === true
        ? 3
        : tex.isDataArrayTexture === true || tex.isCompressedArrayTexture === true
          ? 4
          : 5;
  feedAstU32(st, (kind << 4) | (tex.flipY === false ? 0 : 1));
  feedAstU32(st, typeof tex.channel === 'number' ? tex.channel | 0 : 0);
  feedAstStr(st, typeof tex.colorSpace === 'string' ? tex.colorSpace : '');
  feedAstStr(st, mapWgslSamplerDesc(tex, false).key);
}

function feedAstUniformKind(val: unknown, st: AstHashState): void {
  feedAstU32(st, 0x73);
  if (val === null || val === undefined) {
    feedAstU32(st, 0);
    return;
  }
  if (typeof val !== 'object') {
    feedAstStr(st, typeof val);
    return;
  }
  const rec = val as WgslRecord;
  const tag = rec.isColor
    ? 1
    : rec.isVector2
      ? 2
      : rec.isVector3
        ? 3
        : rec.isVector4
          ? 4
          : rec.isMatrix3
            ? 5
            : rec.isMatrix4
              ? 6
              : 7;
  feedAstU32(st, tag);
  if (tag === 7) {
    feedAstStr(st, (rec.constructor as { name?: string } | undefined)?.name ?? 'obj');
  }
}

function getFilteredSortedNodeKeys(node: WgslRecord): readonly string[] {
  const ctor = node.constructor;
  if (typeof ctor === 'function') {
    const cached = ctorFilteredKeysCache.get(ctor);
    if (cached !== undefined) {
      const own = Object.keys(node);
      if (own.filter((k) => !AST_SKIP_NODE_KEYS.has(k)).length === cached.length) {
        return cached;
      }
    }
  }
  const keys = Object.keys(node)
    .filter((k) => !AST_SKIP_NODE_KEYS.has(k))
    .sort();
  if (typeof ctor === 'function' && !ctorFilteredKeysCache.has(ctor)) {
    ctorFilteredKeysCache.set(ctor, keys);
  }
  return keys;
}

function tryFeedAstMathObject(rec: WgslRecord, st: AstHashState): boolean {
  if (rec.isColor === true) {
    feedAstU32(st, 0x41);
    feedAstF64(st, Number(rec.r ?? 0));
    feedAstF64(st, Number(rec.g ?? 0));
    feedAstF64(st, Number(rec.b ?? 0));
    return true;
  }
  if (rec.isVector2 === true || rec.isVector3 === true || rec.isVector4 === true) {
    feedAstU32(st, 0x42);
    feedAstF64(st, Number(rec.x ?? 0));
    feedAstF64(st, Number(rec.y ?? 0));
    if (rec.isVector3 === true || rec.isVector4 === true) feedAstF64(st, Number(rec.z ?? 0));
    if (rec.isVector4 === true) feedAstF64(st, Number(rec.w ?? 0));
    return true;
  }
  if ((rec.isMatrix3 === true || rec.isMatrix4 === true) && Array.isArray(rec.elements)) {
    feedAstU32(st, 0x43);
    for (const el of rec.elements as readonly number[]) feedAstF64(st, Number(el));
    return true;
  }
  return tryFeedAstRotationOrTexture(rec, st);
}

function tryFeedAstRotationOrTexture(rec: WgslRecord, st: AstHashState): boolean {
  if (rec.isQuaternion === true || rec.isEuler === true) {
    feedAstU32(st, 0x45);
    feedAstF64(st, Number(rec.x ?? rec._x ?? 0));
    feedAstF64(st, Number(rec.y ?? rec._y ?? 0));
    feedAstF64(st, Number(rec.z ?? rec._z ?? 0));
    feedAstF64(st, Number(rec.w ?? rec._w ?? 0));
    return true;
  }
  if (rec.isTexture === true) {
    feedAstTextureSig(rec, st);
    return true;
  }
  return false;
}

function feedAstMathOrPlainObject(rec: WgslRecord, st: AstHashState, depth: number): boolean {
  if (tryFeedAstMathObject(rec, st)) return true;
  const proto = Object.getPrototypeOf(rec);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(rec).sort();
  feedAstU32(st, 0x44);
  feedAstU32(st, keys.length);
  for (const key of keys) {
    feedAstStr(st, key);
    const propVal = rec[key];
    const normalizedVal =
      key === 'name' && typeof propVal === 'string' && /^fn\d+$/.test(propVal) ? 'fn#' : propVal;
    if (!feedAstValue(normalizedVal, st, depth + 1)) return false;
  }
  return true;
}

function isDisallowedAstNode(node: WgslRecord, material: WgslRecord): boolean {
  if (Object.hasOwn(node, 'update') || Object.hasOwn(node, 'updateBefore')) return true;
  if (node.isStorageBufferNode === true) return true;
  if (node.isAttributeNode === true && node.attribute != null) return true;
  if (node.isMaterialReferenceNode === true) {
    return node.material != null && node.material !== material;
  }
  return node.isReferenceNode === true || node.isReferenceBaseNode === true;
}

function feedAstNodeProperties(
  node: WgslRecord,
  skipValue: boolean,
  st: AstHashState,
  depth: number,
): boolean {
  const isMatRef = node.isMaterialReferenceNode === true;
  for (const key of getFilteredSortedNodeKeys(node)) {
    if (!Object.hasOwn(node, key)) continue;
    if (skipValue && (key === 'value' || key === '_value')) continue;
    if (
      isMatRef &&
      (key === 'material' || key === 'reference' || key === 'object' || key === 'node')
    ) {
      continue;
    }
    feedAstStr(st, key);
    if (!feedAstValue(node[key], st, depth + 1)) return false;
  }
  feedAstU32(st, 0x5f);
  return true;
}

function resolveAstMatRefTarget(material: WgslRecord, node: WgslRecord): unknown {
  const chain =
    Array.isArray(node.properties) && node.properties.length > 0
      ? (node.properties as readonly string[])
      : typeof node.property === 'string' && node.property.length > 0
        ? node.property.split('.')
        : undefined;
  if (!chain) return undefined;
  let cur: unknown = material;
  for (const seg of chain) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as WgslRecord)[seg];
  }
  return cur;
}

function resolveBuiltinAstNodeTag(
  node: WgslRecord,
  builtinNodeTags: ReadonlyMap<object, string> | undefined,
): string | undefined {
  const direct = builtinNodeTags?.get(node);
  if (direct !== undefined) return direct;
  if (
    node.isUniformNode === true &&
    typeof node.name === 'string' &&
    node.name.length > 0 &&
    node.name in WGSL_GLOBAL_VIEW_EXPRS
  ) {
    return `global:${node.name}`;
  }
  return undefined;
}

function feedAstNode(node: WgslRecord, st: AstHashState, depth: number): boolean {
  if (depth > 384 || st.visited.size >= 16384) return false;
  const prev = st.visited.get(node);
  if (prev !== undefined) {
    feedAstU32(st, 0x50);
    feedAstU32(st, prev);
    return true;
  }
  const builtinTag = resolveBuiltinAstNodeTag(node, st.builtinNodeTags);
  if (builtinTag !== undefined) {
    const id = st.visited.size;
    st.visited.set(node, id);
    feedAstU32(st, 0x52);
    feedAstU32(st, id);
    feedAstStr(st, builtinTag);
    return true;
  }
  if (isDisallowedAstNode(node, st.material)) return false;
  const id = st.visited.size;
  st.visited.set(node, id);
  const ctor = node.constructor as { type?: string; name?: string } | undefined;
  feedAstU32(st, 0x51);
  feedAstU32(st, id);
  feedAstStr(st, ctor?.type ?? ctor?.name ?? '');
  feedAstStr(st, typeof node.nodeType === 'string' ? node.nodeType : '');
  if (node.isMaterialReferenceNode === true) {
    const target = resolveAstMatRefTarget(st.material, node);
    const isTex =
      node.uniformType === 'texture' ||
      Boolean(target && typeof target === 'object' && (target as WgslRecord).isTexture === true);
    if (isTex) feedAstTextureSig(target, st);
    else feedAstUniformKind(target, st);
    return feedAstNodeProperties(node, true, st, depth);
  }
  if (node.isTextureNode === true) {
    st.textureLeafMap.set(node, st.textureNodes.length);
    st.textureNodes.push(node);
    feedAstTextureSig(node.value, st);
    return feedAstNodeProperties(node, true, st, depth);
  }
  if (node.isUniformNode === true && node.isConstNode !== true) {
    st.uniformLeafMap.set(node, st.uniformNodes.length);
    st.uniformNodes.push(node);
    feedAstUniformKind(node.value, st);
    return feedAstNodeProperties(node, true, st, depth);
  }
  return feedAstNodeProperties(node, false, st, depth);
}

function feedAstValue(val: unknown, st: AstHashState, depth: number): boolean {
  if (depth > 384) return false;
  if (val === null || val === undefined) {
    feedAstU32(st, val === null ? 1 : 2);
    return true;
  }
  const kind = typeof val;
  if (kind === 'number') {
    feedAstU32(st, 3);
    feedAstF64(st, val as number);
    return true;
  }
  if (kind === 'string') {
    feedAstU32(st, 4);
    feedAstStr(st, val as string);
    return true;
  }
  if (kind === 'boolean') {
    feedAstU32(st, val ? 6 : 5);
    return true;
  }
  if (kind === 'function') {
    const fnRec = val as unknown as WgslRecord;
    if (fnRec.isNode === true) {
      const inner = fnRec.shaderNode as WgslRecord | undefined;
      return feedAstNode(inner && inner.isNode === true ? inner : fnRec, st, depth);
    }
    feedAstFunction(val as object, st);
    return true;
  }
  if (kind !== 'object') return false;
  if (val === st.material) {
    feedAstU32(st, 7);
    return true;
  }
  if (Array.isArray(val)) {
    feedAstU32(st, 8);
    feedAstU32(st, val.length);
    for (const item of val) {
      if (!feedAstValue(item, st, depth + 1)) return false;
    }
    return true;
  }
  const rec = val as WgslRecord;
  if (rec.isNode === true) return feedAstNode(rec, st, depth);
  return feedAstMathOrPlainObject(rec, st, depth);
}

function feedMaterialFallbackScalars(
  material: WgslRecord,
  standalone: boolean,
  st: AstHashState,
): void {
  const feedColorFallback = (nodeKey: string, propKey: string, defVal: number) => {
    if (material[nodeKey] != null) {
      feedAstU32(st, 0x61);
      return;
    }
    const c = material[propKey] as { r?: number; g?: number; b?: number } | undefined;
    feedAstF64(st, typeof c?.r === 'number' ? c.r : defVal);
    feedAstF64(st, typeof c?.g === 'number' ? c.g : defVal);
    feedAstF64(st, typeof c?.b === 'number' ? c.b : defVal);
  };
  const feedNumFallback = (nodeKey: string, propKey: string, defVal: number) => {
    if (material[nodeKey] != null) {
      feedAstU32(st, 0x62);
      return;
    }
    const raw = material[propKey];
    feedAstF64(st, typeof raw === 'number' ? raw : defVal);
  };
  feedColorFallback('colorNode', 'color', 1);
  if (!standalone) feedColorFallback('emissiveNode', 'emissive', 0);
  feedNumFallback('opacityNode', 'opacity', 1);
  feedNumFallback('roughnessNode', 'roughness', 0.5);
  feedNumFallback('metalnessNode', 'metalness', 0);
  feedNumFallback('alphaTestNode', 'alphaTest', 0);
  feedNumFallback('clearcoatNode', 'clearcoat', 0);
  feedNumFallback('clearcoatRoughnessNode', 'clearcoatRoughness', 0);
  const alphaCutoff = typeof material.alphaTest === 'number' ? material.alphaTest : 0;
  feedAstU32(st, alphaCutoff > 0 ? 1 : 0);
}

function formatAstHex128(st: AstHashState, sideSalt: number): string {
  const mix = (x: number): string => {
    let v = x | 0;
    v ^= v >>> 16;
    v = Math.imul(v, 0x85eb_ca6b);
    v ^= v >>> 13;
    v = Math.imul(v, 0xc2b2_ae35);
    return ((v ^ (v >>> 16)) >>> 0).toString(16).padStart(8, '0');
  };
  return `${mix(st.h0 ^ sideSalt)}${mix(st.h1 + sideSalt)}${mix(st.h2 ^ (sideSalt >>> 7))}${mix(st.h3 + (sideSalt << 3))}`;
}

function resolveCustomProgramCacheKeyTag(material: WgslRecord): string | undefined {
  const fn = material.customProgramCacheKey;
  if (typeof fn !== 'function') return '';
  const proto = Object.getPrototypeOf(material) as WgslRecord | null;
  if (fn === proto?.customProgramCacheKey) return '';
  try {
    return String((fn as () => unknown).call(material) ?? '');
  } catch {
    return undefined;
  }
}

export function walkWgslMaterialAstTemplate(
  material: WgslRecord,
  attrSignature: string,
  standalone: boolean,
  hasCustomPosition: boolean,
  isDefaultHostWgsl: boolean,
  builtinNodeTags?: ReadonlyMap<object, string>,
): WgslAstTemplateWalk | undefined {
  if (hasCustomPosition || !isDefaultHostWgsl) return undefined;
  const customCacheTag = resolveCustomProgramCacheKeyTag(material);
  if (customCacheTag === undefined) return undefined;
  const matType = typeof material.type === 'string' ? material.type : 'Material';
  const st: AstHashState = {
    material,
    builtinNodeTags,
    visited: new Map(),
    uniformNodes: [],
    textureNodes: [],
    uniformLeafMap: new Map(),
    textureLeafMap: new Map(),
    fnHashes: [],
    diskEligible: true,
    hasUnverifiedDuplicateFn: false,
    h0: 0x811c_9dc5,
    h1: 0x9e37_79b9,
    h2: 0x85eb_ca6b,
    h3: 0xc2b2_ae35,
    fnMem: 0x27d4_eb2d,
    fnDisk: 0x1656_67b1,
  };
  feedAstStr(st, matType);
  feedAstStr(st, attrSignature);
  if (customCacheTag.length > 0) feedAstStr(st, customCacheTag);
  const sideBits = typeof material.side === 'number' ? material.side & 3 : 0;
  const normalMapBits = typeof material.normalMapType === 'number' ? material.normalMapType & 3 : 0;
  feedAstU32(
    st,
    (standalone ? 1 : 0) |
      (material.toneMapped !== false ? 2 : 0) |
      (material.vertexColors === true ? 4 : 0) |
      (material.flatShading === true ? 8 : 0) |
      (sideBits << 4) |
      (normalMapBits << 6) |
      (isSurfaceMaterialTransparent(material) ? 256 : 0) |
      (material.alphaHash === true ? 512 : 0) |
      (material.alphaMap != null ? 1024 : 0) |
      (isPhysicalSurfaceRecord(material) ? 2048 : 0),
  );
  feedMaterialFallbackScalars(material, standalone, st);
  for (const rootName of AST_ROOT_NAMES) {
    const rootNode = material[rootName];
    if (rootNode == null) continue;
    feedAstStr(st, rootName);
    if (!feedAstValue(rootNode, st, 0)) return undefined;
  }
  const prefix = `tsl-ast-v${TSL_TEMPLATE_DISK_CACHE_VERSION}:${matType}:`;
  const memoryKey = `${prefix}${formatAstHex128(st, st.fnMem)}`;
  const diskKey = st.diskEligible ? `${prefix}${formatAstHex128(st, st.fnDisk)}` : undefined;
  return {
    memoryKey,
    diskKey,
    fnHashes: st.fnHashes,
    hasUnverifiedDuplicateFn: st.hasUnverifiedDuplicateFn,
    uniformNodes: st.uniformNodes,
    textureNodes: st.textureNodes,
    uniformLeafMap: st.uniformLeafMap,
    textureLeafMap: st.textureLeafMap,
  };
}

function serializePersistedTextureSpecs<TTex>(
  slots: readonly WgslTextureSlot<TTex>[],
  walk: WgslAstTemplateWalk,
): PersistedWgslTextureSlotSpec[] | undefined {
  const textureSpecs: PersistedWgslTextureSlotSpec[] = [];
  for (const slot of slots) {
    if (slot.explicitMaterial) return undefined;
    const baseSpec = {
      name: slot.name,
      group1Binding: slot.group1Binding,
      ...(slot.samplerGroup1Binding !== undefined
        ? { samplerGroup1Binding: slot.samplerGroup1Binding }
        : {}),
      mergeable: slot.mergeable,
      samplerDesc: slot.samplerDesc,
    };
    if (slot.isViewportDepth) {
      textureSpecs.push({ ...baseSpec, kind: 'viewport-depth' });
    } else if (slot.materialRefProperty) {
      textureSpecs.push({ ...baseSpec, kind: 'material-ref', prop: slot.materialRefProperty });
    } else {
      const texNode = slot.textureNode as
        | (WgslTextureNodeLike & { getBase?: () => unknown })
        | undefined;
      const baseNode = typeof texNode?.getBase === 'function' ? texNode.getBase() : undefined;
      const leafIndex =
        (texNode ? walk.textureLeafMap.get(texNode as object) : undefined) ??
        (baseNode && typeof baseNode === 'object' ? walk.textureLeafMap.get(baseNode) : undefined);
      if (leafIndex === undefined) return undefined;
      textureSpecs.push({ ...baseSpec, kind: 'texture-leaf', leafIndex });
    }
  }
  return textureSpecs;
}

function serializePersistedReaderSpecs(
  rawReaders: WgslSurfaceStageState<unknown>['uniforms']['rawReaders'],
  walk: WgslAstTemplateWalk,
): PersistedWgslUniformReaderSpec[] | undefined {
  const readerSpecs: PersistedWgslUniformReaderSpec[] = [];
  for (const raw of rawReaders) {
    const baseReader = {
      op: raw.op,
      dst: raw.dst,
      name: raw.name,
      kind: raw.kind,
      byteOffset: raw.byteOffset,
      dynamic: raw.dynamic,
    };
    if (raw.texAuxSlot !== undefined) {
      readerSpecs.push({ ...baseReader, sourceKind: 'tex-aux', slotIndex: raw.texAuxSlot });
    } else if (raw.matRef) {
      if (raw.matRef.explicitMat) return undefined;
      readerSpecs.push({
        ...baseReader,
        sourceKind: 'mat-ref',
        prop: raw.matRef.prop,
        ...(raw.matRef.props ? { props: raw.matRef.props } : {}),
      });
    } else {
      const leafIndex = raw.node ? walk.uniformLeafMap.get(raw.node) : undefined;
      if (leafIndex === undefined) return undefined;
      readerSpecs.push({ ...baseReader, sourceKind: 'uniform-leaf', leafIndex });
    }
  }
  return readerSpecs;
}

export function attachPersistedWgslTemplate<TTex>(
  bundle: PersistedWgslSurfaceBundle,
  state: WgslSurfaceStageState<TTex>,
  attrSignature: string,
  walk: WgslAstTemplateWalk,
): PersistedWgslSurfaceBundle | undefined {
  if (state.snapshot.hasExtRef) return undefined;
  const textureSpecs = serializePersistedTextureSpecs(state.textures.textureSlots, walk);
  if (!textureSpecs) return undefined;
  const readerSpecs = serializePersistedReaderSpecs(state.uniforms.rawReaders, walk);
  if (!readerSpecs) return undefined;
  const extra: Record<string, unknown> = {
    shaderKey: state.key,
    semanticKey: state.semanticKey,
    attrSignature,
    standalone: state.standalone,
    extraVec4Count: state.uniforms.vec4Count,
    maxTextureSlot: state.textures.textureSlots.length,
    uniformCount: walk.uniformNodes.length,
    textureCount: walk.textureNodes.length,
    storageCount: 0,
    usesViewportDepth: state.textures.vpDepthVars.size > 0,
    requiresPerFrameCpuRepack: state.uniforms.requiresRepack,
    redirectedGlobals: state.snapshot.globals,
    customMaterialLayout: state.textures.customMaterialLayout,
    samplerSlots: state.textures.samplerSlots,
    customInstAttrBinding: state.textures.customInstAttrBinding,
    customVertAttrBinding: state.textures.customVertAttrBinding,
    textureSpecs,
    storageSpecs: [],
    readerSpecs,
    ...(walk.fnHashes.length > 0 ? { fnHashes: walk.fnHashes } : {}),
  };
  Object.defineProperty(extra, 'wgsl', {
    get: () => bundle.surfaceWgsl,
    enumerable: true,
    configurable: true,
  });
  return cloneKeepingOwnDescriptors<PersistedWgslSurfaceBundle>(bundle, extra);
}

function buildTemplateUniformReader<TTex>(
  spec: PersistedWgslUniformReaderSpec,
  textureSlots: readonly WgslTextureSlot<TTex>[],
  uniformNodes: readonly WgslRecord[],
): (mat: WgslRecord) => unknown {
  if (spec.sourceKind === 'tex-aux') {
    const slot = textureSlots[spec.slotIndex ?? 0];
    return (mat: WgslRecord) => {
      const liveTex = (
        slot?.materialRefProperty
          ? readMaterialPropertyPath(mat, slot.materialRefProperty)
          : (slot?.textureNode?.value ?? slot?.texture)
      ) as TextureAuxReadable | undefined;
      return spec.op === 1 ? (liveTex?.flipY === true ? 1 : 0) : readTextureAuxMatrixValue(liveTex);
    };
  }
  if (spec.sourceKind === 'mat-ref') {
    const propPath = spec.prop || (spec.props && spec.props.length > 0 ? spec.props.join('.') : '');
    return (mat: WgslRecord) => readMaterialPropertyPath(mat, propPath);
  }
  const uNode = uniformNodes[spec.leafIndex ?? 0];
  return () => uNode?.value;
}

function isTemplateCompatibleWithAstWalk(
  bundle: PersistedWgslSurfaceBundle,
  walk: WgslAstTemplateWalk,
): bundle is PersistedWgslSurfaceBundle & {
  shaderKey: string;
  textureSpecs: readonly PersistedWgslTextureSlotSpec[];
  readerSpecs: readonly PersistedWgslUniformReaderSpec[];
} {
  if (
    !bundle.shaderKey ||
    !Array.isArray(bundle.textureSpecs) ||
    !Array.isArray(bundle.readerSpecs)
  ) {
    return false;
  }
  if (bundle.uniformCount !== walk.uniformNodes.length) return false;
  if (bundle.textureCount !== walk.textureNodes.length) return false;
  return !bundle.fnHashes?.some((fnHash) => taintedAstFnHashes.has(fnHash));
}

function hydrateTemplateTextureSlots<TTex>(
  specs: readonly PersistedWgslTextureSlotSpec[],
  material: WgslRecord,
  walk: WgslAstTemplateWalk,
): WgslTextureSlot<TTex>[] {
  const textureSlots: WgslTextureSlot<TTex>[] = [];
  for (const spec of specs) {
    let texture: TTex | undefined;
    let textureNode: WgslTextureNodeLike | undefined;
    if (spec.kind === 'material-ref' && spec.prop) {
      texture = readMaterialPropertyPath(material, spec.prop) as TTex | undefined;
    } else if (spec.kind === 'texture-leaf') {
      const rawNode = walk.textureNodes[spec.leafIndex ?? 0] as
        | (WgslTextureNodeLike & { getBase?: () => unknown })
        | undefined;
      const baseNode = typeof rawNode?.getBase === 'function' ? rawNode.getBase() : undefined;
      textureNode = (baseNode ?? rawNode) as WgslTextureNodeLike | undefined;
      texture = (textureNode?.value ?? rawNode?.value) as TTex | undefined;
    }
    textureSlots.push({
      name: spec.name,
      group1Binding: spec.group1Binding,
      samplerGroup1Binding: spec.samplerGroup1Binding,
      isViewportDepth: spec.kind === 'viewport-depth',
      mergeable: spec.mergeable,
      materialRefProperty: spec.kind === 'material-ref' ? spec.prop : undefined,
      explicitMaterial: undefined,
      texture,
      textureNode,
      samplerDesc: spec.samplerDesc,
    });
  }
  return textureSlots;
}

function createTemplateUniformPacker(
  vec4Count: number,
  readers: readonly { op: number; dst: number; read: (mat: WgslRecord) => unknown }[],
): (mat: WgslRecord, scratchBuffer?: Float32Array) => Float32Array {
  return (mat: WgslRecord, scratchBuffer?: Float32Array): Float32Array => {
    const floatLen = Math.max(4, vec4Count * 4);
    const buf =
      scratchBuffer && scratchBuffer.length >= floatLen
        ? scratchBuffer
        : new Float32Array(floatLen);
    const dst = buf.length === floatLen ? buf : buf.subarray(0, floatLen);
    dst.fill(0);
    for (const reader of readers) {
      packExtraUniformValue(reader.op, reader.read(mat), dst, reader.dst);
    }
    return dst;
  };
}

export function instantiateCompiledWgslFromTemplate<TTex>(
  rawBundle: PersistedWgslSurfaceBundle,
  material: WgslRecord,
  walk: WgslAstTemplateWalk,
  hostWgsl = SURFACE_HOST_WGSL,
): CompiledWgslSurfaceResult<TTex> | undefined {
  if (!isTemplateCompatibleWithAstWalk(rawBundle, walk)) return undefined;
  const bundle = expandPersistedWgslBundle(rawBundle) as PersistedWgslSurfaceBundle & {
    shaderKey: string;
    textureSpecs: readonly PersistedWgslTextureSlotSpec[];
    readerSpecs: readonly PersistedWgslUniformReaderSpec[];
  };
  const textureSlots = hydrateTemplateTextureSlots<TTex>(bundle.textureSpecs, material, walk);
  const vec4Count = bundle.extraVec4Count ?? 0;
  const seenNodes = new Set<object>();
  const uniformNodes: object[] = [];
  const texAuxReaders: ((mat: WgslRecord) => unknown)[] = [];
  const matRefReaders: ((mat: WgslRecord) => unknown)[] = [];
  let allTrackable = true;
  const readers = bundle.readerSpecs.map((spec) => {
    const read = buildTemplateUniformReader(spec, textureSlots, walk.uniformNodes);
    if (spec.sourceKind === 'tex-aux') {
      const slot = textureSlots[spec.slotIndex ?? 0];
      texAuxReaders.push((mat: WgslRecord) =>
        slot?.materialRefProperty
          ? readMaterialPropertyPath(mat, slot.materialRefProperty)
          : (slot?.textureNode?.value ?? slot?.texture),
      );
    } else if (spec.sourceKind === 'mat-ref') {
      matRefReaders.push(read);
    } else {
      const uNode = walk.uniformNodes[spec.leafIndex ?? 0];
      if (uNode && typeof uNode === 'object') {
        if (!seenNodes.has(uNode)) {
          seenNodes.add(uNode);
          uniformNodes.push(uNode);
        }
      } else {
        allTrackable = false;
      }
    }
    return { op: spec.op, dst: spec.dst, read };
  });
  const uniformTrackSpec: CompiledUniformTrackSpec = {
    uniformNodes,
    texAuxReaders,
    matRefReaders,
    allTrackable,
  };
  const surfaceUniforms: readonly SurfaceUniformBinding[] = bundle.readerSpecs.map((spec) => ({
    name: spec.name,
    kind: spec.kind,
    byteOffset: spec.byteOffset,
    dynamic: spec.dynamic,
  }));
  const standalone = bundle.standalone === true;
  const toneMapped = material.toneMapped !== false;
  const matType = typeof material.type === 'string' ? material.type : 'Material';
  const kernelPlan = cloneKeepingOwnDescriptors<CompiledKernelSurfacePlan<TTex>>(bundle, {
    shaderKey: bundle.shaderKey,
    customMaterialLayout: bundle.customMaterialLayout,
    extraVec4Count: vec4Count,
    usesViewportDepth: bundle.usesViewportDepth === true,
    requiresPerFrameCpuRepack: bundle.requiresPerFrameCpuRepack === true,
    textureSlots,
    samplerSlots: bundle.samplerSlots ?? [],
    customInstAttrBinding: bundle.customInstAttrBinding,
    customVertAttrBinding: bundle.customVertAttrBinding,
    packExtraUniforms: createTemplateUniformPacker(vec4Count, readers),
    uniformTrackSpec,
  });
  const textures: readonly SurfaceTextureBinding[] = textureSlots.map((slot, idx) => ({
    name: slot.name,
    textureBinding: idx * 2 + 1,
    samplerBinding: idx * 2 + 2,
  }));
  let compiledMemo: ReturnType<typeof compileSurfaceWgslModule> | null | undefined;
  const getCompiled = () => {
    if (compiledMemo === undefined) {
      compiledMemo = standalone
        ? null
        : compileSurfaceWgslModule(hostWgsl, {
            key: `three-tsl:${matType}`,
            evalSurfaceWgsl: bundle.evalSurfaceWgsl,
            ...(bundle.evalVertexOffsetWgsl
              ? { evalVertexOffsetWgsl: bundle.evalVertexOffsetWgsl }
              : {}),
            uniforms: surfaceUniforms,
            textures,
            unlit: false,
            toneMapped,
          });
    }
    return compiledMemo ?? undefined;
  };
  const liveTextures: TTex[] = [];
  for (let i = 0; i < textureSlots.length; i++) {
    const slot = textureSlots[i];
    if (slot && !slot.isViewportDepth && slot.texture) liveTextures.push(slot.texture);
  }
  return {
    mode: standalone ? 'standalone-wgsl' : 'surface-wgsl',
    cacheKey: standalone ? bundle.shaderKey : `${bundle.shaderKey}:${toneMapped ? 1 : 0}`,
    get compiled() {
      return getCompiled();
    },
    get standaloneWgsl() {
      return standalone ? bundle.standaloneWgsl : undefined;
    },
    kernelPlan,
    uniforms: surfaceUniforms,
    textures,
    liveTextures,
    redirectedGlobals: bundle.redirectedGlobals ?? [],
    requiresPerFrameCpuRepack: bundle.requiresPerFrameCpuRepack === true,
  };
}

// ============================================================================
// Fullscreen Post-Processing WGSL Flattening & Kernel/RenderPath Feature Execution
// ============================================================================

export type PostPassTextureKind =
  | 'scene-depth'
  | 'gbuf-normal'
  | 'gbuf-diffuse'
  | 'gbuf-metalrough'
  | 'gbuf-roughness'
  | 'motion-vectors';

export type PostBaseTextureKind = 'scene-color' | 'zero' | PostPassTextureKind;

export type CompiledPostTextureSource<TTex = unknown> =
  | { readonly kind: PostBaseTextureKind }
  | { readonly kind: 'isolated-scene'; readonly sceneIndex: number }
  | { readonly kind: 'pass-output'; readonly passIndex: number }
  | {
      readonly kind: 'external-texture';
      readonly texture: TTex;
      readonly textureNode?: { readonly value?: TTex | undefined } | undefined;
    };

export interface CompiledPostBloomConfig {
  readonly intensity: number;
  readonly radius: number;
  readonly threshold: number;
}

export interface CompiledPostAoConfig {
  readonly radius: number;
  readonly thickness: number;
  readonly intensity: number;
  readonly samples: number;
  readonly downsample: boolean;
}

export interface CompiledPostFlatBinding<TTex = unknown> {
  readonly flatBinding: number;
  readonly kind: 'uniform' | 'sampler' | 'texture';
  readonly isDepth: boolean;
  readonly raw: WgslBindingLike;
  readonly bytes: Uint8Array | undefined;
  readonly source: CompiledPostTextureSource<TTex> | undefined;
}

export interface CompiledPostPassBase<TTex = unknown, THost = PostStageHostLike> {
  readonly kind: 'wgsl-builder';
  readonly name: string;
  readonly scale: number;
  readonly format: 'hdr' | 'output';
  readonly wgsl: string;
  readonly wgslMsaa: string | undefined;
  readonly bindings: readonly CompiledPostFlatBinding<TTex>[];
  readonly sources: readonly CompiledPostTextureSource<TTex>[];
  readonly usesDepth: boolean;
  readonly host: THost;
}

export interface CompiledPostGraphPlanBase<
  TTex = unknown,
  TScene = unknown,
  TCam = unknown,
  TPass extends CompiledPostPassBase<TTex> = CompiledPostPassBase<TTex>,
> {
  readonly key: string;
  readonly primaryScene: TScene;
  readonly primaryCamera: TCam;
  readonly primaryPassOptions: { samples?: number } | undefined;
  readonly primarySampleCount: 1 | 4 | undefined;
  readonly isolatedScenePasses: readonly {
    readonly index: number;
    readonly scene: TScene;
    readonly camera: TCam;
    readonly scale: number;
  }[];
  readonly outputColorTransform: boolean;
  readonly isBareScenePass: boolean;
  readonly fxaa: boolean;
  readonly ao: CompiledPostAoConfig | undefined;
  readonly bloom: CompiledPostBloomConfig | undefined;
  readonly usesDepth: boolean;
  readonly usesGBuffer: boolean;
  readonly usesVelocity: boolean;
  readonly gbufferNormalMode: 'view' | 'view-packed' | 'world' | undefined;
  readonly passes: readonly TPass[];
}

const FULLSCREEN_TRI_NO_UV_WGSL =
  '@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> { var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, 3.0), vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0)); return vec4<f32>(p[idx], 0.0, 1.0); }';

const FULLSCREEN_TRI_UV0_WGSL =
  'struct ForgeaxPostVsOut { @builtin(position) pos: vec4<f32>, @location(0) v_0: vec2<f32>, };\n@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> ForgeaxPostVsOut { var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, 3.0), vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0)); var uv = array<vec2<f32>, 3>(vec2<f32>(0.0, -1.0), vec2<f32>(0.0, 1.0), vec2<f32>(2.0, 1.0)); var o: ForgeaxPostVsOut; o.pos = vec4<f32>(p[idx], 0.0, 1.0); o.v_0 = uv[idx]; return o; }';

export const PASS_TEXTURE_NAME_TO_KIND: Readonly<Record<string, PostBaseTextureKind>> = {
  depth: 'scene-depth',
  normal: 'gbuf-normal',
  diffuseColor: 'gbuf-diffuse',
  albedo: 'gbuf-diffuse',
  metalness: 'gbuf-metalrough',
  roughness: 'gbuf-roughness',
  velocity: 'motion-vectors',
  motion: 'motion-vectors',
};

const EXTRA_TARGET_KEY_BY_KIND: Readonly<Record<string, string>> = {
  'gbuf-normal': 'gbufNormal',
  'gbuf-diffuse': 'gbufDiffuse',
  'gbuf-metalrough': 'gbufMetalRough',
  'motion-vectors': 'sceneVelocity',
};

const RENDER_PATH_INPUT_NAME_BY_KIND: Readonly<Record<string, string>> = {
  'scene-depth': 'sceneDepth',
  'motion-vectors': 'sceneVelocity',
};

function extractSingleFlatBinding<TTex>(
  raw: WgslBindingLike,
  flatBinding: number,
  wgslTail: string,
  sentinelMap: ReadonlyMap<TTex, CompiledPostTextureSource<TTex>>,
): CompiledPostFlatBinding<TTex> {
  const isDepth = Boolean(
    raw.isDepthTexture || raw.isNodeSampledDepthTexture || /\btexture_depth/.test(wgslTail),
  );
  const bytes = raw.buffer
    ? new Uint8Array(raw.buffer.buffer, raw.buffer.byteOffset, raw.buffer.byteLength)
    : undefined;
  const kind: 'uniform' | 'sampler' | 'texture' =
    raw.isSampledTexture === true ? 'texture' : raw.isSampler === true ? 'sampler' : 'uniform';
  const tex = raw.texture as TTex | undefined;
  const fallbackSource: CompiledPostTextureSource<TTex> = tex
    ? {
        kind: 'external-texture',
        texture: tex,
        textureNode: raw.textureNode as { readonly value?: TTex | undefined } | undefined,
      }
    : { kind: 'zero' };
  const source =
    kind === 'texture' ? ((tex ? sentinelMap.get(tex) : undefined) ?? fallbackSource) : undefined;
  return { flatBinding, kind, isDepth, raw, bytes, source };
}

export function flattenFullscreenFragmentWgsl<TTex>(
  fragmentShader: string,
  bindingGroups: readonly { readonly bindings: readonly WgslBindingLike[] }[],
  sentinelMap: ReadonlyMap<TTex, CompiledPostTextureSource<TTex>>,
): {
  readonly wgsl: string;
  readonly bindings: readonly CompiledPostFlatBinding<TTex>[];
  readonly reverseZBindings: ReadonlySet<number>;
} {
  if (!fragmentShader) {
    throw new Error('WGSLNodeBuilder produced empty fullscreen fragmentShader');
  }
  const assigned = new Map<string, number>();
  const bindings: CompiledPostFlatBinding<TTex>[] = [];
  const reverseZBindings = new Set<number>();
  const flatWgsl = fragmentShader.replace(
    /@binding\(\s*(\d+)\s*\)\s*@group\(\s*(\d+)\s*\)/g,
    (_match, bindStr: string, groupStr: string, offset: number) => {
      const key = `${Number(groupStr)}:${Number(bindStr)}`;
      let flat = assigned.get(key);
      if (flat === undefined) {
        const raw = bindingGroups[Number(groupStr)]?.bindings[Number(bindStr)];
        if (!raw) throw new Error(`Missing WGSLNodeBuilder binding (${key})`);
        flat = bindings.length;
        const entry = extractSingleFlatBinding(
          raw,
          flat,
          fragmentShader.slice(offset, offset + 140),
          sentinelMap,
        );
        if (entry.source?.kind === 'scene-depth') reverseZBindings.add(flat);
        assigned.set(key, flat);
        bindings.push(entry);
      }
      return `@binding( ${flat} ) @group( 0 )`;
    },
  );
  const fragHeader = /@fragment\s+fn\s+main\s*\(([\s\S]*?)\)\s*->/.exec(flatWgsl)?.[1] ?? '';
  const hasUvVarying = /@location\(\s*0\s*\)/.test(fragHeader);
  const vsStub = hasUvVarying ? FULLSCREEN_TRI_UV0_WGSL : FULLSCREEN_TRI_NO_UV_WGSL;
  const rawWgsl = `${flatWgsl.replace(/@fragment\s+fn\s+main\s*\(/, '@fragment\nfn fs_main(')}\n${vsStub}`;
  const depthVars =
    reverseZBindings.size > 0
      ? resolveFlattenedDepthVarNames(rawWgsl, reverseZBindings, 0)
      : undefined;
  const wgsl = depthVars ? restoreStandardZInWgsl(rawWgsl, depthVars) : rawWgsl;
  return { wgsl, bindings, reverseZBindings };
}

export function hashCompiledPostGraphKey(
  passes: readonly { readonly name: string; readonly wgsl: string }[],
  colorTransform: boolean,
  toneMapping: number,
): string {
  let hash = 0x811c_9dc5;
  for (const pass of passes) {
    const src = `${pass.name}:${pass.wgsl}`;
    for (let i = 0; i < src.length; i += 1) {
      hash = Math.imul(hash ^ src.charCodeAt(i), 0x0100_0193);
    }
  }
  return `tsl-post:${(hash >>> 0).toString(16)}:${colorTransform ? 1 : 0}:${toneMapping}`;
}

export interface KernelPostFeatureOptions<TTex = unknown> {
  readonly id?: string | undefined;
  readonly assets?: KernelAssetApi | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly resolveExternalTexture?:
    | ((tex: TTex) => { textureId: TextureId; isDepthTexture?: boolean } | undefined)
    | undefined;
}

type KernelPostBuilder = Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0];
type KernelPostTargets = Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1];

interface CompiledGpuPostPass<TPass> {
  readonly pass: TPass;
  readonly format: GPUTextureFormat;
  readonly shaderId: ShaderProgramId;
  readonly msaaShaderId: ShaderProgramId | undefined;
}

interface PostTargetRefContext {
  readonly sceneColor: KernelGraphTextureRef;
  readonly depthView: KernelGraphTextureRef | undefined;
  readonly zeroTex: KernelGraphTextureRef;
  readonly passHandles: readonly KernelGraphTextureHandle[];
  readonly extras: KernelPostTargets['extras'];
}

function mapPostRenderPathInputName<TTex>(
  featureId: string,
  source: CompiledPostTextureSource<TTex>,
): string {
  if (source.kind === 'pass-output') return `${featureId}.rt-${source.passIndex}`;
  if (source.kind === 'isolated-scene') return `${featureId}.iso-${source.sceneIndex}`;
  return (
    RENDER_PATH_INPUT_NAME_BY_KIND[source.kind] ??
    (source.kind.startsWith('gbuf-') ? 'gbuffer' : 'sceneColor')
  );
}

function resolvePostGraphTextureRef<TTex>(
  source: CompiledPostTextureSource<TTex>,
  ctx: PostTargetRefContext,
): KernelGraphTextureRef | undefined {
  if (source.kind === 'pass-output') return ctx.passHandles[source.passIndex] ?? ctx.sceneColor;
  if (source.kind === 'isolated-scene') return ctx.extras?.[`isolatedScene_${source.sceneIndex}`];
  if (source.kind === 'scene-color') return ctx.sceneColor;
  if (source.kind === 'scene-depth') return ctx.depthView;
  if (source.kind === 'gbuf-roughness') {
    return ctx.extras?.gbufRoughness ?? ctx.extras?.gbufMetalRough ?? ctx.zeroTex;
  }
  const extraKey = EXTRA_TARGET_KEY_BY_KIND[source.kind];
  return extraKey ? (ctx.extras?.[extraKey] ?? ctx.zeroTex) : ctx.zeroTex;
}

export interface PostStageHostLike {
  vp: [number, number];
  toneMapping: number;
  toneMappingExposure: number;
}

export class KernelPostFeatureExecutor<
  TTex = unknown,
  TCam = unknown,
  TPass extends CompiledPostPassBase<TTex, PostStageHostLike> = CompiledPostPassBase<
    TTex,
    PostStageHostLike
  >,
  TPlan extends CompiledPostGraphPlanBase<TTex, unknown, TCam, TPass> = CompiledPostGraphPlanBase<
    TTex,
    unknown,
    TCam,
    TPass
  >,
> {
  readonly id: string;
  readonly renderPathFeature: RenderPathFeature;
  readonly kernelFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  private readonly opts: KernelPostFeatureOptions<TTex>;
  private readonly runStageCallback: (
    pass: TPass,
    camera: TCam,
    passWidth?: number,
    passHeight?: number,
  ) => void;
  private readonly ownedShaders = new Set<ShaderProgramId>();
  private readonly compiledByPlan = new WeakMap<object, readonly CompiledGpuPostPass<TPass>[]>();
  private readonly isolatedTextures = new Map<number, TextureId>();
  private active:
    | { plan: TPlan; passes: readonly CompiledGpuPostPass<TPass>[]; camera: TCam }
    | undefined;
  private zeroColorTex = 0 as TextureId;
  private zeroDepthTex = 0 as TextureId;
  private toneMapping = 4;
  private exposure = 1.0;

  constructor(
    opts: KernelPostFeatureOptions<TTex>,
    runStageCallback: (pass: TPass, camera: TCam, passWidth?: number, passHeight?: number) => void,
    defaultToneMapping = 4,
  ) {
    this.opts = opts;
    this.runStageCallback = runStageCallback;
    this.toneMapping = defaultToneMapping;
    this.id = opts.id ?? TSL_POST_FEATURE_NAME;
    this.renderPathFeature = {
      id: this.id,
      order: RENDER_PATH_ORDER.POST,
      setup: (graphCtx) => this.setupRenderPathPasses(graphCtx),
    };
    this.kernelFeature = {
      name: this.id,
      stage: 'post',
      enabled: false,
      replacesTonemap: true,
      install: (builder, targets) => this.installKernelPasses(builder, targets),
    };
  }

  setIsolatedSceneTexture(sceneIndex: number, textureId: TextureId): void {
    this.isolatedTextures.set(sceneIndex, textureId);
  }

  private setupRenderPathPasses(ctx: RenderPathFrameContext): void {
    const active = this.active;
    if (!active) return;
    active.plan.passes.forEach((pass, index) => {
      const reads = [
        ...new Set([
          'sceneColor',
          ...pass.sources.map((src) => mapPostRenderPathInputName(this.id, src)),
        ]),
      ];
      const writes = [
        index === active.plan.passes.length - 1 ? 'outputColor' : `${this.id}.rt-${index}`,
      ];
      const execute = () => {
        pass.host.toneMapping = this.toneMapping;
        pass.host.toneMappingExposure = this.exposure;
        this.runStageCallback(pass, active.camera);
      };
      ctx.graph.addPass({
        id: `${this.id}.${pass.name}`,
        featureId: this.id,
        reads,
        writes,
        execute,
      });
    });
  }

  sync(
    plan?: TPlan | null,
    camera?: TCam,
    toneMapping?: number,
    exposure = 1,
  ): { readonly enabled: boolean; readonly topologyChanged: boolean } {
    const gpuPasses = plan && plan.passes.length > 0 ? this.ensureGpuPasses(plan) : undefined;
    if (!plan || !gpuPasses) {
      const topologyChanged = this.active !== undefined;
      this.active = undefined;
      return { enabled: false, topologyChanged };
    }
    const topologyChanged = this.active?.plan.key !== plan.key;
    this.active = { plan, passes: gpuPasses, camera: camera ?? plan.primaryCamera };
    this.toneMapping = toneMapping ?? this.toneMapping;
    this.exposure = Number.isFinite(exposure) ? exposure : 1.0;
    return { enabled: true, topologyChanged };
  }

  dispose(): void {
    this.sync(undefined);
    this.isolatedTextures.clear();
    const assets = this.opts.assets;
    if (!assets) return;
    for (const shaderId of this.ownedShaders) assets.destroyShaderProgram(shaderId);
    this.ownedShaders.clear();
    if (this.zeroColorTex) assets.destroyTexture(this.zeroColorTex);
    if (this.zeroDepthTex) assets.destroyTexture(this.zeroDepthTex);
    this.zeroColorTex = 0 as TextureId;
    this.zeroDepthTex = 0 as TextureId;
  }

  private ensureFallbacks(): void {
    const assets = this.opts.assets;
    if (this.zeroColorTex || !assets) return;
    const create1x1 = (format: TextureFormatCode, usage: number, data?: Uint8Array): TextureId => {
      const res = assets.createTexture(
        { width: 1, height: 1, mipLevelCount: 1, format, usage },
        data,
      );
      return res.ok ? res.value : (0 as TextureId);
    };
    this.zeroColorTex = create1x1(TEXTURE_FORMAT_RGBA8_UNORM, 0x06, new Uint8Array(4));
    this.zeroDepthTex = create1x1(TEXTURE_FORMAT_DEPTH32_FLOAT, 0x14);
  }

  private ensureGpuPasses(plan: TPlan): readonly CompiledGpuPostPass<TPass>[] | undefined {
    const cached = this.compiledByPlan.get(plan);
    const assets = this.opts.assets;
    if (cached || !assets) return cached ?? [];
    const register = (code: string, format: GPUTextureFormat, label: string) => {
      const res = assets.registerShaderProgram({
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        code,
        colorFormats: [format],
        label,
      });
      if (!res.ok) return undefined;
      this.ownedShaders.add(res.value);
      return res.value;
    };
    const compiled: CompiledGpuPostPass<TPass>[] = [];
    for (const pass of plan.passes) {
      const hdrFmt = this.opts.hdrFormat ?? 'rgba16float';
      const format = pass.format === 'hdr' ? hdrFmt : (this.opts.outputFormat ?? 'rgba8unorm');
      const shaderId = register(pass.wgsl, format, pass.name);
      if (shaderId === undefined) return undefined;
      const msaaShaderId = pass.wgslMsaa
        ? register(pass.wgslMsaa, format, `${pass.name}.msaa`)
        : undefined;
      compiled.push({ pass, format, shaderId, msaaShaderId });
    }
    this.compiledByPlan.set(plan, compiled);
    return compiled;
  }

  private addKernelStagePass(
    builder: KernelPostBuilder,
    gpuPass: CompiledGpuPostPass<TPass>,
    dstHandle: KernelGraphTextureHandle,
    camera: TCam,
    resolveRef: (src: CompiledPostTextureSource<TTex>) => KernelGraphTextureRef | undefined,
  ) {
    const pass = gpuPass.pass;
    const reads = [
      ...new Set(
        pass.sources
          .map(resolveRef)
          .filter((ref): ref is KernelGraphTextureRef => ref !== undefined),
      ),
    ];
    let activeShaderId = gpuPass.shaderId;
    let activeBindingSet = 0 as BindingSetId;
    return builder.addRasterPass(`three.tsl-post.${pass.name}`, {
      reads,
      colorAttachments: [
        {
          target: dstHandle,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
      prepare: (frame, resources) => {
        const passW = Math.max(1, Math.floor(frame.width * pass.scale));
        const passH = Math.max(1, Math.floor(frame.height * pass.scale));
        pass.host.toneMapping = this.toneMapping;
        pass.host.toneMappingExposure = this.exposure;
        pass.host.vp[0] = passW;
        pass.host.vp[1] = passH;
        this.runStageCallback(pass, camera, passW, passH);
        activeShaderId =
          frame.sampleCount === 4 && gpuPass.msaaShaderId !== undefined
            ? gpuPass.msaaShaderId
            : gpuPass.shaderId;
        activeBindingSet = this.encodeStageBindings(pass, frame, resources, resolveRef);
      },
      encode: (encoder) => encoder.drawFullscreen(activeShaderId, activeBindingSet),
    });
  }

  private installKernelPasses(builder: KernelPostBuilder, targets: KernelPostTargets) {
    const active = this.active;
    const sceneColor = targets.currentColor ?? targets.sceneColor;
    const outputTarget = targets.outputTarget;
    if (!active || active.passes.length === 0 || !sceneColor) return ok(undefined);
    this.ensureFallbacks();
    const depthView =
      active.plan.usesDepth && targets.sceneDepth
        ? builder.view(targets.sceneDepth, { aspect: 'depth-only' })
        : undefined;
    const zeroImport = builder.importTexture(
      'three.tsl-post.zero',
      { format: 'rgba8unorm', width: 1, height: 1 },
      () => this.zeroColorTex,
    );
    if (!zeroImport.ok) return zeroImport;
    const passHandles: KernelGraphTextureHandle[] = [];
    const refCtx: PostTargetRefContext = {
      sceneColor,
      depthView,
      zeroTex: zeroImport.value,
      passHandles,
      extras: targets.extras,
    };
    const resolveRef = (src: CompiledPostTextureSource<TTex>) =>
      resolvePostGraphTextureRef(src, refCtx);
    for (let index = 0; index < active.passes.length; index += 1) {
      const gpuPass = active.passes[index];
      if (!gpuPass) continue;
      const isLast = index === active.passes.length - 1;
      let dstHandle: KernelGraphTextureHandle;
      if (isLast && outputTarget && outputTarget !== sceneColor) {
        dstHandle = outputTarget;
      } else {
        const created = builder.createTexture(`three.tsl-post.${isLast ? 'out' : `rt-${index}`}`, {
          format: gpuPass.format,
          ...(gpuPass.pass.scale !== 1 ? { scale: gpuPass.pass.scale } : {}),
        });
        if (!created.ok) return created;
        dstHandle = created.value;
      }
      passHandles.push(dstHandle);
      const added = this.addKernelStagePass(builder, gpuPass, dstHandle, active.camera, resolveRef);
      if (!added.ok) return added;
    }
    const finalHandle = passHandles[passHandles.length - 1];
    if (finalHandle) targets.setCurrentColor?.(finalHandle);
    return ok(undefined);
  }

  private encodeStageBindings(
    pass: TPass,
    frame: KernelStandardPipelineFrame,
    resources: KernelGraphFrameResources,
    resolveRef: (src: CompiledPostTextureSource<TTex>) => KernelGraphTextureRef | undefined,
  ): BindingSetId {
    const setBuilder = resources.beginBindingSet();
    this.ensureFallbacks();
    for (const bind of pass.bindings) {
      if (bind.kind === 'sampler') {
        setBuilder.bindSampler(bind.flatBinding, frame.postSampler);
      } else if (bind.kind === 'uniform') {
        this.bindStageUniform(setBuilder, resources, bind);
      } else {
        this.bindStageTexture(setBuilder, resources, bind, resolveRef);
      }
    }
    return setBuilder.finish();
  }

  private bindStageUniform(
    setBuilder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
    resources: KernelGraphFrameResources,
    bind: CompiledPostFlatBinding<TTex>,
  ): void {
    bind.raw.update?.();
    const buf = bind.raw.buffer;
    const bytes = buf ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : bind.bytes;
    if (bytes && bytes.byteLength > 0) {
      const slice = resources.writeUniform(bytes);
      setBuilder.bindUniformSlice(bind.flatBinding, slice.offset, slice.length);
    }
  }

  private bindStageTexture(
    setBuilder: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
    resources: KernelGraphFrameResources,
    bind: CompiledPostFlatBinding<TTex>,
    resolveRef: (src: CompiledPostTextureSource<TTex>) => KernelGraphTextureRef | undefined,
  ): void {
    const src = bind.source;
    if (src?.kind === 'external-texture') {
      const ext = this.opts.resolveExternalTexture?.(src.textureNode?.value ?? src.texture);
      if (bind.isDepth) {
        setBuilder.bindTextureView(
          bind.flatBinding,
          ext?.isDepthTexture ? ext.textureId : this.zeroDepthTex,
          { aspect: 'depth-only' },
        );
      } else {
        setBuilder.bindTexture(bind.flatBinding, ext ? ext.textureId : this.zeroColorTex);
      }
      return;
    }
    const handle = src ? resolveRef(src) : undefined;
    const fallbackId =
      src?.kind === 'isolated-scene'
        ? (this.isolatedTextures.get(src.sceneIndex) ?? this.zeroColorTex)
        : this.zeroColorTex;
    if (handle) resources.bindTexture(setBuilder, bind.flatBinding, handle);
    else setBuilder.bindTexture(bind.flatBinding, fallbackId);
  }
}

export function isWgslShaderMaterialRecord(material: WgslRecord): boolean {
  if (material.isShaderMaterial !== true && material.isRawShaderMaterial !== true) return false;
  const ud = material.userData as WgslRecord | undefined;
  if (ud?.forgeaxWgsl !== undefined) return true;
  return (
    (typeof material.fragmentShader === 'string' &&
      material.fragmentShader.includes('@fragment')) ||
    (typeof material.vertexShader === 'string' && material.vertexShader.includes('@vertex'))
  );
}

function appendShaderObjectUniformFloats(rec: Record<string, unknown>, out: number[]): void {
  if (Array.isArray(rec.elements) || ArrayBuffer.isView(rec.elements)) {
    const elems = rec.elements as unknown as ArrayLike<number>;
    for (let i = 0; i < elems.length; i++) out.push(Number(elems[i] ?? 0));
    return;
  }
  if ('r' in rec && 'g' in rec && 'b' in rec) {
    out.push(Number(rec.r ?? 0), Number(rec.g ?? 0), Number(rec.b ?? 0));
    return;
  }
  if ('x' in rec && 'y' in rec) {
    out.push(Number(rec.x ?? 0), Number(rec.y ?? 0));
    if ('z' in rec) out.push(Number(rec.z ?? 0));
    if ('w' in rec) out.push(Number(rec.w ?? 0));
  }
}

function appendShaderUniformFloats(val: unknown, out: number[]): void {
  if (typeof val === 'number') {
    out.push(val);
    return;
  }
  if (typeof val === 'boolean') {
    out.push(val ? 1 : 0);
    return;
  }
  if (!val || typeof val !== 'object') return;
  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    const arr = val as unknown as ArrayLike<number>;
    for (let i = 0; i < arr.length; i++) out.push(Number(arr[i] ?? 0));
    return;
  }
  appendShaderObjectUniformFloats(val as Record<string, unknown>, out);
}

function packWgslShaderMaterialFloats(
  mat: WgslRecord,
  keys: readonly string[],
  floatLen: number,
  scratch?: Float32Array,
): Float32Array {
  const uniforms = (mat.uniforms ?? {}) as Record<string, { readonly value?: unknown } | undefined>;
  const floats: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k !== undefined) appendShaderUniformFloats(uniforms[k]?.value, floats);
  }
  const out =
    scratch && scratch.length >= floatLen
      ? scratch.subarray(0, floatLen)
      : new Float32Array(floatLen);
  out.fill(0);
  const limit = Math.min(floats.length, floatLen);
  for (let i = 0; i < limit; i++) out[i] = floats[i] ?? 0;
  return out;
}

function buildWgslShaderMaterialProgram(
  material: WgslRecord,
  skinned: boolean,
  extraVec4Count: number,
): string | undefined {
  const hook = (material.userData as WgslRecord | undefined)?.forgeaxWgsl as
    | string
    | {
        readonly fsSurfaceWgsl?: string;
        readonly vsDeformWgsl?: string;
        readonly vsClipOverrideWgsl?: string;
        readonly helperWgsl?: string;
        readonly unlit?: boolean;
      }
    | undefined;
  if (hook !== undefined) {
    const h = typeof hook === 'string' ? { fsSurfaceWgsl: hook, unlit: true } : hook;
    return buildKernel4BglCustomSurfaceWgsl({
      skinned,
      extraVec4Count,
      ...(h.helperWgsl === undefined ? {} : { helperWgsl: h.helperWgsl }),
      ...(h.vsDeformWgsl === undefined ? {} : { vsDeformWgsl: h.vsDeformWgsl }),
      ...(h.vsClipOverrideWgsl === undefined ? {} : { vsClipOverrideWgsl: h.vsClipOverrideWgsl }),
      fsSurfaceWgsl: h.fsSurfaceWgsl ?? '',
      unlit: h.unlit !== false,
    });
  }
  const rawFs = typeof material.fragmentShader === 'string' ? material.fragmentShader : '';
  const fsMatch = /@fragment\s+fn\s+(\w+)\s*\(([^)]*)\)/.exec(rawFs);
  if (!fsMatch) return undefined;
  const fnName = fsMatch[1] ?? 'fs_main';
  const callArg = (fsMatch[2] ?? '').trim().length === 0 ? '' : 'in.uv';
  return buildKernel4BglCustomSurfaceWgsl({
    skinned,
    extraVec4Count,
    helperWgsl: rawFs.replace(/@fragment\s+fn\s+/, 'fn ').replace(/@location\(\s*0\s*\)\s*/g, ''),
    fsSurfaceWgsl: `  let _wc = ${fnName}(${callArg});\n  base = _wc.rgb / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0);\n  alpha = saturate(_wc.a);`,
    unlit: true,
  });
}

export function compileWgslShaderMaterialSurface<TTex>(
  material: WgslRecord,
): CompiledWgslSurfaceResult<TTex> {
  const uniforms = (material.uniforms ?? {}) as Record<
    string,
    { readonly value?: unknown } | undefined
  >;
  const scalarKeys: string[] = [];
  const initFloats: number[] = [];
  for (const key of Object.keys(uniforms).sort()) {
    const val = uniforms[key]?.value;
    if (val && typeof val === 'object' && (val as { isTexture?: boolean }).isTexture === true) {
      continue;
    }
    scalarKeys.push(key);
    appendShaderUniformFloats(val, initFloats);
  }
  const floatLen = Math.max(4, (initFloats.length + 3) & ~3);
  const extraVec4Count = floatLen >>> 2;
  const surfaceWgsl = buildWgslShaderMaterialProgram(material, false, extraVec4Count);
  if (!surfaceWgsl) {
    return {
      mode: 'builtin-standard',
      cacheKey: 'builtin:ShaderMaterial',
      ...EMPTY_COMPILED_WGSL_SURFACE_RESULT,
    };
  }
  const skinnedSurfaceWgsl =
    buildWgslShaderMaterialProgram(material, true, extraVec4Count) ?? surfaceWgsl;
  const shaderKey = hashWgslContentKey(material, '', surfaceWgsl, `sm:${extraVec4Count}`);
  const requiresRepack = scalarKeys.length > 0;
  const kernelPlan: CompiledKernelSurfacePlan<TTex> = {
    shaderKey,
    evalSurfaceWgsl: surfaceWgsl,
    evalVertexOffsetWgsl: undefined,
    standaloneWgsl: surfaceWgsl,
    surfaceWgsl,
    skinnedSurfaceWgsl,
    shadowWgsl: undefined,
    shadowHasFragment: false,
    gbufferWgsl: undefined,
    customMaterialLayout: undefined,
    extraVec4Count,
    usesViewportDepth: false,
    requiresPerFrameCpuRepack: requiresRepack,
    textureSlots: [],
    samplerSlots: [],
    packExtraUniforms: (mat, scratch) =>
      packWgslShaderMaterialFloats(mat, scalarKeys, floatLen, scratch),
  };
  return {
    mode: 'standalone-wgsl',
    cacheKey: shaderKey,
    compiled: undefined,
    standaloneWgsl: surfaceWgsl,
    kernelPlan,
    uniforms: [],
    textures: [],
    liveTextures: [],
    redirectedGlobals: [],
    requiresPerFrameCpuRepack: requiresRepack,
  };
}
