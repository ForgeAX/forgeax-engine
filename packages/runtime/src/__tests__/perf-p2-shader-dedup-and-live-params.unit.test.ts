import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { validateMaterialTemplatePublication } from '@forgeax/engine-pack/material-cook';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import {
  renderMaterialContext,
  sourceMaterialProgramDemand,
} from '@forgeax/engine-render/internal';
import {
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  ok as kernelOk,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  createBuiltinMaterialAsset,
  type MaterialShaderSelection,
  publishShaderProgramTemplates,
  ShaderRegistry,
} from '@forgeax/engine-shader';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import {
  prepareShaderProgramCompiler,
  prepareSourceOnlyShaderProgramCompiler,
} from '@forgeax/engine-shader-compiler/program';
import type { MaterialAsset } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prepareRuntimeAssetPublication } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import {
  EcsAssetSync,
  resolveShadowCasterCookedArtifact,
} from '../../../render/src/bridge/asset-bridge';
import { skinnedPositionProof } from '../../../render/src/material-program-selection';
import { createRenderPublisher } from '../index';

const WEBGL2_DEVICE = renderMaterialContext({
  backendKind: 'wgpu-webgl2',
  compute: false,
  storageBuffer: false,
}).materialContext;

const WEBGPU_DEVICE = renderMaterialContext({
  backendKind: 'webgpu',
  compute: true,
  storageBuffer: true,
}).materialContext;

const RUSTED_GUID = '01900000-0000-7000-8000-000000000101';
const ANIMATED_GUID = '01900000-0000-7000-8000-000000000102';
const CLEARCOAT_GUID = '01900000-0000-7000-8000-000000000103';
const ALPHA_CLIP_GUID = '01900000-0000-7000-8000-000000000104';
const UNLIT_GUID = '01900000-0000-7000-8000-000000000105';

const RUSTED_SURFACE_WGSL = `#define_import_path game_test::rusted_surface
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}
#import forgeax_material::parameters::{material}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    material.ironColor.rgb * material.noiseScale,
    input.vertexNormalWS,
    0.2,
    0.7,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

const ANIMATED_SURFACE_WGSL = `#define_import_path game_test::animated_surface
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}
#import forgeax_material::parameters::{material}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let pulse = sin(input.frameTime) * 0.5 + 0.5;
  return SurfaceData(
    material.ironColor.rgb * pulse,
    input.vertexNormalWS,
    0.1,
    0.6,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

let tempDir = '';
let installTemplateCatalog!: (assets: AssetRegistry) => void;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'forgeax-perf-p2-'));
  const rustedPath = join(tempDir, 'rusted.wgsl');
  const animatedPath = join(tempDir, 'animated.wgsl');
  await writeFile(rustedPath, RUSTED_SURFACE_WGSL);
  await writeFile(animatedPath, ANIMATED_SURFACE_WGSL);

  const cooker = createMaterialPackCooker([tempDir]);
  const rustedSource = Materials.standard({
    surfaceModule: 'game_test::rusted_surface',
    parameters: [
      { name: 'ironColor', type: 'color' },
      { name: 'noiseScale', type: 'f32' },
    ],
    values: {
      ironColor: [0.4, 0.45, 0.47, 1],
      noiseScale: 1.85,
    },
  });
  const animatedSource = Materials.standard({
    surfaceModule: 'game_test::animated_surface',
    parameters: [{ name: 'ironColor', type: 'color' }],
    values: {
      ironColor: [0.8, 0.2, 0.1, 1],
    },
  });

  const blobs: Record<string, Uint8Array> = {};
  const entries: Parameters<typeof prepareRuntimeAssetPublication>[0] = [];
  const clearcoatSource = Materials.surface({
    shadingModel: 'clear-coat',
    surfaceModule: 'game_test::rusted_surface',
    parameters: [
      { name: 'ironColor', type: 'color' },
      { name: 'noiseScale', type: 'f32' },
    ],
    values: {
      ironColor: [0.8, 0.1, 0.1, 1],
      noiseScale: 1.5,
      clearcoat: 0.85,
      clearcoatRoughness: 0.15,
    },
  });
  const alphaClipSource = Materials.standard({
    surfaceModule: 'game_test::rusted_surface',
    alphaClip: true,
    parameters: [
      { name: 'ironColor', type: 'color' },
      { name: 'noiseScale', type: 'f32' },
    ],
    values: {
      ironColor: [0.4, 0.45, 0.47, 1],
      noiseScale: 1.85,
    },
  });

  const unlitSource: MaterialAsset = {
    ...createBuiltinMaterialAsset('unlit'),
    values: { baseColor: [1, 0, 0, 1] },
  };

  for (const item of [
    { guid: RUSTED_GUID, source: rustedSource, sourcePath: rustedPath },
    { guid: ANIMATED_GUID, source: animatedSource, sourcePath: animatedPath },
    { guid: CLEARCOAT_GUID, source: clearcoatSource, sourcePath: rustedPath },
    { guid: ALPHA_CLIP_GUID, source: alphaClipSource, sourcePath: rustedPath },
    { guid: UNLIT_GUID, source: unlitSource, sourcePath: rustedPath },
  ]) {
    const draft = await cooker.cook({
      guid: item.guid,
      source: item.source,
      sourcePath: item.sourcePath,
      publication: 'templates',
    });
    const { template: rawTemplate } = draft.payload as { template: unknown };
    const template = validateMaterialTemplatePublication(rawTemplate).unwrap();
    const { path, digest } = template.sourceArtifact;
    const artifact = draft.artifacts[path];
    if (artifact === undefined) throw new Error('missing template source artifact');
    blobs[path] = artifact.bytes;
    entries.push({
      guid: item.guid,
      asset: draft.payload as MaterialAsset,
      refs: draft.refs,
      artifacts: {
        [path]: {
          path,
          mediaType: artifact.mediaType,
          contentEncoding: 'identity' as const,
          byteLength: artifact.bytes.byteLength,
          integrity: { algorithm: 'sha256' as const, digest },
        },
      },
    });
  }
  installTemplateCatalog = prepareRuntimeAssetPublication(entries, blobs);
});

