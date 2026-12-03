// Direct-to-RenderKernel GLSL/WGSL shader bridge for Three.js ShaderMaterial, RawShaderMaterial,
// onBeforeCompile hooked materials, FullScreenQuad, and EffectComposer ShaderPass / ThreeFullscreenPass.
// Translates Three GLSL once per program signature via @forgeax/engine-shader-compiler/program
// and registers standalone @group(0) ShaderPrograms directly on RenderKernel.

import {
  type BufferId,
  KERNEL_VERTEX_LAYOUT_STANDARD,
  type KernelAssetApi,
  type KernelBlendMode,
  type KernelStandardCustomDraw,
  type KernelStandardCustomDrawTexture,
  type KernelStandardCustomShadowDraw,
  type KernelStandardFogInput,
  type KernelStandardLightInput,
  type KernelStandardShadowAtlasState,
  type KernelStandardSkylightInput,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { type ShaderReflectionMember, sha256 } from '@forgeax/engine-types';
import {
  AddEquation,
  AdditiveBlending,
  BackSide,
  type Camera,
  CustomBlending,
  DepthTexture,
  DoubleSide,
  DstAlphaFactor,
  DstColorFactor,
  type InstancedMesh,
  type Material,
  Matrix3,
  Matrix4,
  MaxEquation,
  type Mesh,
  MinEquation,
  MultiplyBlending,
  NoBlending,
  NormalBlending,
  OneFactor,
  OneMinusDstAlphaFactor,
  OneMinusDstColorFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  OrthographicCamera,
  ReverseSubtractEquation,
  type ShaderMaterial,
  SrcAlphaFactor,
  SrcAlphaSaturateFactor,
  SrcColorFactor,
  SubtractEquation,
  SubtractiveBlending,
  type Texture,
  Vector3,
  WebGPUCoordinateSystem,
  ZeroFactor,
} from 'three/src/Three.Core.js';
import type { ThreeFullscreenEntry, ThreeFullscreenPass } from '../fullscreen-pass';
import { isShaderMaterial } from '../glsl-material';
import {
  assembleThreeGlsl,
  flipGlslTexelFetchY,
  GLSL_UNIFORMITY_DIRECTIVE,
  writeThreeUniforms,
} from '../glsl-program';
import {
  compileHookedShader,
  type HookedMaterial,
  hasDirectCompileHook,
  stockDefines,
  type ThreeStockShader,
} from '../glsl-stock';
import { threeFullscreenPass } from '../post-processing';
import type {
  DirectCustomAttrMeshEntry,
  DirectMeshEntry,
  DirectPointsMeshEntry,
  ThreeDirectAssetCache,
} from './direct-asset-cache';
import {
  DirectHookedLightPacker,
  injectDirectHookedLightingGlsl,
  injectDirectHookedVertexGlsl,
  isLitHookedMaterialType,
} from './direct-hooked-lighting';
import {
  buildInstancedVertexSetup,
  DirectCustomShadowHelper,
  DirectInstanceBufferCache,
  type DirectInstancedBufferEntry,
} from './direct-instancing';
import { POINT_VIEWPORT_UNIFORM, transformGlslForPointSprites } from './direct-points-sprite';

const MAX_CACHED_PROGRAMS = 64;
const RENDER_HEIGHT_UNIFORM = 'three_renderHeight';
const EMPTY_CUSTOM_TEXTURES: readonly KernelStandardCustomDrawTexture[] = Object.freeze([]);

const SAMPLER_KIND_2D = 0;
const SAMPLER_KIND_CUBE = 1;
const SAMPLER_KIND_SHADOW = 2;
const SAMPLER_KIND_ENV_CUBE = 3;

const FRAME_INVARIANT_OWNED_UNIFORMS = new Set<string>([
  'receiveShadow',
  'ambientLightColor',
  'toneMappingExposure',
  'projectionMatrix',
  'viewMatrix',
  'cameraPosition',
  'isOrthographic',
  RENDER_HEIGHT_UNIFORM,
  POINT_VIEWPORT_UNIFORM,
  'fxDirectLightCounts',
  'fxDirectHemiGround',
  'fxDirectDirDir',
  'fxDirectDirColor',
  'fxDirectPointPos',
  'fxDirectPointColor',
  'fxDirectSpotPos',
  'fxDirectSpotDir',
  'fxDirectSpotColor',
  'fxDirectSpotMeta',
  'fxDirectShadowVP',
  'fxDirectShadowMeta',
  'fxDirectShadowGrid',
  'fxDirectPointShadowPos',
  'fxDirectPointShadowMeta',
  'fxDirectEnvMeta',
  'fxDirectFogColor',
  'fxDirectFogParams',
]);

interface BoundSamplerSlot {
  readonly name: string;
  readonly textureBinding: number;
  readonly samplerBinding: number | undefined;
  readonly isCube: boolean;
  readonly kind: 0 | 1 | 2 | 3;
}

interface CompiledMeshProgram {
  readonly key: string;
  readonly shaderId: ShaderProgramId;
  readonly uniformBinding: number;
  readonly uniformByteSize: number;
  readonly members: readonly ShaderReflectionMember[];
  readonly frameMembers: readonly ShaderReflectionMember[];
  readonly drawMembers: readonly ShaderReflectionMember[];
  readonly frameTemplateBytes: Uint8Array;
  frameTemplateEpoch: number;
  frameTemplateCamera: Camera | undefined;
  frameTemplateW: number;
  frameTemplateH: number;
  frameTemplateAmb0: number;
  frameTemplateAmb1: number;
  frameTemplateAmb2: number;
  readonly samplers: readonly BoundSamplerSlot[];
  lastUsedFrame: number;
}

interface MutableCustomDrawTexture {
  slot: number;
  textureId: TextureId;
  depthAspect?: boolean | undefined;
  cubeView?: boolean | undefined;
  samplerSlot?: number | undefined;
  samplerId?: SamplerId | undefined;
}

interface CachedMaterialTextures {
  shaderId: ShaderProgramId;
  frame: number;
  shadowTexId: TextureId | undefined;
  envCubeTexId: TextureId | undefined;
  readonly texRefs: (Texture | undefined)[];
  readonly texVersions: number[];
  readonly textures: MutableCustomDrawTexture[];
}

interface MutableCustomDraw {
  shader: ShaderProgramId;
  meshId: number;
  vertexLayoutId: 1 | 2;
  indexCount: number;
  vertexCount: number;
  isUint32Index: boolean;
  firstIndex: number;
  baseVertex: number;
  firstVertex: number;
  instanceCount?: number | undefined;
  firstInstance?: number | undefined;
  instanceBufferId?: BufferId | undefined;
  uniformSlot?: number | undefined;
  uniformBytes?: Uint8Array | undefined;
  textures: readonly KernelStandardCustomDrawTexture[];
}

interface MeshProgramEntry {
  program?: CompiledMeshProgram;
  error?: unknown;
  promise?: Promise<void>;
  lastUsedFrame: number;
}

interface CompiledFullscreenProgram {
  readonly key: string;
  readonly shaderId: ShaderProgramId;
  readonly textureBinding: number;
  readonly samplerBinding: number | undefined;
  readonly uniformBinding: number | undefined;
  readonly uniformByteSize: number;
  readonly members: readonly ShaderReflectionMember[];
  readonly textureID: string;
  readonly cookedWrite?: (material: ShaderMaterial, bytes: Uint8Array) => void;
  lastUsedFrame: number;
}

interface FullscreenProgramEntry {
  program?: CompiledFullscreenProgram;
  error?: unknown;
  promise?: Promise<void>;
  lastUsedFrame: number;
}

interface HookedMaterialCacheEntry {
  readonly version: number;
  readonly cacheKey: string;
  state?: { readonly shader: ThreeStockShader; readonly refresh: () => void };
  error?: unknown;
  promise?: Promise<void>;
}

interface FastMeshProgramCache {
  readonly version: number;
  readonly externalTextureVersion: number;
  readonly formatKey: string;
  readonly hasDepth: boolean;
  readonly blendKey: string;
  readonly cullMode: 'none' | 'front' | 'back';
  readonly depthWrite: boolean;
  readonly depthTest: boolean;
  readonly pointsLayoutKey: string;
  readonly entry: MeshProgramEntry;
  readonly uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>;
  readonly hookedRefresh?: (() => void) | undefined;
}

interface FastFullscreenProgramCache {
  readonly version: number;
  readonly textureID: string;
  readonly outputFormat: GPUTextureFormat;
  readonly entry: FullscreenProgramEntry;
}

const FULLSCREEN_CAMERA = {
  viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  cameraPosition: [0, 0, 0],
  isOrthographic: true,
};

const tempModelMat = new Matrix4();
const tempModelViewMat = new Matrix4();
const tempNormalMat = new Matrix3();
const tempCamPos = new Vector3();

function collectMaterialSamplers(
  uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>,
  assets: ThreeDirectAssetCache,
): {
  readonly flipped: string[];
  readonly depth: string[];
  readonly signature: string;
} {
  const flipped: string[] = [];
  const depth: string[] = [];
  let sig = '';
  for (const name of Object.keys(uniforms).sort()) {
    const val = uniforms[name]?.value;
    if (val !== null && typeof val === 'object' && 'isTexture' in val) {
      const tex = val as Texture;
      const entry = assets.ensureTexture(tex);
      const isExternal = tex.isRenderTargetTexture === true || entry?.external === true;
      const isDepth = tex instanceof DepthTexture || entry?.isDepthTexture === true;
      if (isExternal) flipped.push(name);
      if (isDepth) depth.push(name);
      sig += `${name}:${isExternal ? 1 : 0}:${isDepth ? 1 : 0};`;
    }
  }
  return { flipped, depth, signature: sig };
}

function isBindingStaticallyUsed(wgsl: string, group: number, binding: number): boolean {
  const declRe = new RegExp(
    `@group\\(${group}\\)\\s+@binding\\(${binding}\\)\\s+var(?:<[^>]+>)?\\s+([A-Za-z_][A-Za-z0-9_]*)`,
  );
  const match = declRe.exec(wgsl);
  if (match === null) return false;
  const ident = match[1];
  if (ident === undefined) return false;
  const useRe = new RegExp(`\\b${ident}\\b`, 'g');
  let count = 0;
  while (useRe.exec(wgsl) !== null) {
    count += 1;
    if (count >= 2) return true;
  }
  return false;
}

function isBindingCubeTexture(wgsl: string, group: number, binding: number): boolean {
  const declRe = new RegExp(
    `@group\\(${group}\\)\\s+@binding\\(${binding}\\)\\s+var\\s+[A-Za-z_][A-Za-z0-9_]*\\s*:\\s*texture_cube<`,
  );
  return declRe.test(wgsl);
}

function extractSamplerSlots(
  boundGlobals: readonly {
    readonly group: number;
    readonly binding: number;
    readonly name?: string | undefined;
    readonly resourceKind: string;
  }[],
  group: number,
  wgsl: string,
): BoundSamplerSlot[] {
  const textures = boundGlobals.filter((g) => g.group === group && g.resourceKind === 'texture');
  const samplers = boundGlobals.filter(
    (g) =>
      g.group === group &&
      g.resourceKind === 'sampler' &&
      isBindingStaticallyUsed(wgsl, group, g.binding),
  );
  const usedSamplers = new Set<number>();
  const slots: BoundSamplerSlot[] = [];
  for (const tex of textures) {
    if (tex.name === undefined) continue;
    if (!isBindingStaticallyUsed(wgsl, group, tex.binding)) continue;
    const match =
      samplers.find(
        (s) =>
          !usedSamplers.has(s.binding) && (s.name === tex.name || s.name === `${tex.name}_sampler`),
      ) ??
      samplers.find((s) => !usedSamplers.has(s.binding) && s.binding === tex.binding + 1) ??
      samplers.find((s) => !usedSamplers.has(s.binding) && s.binding === tex.binding - 1);
    const samplerBinding = match?.binding;
    if (samplerBinding !== undefined) usedSamplers.add(samplerBinding);
    const isCube = isBindingCubeTexture(wgsl, group, tex.binding);
    const kind: 0 | 1 | 2 | 3 =
      tex.name === 'fxDirectShadowMap'
        ? SAMPLER_KIND_SHADOW
        : tex.name === 'fxDirectEnvCube'
          ? SAMPLER_KIND_ENV_CUBE
          : isCube
            ? SAMPLER_KIND_CUBE
            : SAMPLER_KIND_2D;
    slots.push({
      name: tex.name,
      textureBinding: tex.binding,
      samplerBinding,
      isCube,
      kind,
    });
  }
  return slots;
}

const BLEND_FACTOR_MAP: Readonly<Record<number, GPUBlendFactor>> = {
  [ZeroFactor]: 'zero',
  [OneFactor]: 'one',
  [SrcColorFactor]: 'src',
  [OneMinusSrcColorFactor]: 'one-minus-src',
  [SrcAlphaFactor]: 'src-alpha',
  [OneMinusSrcAlphaFactor]: 'one-minus-src-alpha',
  [DstAlphaFactor]: 'dst-alpha',
  [OneMinusDstAlphaFactor]: 'one-minus-dst-alpha',
  [DstColorFactor]: 'dst',
  [OneMinusDstColorFactor]: 'one-minus-dst',
  [SrcAlphaSaturateFactor]: 'src-alpha-saturated',
};

const BLEND_OP_MAP: Readonly<Record<number, GPUBlendOperation>> = {
  [AddEquation]: 'add',
  [SubtractEquation]: 'subtract',
  [ReverseSubtractEquation]: 'reverse-subtract',
  [MinEquation]: 'min',
  [MaxEquation]: 'max',
};

interface ResolvedMaterialBlend {
  readonly blendMode: KernelBlendMode;
  readonly blendState?: GPUBlendState;
  readonly key: string;
}

function resolveBlendComponent(src: number, dst: number, eq: number): GPUBlendComponent {
  const operation = BLEND_OP_MAP[eq] ?? 'add';
  if (operation === 'min' || operation === 'max') return { operation };
  return {
    operation,
    srcFactor: BLEND_FACTOR_MAP[src] ?? 'one',
    dstFactor: BLEND_FACTOR_MAP[dst] ?? 'zero',
  };
}

function resolveMaterialBlend(material: Material): ResolvedMaterialBlend {
  const b = material.blending;
  if (b === NoBlending) return { blendMode: 'none', key: 'none' };
  if (b === CustomBlending) {
    const color = resolveBlendComponent(
      material.blendSrc,
      material.blendDst,
      material.blendEquation,
    );
    const alpha = resolveBlendComponent(
      material.blendSrcAlpha ?? material.blendSrc,
      material.blendDstAlpha ?? material.blendDst,
      material.blendEquationAlpha ?? material.blendEquation,
    );
    const key = `custom:${color.operation}:${color.srcFactor ?? ''}:${color.dstFactor ?? ''}:${alpha.operation}:${alpha.srcFactor ?? ''}:${alpha.dstFactor ?? ''}`;
    return { blendMode: 'none', blendState: { color, alpha }, key };
  }
  if (b === MultiplyBlending) {
    if (material.premultipliedAlpha) {
      const blendState: GPUBlendState = {
        color: { srcFactor: 'dst', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
      };
      return { blendMode: 'multiply', blendState, key: 'multiply-premul' };
    }
    return { blendMode: 'multiply', key: 'multiply' };
  }
  if (b === SubtractiveBlending) return { blendMode: 'subtractive', key: 'subtractive' };
  if (b === AdditiveBlending) {
    if (material.premultipliedAlpha) {
      const blendState: GPUBlendState = {
        color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      };
      return { blendMode: 'additive', blendState, key: 'additive-premul' };
    }
    return { blendMode: 'additive', key: 'additive' };
  }
  if (b === NormalBlending && material.transparent === true) {
    const mode = material.premultipliedAlpha ? 'premultiplied' : 'alpha';
    return { blendMode: mode, key: mode };
  }
  return { blendMode: 'none', key: 'none' };
}

function mapMaterialCullMode(material: Material): 'none' | 'front' | 'back' {
  if (material.side === DoubleSide) return 'none';
  if (material.side === BackSide) return 'front';
  return 'back';
}

function resolveMeshVertexSetup(
  pointsMesh: DirectPointsMeshEntry | undefined,
  customLayout: DirectCustomAttrMeshEntry | undefined,
  hasVertexColor: boolean,
  instanced: DirectInstancedBufferEntry | undefined,
): {
  readonly inputLocations: Record<string, number>;
  readonly vertexBufferLayouts: readonly GPUVertexBufferLayout[];
} {
  const baseLocations: Record<string, number> =
    pointsMesh !== undefined
      ? { ...pointsMesh.inputLocations }
      : customLayout !== undefined
        ? { ...customLayout.inputLocations }
        : hasVertexColor
          ? { position: 0, normal: 1, uv: 2, color: 3 }
          : { position: 0, normal: 1, uv: 2, tangent: 3 };
  const baseLayouts: readonly GPUVertexBufferLayout[] =
    pointsMesh !== undefined
      ? [pointsMesh.vertexBufferLayout]
      : customLayout !== undefined
        ? [customLayout.vertexBufferLayout]
        : KERNEL_VERTEX_LAYOUT_STANDARD;
  if (instanced === undefined) {
    return { inputLocations: baseLocations, vertexBufferLayouts: baseLayouts };
  }
  return buildInstancedVertexSetup(baseLayouts, baseLocations, instanced.hasColor);
}

function mergeInstancingDefines(
  base: Readonly<Record<string, unknown>> | undefined,
  raw: boolean,
  instanced: DirectInstancedBufferEntry | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (raw || instanced === undefined) return base;
  return {
    ...(base ?? {}),
    USE_INSTANCING: '',
    ...(instanced.hasColor ? { USE_INSTANCING_COLOR: '' } : {}),
  };
}

export class ThreeDirectGlslBridge {
  private readonly assetsApi: KernelAssetApi;
  private readonly assetCache: ThreeDirectAssetCache;
  private readonly defaultTextureId: TextureId;
  private readonly defaultSamplerId: SamplerId;
  private readonly meshPrograms = new Map<string, MeshProgramEntry>();
  private readonly fullscreenPrograms = new Map<string, FullscreenProgramEntry>();
  private readonly fastMeshLookup = new WeakMap<Material, FastMeshProgramCache>();
  private readonly fastFsLookup = new WeakMap<Material, FastFullscreenProgramCache>();
  private readonly hookedMaterials = new WeakMap<HookedMaterial, HookedMaterialCacheEntry>();
  private readonly cachedMaterialTextures = new WeakMap<Material, CachedMaterialTextures>();
  private readonly pendingPromises = new Set<Promise<void>>();
  private readonly uniformScratchPool: Uint8Array[] = [];
  private readonly uniformScratchViews: (Uint8Array | undefined)[] = [];
  private uniformScratchCursor = 0;
  private readonly drawPool: MutableCustomDraw[] = [];
  private drawPoolCursor = 0;
  private readonly instanceBuffers: DirectInstanceBufferCache;
  private readonly shadowHelper: DirectCustomShadowHelper;
  private readonly hookedLightPacker = new DirectHookedLightPacker();
  private lightingEpoch = 0;
  private cachedProjCamera: Camera | undefined;
  private cachedProjEpoch = -1;
  private shadowAtlasTextureId: TextureId | undefined;
  private fallbackDepthTextureId: TextureId | undefined;
  private envCubeTextureId: TextureId | undefined;
  private fallbackEnvCubeTextureId: TextureId | undefined;
  private readonly ownedCamPos: [number, number, number] = [0, 0, 0];
  private readonly ownedPointViewport = new Float32Array(2);
  private readonly ownedProjMat = new Float32Array(16);
  private readonly ownedScratch: Record<string, unknown> = {
    receiveShadow: true,
    ambientLightColor: [0.25, 0.27, 0.3],
    toneMappingExposure: 1.0,
    modelMatrix: tempModelMat.elements,
    modelViewMatrix: tempModelViewMat.elements,
    projectionMatrix: tempModelMat.elements,
    viewMatrix: tempModelMat.elements,
    normalMatrix: tempNormalMat.elements,
    cameraPosition: [0, 0, 0],
    isOrthographic: false,
    [RENDER_HEIGHT_UNIFORM]: 1,
    [POINT_VIEWPORT_UNIFORM]: [1, 1],
  };
  private readonly fsOwnedScratch: Record<string, unknown> = {
    ...FULLSCREEN_CAMERA,
    [RENDER_HEIGHT_UNIFORM]: 1,
  };
  private frameCounter = 0;

  constructor(
    assetsApi: KernelAssetApi,
    assetCache: ThreeDirectAssetCache,
    defaultTextureId: TextureId,
    defaultSamplerId: SamplerId,
  ) {
    this.assetsApi = assetsApi;
    this.assetCache = assetCache;
    this.defaultTextureId = defaultTextureId;
    this.defaultSamplerId = defaultSamplerId;
    this.instanceBuffers = new DirectInstanceBufferCache(assetsApi);
    this.shadowHelper = new DirectCustomShadowHelper(assetsApi, assetCache, defaultSamplerId);
    this.hookedLightPacker.attachTo(this.ownedScratch);
  }

  ensureInstancedBuffer(mesh: InstancedMesh): DirectInstancedBufferEntry | undefined {
    return this.instanceBuffers.ensureBuffer(mesh);
  }

  buildCustomShadowDraw(
    mesh: Mesh,
    material: Material,
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    worldMatrix: ArrayLike<number>,
    customLayout?: DirectCustomAttrMeshEntry,
    instanced?: DirectInstancedBufferEntry,
  ): KernelStandardCustomShadowDraw | undefined {
    return this.shadowHelper.buildShadowDraw(
      mesh,
      material,
      meshEntry,
      submeshIndex,
      worldMatrix,
      customLayout,
      instanced,
    );
  }

  get hasPendingCompilations(): boolean {
    return this.pendingPromises.size > 0;
  }

  async waitForPending(): Promise<void> {
    while (this.pendingPromises.size > 0) {
      await Promise.all([...this.pendingPromises]);
    }
  }

  beginFrame(): void {
    this.frameCounter += 1;
    this.lightingEpoch += 1;
    this.uniformScratchCursor = 0;
    this.drawPoolCursor = 0;
    this.shadowHelper.beginFrame();
  }

  private allocUniformScratch(byteLength: number, zeroFill = true): Uint8Array {
    const idx = this.uniformScratchCursor++;
    let buf = this.uniformScratchPool[idx];
    if (buf === undefined || buf.byteLength < byteLength) {
      buf = new Uint8Array(Math.max(byteLength, 256));
      this.uniformScratchPool[idx] = buf;
      this.uniformScratchViews[idx] = undefined;
    }
    let view: Uint8Array;
    if (buf.byteLength === byteLength) {
      view = buf;
    } else {
      const cached = this.uniformScratchViews[idx];
      if (cached !== undefined && cached.byteLength === byteLength) {
        view = cached;
      } else {
        view = buf.subarray(0, byteLength);
        this.uniformScratchViews[idx] = view;
      }
    }
    if (zeroFill) view.fill(0);
    return view;
  }

  private trackPromise(p: Promise<void>): void {
    this.pendingPromises.add(p);
    void p.finally(() => {
      this.pendingPromises.delete(p);
    });
  }

  private evictOldestIfNeeded<
    T extends { program?: { readonly shaderId: ShaderProgramId }; lastUsedFrame: number },
  >(map: Map<string, T>): void {
    if (map.size < MAX_CACHED_PROGRAMS) return;
    let oldestKey: string | undefined;
    let oldestFrame = Number.POSITIVE_INFINITY;
    for (const [k, v] of map) {
      if (v.lastUsedFrame < oldestFrame) {
        oldestFrame = v.lastUsedFrame;
        oldestKey = k;
      }
    }
    if (oldestKey !== undefined) {
      const removed = map.get(oldestKey);
      if (removed?.program !== undefined) {
        this.assetsApi.destroyShaderProgram(removed.program.shaderId);
      }
      map.delete(oldestKey);
    }
  }

  private resolveHookedShader(
    material: HookedMaterial,
  ): { readonly shader: ThreeStockShader; readonly refresh: () => void } | undefined {
    const cacheKey = material.customProgramCacheKey();
    let entry = this.hookedMaterials.get(material);
    if (entry === undefined || entry.version !== material.version || entry.cacheKey !== cacheKey) {
      const created: HookedMaterialCacheEntry = { version: material.version, cacheKey };
      entry = created;
      this.hookedMaterials.set(material, created);
      const p = compileHookedShader(material).then(
        (state) => {
          created.state = state;
        },
        (error: unknown) => {
          created.error = error;
        },
      );
      created.promise = p;
      this.trackPromise(p);
    }
    if (entry.error !== undefined) throw entry.error;
    if (entry.state === undefined) return undefined;
    entry.state.refresh();
    return entry.state;
  }

  private lookupFastMeshProgram(
    material: Material,
    formatKey: string,
    hasDepth: boolean,
    blendKey: string,
    cullMode: FastMeshProgramCache['cullMode'],
    pointsLayoutKey: string,
  ): FastMeshProgramCache | undefined {
    const fast = this.fastMeshLookup.get(material);
    if (
      fast === undefined ||
      fast.version !== material.version ||
      fast.externalTextureVersion !== this.assetCache.externalTextureVersion ||
      fast.formatKey !== formatKey ||
      fast.hasDepth !== hasDepth ||
      fast.blendKey !== blendKey ||
      fast.cullMode !== cullMode ||
      fast.depthWrite !== material.depthWrite ||
      fast.depthTest !== material.depthTest ||
      fast.pointsLayoutKey !== pointsLayoutKey
    ) {
      return undefined;
    }
    return fast;
  }

  private resolveMaterialShaderSource(material: Material):
    | {
        readonly vertexShader: string;
        readonly fragmentShader: string;
        readonly defines: Readonly<Record<string, unknown>> | undefined;
        readonly raw: boolean;
        readonly glsl3: boolean;
        readonly uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>;
        readonly hookedRefresh: (() => void) | undefined;
      }
    | undefined {
    if (isShaderMaterial(material)) {
      return {
        vertexShader: material.vertexShader,
        fragmentShader: material.fragmentShader,
        defines:
          material.vertexColors === true
            ? { USE_COLOR: '', ...(material.defines ?? {}) }
            : material.defines,
        raw: material.type === 'RawShaderMaterial',
        glsl3: material.glslVersion === '300 es',
        uniforms: material.uniforms,
        hookedRefresh: undefined,
      };
    }
    if (hasDirectCompileHook(material)) {
      const hooked = this.resolveHookedShader(material);
      if (hooked === undefined) return undefined;
      return {
        vertexShader: injectDirectHookedVertexGlsl(hooked.shader.vertexShader, material.type),
        fragmentShader: injectDirectHookedLightingGlsl(hooked.shader.fragmentShader, material.type),
        defines: {
          ...stockDefines(material, { allowVertexColors: true, allowEnvMap: true }),
          ...hooked.shader.defines,
        },
        raw: false,
        glsl3: false,
        uniforms: hooked.shader.uniforms,
        hookedRefresh: hooked.refresh,
      };
    }
    return undefined;
  }

  private ensureMeshProgram(
    material: Material,
    colorFormats: readonly GPUTextureFormat[],
    hasDepth: boolean,
    pointsMesh?: DirectPointsMeshEntry,
    customLayout?: DirectCustomAttrMeshEntry,
    instanced?: DirectInstancedBufferEntry,
  ):
    | {
        readonly program: CompiledMeshProgram;
        readonly uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>;
      }
    | undefined {
    const blend = resolveMaterialBlend(material);
    const cullMode = pointsMesh !== undefined ? 'none' : mapMaterialCullMode(material);
    const depthWrite = material.depthWrite;
    const depthTest = material.depthTest;
    const alphaToCoverage = material.alphaToCoverage === true;
    const baseLayoutKey = pointsMesh?.layoutKey ?? customLayout?.layoutKey ?? '';
    const instTag = instanced === undefined ? '' : instanced.hasColor ? '|inst+col' : '|inst';
    const pointsLayoutKey = alphaToCoverage
      ? `${baseLayoutKey}${instTag}|a2c`
      : `${baseLayoutKey}${instTag}`;
    const formatKey =
      colorFormats.length === 1 ? (colorFormats[0] as string) : colorFormats.join('+');

    // O(1) steady-state fast path: bypasses JSON.stringify, sha256, and Object.keys().sort().
    const fast = this.lookupFastMeshProgram(
      material,
      formatKey,
      hasDepth,
      blend.key,
      cullMode,
      pointsLayoutKey,
    );
    if (fast !== undefined) {
      fast.entry.lastUsedFrame = this.frameCounter;
      if (fast.entry.error !== undefined) throw fast.entry.error;
      if (fast.entry.program === undefined) return undefined;
      fast.entry.program.lastUsedFrame = this.frameCounter;
      if (fast.hookedRefresh !== undefined) fast.hookedRefresh();
      return { program: fast.entry.program, uniforms: fast.uniforms };
    }

    const src = this.resolveMaterialShaderSource(material);
    if (src === undefined) return undefined;
    const { vertexShader, fragmentShader, raw, glsl3, uniforms, hookedRefresh } = src;
    const defines = mergeInstancingDefines(src.defines, raw, instanced);

    const samplerMeta = collectMaterialSamplers(uniforms, this.assetCache);
    if (hookedRefresh !== undefined && isLitHookedMaterialType(material.type)) {
      samplerMeta.depth.push('fxDirectShadowMap');
    }
    const key = sha256(
      JSON.stringify([
        material.type,
        vertexShader,
        fragmentShader,
        defines ?? {},
        raw,
        glsl3,
        samplerMeta.signature,
        samplerMeta.depth,
        colorFormats,
        hasDepth,
        blend.key,
        cullMode,
        depthWrite,
        depthTest,
        pointsLayoutKey,
      ]),
    );

    let entry = this.meshPrograms.get(key);
    if (entry === undefined) {
      this.evictOldestIfNeeded(this.meshPrograms);
      const created: MeshProgramEntry = { lastUsedFrame: this.frameCounter };
      entry = created;
      this.meshPrograms.set(key, created);
      const p = this.compileMeshProgramAsync(
        key,
        {
          vertexShader,
          fragmentShader,
          defines,
          raw,
          glsl3,
          name: material.name || material.type,
        },
        samplerMeta.flipped,
        samplerMeta.depth,
        colorFormats,
        hasDepth,
        blend,
        cullMode,
        depthWrite,
        depthTest,
        alphaToCoverage,
        pointsMesh,
        customLayout,
        instanced,
      ).then(
        (program) => {
          created.program = program;
        },
        (error: unknown) => {
          created.error = error;
        },
      );
      created.promise = p;
      this.trackPromise(p);
    }

    this.fastMeshLookup.set(material, {
      version: material.version,
      externalTextureVersion: this.assetCache.externalTextureVersion,
      formatKey,
      hasDepth,
      blendKey: blend.key,
      cullMode,
      depthWrite,
      depthTest,
      pointsLayoutKey,
      entry,
      uniforms,
      hookedRefresh,
    });

    entry.lastUsedFrame = this.frameCounter;
    if (entry.error !== undefined) throw entry.error;
    if (entry.program === undefined) return undefined;
    entry.program.lastUsedFrame = this.frameCounter;
    return { program: entry.program, uniforms };
  }

  private async compileMeshProgramAsync(
    key: string,
    source: {
      readonly vertexShader: string;
      readonly fragmentShader: string;
      readonly defines?: Readonly<Record<string, unknown>> | undefined;
      readonly raw: boolean;
      readonly glsl3: boolean;
      readonly name: string;
    },
    flippedSamplers: readonly string[],
    reversedDepthSamplers: readonly string[],
    colorFormats: readonly GPUTextureFormat[],
    hasDepth: boolean,
    blend: ResolvedMaterialBlend,
    cullMode: 'none' | 'front' | 'back',
    depthWrite: boolean,
    depthTest: boolean,
    alphaToCoverage: boolean,
    pointsMesh?: DirectPointsMeshEntry,
    customLayout?: DirectCustomAttrMeshEntry,
    instanced?: DirectInstancedBufferEntry,
  ): Promise<CompiledMeshProgram> {
    const assembled = await assembleThreeGlsl({
      vertexShader: source.vertexShader,
      fragmentShader: source.fragmentShader,
      defines: source.defines,
      raw: source.raw,
      glsl3: source.glsl3,
      name: source.name,
      mesh: false,
    });
    const { translateGlslProgram } = await import('@forgeax/engine-shader-compiler/program');
    const rawFragmentGlsl = flipGlslTexelFetchY(assembled.fragment, flippedSamplers);
    const stages =
      pointsMesh !== undefined
        ? transformGlslForPointSprites(
            assembled.vertex,
            rawFragmentGlsl,
            new Set(pointsMesh.layoutKey.split(',').map((part) => part.split(':')[0] ?? '')),
          )
        : { vertex: assembled.vertex, fragment: rawFragmentGlsl };
    const hasVertexColor =
      source.defines !== undefined &&
      ('USE_COLOR' in source.defines || 'USE_COLOR_ALPHA' in source.defines);
    const vertexSetup = resolveMeshVertexSetup(pointsMesh, customLayout, hasVertexColor, instanced);
    const translated = await translateGlslProgram(stages.vertex, stages.fragment, {
      fragmentEntry: 'fs_main',
      webgl: {
        group: 0,
        uniformBinding: 0,
        nextBinding: 1,
        inputLocations: vertexSetup.inputLocations,
        flippedSamplers,
        reversedDepthSamplers,
        renderHeightUniform: RENDER_HEIGHT_UNIFORM,
      },
    });
    if (!translated.ok) {
      throw new Error(`ThreeDirectGlslBridge mesh shader error: ${translated.error.message}`);
    }
    const { wgsl: rawWgsl, reflection, uniforms: members } = translated.value;
    // RenderKernel uses standard non-reversed WebGPU depth [0, 1] (near=0, far=1);
    // undo naga's (1f - depth) reversal while preserving its unfilterable textureLoad path.
    const wgsl =
      reversedDepthSamplers.length > 0
        ? rawWgsl.replace(
            /vec4<f32>\(\(1f - ([A-Za-z0-9_]+\.x)\), 0f, 0f, 1f\)/g,
            'vec4<f32>($1, 0f, 0f, 1f)',
          )
        : rawWgsl;
    const block = reflection.boundGlobals.find((g) => g.group === 0 && g.binding === 0);
    const memberEnd = members.reduce((end, m) => Math.max(end, m.offset + m.size), 0);
    const hasUniformBlock =
      (block !== undefined || memberEnd > 0) && isBindingStaticallyUsed(wgsl, 0, 0);
    const uniformByteSize = hasUniformBlock
      ? Math.max(16, Math.ceil(Math.max(block?.span ?? 0, memberEnd) / 16) * 16)
      : 0;
    const samplers = extractSamplerSlots(reflection.boundGlobals, 0, wgsl);

    const reg = this.assetsApi.registerShaderProgram({
      code: `${GLSL_UNIFORMITY_DIRECTIVE}${wgsl}`,
      vertexEntryPoint: 'main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      vertexBufferLayouts: vertexSetup.vertexBufferLayouts,
      colorTargets: colorFormats.map((format) => ({
        format,
        ...(blend.blendState !== undefined
          ? { blendState: blend.blendState }
          : { blendMode: blend.blendMode }),
      })),
      ...(hasDepth
        ? {
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: depthWrite,
              depthCompare: depthTest ? 'less-equal' : 'always',
            },
          }
        : {}),
      ...(alphaToCoverage ? { alphaToCoverage: true } : {}),
      cullMode,
      label: `three.direct.glsl.${source.name}`,
    });
    if (!reg.ok) throw reg.error;

    const frameMembers: ShaderReflectionMember[] = [];
    const drawMembers: ShaderReflectionMember[] = [];
    for (const m of members) {
      if (FRAME_INVARIANT_OWNED_UNIFORMS.has(m.name)) frameMembers.push(m);
      else drawMembers.push(m);
    }

    return {
      key,
      shaderId: reg.value,
      uniformBinding: 0,
      uniformByteSize,
      members,
      frameMembers,
      drawMembers,
      frameTemplateBytes: new Uint8Array(uniformByteSize),
      frameTemplateEpoch: -1,
      frameTemplateCamera: undefined,
      frameTemplateW: -1,
      frameTemplateH: -1,
      frameTemplateAmb0: Number.NaN,
      frameTemplateAmb1: Number.NaN,
      frameTemplateAmb2: Number.NaN,
      samplers,
      lastUsedFrame: this.frameCounter,
    };
  }

  setSceneLighting(
    lights: readonly KernelStandardLightInput[],
    skylight: KernelStandardSkylightInput,
    camera: Camera,
    envMapIntensity = 1.0,
    shadowAtlas?: KernelStandardShadowAtlasState,
    fog?: KernelStandardFogInput,
    envCube?: {
      readonly envCubeTextureId?: TextureId | undefined;
      readonly envCubeIntensity?: number | undefined;
      readonly envCubeMipCount?: number | undefined;
    },
  ): void {
    this.lightingEpoch += 1;
    this.shadowAtlasTextureId = shadowAtlas?.textureId;
    this.envCubeTextureId = envCube?.envCubeTextureId;
    this.hookedLightPacker.pack(
      lights,
      skylight,
      camera.matrixWorldInverse,
      envMapIntensity,
      shadowAtlas,
      fog,
      envCube,
    );
  }

  private ensureFallbackEnvCubeTextureId(): TextureId {
    if (this.fallbackEnvCubeTextureId !== undefined) return this.fallbackEnvCubeTextureId;
    const res = this.assetsApi.createTexture(
      {
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        arrayLayerCount: 6,
        mipLevelCount: 1,
        usage: 0x04 | 0x02,
        label: 'three.direct.glsl.fallback-env-cube',
      },
      new Uint8Array(6 * 4),
    );
    if (res.ok) {
      this.fallbackEnvCubeTextureId = res.value;
      return res.value;
    }
    return this.defaultTextureId;
  }

  private ensureFallbackDepthTextureId(): TextureId {
    if (this.fallbackDepthTextureId !== undefined) return this.fallbackDepthTextureId;
    const res = this.assetsApi.createTexture({
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      usage: 0x04 | 0x10,
      label: 'three.direct.glsl.fallback-depth',
    });
    if (res.ok) {
      this.fallbackDepthTextureId = res.value;
      return res.value;
    }
    return this.defaultTextureId;
  }

  private updateCustomTextureSlotInPlace(
    dst: MutableCustomDrawTexture,
    slot: BoundSamplerSlot,
    texObj: Texture | undefined,
  ): void {
    dst.slot = slot.textureBinding;
    dst.depthAspect = undefined;
    dst.cubeView = undefined;
    dst.samplerSlot = undefined;
    dst.samplerId = undefined;
    if (slot.kind === SAMPLER_KIND_SHADOW) {
      dst.textureId = this.shadowAtlasTextureId ?? this.ensureFallbackDepthTextureId();
      dst.depthAspect = true;
      return;
    }
    if (slot.kind === SAMPLER_KIND_ENV_CUBE) {
      const matCube =
        texObj !== undefined ? this.assetCache.ensureEnvironmentCubemap(texObj) : undefined;
      dst.textureId =
        matCube?.textureId ?? this.envCubeTextureId ?? this.ensureFallbackEnvCubeTextureId();
      dst.cubeView = true;
      if (slot.samplerBinding !== undefined) {
        dst.samplerSlot = slot.samplerBinding;
        dst.samplerId = this.defaultSamplerId;
      }
      return;
    }
    if (slot.kind === SAMPLER_KIND_CUBE) {
      const envCube =
        texObj !== undefined ? this.assetCache.ensureEnvironmentCubemap(texObj) : undefined;
      dst.textureId = envCube?.textureId ?? this.ensureFallbackEnvCubeTextureId();
      dst.cubeView = true;
      if (slot.samplerBinding !== undefined) {
        dst.samplerSlot = slot.samplerBinding;
        dst.samplerId = this.defaultSamplerId;
      }
      return;
    }
    const texEntry = texObj !== undefined ? this.assetCache.ensureTexture(texObj) : undefined;
    dst.textureId = texEntry?.textureId ?? this.defaultTextureId;
    if (texEntry?.isDepthTexture === true) dst.depthAspect = true;
    if (slot.samplerBinding !== undefined) {
      dst.samplerSlot = slot.samplerBinding;
      dst.samplerId =
        texObj !== undefined
          ? (this.assetCache.ensureSamplerIdForTexture(texObj) ?? this.defaultSamplerId)
          : this.defaultSamplerId;
    }
  }

  private cachedTexturesMatch(
    material: Material,
    cached: CachedMaterialTextures,
    samplers: readonly BoundSamplerSlot[],
    uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>,
  ): boolean {
    if (
      cached.frame !== this.frameCounter ||
      cached.shadowTexId !== this.shadowAtlasTextureId ||
      cached.envCubeTexId !== this.envCubeTextureId
    ) {
      return false;
    }
    const matEnvMap = (material as { readonly envMap?: Texture | null }).envMap ?? undefined;
    for (let i = 0; i < samplers.length; i++) {
      const slot = samplers[i] as BoundSamplerSlot;
      if (slot.kind === SAMPLER_KIND_SHADOW) continue;
      let texObj: Texture | undefined;
      if (slot.kind === SAMPLER_KIND_ENV_CUBE) {
        texObj = matEnvMap;
      } else {
        const val = uniforms[slot.name]?.value;
        texObj =
          val !== null && typeof val === 'object' && 'isTexture' in val
            ? (val as Texture)
            : undefined;
      }
      const ver = texObj !== undefined ? texObj.version : -1;
      if (cached.texRefs[i] !== texObj || cached.texVersions[i] !== ver) return false;
    }
    return true;
  }

  private resolveTexturesForDraw(
    material: Material,
    program: CompiledMeshProgram,
    uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>,
  ): readonly KernelStandardCustomDrawTexture[] {
    const samplers = program.samplers;
    const count = samplers.length;
    if (count === 0) return EMPTY_CUSTOM_TEXTURES;

    let cached = this.cachedMaterialTextures.get(material);
    if (
      cached !== undefined &&
      cached.shaderId === program.shaderId &&
      cached.textures.length === count
    ) {
      if (this.cachedTexturesMatch(material, cached, samplers, uniforms)) return cached.textures;
    } else {
      const texRefs: (Texture | undefined)[] = new Array(count);
      const texVersions: number[] = new Array(count).fill(-1);
      const textures: MutableCustomDrawTexture[] = new Array(count);
      for (let i = 0; i < count; i++) {
        textures[i] = { slot: 0, textureId: this.defaultTextureId };
      }
      cached = {
        shaderId: program.shaderId,
        frame: -1,
        shadowTexId: undefined,
        envCubeTexId: undefined,
        texRefs,
        texVersions,
        textures,
      };
      this.cachedMaterialTextures.set(material, cached);
    }

    const matEnvMap = (material as { readonly envMap?: Texture | null }).envMap ?? undefined;
    for (let i = 0; i < count; i++) {
      const slot = samplers[i] as BoundSamplerSlot;
      let texObj: Texture | undefined;
      if (slot.kind === SAMPLER_KIND_ENV_CUBE) {
        texObj = matEnvMap;
        cached.texRefs[i] = texObj;
        cached.texVersions[i] = texObj !== undefined ? texObj.version : -1;
      } else if (slot.kind < SAMPLER_KIND_SHADOW) {
        const val = uniforms[slot.name]?.value;
        texObj =
          val !== null && typeof val === 'object' && 'isTexture' in val
            ? (val as Texture)
            : undefined;
        cached.texRefs[i] = texObj;
        cached.texVersions[i] = texObj !== undefined ? texObj.version : -1;
      }
      this.updateCustomTextureSlotInPlace(
        cached.textures[i] as MutableCustomDrawTexture,
        slot,
        texObj,
      );
    }
    cached.frame = this.frameCounter;
    cached.shadowTexId = this.shadowAtlasTextureId;
    cached.envCubeTexId = this.envCubeTextureId;
    return cached.textures;
  }

  private fillWebGpuProjection(camera: Camera): Float32Array {
    if (this.cachedProjEpoch === this.lightingEpoch && this.cachedProjCamera === camera) {
      return this.ownedProjMat;
    }
    const proj = this.ownedProjMat;
    const srcProj = camera.projectionMatrix.elements;
    proj.set(srcProj);
    if (
      (camera as { readonly coordinateSystem?: number }).coordinateSystem !== WebGPUCoordinateSystem
    ) {
      // Convert Three.js WebGL [-1, +1] clip Z into WebGPU [0, +1] clip Z: z' = 0.5 * (z + w).
      proj[2] = 0.5 * ((srcProj[2] as number) + (srcProj[3] as number));
      proj[6] = 0.5 * ((srcProj[6] as number) + (srcProj[7] as number));
      proj[10] = 0.5 * ((srcProj[10] as number) + (srcProj[11] as number));
      proj[14] = 0.5 * ((srcProj[14] as number) + (srcProj[15] as number));
    }
    this.cachedProjCamera = camera;
    this.cachedProjEpoch = this.lightingEpoch;
    return proj;
  }

  private ensureProgramFrameTemplate(
    program: CompiledMeshProgram,
    camera: Camera,
    renderWidth: number,
    renderHeight: number,
    ambientLightColor: readonly [number, number, number],
    uniforms: Readonly<Record<string, { readonly value: unknown } | undefined>>,
  ): void {
    if (
      program.frameTemplateEpoch === this.lightingEpoch &&
      program.frameTemplateCamera === camera &&
      program.frameTemplateW === renderWidth &&
      program.frameTemplateH === renderHeight &&
      program.frameTemplateAmb0 === ambientLightColor[0] &&
      program.frameTemplateAmb1 === ambientLightColor[1] &&
      program.frameTemplateAmb2 === ambientLightColor[2]
    ) {
      return;
    }
    tempCamPos.setFromMatrixPosition(camera.matrixWorld);
    this.ownedCamPos[0] = tempCamPos.x;
    this.ownedCamPos[1] = tempCamPos.y;
    this.ownedCamPos[2] = tempCamPos.z;
    this.ownedPointViewport[0] = Math.max(1, renderWidth);
    this.ownedPointViewport[1] = Math.max(1, renderHeight);
    const owned = this.ownedScratch;
    owned.ambientLightColor = ambientLightColor;
    owned.projectionMatrix = this.fillWebGpuProjection(camera);
    owned.viewMatrix = camera.matrixWorldInverse.elements;
    owned.cameraPosition = this.ownedCamPos;
    owned.isOrthographic = camera instanceof OrthographicCamera;
    owned[RENDER_HEIGHT_UNIFORM] = renderHeight;
    owned[POINT_VIEWPORT_UNIFORM] = this.ownedPointViewport;
    program.frameTemplateBytes.fill(0);
    if (program.frameMembers.length > 0) {
      writeThreeUniforms(program.frameTemplateBytes, program.frameMembers, uniforms, owned);
    }
    program.frameTemplateEpoch = this.lightingEpoch;
    program.frameTemplateCamera = camera;
    program.frameTemplateW = renderWidth;
    program.frameTemplateH = renderHeight;
    program.frameTemplateAmb0 = ambientLightColor[0];
    program.frameTemplateAmb1 = ambientLightColor[1];
    program.frameTemplateAmb2 = ambientLightColor[2];
  }

  private allocPooledDraw(): MutableCustomDraw {
    const idx = this.drawPoolCursor++;
    let draw = this.drawPool[idx];
    if (draw === undefined) {
      draw = {
        shader: 0 as ShaderProgramId,
        meshId: 0,
        vertexLayoutId: 1,
        indexCount: 0,
        vertexCount: 0,
        isUint32Index: false,
        firstIndex: 0,
        baseVertex: 0,
        firstVertex: 0,
        textures: EMPTY_CUSTOM_TEXTURES,
      };
      this.drawPool[idx] = draw;
    }
    return draw;
  }

  buildCustomMeshDraw(
    material: Material,
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    worldMatrix: ArrayLike<number>,
    camera: Camera,
    renderWidth: number,
    renderHeight: number,
    colorFormats: readonly GPUTextureFormat[],
    hasDepth = true,
    ambientLightColor: readonly [number, number, number] = [0.25, 0.27, 0.3],
    pointsMesh?: DirectPointsMeshEntry,
    customLayout?: DirectCustomAttrMeshEntry,
    instanced?: DirectInstancedBufferEntry,
  ): KernelStandardCustomDraw | undefined {
    if (pointsMesh !== undefined && pointsMesh.pointCount <= 0) return undefined;
    const resolved = this.ensureMeshProgram(
      material,
      colorFormats,
      hasDepth,
      pointsMesh,
      customLayout,
      instanced,
    );
    if (resolved === undefined) return undefined;
    const { program, uniforms } = resolved;
    const sub = meshEntry.record.submeshes[submeshIndex] ?? meshEntry.record.submeshes[0];
    if (sub === undefined) return undefined;

    const bytes =
      program.uniformByteSize > 0
        ? this.allocUniformScratch(program.uniformByteSize, false)
        : undefined;
    if (bytes !== undefined && program.members.length > 0) {
      this.ensureProgramFrameTemplate(
        program,
        camera,
        renderWidth,
        renderHeight,
        ambientLightColor,
        uniforms,
      );
      bytes.set(program.frameTemplateBytes);
      if (program.drawMembers.length > 0) {
        tempModelMat.fromArray(worldMatrix);
        tempModelViewMat.multiplyMatrices(camera.matrixWorldInverse, tempModelMat);
        tempNormalMat.getNormalMatrix(tempModelViewMat);
        const owned = this.ownedScratch;
        owned.modelMatrix = tempModelMat.elements;
        owned.modelViewMatrix = tempModelViewMat.elements;
        owned.normalMatrix = tempNormalMat.elements;
        const matEnv = (material as { readonly envMapIntensity?: unknown }).envMapIntensity;
        const matEnvMap = (material as { readonly envMap?: Texture | null }).envMap ?? undefined;
        const matEnvCube =
          matEnvMap !== undefined ? this.assetCache.ensureEnvironmentCubemap(matEnvMap) : undefined;
        this.hookedLightPacker.setEnvMapIntensity(
          typeof matEnv === 'number' ? matEnv : 1.0,
          matEnvCube?.mipCount,
        );
        writeThreeUniforms(bytes, program.drawMembers, uniforms, owned);
      }
    }

    const textures = this.resolveTexturesForDraw(material, program, uniforms);
    const draw = this.allocPooledDraw();
    draw.shader = program.shaderId;
    draw.meshId = meshEntry.record.meshId;
    draw.textures = textures;
    if (bytes !== undefined) {
      draw.uniformSlot = program.uniformBinding;
      draw.uniformBytes = bytes;
    } else {
      draw.uniformSlot = undefined;
      draw.uniformBytes = undefined;
    }
    if (pointsMesh !== undefined) {
      draw.vertexLayoutId = 1;
      draw.indexCount = 0;
      draw.vertexCount = 6;
      draw.isUint32Index = false;
      draw.firstIndex = 0;
      draw.baseVertex = 0;
      draw.firstVertex = 0;
      draw.instanceCount = pointsMesh.pointCount;
      draw.firstInstance = pointsMesh.firstPoint;
      draw.instanceBufferId = undefined;
    } else {
      draw.vertexLayoutId = meshEntry.record.skinned ? 2 : 1;
      draw.indexCount = sub.indexCount;
      draw.vertexCount = sub.vertexCount;
      draw.isUint32Index = meshEntry.record.isUint32Index;
      draw.firstIndex = sub.firstIndex;
      draw.baseVertex = sub.baseVertex;
      draw.firstVertex = sub.firstVertex;
      draw.instanceCount = instanced !== undefined ? instanced.count : undefined;
      draw.firstInstance = instanced !== undefined ? 0 : undefined;
      draw.instanceBufferId = instanced?.bufferId;
    }
    return draw as unknown as KernelStandardCustomDraw;
  }

  ensureFullscreenProgram(
    entry: ThreeFullscreenEntry,
    outputFormat: GPUTextureFormat,
  ): CompiledFullscreenProgram | undefined {
    const isCooked = threeFullscreenPass in entry.pass;
    if (isCooked) {
      const cookedPass = entry.pass as ThreeFullscreenPass;
      return this.ensureCookedFullscreenProgram(cookedPass, outputFormat);
    }
    const shaderPass = entry.pass;
    const mat = shaderPass.material;
    const textureID = shaderPass.textureID;
    return this.ensureGlslFullscreenProgram(mat, textureID, outputFormat);
  }

  private ensureCookedFullscreenProgram(
    pass: ThreeFullscreenPass,
    outputFormat: GPUTextureFormat,
  ): CompiledFullscreenProgram | undefined {
    const key = `cooked:${pass.program.identity}:${outputFormat}`;
    const existing = this.fullscreenPrograms.get(key);
    if (existing?.program !== undefined) {
      existing.lastUsedFrame = this.frameCounter;
      existing.program.lastUsedFrame = this.frameCounter;
      return existing.program;
    }
    this.evictOldestIfNeeded(this.fullscreenPrograms);
    const reg = this.assetsApi.registerShaderProgram({
      code: pass.program.source,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [outputFormat],
      label: `three.direct.cooked-fs.${pass.program.identity}`,
    });
    if (!reg.ok) throw reg.error;
    const layout = pass.program.uniforms;
    const words = pass.program.uniformWords;
    const program: CompiledFullscreenProgram = {
      key,
      shaderId: reg.value,
      textureBinding: 0,
      samplerBinding: 1,
      uniformBinding: 2,
      uniformByteSize: words * 4,
      members: [],
      textureID: 'tDiffuse',
      cookedWrite: (mat, bytes) => {
        const out = new Float32Array(bytes.buffer, bytes.byteOffset, words);
        for (const u of layout) {
          const val = mat.uniforms[u.name]?.value;
          if (typeof val === 'number') {
            out[u.offset] = val;
          } else if (Array.isArray(val)) {
            out.set(val as number[], u.offset);
          } else if (
            val !== null &&
            typeof val === 'object' &&
            'toArray' in val &&
            typeof (val as { toArray: () => number[] }).toArray === 'function'
          ) {
            out.set((val as { toArray: () => number[] }).toArray(), u.offset);
          }
        }
      },
      lastUsedFrame: this.frameCounter,
    };
    this.fullscreenPrograms.set(key, { program, lastUsedFrame: this.frameCounter });
    return program;
  }

  private ensureGlslFullscreenProgram(
    material: ShaderMaterial,
    textureID: string,
    outputFormat: GPUTextureFormat,
  ): CompiledFullscreenProgram | undefined {
    const fast = this.fastFsLookup.get(material);
    if (
      fast !== undefined &&
      fast.version === material.version &&
      fast.textureID === textureID &&
      fast.outputFormat === outputFormat
    ) {
      fast.entry.lastUsedFrame = this.frameCounter;
      if (fast.entry.error !== undefined) throw fast.entry.error;
      if (fast.entry.program === undefined) return undefined;
      fast.entry.program.lastUsedFrame = this.frameCounter;
      return fast.entry.program;
    }
    const key = sha256(
      JSON.stringify([
        'fullscreen',
        textureID,
        outputFormat,
        material.type,
        material.vertexShader,
        material.fragmentShader,
        material.defines ?? {},
        material.glslVersion,
      ]),
    );
    let entry = this.fullscreenPrograms.get(key);
    if (entry === undefined) {
      this.evictOldestIfNeeded(this.fullscreenPrograms);
      const created: FullscreenProgramEntry = { lastUsedFrame: this.frameCounter };
      entry = created;
      this.fullscreenPrograms.set(key, created);
      const p = this.compileGlslFullscreenAsync(key, material, textureID, outputFormat).then(
        (program) => {
          created.program = program;
        },
        (error: unknown) => {
          created.error = error;
        },
      );
      created.promise = p;
      this.trackPromise(p);
    }
    this.fastFsLookup.set(material, {
      version: material.version,
      textureID,
      outputFormat,
      entry,
    });
    entry.lastUsedFrame = this.frameCounter;
    if (entry.error !== undefined) throw entry.error;
    if (entry.program === undefined) return undefined;
    entry.program.lastUsedFrame = this.frameCounter;
    return entry.program;
  }

  private async compileGlslFullscreenAsync(
    key: string,
    material: ShaderMaterial,
    textureID: string,
    outputFormat: GPUTextureFormat,
  ): Promise<CompiledFullscreenProgram> {
    const assembled = await assembleThreeGlsl({
      vertexShader: material.vertexShader,
      fragmentShader: material.fragmentShader,
      defines: material.defines,
      raw: material.type === 'RawShaderMaterial',
      glsl3: material.glslVersion === '300 es',
      name: material.name || 'FullscreenPass',
      mesh: false,
    });
    const { translateGlslStage } = await import('@forgeax/engine-shader-compiler/program');
    const dialect = { group: 0, uniformBinding: 2, nextBinding: 3 };
    const vertex = await translateGlslStage(assembled.vertex, {
      stage: 'vertex',
      webgl: { ...dialect, inputLocations: { position: 0, normal: 1, uv: 2 } },
    });
    if (!vertex.ok) {
      throw new Error(`ThreeDirectGlslBridge fullscreen VS error: ${vertex.error.message}`);
    }
    const fragment = await translateGlslStage(
      flipGlslTexelFetchY(assembled.fragment, [textureID]),
      {
        stage: 'fragment',
        entryPoint: 'fs_main',
        webgl: {
          ...dialect,
          samplerBindings: { [textureID]: 0 },
          inputLocations: Object.fromEntries(
            vertex.value.interface.filter((v) => !v.input).map((v) => [v.name, v.location]),
          ),
          flippedSamplers: [textureID],
          renderHeightUniform: RENDER_HEIGHT_UNIFORM,
        },
      },
    );
    if (!fragment.ok) {
      throw new Error(`ThreeDirectGlslBridge fullscreen FS error: ${fragment.error.message}`);
    }
    const { reflection, interface: vars, wgsl } = fragment.value;
    const coord = vars.find((v) => v.input);
    const uvLoc = coord?.location ?? 0;
    const fullWgsl = `${GLSL_UNIFORMITY_DIRECTIVE}${wgsl}
struct DirectFsVert {
  @builtin(position) position: vec4<f32>,
  @location(${uvLoc}) uv: vec2<f32>,
}
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> DirectFsVert {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0))[idx];
  return DirectFsVert(vec4<f32>(p, 0.0, 1.0), (p + vec2<f32>(1.0, 1.0)) * 0.5);
}
`;
    const reg = this.assetsApi.registerShaderProgram({
      code: fullWgsl,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [outputFormat],
      label: `three.direct.fs.${material.name || textureID}`,
    });
    if (!reg.ok) throw reg.error;

    const globals = reflection.boundGlobals.filter((g) => g.group === 0);
    const block = globals.find((g) => g.binding === 2);
    const texGlobal = globals.find((g) => g.resourceKind === 'texture');
    const smpGlobal = globals.find((g) => g.resourceKind === 'sampler');
    const fsBlockUsed = block !== undefined && isBindingStaticallyUsed(fullWgsl, 0, 2);
    const fsMembers = fsBlockUsed ? (block?.members ?? []) : [];
    const fsMemberEnd = fsMembers.reduce((end, m) => Math.max(end, m.offset + m.size), 0);
    return {
      key,
      shaderId: reg.value,
      textureBinding: texGlobal?.binding ?? 0,
      samplerBinding: smpGlobal?.binding ?? 1,
      uniformBinding: fsBlockUsed ? 2 : undefined,
      uniformByteSize: fsBlockUsed
        ? Math.max(16, Math.ceil(Math.max(block?.span ?? 0, fsMemberEnd) / 16) * 16)
        : 0,
      members: fsMembers,
      textureID,
      lastUsedFrame: this.frameCounter,
    };
  }

  packFullscreenUniforms(
    program: CompiledFullscreenProgram,
    material: ShaderMaterial,
    renderHeight: number,
  ): Uint8Array | undefined {
    if (program.uniformBinding === undefined) return undefined;
    const bytes = this.allocUniformScratch(program.uniformByteSize);
    if (program.cookedWrite !== undefined) {
      program.cookedWrite(material, bytes);
    } else if (program.members.length > 0) {
      this.fsOwnedScratch[RENDER_HEIGHT_UNIFORM] = renderHeight;
      writeThreeUniforms(bytes, program.members, material.uniforms, this.fsOwnedScratch);
    }
    return bytes;
  }

  dispose(): void {
    this.instanceBuffers.dispose();
    this.shadowHelper.dispose();
    for (const e of this.meshPrograms.values()) {
      if (e.program !== undefined) this.assetsApi.destroyShaderProgram(e.program.shaderId);
    }
    for (const e of this.fullscreenPrograms.values()) {
      if (e.program !== undefined) this.assetsApi.destroyShaderProgram(e.program.shaderId);
    }
    if (this.fallbackDepthTextureId !== undefined) {
      this.assetsApi.destroyTexture(this.fallbackDepthTextureId);
      this.fallbackDepthTextureId = undefined;
    }
    if (this.fallbackEnvCubeTextureId !== undefined) {
      this.assetsApi.destroyTexture(this.fallbackEnvCubeTextureId);
      this.fallbackEnvCubeTextureId = undefined;
    }
    this.meshPrograms.clear();
    this.fullscreenPrograms.clear();
    this.pendingPromises.clear();
  }
}
