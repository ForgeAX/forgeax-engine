import {
  PROCEDURAL_V1_WGSL,
  TEXTURE_GENERATOR_VERTEX_ENTRY,
  TEXTURE_GENERATOR_VOLUME_GROUP,
} from '@forgeax/engine-shader';
import {
  GPU_TEXTURE_BUILTIN_FILTERS,
  GPU_TEXTURE_PROC_COMMON_WGSL,
  RENDER_GPU_TEXTURE_WGSL_ASSETS as RENDER_WGSL_ASSETS,
} from '@forgeax/engine-shader/internal/render-assets-gpu-texture';
import type {
  KernelResourceKey,
  KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-srp';
import type {
  AssetHandle,
  AssetReferenceOwner,
  GeneratedTextureDescriptor,
  GpuTextureAsset,
  ShaderReflectionBoundGlobal,
  ShaderReflectionMember,
  TextureGenerationPass,
  TextureGenerationRasterPass,
  TextureGenerationVolumePass,
  TextureGeneratorAsset,
} from '@forgeax/engine-types';
import {
  deriveTextureLayout,
  mipDimension,
  numMipLevels,
  TEXTURE_GENERATOR_VOLUME_ENTRY,
  textureGeneratorParameterLayout,
} from '@forgeax/engine-types';
import type { KernelAssetApi, KernelOwnedAssetApi } from '../contract.js';
import { gpuTextureFormatToCode } from '../dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from '../errors.js';
import type {
  KernelGraphColorAttachment,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from '../handles.js';
import {
  AlphaCoverageMipGenCache,
  addAlphaCoverageMipGenPasses,
} from '../pipeline/alpha-coverage-mipgen.js';
import type { ShaderSourceProviderLike } from './custom-surface-sync.js';

export const FEATURE_GPU_TEXTURE_BAKE = 'kernel.gpu-texture-bake';

// RENDER_ATTACHMENT (0x10) | TEXTURE_BINDING (0x04) | COPY_DST (0x02) | COPY_SRC (0x01)
const GPU_TEX_USAGE_BAKE = 0x10 | 0x04 | 0x02 | 0x01;
// STORAGE_BINDING (0x08) for textures written by compute passes
const GPU_TEX_USAGE_STORAGE = 0x08;
// STORAGE (0x80) | COPY_SRC (0x04)
const GPU_BUF_USAGE_STORAGE = 0x80 | 0x04;
const VOLUME_BYTES_PER_ROW_ALIGNMENT = 256;

const FULLSCREEN_VERTEX_WGSL = RENDER_WGSL_ASSETS['ecs/gpu-texture/fullscreen-vertex'];

const VOLUME_UNPACK_WGSL = RENDER_WGSL_ASSETS['ecs/gpu-texture/volume-unpack'];
const VOLUME_RGBA8_UNPACK_WGSL = RENDER_WGSL_ASSETS['ecs/gpu-texture/volume-rgba8-unpack'];

/** Optional generic compute pass accepted alongside schema `TextureGenerationPass` variants. */
interface TextureGenerationComputePassLike {
  readonly kind: 'compute';
  readonly mipLevel?: number;
  readonly program: { readonly module: string; readonly computeEntry?: string };
  readonly reads: Readonly<
    Record<
      string,
      { readonly kind: 'input' | 'local'; readonly name: string; readonly mipLevel?: number }
    >
  >;
  readonly writes: readonly string[];
  readonly workgroupSize?: readonly [number, number, number];
}

type AnyTextureGenerationPass = TextureGenerationPass | TextureGenerationComputePassLike;

export interface GpuTextureBakeRegistryLike extends AssetReferenceOwner {
  readonly shaderRegistry?: ShaderSourceProviderLike | undefined;
  findByGuid?(guid: string): AssetHandle | undefined;
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(handle: AssetHandle):
    | {
        readonly ok: true;
        readonly value: {
          read<T>(
            handle: number,
          ): { readonly ok: true; readonly value: T } | { readonly ok: false };
          dispose(): void;
        };
      }
    | { readonly ok: false };
}

export interface GpuTextureBakeHostAdapter {
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  readonly supportsCompute?: boolean | undefined;
  readonly resolveGuid?:
    | ((owner: AssetReferenceOwner, guid: string) => AssetHandle | undefined)
    | undefined;
  registerExternalTexture(key: KernelResourceKey, textureId: TextureId): void;
  unregisterExternalTexture(key: KernelResourceKey): boolean;
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  uninstallKernelFeature(name: string): boolean;
}

interface BakeTarget {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly viewDimension: GeneratedTextureDescriptor['shape']['viewDimension'];
  readonly dimension: '2d' | '3d';
  readonly arrayLayerCount: number;
  readonly format: GPUTextureFormat;
  readonly mipLevelCount: number;
  readonly generateMips: boolean;
  readonly alphaCoverageThreshold?: number | undefined;
  readonly storageWrite?: boolean;
}

interface BakeOutput extends BakeTarget {
  readonly textureId: TextureId;
}

interface BakeInput {
  readonly name: string;
  readonly textureId: TextureId;
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly dimension: '2d' | '3d';
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
}

interface BakeRead {
  readonly name: string;
  readonly mipLevel: number;
  readonly slot: number;
  readonly isInput?: boolean;
}

interface BakeStorageWrite {
  readonly name: string;
  readonly mipLevel: number;
  readonly slot: number;
}

type BakePass =
  | {
      readonly kind: 'raster';
      readonly programId: ShaderProgramId;
      readonly layerUniforms: readonly (Uint8Array | undefined)[];
      readonly reads: readonly BakeRead[];
      readonly writes: readonly string[];
      readonly mipLevel: number;
    }
  | {
      readonly kind: 'compute-volume';
      readonly computeProgramId: ShaderProgramId;
      readonly unpackProgramId: ShaderProgramId;
      readonly packedBufferId: BufferId;
      readonly targetName: string;
      readonly width: number;
      readonly height: number;
      readonly depth: number;
      readonly wordsPerRow: number;
      readonly dispatch: readonly [number, number, number];
    }
  | {
      readonly kind: 'compute';
      readonly programId: ShaderProgramId;
      readonly uniformBytes: Uint8Array | undefined;
      readonly reads: readonly BakeRead[];
      readonly writes: readonly BakeStorageWrite[];
      readonly dispatch: readonly [number, number, number];
    };

interface BakeGroup {
  readonly key: number;
  readonly revision: number;
  readonly avoidSameTextureMipFeedback: boolean;
  readonly inputs: readonly BakeInput[];
  readonly outputs: ReadonlyMap<string, BakeOutput>;
  readonly transient: readonly BakeTarget[];
  readonly passes: readonly BakePass[];
  readonly buffers: readonly BufferId[];
  readonly bindings: Map<number, string>;
}

function bakeTarget(
  name: string,
  source: GeneratedTextureDescriptor | TextureGeneratorAsset['transient'][string],
  storageWrite = false,
): BakeTarget | undefined {
  const { shape, format } = source;
  const mips = source.mips ?? { kind: 'none' };
  const is3dGenerate = shape.viewDimension === '3d' && mips.kind === 'generate';
  const effectiveMips = is3dGenerate
    ? { kind: 'packed' as const, levelCount: numMipLevels(shape.extent) }
    : mips;
  const layout = deriveTextureLayout({ format, shape, mips: effectiveMips });
  if (!layout.ok) return undefined;
  const level = layout.value.levels[0];
  if (level === undefined) return undefined;
  return {
    name,
    width: level.width,
    height: level.height,
    viewDimension: shape.viewDimension,
    dimension: shape.viewDimension === '3d' ? '3d' : '2d',
    arrayLayerCount: level.imagesPerMip,
    format,
    mipLevelCount: layout.value.levels.length,
    generateMips: mips.kind === 'generate' && layout.value.levels.length > 1,
    alphaCoverageThreshold: mips.kind === 'generate' ? mips.alphaCoverageThreshold : undefined,
    storageWrite,
  };
}

function alignUp(offset: number, align: number): number {
  return (offset + align - 1) & ~(align - 1);
}

interface WgslFieldLayout {
  readonly size: number;
  readonly align: number;
  readonly components: number;
  readonly scalarKind: 'f32' | 'i32' | 'u32';
  readonly count: number;
  readonly stride: number;
}

const WGSL_SCALAR_OR_VEC_LAYOUTS: Readonly<
  Record<string, Omit<WgslFieldLayout, 'count' | 'stride'>>
> = {
  f32: { size: 4, align: 4, components: 1, scalarKind: 'f32' },
  i32: { size: 4, align: 4, components: 1, scalarKind: 'i32' },
  u32: { size: 4, align: 4, components: 1, scalarKind: 'u32' },
  'vec2<f32>': { size: 8, align: 8, components: 2, scalarKind: 'f32' },
  vec2f: { size: 8, align: 8, components: 2, scalarKind: 'f32' },
  'vec3<f32>': { size: 12, align: 16, components: 3, scalarKind: 'f32' },
  vec3f: { size: 12, align: 16, components: 3, scalarKind: 'f32' },
  'vec4<f32>': { size: 16, align: 16, components: 4, scalarKind: 'f32' },
  vec4f: { size: 16, align: 16, components: 4, scalarKind: 'f32' },
  'vec2<i32>': { size: 8, align: 8, components: 2, scalarKind: 'i32' },
  vec2i: { size: 8, align: 8, components: 2, scalarKind: 'i32' },
  'vec4<i32>': { size: 16, align: 16, components: 4, scalarKind: 'i32' },
  vec4i: { size: 16, align: 16, components: 4, scalarKind: 'i32' },
  'vec2<u32>': { size: 8, align: 8, components: 2, scalarKind: 'u32' },
  vec2u: { size: 8, align: 8, components: 2, scalarKind: 'u32' },
  'vec4<u32>': { size: 16, align: 16, components: 4, scalarKind: 'u32' },
  vec4u: { size: 16, align: 16, components: 4, scalarKind: 'u32' },
};

const WGSL_VEC4_ARRAY_RE = /^array<(vec4<f32>|vec4f|vec4<i32>|vec4i|vec4<u32>|vec4u),(\d+)u?>$/;

function wgslFieldLayout(rawType: string): WgslFieldLayout | undefined {
  const t = rawType.replace(/\s+/g, '');
  const direct = WGSL_SCALAR_OR_VEC_LAYOUTS[t];
  if (direct !== undefined) {
    return { ...direct, count: 1, stride: direct.size };
  }
  const arrayMatch = WGSL_VEC4_ARRAY_RE.exec(t);
  if (arrayMatch === null) return undefined;
  const elem = WGSL_SCALAR_OR_VEC_LAYOUTS[arrayMatch[1] ?? ''];
  const count = Number(arrayMatch[2]);
  if (elem === undefined || !Number.isSafeInteger(count) || count < 1) return undefined;
  return {
    size: count * 16,
    align: 16,
    components: 4,
    scalarKind: elem.scalarKind,
    count,
    stride: 16,
  };
}

function splitWgslStructFields(body: string): string[] {
  const stripped = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const parts: string[] = [];
  let angleDepth = 0;
  let start = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '<') angleDepth += 1;
    else if (ch === '>' && angleDepth > 0) angleDepth -= 1;
    else if (angleDepth === 0 && (ch === ',' || ch === ';')) {
      const part = stripped.slice(start, i).trim();
      if (part.length > 0) parts.push(part);
      start = i + 1;
    }
  }
  const tail = stripped.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function writeParamNumbers(
  view: DataView,
  byteOffset: number,
  scalarKind: string,
  values: readonly number[],
  components: number,
): void {
  for (let i = 0; i < components; i++) {
    const v = values[i] ?? 0;
    const off = byteOffset + i * 4;
    if (off + 4 > view.byteLength) return;
    if (scalarKind === 'i32') view.setInt32(off, v | 0, true);
    else if (scalarKind === 'u32') view.setUint32(off, Math.max(0, v) >>> 0, true);
    else view.setFloat32(off, v, true);
  }
}

function resolveGeneratorParamNumbers(
  name: string,
  values: TextureGeneratorAsset['values'],
  width: number,
  height: number,
  layer: number,
): readonly number[] {
  if (name === '_textureSize') return [width, height];
  if (name === '_textureLayer') return [layer];
  const raw = values[name];
  if (typeof raw === 'number') return [raw];
  if (Array.isArray(raw)) return raw.map((n) => Number(n ?? 0));
  return [0, 0, 0, 0];
}

function packFromReflection(
  members: readonly ShaderReflectionMember[],
  byteSize: number,
  values: TextureGeneratorAsset['values'],
  width: number,
  height: number,
  layer: number,
): Uint8Array {
  const bytes = new Uint8Array(Math.max(16, alignUp(byteSize, 16)));
  const view = new DataView(bytes.buffer);
  for (const member of members) {
    const layout = textureGeneratorParameterLayout(member.typeDescriptor);
    if (layout === undefined) continue;
    const numbers = resolveGeneratorParamNumbers(member.name, values, width, height, layer);
    const kind = layout.scalarKind.toLowerCase();
    const scalar =
      kind === 'sint' || kind === 'i32' ? 'i32' : kind === 'uint' || kind === 'u32' ? 'u32' : 'f32';
    for (let index = 0; index < layout.count; index++) {
      const start = index * layout.components;
      writeParamNumbers(
        view,
        member.offset + index * layout.stride,
        scalar,
        numbers.slice(start, start + layout.components),
        layout.components,
      );
    }
  }
  return bytes;
}

function extractWgslFnBodies(wgsl: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /\bfn\s+(\w+)\s*\(/g;
  let m = re.exec(wgsl);
  while (m !== null) {
    const name = m[1] ?? '';
    let idx = wgsl.indexOf('{', m.index);
    if (idx >= 0) {
      let depth = 1;
      const start = idx + 1;
      idx += 1;
      while (idx < wgsl.length && depth > 0) {
        const ch = wgsl[idx];
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        idx += 1;
      }
      out.set(name, wgsl.slice(start, idx - 1));
    }
    m = re.exec(wgsl);
  }
  return out;
}

function entryReferencesUniform0(
  wgsl: string,
  fragmentEntry: string,
  uniformIdent?: string,
): boolean {
  const varMatch = /@group\(0\)\s*@binding\(0\)\s*var<uniform>\s+(\w+)/.exec(wgsl);
  const ident = uniformIdent ?? varMatch?.[1];
  if (ident === undefined || ident.length === 0) return false;
  const fnBodies = extractWgslFnBodies(wgsl);
  if (!fnBodies.has(fragmentEntry)) return true;
  const identRe = new RegExp(`\\b${ident}\\b`);
  const visited = new Set<string>();
  const queue: string[] = [fragmentEntry];
  while (queue.length > 0) {
    const cur = queue.pop() as string;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const body = fnBodies.get(cur);
    if (body === undefined) continue;
    if (identRe.test(body)) return true;
    for (const [callee] of fnBodies) {
      if (!visited.has(callee) && new RegExp(`\\b${callee}\\s*\\(`).test(body)) {
        queue.push(callee);
      }
    }
  }
  return false;
}

function packFromWgslStruct(
  wgsl: string,
  values: TextureGeneratorAsset['values'],
  width: number,
  height: number,
  layer: number,
): Uint8Array | undefined {
  const bindingMatch = /@group\(0\)\s*@binding\(0\)\s*var<uniform>\s+\w+\s*:\s*(\w+)/.exec(wgsl);
  if (bindingMatch === null) return undefined;
  const structName = bindingMatch[1];
  const structRe = new RegExp(`struct\\s+${structName}\\s*\\{([^}]*)\\}`, 's');
  const structMatch = structRe.exec(wgsl);
  if (structMatch === null) return new Uint8Array(16);
  const body = structMatch[1] ?? '';
  const fields: {
    readonly name: string;
    readonly offset: number;
    readonly components: number;
    readonly scalarKind: 'f32' | 'i32' | 'u32';
    readonly count: number;
    readonly stride: number;
  }[] = [];
  let offset = 0;
  let maxAlign = 16;
  for (const line of splitWgslStructFields(body)) {
    const fieldMatch = /^(\w+)\s*:\s*(.+)$/.exec(line);
    if (fieldMatch === null) continue;
    const name = fieldMatch[1] ?? '';
    const layout = wgslFieldLayout(fieldMatch[2] ?? '');
    if (layout === undefined) continue;
    offset = alignUp(offset, layout.align);
    maxAlign = Math.max(maxAlign, layout.align);
    fields.push({
      name,
      offset,
      components: layout.components,
      scalarKind: layout.scalarKind,
      count: layout.count,
      stride: layout.stride,
    });
    offset += layout.size;
  }
  const totalBytes = Math.max(16, alignUp(offset, maxAlign));
  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  for (const field of fields) {
    const nums = resolveGeneratorParamNumbers(field.name, values, width, height, layer);
    for (let index = 0; index < field.count; index++) {
      const start = index * field.components;
      writeParamNumbers(
        view,
        field.offset + index * field.stride,
        field.scalarKind,
        nums.slice(start, start + field.components),
        field.components,
      );
    }
  }
  return bytes;
}

const PROCEDURAL_V1_USAGE_RE = /\bproc[A-Z]\w*\b|\bProc(?:Voronoi|Tile)\b/;
const PROC_TEXTURE_HELPER_RE = /\bproc(?:WrapTexel|LoadWrap|SampleWrap)\b/;

function composeRawGeneratorWgsl(raw: string, prependFullscreenVertex: boolean): string {
  const stripped = raw
    .split('\n')
    .filter(
      (l) =>
        !l.trimStart().startsWith('#define_import_path') && !l.trimStart().startsWith('#import'),
    )
    .join('\n');
  const parts: string[] = [];
  if (prependFullscreenVertex) parts.push(FULLSCREEN_VERTEX_WGSL);
  if (PROCEDURAL_V1_USAGE_RE.test(stripped)) parts.push(PROCEDURAL_V1_WGSL);
  if (PROC_TEXTURE_HELPER_RE.test(stripped)) parts.push(GPU_TEXTURE_PROC_COMMON_WGSL);
  parts.push(stripped);
  return parts.join('\n');
}

function parseWgslTexture2dBindings(wgsl: string): ReadonlyMap<string, number> {
  const clean = wgsl.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  const bindings = new Map<string, number>();
  const re =
    /@group\(\s*0\s*\)\s*@binding\(\s*(\d+)\s*\)\s*var\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*texture_(?:2d|2d_array|3d|cube)\s*</g;
  let match = re.exec(clean);
  while (match !== null) {
    bindings.set(match[2] ?? '', Number(match[1]));
    match = re.exec(clean);
  }
  return bindings;
}

function resolveGeneratorModuleShader(
  generator: TextureGeneratorAsset,
  moduleName: string,
  shaderRegistry: ShaderSourceProviderLike | undefined,
  prependFullscreenVertex: boolean,
  inlineWgsl?: string,
):
  | {
      readonly code: string;
      readonly globals?: readonly ShaderReflectionBoundGlobal[] | undefined;
    }
  | undefined {
  if (typeof inlineWgsl === 'string' && inlineWgsl.trim().length > 0) {
    return { code: composeRawGeneratorWgsl(inlineWgsl, prependFullscreenVertex) };
  }
  const cookedEntry = generator.programs?.entries.find((e) => e.identifier === moduleName);
  if (
    cookedEntry !== undefined &&
    typeof cookedEntry.wgsl === 'string' &&
    cookedEntry.wgsl.length > 0
  ) {
    return { code: cookedEntry.wgsl, globals: cookedEntry.reflection?.boundGlobals };
  }
  const raw =
    GPU_TEXTURE_BUILTIN_FILTERS[moduleName] ??
    shaderRegistry?.shaderTemplateSources?.()?.[moduleName];
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  return {
    code: composeRawGeneratorWgsl(raw, prependFullscreenVertex),
  };
}

function buildVolumeRasterFallbackWgsl(computeWgsl: string, rgba8: boolean): string | undefined {
  if (!computeWgsl.includes('volumeValue')) return undefined;
  // Strip the compute buffer/uniform declarations and compute entry point, retaining helper fns + `volumeValue`.
  const computeIdx = computeWgsl.indexOf('@compute');
  const trimmed = (computeIdx >= 0 ? computeWgsl.slice(0, computeIdx) : computeWgsl)
    .replace(/@group\(0\)\s*@binding\(0\)\s*var<storage[^>]*>[^;]*;/g, '')
    .replace(/@group\(0\)\s*@binding\(1\)\s*var<uniform>\s*generatorExtent[^;]*;/g, '');
  const template = rgba8
    ? RENDER_WGSL_ASSETS['ecs/gpu-texture/fs-volume-slice-fragment']
    : RENDER_WGSL_ASSETS['ecs/gpu-texture/fs-volume-slice-volume-slice-params'];
  return template
    .replaceAll('__FX_RTPL_0__', String(trimmed))
    .replaceAll('__FX_RTPL_1__', String(FULLSCREEN_VERTEX_WGSL));
}

function parseWorkgroupSize(wgsl: string, entryName: string): readonly [number, number, number] {
  const re = new RegExp(
    `@workgroup_size\\s*\\(\\s*(\\d+)(?:\\s*,\\s*(\\d+))?(?:\\s*,\\s*(\\d+))?\\s*\\)[\\s\\S]{0,120}?fn\\s+${entryName}\\b`,
  );
  const m = re.exec(wgsl);
  if (m === null) return [8, 8, 1];
  return [
    Math.max(1, Number(m[1] ?? 8)),
    Math.max(1, Number(m[2] ?? 1)),
    Math.max(1, Number(m[3] ?? 1)),
  ];
}

function readGeneratorAsset(
  registry: GpuTextureBakeRegistryLike,
  handle: AssetHandle,
): TextureGeneratorAsset | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<TextureGeneratorAsset>(Number(handle));
    if (!readRes.ok || readRes.value.kind !== 'texture-generator') return undefined;
    return readRes.value;
  } finally {
    snap.value.dispose();
  }
}

