// Bridge adapting declarative `@forgeax/engine-render` `RenderFeature<FrameData>` instances
// onto `KernelRenderFeature<KernelStandardPipelineFrame>` so user-authored engine RenderFeatures
// (fullscreen post passes, compute passes, storage buffers, multi-pass intermediate targets,
// custom draw passes, and texture/buffer readbacks) execute cleanly on any RenderKernel backend
// (Metal, DX12, Vulkan, Dawn WebGPU, WebGL2 WASM).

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
} from '../../core-index.js';
import type {
  RenderFeatureCapabilityKey,
  RenderFeatureDiagnostics,
  RenderFeatureFullscreenProgramDeclaration,
  RenderFeaturePassDeclaration,
  RenderFeaturePlacement,
  RenderFeaturePlan,
  RenderFeatureResourceDeclaration,
  RenderFeatureSubmission,
  RenderFeatureWork,
} from '../contracts/index.js';
import { RenderFeatureCapabilityMissingError } from '../contracts/render-errors.js';
import { createSceneDataCatalog } from '../contracts/scene-data-catalog.js';
import type { RawSceneDepthDraw, SceneDepthCollector } from './scene-depth.js';
import type { RawWorldSdfRow, SceneSdfRowExtractor } from './scene-sdf.js';

export interface FeatureBridgeWorldHooks {
  readonly readWorldParams?:
    | ((world: unknown, identity: string) => Uint8Array | undefined)
    | undefined;
  readonly readWorldFog?: ((world: unknown) => LiveFeatureFogState | undefined) | undefined;
  readonly readWorldLighting?: ((world: unknown) => LiveGeneralPlanState['lighting']) | undefined;
  readonly collectSceneDepthDraws?: SceneDepthCollector | undefined;
  readonly extractSceneSdfRows?: SceneSdfRowExtractor | undefined;
}
export type { RawSceneDepthDraw, RawWorldSdfRow };

export function mapPlacementToKernelStage(
  placement: RenderFeaturePlacement | string | undefined,
  fullscreenStage?: 'before-temporal' | 'before-output' | 'after-output' | string,
): KernelRenderFeatureStage {
  if (
    fullscreenStage === 'before-temporal' ||
    fullscreenStage === 'before-output' ||
    placement === 'before-tonemap'
  ) {
    return 'before-post';
  }
  if (fullscreenStage === 'after-output') return 'post';
  switch (placement) {
    case 'environment':
    case 'before-main-pass':
      return 'environment';
    case 'after-depth':
      return 'after-depth';
    case 'before-medium':
      return 'before-medium';
    case 'scene':
    case 'after-opaque':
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

import { computeRenderMaterialContextShape } from '../scene-helpers.js';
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
} from './passes.js';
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
} from './predicates.js';
import {
  FeatureBridgeResourceRegistry,
  preparedGraphTextureAlias,
  scopedResourceKey,
  workScopeKey,
} from './resources.js';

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
    world: unknown,
    frameNumber: number,
    width: number,
    height: number,
    viewContext?: AdaptedFeatureFrameViewContext,
  ): boolean;
  prepareForBatch?(
    world: unknown,
    frameNumber: number,
    views: readonly AdaptedFeatureBatchView[],
    publishedData?: unknown,
  ): boolean;
  selectExecution?(runFrameScope: boolean, activeViewIdentity: string | undefined): void;
  getSourceFeedback?():
    | {
        readonly feedback: unknown;
        readonly submission: RenderFeatureSubmission;
      }
    | undefined;
  notifySubmitted(): void;
  isFailed(): boolean;
  getDiagnostics(order: number): RenderFeatureDiagnostics;
  getBufferId?(name: string): BufferId | undefined;
  getResourceBufferId?(name: string): BufferId | undefined;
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

function resolveImplicitFullscreenDecls(
  fsDecls: readonly RenderFeatureFullscreenProgramDeclaration[],
  works: readonly RenderFeatureWork[],
): readonly RenderFeatureFullscreenProgramDeclaration[] {
  if (fsDecls.length === 0 || !works.some((w) => w.passes.length > 0)) return fsDecls;
  let gfxRefs: Set<string> | undefined;
  for (const w of works)
    for (const r of w.resources)
      if (r.kind === 'graphics-program') {
        gfxRefs ??= new Set<string>();
        gfxRefs.add(r.program.shader);
      }
  return gfxRefs !== undefined ? fsDecls.filter((d) => !gfxRefs.has(d.name)) : fsDecls;
}
function extractFullscreenDeclarations(
  plan: RenderFeaturePlan,
): readonly RenderFeatureFullscreenProgramDeclaration[] | undefined {
  let out: RenderFeatureFullscreenProgramDeclaration[] | undefined;
  const works = plan.work;
  for (let wi = 0; wi < works.length; wi += 1) {
    const resources = works[wi]?.resources;
    if (resources === undefined) continue;
    for (let ri = 0; ri < resources.length; ri += 1) {
      const r = resources[ri];
      if (r !== undefined && r.kind === 'fullscreen-program') {
        out ??= [];
        out.push(r);
      }
    }
  }
  return out;
}

function planSignatureForFullscreen(
  decls: readonly RenderFeatureFullscreenProgramDeclaration[],
): string {
  return decls.map((d) => `${d.name}:${d.stage ?? ''}:${d.source.length}`).join('|');
}

function formatSortedUnique(items: string[]): string {
  items.sort();
  let out = items[0] ?? '';
  let prev = out;
  for (let i = 1; i < items.length; i += 1) {
    const cur = items[i] ?? '';
    if (cur !== prev) {
      out += `,${cur}`;
      prev = cur;
    }
  }
  return out;
}

