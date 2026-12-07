// Bridge adapting declarative `@forgeax/engine-render` `RenderFeature<FrameData>` instances
// onto `KernelRenderFeature<KernelStandardPipelineFrame>` so user-authored engine RenderFeatures
// (fullscreen post passes, compute passes, storage buffers, multi-pass intermediate targets,
// custom draw passes, and texture/buffer readbacks) execute cleanly on any RenderKernel backend
// (Metal, DX12, Vulkan, Dawn WebGPU, WebGL2 WASM).

import type { World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  err,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelRenderFeatureStage,
  type KernelStandardPipelineFrame,
  ok,
  type SamplerId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Fog } from '../components/fog';
import { PostProcessParams } from '../components/post-process-params';
import type {
  RenderFeatureFullscreenProgramDeclaration,
  RenderFeaturePassDeclaration,
  RenderFeaturePlan,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from '../features/plan';
import type {
  RenderFeature,
  RenderFeatureDiagnostics,
  RenderFeaturePlacement,
} from '../features/types';
import {
  type AdaptedTextureReadbackTicket,
  type CompiledFullscreenProgramState,
  installFullscreenProgramPass,
  installGeneralFeatureWork,
  type LiveFeatureFogState,
  type LiveGeneralPlanState,
  passScopeKey,
  resolvePlanReadbackBuffers,
} from './feature-bridge-passes';
import {
  type AdaptRenderFeatureOptions,
  canAdaptRenderFeaturesToKernel,
  type FeatureBridgeBufferReader,
  isKernelAdaptableRenderFeature,
  isKernelAdaptableRenderFeaturePlan,
  KERNEL_ADAPTABLE_FEATURE_KEY,
  resolveShaderFromRegistry,
  type WorldShaderRegistryLike,
} from './feature-bridge-predicates';
import {
  FeatureBridgeResourceRegistry,
  preparedGraphTextureAlias,
} from './feature-bridge-resources';

export interface AdaptedRenderFeatureRuntime {
  readonly identity: string;
  readonly stage: KernelRenderFeatureStage;
  readonly kernelFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  prepareForFrame(world: World, frameNumber: number, width: number, height: number): boolean;
  notifySubmitted(): void;
  isFailed(): boolean;
  getDiagnostics(order: number): RenderFeatureDiagnostics;
  getBufferId?(name: string): BufferId | undefined;
  getTextureId?(name: string): TextureId | undefined;
  getMaterialTextureId?(name: string): TextureId | undefined;
  pendingTextureReadbacks?(): readonly AdaptedTextureReadbackTicket[];
  resolveBufferReadbacks?(reader: FeatureBridgeBufferReader): Promise<void>;
  dispose(): void;
}

function rewriteDepthReadsToReverseZ(source: string): string {
  const decl = /var\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*texture_depth_2d\b/.exec(source);
  if (decl === null || decl[1] === undefined) return source;
  const depthVar = decl[1];
  const callRe = new RegExp(
    `\\b(textureSample|textureSampleLevel|textureLoad)\\s*\\(\\s*${depthVar}\\s*,`,
    'g',
  );
  let out = '';
  let cursor = 0;
  let match = callRe.exec(source);
  while (match !== null) {
    const start = match.index;
    const openParen = source.indexOf('(', start);
    let depth = 1;
    let i = openParen + 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) break;
    out += `${source.slice(cursor, start)}(1.0 - ${source.slice(start, i)})`;
    cursor = i;
    callRe.lastIndex = i;
    match = callRe.exec(source);
  }
  return cursor === 0 ? source : out + source.slice(cursor);
}

function normalizeFullscreenShaderGroups(source: string): string {
  const withGroups = /@group\s*\(\s*0\s*\)/.test(source)
    ? source
    : source.replace(/@group\s*\(\s*1\s*\)/g, '@group(0)');
  return rewriteDepthReadsToReverseZ(withGroups);
}

