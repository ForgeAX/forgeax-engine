// KernelRenderGraph pass installation helpers for general RenderFeature plans:
// fullscreen programs, compute passes (direct/indirect), buffer copies, multi-pass
// intermediate render targets, custom raster draw passes, and texture readback passes.

import { projectionFar } from '@forgeax/engine-shader/kernel-frame';
import {
  type BindingSetBuilder,
  type BindingSetId,
  type BufferId,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelGraphColorAttachment,
  type KernelGraphComputeEncoder,
  type KernelGraphDepthAttachment,
  type KernelGraphFrameResources,
  type KernelGraphRasterEncoder,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelPipelineTargets,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '../../core-index.js';
import type {
  RenderFeatureFullscreenProgramDeclaration,
  RenderFeaturePassDeclaration,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from '../contracts/index.js';
import {
  addDeformationTextureGraph,
  type DeformationTexturePassDecl,
} from '../deformation-passes.js';
import {
  type CompiledGraphicsProgram,
  extractWgslText,
  FEATURE_MATERIAL_TEXTURE_PREFIX,
  type FeatureBridgeResourceRegistry,
  scopedResourceKey,
  toUint8View,
  workScopeKey,
} from './resources.js';
import { SCENE_SDF_HEADER_BYTES } from './scene-sdf.js';

export interface CompiledFullscreenProgramState {
  readonly name: string;
  readonly shaderId: ShaderProgramId;
  readonly decl: RenderFeatureFullscreenProgramDeclaration;
  readonly hasSamplerSlot: boolean;
  readonly hasDepthSamplerSlot: boolean;
  frameParams: Uint8Array | undefined;
}

export interface AdaptedTextureReadbackTicket {
  readonly name: string;
  readonly target: string;
  readonly ticketId: number;
}

export interface LiveFeatureFogState {
  readonly color: readonly [number, number, number];
  readonly density: number;
  readonly heightFalloff: number;
  readonly maxOpacity: number;
}

export interface LiveFeatureMaterialValues {
  readonly baseColor?: readonly number[] | undefined;
  readonly metallic?: number | undefined;
  readonly roughness?: number | undefined;
  readonly emissive?: readonly number[] | undefined;
  readonly emissiveIntensity?: number | undefined;
  readonly paramSchema?: readonly { readonly name: string; readonly type: string }[] | undefined;
  readonly rawValues?: Readonly<Record<string, unknown>> | undefined;
  readonly textures?: readonly (TextureId | undefined)[] | undefined;
  readonly texturesByName?: Readonly<Record<string, TextureId | undefined>> | undefined;
}

export interface LiveFeatureLightingState {
  readonly directional?:
    | {
        readonly direction: readonly [number, number, number];
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly lightingChannels: number;
      }
    | undefined;
  readonly skylight?:
    | {
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly rotation?: readonly [number, number, number, number] | undefined;
        readonly hasEquirect?: boolean | undefined;
      }
    | undefined;
}

export interface LiveGeneralPlanState {
  works: readonly RenderFeatureWork[];
  computeBindings: ReadonlyMap<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-bindings' }>
  >;
  graphicsBindings: ReadonlyMap<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>
  >;
  computePrograms: ReadonlyMap<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }>
  >;
  graphicsPrograms: ReadonlyMap<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>
  >;
  passesByKey: ReadonlyMap<string, RenderFeaturePassDeclaration>;
  passWorkScopeByKey?: ReadonlyMap<string, RenderFeatureWork['scope']> | undefined;
  runFrameScope?: boolean;
  activeViewIdentity?: string | undefined;
  textureReadbacks: AdaptedTextureReadbackTicket[];
  fog?: LiveFeatureFogState | undefined;
  lighting?: LiveFeatureLightingState | undefined;
  depthFormat?: GPUTextureFormat | undefined;
  resolveMaterial?: ((handle: number) => LiveFeatureMaterialValues | undefined) | undefined;
  sharedPreShadowHandles?: InstalledGraphHandles | undefined;
}

interface InstalledGraphHandles {
  readonly textures: Map<string, KernelGraphTextureHandle>;
  readonly buffers: Map<string, KernelGraphBufferHandle>;
}

const BRIDGE_READBACK_TICKET_BASE = 0x6f00_0000;
let nextBridgeReadbackTicket = BRIDGE_READBACK_TICKET_BASE;

export function allocateBridgeReadbackTicket(): number {
  const id = nextBridgeReadbackTicket;
  nextBridgeReadbackTicket += 1;
  if (nextBridgeReadbackTicket >= 0x7fff_0000) {
    nextBridgeReadbackTicket = BRIDGE_READBACK_TICKET_BASE;
  }
  return id;
}

export function declarationNeedsDepth(decl: RenderFeatureFullscreenProgramDeclaration): boolean {
  return (decl.reads ?? []).some((r) => {
    const key = typeof r === 'string' ? r : r.key;
    return key === 'scene-depth' || key === 'depth' || key === 'output-depth';
  });
}

export function installFullscreenProgramPass(
  featureId: string,
  prog: CompiledFullscreenProgramState,
  targetFormat: GPUTextureFormat,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  getDepthSampler: () => SamplerId | undefined,
): Result<void, KernelError> {
  const inputColor = targets.currentColor ?? targets.sceneColor;
  const outTexRes = builder.createTexture(`${featureId}.${prog.name}.out`, {
    format: targetFormat,
  });
  if (!outTexRes.ok) return outTexRes;
  const outTex: KernelGraphTextureHandle = outTexRes.value;

  const extraReads: KernelGraphTextureRef[] = [inputColor];
  const needsDepth = declarationNeedsDepth(prog.decl);
  const depthReadView =
    needsDepth && targets.sceneDepth !== undefined
      ? builder.view(targets.sceneDepth, { aspect: 'depth-only' })
      : undefined;
  if (depthReadView !== undefined) {
    extraReads.push(depthReadView);
  }

  let bgId = 0;
  const passRes = builder.addRasterPass(`post-effect-${featureId}.${prog.name}`, {
    reads: extraReads,
    colorAttachments: [
      { target: outTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, inputColor);
      let nextSlot = 1;
      if (prog.hasSamplerSlot) {
        b.bindSampler(nextSlot++, frame.postSampler);
      }
      const paramBytes = prog.frameParams ?? prog.decl.params?.defaultValue;
      if (paramBytes !== undefined && paramBytes.byteLength > 0) {
        const u = res.writeUniform(paramBytes);
        b.bindUniformSlice(nextSlot++, u.offset, u.length);
      }
      if (depthReadView !== undefined) {
        res.bindTexture(b, nextSlot++, depthReadView);
        if (prog.hasDepthSamplerSlot) {
          b.bindSampler(nextSlot++, getDepthSampler() ?? frame.postSampler);
        }
      }
      bgId = b.finish();
    },
    encode(pass) {
      pass.drawFullscreen(prog.shaderId, bgId as BindingSetId);
    },
  });
  if (!passRes.ok) return passRes;

  targets.setCurrentColor?.(outTex);
  return ok(undefined);
}

type BridgePipelineTargets = Omit<KernelPipelineTargets, 'sceneDepth'> & {
  readonly sceneDepth?: KernelGraphTextureRef | undefined;
};

function resolvePipelineTarget(
  name: string,
  targets: BridgePipelineTargets,
): KernelGraphTextureRef | undefined {
  if (name === 'scene-color' || name === 'current-color' || name === 'color') {
    return targets.currentColor ?? targets.sceneColor;
  }
  if (name === 'ldr-color') {
    return targets.ldrColor ?? targets.currentColor ?? targets.sceneColor;
  }
  if (name === 'output' || name === 'swapchain') {
    return targets.outputTarget;
  }
  if (name === 'scene-depth' || name === 'depth' || name === 'output-depth') {
    return (
      (name === 'output-depth' ? targets.extras?.['output-depth'] : undefined) ??
      targets.resolvedDepth ??
      targets.sceneDepth
    );
  }
  return targets.extras?.[name];
}

function resolveScopedMap<T>(
  map: ReadonlyMap<string, T>,
  name: string,
  scopeKey: string,
): T | undefined {
  if (scopeKey !== 'frame') {
    const scoped = map.get(scopedResourceKey(scopeKey, name));
    if (scoped !== undefined) return scoped;
  }
  return map.get(name);
}

function isPassScopeActive(live: LiveGeneralPlanState, scope: RenderFeatureWork['scope']): boolean {
  if (scope === 'frame') return live.runFrameScope !== false;
  return live.activeViewIdentity === scope.view;
}

function graphPassNameForScope(
  featureId: string,
  scope: RenderFeatureWork['scope'],
  passName: string,
): string {
  return scope === 'frame' ? `${featureId}.${passName}` : `${featureId}.${scope.view}.${passName}`;
}

function resolveNamedTexture(
  name: string,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey = 'frame',
): KernelGraphTextureRef | undefined {
  const canonical = registry.resolveAliasedName(name, scopeKey);
  return (
    resolveScopedMap(handles.textures, canonical, scopeKey) ??
    resolvePipelineTarget(canonical, targets)
  );
}

function resolveNamedBufferHandle(
  name: string,
  handles: InstalledGraphHandles,
  scopeKey = 'frame',
): KernelGraphBufferHandle | undefined {
  return resolveScopedMap(handles.buffers, name, scopeKey);
}

function detectStorageWriteBindings(
  prog: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }> | undefined,
): ReadonlySet<number> {
  const out = new Set<number>();
  if (prog === undefined) return out;
  for (const layout of prog.program.bindings ?? []) {
    for (const entry of layout.entries) {
      if (entry.storageTexture !== undefined) out.add(entry.binding);
    }
  }
  const code = extractWgslText(prog.program.wgsl);
  const re = /@binding\s*\(\s*(\d+)\s*\)\s*var\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*texture_storage_/g;
  let match = re.exec(code);
  while (match !== null) {
    out.add(Number(match[1]));
    match = re.exec(code);
  }
  return out;
}

function createGraphTextureForResource(
  featureId: string,
  r: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graph-texture' }>,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<KernelGraphTextureHandle, KernelError> {
  const d = r.descriptor;
  const is3d = d.dimension === '3d';
  return builder.createTexture(`${featureId}.${r.name}`, {
    format: d.format as GPUTextureFormat,
    ...(d.size.width > 0 ? { width: d.size.width } : {}),
    ...(d.size.height > 0 ? { height: d.size.height } : {}),
    ...(d.sampleCount === 4 ? { sampleCount: 4 as const } : {}),
    ...(d.mipLevelCount !== undefined ? { mipLevelCount: d.mipLevelCount } : {}),
    ...(d.size.depthOrArrayLayers > 1 ? { arrayLayerCount: d.size.depthOrArrayLayers } : {}),
    ...(is3d ? { dimension: '3d' as const, depth: d.size.depthOrArrayLayers } : {}),
  });
}

function registerSingleTextureGraphHandle(
  featureId: string,
  scopeKey: string,
  key: string,
  r: RenderFeatureResourceDeclaration,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  textures: Map<string, KernelGraphTextureHandle>,
): Result<void, KernelError> {
  if (r.kind === 'scene-depth') {
    if (textures.has(r.name)) return ok(undefined);
    const sd = registry.sceneDepth.get(r.name);
    if (!sd) return ok(undefined);
    const rName = r.name;
    const imp = builder.importTexture(
      `feature-scene-depth.${rName}`,
      { format: 'depth32float', width: sd.width, height: sd.height },
      () => registry.sceneDepth.get(rName)?.textureId ?? sd.textureId,
    );
    if (!imp.ok) return imp;
    textures.set(rName, imp.value);
    return ok(undefined);
  }
  if (
    (r.kind !== 'graph-texture' && r.kind !== 'texture' && r.kind !== 'scene-noise') ||
    textures.has(key)
  )
    return ok(undefined);
  const owned = registry.resolveTexture(r.name, scopeKey);
  if (owned !== undefined) {
    const rName = r.name;
    const imp = builder.importTexture(
      `${featureId}.${key}`,
      { format: owned.format, width: owned.width, height: owned.height },
      () => registry.resolveTexture(rName, scopeKey)?.id ?? owned.id,
    );
    if (!imp.ok) return imp;
    textures.set(key, imp.value);
    if (owned.materialSource === true)
      targets.setExtra?.(`${FEATURE_MATERIAL_TEXTURE_PREFIX}${featureId}/${rName}`, imp.value);
    return ok(undefined);
  }
  if (r.kind === 'graph-texture') {
    const tex = createGraphTextureForResource(
      scopeKey === 'frame' ? featureId : `${featureId}.${scopeKey}`,
      r,
      builder,
    );
    if (!tex.ok) return tex;
    textures.set(key, tex.value);
  }
  return ok(undefined);
}