function computePassStructuralSignature(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'compute' }>,
): string {
  let eb0: string | undefined;
  let ebList: string[] | undefined;
  let ib0: string | undefined;
  let ibList: string[] | undefined;
  const dispatches = pass.dispatches;
  for (let i = 0; i < dispatches.length; i += 1) {
    const d = dispatches[i];
    if (d === undefined) continue;
    const b = d.bindings;
    if (b !== undefined && b !== eb0) {
      if (eb0 === undefined) eb0 = b;
      else if (ebList === undefined) ebList = [eb0, b];
      else ebList.push(b);
    }
    if (d.kind === 'indirect' && d.resource !== ib0) {
      if (ib0 === undefined) ib0 = d.resource;
      else if (ibList === undefined) ibList = [ib0, d.resource];
      else ibList.push(d.resource);
    }
  }
  const eb = ebList !== undefined ? formatSortedUnique(ebList) : (eb0 ?? '');
  const ib = ibList !== undefined ? formatSortedUnique(ibList) : (ib0 ?? '');
  return `compute:${pass.name}:${pass.program}:${pass.bindings}:[${eb}]:[${ib}]`;
}

function copyPassStructuralSignature(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'copy' }>,
): string {
  let copies = '';
  for (let i = 0; i < pass.copies.length; i += 1) {
    const c = pass.copies[i];
    if (c === undefined) continue;
    copies += i === 0 ? `${c.source}->${c.destination}` : `,${c.source}->${c.destination}`;
  }
  let rbs = '';
  const list = pass.textureReadbacks;
  if (list !== undefined) {
    for (let i = 0; i < list.length; i += 1) {
      const r = list[i];
      if (r === undefined) continue;
      rbs += i === 0 ? `${r.name}@${r.target}` : `,${r.name}@${r.target}`;
    }
  }
  return `copy:${pass.name}:${copies}:${rbs}`;
}

function rasterPassStructuralSignature(
  pass: Extract<RenderFeaturePassDeclaration, { readonly kind: 'raster' }>,
): string {
  let ca = '';
  for (let i = 0; i < pass.colorAttachments.length; i += 1) {
    const a = pass.colorAttachments[i];
    if (a === undefined) continue;
    ca +=
      i === 0 ? `${a.target}:${a.loadOp}:${a.storeOp}` : `,${a.target}:${a.loadOp}:${a.storeOp}`;
  }
  return `raster:${pass.name}:[${ca}]:${pass.depthStencilAttachment?.target ?? ''}`;
}

function passStructuralSignature(pass: RenderFeaturePassDeclaration): string {
  if (pass.kind === 'compute') return computePassStructuralSignature(pass);
  if (pass.kind === 'copy') return copyPassStructuralSignature(pass);
  if (pass.kind === 'raster') return rasterPassStructuralSignature(pass);
  if (pass.kind === 'deformation-texture') {
    return `deformation-texture:${pass.name}:${pass.width}x${pass.height}:${pass.vertexCount}:${pass.volume ? 1 : 0}:${pass.bindings}->${pass.destination}`;
  }
  return `${pass.kind}:${pass.name}`;
}

function appendResourceSignature(
  r: RenderFeatureResourceDeclaration,
  featureIdentity: string,
): string {
  if (r.kind === 'graph-texture') {
    const s = r.descriptor.size;
    return `|gt:${r.name}:${r.descriptor.format}:${s.width}x${s.height}x${s.depthOrArrayLayers}`;
  }
  if (r.kind === 'buffer') return `|buf:${r.name}:${r.size}:${r.allocationKey ?? ''}`;
  if (r.kind === 'texture') return `|tex:${r.name}:${r.format}:${r.width}x${r.height}`;
  if (r.kind === 'texture-alias') return `|alias:${r.name}->${r.resource}`;
  if (r.kind === 'prepared-gpu-resource') {
    const target = preparedGraphTextureAlias(r, featureIdentity);
    return target === undefined ? '' : `|alias:${r.name}->${target}`;
  }
  if (r.kind === 'scene-sdf') return `|sdf:${r.name}`;
  if (r.kind === 'scene-depth') return `|sd:${r.name}`;
  return '';
}

function buildGeneralPlanTopologySignature(
  works: readonly RenderFeatureWork[],
  featureIdentity: string,
): string {
  if (works.length === 0) return '';
  let sig = '';
  for (let wi = 0; wi < works.length; wi += 1) {
    const work = works[wi];
    if (work === undefined) continue;
    const scope = work.scope === 'frame' ? 'frame' : `view:${work.scope.view}`;
    sig += wi === 0 ? `@${scope}:${work.placement ?? ''}` : `|@${scope}:${work.placement ?? ''}`;
    for (let ri = 0; ri < work.resources.length; ri += 1) {
      const r = work.resources[ri];
      if (r !== undefined) sig += appendResourceSignature(r, featureIdentity);
    }
    for (let pi = 0; pi < work.passes.length; pi += 1) {
      const p = work.passes[pi];
      if (p !== undefined) sig += `|${passStructuralSignature(p)}`;
    }
  }
  return sig;
}

function clearIfNonEmpty(map: Map<string, unknown>): void {
  if (map.size > 0) map.clear();
}

