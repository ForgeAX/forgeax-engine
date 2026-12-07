// One-shot GPU baking of `GpuTextureAsset` / `TextureGeneratorAsset` raster outputs onto
// persistent `TextureId`s registered on `KernelStandardSceneRenderer` via `registerExternalTexture`.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import {
  type BindingSetId,
  gpuTextureFormatToCode,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphColorAttachment,
  type KernelGraphTextureHandle,
  type KernelGraphTextureViewHandle,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelResourceKey,
  type KernelStandardPipelineFrame,
  kernelErr,
  ok,
  type Result,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { TEXTURE_GENERATOR_VERTEX_ENTRY } from '@forgeax/engine-shader';
import type {
  AssetHandle,
  AssetReferenceOwner,
  GeneratedTextureDescriptor,
  GpuTextureAsset,
  ShaderReflectionBoundGlobal,
  ShaderReflectionMember,
  TextureGenerationRasterPass,
  TextureGeneratorAsset,
} from '@forgeax/engine-types';
import {
  deriveTextureLayout,
  mipDimension,
  textureGeneratorParameterLayout,
} from '@forgeax/engine-types';
import type { ShaderSourceProviderLike } from './ecs-custom-surface-sync';

export const FEATURE_GPU_TEXTURE_BAKE = 'kernel.gpu-texture-bake';

// RENDER_ATTACHMENT (0x10) | TEXTURE_BINDING (0x04) | COPY_DST (0x02) | COPY_SRC (0x01)
const GPU_TEX_USAGE_BAKE = 0x10 | 0x04 | 0x02 | 0x01;