function readGpuTextureAsset(
  registry: GpuTextureBakeRegistryLike,
  handle: AssetHandle,
): GpuTextureAsset | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<GpuTextureAsset>(Number(handle));
    if (!readRes.ok || readRes.value.kind !== 'gpu-texture') return undefined;
    return readRes.value;
  } finally {
    snap.value.dispose();
  }
}

type BakeBuilder = KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

function missingBakeTarget(name: string): Result<never, KernelError> {
  return kernelErr(
    'kernel-handle-invalid',
    'GPU texture bake',
    'a declared generator attachment',
    name,
  );
}

function findBakeTargetMeta(group: BakeGroup, name: string): BakeTarget | undefined {
  return group.outputs.get(name) ?? group.transient.find((t) => t.name === name);
}

interface MipScratchCopy {
  readonly name: string;
  readonly source: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureViewHandle;
  readonly width: number;
  readonly height: number;
}

function prepareRasterColorAttachments(
  builder: BakeBuilder,
  name: string,
  group: BakeGroup,
  textures: ReadonlyMap<string, KernelGraphTextureHandle>,
  job: Extract<BakePass, { readonly kind: 'raster' }>,
  layer: number,
): Result<
  {
    readonly colorAttachments: readonly KernelGraphColorAttachment<KernelStandardPipelineFrame>[];
    readonly scratchCopies: readonly MipScratchCopy[];
  },
  KernelError