function hasUsedDepthSamplerSlot(source: string): boolean {
  const m = /@binding\s*\(\s*[34]\s*\)\s*var\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*sampler\b/.exec(
    source,
  );
  if (m === null || m[1] === undefined) return false;
  const uses = source.match(new RegExp(`\\b${m[1]}\\b`, 'g'));
  return uses !== null && uses.length > 1;
}

function readWorldPostProcessParams(world: World, identity: string): Uint8Array | undefined {
  const q = world.query({ read: [PostProcessParams] });
  if (!q.ok) return undefined;
  let found: Uint8Array | undefined;
  q.value.forEach((row) => {
    if (found !== undefined) return;
    const p = row.get(PostProcessParams);
    if (p.shader === identity && p.data.byteLength > 0) {
      found = p.data;
    }
  });
  return found;
}

function mapPlacementToKernelStage(
  placement: RenderFeaturePlacement | undefined,
  fullscreenStage?: 'before-temporal' | 'before-output' | 'after-output',
): KernelRenderFeatureStage {
  if (fullscreenStage === 'before-temporal' || fullscreenStage === 'before-output') {
    return 'before-post';
  }
  if (fullscreenStage === 'after-output') return 'post';
  switch (placement) {
    case 'environment':
      return 'environment';
    case 'after-depth':
      return 'after-depth';
    case 'before-medium':
      return 'before-medium';
    case 'scene':
      return 'scene';
    case 'after-tonemap':
      return 'after-tonemap';
    default:
      return 'post';
  }
}

function resolveStageColorFormat(
  stage: KernelRenderFeatureStage,
  hdrFormat: GPUTextureFormat,
): GPUTextureFormat {
  if (
    stage === 'environment' ||
    stage === 'before-opaque' ||
    stage === 'after-depth' ||
    stage === 'after-opaque' ||
    stage === 'before-medium' ||
    stage === 'before-transparent' ||
    stage === 'after-transparent' ||
    stage === 'scene' ||
    stage === 'before-post'
  ) {
    return hdrFormat;
  }
  return 'rgba8unorm';
}

function extractFullscreenDeclarations(
  plan: RenderFeaturePlan,
): readonly RenderFeatureFullscreenProgramDeclaration[] {
  const out: RenderFeatureFullscreenProgramDeclaration[] = [];
  for (const w of plan.work) {
    for (const r of w.resources) {
      if (r.kind === 'fullscreen-program') out.push(r);
    }
  }
  return out;
}

function planSignatureForFullscreen(
  decls: readonly RenderFeatureFullscreenProgramDeclaration[],
): string {
  return decls.map((d) => `${d.name}:${d.stage ?? ''}:${d.source.length}`).join('|');
}

function passStructuralSignature(pass: RenderFeaturePassDeclaration): string {
  if (pass.kind === 'compute') {
    return `compute:${pass.name}:${pass.program}:${pass.bindings}:${pass.dispatches.length}`;
  }
  if (pass.kind === 'copy') {
    const copies = pass.copies.map((c) => `${c.source}->${c.destination}:${c.size}`).join(',');
    const rbs = (pass.textureReadbacks ?? []).map((r) => `${r.name}@${r.target}`).join(',');
    return `copy:${pass.name}:${copies}:${rbs}`;
  }
  if (pass.kind === 'raster') {
    const ca = pass.colorAttachments.map((a) => `${a.target}:${a.loadOp}:${a.storeOp}`).join(',');
    const da = pass.depthStencilAttachment?.target ?? '';
    const draws = pass.draws.map((d) => `${d.program}:${d.draw.kind}`).join(',');
    return `raster:${pass.name}:[${ca}]:${da}:[${draws}]`;
  }
  return `${pass.kind}:${pass.name}`;
}