function registerSingleBufferGraphHandle(
  featureId: string,
  scopeKey: string,
  key: string,
  r: RenderFeatureResourceDeclaration,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  buffers: Map<string, KernelGraphBufferHandle>,
): Result<void, KernelError> {
  if ((r.kind === 'buffer' || r.kind === 'prepared-gpu-resource') && !buffers.has(key)) {
    const owned = registry.resolveBuffer(r.name, scopeKey);
    if (!owned) return ok(undefined);
    const rName = r.name;
    const imp = builder.importBuffer(
      `${featureId}.${key}`,
      () => registry.resolveBuffer(rName, scopeKey)?.id ?? owned.id,
    );
    if (!imp.ok) return imp;
    buffers.set(key, imp.value);
  } else if (r.kind === 'scene-sdf' && !buffers.has(r.name)) {
    const sdf = registry.sceneSdf.get(r.name);
    if (!sdf) return ok(undefined);
    const rName = r.name;
    const imp = builder.importBuffer(
      `${featureId}.${rName}`,
      () => registry.sceneSdf.get(rName)?.outputBuf ?? sdf.outputBuf,
    );
    if (!imp.ok) return imp;
    buffers.set(rName, imp.value);
  }
  return ok(undefined);
}

function registerWorkGraphHandles(
  featureId: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<InstalledGraphHandles, KernelError> {
  const textures = new Map<string, KernelGraphTextureHandle>();
  const buffers = new Map<string, KernelGraphBufferHandle>();
  for (const work of live.works) {
    const scopeKey = workScopeKey(work.scope);
    for (const r of work.resources) {
      const key = scopedResourceKey(scopeKey, r.name);
      const tr = registerSingleTextureGraphHandle(
        featureId,
        scopeKey,
        key,
        r,
        registry,
        builder,
        targets,
        textures,
      );
      if (!tr.ok) return tr;
      const br = registerSingleBufferGraphHandle(
        featureId,
        scopeKey,
        key,
        r,
        registry,
        builder,
        buffers,
      );
      if (!br.ok) return br;
    }
  }
  return ok({ textures, buffers });
}

function bindNamedComputeEntry(
  b: BindingSetBuilder,
  res: KernelGraphFrameResources,
  binding: number,
  resourceName: string,
  offset: number | undefined,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
): void {
  const buf = registry.resolveBuffer(resourceName, scopeKey);
  if (buf !== undefined) {
    b.bindBuffer(binding, buf.id, offset ?? 0);
    return;
  }
  const sdf = registry.sceneSdf.get(resourceName);
  if (sdf !== undefined) {
    b.bindBuffer(binding, sdf.outputBuf, offset ?? 0);
    return;
  }
  const tex = resolveNamedTexture(resourceName, registry, handles, targets, scopeKey);
  if (tex !== undefined) {
    res.bindTexture(b, binding, tex);
    return;
  }
  const smp = registry.resolveSampler(resourceName, scopeKey);
  if (smp !== undefined) {
    b.bindSampler(binding, smp.id);
  }
}

function collectComputePassAccesses(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'compute' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
): {
  readonly bindingNames: readonly string[];
  readonly bufferReads: KernelGraphBufferHandle[];
  readonly bufferWrites: KernelGraphBufferHandle[];
  readonly textureReads: KernelGraphTextureRef[];
  readonly textureWrites: KernelGraphTextureRef[];
} {
  const bindingNameSet = new Set<string>([pass.bindings]);
  const bufReadSet = new Set<KernelGraphBufferHandle>();
  const bufWriteSet = new Set<KernelGraphBufferHandle>();
  const texReadSet = new Set<KernelGraphTextureRef>();
  const texWriteSet = new Set<KernelGraphTextureRef>();

  for (const d of pass.dispatches) {
    if (d.bindings !== undefined) bindingNameSet.add(d.bindings);
    if (d.kind === 'indirect') {
      const h = resolveNamedBufferHandle(d.resource, handles, scopeKey);
      if (h !== undefined) bufReadSet.add(h);
    }
  }

  const storageTexBindings = detectStorageWriteBindings(
    resolveScopedMap(live.computePrograms, pass.program, scopeKey),
  );
  for (const bName of bindingNameSet) {
    const decl = resolveScopedMap(live.computeBindings, bName, scopeKey);
    if (decl === undefined) continue;
    for (const entry of decl.entries) {
      const bufHandle = resolveNamedBufferHandle(entry.resource, handles, scopeKey);
      if (bufHandle !== undefined) {
        bufReadSet.add(bufHandle);
        bufWriteSet.add(bufHandle);
        continue;
      }
      const texHandle = resolveNamedTexture(entry.resource, registry, handles, targets, scopeKey);
      if (texHandle !== undefined) {
        if (storageTexBindings.has(entry.binding)) texWriteSet.add(texHandle);
        else texReadSet.add(texHandle);
      }
    }
  }

  return {
    bindingNames: [...bindingNameSet],
    bufferReads: [...bufReadSet],
    bufferWrites: [...bufWriteSet],
    textureReads: [...texReadSet],
    textureWrites: [...texWriteSet],
  };
}

function encodeComputeDispatches(
  passEncoder: KernelGraphComputeEncoder,
  passDecl: Extract<RenderFeaturePassDeclaration, { readonly kind: 'compute' }>,
  registry: FeatureBridgeResourceRegistry,
  builtBindings: ReadonlyMap<string, BindingSetId>,
  scopeKey: string,
): void {
  for (const d of passDecl.dispatches) {
    const shaderId = registry.resolveComputeShader(passDecl.program, d.entryPoint, scopeKey);
    if (shaderId === undefined) continue;
    const bgId = builtBindings.get(d.bindings ?? passDecl.bindings) ?? (0 as BindingSetId);
    if (d.kind === 'direct') {
      const x = d.workgroups[0];
      const y = d.workgroups[1] ?? 1;
      const z = d.workgroups[2] ?? 1;
      if (x > 0 && y > 0 && z > 0) {
        passEncoder.dispatch(shaderId, bgId, 0, 0, x, y, z);
      }
    } else {
      const indBuf = registry.resolveBuffer(d.resource, scopeKey);
      if (indBuf !== undefined) {
        passEncoder.dispatchIndirect(shaderId, bgId, indBuf.id, d.offset);
      }
    }
  }
}

function installComputePass(
  featureId: string,
  workScope: RenderFeatureWork['scope'],
  passKey: string,
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'compute' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: BridgePipelineTargets,
): Result<void, KernelError> {
  const scopeKey = workScopeKey(workScope);
  const accesses = collectComputePassAccesses(pass, live, registry, handles, targets, scopeKey);
  const builtBindings = new Map<string, BindingSetId>();

  return builder.addComputePass(graphPassNameForScope(featureId, workScope, pass.name), {
    ...(accesses.bufferReads.length > 0 ? { bufferReads: accesses.bufferReads } : {}),
    ...(accesses.bufferWrites.length > 0 ? { bufferWrites: accesses.bufferWrites } : {}),
    ...(accesses.textureReads.length > 0 ? { textureReads: accesses.textureReads } : {}),
    ...(accesses.textureWrites.length > 0 ? { textureWrites: accesses.textureWrites } : {}),
    when: () => {
      if (!isPassScopeActive(live, workScope)) return false;
      const cur = live.passesByKey.get(passKey);
      return cur !== undefined && cur.kind === 'compute' && cur.enabled !== false;
    },
    prepare(_frame, res) {
      builtBindings.clear();
      const cur = live.passesByKey.get(passKey);
      if (cur === undefined || cur.kind !== 'compute') return;
      const names = new Set<string>([cur.bindings]);
      for (const d of cur.dispatches) {
        if (d.bindings !== undefined) names.add(d.bindings);
      }
      for (const bName of names) {
        const decl = resolveScopedMap(live.computeBindings, bName, scopeKey);
        if (decl === undefined) continue;
        const b = res.beginBindingSet();
        for (const entry of decl.entries) {
          bindNamedComputeEntry(
            b,
            res,
            entry.binding,
            entry.resource,
            entry.offset,
            registry,
            handles,
            targets,
            scopeKey,
          );
        }
        builtBindings.set(bName, b.finish());
      }
    },
    encode(passEncoder) {
      const cur = live.passesByKey.get(passKey);
      if (cur === undefined || cur.kind !== 'compute' || cur.enabled === false) return;
      encodeComputeDispatches(passEncoder, cur, registry, builtBindings, scopeKey);
    },
  });
}

function installCopyPass(
  featureId: string,
  workScope: RenderFeatureWork['scope'],
  passKey: string,
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'copy' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  const scopeKey = workScopeKey(workScope);
  const baseName = graphPassNameForScope(featureId, workScope, pass.name);
  for (let i = 0; i < pass.copies.length; i += 1) {
    const copy = pass.copies[i];
    if (copy === undefined) continue;
    const src = resolveNamedBufferHandle(copy.source, handles, scopeKey);
    const dst = resolveNamedBufferHandle(copy.destination, handles, scopeKey);
    if (src === undefined || dst === undefined) continue;
    const copyIndex = i;
    const res = builder.addCopyBufferPass(`${baseName}.copy.${i}`, {
      source: src,
      sourceOffset: copy.sourceOffset ?? 0,
      destination: dst,
      destinationOffset: copy.destinationOffset ?? 0,
      byteLength: copy.size,
      when: () => {
        if (!isPassScopeActive(live, workScope)) return false;
        const cur = live.passesByKey.get(passKey);
        if (cur === undefined || cur.kind !== 'copy' || cur.enabled === false) return false;
        return cur.copies[copyIndex]?.enabled !== false;
      },
    });
    if (!res.ok) return res;
  }

  for (const rb of pass.textureReadbacks ?? []) {
    const targetHandle = resolveNamedTexture(rb.target, registry, handles, targets, scopeKey);
    if (targetHandle === undefined) continue;
    const ticketId = allocateBridgeReadbackTicket();
    live.textureReadbacks.push({ name: rb.name, target: rb.target, ticketId });
    const rbRes = builder.addReadbackPass(`${baseName}.readback.${rb.name}`, {
      source: targetHandle,
      ticketId,
      when: () => {
        if (!isPassScopeActive(live, workScope)) return false;
        const cur = live.passesByKey.get(passKey);
        return cur !== undefined && cur.kind === 'copy' && cur.enabled !== false;
      },
    });
    if (!rbRes.ok) return rbRes;
  }
  return ok(undefined);
}

interface BuiltGraphicsBinding {
  readonly group: number;
  readonly setId: BindingSetId;
}

function bindGraphicsEntryValue(
  b: BindingSetBuilder,
  res: KernelGraphFrameResources,
  frame: KernelStandardPipelineFrame,
  slot: number,
  val: unknown,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
): boolean {
  if (ArrayBuffer.isView(val)) {
    if (val.byteLength === 0) return false;
    const u = res.writeUniform(toUint8View(val));
    b.bindUniformSlice(slot, u.offset, u.length);
    return true;
  }
  if (typeof val === 'string') {
    const buf = registry.resolveBuffer(val, scopeKey);
    if (buf !== undefined) {
      b.bindBuffer(slot, buf.id, 0);
      return true;
    }
    const tex = resolveNamedTexture(val, registry, handles, targets, scopeKey);
    if (tex !== undefined) {
      res.bindTexture(b, slot, tex);
      return true;
    }
    const smp = registry.resolveSampler(val, scopeKey);
    if (smp !== undefined) {
      b.bindSampler(slot, smp.id);
      return true;
    }
    if (val === 'post-sampler' || val === 'linear-sampler') {
      b.bindSampler(slot, frame.postSampler);
      return true;
    }
  }
  return false;
}

function bindExplicitGraphicsEntries(
  b: BindingSetBuilder,
  res: KernelGraphFrameResources,
  entries: readonly unknown[],
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
): void {
  for (const raw of entries) {
    const entry = raw as {
      readonly binding?: number;
      readonly resource?: string;
      readonly uniform?: ArrayBufferView;
      readonly offset?: number;
    };
    if (typeof entry.binding !== 'number') continue;
    if (entry.uniform !== undefined && entry.uniform.byteLength > 0) {
      const u = res.writeUniform(toUint8View(entry.uniform));
      b.bindUniformSlice(entry.binding, u.offset, u.length);
    } else if (typeof entry.resource === 'string') {
      bindNamedComputeEntry(
        b,
        res,
        entry.binding,
        entry.resource,
        entry.offset,
        registry,
        handles,
        targets,
        scopeKey,
      );
    }
  }
}

function bindGraphicsBufferList(
  b: BindingSetBuilder,
  list: readonly unknown[],
  registry: FeatureBridgeResourceRegistry,
  scopeKey: string,
): void {
  for (const raw of list) {
    const bb = raw as { readonly binding?: number; readonly resource?: string };
    if (typeof bb.binding !== 'number' || typeof bb.resource !== 'string') continue;
    const buf = registry.resolveBuffer(bb.resource, scopeKey);
    if (buf !== undefined) b.bindBuffer(bb.binding, buf.id, 0);
  }
}

function resolveSlotFromKey(
  key: string,
  fallback: number,
): { readonly slot: number; readonly explicit: boolean } {
  const explicitSlot = Number(key);
  if (Number.isInteger(explicitSlot) && explicitSlot >= 0) {
    return { slot: explicitSlot, explicit: true };
  }
  return { slot: fallback, explicit: false };
}

const FEATURE_VIEW_UBO_FLOATS = 352; // 1408 bytes matching common.wgsl struct View

function resolveTranslucentFogSlot(
  prog:
    | Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>
    | undefined,
): number {
  const blendColor = prog?.program.renderState?.blend?.color;
  if (blendColor === undefined) return 0;
  if (blendColor.srcFactor === 'one' && blendColor.dstFactor === 'one') return 3; // additive
  if (blendColor.srcFactor === 'one' && blendColor.dstFactor === 'one-minus-src-alpha') return 2; // premultiplied
  return 1; // straight alpha
}

function resolveFeaturePointShadowTileDim(frame: KernelStandardPipelineFrame): number {
  const dim = frame.pointShadowTileDim ?? frame.shadowTileDim;
  return Math.max(1, dim || 256);
}

function writeSingleClusterLight(
  l: NonNullable<KernelStandardPipelineFrame['lights']>[number],
  lightIdx: number,
  base: number,
  lightF32: Float32Array,
  lightU32: Uint32Array,
  pointLayerByLightIdx: ReadonlyMap<number, number>,
  spotTileByLightIdx: ReadonlyMap<number, number>,
  floatBits: (v: number) => number,
): void {
  const pos = l.position ?? [0, 0, 0];
  const r = Number(l.range);
  const invRangeSq = Number.isFinite(r) && r > 0 && r < 1e7 ? 1 / (r * r) : 0;
  lightF32[base] = Number(pos[0]);
  lightF32[base + 1] = Number(pos[1]);
  lightF32[base + 2] = Number(pos[2]);
  lightF32[base + 3] = invRangeSq;
  lightF32[base + 4] = Number(l.color[0]) * l.intensity;
  lightF32[base + 5] = Number(l.color[1]) * l.intensity;
  lightF32[base + 6] = Number(l.color[2]) * l.intensity;
  const decay = l.decay ?? 2;
  const ch = (l.lightingChannels ?? 0xffff_ffff) >>> 0;
  if (l.kind === 'point') {
    lightF32[base + 7] = decay;
    lightU32[base + 16] = 0;
    lightU32[base + 17] = (pointLayerByLightIdx.get(lightIdx) ?? -1) >>> 0;
    lightU32[base + 20] = ch;
  } else {
    const outerCos = l.outerConeCos ?? 0.5;
    const dir = l.direction ?? [0, -1, 0];
    const [dx, dy, dz] = [Number(dir[0]), Number(dir[1]), Number(dir[2])];
    const dl = Math.hypot(dx, dy, dz) || 1;
    lightF32[base + 7] = l.innerConeCos ?? Math.min(1, outerCos + (1 - outerCos) * 0.35);
    lightF32[base + 8] = dx / dl;
    lightF32[base + 9] = dy / dl;
    lightF32[base + 10] = dz / dl;
    lightF32[base + 11] = outerCos;
    lightF32[base + 12] = l.shadowBias ?? 0.0015;
    lightF32[base + 13] = l.shadowNormalBias ?? 0.05;
    lightF32[base + 14] = l.shadowIntensity ?? 1.0;
    lightU32[base + 16] = 1 | (3 << 8);
    lightU32[base + 17] = (spotTileByLightIdx.get(lightIdx) ?? -1) >>> 0;
    lightU32[base + 20] = ch;
    lightU32[base + 21] = floatBits(decay);
  }
  if (l.sourceHalfAxis) {
    lightF32[base + 24] = Number(l.sourceHalfAxis[0]);
    lightF32[base + 25] = Number(l.sourceHalfAxis[1]);
    lightF32[base + 26] = Number(l.sourceHalfAxis[2]);
  }
  lightF32[base + 27] = l.sourceRadius ?? 0;
}

function buildFeatureShadowParamsBytes(frame: KernelStandardPipelineFrame): Uint8Array {
  const pointShadows = frame.pointShadows ?? [];
  const frameLights = frame.lights ?? [];
  const shadowParamsF32 = new Float32Array(64);
  const tileDim = resolveFeaturePointShadowTileDim(frame);
  for (let p = 0; p < pointShadows.length && p < 4; p += 1) {
    const ps = pointShadows[p];
    if (!ps) continue;
    const l = frameLights[ps.lightIndex];
    const rawBias = l?.shadowBias ?? 0.08;
    const rawNormalBias = l?.shadowNormalBias ?? 0.6;
    const isConst = l?.shadowBiasMode === 'constant';
    const [base, ctrlBase, posBase] = [p * 4, (4 + p) * 4, (12 + p) * 4];
    shadowParamsF32[base] = ps.near;
    shadowParamsF32[base + 1] = ps.far;
    shadowParamsF32[base + 2] = rawBias;
    shadowParamsF32[base + 3] = isConst ? rawNormalBias : rawNormalBias * (2 / tileDim);
    shadowParamsF32[ctrlBase] = 3.0;
    shadowParamsF32[ctrlBase + 1] = isConst ? 1.0 : 0.0;
    shadowParamsF32[ctrlBase + 2] = l?.shadowIntensity ?? 1.0;
    shadowParamsF32[posBase] = Number(ps.position[0]);
    shadowParamsF32[posBase + 1] = Number(ps.position[1]);
    shadowParamsF32[posBase + 2] = Number(ps.position[2]);
  }
  for (let t = 0; t < 4; t += 1) {
    const spotCtrlBase = (8 + t) * 4;
    shadowParamsF32[spotCtrlBase] = 3.0;
    shadowParamsF32[spotCtrlBase + 2] = 6.0;
    shadowParamsF32[spotCtrlBase + 3] = 1.0;
  }
  return new Uint8Array(shadowParamsF32.buffer);
}

function packFeatureClusterAndShadowParams(
  frame: KernelStandardPipelineFrame,
  registry: FeatureBridgeResourceRegistry,
): { readonly clusterUniformBytes: Uint8Array; readonly shadowParamsBytes: Uint8Array } {
  const pointLayerByLightIdx = new Map<number, number>();
  for (const [p, ps] of (frame.pointShadows ?? []).slice(0, 4).entries())
    pointLayerByLightIdx.set(ps.lightIndex, p);
  const spotTileByLightIdx = new Map<number, number>();
  for (const [t, ss] of (frame.spotShadowSlots ?? []).slice(0, 4).entries())
    spotTileByLightIdx.set(ss.lightIndex, t);
  const frameLights = frame.lights ?? [];
  const slots: number[] = [];
  for (let i = 0; i < frameLights.length && slots.length < 1024; i += 1) {
    const l = frameLights[i];
    if (l && l.intensity > 0 && (l.kind === 'point' || l.kind === 'spot')) slots.push(i);
  }
  const count = slots.length;
  const lightF32 = new Float32Array(Math.max(1, count) * 28);
  const lightU32 = new Uint32Array(lightF32.buffer);
  const f32Bit = new Float32Array(1);
  const u32Bit = new Uint32Array(f32Bit.buffer);
  const floatBits = (v: number): number => {
    f32Bit[0] = v;
    return Number(u32Bit[0]);
  };
  for (let s = 0; s < count; s += 1) {
    const lightIdx = slots[s];
    const light = lightIdx !== undefined ? frameLights[lightIdx] : undefined;
    if (lightIdx === undefined || !light) continue;
    writeSingleClusterLight(
      light,
      lightIdx,
      s * 28,
      lightF32,
      lightU32,
      pointLayerByLightIdx,
      spotTileByLightIdx,
      floatBits,
    );
  }
  const gridU32 = new Uint32Array([0, count, 0, 0]);
  const indexU32 = new Uint32Array(Math.max(4, count));
  for (let s = 0; s < count; s += 1) indexU32[s] = s;
  registry.writeClusterBuffers(
    new Uint8Array(lightF32.buffer),
    new Uint8Array(gridU32.buffer),
    new Uint8Array(indexU32.buffer),
  );
  const clusterU32 = new Uint32Array(24);
  const clusterF32 = new Float32Array(clusterU32.buffer);
  const near = Math.max(1e-4, frame.camera.near ?? 0.1);
  const far = Math.max(near + 1e-3, frame.camera.far ?? 1000);
  [clusterU32[0], clusterU32[1], clusterU32[2], clusterU32[3], clusterU32[20], clusterU32[21]] = [
    1,
    1,
    1,
    count,
    2,
    1,
  ];
  [clusterF32[4], clusterF32[5], clusterF32[6]] = [near, far, Math.log(far / near)];
  return {
    clusterUniformBytes: new Uint8Array(clusterU32.buffer),
    shadowParamsBytes: buildFeatureShadowParamsBytes(frame),
  };
}
function copyMat4IfValid(dst: Float32Array, offset: number, src: Float32Array | undefined): void {
  if (src !== undefined && src.length >= 16) dst.set(src.subarray(0, 16), offset);
}

function writeFeatureViewDirectionalShadows(
  f32: Float32Array,
  frame: KernelStandardPipelineFrame,
): void {
  const dirShadowLight = (frame.lights ?? []).find(
    (l) => l.kind === 'directional' && l.castShadow === true && l.intensity > 0,
  );
  const dirCascadeCount = Math.min(4, frame.dirCascadeCount ?? 0);
  const hasCsmTex =
    frame.csmShadowTextureId !== undefined || frame.cachedShadowTextureId !== undefined;
  if (!frame.hasShadowLight || dirCascadeCount <= 0 || !hasCsmTex || dirShadowLight === undefined) {
    return;
  }
  copyMat4IfValid(f32, 28, frame.csmShadowVps?.[0] ?? frame.cascadeVps[0]);
  copyMat4IfValid(f32, 60, frame.csmShadowVps?.[1] ?? frame.cascadeVps[1]);
  copyMat4IfValid(f32, 76, frame.csmShadowVps?.[2] ?? frame.cascadeVps[2]);
  copyMat4IfValid(f32, 92, frame.csmShadowVps?.[3] ?? frame.cascadeVps[3]);
  f32[108] = dirShadowLight.shadowDistance ?? 50;
  f32[111] = 1.0;
  f32[124] = dirCascadeCount;
  f32[125] = 0.0;
  f32[126] = dirShadowLight.shadowBias ?? 0.0015;
  f32[127] = dirShadowLight.shadowNormalBias ?? 0.02;
  f32[128] = 2.0;
  f32[131] = 1.0;
}

function writeFeatureViewSpotShadows(f32: Float32Array, frame: KernelStandardPipelineFrame): void {
  const spotSlots = frame.spotShadowSlots ?? [];
  for (let t = 0; t < spotSlots.length && t < 4; t += 1) {
    const ss = spotSlots[t];
    const vp =
      frame.spotShadowVps?.[t] ?? (ss === undefined ? undefined : frame.cascadeVps[ss.slot]);
    copyMat4IfValid(f32, 132 + t * 16, vp);
  }
}

function writeFeatureViewDirectionalLight(
  f32: Float32Array,
  u32: Uint32Array,
  frame: KernelStandardPipelineFrame,
  lighting: LiveFeatureLightingState | undefined,
): void {
  const dir = lighting?.directional;
  if (dir !== undefined) {
    f32[16] = dir.direction[0];
    f32[17] = dir.direction[1];
    f32[18] = dir.direction[2];
    u32[19] = dir.lightingChannels >>> 0;
    f32[20] = dir.color[0] * dir.intensity;
    f32[21] = dir.color[1] * dir.intensity;
    f32[22] = dir.color[2] * dir.intensity;
  } else {
    const fDir = frame.fallbackLightDir;
    const fCol = frame.fallbackLightColorIntensity;
    const dx = fDir[0] ?? 0;
    const dy = fDir[1] ?? -1;
    const dz = fDir[2] ?? 0;
    const len = Math.hypot(dx, dy, dz) || 1;
    const inten = fCol[3] ?? 0;
    f32[16] = dx / len;
    f32[17] = dy / len;
    f32[18] = dz / len;
    u32[19] = 0xffff_ffff;
    f32[20] = (fCol[0] ?? 1) * inten;
    f32[21] = (fCol[1] ?? 1) * inten;
    f32[22] = (fCol[2] ?? 1) * inten;
  }
}

function buildFeatureViewUboBytes(
  frame: KernelStandardPipelineFrame,
  translucentSlot: number,
  fog: LiveFeatureFogState | undefined,
  lighting?: LiveFeatureLightingState | undefined,
): Uint8Array {
  const f32 = new Float32Array(FEATURE_VIEW_UBO_FLOATS);
  const u32 = new Uint32Array(f32.buffer);
  // `frame.camera.viewProj` is already native Reverse-Z (near -> 1.0, far -> 0.0).
  const vp = frame.camera.viewProj;
  const invVp = kernelMat4Invert(vp, new Float32Array(16));
  f32.set(vp, 0);
  writeFeatureViewDirectionalLight(f32, u32, frame, lighting);
  f32[23] = frame.width;
  f32[24] = frame.camera.position[0];
  f32[25] = frame.camera.position[1];
  f32[26] = frame.camera.position[2];
  f32[27] = frame.height;
  f32.set(invVp, 44);
  writeFeatureViewDirectionalShadows(f32, frame);
  writeFeatureViewSpotShadows(f32, frame);
  f32[228] = frame.camera.near ?? 0.1;
  const depthFar = projectionFar(frame.camera) ?? 1000;
  f32[229] = Number.isFinite(depthFar) ? depthFar : 0;
  f32[230] = frame.camera.viewProj[15] === 1 ? 1 : 0;
  if (fog !== undefined && fog.density > 0 && fog.maxOpacity > 0) {
    f32[284] = fog.color[0];
    f32[285] = fog.color[1];
    f32[286] = fog.color[2];
    f32[287] = fog.density;
    f32[288] = fog.heightFalloff;
    f32[289] = fog.maxOpacity;
  }
  f32[290] = translucentSlot;
  f32[291] = frame.elapsedSeconds ?? 0;
  f32[320] = 1;
  f32[321] = 0; // per-pixel translucent_fog_transmission path in fog.wgsl
  const preExp = frame.preExposure;
  f32[327] = preExp !== undefined && Number.isFinite(preExp) && preExp > 0 ? preExp : 1;
  // groundSolar @ bytes 1376..1392 (floats 344..347): unit solar transmittance when atmosphere is inactive.
  f32[344] = 1;
  f32[345] = 1;
  f32[346] = 1;
  f32[347] = 1;
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

const SHADOW_CASTER_FALLBACK_BYTES = new Uint8Array(80);

function resolveGroup0DepthArrayTex(
  varName: string,
  frame: KernelStandardPipelineFrame,
  fallbackTex: TextureId,
): TextureId {
  if (!frame.hasShadowLight) return fallbackTex;
  if (
    matchesWgslVar(varName, 'shadowMap') &&
    (frame.dirCascadeCount ?? 0) > 0 &&
    frame.csmShadowTextureId !== undefined
  ) {
    return frame.csmShadowTextureId;
  }
  if (
    matchesWgslVar(varName, 'spotShadowMap') &&
    (frame.spotShadowSlots?.length ?? 0) > 0 &&
    frame.spotShadowTextureId !== undefined
  ) {
    return frame.spotShadowTextureId;
  }
  return fallbackTex;
}

function resolveGroup0DepthCubeArrayTex(
  varName: string,
  frame: KernelStandardPipelineFrame,
  fallbackTex: TextureId,
): TextureId {
  if (
    frame.hasShadowLight &&
    matchesWgslVar(varName, 'shadowAtlas') &&
    (frame.pointShadows?.length ?? 0) > 0 &&
    frame.pointShadowTextureId !== undefined
  ) {
    return frame.pointShadowTextureId;
  }
  return fallbackTex;
}

function bindAtmosphereGroup0Entry(
  b: BindingSetBuilder,
  entry: CompiledGraphicsProgram['group0Bindings'][number],
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  fb: NonNullable<ReturnType<FeatureBridgeResourceRegistry['ensureViewAtmosphereFallbacks']>>,
  clusterPack:
    | { readonly clusterUniformBytes: Uint8Array; readonly shadowParamsBytes: Uint8Array }
    | undefined,
): void {
  if (entry.kind === 'depth-2d-array') {
    b.bindTextureView(
      entry.binding,
      resolveGroup0DepthArrayTex(entry.varName, frame, fb.depthArrayTex),
      { dimension: '2d-array' },
    );
  } else if (entry.kind === 'depth-cube-array') {
    b.bindTextureView(
      entry.binding,
      resolveGroup0DepthCubeArrayTex(entry.varName, frame, fb.depthCubeArrayTex),
      { dimension: 'cube-array' },
    );
  } else if (entry.kind === 'comparison-sampler') {
    b.bindSampler(
      entry.binding,
      matchesWgslVar(entry.varName, 'shadowSampler') ? fb.reverseZCompSampler : fb.compSampler,
    );
  } else if (entry.kind === 'sampler') {
    b.bindSampler(entry.binding, frame.postSampler);
  } else if (entry.kind === 'texture-3d') {
    b.bindTexture(entry.binding, fb.float3dTex);
  } else if (entry.kind === 'texture-2d-array') {
    b.bindTextureView(entry.binding, fb.white2dArrayTex, { dimension: '2d-array' });
  } else if (entry.kind === 'texture-2d' || entry.kind === 'depth-2d') {
    b.bindTexture(entry.binding, fb.float2dTex);
  } else if (entry.kind === 'storage') {
    const buf = matchesWgslVar(entry.varName, 'light_data')
      ? fb.clusterLightBuf
      : matchesWgslVar(entry.varName, 'cluster_grid')
        ? fb.clusterGridBuf
        : matchesWgslVar(entry.varName, 'light_index_list')
          ? fb.clusterIndexBuf
          : fb.storageBuf;
    b.bindBuffer(entry.binding, buf, 0);
  } else if (entry.kind === 'uniform') {
    const bytes =
      clusterPack && matchesWgslVar(entry.varName, 'shadowParams')
        ? clusterPack.shadowParamsBytes
        : clusterPack && matchesWgslVar(entry.varName, 'cluster_uniform')
          ? clusterPack.clusterUniformBytes
          : SHADOW_CASTER_FALLBACK_BYTES;
    const slice = res.writeUniform(bytes);
    b.bindUniformSlice(entry.binding, slice.offset, slice.length);
  }
}

function bindViewGroup0Resources(
  b: BindingSetBuilder,
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  values: Readonly<Record<string, unknown>>,
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
  sampledDepthOverride?: KernelGraphTextureRef,
): void {
  const progDecl = resolveScopedMap(live.graphicsPrograms, decl.program, scopeKey);
  const compiledProg = registry.resolveGraphicsProgram(decl.program, scopeKey);
  const wantsSceneDepth = compiledProg
    ? compiledProg.usesSceneDepthBinding
    : typeof values.sceneDepthBinding === 'number' || decl.logicalTargets?.sceneDepth !== undefined;
  const depthSlot =
    typeof values.sceneDepthBinding === 'number'
      ? values.sceneDepthBinding
      : (compiledProg?.sceneDepthSlot ?? 1);
  const wantsViewUniform = compiledProg
    ? compiledProg.usesViewUniform
    : !wantsSceneDepth || depthSlot !== 0;
  if (wantsViewUniform) {
    const slice = res.writeUniform(
      buildFeatureViewUboBytes(frame, resolveTranslucentFogSlot(progDecl), live.fog, live.lighting),
    );
    b.bindUniformSlice(0, slice.offset, slice.length);
  }
  if (wantsSceneDepth) {
    const depthTex =
      sampledDepthOverride ??
      resolveNamedTexture(decl.logicalTargets?.sceneDepth ?? 'depth', registry, handles, targets);
    if (depthTex !== undefined) res.bindTexture(b, depthSlot, depthTex);
  }
  if (compiledProg?.usesShadowCasterUniform === true) {
    const sc = res.writeUniform(SHADOW_CASTER_FALLBACK_BYTES);
    b.bindUniformSlice(7, sc.offset, sc.length);
  }
  if (compiledProg?.usesAtmosphereBindings === true) {
    bindViewAtmosphereGroup0List(
      b,
      compiledProg,
      wantsSceneDepth ? depthSlot : -1,
      frame,
      res,
      registry,
    );
  }
}

function bindViewAtmosphereGroup0List(
  b: BindingSetBuilder,
  compiledProg: CompiledGraphicsProgram,
  skipDepthSlot: number,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
): void {
  const fb = registry.ensureViewAtmosphereFallbacks();
  if (!fb) return;
  const hasCluster = compiledProg.group0Bindings.some(
    (e) =>
      matchesWgslVar(e.varName, 'cluster_uniform') ||
      matchesWgslVar(e.varName, 'light_data') ||
      matchesWgslVar(e.varName, 'shadowParams'),
  );
  const clusterPack = hasCluster ? packFeatureClusterAndShadowParams(frame, registry) : undefined;
  for (const entry of compiledProg.group0Bindings) {
    if (entry.binding === 0 || entry.binding === 7 || entry.binding === skipDepthSlot) continue;
    bindAtmosphereGroup0Entry(b, entry, frame, res, fb, clusterPack);
  }
}
function alignUp(offset: number, align: number): number {
  return (offset + align - 1) & ~(align - 1);
}

const SCHEMA_FIELD_SPECS: Readonly<
  Record<
    string,
    {
      readonly kind: 'f32' | 'u32' | 'i32' | 'vec2' | 'vec3' | 'vec4';
      readonly align: number;
      readonly size: number;
    }
  >
> = {
  f32: { kind: 'f32', align: 4, size: 4 },
  float: { kind: 'f32', align: 4, size: 4 },
  u32: { kind: 'u32', align: 4, size: 4 },
  uint: { kind: 'u32', align: 4, size: 4 },
  i32: { kind: 'i32', align: 4, size: 4 },
  int: { kind: 'i32', align: 4, size: 4 },
  vec2: { kind: 'vec2', align: 8, size: 8 },
  'vec2<f32>': { kind: 'vec2', align: 8, size: 8 },
  vec3: { kind: 'vec3', align: 16, size: 12 },
  'vec3<f32>': { kind: 'vec3', align: 16, size: 12 },
  vec4: { kind: 'vec4', align: 16, size: 16 },
  'vec4<f32>': { kind: 'vec4', align: 16, size: 16 },
  color: { kind: 'vec4', align: 16, size: 16 },
};

function writeSchemaFieldValue(
  view: DataView,
  kind: 'f32' | 'u32' | 'i32' | 'vec2' | 'vec3' | 'vec4',
  offset: number,
  raw: unknown,
): void {
  if (kind === 'f32') {
    view.setFloat32(offset, typeof raw === 'number' ? raw : 0, true);
    return;
  }
  if (kind === 'u32') {
    view.setUint32(offset, typeof raw === 'number' ? raw >>> 0 : 0, true);
    return;
  }
  if (kind === 'i32') {
    view.setInt32(offset, typeof raw === 'number' ? raw | 0 : 0, true);
    return;
  }
  if (raw && typeof raw === 'object' && 'length' in raw) {
    const arr = raw as ArrayLike<number>;
    const n = kind === 'vec2' ? 2 : kind === 'vec3' ? 3 : 4;
    for (let i = 0; i < n; i += 1)
      view.setFloat32(offset + i * 4, Number(arr[i] ?? (i === 3 ? 1 : 0)), true);
  }
}

function packSchemaMaterialUboBytes(
  schema: readonly { readonly name: string; readonly type: string }[],
  rawValues: Readonly<Record<string, unknown>>,
): Uint8Array | undefined {
  const fields: {
    readonly name: string;
    readonly kind: 'f32' | 'u32' | 'i32' | 'vec2' | 'vec3' | 'vec4';
    readonly offset: number;
  }[] = [];
  let cursor = 0;
  for (const entry of schema) {
    const spec = SCHEMA_FIELD_SPECS[entry.type];
    if (!spec) continue;
    cursor = alignUp(cursor, spec.align);
    fields.push({ name: entry.name, kind: spec.kind, offset: cursor });
    cursor += spec.size;
  }
  const texCoordOffsets: number[] = [];
  for (const entry of schema) {
    if (entry.type === 'texture' || entry.type === 'texture2d') {
      cursor = alignUp(cursor, 16);
      texCoordOffsets.push(cursor);
      cursor += 48;
    }
  }
  if (fields.length === 0 && texCoordOffsets.length === 0) return undefined;
  const bytes = new Uint8Array(Math.max(16, alignUp(cursor, 16)));
  const view = new DataView(bytes.buffer);
  for (const f of fields) writeSchemaFieldValue(view, f.kind, f.offset, rawValues[f.name]);
  for (const offset of texCoordOffsets) {
    view.setFloat32(offset, 1, true);
    view.setFloat32(offset + 4, 1, true);
    view.setFloat32(offset + 32, 1, true);
  }
  return bytes;
}

function srgbScalarToLinear(c: number): number {
  if (!Number.isFinite(c)) return 0;
  const clamped = Math.max(0, c);
  return clamped <= 0.04045 ? clamped / 12.92 : ((clamped + 0.055) / 1.055) ** 2.4;
}

function readMatNum(
  raw: Readonly<Record<string, unknown>> | undefined,
  key: string,
  fallback: number,
): number {
  const v = raw?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function readMatVec(
  raw: Readonly<Record<string, unknown>> | undefined,
  key: string,
  fallback: readonly number[],
): readonly number[] {
  const v = raw?.[key];
  return Array.isArray(v) ? (v as readonly number[]) : fallback;
}

function packStandardSurfaceMaterialUboBytes(
  mat: LiveFeatureMaterialValues | undefined,
): Uint8Array {
  const f32 = new Float32Array(136);
  const u32 = new Uint32Array(f32.buffer);
  const raw = mat?.rawValues;
  const bc = mat?.baseColor ?? readMatVec(raw, 'baseColor', [1, 1, 1, 1]);
  [f32[0], f32[1], f32[2], f32[3]] = [
    srgbScalarToLinear(Number(bc[0] ?? 1)),
    srgbScalarToLinear(Number(bc[1] ?? 1)),
    srgbScalarToLinear(Number(bc[2] ?? 1)),
    Number(bc[3] ?? 1),
  ];
  [f32[4], f32[5], f32[6], f32[7], f32[8], f32[9]] = [
    mat?.metallic ?? readMatNum(raw, 'metallic', 0),
    mat?.roughness ?? readMatNum(raw, 'roughness', 0.5),
    readMatNum(raw, 'metallicChannel', 2),
    readMatNum(raw, 'roughnessChannel', 1),
    readMatNum(raw, 'aoChannel', 0),
    readMatNum(raw, 'extraChannel', 0),
  ];
  const em = mat?.emissive ?? readMatVec(raw, 'emissive', [0, 0, 0]);
  [f32[12], f32[13], f32[14], f32[15]] = [
    srgbScalarToLinear(Number(em[0] ?? 0)),
    srgbScalarToLinear(Number(em[1] ?? 0)),
    srgbScalarToLinear(Number(em[2] ?? 0)),
    mat?.emissiveIntensity ?? readMatNum(raw, 'emissiveIntensity', 1),
  ];
  [f32[16], f32[17], f32[18], f32[19]] = [
    readMatNum(raw, 'occlusionStrength', 1),
    readMatNum(raw, 'alphaCutoff', 0),
    readMatNum(raw, 'clearcoat', 0),
    readMatNum(raw, 'clearcoatRoughness', 0),
  ];
  const specTint = readMatVec(raw, 'specularTint', [1, 1, 1]);
  [f32[20], f32[21], f32[22]] = [Number(specTint[0]), Number(specTint[1]), Number(specTint[2])];
  const nScale = readMatVec(raw, 'normalScale', [1, 1]);
  [f32[24], f32[25], f32[26], f32[27], f32[28], f32[29]] = [
    Number(nScale[0]),
    Number(nScale[1]),
    readMatNum(raw, 'transmission', 0),
    readMatNum(raw, 'ior', 1.5),
    readMatNum(raw, 'thickness', 0),
    Math.max(0, readMatNum(raw, 'dispersion', 0)),
  ];
  const atten = readMatVec(raw, 'attenuationColor', [1, 1, 1]);
  [f32[32], f32[33], f32[34], f32[35]] = [
    Number(atten[0]),
    Number(atten[1]),
    Number(atten[2]),
    readMatNum(raw, 'attenuationDistance', 1e6),
  ];
  for (let i = 0; i < 8; i++) {
    const base = 36 + i * 12;
    [f32[base], f32[base + 1], f32[base + 8]] = [1, 1, 1];
  }
  u32[132] = readMatNum(raw, 'directMultiscatteringLut', 0) > 0 ? 1 : 0;
  return new Uint8Array(f32.buffer);
}
function packFeatureMaterialUboBytes(
  mat: LiveFeatureMaterialValues | undefined,
  usesStandardMaterialStruct = false,
): Uint8Array {
  if (usesStandardMaterialStruct) {
    return packStandardSurfaceMaterialUboBytes(mat);
  }
  if (mat?.paramSchema !== undefined && mat.rawValues !== undefined) {
    const packed = packSchemaMaterialUboBytes(mat.paramSchema, mat.rawValues);
    if (packed !== undefined) return packed;
  }
  const f32 = new Float32Array(256);
  const bc = mat?.baseColor;
  f32[0] = bc?.[0] ?? 1;
  f32[1] = bc?.[1] ?? 1;
  f32[2] = bc?.[2] ?? 1;
  f32[3] = bc?.[3] ?? 1;
  f32[4] = mat?.metallic ?? 0;
  f32[5] = mat?.roughness ?? 0.5;
  const em = mat?.emissive;
  f32[10] = em?.[0] ?? 0;
  f32[11] = em?.[1] ?? 0;
  f32[12] = em?.[2] ?? 0;
  f32[13] = mat?.emissiveIntensity ?? 1;
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function packFeatureSkylightUboBytes(lighting: LiveFeatureLightingState | undefined): Uint8Array {
  const f32 = new Float32Array(24);
  const sky = lighting?.skylight;
  const intensity = sky?.intensity ?? 0;
  const r = sky?.color[0] ?? 1;
  const g = sky?.color[1] ?? 1;
  const b = sky?.color[2] ?? 1;
  const rot = sky?.rotation;
  const qx = rot?.[0] ?? 0;
  const qy = rot?.[1] ?? 0;
  const qz = rot?.[2] ?? 0;
  const qw = rot?.[3] ?? 1;
  f32[0] = intensity;
  f32[1] = r;
  f32[2] = g;
  f32[3] = b;
  f32[4] = qx;
  f32[5] = qy;
  f32[6] = qz;
  f32[7] = qw;
  f32[8] = r * intensity;
  f32[9] = g * intensity;
  f32[10] = b * intensity;
  f32[12] = qx;
  f32[13] = qy;
  f32[14] = qz;
  f32[15] = qw;
  // ambientIrradiance [16..19] stays zero; skySh carries diffuse irradiance.
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function packFeatureSkyShUboBytes(
  lighting: LiveFeatureLightingState | undefined,
  frame: KernelStandardPipelineFrame,
): Uint8Array {
  const f32 = new Float32Array(28);
  const sky = lighting?.skylight;
  if (sky !== undefined && sky.intensity > 0) {
    if (sky.hasEquirect === true && frame.envSkySh !== undefined && frame.envSkySh.length >= 28) {
      f32.set(frame.envSkySh.subarray(0, 28), 0);
    } else {
      // sampleSkylightDiffuse multiplies evaluateSkyPolynomial(skySh) by color * intensity.
      f32[3] = 1;
      f32[7] = 1;
      f32[11] = 1;
    }
  }
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function matchesWgslVar(varName: string, base: string): boolean {
  return (
    varName === base ||
    varName.startsWith(`${base}X_naga_oil_mod_`) ||
    varName.startsWith(`${base}_naga_oil_mod_`)
  );
}

function resolveGroup1Texture2d(
  varName: string,
  mat: LiveFeatureMaterialValues | undefined,
  texIdx: { value: number },
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  fb: NonNullable<ReturnType<FeatureBridgeResourceRegistry['ensureViewAtmosphereFallbacks']>>,
): TextureId {
  if (matchesWgslVar(varName, 'normalTexture'))
    return mat?.textures?.[texIdx.value++] ?? fb.normal2dTex;
  if (matchesWgslVar(varName, 'prefilterMap')) {
    return live.lighting?.skylight?.hasEquirect === true &&
      frame.envPrefilter2dTextureId !== undefined
      ? (frame.envPrefilter2dTextureId as TextureId)
      : fb.white2dTex;
  }
  if (
    matchesWgslVar(varName, 'brdfLut') ||
    matchesWgslVar(varName, 'directDfgLut') ||
    matchesWgslVar(varName, 'transmissionBackdropTexture')
  )
    return fb.float2dTex;
  const baseName = varName.replace(/(?:X|_)?naga_oil_mod_[A-Za-z0-9_]+$/, '');
  const byName = mat?.texturesByName?.[baseName];
  const resolved = byName !== undefined ? byName : mat?.textures?.[texIdx.value];
  texIdx.value += 1;
  return resolved ?? fb.white2dTex;
}

function bindMaterialGroup1Resources(
  b: BindingSetBuilder,
  materialHandle: number,
  compiledProg: NonNullable<ReturnType<FeatureBridgeResourceRegistry['graphicsPrograms']['get']>>,
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
): void {
  const mat = live.resolveMaterial?.(materialHandle);
  const fb = registry.ensureViewAtmosphereFallbacks();
  const texIdx = { value: 0 };
  for (const entry of compiledProg.group1Bindings) {
    if (entry.kind === 'uniform') {
      const bytes = matchesWgslVar(entry.varName, 'skylight')
        ? packFeatureSkylightUboBytes(live.lighting)
        : matchesWgslVar(entry.varName, 'skySh')
          ? packFeatureSkyShUboBytes(live.lighting, frame)
          : packFeatureMaterialUboBytes(
              mat,
              compiledProg.usesStandardMaterialStruct && entry.binding === 0,
            );
      const slice = res.writeUniform(bytes);
      b.bindUniformSlice(entry.binding, slice.offset, slice.length);
    } else if (entry.kind === 'sampler') {
      b.bindSampler(entry.binding, frame.postSampler);
    } else if (!fb) {
    } else if (entry.kind === 'texture-2d') {
      b.bindTexture(
        entry.binding,
        resolveGroup1Texture2d(entry.varName, mat, texIdx, live, frame, fb),
      );
    } else if (entry.kind === 'texture-2d-array') {
      b.bindTexture(entry.binding, fb.white2dArrayTex);
    } else if (entry.kind === 'texture-3d') {
      b.bindTexture(entry.binding, fb.float3dTex);
    } else if (entry.kind === 'storage') {
      b.bindBuffer(entry.binding, fb.storageBuf, 0);
    }
  }
}

function extractMaterialHandleFromBindingValues(
  values: Readonly<Record<string, unknown>>,
): number | undefined {
  const mat = values.material;
  if (typeof mat !== 'object' || mat === null || !('handle' in mat)) return undefined;
  const h = (mat as { readonly handle?: unknown }).handle;
  return typeof h === 'number' ? h : undefined;
}

function isViewGroup0GraphicsBinding(
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  values: Readonly<Record<string, unknown>>,
  compiledProg: CompiledGraphicsProgram | undefined,
): boolean {
  return (
    typeof values.sceneDepthBinding === 'number' ||
    decl.logicalTargets?.sceneDepth !== undefined ||
    compiledProg?.usesViewUniform === true
  );
}

function tryBindMaterialGroup1(
  group: number,
  b: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  values: Readonly<Record<string, unknown>>,
  compiledProg: CompiledGraphicsProgram | undefined,
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
): boolean {
  if (group !== 1 || !compiledProg || compiledProg.group1Bindings.length === 0) return false;
  const materialHandle = extractMaterialHandleFromBindingValues(values);
  const onlyDefaultKeys = Object.keys(values).every((k) => k === 'group' || k === 'material');
  if (materialHandle === undefined && !onlyDefaultKeys) return false;
  bindMaterialGroup1Resources(b, materialHandle ?? 0, compiledProg, live, frame, res, registry);
  return true;
}

function bindFullscreenGraphicsBindings(
  b: BindingSetBuilder,
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  values: Readonly<Record<string, unknown>>,
  compiledProg: CompiledGraphicsProgram | undefined,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
  sampledDepthOverride?: KernelGraphTextureRef,
): void {
  const g1 = compiledProg?.group1Bindings ?? [];
  if (g1.length === 0) {
    if (values.input === false) {
      const whiteTex = registry.ensureViewAtmosphereFallbacks()?.white2dTex;
      if (whiteTex !== undefined) b.bindTexture(0, whiteTex);
    } else {
      res.bindTexture(b, 0, targets.currentColor ?? targets.sceneColor);
    }
    return;
  }
  for (const entry of g1) {
    if (entry.kind === 'depth-2d') {
      const depthTex =
        sampledDepthOverride ??
        resolveNamedTexture(
          decl.logicalTargets?.[entry.varName] ?? decl.logicalTargets?.depth ?? 'depth',
          registry,
          handles,
          targets,
          scopeKey,
        );
      if (depthTex !== undefined) res.bindTexture(b, entry.binding, depthTex);
    } else if (entry.kind === 'sampler') {
      b.bindSampler(entry.binding, frame.postSampler);
    } else if (entry.kind === 'texture-2d') {
      const explicit = decl.logicalTargets?.[entry.varName];
      if (explicit !== undefined) {
        const tex = resolveNamedTexture(explicit, registry, handles, targets, scopeKey);
        if (tex !== undefined) res.bindTexture(b, entry.binding, tex);
      } else if (entry.binding === 0 && values.input === false) {
        const whiteTex = registry.ensureViewAtmosphereFallbacks()?.white2dTex;
        if (whiteTex !== undefined) b.bindTexture(0, whiteTex);
      } else {
        res.bindTexture(b, entry.binding, targets.currentColor ?? targets.sceneColor);
      }
    }
  }
}

function buildGraphicsBindingSet(
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  scopeKey: string,
  sampledDepthOverride?: KernelGraphTextureRef,
): BuiltGraphicsBinding | undefined {
  const values = decl.values as Readonly<Record<string, unknown>>;
  const group = typeof values.group === 'number' ? values.group : 0;
  const b = res.beginBindingSet();
  if (Array.isArray(values.entries)) {
    bindExplicitGraphicsEntries(b, res, values.entries, registry, handles, targets, scopeKey);
    return { group, setId: b.finish() };
  }
  const compiledProg = registry.resolveGraphicsProgram(decl.program, scopeKey);
  if (values.fullscreen === true) {
    bindFullscreenGraphicsBindings(
      b,
      decl,
      values,
      compiledProg,
      frame,
      res,
      registry,
      handles,
      targets,
      scopeKey,
      sampledDepthOverride,
    );
    return { group, setId: b.finish() };
  }
  if (tryBindMaterialGroup1(group, b, values, compiledProg, live, frame, res, registry))
    return { group, setId: b.finish() };
  if (group === 0 && isViewGroup0GraphicsBinding(decl, values, compiledProg)) {
    bindViewGroup0Resources(
      b,
      decl,
      values,
      live,
      frame,
      res,
      registry,
      handles,
      targets,
      scopeKey,
      sampledDepthOverride,
    );
    return { group, setId: b.finish() };
  }
  let usedSlot = 0;
  let boundAny = false;
  if (Array.isArray(values.bufferBindings) && values.bufferBindings.length > 0) {
    bindGraphicsBufferList(b, values.bufferBindings, registry, scopeKey);
    boundAny = true;
  }
  for (const [key, targetName] of Object.entries(decl.logicalTargets ?? {})) {
    const tex = resolveNamedTexture(targetName, registry, handles, targets, scopeKey);
    if (!tex) continue;
    const resolved = resolveSlotFromKey(key, usedSlot);
    res.bindTexture(b, resolved.slot, tex);
    boundAny = true;
    if (!resolved.explicit) usedSlot += 1;
  }
  for (const [key, val] of Object.entries(values)) {
    if (key === 'group' || key === 'bufferBindings' || key === 'entries') continue;
    const resolved = resolveSlotFromKey(key, usedSlot);
    if (
      bindGraphicsEntryValue(
        b,
        res,
        frame,
        resolved.slot,
        val,
        registry,
        handles,
        targets,
        scopeKey,
      )
    ) {
      boundAny = true;
      if (!resolved.explicit) usedSlot += 1;
    }
  }
  if (!boundAny) {
    b.finish();
    return undefined;
  }
  return { group, setId: b.finish() };
}
function collectRasterAttachments(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
  scopeKey: string,
): {
  readonly colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[];
  readonly depthAttachment: KernelGraphDepthAttachment<KernelStandardPipelineFrame> | undefined;
  readonly writeHandles: ReadonlySet<KernelGraphTextureRef>;
} {
  const colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [];
  const writeHandles = new Set<KernelGraphTextureRef>();
  for (const ca of pass.colorAttachments) {
    const tex = resolveNamedTexture(ca.target, registry, handles, targets, scopeKey);
    if (tex === undefined) continue;
    writeHandles.add(tex);
    const cv = ca.clearValue;
    colorAttachments.push({
      target: tex,
      loadOp: ca.loadOp,
      storeOp: ca.storeOp,
      ...(cv === undefined ? {} : { clearColor: [cv.r, cv.g, cv.b, cv.a] as const }),
    });
  }
  let depthAttachment: KernelGraphDepthAttachment<KernelStandardPipelineFrame> | undefined;
  if (pass.depthStencilAttachment !== undefined) {
    const d = pass.depthStencilAttachment;
    const depthTex = resolveNamedTexture(d.target, registry, handles, targets, scopeKey);
    if (depthTex !== undefined) {
      writeHandles.add(depthTex);
      depthAttachment = {
        target: depthTex,
        loadOp: d.depthLoadOp,
        storeOp: d.depthStoreOp,
        ...(d.depthClearValue === undefined ? {} : { clearDepth: d.depthClearValue }),
      };
    }
  }
  return { colorAttachments, depthAttachment, writeHandles };
}

function collectBindingReads(
  bDecl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  handles: InstalledGraphHandles,
  bufReads: Set<KernelGraphBufferHandle>,
  addTex: (name: string) => void,
  scopeKey: string,
): void {
  for (const targetName of Object.values(bDecl.logicalTargets ?? {})) addTex(targetName);
  const vals = bDecl.values as Readonly<Record<string, unknown>>;
  if (Array.isArray(vals.entries)) {
    for (const raw of vals.entries) {
      const rName = (raw as { readonly resource?: unknown }).resource;
      if (typeof rName !== 'string') continue;
      const bh = resolveNamedBufferHandle(rName, handles, scopeKey);
      if (bh !== undefined) bufReads.add(bh);
      else addTex(rName);
    }
  }
  if (Array.isArray(vals.bufferBindings)) {
    for (const raw of vals.bufferBindings) {
      const rName = (raw as { readonly resource?: unknown }).resource;
      if (typeof rName !== 'string') continue;
      const bh = resolveNamedBufferHandle(rName, handles, scopeKey);
      if (bh !== undefined) bufReads.add(bh);
    }
  }
  for (const val of Object.values(vals)) {
    if (typeof val !== 'string') continue;
    const bh = resolveNamedBufferHandle(val, handles, scopeKey);
    if (bh !== undefined) bufReads.add(bh);
    else addTex(val);
  }
}

function collectRasterReads(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: BridgePipelineTargets,
  writeHandles: ReadonlySet<KernelGraphTextureRef>,
  scopeKey: string,
): {
  readonly reads: KernelGraphTextureRef[];
  readonly bufferReads: KernelGraphBufferHandle[];
} {
  const texReads = new Set<KernelGraphTextureRef>();
  const bufReads = new Set<KernelGraphBufferHandle>();
  const addTex = (name: string) => {
    const h = resolveNamedTexture(name, registry, handles, targets, scopeKey);
    if (h !== undefined && !writeHandles.has(h)) texReads.add(h);
  };
  for (const st of pass.sampledTargets ?? []) {
    if (typeof st === 'string') addTex(st);
  }
  for (const draw of pass.draws) {
    if (draw.draw.kind === 'draw-indirect' || draw.draw.kind === 'draw-indexed-indirect') {
      const h = resolveNamedBufferHandle(draw.draw.resource, handles, scopeKey);
      if (h !== undefined) bufReads.add(h);
    }
    for (const bName of draw.bindings) {
      const bDecl = resolveScopedMap(live.graphicsBindings, bName, scopeKey);
      if (bDecl !== undefined) collectBindingReads(bDecl, handles, bufReads, addTex, scopeKey);
    }
  }
  return { reads: [...texReads], bufferReads: [...bufReads] };
}

function bindDrawGeometryBuffers(
  passEncoder: KernelGraphRasterEncoder,
  draw: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>['draws'][number],
  registry: FeatureBridgeResourceRegistry,
  scopeKey: string,
): void {
  for (const vb of draw.vertexData) {
    const geom = registry.resolveGeometryBuffer(vb.resource, scopeKey);
    if (geom !== undefined) {
      passEncoder.setVertexBuffer(vb.slot | 0x8000_0000, geom.bufferId, geom.offset);
      continue;
    }
    const buf = registry.resolveBuffer(vb.resource, scopeKey);
    if (buf !== undefined) passEncoder.setVertexBuffer(vb.slot | 0x8000_0000, buf.id, 0);
  }
  if (draw.indexData === undefined) return;
  const geom = registry.resolveGeometryBuffer(draw.indexData.resource, scopeKey);
  const isUint32 = draw.indexData.format === 'uint32';
  if (geom !== undefined) {
    passEncoder.setIndexBuffer(geom.bufferId, isUint32, geom.offset, true);
    return;
  }
  const buf = registry.resolveBuffer(draw.indexData.resource, scopeKey);
  if (buf !== undefined) passEncoder.setIndexBuffer(buf.id, isUint32, 0, true);
}

function issueDrawCommand(
  passEncoder: KernelGraphRasterEncoder,
  cmd: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>['draws'][number]['draw'],
  registry: FeatureBridgeResourceRegistry,
  scopeKey: string,
): void {
  if (cmd.kind === 'draw') {
    passEncoder.draw(
      cmd.vertexCount,
      cmd.instanceCount,
      cmd.firstVertex ?? 0,
      cmd.firstInstance ?? 0,
    );
  } else if (cmd.kind === 'draw-indexed') {
    passEncoder.drawIndexed(
      cmd.indexCount,
      cmd.instanceCount,
      cmd.firstIndex ?? 0,
      cmd.baseVertex ?? 0,
      cmd.firstInstance ?? 0,
    );
  } else if (cmd.kind === 'draw-indexed-indirect') {
    const indBuf = registry.resolveBuffer(cmd.resource, scopeKey);
    if (indBuf !== undefined) passEncoder.drawIndexedIndirect(indBuf.id, cmd.offset ?? 0);
  } else {
    const indBuf = registry.resolveBuffer(cmd.resource, scopeKey);
    if (indBuf !== undefined) passEncoder.drawIndirect(indBuf.id, cmd.offset ?? 0);
  }
}

function encodeRasterDraws(
  passEncoder: KernelGraphRasterEncoder,
  passDecl: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  registry: FeatureBridgeResourceRegistry,
  builtBindings: ReadonlyMap<string, BuiltGraphicsBinding>,
  scopeKey: string,
): void {
  const passAttachmentId = passDecl.depthStencilAttachment !== undefined ? 2 : 1;
  for (const draw of passDecl.draws) {
    if (draw.enabled === false) continue;
    const prog = registry.resolveGraphicsProgram(draw.program, scopeKey);
    if (prog === undefined) continue;
    passEncoder.setShaderPipeline(prog.shaderId, 0, passAttachmentId, 0);
    for (const bName of draw.bindings) {
      const built = builtBindings.get(bName);
      if (built !== undefined) passEncoder.setBindGroup(built.group, built.setId);
    }
    bindDrawGeometryBuffers(passEncoder, draw, registry, scopeKey);
    issueDrawCommand(passEncoder, draw.draw, registry, scopeKey);
  }
}

function resolveEffectiveRasterSampledDepth(
  sampledDepthOverride: KernelGraphTextureHandle | undefined,
  reads: KernelGraphTextureRef[],
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): KernelGraphTextureRef | undefined {
  if (sampledDepthOverride !== undefined) {
    const v = builder.view(sampledDepthOverride, { aspect: 'depth-only' });
    reads.push(v);
    return v;
  }
  const preferred = targets.extras?.['output-depth'] ?? targets.resolvedDepth ?? targets.sceneDepth;
  for (const cand of [preferred, targets.sceneDepth]) {
    if (cand !== undefined && reads.includes(cand)) {
      const v = builder.view(cand, { aspect: 'depth-only' });
      const idx = reads.indexOf(cand);
      if (idx >= 0) reads[idx] = v;
      return v;
    }
  }
  return undefined;
}

function installSceneAuxPasses(
  featureId: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<void, KernelError> {
  const installedSdf = new Set<string>();
  const installedSceneDepth = new Set<string>();
  for (const work of live.works) {
    for (const r of work.resources) {
      if (r.kind === 'scene-sdf' && !installedSdf.has(r.name)) {
        installedSdf.add(r.name);
        const sdfRes = installSceneSdfComposePass(featureId, r.name, registry, handles, builder);
        if (!sdfRes.ok) return sdfRes;
      } else if (r.kind === 'scene-depth' && !installedSceneDepth.has(r.name)) {
        installedSceneDepth.add(r.name);
        const depthRes = installSceneDepthPass(r.name, live, registry, handles, builder);
        if (!depthRes.ok) return depthRes;
      }
    }
  }
  return ok(undefined);
}

function installRasterPass(
  featureId: string,
  workScope: RenderFeatureWork['scope'],
  passKey: string,
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
  revShadowReadHandles: readonly KernelGraphTextureRef[] = [],
): Result<void, KernelError> {
  const scopeKey = workScopeKey(workScope);
  const baseName = graphPassNameForScope(featureId, workScope, pass.name);
  const { colorAttachments, depthAttachment, writeHandles } = collectRasterAttachments(
    pass,
    registry,
    handles,
    targets,
    scopeKey,
  );
  if (colorAttachments.length === 0 && depthAttachment === undefined) {
    return ok(undefined);
  }
  let sampledDepthOverride: KernelGraphTextureHandle | undefined;
  const depthTargetName = pass.depthStencilAttachment?.target;
  if (
    depthAttachment !== undefined &&
    depthTargetName !== undefined &&
    (pass.sampledTargets ?? []).includes(depthTargetName)
  ) {
    const copyTexRes = builder.createTexture(`${baseName}.sampled-depth`, {
      format: live.depthFormat ?? 'depth32float',
    });
    if (!copyTexRes.ok) return copyTexRes;
    const copyPassRes = builder.addCopyTexturePass(`${baseName}.copy-depth`, {
      source: depthAttachment.target,
      destination: copyTexRes.value,
      when: () => {
        if (!isPassScopeActive(live, workScope)) return false;
        const cur = live.passesByKey.get(passKey);
        return cur !== undefined && cur.kind === 'raster' && cur.enabled !== false;
      },
    });
    if (!copyPassRes.ok) return copyPassRes;
    sampledDepthOverride = copyTexRes.value;
  }
  const { reads, bufferReads } = collectRasterReads(
    pass,
    live,
    registry,
    handles,
    targets,
    writeHandles,
    scopeKey,
  );
  const effectiveSampledDepth = resolveEffectiveRasterSampledDepth(
    sampledDepthOverride,
    reads,
    builder,
    targets,
  );
  for (const sh of revShadowReadHandles) {
    if (!reads.includes(sh)) reads.push(sh);
  }
  const builtBindings = new Map<string, BuiltGraphicsBinding>();

  return builder.addRasterPass(baseName, {
    colorAttachments,
    ...(depthAttachment === undefined ? {} : { depthAttachment }),
    ...(reads.length > 0 ? { reads } : {}),
    ...(bufferReads.length > 0 ? { bufferReads } : {}),
    when: () => {
      if (!isPassScopeActive(live, workScope)) return false;
      const cur = live.passesByKey.get(passKey);
      return cur !== undefined && cur.kind === 'raster' && cur.enabled !== false;
    },
    prepare(frame, res) {
      builtBindings.clear();
      const cur = live.passesByKey.get(passKey);
      if (cur === undefined || cur.kind !== 'raster') return;
      for (const draw of cur.draws) {
        if (draw.enabled === false) continue;
        for (const bName of draw.bindings) {
          if (builtBindings.has(bName)) continue;
          const bDecl = resolveScopedMap(live.graphicsBindings, bName, scopeKey);
          if (bDecl === undefined) continue;
          const built = buildGraphicsBindingSet(
            bDecl,
            live,
            frame,
            res,
            registry,
            handles,
            targets,
            scopeKey,
            effectiveSampledDepth,
          );
          if (built !== undefined) builtBindings.set(bName, built);
        }
      }
    },
    encode(passEncoder) {
      const cur = live.passesByKey.get(passKey);
      if (cur === undefined || cur.kind !== 'raster' || cur.enabled === false) return;
      encodeRasterDraws(passEncoder, cur, registry, builtBindings, scopeKey);
    },
  });
}

export function passScopeKey(workIndex: number, passIndex: number, name: string): string {
  return `${workIndex}:${passIndex}:${name}`;
}

function installSceneSdfComposePass(
  featureId: string,
  resourceName: string,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<void, KernelError> {
  const sdfHandle = handles.buffers.get(resourceName);
  if (sdfHandle === undefined) return ok(undefined);
  let bgId = 0 as BindingSetId;
  return builder.addComputePass(`${featureId}.scene-sdf.compose.${resourceName}`, {
    bufferWrites: [sdfHandle],
    when: () => registry.sceneSdf.get(resourceName)?.needsCompose === true,
    prepare(_frame, res) {
      const entry = registry.sceneSdf.get(resourceName);
      if (entry === undefined) return;
      const b = res.beginBindingSet();
      b.bindBuffer(0, entry.instancesBuf, 0);
      b.bindBuffer(1, entry.fieldsBuf, 0);
      b.bindBuffer(2, entry.boundsBuf, 0);
      b.bindBuffer(3, entry.settingsBuf, 0);
      b.bindBuffer(4, entry.outputBuf, SCENE_SDF_HEADER_BYTES);
      bgId = b.finish();
    },
    encode(passEncoder) {
      const entry = registry.sceneSdf.get(resourceName);
      if (entry === undefined || !entry.needsCompose) return;
      passEncoder.dispatch(entry.composeShaderId, bgId, 0, 0, entry.workgroups, 1, 1);
      entry.needsCompose = false;
    },
  });
}

function installSceneDepthPass(
  resourceName: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<void, KernelError> {
  const depthHandle = handles.textures.get(resourceName);
  if (depthHandle === undefined) return ok(undefined);
  const drawUniforms: BindingSetId[] = [];
  const uniformFloats = new Float32Array(32);
  const uniformBytes = new Uint8Array(uniformFloats.buffer);

  return builder.addRasterPass(`feature-scene-depth-face.${resourceName}`, {
    colorAttachments: [],
    depthAttachment: {
      target: depthHandle,
      loadOp: 'clear',
      storeOp: 'store',
      clearDepth: 0.0,
    },
    when: () => live.runFrameScope !== false,
    prepare(_frame, res) {
      drawUniforms.length = 0;
      const entry = registry.sceneDepth.get(resourceName);
      if (entry === undefined) return;
      uniformFloats.set(entry.viewProjection, 0);
      for (const item of entry.draws) {
        uniformFloats.set(item.model, 16);
        const slice = res.writeUniform(uniformBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        drawUniforms.push(b.finish());
      }
    },
    encode(passEncoder) {
      const entry = registry.sceneDepth.get(resourceName);
      if (entry === undefined || entry.draws.length === 0) return;
      passEncoder.setShaderPipeline(entry.shaderId, 0, 2, 0);
      for (let i = 0; i < entry.draws.length; i += 1) {
        const item = entry.draws[i];
        const bgId = drawUniforms[i];
        if (item === undefined || bgId === undefined) continue;
        passEncoder.setBindGroup(0, bgId);
        passEncoder.setVertexBuffer(0 | 0x8000_0000, item.mesh.vertexBuf, 0);
        if (item.mesh.indexBuf !== undefined && item.mesh.indexCount > 0) {
          passEncoder.setIndexBuffer(item.mesh.indexBuf, item.mesh.isUint32, 0, true);
          passEncoder.drawIndexed(item.mesh.indexCount, 1, 0, 0, 0);
        } else if (item.mesh.vertexCount > 0) {
          passEncoder.draw(item.mesh.vertexCount, 1, 0, 0);
        }
      }
    },
  });
}

function featureUsesShadowSampling(registry: FeatureBridgeResourceRegistry): boolean {
  for (const prog of registry.graphicsPrograms.values()) {
    for (const entry of prog.group0Bindings) {
      if (
        (entry.kind === 'depth-2d-array' &&
          (matchesWgslVar(entry.varName, 'shadowMap') ||
            matchesWgslVar(entry.varName, 'spotShadowMap'))) ||
        (entry.kind === 'depth-cube-array' && matchesWgslVar(entry.varName, 'shadowAtlas'))
      ) {
        return true;
      }
    }
  }
  return false;
}

function collectTypedShadowReadHandles(
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): readonly KernelGraphTextureRef[] {
  if (!featureUsesShadowSampling(registry)) return [];
  const out: KernelGraphTextureRef[] = [];
  const csm = targets.extras?.['csm-shadow-map'] ?? targets.shadowMap;
  if (csm !== undefined) out.push(builder.view(csm, { aspect: 'depth-only' }));
  const spot = targets.extras?.['spot-shadow-map'];
  if (spot !== undefined) out.push(builder.view(spot, { aspect: 'depth-only' }));
  const point = targets.extras?.['point-shadow-map'];
  if (point !== undefined) out.push(builder.view(point, { aspect: 'depth-only' }));
  return out;
}

export function planHasShadowCasters(live: LiveGeneralPlanState): boolean {
  for (const work of live.works) {
    for (const pass of work.passes) {
      if (pass.kind === 'shadow-caster') return true;
    }
  }
  return false;
}

function planProducesGpuMeshVertices(live: LiveGeneralPlanState): boolean {
  for (const work of live.works) {
    for (const r of work.resources) {
      if (r.kind === 'buffer' && r.usage.includes('vertex')) return true;
    }
    for (const pass of work.passes) {
      if (pass.kind === 'deformation-texture') return true;
    }
  }
  return false;
}

function installDeformationTexturePass(
  featureId: string,
  scope: RenderFeatureWork['scope'],
  passKey: string,
  pass: DeformationTexturePassDecl,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<void, KernelError> {
  const scopeKey = workScopeKey(scope);
  const bindingHandle = resolveNamedBufferHandle(pass.bindings, handles, scopeKey);
  const outputHandle = resolveNamedBufferHandle(pass.destination, handles, scopeKey);
  if (bindingHandle === undefined || outputHandle === undefined) return ok(undefined);
  return addDeformationTextureGraph(builder, registry, {
    passName: graphPassNameForScope(featureId, scope, pass.name),
    work: pass,
    bindingHandle,
    outputHandle,
    resolveBindingBufferId: () => {
      const current = live.passesByKey.get(passKey);
      const name = current?.kind === 'deformation-texture' ? current.bindings : pass.bindings;
      return registry.resolveBuffer(name, scopeKey)?.id;
    },
    resolveOutputBufferId: () => {
      const current = live.passesByKey.get(passKey);
      const name = current?.kind === 'deformation-texture' ? current.destination : pass.destination;
      return registry.resolveBuffer(name, scopeKey)?.id;
    },
    resolveCurrentPass: () => {
      const current = live.passesByKey.get(passKey);
      return current?.kind === 'deformation-texture' ? current : pass;
    },
    isActive: () => isPassScopeActive(live, scope),
  });
}

function hasEnabledShadowCasterPass(live: LiveGeneralPlanState): boolean {
  for (const work of live.works) {
    if (!isPassScopeActive(live, work.scope)) continue;
    for (const pass of work.passes) {
      if (pass.kind === 'shadow-caster' && pass.enabled !== false) {
        if (pass.draws.some((d) => d.enabled !== false)) return true;
      }
    }
  }
  return false;
}

function planHasSceneDepthResource(live: LiveGeneralPlanState): boolean {
  for (const work of live.works) {
    for (const r of work.resources) {
      if (r.kind === 'scene-depth') return true;
    }
  }
  return false;
}

function isDeferredDepthBoundProjectPass(
  live: LiveGeneralPlanState,
  pass: RenderFeaturePassDeclaration,
): boolean {
  return (
    pass.kind === 'compute' && pass.name.endsWith('.project') && planHasSceneDepthResource(live)
  );
}

export function installPreShadowFeatureWork(
  featureId: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  live.sharedPreShadowHandles = undefined;
  if (!planHasShadowCasters(live) && !planProducesGpuMeshVertices(live)) return ok(undefined);
  live.textureReadbacks = [];
  const handlesRes = registerWorkGraphHandles(featureId, live, registry, builder, targets);
  if (!handlesRes.ok) return handlesRes;
  const handles = handlesRes.value;
  live.sharedPreShadowHandles = handles;

  const auxRes = installSceneAuxPasses(featureId, live, registry, handles, builder);
  if (!auxRes.ok) return auxRes;

  const computeTargets: BridgePipelineTargets =
    targets.sceneDepth !== undefined
      ? { ...targets, sceneDepth: builder.view(targets.sceneDepth, { aspect: 'depth-only' }) }
      : targets;
  for (let wi = 0; wi < live.works.length; wi += 1) {
    const work = live.works[wi];
    if (work === undefined) continue;
    for (let pi = 0; pi < work.passes.length; pi += 1) {
      const pass = work.passes[pi];
      if (pass === undefined) continue;
      if (pass.kind !== 'compute' && pass.kind !== 'copy' && pass.kind !== 'deformation-texture') {
        continue;
      }
      if (isDeferredDepthBoundProjectPass(live, pass)) continue;
      const key = passScopeKey(wi, pi, pass.name);
      const res =
        pass.kind === 'compute'
          ? installComputePass(
              featureId,
              work.scope,
              key,
              pass,
              live,
              registry,
              handles,
              builder,
              computeTargets,
            )
          : pass.kind === 'deformation-texture'
            ? installDeformationTexturePass(
                featureId,
                work.scope,
                key,
                pass,
                live,
                registry,
                handles,
                builder,
              )
            : installCopyPass(
                featureId,
                work.scope,
                key,
                pass,
                live,
                registry,
                handles,
                builder,
                targets,
              );
      if (!res.ok) return res;
    }
  }
  return ok(undefined);
}

function collectShadowCasterBufferReads(
  live: LiveGeneralPlanState,
  handles: InstalledGraphHandles,
): readonly KernelGraphBufferHandle[] | undefined {
  const bufReads = new Set<KernelGraphBufferHandle>();
  for (const work of live.works) {
    const scopeKey = workScopeKey(work.scope);
    for (const pass of work.passes) {
      if (pass.kind !== 'shadow-caster') continue;
      for (const draw of pass.draws) {
        if (draw.draw.kind === 'draw-indirect' || draw.draw.kind === 'draw-indexed-indirect') {
          const h = resolveNamedBufferHandle(draw.draw.resource, handles, scopeKey);
          if (h !== undefined) bufReads.add(h);
        }
        for (const vb of draw.vertexData) {
          const h = resolveNamedBufferHandle(vb.resource, handles, scopeKey);
          if (h !== undefined) bufReads.add(h);
        }
        if (draw.indexData !== undefined) {
          const h = resolveNamedBufferHandle(draw.indexData.resource, handles, scopeKey);
          if (h !== undefined) bufReads.add(h);
        }
      }
    }
  }
  return bufReads.size > 0 ? [...bufReads] : undefined;
}

function encodeLiveShadowCasterDraws(
  passEncoder: KernelGraphRasterEncoder,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  bg0: BindingSetId,
): void {
  for (const work of live.works) {
    if (!isPassScopeActive(live, work.scope)) continue;
    const scopeKey = workScopeKey(work.scope);
    for (const pass of work.passes) {
      if (pass.kind !== 'shadow-caster' || pass.enabled === false) continue;
      for (const draw of pass.draws) {
        if (draw.enabled === false) continue;
        const prog = registry.resolveGraphicsProgram(draw.program, scopeKey);
        if (prog === undefined) continue;
        passEncoder.setShaderPipeline(prog.shaderId, 0, 2, 0);
        passEncoder.setBindGroup(0, bg0);
        bindDrawGeometryBuffers(passEncoder, draw, registry, scopeKey);
        issueDrawCommand(passEncoder, draw.draw, registry, scopeKey);
      }
    }
  }
}

interface ShadowCasterLayerSpec {
  readonly passName: string;
  readonly targetTexture: KernelGraphTextureHandle;
  readonly layerIndex: number;
  readonly isSpot: boolean;
  readonly clampNear: boolean;
  readonly bufferReads: readonly KernelGraphBufferHandle[] | undefined;
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly resolveVp: (frame: KernelStandardPipelineFrame) => Float32Array | undefined;
}

function addTypedShadowCasterLayerPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  spec: ShadowCasterLayerSpec,
): Result<void, KernelError> {
  const viewF32 = new Float32Array(352);
  const viewBytes = new Uint8Array(viewF32.buffer);
  const scBytes = new Uint8Array(80);
  const scU32 = new Uint32Array(scBytes.buffer);
  const scF32 = new Float32Array(scBytes.buffer);
  const layerView = builder.view(spec.targetTexture, {
    baseArrayLayer: spec.layerIndex,
    aspect: 'depth-only',
  });
  let layerBg0: BindingSetId | undefined;
  return builder.addRasterPass(spec.passName, {
    when: (frame) =>
      frame.hasShadowLight && spec.isActive(frame) && hasEnabledShadowCasterPass(live),
    colorAttachments: [],
    depthAttachment: {
      target: layerView,
      loadOp: 'load',
      storeOp: 'store',
    },
    ...(spec.bufferReads === undefined ? {} : { bufferReads: spec.bufferReads }),
    prepare(frame, res) {
      viewF32.fill(0);
      scBytes.fill(0);
      const vp = spec.resolveVp(frame);
      if (vp !== undefined && vp.length >= 16) {
        const vp16 = vp.subarray(0, 16);
        viewF32.set(vp16, 28);
        if (spec.isSpot) scF32.set(vp16, 4);
      }
      viewF32[111] = 1.0;
      scU32[1] = spec.isSpot ? 1 : 0;
      scU32[2] = spec.clampNear ? 1 : 0;
      const vSlice = res.writeUniform(viewBytes);
      const scSlice = res.writeUniform(scBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, vSlice.offset, vSlice.length);
      b.bindUniformSlice(7, scSlice.offset, scSlice.length);
      layerBg0 = b.finish();
    },
    encode(passEncoder) {
      if (layerBg0 !== undefined)
        encodeLiveShadowCasterDraws(passEncoder, live, registry, layerBg0);
    },
  });
}

function countIndexedShadowExtraLayers(
  extras: Readonly<Record<string, KernelGraphTextureHandle>> | undefined,
  prefix: string,
  target: KernelGraphTextureHandle,
): number {
  let count = 0;
  while (extras?.[`${prefix}-${count}`] === target) count += 1;
  return count;
}

function resolveSpotShadowLayerVp(
  frame: KernelStandardPipelineFrame,
  idx: number,
): Float32Array | undefined {
  const slot = frame.spotShadowSlots?.[idx]?.slot;
  return frame.spotShadowVps?.[idx] ?? (slot === undefined ? undefined : frame.cascadeVps[slot]);
}

function resolvePointShadowLayerVp(
  frame: KernelStandardPipelineFrame,
  idx: number,
  cubeIdx: number,
  faceIdx: number,
): Float32Array | undefined {
  const baseSlot = frame.pointShadows?.[cubeIdx]?.baseSlot;
  return (
    frame.pointShadowVps?.[idx] ??
    (baseSlot === undefined ? undefined : frame.cascadeVps[baseSlot + faceIdx])
  );
}

function installCsmShadowCasterPasses(
  featureId: string,
  csmTarget: KernelGraphTextureHandle,
  csmLayers: number,
  bufferReads: readonly KernelGraphBufferHandle[] | undefined,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
): Result<void, KernelError> {
  for (let idx = 0; idx < csmLayers; idx += 1) {
    const passName = idx === 0 ? `${featureId}.shadow-caster` : `${featureId}.shadow-caster-${idx}`;
    const res = addTypedShadowCasterLayerPass(builder, live, registry, {
      passName,
      targetTexture: csmTarget,
      layerIndex: idx,
      isSpot: false,
      clampNear: true,
      bufferReads,
      isActive: (frame) =>
        (frame.csmShadowTextureId !== undefined || frame.cachedShadowTextureId !== undefined) &&
        idx < (frame.dirCascadeCount ?? frame.cascadeCount),
      resolveVp: (frame) => frame.csmShadowVps?.[idx] ?? frame.cascadeVps[idx],
    });
    if (!res.ok) return res;
  }
  return ok(undefined);
}

export function installShadowCasterFeatureWork(
  featureId: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  const csmTarget = targets.extras?.['csm-shadow-map'] ?? targets.shadowMap;
  const spotTarget = targets.extras?.['spot-shadow-map'];
  const pointTarget = targets.extras?.['point-shadow-map'];
  const handles = live.sharedPreShadowHandles;
  if (!planHasShadowCasters(live) || handles === undefined) return ok(undefined);
  if (csmTarget === undefined && spotTarget === undefined && pointTarget === undefined) {
    return ok(undefined);
  }
  const bufferReads = collectShadowCasterBufferReads(live, handles);
  if (csmTarget !== undefined) {
    const res = installCsmShadowCasterPasses(
      featureId,
      csmTarget,
      Math.max(1, targets.shadowMapArrayLayers ?? 1),
      bufferReads,
      live,
      registry,
      builder,
    );
    if (!res.ok) return res;
  }
  if (spotTarget !== undefined) {
    const spotLayers = countIndexedShadowExtraLayers(
      targets.extras,
      'spot-shadow-layer',
      spotTarget,
    );
    for (let idx = 0; idx < spotLayers; idx += 1) {
      const res = addTypedShadowCasterLayerPass(builder, live, registry, {
        passName: `${featureId}.shadow-caster.spot-${idx}`,
        targetTexture: spotTarget,
        layerIndex: idx,
        isSpot: true,
        clampNear: false,
        bufferReads,
        isActive: (frame) =>
          frame.spotShadowTextureId !== undefined && idx < (frame.spotShadowSlots?.length ?? 0),
        resolveVp: (frame) => resolveSpotShadowLayerVp(frame, idx),
      });
      if (!res.ok) return res;
    }
  }
  if (pointTarget !== undefined) {
    const pointLayers = countIndexedShadowExtraLayers(
      targets.extras,
      'point-shadow-layer',
      pointTarget,
    );
    for (let idx = 0; idx < pointLayers; idx += 1) {
      const cubeIdx = Math.floor(idx / 6);
      const faceIdx = idx % 6;
      const res = addTypedShadowCasterLayerPass(builder, live, registry, {
        passName: `${featureId}.shadow-caster.point-${idx}`,
        targetTexture: pointTarget,
        layerIndex: idx,
        isSpot: false,
        clampNear: false,
        bufferReads,
        isActive: (frame) =>
          frame.pointShadowTextureId !== undefined && cubeIdx < (frame.pointShadows?.length ?? 0),
        resolveVp: (frame) => resolvePointShadowLayerVp(frame, idx, cubeIdx, faceIdx),
      });
      if (!res.ok) return res;
    }
  }
  return ok(undefined);
}

export function installGeneralFeatureWork(
  featureId: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  const preInstalled = live.sharedPreShadowHandles !== undefined;
  let handles: InstalledGraphHandles;
  if (preInstalled) {
    handles = live.sharedPreShadowHandles as InstalledGraphHandles;
    live.sharedPreShadowHandles = undefined;
  } else {
    live.textureReadbacks = [];
    const handlesRes = registerWorkGraphHandles(featureId, live, registry, builder, targets);
    if (!handlesRes.ok) return handlesRes;
    handles = handlesRes.value;
  }

  const revShadowReadHandles = collectTypedShadowReadHandles(registry, builder, targets);

  if (!preInstalled) {
    const auxRes = installSceneAuxPasses(featureId, live, registry, handles, builder);
    if (!auxRes.ok) return auxRes;
  }

  const computeTargets: BridgePipelineTargets =
    targets.sceneDepth !== undefined
      ? { ...targets, sceneDepth: builder.view(targets.sceneDepth, { aspect: 'depth-only' }) }
      : targets;
  for (let wi = 0; wi < live.works.length; wi += 1) {
    const work = live.works[wi];
    if (work === undefined) continue;
    for (let pi = 0; pi < work.passes.length; pi += 1) {
      const pass = work.passes[pi];
      if (pass === undefined) continue;
      const key = passScopeKey(wi, pi, pass.name);
      let res: Result<void, KernelError> = ok(undefined);
      if (pass.kind === 'compute') {
        if (preInstalled && !isDeferredDepthBoundProjectPass(live, pass)) continue;
        res = installComputePass(
          featureId,
          work.scope,
          key,
          pass,
          live,
          registry,
          handles,
          builder,
          computeTargets,
        );
      } else if (pass.kind === 'deformation-texture') {
        if (preInstalled) continue;
        res = installDeformationTexturePass(
          featureId,
          work.scope,
          key,
          pass,
          live,
          registry,
          handles,
          builder,
        );
      } else if (pass.kind === 'copy') {
        if (preInstalled) continue;
        res = installCopyPass(
          featureId,
          work.scope,
          key,
          pass,
          live,
          registry,
          handles,
          builder,
          targets,
        );
      } else if (pass.kind === 'raster') {
        res = installRasterPass(
          featureId,
          work.scope,
          key,
          pass,
          live,
          registry,
          handles,
          builder,
          targets,
          revShadowReadHandles,
        );
      }
      if (!res.ok) return res;
    }
  }
  return ok(undefined);
}

export function resolvePlanReadbackBuffers(
  readbacks: readonly { readonly resource: string; readonly tag: unknown }[],
  registry: FeatureBridgeResourceRegistry,
): readonly {
  readonly resource: string;
  readonly bufferId: BufferId;
  readonly size: number;
  readonly tag: unknown;
}[] {
  const out: {
    readonly resource: string;
    readonly bufferId: BufferId;
    readonly size: number;
    readonly tag: unknown;
  }[] = [];
  for (const rb of readbacks) {
    let buf = registry.buffers.get(rb.resource);
    if (buf === undefined && rb.resource.startsWith('[')) {
      try {
        const parsed = JSON.parse(rb.resource) as unknown;
        if (
          Array.isArray(parsed) &&
          typeof parsed[0] === 'string' &&
          typeof parsed[1] === 'string'
        ) {
          buf = registry.buffers.get(scopedResourceKey(parsed[0], parsed[1]));
        }
      } catch {
        // Not a JSON tuple key.
      }
    }
    if (buf === undefined && rb.resource.startsWith('frame:')) {
      buf = registry.buffers.get(rb.resource.slice(6));
    }
    if (buf !== undefined) {
      out.push({ resource: rb.resource, bufferId: buf.id, size: buf.size, tag: rb.tag });
    }
  }
  return out;
}