> {
  const colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [];
  const scratchCopies: MipScratchCopy[] = [];
  for (const targetName of job.writes) {
    const target = textures.get(targetName);
    if (target === undefined) return missingBakeTarget(targetName);
    const sameTexFeedback =
      group.avoidSameTextureMipFeedback &&
      job.reads.some((r) => !r.isInput && r.name === targetName);
    if (!sameTexFeedback) {
      colorAttachments.push({
        target,
        mipLevel: job.mipLevel,
        arrayLayer: layer,
        loadOp: 'clear',
        storeOp: 'store',
      });
      continue;
    }
    const meta = findBakeTargetMeta(group, targetName);
    if (meta === undefined) return missingBakeTarget(targetName);
    const mipW = mipDimension(meta.width, job.mipLevel);
    const mipH = mipDimension(meta.height, job.mipLevel);
    const scratch = builder.createTexture(`${name}/scratch-${targetName}`, {
      format: meta.format,
      width: mipW,
      height: mipH,
      dimension: '2d',
      arrayLayerCount: 1,
      mipLevelCount: 1,
    });
    if (!scratch.ok) return scratch;
    colorAttachments.push({
      target: scratch.value,
      mipLevel: 0,
      arrayLayer: 0,
      loadOp: 'clear',
      storeOp: 'store',
    });
    scratchCopies.push({
      name: `${name}/publish-${targetName}`,
      source: scratch.value,
      destination: builder.view(target, {
        baseMipLevel: job.mipLevel,
        mipLevelCount: 1,
        baseArrayLayer: layer,
      }),
      width: mipW,
      height: mipH,
    });
  }
  return ok({ colorAttachments, scratchCopies });
}