function buildGeneralPlanTopologySignature(
  works: readonly RenderFeatureWork[],
  featureIdentity: string,
): string {
  const parts: string[] = [];
  for (const work of works) {
    const scope = work.scope === 'frame' ? 'frame' : `view:${work.scope.view}`;
    parts.push(`@${scope}:${work.placement ?? ''}`);
    for (const r of work.resources) {
      if (r.kind === 'graph-texture') {
        const s = r.descriptor.size;
        parts.push(
          `gt:${r.name}:${r.descriptor.format}:${s.width}x${s.height}x${s.depthOrArrayLayers}`,
        );
      } else if (r.kind === 'buffer') {
        parts.push(`buf:${r.name}:${r.size}:${r.allocationKey ?? ''}`);
      } else if (r.kind === 'texture') {
        parts.push(`tex:${r.name}:${r.format}:${r.width}x${r.height}`);
      } else if (r.kind === 'texture-alias') {
        parts.push(`alias:${r.name}->${r.resource}`);
      } else if (r.kind === 'prepared-gpu-resource') {
        const target = preparedGraphTextureAlias(r, featureIdentity);
        if (target !== undefined) parts.push(`alias:${r.name}->${target}`);
      } else if (r.kind === 'scene-sdf') {
        parts.push(`sdf:${r.name}`);
      }
    }
    for (const p of work.passes) {
      parts.push(passStructuralSignature(p));
    }
  }
  return parts.join('|');
}

function buildLivePlanMaps(
  works: readonly RenderFeatureWork[],
): Omit<LiveGeneralPlanState, 'textureReadbacks'> {
  const computeBindings = new Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-bindings' }>
  >();
  const graphicsBindings = new Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>
  >();
  const computePrograms = new Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }>
  >();
  const graphicsPrograms = new Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>
  >();
  const passesByKey = new Map<string, RenderFeaturePassDeclaration>();
  for (let wi = 0; wi < works.length; wi += 1) {
    const work = works[wi];
    if (work === undefined) continue;
    for (const r of work.resources) {
      if (r.kind === 'compute-bindings') computeBindings.set(r.name, r);
      else if (r.kind === 'graphics-bindings') graphicsBindings.set(r.name, r);
      else if (r.kind === 'compute-program') computePrograms.set(r.name, r);
      else if (r.kind === 'graphics-program') graphicsPrograms.set(r.name, r);
    }
    for (let pi = 0; pi < work.passes.length; pi += 1) {
      const p = work.passes[pi];
      if (p !== undefined) passesByKey.set(passScopeKey(wi, pi, p.name), p);
    }
  }
  return {
    works,
    computeBindings,
    graphicsBindings,
    computePrograms,
    graphicsPrograms,
    passesByKey,
  };
}

function readWorldFeatureFog(world: World): LiveFeatureFogState | undefined {
  let out: LiveFeatureFogState | undefined;
  const q = world.query({ read: [Fog] });
  if (!q.ok) return undefined;
  q.value.forEach((row) => {
    if (out !== undefined) return;
    const f = row.get(Fog);
    out = {
      color: [f.color[0] ?? 0, f.color[1] ?? 0, f.color[2] ?? 0],
      density: f.density,
      heightFalloff: f.heightFalloff,
      maxOpacity: f.maxOpacity,
    };
  });
  return out;
}

function resolveShaderFromWorldAssets(world: World, identifier: string): string | undefined {
  const reg = (world.assets as { readonly shaderRegistry?: WorldShaderRegistryLike } | undefined)
    ?.shaderRegistry;
  return resolveShaderFromRegistry(reg, identifier);
}

