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
import { DirectionalLight } from '../components/directional-light';
import { Fog } from '../components/fog';
import { PostProcessParams } from '../components/post-process-params';
import { Skylight } from '../components/skylight';
import { RenderFeatureCapabilityMissingError } from '../errors/render';
import { renderMaterialContext } from '../extract/material-context';
import type {
  RenderFeatureFullscreenProgramDeclaration,
  RenderFeaturePassDeclaration,
  RenderFeaturePlan,
  RenderFeaturePlanContext,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from '../features/plan';
import type {
  RenderFeature,
  RenderFeatureCapabilityKey,
  RenderFeatureDiagnostics,
  RenderFeaturePlacement,
} from '../features/types';
import { createSceneDataCatalog } from '../temporal/scene-data-catalog';
import {
  type AdaptedTextureReadbackTicket,
  type CompiledFullscreenProgramState,
  installFullscreenProgramPass,
  installGeneralFeatureWork,
  installPreShadowFeatureWork,
  installShadowCasterFeatureWork,
  type LiveFeatureFogState,
  type LiveGeneralPlanState,
  passScopeKey,
  planHasShadowCasters,
  resolvePlanReadbackBuffers,
} from './feature-bridge-passes';
import {
  type AdaptRenderFeatureOptions,
  canAdaptRenderFeaturesToKernel,
  type FeatureBridgeBufferReader,
  isKernelAdaptableRenderFeature,
  isKernelAdaptableRenderFeaturePlan,
  KERNEL_ADAPTABLE_FEATURE_KEY,
  type MaterialParamSchemaEntryLike,
  resolveMaterialManifestInfoFromRegistry,
  resolveShaderFromRegistry,
  type WorldShaderRegistryLike,
} from './feature-bridge-predicates';
import {
  FeatureBridgeResourceRegistry,
  preparedGraphTextureAlias,
  scopedResourceKey,
  workScopeKey,
} from './feature-bridge-resources';

export interface AdaptedFeatureSelectedView {
  readonly position: Float32Array;
  readonly right: Float32Array;
  readonly up: Float32Array;
  readonly viewProjection: Float32Array;
  readonly cullMask?: number | undefined;
}

export interface AdaptedFeatureBatchView {
  readonly identity: string;
  readonly render: boolean;
  readonly width: number;
  readonly height: number;
  readonly selectedView?: AdaptedFeatureSelectedView | undefined;
}

export interface AdaptedFeatureFrameViewContext {
  readonly viewIdentity?: string | undefined;
  readonly renderView?: boolean | undefined;
  readonly selectedView?: AdaptedFeatureSelectedView | undefined;
  readonly publishedData?: unknown;
}

export interface AdaptedRenderFeatureRuntime {
  readonly identity: string;
  readonly stage: KernelRenderFeatureStage;
  readonly kernelFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly preShadowFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  readonly shadowCasterFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  hasShadowCasters?(): boolean;
  prepareForFrame(
    world: World,
    frameNumber: number,
    width: number,
    height: number,
    viewContext?: AdaptedFeatureFrameViewContext,
  ): boolean;
  prepareForBatch?(
    world: World,
    frameNumber: number,
    views: readonly AdaptedFeatureBatchView[],
    publishedData?: unknown,
  ): boolean;
  selectExecution?(runFrameScope: boolean, activeViewIdentity: string | undefined): void;
  getSourceFeedback?():
    | {
        readonly feedback: unknown;
        readonly submission: import('../features/types').RenderFeatureSubmission;
      }
    | undefined;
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

function hasUsedSamplerSlot(source: string): boolean {
  return /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*1\s*\)\s*var\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*sampler\b/.test(
    source,
  );
}

function normalizeFullscreenShaderGroups(source: string): string {
  return /@group\s*\(\s*0\s*\)/.test(source)
    ? source
    : source.replace(/@group\s*\(\s*1\s*\)/g, '@group(0)');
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
  outputFormat: GPUTextureFormat,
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
  return outputFormat;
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
    const extraBindings = new Set<string>();
    const indirectBufs = new Set<string>();
    for (const d of pass.dispatches) {
      if (d.bindings !== undefined) extraBindings.add(d.bindings);
      if (d.kind === 'indirect') indirectBufs.add(d.resource);
    }
    return `compute:${pass.name}:${pass.program}:${pass.bindings}:[${[...extraBindings].sort().join(',')}]:[${[...indirectBufs].sort().join(',')}]`;
  }
  if (pass.kind === 'copy') {
    const copies = pass.copies.map((c) => `${c.source}->${c.destination}`).join(',');
    const rbs = (pass.textureReadbacks ?? []).map((r) => `${r.name}@${r.target}`).join(',');
    return `copy:${pass.name}:${copies}:${rbs}`;
  }
  if (pass.kind === 'raster') {
    const ca = pass.colorAttachments.map((a) => `${a.target}:${a.loadOp}:${a.storeOp}`).join(',');
    const da = pass.depthStencilAttachment?.target ?? '';
    return `raster:${pass.name}:[${ca}]:${da}`;
  }
  if (pass.kind === 'deformation-texture') {
    return `deformation-texture:${pass.name}:${pass.width}x${pass.height}:${pass.vertexCount}:${pass.volume ? 1 : 0}:${pass.bindings}->${pass.destination}`;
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
      } else if (r.kind === 'scene-depth') {
        parts.push(`sd:${r.name}`);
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
  const passWorkScopeByKey = new Map<string, RenderFeatureWork['scope']>();
  for (let wi = 0; wi < works.length; wi += 1) {
    const work = works[wi];
    if (work === undefined) continue;
    const scopeKey = workScopeKey(work.scope);
    for (const r of work.resources) {
      const key = scopedResourceKey(scopeKey, r.name);
      if (r.kind === 'compute-bindings') computeBindings.set(key, r);
      else if (r.kind === 'graphics-bindings') graphicsBindings.set(key, r);
      else if (r.kind === 'compute-program') computePrograms.set(key, r);
      else if (r.kind === 'graphics-program') graphicsPrograms.set(key, r);
    }
    for (let pi = 0; pi < work.passes.length; pi += 1) {
      const p = work.passes[pi];
      if (p !== undefined) {
        const key = passScopeKey(wi, pi, p.name);
        passesByKey.set(key, p);
        passWorkScopeByKey.set(key, work.scope);
      }
    }
  }
  return {
    works,
    computeBindings,
    graphicsBindings,
    computePrograms,
    graphicsPrograms,
    passesByKey,
    passWorkScopeByKey,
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

function readWorldFeatureLighting(world: World): LiveGeneralPlanState['lighting'] {
  let directional:
    | {
        readonly direction: readonly [number, number, number];
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly lightingChannels: number;
      }
    | undefined;
  const dq = world.query({ read: [DirectionalLight] });
  if (dq.ok) {
    dq.value.forEach((row) => {
      if (directional !== undefined) return;
      const d = row.get(DirectionalLight);
      const dx = d.direction[0] ?? 0;
      const dy = d.direction[1] ?? -1;
      const dz = d.direction[2] ?? 0;
      const len = Math.hypot(dx, dy, dz) || 1;
      directional = {
        direction: [dx / len, dy / len, dz / len],
        color: [d.color[0] ?? 1, d.color[1] ?? 1, d.color[2] ?? 1],
        intensity: d.intensity,
        lightingChannels: 0xffff_ffff,
      };
    });
  }
  let skylight:
    | {
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly rotation: readonly [number, number, number, number];
        readonly hasEquirect: boolean;
      }
    | undefined;
  const sq = world.query({ read: [Skylight] });
  if (sq.ok) {
    sq.value.forEach((row) => {
      if (skylight !== undefined) return;
      const s = row.get(Skylight);
      const rot = s.rotation;
      const rx = rot?.[0] ?? 0;
      const ry = rot?.[1] ?? 0;
      const rz = rot?.[2] ?? 0;
      const rw = rot?.[3] ?? 1;
      const rlen = Math.hypot(rx, ry, rz, rw) || 1;
      skylight = {
        color: [s.color[0] ?? 1, s.color[1] ?? 1, s.color[2] ?? 1],
        intensity: s.intensity,
        rotation: [rx / rlen, ry / rlen, rz / rlen, rw / rlen],
        hasEquirect: Number(s.equirect) > 0,
      };
    });
  }
  return directional !== undefined || skylight !== undefined
    ? { directional, skylight }
    : undefined;
}

function resolveShaderFromWorldAssets(
  world: World,
  identifier: string,
  deviceLimits?: Readonly<Record<string, number>>,
): string | undefined {
  const reg = (world.assets as { readonly shaderRegistry?: WorldShaderRegistryLike } | undefined)
    ?.shaderRegistry;
  return resolveShaderFromRegistry(reg, identifier, deviceLimits);
}

function validateFeatureWorkPlan(
  works: readonly RenderFeatureWork[],
  resolveShaderSource: (identifier: string) => string | undefined,
  world: World,
):
  | {
      readonly code: string;
      readonly shader?: string;
      readonly program?: string;
      readonly message: string;
    }
  | undefined {
  const declaredGraphics = new Set<string>();
  const programUsesSceneDepth = new Map<string, boolean>();
  const worldAssets = world.assets as
    | {
        readonly read?: (h: number) => {
          readonly ok: boolean;
          readonly value?: { readonly kind?: string };
        };
        readonly resolveSourceAsset?: (
          h: number,
          revision?: number,
        ) => {
          readonly ok: boolean;
          readonly value?: { readonly kind?: string };
        };
      }
    | undefined;
  for (const w of works) {
    for (const r of w.resources) {
      if (r.kind !== 'graphics-program') continue;
      declaredGraphics.add(r.name);
      const inline = r.program.shader.includes('@vertex') || r.program.shader.includes('@fragment');
      const resolved = inline ? r.program.shader : resolveShaderSource(r.program.shader);
      if (resolved === undefined) {
        return {
          code: 'material-shader-not-found',
          shader: r.program.shader,
          message: `material shader not found: ${r.program.shader}`,
        };
      }
      programUsesSceneDepth.set(
        r.name,
        /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*\d+\s*\)\s*var\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*texture_depth_2d\b/.test(
          resolved,
        ),
      );
    }
    for (const r of w.resources) {
      if (r.kind !== 'graphics-bindings') continue;
      const vals = r.values as Readonly<Record<string, unknown>>;
      const group = typeof vals.group === 'number' ? vals.group : 0;
      if (
        (typeof vals.sceneDepthBinding === 'number' ||
          (group === 0 && programUsesSceneDepth.get(r.program) === true)) &&
        r.logicalTargets?.sceneDepth === undefined
      ) {
        return {
          code: 'render-feature-preparation-failed',
          program: r.program,
          message: `graphics-bindings '${r.name}' requires sceneDepth logical target`,
        };
      }
      const matRef = vals.material;
      if (typeof matRef === 'object' && matRef !== null && 'handle' in matRef) {
        const handle = (matRef as { readonly handle?: unknown }).handle;
        if (typeof handle !== 'number' || handle <= 0) {
          return {
            code: 'render-feature-preparation-failed',
            program: r.program,
            message: `graphics-bindings '${r.name}' references missing material handle`,
          };
        }
        const readRes = worldAssets?.resolveSourceAsset?.(handle) ?? worldAssets?.read?.(handle);
        if (!readRes?.ok || readRes.value?.kind !== 'material') {
          return {
            code: 'render-feature-preparation-failed',
            program: r.program,
            message: `graphics-bindings '${r.name}' material asset ${handle} is missing`,
          };
        }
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
  const effectivePlacement = workPlacement ?? featurePlacement;
  if (effectivePlacement === 'after-tonemap') {
    let writesSwapchainOnly = false;
    let writesColor = false;
    for (const w of works) {
      for (const p of w.passes) {
        if (p.kind !== 'raster') continue;
        for (const ca of p.colorAttachments) {
          if (ca.target === 'swapchain' || ca.target === 'output') writesSwapchainOnly = true;
          else writesColor = true;
        }
      }
    }
    if (!writesColor && (writesSwapchainOnly || works.length === 0)) {
      return 'after-post';
    }
  }
  if (effectivePlacement === undefined && fullscreenDecls.length === 0 && works.length > 0) {
    let writesSceneTarget = false;
    let writesSwapchain = false;
    for (const w of works) {
      for (const p of w.passes) {
        if (p.kind !== 'raster') continue;
        if (p.depthStencilAttachment !== undefined) writesSceneTarget = true;
        for (const ca of p.colorAttachments) {
          if (ca.target === 'swapchain' || ca.target === 'output') writesSwapchain = true;
          else if (ca.target === 'color' || ca.target === 'scene-color') writesSceneTarget = true;
        }
      }
    }
    if (writesSceneTarget && !writesSwapchain) {
      return 'scene';
    }
  }
  const firstStage = fullscreenDecls[0]?.stage;
  return mapPlacementToKernelStage(effectivePlacement, firstStage);
}

function planNeedsOutputDepth(works: readonly RenderFeatureWork[]): boolean {
  for (const w of works) {
    for (const r of w.resources) {
      if (
        r.kind === 'graphics-bindings' &&
        Object.values(r.logicalTargets ?? {}).includes('output-depth')
      ) {
        return true;
      }
      if (
        r.kind === 'fullscreen-program' &&
        (r.reads ?? []).some((rd) => (typeof rd === 'string' ? rd : rd.key) === 'output-depth')
      ) {
        return true;
      }
    }
    for (const p of w.passes) {
      if (p.kind === 'raster' && (p.sampledTargets ?? []).includes('output-depth')) {
        return true;
      }
    }
  }
  return false;
}

function buildFeatureExecutionCaps(
  rhiCaps: AdaptRenderFeatureOptions['caps'],
  isWebGl2Fallback: boolean,
) {
  return {
    compute: rhiCaps?.compute ?? !isWebGl2Fallback,
    storageBuffer: rhiCaps?.storageBuffer ?? !isWebGl2Fallback,
    storageTexture: rhiCaps?.storageTexture ?? rhiCaps?.compute ?? !isWebGl2Fallback,
    depthTextureLoad: rhiCaps?.depthTextureLoad ?? !isWebGl2Fallback,
    indirectDrawing: rhiCaps?.indirectDrawing ?? rhiCaps?.storageBuffer ?? !isWebGl2Fallback,
    firstInstanceIndirect: rhiCaps?.firstInstanceIndirect ?? false,
    multiDrawIndirect: rhiCaps?.multiDrawIndirect ?? false,
    pushConstants: rhiCaps?.pushConstants ?? false,
    textureBindingArray: rhiCaps?.textureBindingArray ?? false,
    samplerAliasing: rhiCaps?.samplerAliasing ?? true,
    timestampQuery: rhiCaps?.timestampQuery ?? false,
    timestampPeriodNanoseconds: rhiCaps?.timestampPeriodNanoseconds ?? null,
    rayQuery: rhiCaps?.rayQuery ?? {
      supported: false as const,
      reason: 'backend-has-no-ray-query' as const,
    },
    backendKind: (rhiCaps?.backendKind ?? 'webgpu') as
      | 'webgpu'
      | 'wgpu-native'
      | 'wgpu-webgl2'
      | 'null',
  };
}

function buildFeatureFormatCaps(
  rhiCaps: AdaptRenderFeatureOptions['caps'],
  isWebGl2Fallback: boolean,
) {
  return {
    float32Filterable: rhiCaps?.float32Filterable ?? false,
    textureImport: rhiCaps?.textureImport ?? false,
    externalTexture: rhiCaps?.externalTexture ?? false,
    rgba16floatRenderable: rhiCaps?.rgba16floatRenderable ?? true,
    rgba32floatRenderable: rhiCaps?.rgba32floatRenderable ?? rhiCaps?.rgba16floatRenderable ?? true,
    rg16floatRenderable: rhiCaps?.rg16floatRenderable ?? rhiCaps?.rgba16floatRenderable ?? true,
    rg11b10ufloatRenderable: rhiCaps?.rg11b10ufloatRenderable ?? false,
    maxColorAttachments: rhiCaps?.maxColorAttachments ?? (isWebGl2Fallback ? 4 : 8),
    textureCompressionBc: rhiCaps?.textureCompressionBc ?? false,
    textureCompressionEtc2: rhiCaps?.textureCompressionEtc2 ?? false,
    textureCompressionAstc: rhiCaps?.textureCompressionAstc ?? false,
  };
}

function buildFeaturePlanCaps(
  rhiCaps: AdaptRenderFeatureOptions['caps'],
): import('@forgeax/engine-types/internal/rhi').RhiCaps {
  const isWebGl2Fallback = rhiCaps?.backendKind === 'wgpu-webgl2';
  return {
    ...buildFeatureExecutionCaps(rhiCaps, isWebGl2Fallback),
    ...buildFeatureFormatCaps(rhiCaps, isWebGl2Fallback),
  };
}

interface WorldFeatureAssetLookupLike {
  readonly read?: (handle: number) => unknown;
  readonly resolveSourceAsset?: (handle: number, revision?: number) => unknown;
  /** Installed by a publication receiver; see `createReceivedAssetTable`. */
  readonly resolveMaterialTemplate?: RenderFeaturePlanContext['resolveMaterialTemplate'];
}

function resolveFeaturePlanAsset(
  extractedAssetVersions: ReadonlyMap<string, unknown>,
  worldAssets: WorldFeatureAssetLookupLike | undefined,
  handle: number,
  revision?: number,
) {
  if (revision !== undefined) {
    const captured = extractedAssetVersions.get(`${handle}:${revision}`);
    if (captured !== undefined) return ok(captured);
  }
  if (typeof worldAssets?.resolveSourceAsset === 'function') {
    return worldAssets.resolveSourceAsset(handle, revision);
  }
  if (typeof worldAssets?.read === 'function') {
    return worldAssets.read(handle);
  }
  return err({ code: 'asset-missing', message: `missing asset ${handle}` });
}

function resolveMaterialShaderBindingContract(
  world: World,
  shaderId: string,
  resolveShader: (identifier: string) => string | undefined,
) {
  const reg = (world.assets as { readonly shaderRegistry?: WorldShaderRegistryLike } | undefined)
    ?.shaderRegistry;
  const info = resolveMaterialManifestInfoFromRegistry(reg, shaderId);
  if (info?.receipt?.bindings !== undefined) {
    return {
      bindings: info.receipt.bindings,
      ...(info.receipt.sceneDepth === undefined ? {} : { sceneDepth: info.receipt.sceneDepth }),
    };
  }
  const wgsl = resolveShader(shaderId);
  if (wgsl !== undefined && /@group\s*\(\s*1\s*\)/.test(wgsl)) {
    const hasDepth0 =
      /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*0\s*\)\s*var\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*texture_depth_2d\b/.test(
        wgsl,
      );
    if (hasDepth0) return { bindings: 'render-material-with-scene-depth' };
    const hasDepth1 = /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*1\s*\)/.test(wgsl);
    return { bindings: hasDepth1 ? 'render-material-and-scene-depth' : 'render-material' };
  }
  return { bindings: 'view-and-scene-depth' };
}

function buildFeaturePlanViews(
  featureIdentity: string,
  frameNumber: number,
  deviceGen: number,
  views: readonly AdaptedFeatureBatchView[],
  planCaps: import('@forgeax/engine-types/internal/rhi').RhiCaps,
  hdrFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  outputFormat: GPUTextureFormat,
) {
  return views.map((v) => ({
    identity: v.identity,
    render: v.render,
    width: v.width,
    height: v.height,
    frame: { frameNumber, width: v.width, height: v.height },
    ...(v.selectedView === undefined ? {} : { selectedView: v.selectedView }),
    sceneData: createSceneDataCatalog({
      featureIdentity,
      viewIdentity: v.identity,
      deviceGeneration: deviceGen - 1,
      generation: deviceGen,
      planIdentity: `kernel-plan-${frameNumber}`,
      lane: 'direct',
      rgba16floatRenderable: planCaps.rgba16floatRenderable,
      producerPresent: true,
      coverageComplete: true,
      surfaceAdmissionRevision: 1,
      surfaceAdmission: {
        identity: `kernel-surface-${v.identity}`,
        viewIdentity: v.identity,
        generation: deviceGen,
        deviceGeneration: deviceGen - 1,
        lane: 'direct',
        renderPath: 'forward',
        status: 'available',
        producer: 'standard-forward-surface-pass',
        missingContributorIds: [],
      },
    }),
    targets: [
      { name: 'color', kind: 'color', format: hdrFormat, width: v.width, height: v.height },
      { name: 'depth', kind: 'depth', format: depthFormat, width: v.width, height: v.height },
      {
        name: 'swapchain',
        kind: 'swapchain',
        format: outputFormat,
        width: v.width,
        height: v.height,
      },
    ],
  }));
}

function collectHeldViewScopes(views: readonly AdaptedFeatureBatchView[]): Set<string> {
  const heldViewScopes = new Set<string>();
  for (const v of views) {
    if (!v.render) heldViewScopes.add(`view:${v.identity}`);
  }
  return heldViewScopes;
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
  options?: AdaptRenderFeatureOptions & {
    readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  },
): AdaptedRenderFeatureRuntime {
  let activeStage = mapPlacementToKernelStage(feature.placement);
  let activeNeedsOutputDepth = false;
  let lastData: FrameData | undefined;
  let lastWasPublished = false;
  let lastSourceFeedback: unknown;
  let lastFullscreenSignature = '';
  let lastGeneralSignature = '';
  let featureFailed = false;
  let featureDisabled = false;
  let latestError: unknown;
  let lastPlanReadbacks: readonly { readonly resource: string; readonly tag: unknown }[] = [];
  const outputFormat: GPUTextureFormat = options?.outputFormat ?? 'bgra8unorm';
  const depthFormat: GPUTextureFormat = options?.depthFormat ?? 'depth32float';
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
    depthFormat,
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
          hasSamplerSlot: hasUsedSamplerSlot(normalizedCode),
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

  const retainedViewWorks = new Map<string, RenderFeatureWork>();

  const syncPlan = (
    plan: RenderFeaturePlan,
    worldParams: Uint8Array | undefined,
    world: World,
    heldViewScopes?: ReadonlySet<string>,
  ): boolean => {
    const presentScopes = new Set<string>();
    for (const w of plan.work) {
      const sk = workScopeKey(w.scope);
      presentScopes.add(sk);
      if (sk !== 'frame') retainedViewWorks.set(sk, w);
    }
    const works: RenderFeatureWork[] = [...plan.work];
    if (heldViewScopes !== undefined) {
      for (const heldScope of heldViewScopes) {
        if (!presentScopes.has(heldScope)) {
          const prev = retainedViewWorks.get(heldScope);
          if (prev !== undefined) works.push(prev);
        }
      }
    }
    for (const sk of [...retainedViewWorks.keys()]) {
      if (!presentScopes.has(sk) && heldViewScopes?.has(sk) !== true) {
        retainedViewWorks.delete(sk);
      }
    }
    const fsDecls = extractFullscreenDeclarations(plan);
    const nextStage = resolvePlanStage(feature.placement, works, fsDecls);
    const targetFormat = resolveStageColorFormat(nextStage, hdrFormat, outputFormat);
    const stageChanged = nextStage !== activeStage;

    const fsByName = new Map<string, string>();
    for (const d of fsDecls) fsByName.set(d.name, d.source);
    const resolveShaderSource = (identifier: string): string | undefined =>
      fsByName.get(identifier) ??
      options?.resolveShaderSource?.(identifier) ??
      resolveShaderFromWorldAssets(world, identifier, options?.deviceLimits);
    const planError = validateFeatureWorkPlan(works, resolveShaderSource, world);
    if (planError !== undefined) {
      const wasFailed = featureFailed;
      featureFailed = true;
      featureDisabled = false;
      latestError = planError;
      orderedPrograms = [];
      retainedViewWorks.clear();
      liveGeneral.works = [];
      options?.onError?.({
        code: 'device-operation-failed',
        message: planError.message,
        detail: { cause: planError },
      });
      return !wasFailed;
    }
    const recovered = featureFailed || featureDisabled;
    featureFailed = false;
    featureDisabled = false;
    latestError = undefined;
    const graphicsShaderRefs = new Set<string>();
    for (const w of works) {
      for (const r of w.resources) {
        if (r.kind === 'graphics-program') graphicsShaderRefs.add(r.program.shader);
      }
    }
    const implicitFsDecls = works.some((w) => w.passes.length > 0)
      ? fsDecls.filter((d) => !graphicsShaderRefs.has(d.name))
      : fsDecls;
    const fsChanged = syncFullscreen(implicitFsDecls, nextStage, targetFormat, worldParams);
    const resChanged = registry.sync(plan.work, {
      featureIdentity: feature.identity,
      defaultColorFormat: targetFormat,
      resolveShaderSource,
      world,
      retainScopes: heldViewScopes,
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
    liveGeneral.passWorkScopeByKey = liveMaps.passWorkScopeByKey;
    liveGeneral.fog = readWorldFeatureFog(world);
    liveGeneral.lighting = readWorldFeatureLighting(world);
    liveGeneral.resolveMaterial = (handle: number) => {
      const assetsObj = world.assets as
        | {
            readonly shaderRegistry?: WorldShaderRegistryLike;
            readonly resolveSourceAsset?: (
              h: number,
              revision?: number,
            ) => {
              readonly ok: boolean;
              readonly value?: {
                readonly values?: Record<string, unknown>;
                readonly parameters?: readonly MaterialParamSchemaEntryLike[];
                readonly passes?: readonly {
                  readonly program?: { readonly module?: string };
                }[];
              };
            };
            readonly resolveSourceHandle?: (h: number) => number | undefined;
            readonly read?: (h: number) => {
              readonly ok: boolean;
              readonly value?: {
                readonly values?: Record<string, unknown>;
                readonly parameters?: readonly MaterialParamSchemaEntryLike[];
                readonly passes?: readonly {
                  readonly program?: { readonly module?: string };
                }[];
              };
            };
          }
        | undefined;
      const res = assetsObj?.resolveSourceAsset?.(handle) ?? assetsObj?.read?.(handle);
      if (!res?.ok || res.value?.values === undefined) return undefined;
      const v = res.value.values;
      const programModule = res.value.passes?.[0]?.program?.module;
      const manifestInfo =
        programModule !== undefined
          ? resolveMaterialManifestInfoFromRegistry(assetsObj?.shaderRegistry, programModule)
          : undefined;
      const paramSchema =
        manifestInfo?.paramSchema ??
        (Array.isArray(res.value.parameters) && res.value.parameters.length > 0
          ? res.value.parameters
          : undefined);
      let textures: (TextureId | undefined)[] | undefined;
      let texturesByName: Record<string, TextureId | undefined> | undefined;
      if (paramSchema !== undefined) {
        textures = [];
        texturesByName = {};
        for (const param of paramSchema) {
          if (param.type !== 'texture2d' && param.type !== 'texture') continue;
          const raw = v[param.name];
          const texHandle =
            typeof raw === 'number'
              ? raw
              : typeof raw === 'object' &&
                  raw !== null &&
                  'texture' in raw &&
                  typeof (raw as { readonly texture?: unknown }).texture === 'number'
                ? (raw as { readonly texture: number }).texture
                : undefined;
          const mappedTexHandle =
            texHandle !== undefined
              ? (assetsObj?.resolveSourceHandle?.(texHandle) ?? texHandle)
              : undefined;
          const resolvedTex =
            mappedTexHandle !== undefined
              ? registry.resolveAssetTexture(world, mappedTexHandle)
              : undefined;
          textures.push(resolvedTex);
          texturesByName[param.name] = resolvedTex;
        }
      }
      return {
        baseColor: Array.isArray(v.baseColor) ? (v.baseColor as number[]) : undefined,
        metallic: typeof v.metallic === 'number' ? v.metallic : undefined,
        roughness: typeof v.roughness === 'number' ? v.roughness : undefined,
        emissive: Array.isArray(v.emissive) ? (v.emissive as number[]) : undefined,
        emissiveIntensity:
          typeof v.emissiveIntensity === 'number' ? v.emissiveIntensity : undefined,
        ...(paramSchema === undefined ? {} : { paramSchema }),
        rawValues: v,
        ...(textures === undefined || textures.length === 0 ? {} : { textures }),
        ...(texturesByName === undefined ? {} : { texturesByName }),
      };
    };
    lastPlanReadbacks = plan.readbacks ?? [];
    lastSourceFeedback = plan.sourceFeedback;
    const nextNeedsOutputDepth = planNeedsOutputDepth(liveGeneral.works);
    const outputDepthChanged = nextNeedsOutputDepth !== activeNeedsOutputDepth;
    activeNeedsOutputDepth = nextNeedsOutputDepth;

    return (
      recovered || stageChanged || outputDepthChanged || fsChanged || resChanged || generalChanged
    );
  };

  const resolveBufferReadbacks = async (reader: FeatureBridgeBufferReader): Promise<void> => {
    const data = lastData;
    if (data === undefined || feature.onBufferReadback === undefined) return;
    const entries = resolvePlanReadbackBuffers(lastPlanReadbacks, registry);
    for (const entry of entries) {
      try {
        const bytes = await reader(entry.bufferId, entry.size);
        if (bytes !== undefined) {
          feature.onBufferReadback(data, { tag: entry.tag, bytes });
        }
      } catch (error) {
        feature.onBufferReadback(data, { tag: entry.tag, error });
      }
    }
  };

  const preShadowFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${feature.identity}.pre-shadow`,
    stage: 'before-shadow',
    install(builder, targets) {
      return installPreShadowFeatureWork(feature.identity, liveGeneral, registry, builder, targets);
    },
  };

  const shadowCasterFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${feature.identity}.shadow-caster`,
    stage: 'after-shadow',
    get enabled() {
      return planHasShadowCasters(liveGeneral);
    },
    install(builder, targets) {
      return installShadowCasterFeatureWork(
        feature.identity,
        liveGeneral,
        registry,
        builder,
        targets,
      );
    },
  };

  const kernelFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: feature.identity,
    get stage() {
      return activeStage;
    },
    get needsOutputDepth() {
      return activeNeedsOutputDepth;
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
      const targetFormat = resolveStageColorFormat(activeStage, hdrFormat, outputFormat);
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

  const buildSubmissionSummary = (): import('../features/types').RenderFeatureSubmission => ({
    works: liveGeneral.works.map((w) => ({
      scope: w.scope,
      passes: w.passes
        .filter((p) => p.enabled !== false)
        .map((p) => {
          if (p.kind === 'compute') {
            let dispatches = 0;
            for (const d of p.dispatches) {
              if (d.kind === 'indirect') dispatches += 1;
              else if (
                d.workgroups[0] > 0 &&
                (d.workgroups[1] ?? 1) > 0 &&
                (d.workgroups[2] ?? 1) > 0
              ) {
                dispatches += 1;
              }
            }
            return { name: p.name, resolvedGpuComputeDispatchCount: dispatches };
          }
          if (p.kind === 'raster') {
            return {
              name: p.name,
              graphics: {
                draws: p.draws
                  .filter((d) => d.enabled !== false)
                  .map((d) => ({ kind: d.draw.kind })),
              },
            };
          }
          return { name: p.name };
        }),
    })),
  });

  const handlePlanFailure = (planError: unknown): boolean => {
    const wasFailed = featureFailed;
    featureFailed = true;
    featureDisabled = false;
    latestError = planError;
    orderedPrograms = [];
    retainedViewWorks.clear();
    liveGeneral.works = [];
    options?.onError?.({
      code: 'device-operation-failed',
      message:
        typeof (planError as { message?: unknown })?.message === 'string'
          ? (planError as { message: string }).message
          : 'render feature plan failed',
      detail: { cause: planError },
    });
    return !wasFailed;
  };

  const handleMissingCapability = (missingCap: RenderFeatureCapabilityKey): boolean => {
    const alreadyReported =
      featureDisabled &&
      latestError instanceof RenderFeatureCapabilityMissingError &&
      latestError.detail.capability === missingCap;
    const capErr = new RenderFeatureCapabilityMissingError(feature.identity, 0, missingCap);
    const hadLiveWork = orderedPrograms.length > 0 || liveGeneral.works.length > 0;
    featureDisabled = true;
    featureFailed = false;
    latestError = capErr;
    orderedPrograms = [];
    retainedViewWorks.clear();
    liveGeneral.works = [];
    lastFullscreenSignature = '';
    lastGeneralSignature = '';
    if (!alreadyReported) {
      options?.onError?.({
        code: 'device-operation-failed',
        message: capErr.message,
        detail: { cause: capErr },
      });
    }
    return !alreadyReported || hadLiveWork;
  };

  const prepareForBatch = (
    world: World,
    frameNumber: number,
    views: readonly AdaptedFeatureBatchView[],
    publishedData?: unknown,
  ): boolean => {
    const extractedAssetVersions = new Map<string, unknown>();
    let frameData: FrameData;
    if (publishedData !== undefined) {
      frameData = publishedData as FrameData;
      lastWasPublished = true;
    } else {
      lastWasPublished = false;
      const extRes = feature.extract({
        world,
        frameNumber,
        views: views.map(
          (v) =>
            ({
              identity: v.identity,
              render: v.render,
              frameSize: { width: v.width, height: v.height },
              ...(v.selectedView === undefined ? {} : { selectedView: v.selectedView }),
            }) as never,
        ),
        referenceAssetVersion(entry) {
          extractedAssetVersions.set(`${entry.handle}:${entry.revision}`, entry.value);
        },
      });
      if (!extRes.ok) return false;
      frameData = extRes.value;
    }
    lastData = frameData;
    const resolveShader = (identifier: string): string | undefined =>
      options?.resolveShaderSource?.(identifier) ??
      resolveShaderFromWorldAssets(world, identifier, options?.deviceLimits);
    const worldAssets = world.assets as WorldFeatureAssetLookupLike | undefined;
    const deviceGen = Math.max(1, (options?.getDeviceGeneration?.() ?? 1) | 0);
    const planCaps = buildFeaturePlanCaps(options?.caps);
    const deviceLimits = options?.deviceLimits;
    const planRes = feature.plan(frameData, {
      frameNumber,
      frame: { frameNumber },
      generation: deviceGen,
      deviceGeneration: deviceGen,
      caps: planCaps,
      ...(deviceLimits === undefined ? {} : { limits: deviceLimits }),
      ...renderMaterialContext(planCaps, deviceLimits),
      resolveAsset: (handle: number, revision?: number) =>
        resolveFeaturePlanAsset(extractedAssetVersions, worldAssets, handle, revision),
      ...(worldAssets?.resolveMaterialTemplate === undefined
        ? {}
        : { resolveMaterialTemplate: worldAssets.resolveMaterialTemplate }),
      getFeatureShaderSource: resolveShader,
      materialShaderBindingContract: (shaderId: string) =>
        resolveMaterialShaderBindingContract(world, shaderId, resolveShader),
      views: buildFeaturePlanViews(
        feature.identity,
        frameNumber,
        deviceGen,
        views,
        planCaps,
        hdrFormat,
        depthFormat,
        outputFormat,
      ),
    } as never);
    if (!planRes.ok) return handlePlanFailure(planRes.error);
    const missingCap: RenderFeatureCapabilityKey | undefined = feature.requiredCapabilities?.find(
      (capability) => planCaps[capability] !== true,
    );
    const planHasActiveWork =
      (planRes.value.work?.some((w) => w.resources.length > 0 || w.passes.length > 0) ?? false) ||
      extractFullscreenDeclarations(planRes.value).length > 0;
    if (missingCap !== undefined && planHasActiveWork) {
      return handleMissingCapability(missingCap);
    }
    const worldParams = readWorldPostProcessParams(world, feature.identity);
    return syncPlan(planRes.value, worldParams, world, collectHeldViewScopes(views));
  };

  return {
    identity: feature.identity,
    get stage() {
      return activeStage;
    },
    kernelFeature,
    preShadowFeature,
    shadowCasterFeature,
    hasShadowCasters(): boolean {
      return planHasShadowCasters(liveGeneral);
    },
    prepareForFrame(
      world: World,
      frameNumber: number,
      width: number,
      height: number,
      viewContext?: AdaptedFeatureFrameViewContext,
    ): boolean {
      const viewIdentity = viewContext?.viewIdentity ?? 'main';
      const renderView = viewContext?.renderView ?? true;
      liveGeneral.runFrameScope = true;
      liveGeneral.activeViewIdentity = renderView ? viewIdentity : undefined;
      return prepareForBatch(
        world,
        frameNumber,
        [
          {
            identity: viewIdentity,
            render: renderView,
            width,
            height,
            selectedView: viewContext?.selectedView,
          },
        ],
        viewContext?.publishedData,
      );
    },
    prepareForBatch,
    selectExecution(runFrameScope: boolean, activeViewIdentity: string | undefined): void {
      liveGeneral.runFrameScope = runFrameScope;
      liveGeneral.activeViewIdentity = activeViewIdentity;
    },
    getSourceFeedback() {
      if (featureFailed || featureDisabled || lastData === undefined) return undefined;
      return { feedback: lastSourceFeedback, submission: buildSubmissionSummary() };
    },
    isFailed(): boolean {
      return featureFailed;
    },
    getDiagnostics(order: number): RenderFeatureDiagnostics {
      const diagError =
        featureDisabled &&
        latestError instanceof RenderFeatureCapabilityMissingError &&
        latestError.detail.order !== order
          ? new RenderFeatureCapabilityMissingError(
              feature.identity,
              order,
              latestError.detail.capability,
            )
          : latestError;
      return {
        identity: feature.identity,
        order,
        status: featureFailed ? 'failed' : featureDisabled ? 'disabled' : 'active',
        latestError: diagError as RenderFeatureDiagnostics['latestError'],
      };
    },
    notifySubmitted(): void {
      if (lastData !== undefined) {
        feature.onFrameSubmitted?.(lastData);
        if (!lastWasPublished) {
          feature.onSourceFrameSubmitted?.(lastData, lastSourceFeedback, buildSubmissionSummary());
        }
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
      retainedViewWorks.clear();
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