function addRasterBakePass(
  builder: BakeBuilder,
  name: string,
  group: BakeGroup,
  textures: ReadonlyMap<string, KernelGraphTextureHandle>,
  inputs: ReadonlyMap<string, KernelGraphTextureHandle>,
  job: Extract<BakePass, { readonly kind: 'raster' }>,
  layer: number,
  uniformBytes: Uint8Array | undefined,
): Result<void, KernelError> {
  const prepared = prepareRasterColorAttachments(builder, name, group, textures, job, layer);
  if (!prepared.ok) return prepared;
  const { colorAttachments, scratchCopies } = prepared.value;
  const reads: { slot: number; view: KernelGraphTextureViewHandle | KernelGraphTextureHandle }[] =
    [];
  for (const read of job.reads) {
    const target = read.isInput ? inputs.get(read.name) : textures.get(read.name);
    if (target === undefined) return missingBakeTarget(read.name);
    const view = read.isInput
      ? target
      : builder.view(target, { baseMipLevel: read.mipLevel, mipLevelCount: 1 });
    reads.push({ slot: read.slot, view });
  }
  let bindingSet: BindingSetId | 0 = 0;
  const added = builder.addRasterPass(name, {
    colorAttachments: [...colorAttachments],
    reads: reads.map((read) => read.view),
    prepare: (_frame, resources) => {
      if (uniformBytes === undefined && reads.length === 0) return;
      const bindings = resources.beginBindingSet();
      if (uniformBytes !== undefined) {
        const slice = resources.writeUniform(uniformBytes);
        bindings.bindUniformSlice(0, slice.offset, slice.length);
      }
      for (const read of reads) resources.bindTexture(bindings, read.slot, read.view);
      bindingSet = bindings.finish();
    },
    encode: (pass) => pass.drawFullscreen(job.programId, bindingSet),
  });
  if (!added.ok) return added;
  for (const copy of scratchCopies) {
    const copied = builder.addCopyTexturePass(copy.name, {
      source: copy.source,
      destination: copy.destination,
      width: copy.width,
      height: copy.height,
    });
    if (!copied.ok) return copied;
  }
  return ok(undefined);
}