function validateFeatureWorkPlan(
  works: readonly RenderFeatureWork[],
  resolveShaderSource: (identifier: string) => string | undefined,
):
  | {
      readonly code: string;
      readonly shader?: string;
      readonly program?: string;
      readonly message: string;
    }
  | undefined {
  const declaredGraphics = new Set<string>();
  for (const w of works) {
    for (const r of w.resources) {
      if (r.kind !== 'graphics-program') continue;
      declaredGraphics.add(r.name);
      const inline = r.program.shader.includes('@vertex') || r.program.shader.includes('@fragment');
      if (!inline && resolveShaderSource(r.program.shader) === undefined) {
        return {
          code: 'material-shader-not-found',
          shader: r.program.shader,
          message: `material shader not found: ${r.program.shader}`,
        };
      }
    }
    for (const p of w.passes) {
      if (p.kind !== 'raster') continue;
      for (const d of p.draws) {
        if (d.enabled !== false && !declaredGraphics.has(d.program)) {
          return {
            code: 'render-feature-stage-failed',
            program: d.program,
            message: `undeclared graphics program: ${d.program}`,
          };
        }
      }
    }
  }
  return undefined;
}

function resolvePlanStage(
  featurePlacement: RenderFeaturePlacement | undefined,
  works: readonly RenderFeatureWork[],
  fullscreenDecls: readonly RenderFeatureFullscreenProgramDeclaration[],
): KernelRenderFeatureStage {
  const workPlacement = works.find((w) => w.placement !== undefined)?.placement;
  const firstStage = fullscreenDecls[0]?.stage;
  return mapPlacementToKernelStage(workPlacement ?? featurePlacement, firstStage);
}

/**
 * Adapts a declarative `@forgeax/engine-render` `RenderFeature<FrameData>` (fullscreen post
 * passes, compute passes, storage buffers, multi-pass intermediate render targets, custom draw
 * passes, buffer/texture readbacks) into a `KernelRenderFeature<KernelStandardPipelineFrame>`
 * executing directly inside `KernelRenderGraph`.
 */
