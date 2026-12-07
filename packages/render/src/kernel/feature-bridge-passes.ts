// KernelRenderGraph pass installation helpers for general RenderFeature plans:
// fullscreen programs, compute passes (direct/indirect), buffer copies, multi-pass
// intermediate render targets, custom raster draw passes, and texture readback passes.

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
  type KernelPipelineTargets,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import type {
  RenderFeatureFullscreenProgramDeclaration,
  RenderFeaturePassDeclaration,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from '../features/plan';
import {
  type CompiledGraphicsProgram,
  extractWgslText,
  FEATURE_MATERIAL_TEXTURE_PREFIX,
  type FeatureBridgeResourceRegistry,
  toUint8View,
} from './feature-bridge-resources';
import { SCENE_SDF_HEADER_BYTES } from './feature-bridge-scene-sdf';

export interface CompiledFullscreenProgramState {
  readonly name: string;
  readonly shaderId: ShaderProgramId;
  readonly decl: RenderFeatureFullscreenProgramDeclaration;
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
  textureReadbacks: AdaptedTextureReadbackTicket[];
  fog?: LiveFeatureFogState | undefined;
  resolveMaterial?: ((handle: number) => LiveFeatureMaterialValues | undefined) | undefined;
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
    return key === 'scene-depth' || key === 'depth';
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

  const extraReads: KernelGraphTextureHandle[] = [inputColor];
  const needsDepth = declarationNeedsDepth(prog.decl);
  if (needsDepth && targets.sceneDepth !== undefined) {
    extraReads.push(targets.sceneDepth);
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
      b.bindSampler(1, frame.postSampler);
      let nextSlot = 2;
      const paramBytes = prog.frameParams ?? prog.decl.params?.defaultValue;
      if (paramBytes !== undefined && paramBytes.byteLength > 0) {
        const u = res.writeUniform(paramBytes);
        b.bindUniformSlice(nextSlot++, u.offset, u.length);
      }
      if (needsDepth && targets.sceneDepth !== undefined) {
        res.bindTexture(b, nextSlot++, targets.sceneDepth);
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

function resolvePipelineTarget(
  name: string,
  targets: KernelPipelineTargets,
): KernelGraphTextureHandle | undefined {
  if (name === 'scene-color' || name === 'current-color' || name === 'color') {
    return targets.currentColor ?? targets.sceneColor;
  }
  if (name === 'ldr-color') {
    return targets.ldrColor ?? targets.currentColor ?? targets.sceneColor;
  }
  if (name === 'output' || name === 'swapchain') {
    return targets.outputTarget;
  }
  if (name === 'scene-depth' || name === 'depth') {
    return targets.sceneDepth;
  }
  return targets.extras?.[name];
}

function resolveNamedTexture(
  name: string,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
): KernelGraphTextureHandle | undefined {
  const canonical = registry.resolveAliasedName(name);
  return handles.textures.get(canonical) ?? resolvePipelineTarget(canonical, targets);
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

function registerWorkGraphHandles(
  featureId: string,
  works: readonly RenderFeatureWork[],
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<InstalledGraphHandles, KernelError> {
  const textures = new Map<string, KernelGraphTextureHandle>();
  const buffers = new Map<string, KernelGraphBufferHandle>();

  for (const work of works) {
    for (const r of work.resources) {
      if (
        (r.kind === 'graph-texture' || r.kind === 'texture' || r.kind === 'scene-noise') &&
        !textures.has(r.name)
      ) {
        const owned = registry.textures.get(r.name);
        if (owned !== undefined) {
          const imported = builder.importTexture(
            `${featureId}.${r.name}`,
            { format: owned.format, width: owned.width, height: owned.height },
            () => registry.textures.get(r.name)?.id ?? owned.id,
          );
          if (!imported.ok) return imported;
          textures.set(r.name, imported.value);
          if (owned.materialSource === true) {
            targets.setExtra?.(
              `${FEATURE_MATERIAL_TEXTURE_PREFIX}${featureId}/${r.name}`,
              imported.value,
            );
          }
        } else if (r.kind === 'graph-texture') {
          const texture = createGraphTextureForResource(featureId, r, builder);
          if (!texture.ok) return texture;
          textures.set(r.name, texture.value);
        }
      } else if (r.kind === 'buffer' && !buffers.has(r.name)) {
        const owned = registry.buffers.get(r.name);
        if (owned === undefined) continue;
        const impRes = builder.importBuffer(
          `${featureId}.${r.name}`,
          () => registry.buffers.get(r.name)?.id ?? owned.id,
        );
        if (!impRes.ok) return impRes;
        buffers.set(r.name, impRes.value);
      } else if (r.kind === 'scene-sdf' && !buffers.has(r.name)) {
        const sdf = registry.sceneSdf.get(r.name);
        if (sdf === undefined) continue;
        const impRes = builder.importBuffer(
          `${featureId}.${r.name}`,
          () => registry.sceneSdf.get(r.name)?.outputBuf ?? sdf.outputBuf,
        );
        if (!impRes.ok) return impRes;
        buffers.set(r.name, impRes.value);
      }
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
  targets: KernelPipelineTargets,
): void {
  const buf = registry.buffers.get(resourceName);
  if (buf !== undefined) {
    b.bindBuffer(binding, buf.id, offset ?? 0);
    return;
  }
  const sdf = registry.sceneSdf.get(resourceName);
  if (sdf !== undefined) {
    b.bindBuffer(binding, sdf.outputBuf, offset ?? 0);
    return;
  }
  const tex = resolveNamedTexture(resourceName, registry, handles, targets);
  if (tex !== undefined) {
    res.bindTexture(b, binding, tex);
    return;
  }
  const smp = registry.samplers.get(resourceName);
  if (smp !== undefined) {
    b.bindSampler(binding, smp.id);
  }
}

function collectComputePassAccesses(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'compute' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
): {
  readonly bindingNames: readonly string[];
  readonly bufferReads: KernelGraphBufferHandle[];
  readonly bufferWrites: KernelGraphBufferHandle[];
  readonly textureReads: KernelGraphTextureHandle[];
  readonly textureWrites: KernelGraphTextureHandle[];
} {
  const bindingNameSet = new Set<string>([pass.bindings]);
  const bufReadSet = new Set<KernelGraphBufferHandle>();
  const bufWriteSet = new Set<KernelGraphBufferHandle>();
  const texReadSet = new Set<KernelGraphTextureHandle>();
  const texWriteSet = new Set<KernelGraphTextureHandle>();

  for (const d of pass.dispatches) {
    if (d.bindings !== undefined) bindingNameSet.add(d.bindings);
    if (d.kind === 'indirect') {
      const h = handles.buffers.get(d.resource);
      if (h !== undefined) bufReadSet.add(h);
    }
  }

  const storageTexBindings = detectStorageWriteBindings(live.computePrograms.get(pass.program));
  for (const bName of bindingNameSet) {
    const decl = live.computeBindings.get(bName);
    if (decl === undefined) continue;
    for (const entry of decl.entries) {
      const bufHandle = handles.buffers.get(entry.resource);
      if (bufHandle !== undefined) {
        bufReadSet.add(bufHandle);
        bufWriteSet.add(bufHandle);
        continue;
      }
      const texHandle = resolveNamedTexture(entry.resource, registry, handles, targets);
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
): void {
  for (const d of passDecl.dispatches) {
    const shaderId = registry.resolveComputeShader(passDecl.program, d.entryPoint);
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
      const indBuf = registry.buffers.get(d.resource);
      if (indBuf !== undefined) {
        passEncoder.dispatchIndirect(shaderId, bgId, indBuf.id, d.offset);
      }
    }
  }
}

function installComputePass(
  featureId: string,
  passKey: string,
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'compute' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  const accesses = collectComputePassAccesses(pass, live, registry, handles, targets);
  const builtBindings = new Map<string, BindingSetId>();

  return builder.addComputePass(`${featureId}.${pass.name}`, {
    ...(accesses.bufferReads.length > 0 ? { bufferReads: accesses.bufferReads } : {}),
    ...(accesses.bufferWrites.length > 0 ? { bufferWrites: accesses.bufferWrites } : {}),
    ...(accesses.textureReads.length > 0 ? { textureReads: accesses.textureReads } : {}),
    ...(accesses.textureWrites.length > 0 ? { textureWrites: accesses.textureWrites } : {}),
    when: () => {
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
        const decl = live.computeBindings.get(bName);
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
          );
        }
        builtBindings.set(bName, b.finish());
      }
    },
    encode(passEncoder) {
      const cur = live.passesByKey.get(passKey);
      if (cur === undefined || cur.kind !== 'compute' || cur.enabled === false) return;
      encodeComputeDispatches(passEncoder, cur, registry, builtBindings);
    },
  });
}

function installCopyPass(
  featureId: string,
  passKey: string,
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'copy' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  for (let i = 0; i < pass.copies.length; i += 1) {
    const copy = pass.copies[i];
    if (copy === undefined) continue;
    const src = handles.buffers.get(copy.source);
    const dst = handles.buffers.get(copy.destination);
    if (src === undefined || dst === undefined) continue;
    const copyIndex = i;
    const res = builder.addCopyBufferPass(`${featureId}.${pass.name}.copy.${i}`, {
      source: src,
      sourceOffset: copy.sourceOffset ?? 0,
      destination: dst,
      destinationOffset: copy.destinationOffset ?? 0,
      byteLength: copy.size,
      when: () => {
        const cur = live.passesByKey.get(passKey);
        if (cur === undefined || cur.kind !== 'copy' || cur.enabled === false) return false;
        return cur.copies[copyIndex]?.enabled !== false;
      },
    });
    if (!res.ok) return res;
  }

  for (const rb of pass.textureReadbacks ?? []) {
    const targetHandle = resolveNamedTexture(rb.target, registry, handles, targets);
    if (targetHandle === undefined) continue;
    const ticketId = allocateBridgeReadbackTicket();
    live.textureReadbacks.push({ name: rb.name, target: rb.target, ticketId });
    const rbRes = builder.addReadbackPass(`${featureId}.${pass.name}.readback.${rb.name}`, {
      source: targetHandle,
      ticketId,
      when: () => {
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
  targets: KernelPipelineTargets,
): boolean {
  if (ArrayBuffer.isView(val)) {
    if (val.byteLength === 0) return false;
    const u = res.writeUniform(toUint8View(val));
    b.bindUniformSlice(slot, u.offset, u.length);
    return true;
  }
  if (typeof val === 'string') {
    const buf = registry.buffers.get(val);
    if (buf !== undefined) {
      b.bindBuffer(slot, buf.id, 0);
      return true;
    }
    const tex = resolveNamedTexture(val, registry, handles, targets);
    if (tex !== undefined) {
      res.bindTexture(b, slot, tex);
      return true;
    }
    const smp = registry.samplers.get(val);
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
  targets: KernelPipelineTargets,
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
      );
    }
  }
}

function bindGraphicsBufferList(
  b: BindingSetBuilder,
  list: readonly unknown[],
  registry: FeatureBridgeResourceRegistry,
): void {
  for (const raw of list) {
    const bb = raw as { readonly binding?: number; readonly resource?: string };
    if (typeof bb.binding !== 'number' || typeof bb.resource !== 'string') continue;
    const buf = registry.buffers.get(bb.resource);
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

function buildFeatureViewUboBytes(
  frame: KernelStandardPipelineFrame,
  translucentSlot: number,
  fog: LiveFeatureFogState | undefined,
): Uint8Array {
  const f32 = new Float32Array(FEATURE_VIEW_UBO_FLOATS);
  const revVp = new Float32Array(frame.camera.viewProj);
  for (let c = 0; c < 4; c += 1) {
    revVp[c * 4 + 2] = (revVp[c * 4 + 3] ?? 0) - (revVp[c * 4 + 2] ?? 0);
  }
  const invRevVp = kernelMat4Invert(revVp, new Float32Array(16));
  f32.set(revVp, 0);
  f32[19] = frame.width;
  f32[24] = frame.camera.position[0];
  f32[25] = frame.camera.position[1];
  f32[26] = frame.camera.position[2];
  f32[27] = frame.height;
  f32.set(invRevVp, 44);
  f32[228] = 0.1;
  f32[229] = 1000;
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
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

const SHADOW_CASTER_FALLBACK_BYTES = new Uint8Array(80);

function bindViewGroup0Resources(
  b: BindingSetBuilder,
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  values: Readonly<Record<string, unknown>>,
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
  sampledDepthOverride?: KernelGraphTextureHandle,
): void {
  const progDecl = live.graphicsPrograms.get(decl.program);
  const compiledProg = registry.graphicsPrograms.get(decl.program);
  const viewBytes = buildFeatureViewUboBytes(frame, resolveTranslucentFogSlot(progDecl), live.fog);
  const slice = res.writeUniform(viewBytes);
  b.bindUniformSlice(0, slice.offset, slice.length);
  const wantsSceneDepth =
    compiledProg !== undefined
      ? compiledProg.usesSceneDepthBinding
      : typeof values.sceneDepthBinding === 'number' ||
        decl.logicalTargets?.sceneDepth !== undefined;
  if (wantsSceneDepth) {
    const depthSlot = typeof values.sceneDepthBinding === 'number' ? values.sceneDepthBinding : 1;
    const depthTargetName = decl.logicalTargets?.sceneDepth ?? 'depth';
    const depthTex =
      sampledDepthOverride ?? resolveNamedTexture(depthTargetName, registry, handles, targets);
    if (depthTex !== undefined) res.bindTexture(b, depthSlot, depthTex);
  }
  if (compiledProg?.usesShadowCasterUniform === true) {
    const sc = res.writeUniform(SHADOW_CASTER_FALLBACK_BYTES);
    b.bindUniformSlice(7, sc.offset, sc.length);
  }
  if (compiledProg?.usesAtmosphereBindings === true) {
    const fb = registry.ensureViewAtmosphereFallbacks();
    if (fb !== undefined) {
      b.bindTexture(3, fb.depthArrayTex);
      b.bindSampler(4, fb.compSampler);
      b.bindTexture(16, fb.float2dTex);
      b.bindSampler(17, frame.postSampler);
      b.bindTexture(18, fb.float2dTex);
      b.bindTexture(19, fb.float2dTex);
      b.bindTexture(20, fb.float3dTex);
      b.bindTexture(21, fb.float3dTex);
      b.bindTexture(23, fb.float2dTex);
      b.bindBuffer(25, fb.storageBuf, 0);
    }
  }
}

function packFeatureMaterialUboBytes(mat: LiveFeatureMaterialValues | undefined): Uint8Array {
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
  for (const entry of compiledProg.group1Bindings) {
    if (entry.kind === 'uniform') {
      const slice = res.writeUniform(packFeatureMaterialUboBytes(mat));
      b.bindUniformSlice(entry.binding, slice.offset, slice.length);
    } else if (entry.kind === 'sampler') {
      b.bindSampler(entry.binding, frame.postSampler);
    } else if (entry.kind === 'texture-2d' && fb !== undefined) {
      b.bindTexture(entry.binding, fb.white2dTex);
    } else if (entry.kind === 'texture-2d-array' && fb !== undefined) {
      b.bindTexture(entry.binding, fb.white2dArrayTex);
    } else if (entry.kind === 'texture-3d' && fb !== undefined) {
      b.bindTexture(entry.binding, fb.float3dTex);
    } else if (entry.kind === 'storage' && fb !== undefined) {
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
  if (group !== 1 || compiledProg === undefined || compiledProg.group1Bindings.length === 0) {
    return false;
  }
  const materialHandle = extractMaterialHandleFromBindingValues(values);
  const onlyDefaultKeys = Object.keys(values).every((k) => k === 'group' || k === 'material');
  if (materialHandle === undefined && !onlyDefaultKeys) return false;
  bindMaterialGroup1Resources(b, materialHandle ?? 0, compiledProg, live, frame, res, registry);
  return true;
}

function buildGraphicsBindingSet(
  decl: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  live: LiveGeneralPlanState,
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
  sampledDepthOverride?: KernelGraphTextureHandle,
): BuiltGraphicsBinding {
  const values = decl.values as Readonly<Record<string, unknown>>;
  const group = typeof values.group === 'number' ? values.group : 0;
  const b = res.beginBindingSet();
  let usedSlot = 0;

  if (Array.isArray(values.entries)) {
    bindExplicitGraphicsEntries(b, res, values.entries, registry, handles, targets);
    return { group, setId: b.finish() };
  }
  const compiledProg = registry.graphicsPrograms.get(decl.program);
  if (tryBindMaterialGroup1(group, b, values, compiledProg, live, frame, res, registry)) {
    return { group, setId: b.finish() };
  }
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
      sampledDepthOverride,
    );
    return { group, setId: b.finish() };
  }
  if (Array.isArray(values.bufferBindings)) {
    bindGraphicsBufferList(b, values.bufferBindings, registry);
  }
  for (const [key, targetName] of Object.entries(decl.logicalTargets ?? {})) {
    const tex = resolveNamedTexture(targetName, registry, handles, targets);
    if (tex === undefined) continue;
    const resolved = resolveSlotFromKey(key, usedSlot);
    res.bindTexture(b, resolved.slot, tex);
    if (!resolved.explicit) usedSlot += 1;
  }
  for (const [key, val] of Object.entries(values)) {
    if (key === 'group' || key === 'bufferBindings' || key === 'entries') continue;
    const resolved = resolveSlotFromKey(key, usedSlot);
    if (bindGraphicsEntryValue(b, res, frame, resolved.slot, val, registry, handles, targets)) {
      if (!resolved.explicit) usedSlot += 1;
    }
  }
  return { group, setId: b.finish() };
}

function collectRasterAttachments(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
): {
  readonly colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[];
  readonly depthAttachment: KernelGraphDepthAttachment<KernelStandardPipelineFrame> | undefined;
  readonly writeHandles: ReadonlySet<KernelGraphTextureHandle>;
} {
  const colorAttachments: KernelGraphColorAttachment<KernelStandardPipelineFrame>[] = [];
  const writeHandles = new Set<KernelGraphTextureHandle>();
  for (const ca of pass.colorAttachments) {
    const tex = resolveNamedTexture(ca.target, registry, handles, targets);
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
    const depthTex = resolveNamedTexture(d.target, registry, handles, targets);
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
): void {
  for (const targetName of Object.values(bDecl.logicalTargets ?? {})) addTex(targetName);
  const vals = bDecl.values as Readonly<Record<string, unknown>>;
  if (Array.isArray(vals.entries)) {
    for (const raw of vals.entries) {
      const rName = (raw as { readonly resource?: unknown }).resource;
      if (typeof rName !== 'string') continue;
      const bh = handles.buffers.get(rName);
      if (bh !== undefined) bufReads.add(bh);
      else addTex(rName);
    }
  }
  if (Array.isArray(vals.bufferBindings)) {
    for (const raw of vals.bufferBindings) {
      const rName = (raw as { readonly resource?: unknown }).resource;
      if (typeof rName !== 'string') continue;
      const bh = handles.buffers.get(rName);
      if (bh !== undefined) bufReads.add(bh);
    }
  }
  for (const val of Object.values(vals)) {
    if (typeof val !== 'string') continue;
    const bh = handles.buffers.get(val);
    if (bh !== undefined) bufReads.add(bh);
    else addTex(val);
  }
}

function collectRasterReads(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  targets: KernelPipelineTargets,
  writeHandles: ReadonlySet<KernelGraphTextureHandle>,
): {
  readonly reads: KernelGraphTextureHandle[];
  readonly bufferReads: KernelGraphBufferHandle[];
} {
  const texReads = new Set<KernelGraphTextureHandle>();
  const bufReads = new Set<KernelGraphBufferHandle>();
  const addTex = (name: string) => {
    const h = resolveNamedTexture(name, registry, handles, targets);
    if (h !== undefined && !writeHandles.has(h)) texReads.add(h);
  };
  for (const st of pass.sampledTargets ?? []) {
    if (typeof st === 'string') addTex(st);
  }
  for (const draw of pass.draws) {
    if (draw.draw.kind === 'draw-indirect' || draw.draw.kind === 'draw-indexed-indirect') {
      const h = handles.buffers.get(draw.draw.resource);
      if (h !== undefined) bufReads.add(h);
    }
    for (const bName of draw.bindings) {
      const bDecl = live.graphicsBindings.get(bName);
      if (bDecl !== undefined) collectBindingReads(bDecl, handles, bufReads, addTex);
    }
  }
  return { reads: [...texReads], bufferReads: [...bufReads] };
}

function bindDrawGeometryBuffers(
  passEncoder: KernelGraphRasterEncoder,
  draw: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>['draws'][number],
  registry: FeatureBridgeResourceRegistry,
): void {
  for (const vb of draw.vertexData) {
    const geom = registry.geometryBuffers.get(vb.resource);
    if (geom !== undefined) {
      passEncoder.setVertexBuffer(vb.slot, geom.bufferId, geom.offset);
      continue;
    }
    const buf = registry.buffers.get(vb.resource);
    if (buf !== undefined) passEncoder.setVertexBuffer(vb.slot, buf.id, 0);
  }
  if (draw.indexData === undefined) return;
  const geom = registry.geometryBuffers.get(draw.indexData.resource);
  const isUint32 = draw.indexData.format === 'uint32';
  if (geom !== undefined) {
    passEncoder.setIndexBuffer(geom.bufferId, isUint32, geom.offset);
    return;
  }
  const buf = registry.buffers.get(draw.indexData.resource);
  if (buf !== undefined) passEncoder.setIndexBuffer(buf.id, isUint32, 0);
}

function issueDrawCommand(
  passEncoder: KernelGraphRasterEncoder,
  cmd: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>['draws'][number]['draw'],
  registry: FeatureBridgeResourceRegistry,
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
  } else {
    const indBuf = registry.buffers.get(cmd.resource);
    if (indBuf !== undefined) passEncoder.drawIndirect(indBuf.id, cmd.offset ?? 0);
  }
}

function encodeRasterDraws(
  passEncoder: KernelGraphRasterEncoder,
  passDecl: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  registry: FeatureBridgeResourceRegistry,
  builtBindings: ReadonlyMap<string, BuiltGraphicsBinding>,
): void {
  const passAttachmentId = passDecl.depthStencilAttachment !== undefined ? 2 : 1;
  for (const draw of passDecl.draws) {
    if (draw.enabled === false) continue;
    const prog = registry.graphicsPrograms.get(draw.program);
    if (prog === undefined) continue;
    passEncoder.setShaderPipeline(prog.shaderId, 0, passAttachmentId, 0);
    for (const bName of draw.bindings) {
      const built = builtBindings.get(bName);
      if (built !== undefined) passEncoder.setBindGroup(built.group, built.setId);
    }
    bindDrawGeometryBuffers(passEncoder, draw, registry);
    issueDrawCommand(passEncoder, draw.draw, registry);
  }
}

function installRasterPass(
  featureId: string,
  passKey: string,
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  handles: InstalledGraphHandles,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  const { colorAttachments, depthAttachment, writeHandles } = collectRasterAttachments(
    pass,
    registry,
    handles,
    targets,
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
    const copyTexRes = builder.createTexture(`${featureId}.${pass.name}.sampled-depth`, {
      format: 'depth32float',
    });
    if (!copyTexRes.ok) return copyTexRes;
    const copyPassRes = builder.addCopyTexturePass(`${featureId}.${pass.name}.copy-depth`, {
      source: depthAttachment.target,
      destination: copyTexRes.value,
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
  );
  if (sampledDepthOverride !== undefined) reads.push(sampledDepthOverride);
  const builtBindings = new Map<string, BuiltGraphicsBinding>();

  return builder.addRasterPass(`${featureId}.${pass.name}`, {
    colorAttachments,
    ...(depthAttachment === undefined ? {} : { depthAttachment }),
    ...(reads.length > 0 ? { reads } : {}),
    ...(bufferReads.length > 0 ? { bufferReads } : {}),
    when: () => {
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
          const bDecl = live.graphicsBindings.get(bName);
          if (bDecl === undefined) continue;
          builtBindings.set(
            bName,
            buildGraphicsBindingSet(
              bDecl,
              live,
              frame,
              res,
              registry,
              handles,
              targets,
              sampledDepthOverride,
            ),
          );
        }
      }
    },
    encode(passEncoder) {
      const cur = live.passesByKey.get(passKey);
      if (cur === undefined || cur.kind !== 'raster' || cur.enabled === false) return;
      encodeRasterDraws(passEncoder, cur, registry, builtBindings);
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

export function installGeneralFeatureWork(
  featureId: string,
  live: LiveGeneralPlanState,
  registry: FeatureBridgeResourceRegistry,
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: KernelPipelineTargets,
): Result<void, KernelError> {
  live.textureReadbacks = [];
  const handlesRes = registerWorkGraphHandles(featureId, live.works, registry, builder, targets);
  if (!handlesRes.ok) return handlesRes;
  const handles = handlesRes.value;

  const installedSdf = new Set<string>();
  for (const work of live.works) {
    for (const r of work.resources) {
      if (r.kind !== 'scene-sdf' || installedSdf.has(r.name)) continue;
      installedSdf.add(r.name);
      const sdfRes = installSceneSdfComposePass(featureId, r.name, registry, handles, builder);
      if (!sdfRes.ok) return sdfRes;
    }
  }

  for (let wi = 0; wi < live.works.length; wi += 1) {
    const work = live.works[wi];
    if (work === undefined) continue;
    for (let pi = 0; pi < work.passes.length; pi += 1) {
      const pass = work.passes[pi];
      if (pass === undefined) continue;
      const key = passScopeKey(wi, pi, pass.name);
      let res: Result<void, KernelError> = ok(undefined);
      if (pass.kind === 'compute') {
        res = installComputePass(featureId, key, pass, live, registry, handles, builder, targets);
      } else if (pass.kind === 'copy') {
        res = installCopyPass(featureId, key, pass, live, registry, handles, builder, targets);
      } else if (pass.kind === 'raster') {
        res = installRasterPass(featureId, key, pass, live, registry, handles, builder, targets);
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
    const buf = registry.buffers.get(rb.resource);
    if (buf !== undefined) {
      out.push({ resource: rb.resource, bufferId: buf.id, size: buf.size, tag: rb.tag });
    }
  }
  return out;
}