function addComputeVolumeBakePass(
  builder: BakeBuilder,
  name: string,
  textures: ReadonlyMap<string, KernelGraphTextureHandle>,
  job: Extract<BakePass, { readonly kind: 'compute-volume' }>,
): Result<void, KernelError> {
  const target = textures.get(job.targetName);
  if (target === undefined) return missingBakeTarget(job.targetName);
  const packedBufRes = builder.importBuffer(`${name}/packed`, () => job.packedBufferId);
  if (!packedBufRes.ok) return packedBufRes;
  const packedBuf = packedBufRes.value;
  const extentBytes = new Uint8Array(
    new Uint32Array([job.width, job.height, job.depth, job.wordsPerRow]).buffer,
  );
  let computeBindings: BindingSetId | 0 = 0;
  const computeAdded = builder.addComputePass(`${name}/compute`, {
    bufferWrites: [packedBuf],
    prepare: (_frame, resources) => {
      const slice = resources.writeUniform(extentBytes);
      const b = resources.beginBindingSet();
      b.bindBuffer(0, resources.buffer(packedBuf));
      b.bindUniformSlice(1, slice.offset, slice.length);
      computeBindings = b.finish();
    },
    encode: (pass) =>
      pass.dispatch(
        job.computeProgramId,
        computeBindings,
        0,
        0,
        job.dispatch[0],
        job.dispatch[1],
        job.dispatch[2],
      ),
  });
  if (!computeAdded.ok) return computeAdded;

  for (let slice = 0; slice < job.depth; slice++) {
    const sliceBytes = new Uint8Array(
      new Uint32Array([job.width, job.height, slice, job.wordsPerRow]).buffer,
    );
    let unpackBindings: BindingSetId | 0 = 0;
    const unpackAdded = builder.addRasterPass(`${name}/unpack-${slice}`, {
      bufferReads: [packedBuf],
      colorAttachments: [
        {
          target,
          mipLevel: 0,
          arrayLayer: slice,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      prepare: (_frame, resources) => {
        const u = resources.writeUniform(sliceBytes);
        const b = resources.beginBindingSet();
        b.bindBuffer(0, resources.buffer(packedBuf));
        b.bindUniformSlice(1, u.offset, u.length);
        unpackBindings = b.finish();
      },
      encode: (pass) => pass.drawFullscreen(job.unpackProgramId, unpackBindings),
    });
    if (!unpackAdded.ok) return unpackAdded;
  }
  return ok(undefined);
}

function addGenericComputeBakePass(
  builder: BakeBuilder,
  name: string,
  textures: ReadonlyMap<string, KernelGraphTextureHandle>,
  inputs: ReadonlyMap<string, KernelGraphTextureHandle>,
  job: Extract<BakePass, { readonly kind: 'compute' }>,
): Result<void, KernelError> {
  const reads: { slot: number; view: KernelGraphTextureViewHandle | KernelGraphTextureHandle }[] =
    [];
  for (const read of job.reads) {
    const target = read.isInput ? inputs.get(read.name) : textures.get(read.name);
    if (target === undefined) return missingBakeTarget(read.name);
    const view = read.isInput
      ? target
      : builder.view(target, { baseMipLevel: read.mipLevel, mipLevelCount: 1 });
    reads.push({ slot: read.slot, view });
  }
  const writes: { slot: number; view: KernelGraphTextureViewHandle }[] = [];
  for (const write of job.writes) {
    const target = textures.get(write.name);
    if (target === undefined) return missingBakeTarget(write.name);
    const view = builder.view(target, { baseMipLevel: write.mipLevel, mipLevelCount: 1 });
    writes.push({ slot: write.slot, view });
  }
  let bindingSet: BindingSetId | 0 = 0;
  return builder.addComputePass(name, {
    textureReads: reads.map((r) => r.view),
    textureWrites: writes.map((w) => w.view),
    prepare: (_frame, resources) => {
      const bindings = resources.beginBindingSet();
      if (job.uniformBytes !== undefined) {
        const slice = resources.writeUniform(job.uniformBytes);
        bindings.bindUniformSlice(0, slice.offset, slice.length);
      }
      for (const read of reads) resources.bindTexture(bindings, read.slot, read.view);
      for (const write of writes) resources.bindTexture(bindings, write.slot, write.view);
      bindingSet = bindings.finish();
    },
    encode: (pass) =>
      pass.dispatch(
        job.programId,
        bindingSet,
        0,
        0,
        job.dispatch[0],
        job.dispatch[1],
        job.dispatch[2],
      ),
  });
}

function bakeTextureGraphDesc(t: {
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly dimension: '2d' | '3d';
  readonly arrayLayerCount: number;
  readonly mipLevelCount: number;
}) {
  return {
    format: t.format,
    width: t.width,
    height: t.height,
    dimension: t.dimension,
    ...(t.dimension === '3d'
      ? { depth: t.arrayLayerCount }
      : { arrayLayerCount: t.arrayLayerCount }),
    mipLevelCount: t.mipLevelCount,
  };
}

function registerBakeGroupTextures(
  builder: BakeBuilder,
  prefix: string,
  group: BakeGroup,
  textures: Map<string, KernelGraphTextureHandle>,
  inputs: Map<string, KernelGraphTextureHandle>,
): Result<void, KernelError> {
  for (const input of group.inputs) {
    const imported = builder.importTexture(
      `${prefix}/in/${input.name}`,
      bakeTextureGraphDesc(input),
      () => input.textureId,
    );
    if (!imported.ok) return imported;
    inputs.set(input.name, imported.value);
  }
  for (const texture of group.outputs.values()) {
    const imported = builder.importTexture(
      `${prefix}/${texture.name}`,
      bakeTextureGraphDesc(texture),
      () => texture.textureId,
    );
    if (!imported.ok) return imported;
    textures.set(texture.name, imported.value);
  }
  for (const texture of group.transient) {
    const created = builder.createTexture(
      `${prefix}/${texture.name}`,
      bakeTextureGraphDesc(texture),
    );
    if (!created.ok) return created;
    textures.set(texture.name, created.value);
  }
  return ok(undefined);
}

function installBakeGroup(
  builder: BakeBuilder,
  assets: KernelAssetApi,
  alphaCoverageMipGen: AlphaCoverageMipGenCache,
  group: BakeGroup,
): Result<void, KernelError> {
  const prefix = `gpu-texture-bake-${group.key}`;
  const textures = new Map<string, KernelGraphTextureHandle>();
  const inputs = new Map<string, KernelGraphTextureHandle>();
  const regRes = registerBakeGroupTextures(builder, prefix, group, textures, inputs);
  if (!regRes.ok) return regRes;
  for (const [index, job] of group.passes.entries()) {
    if (job.kind === 'compute-volume') {
      const added = addComputeVolumeBakePass(builder, `${prefix}/vol-${index}`, textures, job);
      if (!added.ok) return added;
      continue;
    }
    if (job.kind === 'compute') {
      const added = addGenericComputeBakePass(
        builder,
        `${prefix}/compute-${index}`,
        textures,
        inputs,
        job,
      );
      if (!added.ok) return added;
      continue;
    }
    for (const [layer, uniformBytes] of job.layerUniforms.entries()) {
      const passName = `${prefix}/raster-${index}/layer-${layer}`;
      const added = addRasterBakePass(
        builder,
        passName,
        group,
        textures,
        inputs,
        job,
        layer,
        uniformBytes,
      );
      if (!added.ok) return added;
    }
  }
  for (const output of group.outputs.values()) {
    if (!output.generateMips) continue;
    const target = textures.get(output.name);
    if (target === undefined) return missingBakeTarget(output.name);
    const added =
      output.alphaCoverageThreshold !== undefined &&
      output.dimension === '2d' &&
      output.viewDimension !== 'cube'
        ? addAlphaCoverageMipGenPasses(builder, assets, alphaCoverageMipGen, {
            prefix: `${prefix}/mips-${output.name}`,
            target,
            width: output.width,
            height: output.height,
            arrayLayerCount: output.arrayLayerCount,
            mipLevelCount: output.mipLevelCount,
            format: output.format,
            alphaCoverageThreshold: output.alphaCoverageThreshold,
          })
        : builder.addMipGenPass(`${prefix}/mips-${output.name}`, target);
    if (!added.ok) return added;
  }
  return ok(undefined);
}

function compatibleOutput(
  previous: BakeOutput | undefined,
  target: BakeTarget,
): previous is BakeOutput {
  return (
    previous !== undefined &&
    previous.width === target.width &&
    previous.height === target.height &&
    previous.viewDimension === target.viewDimension &&
    previous.arrayLayerCount === target.arrayLayerCount &&
    previous.format === target.format &&
    previous.mipLevelCount === target.mipLevelCount &&
    previous.alphaCoverageThreshold === target.alphaCoverageThreshold &&
    Boolean(previous.storageWrite) === Boolean(target.storageWrite)
  );
}

function destroyBakePassPrograms(assets: KernelOwnedAssetApi, pass: BakePass): void {
  if (pass.kind === 'compute-volume') {
    assets.destroyShaderProgram(pass.computeProgramId);
    assets.destroyShaderProgram(pass.unpackProgramId);
  } else {
    assets.destroyShaderProgram(pass.programId);
  }
}

/** Records each referenced generator once, keeping related outputs on the same GPU timeline. */
export class EcsGpuTextureSync {
  private readonly groups = new Map<number, BakeGroup>();
  private readonly pending = new Map<number, BakeGroup>();
  private readonly activeKeys = new Set<number>();
  private readonly alphaCoverageMipGen = new AlphaCoverageMipGenCache();
  private featureInstalled = false;
  private pendingChanged = false;

  constructor(private readonly host: GpuTextureBakeHostAdapter) {}

  private lookupGuid(registry: GpuTextureBakeRegistryLike, guid: string): AssetHandle | undefined {
    return this.host.resolveGuid?.(registry, guid) ?? registry.findByGuid?.(guid);
  }

  ensureGeneratedTexture(
    registry: GpuTextureBakeRegistryLike,
    handle: AssetHandle,
    gpuAsset: GpuTextureAsset,
  ): number | undefined {
    if (gpuAsset.source.kind !== 'generated') return undefined;
    const { generator, output } = gpuAsset.source;
    const generatorHandle = this.lookupGuid(registry, generator);
    if (generatorHandle === undefined) return undefined;
    const revision = registry.revision(generatorHandle);
    if (!revision.ok) return undefined;

    const key = Number(generatorHandle);
    const previous = this.groups.get(key);
    let group = previous;
    if (previous?.revision !== revision.value) {
      if (this.activeKeys.has(key)) return undefined;
      this.activeKeys.add(key);
      try {
        const recipe = readGeneratorAsset(registry, generatorHandle);
        if (recipe !== undefined) {
          group = this.createGroup(registry, recipe, key, revision.value, previous) ?? previous;
          if (group !== undefined && group !== previous) this.replaceGroup(group, previous);
        }
      } finally {
        this.activeKeys.delete(key);
      }
    }
    const texture = group?.outputs.get(output);
    if (group === undefined || texture === undefined) return undefined;

    const textureKey = Number(handle);
    if (group.bindings.get(textureKey) !== output) {
      this.host.registerExternalTexture(textureKey, texture.textureId);
      group.bindings.set(textureKey, output);
    }
    return textureKey;
  }

  /** Returns the physical `TextureId` for an already-ensured or newly ensured `GpuTextureAsset`. */
  resolveGeneratedTextureId(
    registry: GpuTextureBakeRegistryLike,
    handle: AssetHandle,
    gpuAsset: GpuTextureAsset,
  ): TextureId | undefined {
    if (this.ensureGeneratedTexture(registry, handle, gpuAsset) === undefined) return undefined;
    const generatorHandle = this.lookupGuid(registry, gpuAsset.source.generator);
    if (generatorHandle === undefined) return undefined;
    return this.groups.get(Number(generatorHandle))?.outputs.get(gpuAsset.source.output)?.textureId;
  }

  /**
   * Resolves a `gpu-texture` handle into its physical GPU `TextureId`, owning generator revision,
   * and base dimensions for direct consumers such as `KernelEnvSync` (`generatedEquirect`).
   */
  resolveGeneratedTextureInfo(
    registry: GpuTextureBakeRegistryLike,
    handle: AssetHandle,
  ):
    | {
        readonly textureId: TextureId;
        readonly revision: number;
        readonly width: number;
        readonly height: number;
      }
    | undefined {
    const gpuAsset = readGpuTextureAsset(registry, handle);
    if (gpuAsset === undefined || gpuAsset.source.kind !== 'generated') return undefined;
    if (this.ensureGeneratedTexture(registry, handle, gpuAsset) === undefined) return undefined;
    const generatorHandle = this.lookupGuid(registry, gpuAsset.source.generator);
    if (generatorHandle === undefined) return undefined;
    const group = this.groups.get(Number(generatorHandle));
    const output = group?.outputs.get(gpuAsset.source.output);
    if (group === undefined || output === undefined) return undefined;
    return {
      textureId: output.textureId,
      revision: group.revision,
      width: output.width,
      height: output.height,
    };
  }

  private resolveInputs(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
  ): Map<string, BakeInput> | undefined {
    const resolved = new Map<string, BakeInput>();
    for (const [name, guid] of Object.entries(recipe.inputs)) {
      const inputHandle = this.lookupGuid(registry, guid);
      if (inputHandle === undefined) return undefined;
      const inputAsset = readGpuTextureAsset(registry, inputHandle);
      if (inputAsset === undefined) return undefined;
      const textureId = this.resolveGeneratedTextureId(registry, inputHandle, inputAsset);
      if (textureId === undefined) return undefined;
      const target = bakeTarget(name, inputAsset);
      if (target === undefined) return undefined;
      resolved.set(name, {
        name,
        textureId,
        format: target.format,
        width: target.width,
        height: target.height,
        dimension: target.dimension,
        arrayLayerCount: target.arrayLayerCount,
        mipLevelCount: target.mipLevelCount,
      });
    }
    return resolved;
  }

  private createRasterPass(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    pass: TextureGenerationRasterPass,
    targets: ReadonlyMap<string, BakeTarget>,
    inputs: ReadonlyMap<string, BakeInput>,
    label: string,
  ): BakePass | undefined {
    const shaderInfo = resolveGeneratorModuleShader(
      recipe,
      pass.program.module,
      registry.shaderRegistry,
      true,
      pass.program.wgsl,
    );
    if (shaderInfo === undefined) return undefined;
    const fragmentEntry = pass.program.fragmentEntry;
    const formats: GPUTextureFormat[] = [];
    for (const target of pass.writes) {
      const format = targets.get(target)?.format;
      if (format === undefined) return undefined;
      formats.push(format);
    }
    const wgslBindings =
      shaderInfo.globals === undefined ? parseWgslTexture2dBindings(shaderInfo.code) : undefined;
    const reads: BakeRead[] = [];
    for (const [name, read] of Object.entries(pass.reads)) {
      const isInput = read.kind === 'input';
      if (isInput ? !inputs.has(read.name) : !targets.has(read.name)) return undefined;
      const slot =
        shaderInfo.globals !== undefined
          ? shaderInfo.globals.find((global) => global.group === 0 && global.name === name)?.binding
          : wgslBindings?.get(name);
      if (slot === undefined) return undefined;
      reads.push({
        name: read.name,
        mipLevel: isInput ? 0 : (read.mipLevel ?? 0),
        slot,
        isInput,
      });
    }

    const destination = targets.get(pass.writes[0] ?? '');
    if (destination === undefined) return undefined;
    const mipLevel = pass.mipLevel ?? 0;
    const width = mipDimension(destination.width, mipLevel);
    const height = mipDimension(destination.height, mipLevel);
    const uniform = shaderInfo.globals?.find(
      (global) => global.group === 0 && global.binding === 0,
    );
    const usesUniform0 = entryReferencesUniform0(shaderInfo.code, fragmentEntry, uniform?.name);
    const struct = usesUniform0 ? uniform?.typeDescriptor : undefined;
    const layerCount =
      destination.dimension === '3d'
        ? mipDimension(destination.arrayLayerCount, mipLevel)
        : destination.arrayLayerCount;
    const layerUniforms = Array.from({ length: layerCount }, (_, layer) => {
      if (!usesUniform0) return undefined;
      if (struct?.kind === 'struct') {
        return packFromReflection(
          struct.members,
          struct.byteSize,
          recipe.values,
          width,
          height,
          layer,
        );
      }
      return shaderInfo.globals === undefined
        ? packFromWgslStruct(shaderInfo.code, recipe.values, width, height, layer)
        : undefined;
    });
    const program = this.host.assets.registerShaderProgram({
      code: shaderInfo.code,
      vertexEntryPoint: TEXTURE_GENERATOR_VERTEX_ENTRY,
      fragmentEntryPoint: fragmentEntry,
      layoutFamilyId: 0,
      colorFormats: formats,
      colorTargets: formats.map((format) => ({ format })),
      label,
    });
    if (!program.ok) return undefined;
    return {
      kind: 'raster',
      programId: program.value,
      layerUniforms,
      reads,
      writes: pass.writes,
      mipLevel,
    };
  }

  private createVolumePass(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    pass: TextureGenerationVolumePass,
    targets: ReadonlyMap<string, BakeTarget>,
    newBuffers: BufferId[],
    label: string,
  ): BakePass | undefined {
    const targetName = pass.writes[0];
    const target = targets.get(targetName);
    if (target === undefined || target.dimension !== '3d') return undefined;
    const shaderInfo = resolveGeneratorModuleShader(
      recipe,
      pass.program.module,
      registry.shaderRegistry,
      false,
    );
    if (shaderInfo === undefined) return undefined;

    const width = target.width;
    const height = target.height;
    const depth = target.arrayLayerCount;
    const isRgba8 = target.format === 'rgba8unorm';

    // WebGPU / Dawn compute path: dispatch `cs_generator_volume` into a packed u32 storage buffer,
    // then unpack each slice into the 3D target (r8unorm or rgba8unorm) on GPU without CPU uploads.
    if (this.host.supportsCompute !== false) {
      const computeProg = this.host.assets.registerShaderProgram({
        code: shaderInfo.code,
        computeEntryPoint: TEXTURE_GENERATOR_VOLUME_ENTRY,
        layoutFamilyId: 0,
        label: `${label}.compute`,
      });
      if (computeProg.ok) {
        const unpackProg = this.host.assets.registerShaderProgram({
          code: isRgba8 ? VOLUME_RGBA8_UNPACK_WGSL : VOLUME_UNPACK_WGSL,
          vertexEntryPoint: 'vs_unpack',
          fragmentEntryPoint: 'fs_unpack',
          layoutFamilyId: 0,
          colorFormats: [target.format],
          colorTargets: [{ format: target.format }],
          label: `${label}.unpack`,
        });
        if (unpackProg.ok) {
          const bytesPerTexel = isRgba8 ? 4 : 1;
          const bytesPerRow =
            Math.ceil((width * bytesPerTexel) / VOLUME_BYTES_PER_ROW_ALIGNMENT) *
            VOLUME_BYTES_PER_ROW_ALIGNMENT;
          const packedSize = bytesPerRow * height * depth;
          const bufRes = this.host.assets.createBuffer({
            size: packedSize,
            usage: GPU_BUF_USAGE_STORAGE,
            label: `${label}.packed`,
          });
          if (bufRes.ok) {
            newBuffers.push(bufRes.value);
            const group = TEXTURE_GENERATOR_VOLUME_GROUP;
            const texelsPerLane = isRgba8 ? 1 : 4;
            return {
              kind: 'compute-volume',
              computeProgramId: computeProg.value,
              unpackProgramId: unpackProg.value,
              packedBufferId: bufRes.value,
              targetName,
              width,
              height,
              depth,
              wordsPerRow: bytesPerRow / 4,
              dispatch: [
                Math.ceil(width / (texelsPerLane * group)),
                Math.ceil(height / group),
                Math.ceil(depth / group),
              ],
            };
          }
          this.host.assets.destroyShaderProgram(unpackProg.value);
        }
        this.host.assets.destroyShaderProgram(computeProg.value);
      }
    }

    // Portable WebGL2 fallback: evaluate `volumeValue(p, extent)` directly in a per-slice raster pass.
    const fallbackWgsl = buildVolumeRasterFallbackWgsl(shaderInfo.code, isRgba8);
    if (fallbackWgsl === undefined) return undefined;
    const fallbackProg = this.host.assets.registerShaderProgram({
      code: fallbackWgsl,
      vertexEntryPoint: TEXTURE_GENERATOR_VERTEX_ENTRY,
      fragmentEntryPoint: 'fs_volume_slice',
      layoutFamilyId: 0,
      colorFormats: [target.format],
      colorTargets: [{ format: target.format }],
      label: `${label}.raster-fallback`,
    });
    if (!fallbackProg.ok) return undefined;
    const layerUniforms = Array.from({ length: depth }, (_, slice) => {
      return new Uint8Array(new Uint32Array([width, height, depth, slice]).buffer);
    });
    return {
      kind: 'raster',
      programId: fallbackProg.value,
      layerUniforms,
      reads: [],
      writes: [targetName],
      mipLevel: 0,
    };
  }

  private resolveComputePassBindings(
    globals: readonly ShaderReflectionBoundGlobal[] | undefined,
    pass: TextureGenerationComputePassLike,
    targets: ReadonlyMap<string, BakeTarget>,
    inputs: ReadonlyMap<string, BakeInput>,
    mipLevel: number,
  ):
    | {
        readonly reads: readonly BakeRead[];
        readonly writes: readonly BakeStorageWrite[];
        readonly primaryTarget: BakeTarget;
      }
    | undefined {
    const reads: BakeRead[] = [];
    for (const [name, read] of Object.entries(pass.reads)) {
      const isInput = read.kind === 'input';
      if (isInput ? !inputs.has(read.name) : !targets.has(read.name)) return undefined;
      const binding = globals?.find((g) => g.group === 0 && g.name === name);
      if (binding === undefined) return undefined;
      reads.push({
        name: read.name,
        mipLevel: isInput ? 0 : (read.mipLevel ?? 0),
        slot: binding.binding,
        isInput,
      });
    }
    const writes: BakeStorageWrite[] = [];
    let primaryTarget: BakeTarget | undefined;
    for (const targetName of pass.writes) {
      const t = targets.get(targetName);
      if (t === undefined) return undefined;
      primaryTarget ??= t;
      const binding = globals?.find(
        (g) => g.group === 0 && (g.name === targetName || g.textureClass === 'storage'),
      );
      writes.push({
        name: targetName,
        mipLevel,
        slot: binding?.binding ?? writes.length + reads.length + 1,
      });
    }
    return primaryTarget === undefined ? undefined : { reads, writes, primaryTarget };
  }

  private packComputeUniformBytes(
    shaderInfo: {
      readonly code: string;
      readonly globals?: readonly ShaderReflectionBoundGlobal[] | undefined;
    },
    computeEntry: string,
    values: TextureGeneratorAsset['values'],
    width: number,
    height: number,
  ): Uint8Array | undefined {
    const uniform = shaderInfo.globals?.find(
      (g) => g.group === 0 && g.binding === 0 && g.resourceKind === 'buffer',
    );
    if (!entryReferencesUniform0(shaderInfo.code, computeEntry, uniform?.name)) return undefined;
    const struct = uniform?.typeDescriptor;
    if (struct?.kind === 'struct') {
      return packFromReflection(struct.members, struct.byteSize, values, width, height, 0);
    }
    return shaderInfo.globals === undefined
      ? packFromWgslStruct(shaderInfo.code, values, width, height, 0)
      : undefined;
  }

  private createGenericComputePass(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    pass: TextureGenerationComputePassLike,
    targets: ReadonlyMap<string, BakeTarget>,
    inputs: ReadonlyMap<string, BakeInput>,
    label: string,
  ): BakePass | undefined {
    if (this.host.supportsCompute === false) return undefined;
    const shaderInfo = resolveGeneratorModuleShader(
      recipe,
      pass.program.module,
      registry.shaderRegistry,
      false,
    );
    if (shaderInfo === undefined) return undefined;
    const computeEntry = pass.program.computeEntry ?? 'cs_main';
    const mipLevel = pass.mipLevel ?? 0;
    const bound = this.resolveComputePassBindings(
      shaderInfo.globals,
      pass,
      targets,
      inputs,
      mipLevel,
    );
    if (bound === undefined) return undefined;
    const { primaryTarget, reads, writes } = bound;
    const width = mipDimension(primaryTarget.width, mipLevel);
    const height = mipDimension(primaryTarget.height, mipLevel);
    const depth =
      primaryTarget.dimension === '3d'
        ? mipDimension(primaryTarget.arrayLayerCount, mipLevel)
        : primaryTarget.arrayLayerCount;
    const uniformBytes = this.packComputeUniformBytes(
      shaderInfo,
      computeEntry,
      recipe.values,
      width,
      height,
    );
    const program = this.host.assets.registerShaderProgram({
      code: shaderInfo.code,
      computeEntryPoint: computeEntry,
      layoutFamilyId: 0,
      label,
    });
    if (!program.ok) return undefined;
    const wg = pass.workgroupSize ?? parseWorkgroupSize(shaderInfo.code, computeEntry);
    return {
      kind: 'compute',
      programId: program.value,
      uniformBytes,
      reads,
      writes,
      dispatch: [Math.ceil(width / wg[0]), Math.ceil(height / wg[1]), Math.ceil(depth / wg[2])],
    };
  }

  private buildGroupTargets(
    recipe: TextureGeneratorAsset,
    anyPasses: readonly AnyTextureGenerationPass[],
  ): Map<string, BakeTarget> | undefined {
    const storageWrittenNames = new Set<string>();
    for (const p of anyPasses) {
      if (p.kind === 'compute') for (const w of p.writes) storageWrittenNames.add(w);
    }
    const targets = new Map<string, BakeTarget>();
    for (const [name, desc] of [
      ...Object.entries(recipe.outputs),
      ...Object.entries(recipe.transient),
    ]) {
      const target = bakeTarget(name, desc, storageWrittenNames.has(name));
      if (target === undefined) return undefined;
      targets.set(name, target);
    }
    return targets;
  }

  private allocateGroupOutputs(
    key: number,
    recipe: TextureGeneratorAsset,
    targets: ReadonlyMap<string, BakeTarget>,
    previous: BakeGroup | undefined,
    transient: BakeTarget[],
    outputs: Map<string, BakeOutput>,
    newTextures: TextureId[],
  ): boolean {
    for (const [name, target] of targets) {
      if (!Object.hasOwn(recipe.outputs, name)) {
        transient.push(target);
        continue;
      }
      const old = previous?.outputs.get(name);
      if (compatibleOutput(old, target)) {
        outputs.set(name, { ...target, textureId: old.textureId });
        continue;
      }
      const usage = GPU_TEX_USAGE_BAKE | (target.storageWrite ? GPU_TEX_USAGE_STORAGE : 0);
      const texture = this.host.assets.createTexture({
        width: target.width,
        height: target.height,
        format: gpuTextureFormatToCode(target.format),
        usage,
        mipLevelCount: target.mipLevelCount,
        dimension: target.dimension,
        arrayLayerCount: target.arrayLayerCount,
        ...(target.viewDimension === 'cube' ? { textureBindingViewDimension: 'cube' } : {}),
        label: `ecs.gpu-tex.out.${key}.${name}`,
      });
      if (!texture.ok) return false;
      newTextures.push(texture.value);
      outputs.set(name, { ...target, textureId: texture.value });
    }
    return true;
  }

  private createSinglePass(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    pass: AnyTextureGenerationPass,
    targets: ReadonlyMap<string, BakeTarget>,
    inputs: ReadonlyMap<string, BakeInput>,
    newBuffers: BufferId[],
    label: string,
  ): BakePass | undefined {
    if (pass.kind === 'raster')
      return this.createRasterPass(registry, recipe, pass, targets, inputs, label);
    if (pass.kind === 'compute-volume')
      return this.createVolumePass(registry, recipe, pass, targets, newBuffers, label);
    if (pass.kind === 'compute')
      return this.createGenericComputePass(registry, recipe, pass, targets, inputs, label);
    return undefined;
  }

  private createGroup(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    key: number,
    revision: number,
    previous: BakeGroup | undefined,
  ): BakeGroup | undefined {
    const inputs = this.resolveInputs(registry, recipe);
    const anyPasses = recipe.passes as readonly AnyTextureGenerationPass[];
    const targets = inputs === undefined ? undefined : this.buildGroupTargets(recipe, anyPasses);
    if (inputs === undefined || targets === undefined) return undefined;
    const transient: BakeTarget[] = [];
    const outputs = new Map<string, BakeOutput>();
    const newTextures: TextureId[] = [];
    const newBuffers: BufferId[] = [];
    const passes: BakePass[] = [];
    let prepared = false;
    try {
      for (const [index, pass] of anyPasses.entries()) {
        const job = this.createSinglePass(
          registry,
          recipe,
          pass,
          targets,
          inputs,
          newBuffers,
          `ecs.gpu-tex.${key}.${index}`,
        );
        if (job === undefined) return undefined;
        passes.push(job);
      }
      if (
        !this.allocateGroupOutputs(key, recipe, targets, previous, transient, outputs, newTextures)
      )
        return undefined;
      prepared = true;
      return {
        key,
        revision,
        avoidSameTextureMipFeedback: this.host.supportsCompute === false,
        inputs: Array.from(inputs.values()),
        outputs,
        transient,
        passes,
        buffers: newBuffers,
        bindings: previous?.bindings ?? new Map(),
      };
    } finally {
      if (!prepared) {
        for (const pass of passes) destroyBakePassPrograms(this.host.assets, pass);
        for (const buf of newBuffers) this.host.assets.destroyBuffer(buf);
        for (const texture of newTextures) this.host.assets.destroyTexture(texture);
      }
    }
  }

  private replaceGroup(group: BakeGroup, previous: BakeGroup | undefined): void {
    this.groups.set(group.key, group);
    this.pending.set(group.key, group);
    this.pendingChanged = true;
    if (previous === undefined) return;
    for (const [key, name] of group.bindings) {
      const texture = group.outputs.get(name);
      if (texture === undefined) {
        this.host.unregisterExternalTexture(key);
        group.bindings.delete(key);
      } else if (texture.textureId !== previous.outputs.get(name)?.textureId) {
        this.host.registerExternalTexture(key, texture.textureId);
      }
    }
    for (const [name, texture] of previous.outputs) {
      if (texture.textureId !== group.outputs.get(name)?.textureId) {
        this.host.assets.destroyTexture(texture.textureId);
      }
    }
    for (const buf of previous.buffers) this.host.assets.destroyBuffer(buf);
    for (const pass of previous.passes) destroyBakePassPrograms(this.host.assets, pass);
  }

  syncRevisions(registry: GpuTextureBakeRegistryLike): boolean {
    if (this.groups.size === 0) return false;
    let changed = false;
    for (const [key, previous] of this.groups) {
      const handle = key as unknown as AssetHandle;
      const rev = registry.revision(handle);
      if (!rev.ok || rev.value === previous.revision) continue;
      const recipe = readGeneratorAsset(registry, handle);
      if (recipe === undefined) continue;
      const next = this.createGroup(registry, recipe, key, rev.value, previous);
      if (next !== undefined && next !== previous) {
        this.replaceGroup(next, previous);
        changed = true;
      }
    }
    return changed;
  }

  notifyFrameSubmitted(): void {
    if (!this.featureInstalled) return;
    this.pending.clear();
    this.removeBakeFeature();
  }

  prepareFrame(): void {
    if (!this.pendingChanged) return;
    this.removeBakeFeature();
    const pending = Array.from(this.pending.values());
    const result = this.host.installKernelFeature({
      name: FEATURE_GPU_TEXTURE_BAKE,
      stage: 'before-scene',
      install: (builder) => {
        for (const group of pending) {
          const installed = installBakeGroup(
            builder,
            this.host.assets,
            this.alphaCoverageMipGen,
            group,
          );
          if (!installed.ok) return installed;
        }
        return ok(undefined);
      },
    });
    this.featureInstalled = result.ok;
    this.pendingChanged = !result.ok;
  }

  private removeBakeFeature(): void {
    if (!this.featureInstalled) return;
    this.host.uninstallKernelFeature(FEATURE_GPU_TEXTURE_BAKE);
    this.featureInstalled = false;
  }

  dispose(): void {
    this.removeBakeFeature();
    for (const group of this.groups.values()) {
      for (const key of group.bindings.keys()) this.host.unregisterExternalTexture(key);
      for (const texture of group.outputs.values())
        this.host.assets.destroyTexture(texture.textureId);
      for (const buf of group.buffers) this.host.assets.destroyBuffer(buf);
      for (const pass of group.passes) destroyBakePassPrograms(this.host.assets, pass);
    }
    this.groups.clear();
    this.pending.clear();
    this.alphaCoverageMipGen.dispose(this.host.assets);
  }
}