function adaptRenderFeatureToKernelImpl<FrameData>(
  feature: RenderFeature<FrameData>,
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  options?: AdaptRenderFeatureOptions,
): AdaptedRenderFeatureRuntime {
  let activeStage = mapPlacementToKernelStage(feature.placement);
  let lastData: FrameData | undefined;
  let lastSourceFeedback: unknown;
  let lastFullscreenSignature = '';
  let lastGeneralSignature = '';
  let featureFailed = false;
  let latestError: unknown;
  let lastPlanReadbacks: readonly { readonly resource: string; readonly tag: unknown }[] = [];
  const outputFormat: GPUTextureFormat = options?.outputFormat ?? 'bgra8unorm';
  const compiledPrograms = new Map<string, CompiledFullscreenProgramState>();
  let orderedPrograms: CompiledFullscreenProgramState[] = [];
  const registry = new FeatureBridgeResourceRegistry(assets);
  const liveGeneral: LiveGeneralPlanState = {
    works: [],
    computeBindings: new Map(),
    graphicsBindings: new Map(),
    computePrograms: new Map(),
    graphicsPrograms: new Map(),
    passesByKey: new Map(),
    textureReadbacks: [],
  };

  let nearestDepthSampler: SamplerId | undefined;
  const getDepthSampler = (): SamplerId | undefined => {
    if (nearestDepthSampler !== undefined) return nearestDepthSampler;
    const smpRes = assets.createSampler({
      magFilter: 'nearest',
      minFilter: 'nearest',
      mipmapFilter: 'nearest',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      label: `feature.${feature.identity}.depth-nearest`,
    });
    if (smpRes.ok) nearestDepthSampler = smpRes.value;
    return nearestDepthSampler;
  };

  const syncFullscreen = (
    decls: readonly RenderFeatureFullscreenProgramDeclaration[],
    nextStage: KernelRenderFeatureStage,
    targetFormat: GPUTextureFormat,
    worldParams: Uint8Array | undefined,
  ): boolean => {
    const nextSig = planSignatureForFullscreen(decls);
    if (nextSig === lastFullscreenSignature && nextStage === activeStage) {
      for (const d of decls) {
        const state = compiledPrograms.get(d.name);
        if (state !== undefined) {
          state.frameParams = worldParams ?? d.frameParams ?? d.params?.defaultValue;
        }
      }
      return false;
    }
    lastFullscreenSignature = nextSig;
    const nextOrdered: CompiledFullscreenProgramState[] = [];
    for (const d of decls) {
      let existing = compiledPrograms.get(d.name);
      if (existing === undefined || existing.decl.source !== d.source) {
        if (existing !== undefined) assets.destroyShaderProgram(existing.shaderId);
        const normalizedCode = normalizeFullscreenShaderGroups(d.source);
        const reg = assets.registerShaderProgram({
          code: normalizedCode,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: d.fragmentEntryPoint ?? 'fs_main',
          layoutFamilyId: 0,
          colorFormats: [targetFormat],
          label: `feature.${feature.identity}.${d.name}`,
        });
        if (!reg.ok) continue;
        existing = {
          name: d.name,
          shaderId: reg.value,
          decl: d,
          hasDepthSamplerSlot: hasUsedDepthSamplerSlot(normalizedCode),
          frameParams: worldParams ?? d.frameParams ?? d.params?.defaultValue,
        };
        compiledPrograms.set(d.name, existing);
      } else {
        existing.frameParams = worldParams ?? d.frameParams ?? d.params?.defaultValue;
      }
      nextOrdered.push(existing);
    }
    orderedPrograms = nextOrdered;
    return true;
  };

  const syncPlan = (
    plan: RenderFeaturePlan,
    worldParams: Uint8Array | undefined,
    world: World,
  ): boolean => {
    const works = plan.work;
    const fsDecls = extractFullscreenDeclarations(plan);
    const nextStage = resolvePlanStage(feature.placement, works, fsDecls);
    const targetFormat = resolveStageColorFormat(nextStage, hdrFormat);
    const stageChanged = nextStage !== activeStage;

    const resolveShaderSource = (identifier: string): string | undefined =>
      options?.resolveShaderSource?.(identifier) ?? resolveShaderFromWorldAssets(world, identifier);
    const planError = validateFeatureWorkPlan(works, resolveShaderSource);
    if (planError !== undefined) {
      const wasFailed = featureFailed;
      featureFailed = true;
      latestError = planError;
      orderedPrograms = [];
      liveGeneral.works = [];
      options?.onError?.({
        code: 'device-operation-failed',
        message: planError.message,
        detail: { cause: planError },
      });
      return !wasFailed;
    }
    const recovered = featureFailed;
    featureFailed = false;
    latestError = undefined;
    const fsChanged = syncFullscreen(fsDecls, nextStage, targetFormat, worldParams);
    const resChanged = registry.sync(works, {
      featureIdentity: feature.identity,
      defaultColorFormat: targetFormat,
      resolveShaderSource,
      world,
    });
    const nextGeneralSig = buildGeneralPlanTopologySignature(works, feature.identity);
    const generalChanged = nextGeneralSig !== lastGeneralSignature;
    lastGeneralSignature = nextGeneralSig;
    activeStage = nextStage;

    const liveMaps = buildLivePlanMaps(works);
    liveGeneral.works = liveMaps.works;
    liveGeneral.computeBindings = liveMaps.computeBindings;
    liveGeneral.graphicsBindings = liveMaps.graphicsBindings;
    liveGeneral.computePrograms = liveMaps.computePrograms;
    liveGeneral.graphicsPrograms = liveMaps.graphicsPrograms;
    liveGeneral.passesByKey = liveMaps.passesByKey;
    liveGeneral.fog = readWorldFeatureFog(world);
    liveGeneral.resolveMaterial = (handle: number) => {
      const assetsObj = world.assets as
        | {
            readonly read?: (h: number) => {
              readonly ok: boolean;
              readonly value?: { readonly values?: Record<string, unknown> };
            };
          }
        | undefined;
      const res = assetsObj?.read?.(handle);
      if (!res?.ok || res.value?.values === undefined) return undefined;
      const v = res.value.values;
      return {
        baseColor: Array.isArray(v.baseColor) ? (v.baseColor as number[]) : undefined,
        metallic: typeof v.metallic === 'number' ? v.metallic : undefined,
        roughness: typeof v.roughness === 'number' ? v.roughness : undefined,
        emissive: Array.isArray(v.emissive) ? (v.emissive as number[]) : undefined,
        emissiveIntensity:
          typeof v.emissiveIntensity === 'number' ? v.emissiveIntensity : undefined,
      };
    };
    lastPlanReadbacks = plan.readbacks ?? [];
    lastSourceFeedback = plan.sourceFeedback;

    return recovered || stageChanged || fsChanged || resChanged || generalChanged;
  };

  const resolveBufferReadbacks = async (reader: FeatureBridgeBufferReader): Promise<void> => {
    const data = lastData;
    if (data === undefined || feature.onBufferReadback === undefined) return;
    const entries = resolvePlanReadbackBuffers(lastPlanReadbacks, registry);
    for (const entry of entries) {
      try {
        const bytes = await reader(entry.bufferId, entry.size);
        feature.onBufferReadback(data, { tag: entry.tag, bytes });
      } catch (error) {
        feature.onBufferReadback(data, { tag: entry.tag, error });
      }
    }
  };

  const kernelFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: feature.identity,
    get stage() {
      return activeStage;
    },
    ...(feature.dependencies === undefined ? {} : { dependencies: feature.dependencies }),
    install(builder, targets) {
      const hasGeneralPasses = liveGeneral.works.some((w) => w.passes.length > 0);
      if (hasGeneralPasses) {
        const genRes = installGeneralFeatureWork(
          feature.identity,
          liveGeneral,
          registry,
          builder,
          targets,
        );
        if (!genRes.ok) return genRes;
      }
      const targetFormat = resolveStageColorFormat(activeStage, hdrFormat);
      for (const prog of orderedPrograms) {
        const res = installFullscreenProgramPass(
          feature.identity,
          prog,
          targetFormat,
          builder,
          targets,
          getDepthSampler,
        );
        if (!res.ok) return res;
      }
      return ok(undefined);
    },
  };

  return {
    identity: feature.identity,
    get stage() {
      return activeStage;
    },
    kernelFeature,
    prepareForFrame(world: World, frameNumber: number, width: number, height: number): boolean {
      const extRes = feature.extract({
        world,
        frameNumber,
        views: [{ identity: 'main', render: true, frameSize: { width, height } }],
      });
      if (!extRes.ok) return false;
      lastData = extRes.value;
      const resolveShader = (identifier: string): string | undefined =>
        options?.resolveShaderSource?.(identifier) ??
        resolveShaderFromWorldAssets(world, identifier);
      const worldAssets = world.assets as
        | { readonly read?: (handle: number) => unknown }
        | undefined;
      const planRes = feature.plan(extRes.value, {
        frameNumber,
        frame: { frameNumber },
        generation: 1,
        deviceGeneration: 1,
        caps: {
          compute: true,
          storageBuffer: true,
          indirectDraw: true,
          multiDrawIndirect: false,
          timestampQuery: false,
          depthClipControl: false,
          float32Filterable: false,
          textureCompressionBC: false,
          textureCompressionETC2: false,
          textureCompressionASTC: false,
          rayQuery: false,
          backendKind: 'webgpu',
        },
        resolveAsset: (handle: number) =>
          typeof worldAssets?.read === 'function'
            ? worldAssets.read(handle)
            : err({ code: 'asset-missing', message: `missing asset ${handle}` }),
        getFeatureShaderSource: resolveShader,
        materialShaderBindingContract: (shaderId: string) => {
          const wgsl = resolveShader(shaderId);
          if (wgsl !== undefined && /@group\s*\(\s*1\s*\)/.test(wgsl)) {
            const hasDepth = /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*1\s*\)/.test(wgsl);
            return { bindings: hasDepth ? 'render-material-and-scene-depth' : 'render-material' };
          }
          return { bindings: 'view-and-scene-depth' };
        },
        views: [
          {
            identity: 'main',
            render: true,
            width,
            height,
            frame: { frameNumber, width, height },
            targets: [
              { name: 'color', kind: 'color', format: hdrFormat, width, height },
              { name: 'depth', kind: 'depth', format: 'depth32float', width, height },
              { name: 'swapchain', kind: 'swapchain', format: outputFormat, width, height },
            ],
          },
        ],
      } as never);
      if (!planRes.ok) return false;
      const worldParams = readWorldPostProcessParams(world, feature.identity);
      return syncPlan(planRes.value, worldParams, world);
    },
    isFailed(): boolean {
      return featureFailed;
    },
    getDiagnostics(order: number): RenderFeatureDiagnostics {
      return {
        identity: feature.identity,
        order,
        status: featureFailed ? 'failed' : 'active',
        latestError: latestError as RenderFeatureDiagnostics['latestError'],
      };
    },
    notifySubmitted(): void {
      if (lastData !== undefined) {
        feature.onFrameSubmitted?.(lastData);
        feature.onSourceFrameSubmitted?.(lastData, lastSourceFeedback);
        if (options?.readBuffer !== undefined && lastPlanReadbacks.length > 0) {
          void resolveBufferReadbacks(options.readBuffer);
        }
      }
    },
    getBufferId(name: string): BufferId | undefined {
      return registry.buffers.get(name)?.id ?? registry.sceneSdf.get(name)?.outputBuf;
    },
    getTextureId(name: string): TextureId | undefined {
      return registry.textures.get(name)?.id;
    },
    getMaterialTextureId(name: string): TextureId | undefined {
      const texture = registry.textures.get(name);
      return texture?.materialSource === true ? texture.id : undefined;
    },
    pendingTextureReadbacks(): readonly AdaptedTextureReadbackTicket[] {
      return liveGeneral.textureReadbacks;
    },
    resolveBufferReadbacks,
    dispose(): void {
      for (const prog of compiledPrograms.values()) {
        assets.destroyShaderProgram(prog.shaderId);
      }
      if (nearestDepthSampler !== undefined) {
        assets.destroySampler(nearestDepthSampler);
        nearestDepthSampler = undefined;
      }
      registry.dispose();
      compiledPrograms.clear();
      orderedPrograms = [];
      liveGeneral.works = [];
      liveGeneral.textureReadbacks = [];
      lastPlanReadbacks = [];
      lastSourceFeedback = undefined;
      lastData = undefined;
    },
  };
}