function recordWorkResource(
  scopeKey: string,
  r: RenderFeatureResourceDeclaration,
  computeBindings: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-bindings' }>
  >,
  graphicsBindings: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>
  >,
  computePrograms: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }>
  >,
  graphicsPrograms: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>
  >,
): void {
  if (r.kind === 'compute-bindings') computeBindings.set(scopedResourceKey(scopeKey, r.name), r);
  else if (r.kind === 'graphics-bindings') {
    graphicsBindings.set(scopedResourceKey(scopeKey, r.name), r);
  } else if (r.kind === 'compute-program') {
    computePrograms.set(scopedResourceKey(scopeKey, r.name), r);
  } else if (r.kind === 'graphics-program') {
    graphicsPrograms.set(scopedResourceKey(scopeKey, r.name), r);
  }
}

function refillLivePlanMaps(
  works: readonly RenderFeatureWork[],
  computeBindings: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-bindings' }>
  >,
  graphicsBindings: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>
  >,
  computePrograms: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'compute-program' }>
  >,
  graphicsPrograms: Map<
    string,
    Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-program' }>
  >,
  passesByKey: Map<string, RenderFeaturePassDeclaration>,
  passWorkScopeByKey: Map<string, RenderFeatureWork['scope']>,
): void {
  clearIfNonEmpty(computeBindings);
  clearIfNonEmpty(graphicsBindings);
  clearIfNonEmpty(computePrograms);
  clearIfNonEmpty(graphicsPrograms);
  clearIfNonEmpty(passesByKey);
  clearIfNonEmpty(passWorkScopeByKey);
  for (let wi = 0; wi < works.length; wi += 1) {
    const work = works[wi];
    if (work === undefined) continue;
    const scopeKey = work.resources.length > 0 ? workScopeKey(work.scope) : 'frame';
    for (let ri = 0; ri < work.resources.length; ri += 1) {
      const r = work.resources[ri];
      if (r !== undefined) {
        recordWorkResource(
          scopeKey,
          r,
          computeBindings,
          graphicsBindings,
          computePrograms,
          graphicsPrograms,
        );
      }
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
}

function resolveShaderFromWorldAssets(
  world: unknown,
  identifier: string,
  deviceLimits?: Readonly<Record<string, number>>,
): string | undefined {
  const reg = (
    (world as { readonly assets?: unknown } | undefined)?.assets as
      | { readonly shaderRegistry?: WorldShaderRegistryLike }
      | undefined
  )?.shaderRegistry;
  return resolveShaderFromRegistry(reg, identifier, deviceLimits);
}

type FeaturePlanValidationErr = {
  readonly code: string;
  readonly shader?: string;
  readonly program?: string;
  readonly message: string;
};

function validateWorkGraphicsBinding(
  r: Extract<RenderFeatureResourceDeclaration, { readonly kind: 'graphics-bindings' }>,
  programUsesSceneDepth: ReadonlyMap<string, boolean> | undefined,
  worldAssets:
    | {
        readonly read?: (h: number) => {
          readonly ok: boolean;
          readonly value?: { readonly kind?: string };
        };
        readonly resolveSourceAsset?: (
          h: number,
          rev?: number,
        ) => { readonly ok: boolean; readonly value?: { readonly kind?: string } };
      }
    | undefined,
): FeaturePlanValidationErr | undefined {
  const vals = r.values as Readonly<Record<string, unknown>>;
  const group = typeof vals.group === 'number' ? vals.group : 0;
  if (
    (typeof vals.sceneDepthBinding === 'number' ||
      (group === 0 && programUsesSceneDepth?.get(r.program) === true)) &&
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
  return undefined;
}

function validateSingleWorkGraphics(
  w: RenderFeatureWork,
  resolveShaderSource: (identifier: string) => string | undefined,
  world: unknown,
  state: {
    declaredGraphics: Set<string> | undefined;
    programUsesSceneDepth: Map<string, boolean> | undefined;
  },
): FeaturePlanValidationErr | undefined {
  for (let ri = 0; ri < w.resources.length; ri += 1) {
    const r = w.resources[ri];
    if (r === undefined || r.kind !== 'graphics-program') continue;
    state.declaredGraphics ??= new Set<string>();
    state.programUsesSceneDepth ??= new Map<string, boolean>();
    state.declaredGraphics.add(r.name);
    const inline = r.program.shader.includes('@vertex') || r.program.shader.includes('@fragment');
    const resolved = inline ? r.program.shader : resolveShaderSource(r.program.shader);
    if (resolved === undefined) {
      return {
        code: 'material-shader-not-found',
        shader: r.program.shader,
        message: `material shader not found: ${r.program.shader}`,
      };
    }
    state.programUsesSceneDepth.set(
      r.name,
      /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*\d+\s*\)\s*var\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*texture_depth_2d\b/.test(
        resolved,
      ),
    );
  }
  const worldAssets = (world as { readonly assets?: unknown } | undefined)?.assets as Parameters<
    typeof validateWorkGraphicsBinding
  >[2];
  for (let ri = 0; ri < w.resources.length; ri += 1) {
    const r = w.resources[ri];
    if (r?.kind !== 'graphics-bindings') continue;
    const err = validateWorkGraphicsBinding(r, state.programUsesSceneDepth, worldAssets);
    if (err !== undefined) return err;
  }
  return undefined;
}

function validateWorkPasses(
  w: RenderFeatureWork,
  declaredGraphics: ReadonlySet<string> | undefined,
): FeaturePlanValidationErr | undefined {
  for (let pi = 0; pi < w.passes.length; pi += 1) {
    const p = w.passes[pi];
    if (p?.kind !== 'raster') continue;
    for (let di = 0; di < p.draws.length; di += 1) {
      const d = p.draws[di];
      if (d !== undefined && d.enabled !== false && !declaredGraphics?.has(d.program)) {
        return {
          code: 'render-feature-stage-failed',
          program: d.program,
          message: `undeclared graphics program: ${d.program}`,
        };
      }
    }
  }
  return undefined;
}

function validateFeatureWorkPlan(
  works: readonly RenderFeatureWork[],
  resolveShaderSource: (identifier: string) => string | undefined,
  world: unknown,
): FeaturePlanValidationErr | undefined {
  if (works.length === 0) return undefined;
  let state:
    | {
        declaredGraphics: Set<string> | undefined;
        programUsesSceneDepth: Map<string, boolean> | undefined;
      }
    | undefined;
  for (let wi = 0; wi < works.length; wi += 1) {
    const w = works[wi];
    if (w === undefined) continue;
    let needsGraphicsValidation = false;
    for (let ri = 0; ri < w.resources.length; ri += 1) {
      const kind = w.resources[ri]?.kind;
      if (kind === 'graphics-program' || kind === 'graphics-bindings') {
        needsGraphicsValidation = true;
        break;
      }
    }
    if (needsGraphicsValidation) {
      state ??= { declaredGraphics: undefined, programUsesSceneDepth: undefined };
      const resErr = validateSingleWorkGraphics(w, resolveShaderSource, world, state);
      if (resErr !== undefined) return resErr;
    }
    const passErr = validateWorkPasses(w, state?.declaredGraphics);
    if (passErr !== undefined) return passErr;
  }
  return undefined;
}

const TARGET_WRITES_SCENE = 1;
const TARGET_WRITES_COLOR = 2;
const TARGET_WRITES_SWAPCHAIN = 4;

function inspectRasterAttachmentTargets(works: readonly RenderFeatureWork[]): number {
  let mask = 0;
  for (let wi = 0; wi < works.length; wi += 1) {
    const passes = works[wi]?.passes;
    if (passes === undefined) continue;
    for (let pi = 0; pi < passes.length; pi += 1) {
      const p = passes[pi];
      if (p?.kind !== 'raster') continue;
      if (p.depthStencilAttachment !== undefined) mask |= TARGET_WRITES_SCENE;
      const cas = p.colorAttachments;
      for (let ci = 0; ci < cas.length; ci += 1) {
        const target = cas[ci]?.target;
        if (target === 'swapchain' || target === 'output') mask |= TARGET_WRITES_SWAPCHAIN;
        else {
          mask |= TARGET_WRITES_COLOR;
          if (target === 'color' || target === 'scene-color') mask |= TARGET_WRITES_SCENE;
        }
      }
    }
  }
  return mask;
}

function resolvePlanStage(
  featurePlacement: RenderFeaturePlacement | undefined,
  works: readonly RenderFeatureWork[],
  fullscreenDecls: readonly RenderFeatureFullscreenProgramDeclaration[] | undefined,
): KernelRenderFeatureStage {
  let effectivePlacement = featurePlacement;
  for (let wi = 0; wi < works.length; wi += 1) {
    const pl = works[wi]?.placement;
    if (pl !== undefined) {
      effectivePlacement = pl;
      break;
    }
  }
  const mask = inspectRasterAttachmentTargets(works);
  const writesScene = (mask & TARGET_WRITES_SCENE) !== 0;
  const writesColor = (mask & TARGET_WRITES_COLOR) !== 0;
  const writesSwapchain = (mask & TARGET_WRITES_SWAPCHAIN) !== 0;
  if (
    effectivePlacement === 'after-tonemap' &&
    !writesColor &&
    (writesSwapchain || works.length === 0)
  ) {
    return 'after-post';
  }
  if (
    effectivePlacement === undefined &&
    (fullscreenDecls === undefined || fullscreenDecls.length === 0) &&
    works.length > 0 &&
    writesScene &&
    !writesSwapchain
  ) {
    return 'scene';
  }
  return mapPlacementToKernelStage(effectivePlacement, fullscreenDecls?.[0]?.stage);
}

function logicalTargetsIncludeOutputDepth(
  logicalTargets: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (logicalTargets === undefined) return false;
  for (const key in logicalTargets) {
    if (Object.hasOwn(logicalTargets, key) && logicalTargets[key] === 'output-depth') return true;
  }
  return false;
}

function planNeedsOutputDepth(works: readonly RenderFeatureWork[]): boolean {
  for (let wi = 0; wi < works.length; wi += 1) {
    const w = works[wi];
    if (w === undefined) continue;
    const resources = w.resources;
    for (let ri = 0; ri < resources.length; ri += 1) {
      const r = resources[ri];
      if (r === undefined) continue;
      if (r.kind === 'graphics-bindings' && logicalTargetsIncludeOutputDepth(r.logicalTargets)) {
        return true;
      }
      if (r.kind === 'fullscreen-program' && r.reads !== undefined) {
        const reads = r.reads;
        for (let di = 0; di < reads.length; di += 1) {
          const rd = reads[di];
          if ((typeof rd === 'string' ? rd : rd?.key) === 'output-depth') return true;
        }
      }
    }
    const passes = w.passes;
    for (let pi = 0; pi < passes.length; pi += 1) {
      const p = passes[pi];
      if (p?.kind === 'raster' && p.sampledTargets !== undefined) {
        const st = p.sampledTargets;
        for (let si = 0; si < st.length; si += 1) {
          if (st[si] === 'output-depth') return true;
        }
      }
    }
  }
  return false;
}

function applyFeatureFormatCaps(
  out: Record<string, unknown>,
  rhiCaps: AdaptRenderFeatureOptions['caps'],
  isWebGl2Fallback: boolean,
): void {
  const rgba16floatRenderable = rhiCaps?.rgba16floatRenderable ?? true;
  out.float32Filterable = rhiCaps?.float32Filterable ?? false;
  out.textureImport = rhiCaps?.textureImport ?? false;
  out.externalTexture = rhiCaps?.externalTexture ?? false;
  out.rgba16floatRenderable = rgba16floatRenderable;
  out.rgba32floatRenderable = rhiCaps?.rgba32floatRenderable ?? rgba16floatRenderable;
  out.rg16floatRenderable = rhiCaps?.rg16floatRenderable ?? rgba16floatRenderable;
  out.rg11b10ufloatRenderable = rhiCaps?.rg11b10ufloatRenderable ?? false;
  out.maxColorAttachments = rhiCaps?.maxColorAttachments ?? (isWebGl2Fallback ? 4 : 8);
  out.textureCompressionBc = rhiCaps?.textureCompressionBc ?? false;
  out.textureCompressionEtc2 = rhiCaps?.textureCompressionEtc2 ?? false;
  out.textureCompressionAstc = rhiCaps?.textureCompressionAstc ?? false;
}

function buildFeaturePlanCaps(
  rhiCaps: AdaptRenderFeatureOptions['caps'],
): import('@forgeax/engine-types/internal/rhi').RhiCaps {
  const isWebGl2Fallback = rhiCaps?.backendKind === 'wgpu-webgl2';
  const compute = rhiCaps?.compute ?? !isWebGl2Fallback;
  const storageBuffer = rhiCaps?.storageBuffer ?? !isWebGl2Fallback;
  const out = {
    compute,
    storageBuffer,
    storageTexture: rhiCaps?.storageTexture ?? compute,
    depthTextureLoad: rhiCaps?.depthTextureLoad ?? !isWebGl2Fallback,
    indirectDrawing: rhiCaps?.indirectDrawing ?? storageBuffer,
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
    float32Filterable: false,
    textureImport: false,
    externalTexture: false,
    rgba16floatRenderable: true,
    rgba32floatRenderable: true,
    rg16floatRenderable: true,
    rg11b10ufloatRenderable: false,
    maxColorAttachments: 8,
    textureCompressionBc: false,
    textureCompressionEtc2: false,
    textureCompressionAstc: false,
  };
  applyFeatureFormatCaps(out, rhiCaps, isWebGl2Fallback);
  return out;
}

interface WorldFeatureAssetLookupLike {
  readonly read?: (handle: number) => unknown;
  readonly resolveSourceAsset?: (handle: number, revision?: number) => unknown;
  /** Installed by a publication receiver; see `createReceivedAssetTable`. */
  readonly resolveMaterialTemplate?: unknown;
}

function resolveFeaturePlanAsset(
  extractedAssetVersions: ReadonlyMap<string, unknown> | undefined,
  worldAssets: WorldFeatureAssetLookupLike | undefined,
  handle: number,
  revision?: number,
) {
  if (revision !== undefined) {
    const captured = extractedAssetVersions?.get(`${handle}:${revision}`);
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
  world: unknown,
  shaderId: string,
  resolveShader: (identifier: string) => string | undefined,
) {
  const reg = (
    (world as { readonly assets?: unknown } | undefined)?.assets as
      | { readonly shaderRegistry?: WorldShaderRegistryLike }
      | undefined
  )?.shaderRegistry;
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

function buildSingleFeaturePlanView(
  featureIdentity: string,
  frameNumber: number,
  deviceGen: number,
  v: AdaptedFeatureBatchView,
  planCaps: import('@forgeax/engine-types/internal/rhi').RhiCaps,
  hdrFormat: GPUTextureFormat,
  depthFormat: GPUTextureFormat,
  outputFormat: GPUTextureFormat,
) {
  const sceneData = createSceneDataCatalog({
    featureIdentity,
    viewIdentity: v.identity,
    deviceGeneration: deviceGen - 1,
    generation: deviceGen,
    planIdentity: `kernel-plan-${frameNumber}`,
    lane: 'direct',
    rgba16floatRenderable: planCaps.rgba16floatRenderable,
    producerPresent: true,
    surfaceAdmissionRevision: 1,
    surfaceAdmission: {
      identity: `kernel-surface-${v.identity}`,
      lane: 'direct',
      status: 'available',
      missingContributorIds: [],
    },
  });
  const targets = [
    { name: 'color', kind: 'color', format: hdrFormat, width: v.width, height: v.height },
    { name: 'depth', kind: 'depth', format: depthFormat, width: v.width, height: v.height },
    {
      name: 'swapchain',
      kind: 'swapchain',
      format: outputFormat,
      width: v.width,
      height: v.height,
    },
  ];
  if (v.selectedView === undefined) {
    return {
      identity: v.identity,
      render: v.render,
      width: v.width,
      height: v.height,
      frame: { frameNumber, width: v.width, height: v.height },
      sceneData,
      targets,
    };
  }
  return {
    identity: v.identity,
    render: v.render,
    width: v.width,
    height: v.height,
    frame: { frameNumber, width: v.width, height: v.height },
    selectedView: v.selectedView,
    sceneData,
    targets,
  };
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
  if (views.length === 1) {
    return [
      buildSingleFeaturePlanView(
        featureIdentity,
        frameNumber,
        deviceGen,
        views[0] as AdaptedFeatureBatchView,
        planCaps,
        hdrFormat,
        depthFormat,
        outputFormat,
      ),
    ];
  }
  const out = new Array(views.length);
  for (let i = 0; i < views.length; i += 1) {
    out[i] = buildSingleFeaturePlanView(
      featureIdentity,
      frameNumber,
      deviceGen,
      views[i] as AdaptedFeatureBatchView,
      planCaps,
      hdrFormat,
      depthFormat,
      outputFormat,
    );
  }
  return out;
}

function collectHeldViewScopes(views: readonly AdaptedFeatureBatchView[]): Set<string> | undefined {
  let heldViewScopes: Set<string> | undefined;
  for (let i = 0; i < views.length; i += 1) {
    const v = views[i];
    if (v !== undefined && !v.render) {
      heldViewScopes ??= new Set<string>();
      heldViewScopes.add(`view:${v.identity}`);
    }
  }
  return heldViewScopes;
}

function reconcileSingleWorkNoHeld(
  only: RenderFeatureWork,
  retainedViewWorks: Map<string, RenderFeatureWork>,
): void {
  if (only.scope === 'frame') {
    if (retainedViewWorks.size > 0) retainedViewWorks.clear();
    return;
  }
  const onlyKey = workScopeKey(only.scope);
  if (retainedViewWorks.size === 1 && retainedViewWorks.has(onlyKey)) {
    retainedViewWorks.set(onlyKey, only);
    return;
  }
  if (retainedViewWorks.size > 0) retainedViewWorks.clear();
  retainedViewWorks.set(onlyKey, only);
}

function hasAnyViewScopeWork(planWorks: readonly RenderFeatureWork[]): boolean {
  for (let i = 0; i < planWorks.length; i += 1) {
    if (planWorks[i]?.scope !== 'frame') return true;
  }
  return false;
}

function reconcileMultipleRetainedWorks(
  planWorks: readonly RenderFeatureWork[],
  heldViewScopes: ReadonlySet<string> | undefined,
  retainedViewWorks: Map<string, RenderFeatureWork>,
): readonly RenderFeatureWork[] {
  const presentScopes = new Set<string>();
  for (let i = 0; i < planWorks.length; i += 1) {
    const w = planWorks[i];
    if (w === undefined) continue;
    const sk = workScopeKey(w.scope);
    presentScopes.add(sk);
    if (sk !== 'frame') retainedViewWorks.set(sk, w);
  }
  let works: RenderFeatureWork[] | undefined;
  if (heldViewScopes !== undefined) {
    for (const heldScope of heldViewScopes) {
      if (!presentScopes.has(heldScope)) {
        const prev = retainedViewWorks.get(heldScope);
        if (prev !== undefined) {
          works ??= [...planWorks];
          works.push(prev);
        }
      }
    }
  }
  if (retainedViewWorks.size > 0) {
    for (const sk of retainedViewWorks.keys()) {
      if (!presentScopes.has(sk) && heldViewScopes?.has(sk) !== true) {
        retainedViewWorks.delete(sk);
      }
    }
  }
  return works ?? planWorks;
}

function reconcileRetainedWorksWithMap(
  planWorks: readonly RenderFeatureWork[],
  heldViewScopes: ReadonlySet<string> | undefined,
  retainedViewWorks: Map<string, RenderFeatureWork>,
): readonly RenderFeatureWork[] {
  const noHeld = heldViewScopes === undefined || heldViewScopes.size === 0;
  if (noHeld && planWorks.length === 0) {
    if (retainedViewWorks.size > 0) retainedViewWorks.clear();
    return planWorks;
  }
  if (noHeld && planWorks.length === 1 && planWorks[0] !== undefined) {
    reconcileSingleWorkNoHeld(planWorks[0], retainedViewWorks);
    return planWorks;
  }
  if (retainedViewWorks.size === 0 && noHeld && !hasAnyViewScopeWork(planWorks)) {
    return planWorks;
  }
  return reconcileMultipleRetainedWorks(planWorks, heldViewScopes, retainedViewWorks);
}

/**
 * Adapts a declarative `@forgeax/engine-render` `RenderFeature<FrameData>` (fullscreen post
 * passes, compute passes, storage buffers, multi-pass intermediate render targets, custom draw
 * passes, buffer/texture readbacks) into a `KernelRenderFeature<KernelStandardPipelineFrame>`
 * executing directly inside `KernelRenderGraph`.
 */
// biome-ignore lint/suspicious/noExplicitAny: decoupled host feature adapter
export function adaptRenderFeatureToKernelImpl<FrameData = any>(
  // biome-ignore lint/suspicious/noExplicitAny: decoupled host feature adapter
  feature: any,
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  options?: AdaptRenderFeatureOptions & {
    readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
    readonly worldHooks?: FeatureBridgeWorldHooks | undefined;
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
  const registry = new FeatureBridgeResourceRegistry(assets, {
    collectSceneDepthDraws: options?.worldHooks?.collectSceneDepthDraws,
    extractSceneSdfRows: options?.worldHooks?.extractSceneSdfRows,
  });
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
  const liveGeneral: LiveGeneralPlanState = {
    works: [],
    computeBindings,
    graphicsBindings,
    computePrograms,
    graphicsPrograms,
    passesByKey,
    passWorkScopeByKey,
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

  const reconcileRetainedWorks = (
    planWorks: readonly RenderFeatureWork[],
    heldViewScopes: ReadonlySet<string> | undefined,
  ): readonly RenderFeatureWork[] =>
    reconcileRetainedWorksWithMap(planWorks, heldViewScopes, retainedViewWorks);

  const extractRawMaterialTexHandle = (raw: unknown): number | undefined => {
    if (typeof raw === 'number') return raw;
    if (raw && typeof raw === 'object' && 'texture' in raw) {
      const t = (raw as { readonly texture?: unknown }).texture;
      if (typeof t === 'number') return t;
    }
    return undefined;
  };

  const collectFeatureMaterialTextures = (
    world: unknown,
    v: Record<string, unknown>,
    paramSchema: readonly MaterialParamSchemaEntryLike[],
    resolveSourceHandle?: (h: number) => number | undefined,
  ) => {
    const textures: (TextureId | undefined)[] = [];
    const texturesByName: Record<string, TextureId | undefined> = {};
    for (const param of paramSchema) {
      if (param.type !== 'texture2d' && param.type !== 'texture') continue;
      const th = extractRawMaterialTexHandle(v[param.name]);
      const mapped = th !== undefined ? (resolveSourceHandle?.(th) ?? th) : undefined;
      const resolvedTex =
        mapped !== undefined ? registry.resolveAssetTexture(world, mapped) : undefined;
      textures.push(resolvedTex);
      texturesByName[param.name] = resolvedTex;
    }
    return { textures, texturesByName };
  };

  const buildFeatureMaterialSnapshot = (
    v: Record<string, unknown>,
    paramSchema: readonly MaterialParamSchemaEntryLike[] | undefined,
    texInfo:
      | {
          readonly textures: (TextureId | undefined)[];
          readonly texturesByName: Record<string, TextureId | undefined>;
        }
      | undefined,
  ) => ({
    baseColor: Array.isArray(v.baseColor) ? (v.baseColor as number[]) : undefined,
    metallic: typeof v.metallic === 'number' ? v.metallic : undefined,
    roughness: typeof v.roughness === 'number' ? v.roughness : undefined,
    emissive: Array.isArray(v.emissive) ? (v.emissive as number[]) : undefined,
    emissiveIntensity: typeof v.emissiveIntensity === 'number' ? v.emissiveIntensity : undefined,
    ...(paramSchema ? { paramSchema } : {}),
    rawValues: v,
    ...(texInfo?.textures.length ? { textures: texInfo.textures } : {}),
    ...(texInfo ? { texturesByName: texInfo.texturesByName } : {}),
  });

  const resolveFeatureMaterialValues = (world: unknown, handle: number) => {
    const assetsObj = (world as { readonly assets?: unknown } | undefined)?.assets as
      | {
          readonly shaderRegistry?: WorldShaderRegistryLike;
          readonly resolveSourceAsset?: (
            h: number,
            rev?: number,
          ) => {
            readonly ok: boolean;
            readonly value?: {
              readonly values?: Record<string, unknown>;
              readonly parameters?: readonly MaterialParamSchemaEntryLike[];
              readonly passes?: readonly { readonly program?: { readonly module?: string } }[];
            };
          };
          readonly resolveSourceHandle?: (h: number) => number | undefined;
          readonly read?: (h: number) => {
            readonly ok: boolean;
            readonly value?: {
              readonly values?: Record<string, unknown>;
              readonly parameters?: readonly MaterialParamSchemaEntryLike[];
              readonly passes?: readonly { readonly program?: { readonly module?: string } }[];
            };
          };
        }
      | undefined;
    const res = assetsObj?.resolveSourceAsset?.(handle) ?? assetsObj?.read?.(handle);
    const valObj = res?.ok ? res.value : undefined;
    const v = valObj?.values;
    if (!v || !valObj) return undefined;
    const mod = valObj.passes?.[0]?.program?.module;
    const info =
      mod !== undefined
        ? resolveMaterialManifestInfoFromRegistry(assetsObj?.shaderRegistry, mod)
        : undefined;
    const paramSchema =
      info?.paramSchema ?? (valObj.parameters?.length ? valObj.parameters : undefined);
    const texInfo = paramSchema
      ? collectFeatureMaterialTextures(world, v, paramSchema, assetsObj?.resolveSourceHandle)
      : undefined;
    return buildFeatureMaterialSnapshot(v, paramSchema, texInfo);
  };

  const syncPlan = (
    plan: RenderFeaturePlan,
    world: unknown,
    heldViewScopes: ReadonlySet<string> | undefined,
    baseResolveShader: (id: string) => string | undefined,
  ): boolean => {
    const works = reconcileRetainedWorks(plan.work, heldViewScopes);
    const fsDecls = extractFullscreenDeclarations(plan);
    const hasFsDecls = fsDecls !== undefined && fsDecls.length > 0;
    const nextStage = resolvePlanStage(feature.placement, works, fsDecls);
    const targetFormat = resolveStageColorFormat(nextStage, hdrFormat, outputFormat);
    const stageChanged = nextStage !== activeStage;
    let resolveShaderSource = baseResolveShader;
    if (hasFsDecls) {
      if (fsDecls.length === 1) {
        const singleFs = fsDecls[0] as RenderFeatureFullscreenProgramDeclaration;
        resolveShaderSource = (id: string): string | undefined =>
          singleFs.name === id ? singleFs.source : baseResolveShader(id);
      } else {
        const fsByName = new Map<string, string>();
        for (let i = 0; i < fsDecls.length; i += 1) {
          const d = fsDecls[i];
          if (d !== undefined) fsByName.set(d.name, d.source);
        }
        resolveShaderSource = (id: string): string | undefined =>
          fsByName.get(id) ?? baseResolveShader(id);
      }
    }
    const planError = validateFeatureWorkPlan(works, resolveShaderSource, world);
    if (planError !== undefined) return handlePlanFailure(planError);
    const recovered = featureFailed || featureDisabled;
    [featureFailed, featureDisabled, latestError] = [false, false, undefined];
    const fsChanged = hasFsDecls
      ? (() => {
          const implicitFs = resolveImplicitFullscreenDecls(fsDecls, works);
          const worldParams =
            implicitFs.length > 0
              ? options?.worldHooks?.readWorldParams?.(world, feature.identity)
              : undefined;
          return syncFullscreen(implicitFs, nextStage, targetFormat, worldParams);
        })()
      : orderedPrograms.length > 0 || lastFullscreenSignature !== ''
        ? syncFullscreen([], nextStage, targetFormat, undefined)
        : false;
    const resChanged = registry.sync(plan.work, {
      featureIdentity: feature.identity,
      defaultColorFormat: targetFormat,
      resolveShaderSource,
      world,
      retainScopes: heldViewScopes,
    });
    const nextGeneralSig = buildGeneralPlanTopologySignature(works, feature.identity);
    const generalChanged = nextGeneralSig !== lastGeneralSignature;
    [lastGeneralSignature, activeStage] = [nextGeneralSig, nextStage];
    liveGeneral.works = works;
    refillLivePlanMaps(
      works,
      computeBindings,
      graphicsBindings,
      computePrograms,
      graphicsPrograms,
      passesByKey,
      passWorkScopeByKey,
    );
    if (graphicsBindings.size > 0) {
      liveGeneral.fog = options?.worldHooks?.readWorldFog?.(world);
      liveGeneral.lighting = options?.worldHooks?.readWorldLighting?.(world);
    } else {
      liveGeneral.fog = undefined;
      liveGeneral.lighting = undefined;
    }
    liveGeneral.resolveMaterial =
      graphicsBindings.size > 0 ? (h: number) => resolveFeatureMaterialValues(world, h) : undefined;
    lastPlanReadbacks = plan.readbacks ?? [];
    lastSourceFeedback = plan.sourceFeedback;
    const nextOutDepth = planNeedsOutputDepth(liveGeneral.works);
    const outDepthChanged = nextOutDepth !== activeNeedsOutputDepth;
    activeNeedsOutputDepth = nextOutDepth;
    return (
      recovered || stageChanged || outDepthChanged || fsChanged || resChanged || generalChanged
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

  const buildSubmissionSummary = (): RenderFeatureSubmission => ({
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
    world: unknown,
    frameNumber: number,
    views: readonly AdaptedFeatureBatchView[],
    publishedData?: unknown,
  ): boolean => {
    let extractedAssetVersions: Map<string, unknown> | undefined;
    let frameData: FrameData;
    if (publishedData !== undefined) {
      frameData = publishedData as FrameData;
      lastWasPublished = true;
    } else {
      lastWasPublished = false;
      let extViews: unknown[];
      if (views.length === 1) {
        const v = views[0] as AdaptedFeatureBatchView;
        extViews = [
          v.selectedView === undefined
            ? {
                identity: v.identity,
                render: v.render,
                frameSize: { width: v.width, height: v.height },
              }
            : {
                identity: v.identity,
                render: v.render,
                frameSize: { width: v.width, height: v.height },
                selectedView: v.selectedView,
              },
        ];
      } else {
        extViews = views.map((v) =>
          v.selectedView === undefined
            ? {
                identity: v.identity,
                render: v.render,
                frameSize: { width: v.width, height: v.height },
              }
            : {
                identity: v.identity,
                render: v.render,
                frameSize: { width: v.width, height: v.height },
                selectedView: v.selectedView,
              },
        );
      }
      const extRes = feature.extract({
        world,
        frameNumber,
        views: extViews as never,
        referenceAssetVersion(entry: {
          readonly handle: number;
          readonly revision: number;
          readonly value: unknown;
        }) {
          extractedAssetVersions ??= new Map<string, unknown>();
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
    const worldAssets = (world as { readonly assets?: unknown } | undefined)?.assets as
      | WorldFeatureAssetLookupLike
      | undefined;
    const deviceGen = Math.max(1, (options?.getDeviceGeneration?.() ?? 1) | 0);
    const planCaps = buildFeaturePlanCaps(options?.caps);
    const deviceLimits = options?.deviceLimits;
    const materialShape = computeRenderMaterialContextShape(planCaps, deviceLimits);
    const planRes = feature.plan(frameData, {
      frameNumber,
      frame: { frameNumber },
      generation: deviceGen,
      deviceGeneration: deviceGen,
      caps: planCaps,
      limits: deviceLimits,
      materialContext: materialShape.materialContext,
      resolveAsset: (handle: number, revision?: number) =>
        resolveFeaturePlanAsset(extractedAssetVersions, worldAssets, handle, revision),
      resolveMaterialTemplate: worldAssets?.resolveMaterialTemplate,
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
    let missingCap: RenderFeatureCapabilityKey | undefined;
    const reqCaps = feature.requiredCapabilities as
      | readonly RenderFeatureCapabilityKey[]
      | undefined;
    if (reqCaps !== undefined) {
      for (let i = 0; i < reqCaps.length; i += 1) {
        const cap = reqCaps[i];
        if (cap !== undefined && planCaps[cap] !== true) {
          missingCap = cap;
          break;
        }
      }
    }
    if (missingCap !== undefined) {
      const planWorks = planRes.value.work;
      let planHasActiveWork = (extractFullscreenDeclarations(planRes.value)?.length ?? 0) > 0;
      if (!planHasActiveWork && planWorks !== undefined) {
        for (let wi = 0; wi < planWorks.length; wi += 1) {
          const w = planWorks[wi];
          if (w !== undefined && (w.resources.length > 0 || w.passes.length > 0)) {
            planHasActiveWork = true;
            break;
          }
        }
      }
      if (planHasActiveWork) {
        return handleMissingCapability(missingCap);
      }
    }
    return syncPlan(planRes.value, world, collectHeldViewScopes(views), resolveShader);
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
      world: unknown,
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
    getResourceBufferId(name: string): BufferId | undefined {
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