afterAll(async () => {
  if (tempDir !== '') {
    await rm(tempDir, { recursive: true, force: true });
  }
});

function createMockKernelSource() {
  const materials = new Map<unknown, KernelStandardMaterialInput>();
  const extraUpdates: Array<{ readonly key: unknown; readonly params: Float32Array }> = [];
  const customShaders = new Map<string, string>();
  const source = {
    supportsForwardExtras: true,
    supportsScene4Bgl: true,
    registerCustomShader: vi.fn((key: string, wgsl: string) => {
      customShaders.set(key, wgsl);
      return kernelOk(undefined);
    }),
    getCustomShaderCode: (key: string) => customShaders.get(String(key)),
    ensureMaterial: vi.fn((input: KernelStandardMaterialInput) => {
      materials.set(input.key, {
        ...input,
        ...(input.extraParams === undefined
          ? {}
          : { extraParams: new Float32Array(input.extraParams) }),
      });
      return kernelOk(undefined);
    }),
    updateMaterialExtraParams: vi.fn((key: unknown, next: Float32Array) => {
      extraUpdates.push({ key, params: new Float32Array(next) });
      const prev = materials.get(key);
      if (prev !== undefined) {
        materials.set(key, { ...prev, extraParams: new Float32Array(next) });
      }
      return true;
    }),
    removeMaterial: vi.fn((key: unknown) => {
      materials.delete(key);
    }),
    ensureMesh: vi.fn(() => kernelOk(undefined)),
    removeMesh: vi.fn(),
    ensureTexture: vi.fn(() => kernelOk(undefined)),
    removeTexture: vi.fn(),
  } as unknown as KernelSceneSource;
  return { source, materials, extraUpdates, customShaders };
}