const FULLSCREEN_VERTEX_WGSL = /* wgsl */ `
@vertex
fn vs_generator(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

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
}

interface BakeOutput extends BakeTarget {
  readonly textureId: TextureId;
}

interface BakeRead {
  readonly name: string;
  readonly mipLevel: number;
  readonly slot: number;
}

interface BakePass {
  readonly programId: ShaderProgramId;
  readonly layerUniforms: readonly (Uint8Array | undefined)[];
  readonly reads: readonly BakeRead[];
  readonly writes: readonly string[];
  readonly mipLevel: number;
}

interface BakeGroup {
  readonly key: number;
  readonly revision: number;
  readonly outputs: ReadonlyMap<string, BakeOutput>;
  readonly transient: readonly BakeTarget[];
  readonly passes: readonly BakePass[];
  readonly bindings: Map<number, string>;
}

function bakeTarget(
  name: string,
  source: GeneratedTextureDescriptor | TextureGeneratorAsset['transient'][string],
): BakeTarget | undefined {
  const { shape, format } = source;
  if ('mipFilter' in source && source.mipFilter !== undefined && source.mipFilter !== 'box') {
    return undefined;
  }
  const mips = source.mips ?? { kind: 'none' };
  if (shape.viewDimension === '3d' && mips.kind === 'generate') return undefined;
  const layout = deriveTextureLayout({ format, shape, mips });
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
  };
}

function alignUp(offset: number, align: number): number {
  return (offset + align - 1) & ~(align - 1);
}

function wgslFieldLayout(rawType: string):
  | {
      readonly size: number;
      readonly align: number;
      readonly components: number;
      readonly scalarKind: 'f32' | 'i32' | 'u32';
    }
  | undefined {
  const t = rawType.replace(/\s+/g, '');
  if (t === 'f32') return { size: 4, align: 4, components: 1, scalarKind: 'f32' };
  if (t === 'i32') return { size: 4, align: 4, components: 1, scalarKind: 'i32' };
  if (t === 'u32') return { size: 4, align: 4, components: 1, scalarKind: 'u32' };
  if (t === 'vec2<f32>' || t === 'vec2f')
    return { size: 8, align: 8, components: 2, scalarKind: 'f32' };
  if (t === 'vec3<f32>' || t === 'vec3f')
    return { size: 12, align: 16, components: 3, scalarKind: 'f32' };
  if (t === 'vec4<f32>' || t === 'vec4f')
    return { size: 16, align: 16, components: 4, scalarKind: 'f32' };
  if (t === 'vec2<u32>' || t === 'vec2u')
    return { size: 8, align: 8, components: 2, scalarKind: 'u32' };
  if (t === 'vec4<u32>' || t === 'vec4u')
    return { size: 16, align: 16, components: 4, scalarKind: 'u32' };
  return undefined;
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
  }[] = [];
  let offset = 0;
  let maxAlign = 16;
  for (const rawLine of body.split(/[,;]/)) {
    const line = rawLine.replace(/\/\/.*$/gm, '').trim();
    const fieldMatch = /^(\w+)\s*:\s*([^,;]+)$/.exec(line);
    if (fieldMatch === null) continue;
    const name = fieldMatch[1] ?? '';
    const layout = wgslFieldLayout(fieldMatch[2] ?? '');
    if (layout === undefined) continue;
    offset = alignUp(offset, layout.align);
    maxAlign = Math.max(maxAlign, layout.align);
    fields.push({ name, offset, components: layout.components, scalarKind: layout.scalarKind });
    offset += layout.size;
  }
  const totalBytes = Math.max(16, alignUp(offset, maxAlign));
  const bytes = new Uint8Array(totalBytes);
  const view = new DataView(bytes.buffer);
  for (const field of fields) {
    const nums = resolveGeneratorParamNumbers(field.name, values, width, height, layer);
    writeParamNumbers(view, field.offset, field.scalarKind, nums, field.components);
  }
  return bytes;
}

function resolveGeneratorPassShader(
  generator: TextureGeneratorAsset,
  pass: TextureGenerationRasterPass,
  shaderRegistry: ShaderSourceProviderLike | undefined,
):
  | {
      readonly code: string;
      readonly fragmentEntry: string;
      readonly globals?: readonly ShaderReflectionBoundGlobal[] | undefined;
    }
  | undefined {
  const fragmentEntry = pass.program.fragmentEntry;
  const cookedEntry = generator.programs?.entries.find((e) => e.identifier === pass.program.module);
  if (cookedEntry !== undefined) {
    return { code: cookedEntry.wgsl, fragmentEntry, globals: cookedEntry.reflection?.boundGlobals };
  }
  const modName = pass.program.module;
  const raw = shaderRegistry?.shaderTemplateSources?.()?.[modName];
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const stripped = raw
    .split('\n')
    .filter(
      (l) =>
        !l.trimStart().startsWith('#define_import_path') && !l.trimStart().startsWith('#import'),
    )
    .join('\n');
  return {
    code: `${FULLSCREEN_VERTEX_WGSL}\n${stripped}`,
    fragmentEntry,
  };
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

type BakeBuilder = KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;

function missingBakeTarget(name: string): Result<never, KernelError> {
  return kernelErr(
    'kernel-handle-invalid',
    'GPU texture bake',
    'a declared generator attachment',
    name,
  );
}

function addBakePass(
  builder: BakeBuilder,
  name: string,
  textures: ReadonlyMap<string, KernelGraphTextureHandle>,
  job: BakePass,
  layer: number,
  uniformBytes: Uint8Array | undefined,
): Result<void, KernelError> {
  const colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [];
  for (const targetName of job.writes) {
    const target = textures.get(targetName);
    if (target === undefined) return missingBakeTarget(targetName);
    colorAttachments.push({
      target,
      mipLevel: job.mipLevel,
      arrayLayer: layer,
      loadOp: 'clear',
      storeOp: 'store',
    });
  }
  const reads: { slot: number; view: KernelGraphTextureViewHandle }[] = [];
  for (const read of job.reads) {
    const target = textures.get(read.name);
    if (target === undefined) return missingBakeTarget(read.name);
    const view = builder.view(target, { baseMipLevel: read.mipLevel, mipLevelCount: 1 });
    reads.push({ slot: read.slot, view });
  }
  let bindingSet: BindingSetId | 0 = 0;
  return builder.addRasterPass(name, {
    colorAttachments,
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
}

function installBakeGroup(builder: BakeBuilder, group: BakeGroup): Result<void, KernelError> {
  const prefix = `gpu-texture-bake-${group.key}`;
  const textures = new Map<string, KernelGraphTextureHandle>();
  for (const texture of group.outputs.values()) {
    const imported = builder.importTexture(
      `${prefix}/${texture.name}`,
      texture,
      () => texture.textureId,
    );
    if (!imported.ok) return imported;
    textures.set(texture.name, imported.value);
  }
  for (const texture of group.transient) {
    const created = builder.createTexture(`${prefix}/${texture.name}`, texture);
    if (!created.ok) return created;
    textures.set(texture.name, created.value);
  }
  for (const [index, job] of group.passes.entries()) {
    for (const [layer, uniformBytes] of job.layerUniforms.entries()) {
      const passName = `${prefix}/raster-${index}/layer-${layer}`;
      const added = addBakePass(builder, passName, textures, job, layer, uniformBytes);
      if (!added.ok) return added;
    }
  }
  for (const output of group.outputs.values()) {
    if (!output.generateMips) continue;
    const target = textures.get(output.name);
    if (target === undefined) return missingBakeTarget(output.name);
    const added = builder.addMipGenPass(`${prefix}/mips-${output.name}`, target);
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
    previous.mipLevelCount === target.mipLevelCount
  );
}

/** Records each referenced generator once, keeping related outputs on the same GPU timeline. */
export class EcsGpuTextureSync {
  private readonly groups = new Map<number, BakeGroup>();
  private readonly pending = new Map<number, BakeGroup>();
  private featureInstalled = false;
  private pendingChanged = false;

  constructor(private readonly host: GpuTextureBakeHostAdapter) {}

  ensureGeneratedTexture(
    registry: GpuTextureBakeRegistryLike,
    handle: AssetHandle,
    gpuAsset: GpuTextureAsset,
  ): number | undefined {
    if (gpuAsset.source.kind !== 'generated') return undefined;
    const { generator, output } = gpuAsset.source;
    const generatorHandle =
      runtimeAssetReference(registry, generator) ?? registry.findByGuid?.(generator);
    if (generatorHandle === undefined) return undefined;
    const revision = registry.revision(generatorHandle);
    if (!revision.ok) return undefined;

    const key = Number(generatorHandle);
    const previous = this.groups.get(key);
    let group = previous;
    if (previous?.revision !== revision.value) {
      const recipe = readGeneratorAsset(registry, generatorHandle);
      if (recipe !== undefined) {
        group = this.createGroup(registry, recipe, key, revision.value, previous) ?? previous;
        if (group !== undefined && group !== previous) this.replaceGroup(group, previous);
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

  private createPass(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    pass: TextureGenerationRasterPass,
    targets: ReadonlyMap<string, BakeTarget>,
    label: string,
  ): BakePass | undefined {
    const shaderInfo = resolveGeneratorPassShader(recipe, pass, registry.shaderRegistry);
    if (shaderInfo === undefined) return undefined;
    const formats: GPUTextureFormat[] = [];
    for (const target of pass.writes) {
      const format = targets.get(target)?.format;
      if (format === undefined) return undefined;
      formats.push(format);
    }
    const reads: BakeRead[] = [];
    for (const [name, read] of Object.entries(pass.reads)) {
      if (read.kind !== 'local' || !targets.has(read.name)) return undefined;
      const binding = shaderInfo.globals?.find(
        (global) => global.group === 0 && global.name === name,
      );
      if (binding === undefined) return undefined;
      reads.push({ name: read.name, mipLevel: read.mipLevel ?? 0, slot: binding.binding });
    }

    const destination = targets.get(pass.writes[0] ?? '');
    if (destination === undefined) return undefined;
    const mipLevel = pass.mipLevel ?? 0;
    const width = mipDimension(destination.width, mipLevel);
    const height = mipDimension(destination.height, mipLevel);
    const uniform = shaderInfo.globals?.find(
      (global) => global.group === 0 && global.binding === 0,
    );
    const usesUniform0 = entryReferencesUniform0(
      shaderInfo.code,
      shaderInfo.fragmentEntry,
      uniform?.name,
    );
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
      fragmentEntryPoint: shaderInfo.fragmentEntry,
      layoutFamilyId: 0,
      colorFormats: formats,
      // A generator's declared attachments include every output of its WGSL return struct.
      colorTargets: formats.map((format) => ({ format })),
      label,
    });
    if (!program.ok) return undefined;
    return { programId: program.value, layerUniforms, reads, writes: pass.writes, mipLevel };
  }

  private createGroup(
    registry: GpuTextureBakeRegistryLike,
    recipe: TextureGeneratorAsset,
    key: number,
    revision: number,
    previous: BakeGroup | undefined,
  ): BakeGroup | undefined {
    const targets = new Map<string, BakeTarget>();
    for (const [name, desc] of [
      ...Object.entries(recipe.outputs),
      ...Object.entries(recipe.transient),
    ]) {
      const target = bakeTarget(name, desc);
      if (target === undefined) return undefined;
      targets.set(name, target);
    }
    const transient: BakeTarget[] = [];
    const outputs = new Map<string, BakeOutput>();
    const newTextures: TextureId[] = [];
    const passes: BakePass[] = [];
    let prepared = false;
    try {
      for (const [index, pass] of recipe.passes.entries()) {
        if (pass.kind !== 'raster') return undefined;
        const job = this.createPass(registry, recipe, pass, targets, `ecs.gpu-tex.${key}.${index}`);
        if (job === undefined) return undefined;
        passes.push(job);
      }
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
        const texture = this.host.assets.createTexture({
          width: target.width,
          height: target.height,
          format: gpuTextureFormatToCode(target.format),
          usage: GPU_TEX_USAGE_BAKE,
          mipLevelCount: target.mipLevelCount,
          dimension: target.dimension,
          arrayLayerCount: target.arrayLayerCount,
          ...(target.viewDimension === 'cube' ? { textureBindingViewDimension: 'cube' } : {}),
          label: `ecs.gpu-tex.out.${key}.${name}`,
        });
        if (!texture.ok) return undefined;
        newTextures.push(texture.value);
        outputs.set(name, { ...target, textureId: texture.value });
      }
      prepared = true;
      return {
        key,
        revision,
        outputs,
        transient,
        passes,
        bindings: previous?.bindings ?? new Map(),
      };
    } finally {
      if (!prepared) {
        for (const pass of passes) this.host.assets.destroyShaderProgram(pass.programId);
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
    for (const pass of previous.passes) this.host.assets.destroyShaderProgram(pass.programId);
  }

  syncRevisions(registry: GpuTextureBakeRegistryLike): boolean {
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
          const installed = installBakeGroup(builder, group);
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
      for (const pass of group.passes) this.host.assets.destroyShaderProgram(pass.programId);
    }
    this.groups.clear();
    this.pending.clear();
  }
}