/**
 * Adapts a declarative `@forgeax/engine-render` `RenderFeature<FrameData>` (fullscreen post
 * passes, compute passes, storage buffers, multi-pass intermediate render targets, custom draw
 * passes, buffer/texture readbacks) into a `KernelRenderFeature<KernelStandardPipelineFrame>`
 * executing directly inside `KernelRenderGraph`.
 *
 * Also exposes admission predicates (`isAdaptable`, `isPlanAdaptable`, `canAdaptAll`,
 * `ADAPTABLE_KEY`) so hosts such as `kernel-compat-browser-host.ts` can admit non-fullscreen
 * features cleanly without expanding the frozen `@forgeax/engine-render/kernel` top-level surface.
 */
export const adaptRenderFeatureToKernel: typeof adaptRenderFeatureToKernelImpl & {
  readonly isAdaptable: typeof isKernelAdaptableRenderFeature;
  readonly isPlanAdaptable: typeof isKernelAdaptableRenderFeaturePlan;
  readonly canAdaptAll: typeof canAdaptRenderFeaturesToKernel;
  readonly ADAPTABLE_KEY: symbol;
} = Object.assign(adaptRenderFeatureToKernelImpl, {
  isAdaptable: isKernelAdaptableRenderFeature,
  isPlanAdaptable: isKernelAdaptableRenderFeaturePlan,
  canAdaptAll: canAdaptRenderFeaturesToKernel,
  ADAPTABLE_KEY: KERNEL_ADAPTABLE_FEATURE_KEY,
});