describe('Perf Stream P2 — 4x->1x compose_shader dedup & syncCustomMaterialLiveParams revision gate', () => {
  it('1a: split-worker source-only compiler & publisher perform 0 WGSL compilations while preserving template publication', async () => {
    const sourceOnlyCompiler = (await prepareSourceOnlyShaderProgramCompiler()).unwrap();
    expect(sourceOnlyCompiler.sourceOnly).toBe(true);
    const shaderRegistry = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler: sourceOnlyCompiler,
      variantCache: false,
    });
    expect(shaderRegistry.isSourceOnlyProgramCompiler).toBe(true);

    const assets = new AssetRegistry({ shaderRegistry });
    installTemplateCatalog(assets);
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const matHandle = (await assets.load(RUSTED_GUID, 'material')).unwrap();
    const projection = assets.getMaterialProjection(matHandle).unwrap();
    expect(projection?.sourceTemplate).toBeDefined();

    const world = new World({ assets });
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    propagateTransforms(world);

    const publisher = createRenderPublisher(
      world,
      assets,
      { source: 'split-source-test', epoch: 1 },
      { backendKind: 'wgpu-webgl2', compute: false, storageBuffer: false },
      [],
      undefined,
      undefined,
      2,
      undefined,
      undefined,
      undefined,
      sourceMaterialProgramDemand(
        {
          renderPath: 'forward',
        } as never,
        { deferSourceTemplates: true },
      ),
    );
    try {
      const prepared = publisher.prepare(0.016, false).unwrap();
      prepared.accept();
      expect(shaderRegistry.programTemplateInspection().sourceMaterialCompiles).toEqual({});
    } finally {
      publisher.dispose();
      assets.dispose();
    }
  });

  it('1b: Render Worker deduplicates ensureMaterial + shadowPrewarm + getMaterialSlotFailure to 1x compose per active slot variant (and caches failures)', async () => {
    const baseCompiler = (await prepareShaderProgramCompiler()).unwrap();
    const selectAddressCalls: string[] = [];
    let failVertexColor = false;
    const basePrepareMaterial = baseCompiler.prepareMaterial;
    if (basePrepareMaterial === undefined) throw new Error('expected prepareMaterial');
    const wrappedCompiler: typeof baseCompiler = {
      ...baseCompiler,
      prepareMaterial: (input) => {
        const res = basePrepareMaterial.call(baseCompiler, input);
        if (!res.ok) return res;
        const inner = res.value;
        const innerSelectAddress = inner.selectAddress;
        return ok({
          ...inner,
          ...(innerSelectAddress === undefined
            ? {}
            : {
                selectAddress: (req: MaterialShaderSelection, address) => {
                  selectAddressCalls.push(
                    `${req.pass}:${req.context.backend}:${req.context.geometry}:${req.vertexColorAvailable}:${address}`,
                  );
                  if (failVertexColor && req.vertexColorAvailable) {
                    return err({
                      code: 'material-specialization-not-cooked',
                      message: 'synthetic vertex color failure',
                    } as never);
                  }
                  return innerSelectAddress.call(inner, req, address);
                },
              }),
        });
      },
    };

    const shaders = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler: wrappedCompiler,
      variantCache: false,
    });
    const assets = new AssetRegistry({ shaderRegistry: shaders });
    installTemplateCatalog(assets);
    const matHandle = (await assets.load(RUSTED_GUID, 'material')).unwrap();
    const matKey = Number(matHandle);

    const world = new World({ assets });
    const mock = createMockKernelSource();
    const sync = new EcsAssetSync(mock.source, undefined, undefined, WEBGL2_DEVICE);

    // Step 1: ensureMaterial (admission + shadow prewarm + custom surface sync)
    // does NOT speculatively compile rigid `(mesh, false)` or unused `ShadowCaster`.
    sync.ensureMaterial(world, matHandle);
    expect(selectAddressCalls).toEqual([]);

    // Step 2: Bind material onto a skinned mesh across 5 submeshes / frames -> compiles ONLY 1x (`skinned:false:direct`)!
    const SKINNED_MESH_KEY = 7;
    for (let i = 0; i < 5; i++) {
      expect(sync.getMaterialSlotFailure(world, matKey, SKINNED_MESH_KEY, true)).toBeUndefined();
    }
    expect(selectAddressCalls).toEqual(['forward:webgl2:skinned:false:direct']);

    // Step 3: Failing variant (`vertexColor=true`) is ALSO cached across repeated slot checks (`1x` selectAddress).
    failVertexColor = true;
    const VC_MESH_KEY = 8;
    (sync as unknown as { meshVertexColorFlags: Map<number, boolean> }).meshVertexColorFlags.set(
      VC_MESH_KEY,
      true,
    );
    for (let i = 0; i < 4; i++) {
      expect(sync.getMaterialSlotFailure(world, matKey, VC_MESH_KEY, false)?.error.code).toBe(
        'material-specialization-not-cooked',
      );
    }
    expect(selectAddressCalls).toEqual([
      'forward:webgl2:skinned:false:direct',
      'forward:webgl2:mesh:true:direct',
    ]);

    assets.dispose();
  });

  it('#3: gates syncCustomMaterialLiveParams by asset revision / dirty generation with 0 redundant snapshot()/read() calls', async () => {
    const programCompiler = (await prepareShaderProgramCompiler()).unwrap();
    const shaders = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler,
      variantCache: false,
    });
    const assets = new AssetRegistry({ shaderRegistry: shaders });
    installTemplateCatalog(assets);

    const staticMat = (await assets.load(RUSTED_GUID, 'material')).unwrap();
    const animatedMat = (await assets.load(ANIMATED_GUID, 'material')).unwrap();

    const world = new World({ assets });
    const mock = createMockKernelSource();
    const sync = new EcsAssetSync(mock.source, undefined, undefined, WEBGL2_DEVICE);

    // Initial admission uploads static custom material once.
    sync.ensureMaterial(world, staticMat);
    expect(mock.materials.get(Number(staticMat))?.extraParams).toBeDefined();

    const snapshotSpy = vi.spyOn(assets, 'snapshot');
    snapshotSpy.mockClear();
    mock.extraUpdates.length = 0;

    // 10 steady-state frames with unchanged material -> 0 snapshot() calls and 0 uniform uploads!
    for (let frame = 1; frame <= 10; frame++) {
      sync.syncTrackedRevisions(world, frame * 0.016);
    }
    expect(snapshotSpy).toHaveBeenCalledTimes(0);
    expect(mock.extraUpdates).toHaveLength(0);

    // Mutate via assets.update (revision bump) -> updates GPU uniforms on the very next frame, then returns to 0 snapshot() calls!
    assets.update(staticMat, { values: { noiseScale: 4.25 } }).unwrap();
    sync.syncTrackedRevisions(world, 0.2);
    const updatedParams = mock.materials.get(Number(staticMat))?.extraParams;
    expect(updatedParams).toBeDefined();
    expect(Array.from(updatedParams ?? []).some((v) => Math.abs(v - 4.25) < 1e-4)).toBe(true);

    snapshotSpy.mockClear();
    sync.syncTrackedRevisions(world, 0.216);
    expect(snapshotSpy).toHaveBeenCalledTimes(0);

    // Explicit liveParamGeneration / markCustomMaterialParamsDirty without revision bump -> re-reads once on next frame!
    sync.markCustomMaterialParamsDirty(staticMat);
    sync.syncTrackedRevisions(world, 0.232);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    snapshotSpy.mockClear();
    sync.syncTrackedRevisions(world, 0.248);
    expect(snapshotSpy).toHaveBeenCalledTimes(0);

    // Time-driven custom material (`frameTime`) updates uniform every frame while STILL doing 0 snapshot() calls!
    sync.ensureMaterial(world, animatedMat);
    snapshotSpy.mockClear();
    mock.extraUpdates.length = 0;

    sync.syncTrackedRevisions(world, 1.25);
    sync.syncTrackedRevisions(world, 2.5);
    expect(snapshotSpy).toHaveBeenCalledTimes(0);
    expect(mock.extraUpdates).toHaveLength(2);
    expect(mock.extraUpdates[0]?.params[4]).toBeCloseTo(1.25, 4);
    expect(mock.extraUpdates[1]?.params[4]).toBeCloseTo(2.5, 4);

    assets.dispose();
  });

  it('1c: resolveShadowCasterCookedArtifact skips opaque undeformed Standard Surface shadows while compiling alpha-clipped and non-Standard ShadowCaster templates', async () => {
    const programCompiler = (await prepareShaderProgramCompiler()).unwrap();
    const shaders = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler,
      variantCache: false,
    });
    const assets = new AssetRegistry({ shaderRegistry: shaders });
    installTemplateCatalog(assets);

    const opaqueHandle = (await assets.load(RUSTED_GUID, 'material')).unwrap();
    const opaqueAsset = runtimeAssets(assets).borrow<MaterialAsset>(opaqueHandle).unwrap();
    expect(
      resolveShadowCasterCookedArtifact(assets, Number(opaqueHandle), opaqueAsset, WEBGL2_DEVICE),
    ).toBeUndefined();

    const alphaClipHandle = (await assets.load(ALPHA_CLIP_GUID, 'material')).unwrap();
    const alphaClipAsset = runtimeAssets(assets).borrow<MaterialAsset>(alphaClipHandle).unwrap();
    const alphaClipShadow = resolveShadowCasterCookedArtifact(
      assets,
      Number(alphaClipHandle),
      alphaClipAsset,
      WEBGL2_DEVICE,
    );
    expect(alphaClipShadow).toBeDefined();
    expect(alphaClipShadow?.source).toContain('discard');

    // Non-Standard SurfaceKind (e.g. full-custom Toon material using Engine ShadowCaster) must also compile its ShadowCaster PSO.
    const opaqueProj = assets.getMaterialProjection(opaqueHandle).unwrap();
    const customPasses = (opaqueAsset.passes ?? []).map((p) => ({
      ...p,
      renderState: {
        ...p.renderState,
        tags: { ...(p.renderState?.tags as Record<string, unknown>), SurfaceKind: 'full-custom' },
      },
    }));
    const customAsset: MaterialAsset = { ...opaqueAsset, passes: customPasses };
    const customRegistry = {
      getMaterialArtifact: (k: string) => assets.getMaterialArtifact(k),
      getMaterialProjectionForPayload: () => opaqueProj,
      shaderRegistry: assets.shaderRegistry,
    };
    const customShadow = resolveShadowCasterCookedArtifact(
      customRegistry,
      Number(opaqueHandle),
      customAsset,
      WEBGL2_DEVICE,
    );
    expect(customShadow).toBeDefined();
    expect(customShadow?.source.length).toBeGreaterThan(0);

    assets.dispose();
  });

  it('1d: source-only ShaderRegistry certifies stock skin position proof without compose_shader and emits 0 false clearcoat layer errors on deferred templates', async () => {
    const sourceOnlyCompiler = (await prepareSourceOnlyShaderProgramCompiler()).unwrap();
    const manifestWire = {
      schemaVersion: '7.0.0' as const,
      library: publishShaderProgramTemplates(
        new Map([
          [
            'forgeax::default-shadow-caster',
            {
              schemaVersion: 'shader-program-template/1' as const,
              compilerProfile: sourceOnlyCompiler.profile,
              source:
                '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
              imports: {},
              axes: ['SKINNING_DISABLED'],
              engine: {
                identifier: 'forgeax::default-shadow-caster',
                paramSchema: [],
              },
            },
          ],
        ]),
      ).unwrap(),
      entries: [],
      materialShaders: [
        {
          identifier: 'forgeax::default-shadow-caster',
          sourcePath: 'shadow.wgsl',
          program: 'forgeax::default-shadow-caster',
          selection: { SKINNING_DISABLED: true },
        },
      ],
    };
    const shaderRegistry = new ShaderRegistry({
      manifestUrl: '/virtual-template-manifest.json',
      readText: async () => JSON.stringify(manifestWire),
      programCompiler: sourceOnlyCompiler,
      variantCache: false,
    });
    (await shaderRegistry.loadManifest()).unwrap();
    expect(shaderRegistry.isSourceOnlyProgramCompiler).toBe(true);
    expect(skinnedPositionProof(undefined, 'forgeax::default-shadow-caster', shaderRegistry)).toBe(
      true,
    );

    const assets = new AssetRegistry({ shaderRegistry });
    installTemplateCatalog(assets);
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const clearcoatHandle = (await assets.load(CLEARCOAT_GUID, 'material')).unwrap();
    expect(assets.getMaterialProjection(clearcoatHandle).unwrap()?.sourceTemplate).toBeDefined();

    const worldErrors: unknown[] = [];
    const world = new World({
      assets,
      onSystemError: (e) => {
        worldErrors.push(e);
      },
    });
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: GlobalTransform },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [clearcoatHandle] } },
      )
      .unwrap();
    propagateTransforms(world);

    const publisher = createRenderPublisher(
      world,
      assets,
      { source: 'split-clearcoat-test', epoch: 1 },
      { backendKind: 'wgpu-webgl2', compute: false, storageBuffer: false },
      [],
      undefined,
      undefined,
      2,
      undefined,
      undefined,
      undefined,
      sourceMaterialProgramDemand(
        {
          renderPath: 'forward',
        } as never,
        { deferSourceTemplates: true },
      ),
    );
    try {
      const prepared = publisher.prepare(0.016, false).unwrap();
      prepared.accept();
      expect(worldErrors).toEqual([]);
      expect(shaderRegistry.programTemplateInspection().sourceMaterialCompiles).toEqual({});
    } finally {
      publisher.dispose();
      assets.dispose();
    }
  });

  it('1e: WebGPU 4BGL records sourceMaterialCompiles.direct.completed > 0 for source-only built-in Pack materials while skipping redundant naga_oil compiles for custom surface_v1 templates', async () => {
    const programCompiler = (await prepareShaderProgramCompiler()).unwrap();
    const shaders = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler,
      variantCache: false,
    });
    const assets = new AssetRegistry({ shaderRegistry: shaders });
    installTemplateCatalog(assets);

    const unlitHandle = (await assets.load(UNLIT_GUID, 'material')).unwrap();
    const unlitProj = assets.getMaterialProjection(unlitHandle).unwrap();
    expect(unlitProj?.sourceTemplate).toBeDefined();
    expect((unlitProj?.passes ?? []).some(({ programs }) => programs.length !== 0)).toBe(false);

    const rustedHandle = (await assets.load(RUSTED_GUID, 'material')).unwrap();
    expect(assets.getMaterialProjection(rustedHandle).unwrap()?.sourceTemplate).toBeDefined();

    const world = new World({ assets });
    const mock = createMockKernelSource();
    const sync = new EcsAssetSync(mock.source, undefined, undefined, WEBGPU_DEVICE);

    // 1. Source-only built-in unlit Pack material on WebGPU 4BGL:
    // Admission defers compilation; active slot validation compiles the direct pass once and never compiles scene-index.
    sync.ensureMaterial(world, unlitHandle);
    expect(shaders.programTemplateInspection().sourceMaterialCompiles).toEqual({});
    expect(sync.getMaterialSlotFailure(world, Number(unlitHandle), 11, false)).toBeUndefined();
    const afterUnlit = shaders.programTemplateInspection().sourceMaterialCompiles;
    expect(afterUnlit.direct?.completed ?? 0).toBe(1);
    expect(afterUnlit['scene-index']?.completed ?? 0).toBe(0);

    // 2. Custom surface_v1 sourceTemplate material on WebGPU 4BGL:
    // CustomSurfaceSync lowers the native 4BGL shader directly (with lazy companions) and slot validation skips naga_oil.
    sync.ensureMaterial(world, rustedHandle);
    expect(mock.materials.get(Number(rustedHandle))?.customShaderKey).toBeDefined();
    expect(sync.getMaterialSlotFailure(world, Number(rustedHandle), 12, false)).toBeUndefined();
    const afterRusted = shaders.programTemplateInspection().sourceMaterialCompiles;
    expect(afterRusted.direct?.completed ?? 0).toBe(1);
    expect(afterRusted['scene-index']?.completed ?? 0).toBe(0);

    assets.dispose();
  });
});
