import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  DEFAULT_STANDARD_PROFILE,
  Instances,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import {
  applyStandardCompatOutputPolicy,
  buildStandardOutputWorldOptions,
  collectExecutedCompatPassNames,
  createCompatGtaoState,
  createStandardCompatOutputPolicy,
  isBloomGraphPassName,
  isExplicitProfileAoConfig,
  mapCompatOutputGraphPassNames,
  updateExplicitProfileAoState,
} from '../kernel-compat-helpers';
import { buildTimingObservationFromData } from '../kernel-compat-inspection';
import {
  computeEntityWorldBounds,
  createKernelDynamicGeometryController,
  freezeDisplayCamera,
  inspectCanvasExtentForDraw,
  normalizeLinearHdrReadback,
  startNonBlockingShaderManifest,
  validateUiRgba8PaintBytes,
} from '../kernel-compat-surface-helpers';

describe('kernel compat surface helpers', () => {
  it('extracts submitted display camera mapping and rejects zero-size canvas surfaces', () => {
    expect(inspectCanvasExtentForDraw({ width: 0, height: 64 } as never, 96, 64)).toEqual({
      ok: false,
      error: {
        code: 'device-operation-failed',
        message: 'Canvas presentation surface has zero size',
        detail: { operation: 'draw', cause: { code: 'rhi-not-available' } },
      },
    });
    expect(inspectCanvasExtentForDraw({ width: 96, height: 64 } as never, 32, 32)).toEqual({
      ok: true,
      width: 96,
      height: 64,
    });

    const matrix = new Float32Array(16);
    matrix[0] = 1;
    const mapping = freezeDisplayCamera(
      { position: [0, 0, 0], viewProj: matrix, clearColor: [0, 0, 0, 1], exposure: 1 },
      96,
      64,
    );
    matrix[0] = 3;
    expect(mapping.camera?.viewMatrix[0]).toBe(1);
    expect(mapping.camera?.far).toBe(1000);
    expect(mapping.width).toBe(96);
    expect(mapping.height).toBe(64);
    expect(mapping.camera?.projection).toBe('perspective');
    expect(mapping.camera?.viewMatrix).toHaveLength(16);
    expect(mapping.camera?.projectionMatrix).toHaveLength(16);
  });

  it('tracks dynamic geometry prepare, accept, and frame receipt publication', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshA = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap();
    const meshB = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: meshA } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    const controller = createKernelDynamicGeometryController({
      getGeneration: () => 1,
      getAttachedWorld: () => world,
      getAssets: () => assets,
    });
    const local = controller.prepareMeshResidency(world, meshA).unwrap();
    expect(local.isCurrent()).toBe(true);
    expect(local.commit(Number(entity))).toBe(true);
    expect(local.commit(Number(entity))).toBe(false);
    const mismatch = controller.prepareMeshResidency(world, meshB).unwrap();
    expect(mismatch.commit(Number(entity))).toBe(false);
    expect(mismatch.isCurrent()).toBe(false);
    const cancelled = controller
      .prepareDynamicGeometry({
        world,
        entity: Number(entity),
        meshHandle: meshB,
        revision: 1,
      })
      .unwrap();
    controller.cancelDynamicGeometry(cancelled).unwrap();
    expect(controller.isDynamicGeometryCurrent(cancelled)).toBe(false);
    const prepared = controller
      .prepareDynamicGeometry({
        world,
        entity: Number(entity),
        meshHandle: meshB,
        revision: 1,
      })
      .unwrap();
    expect(controller.dynamicGeometryReceipt(prepared)).toBeUndefined();
    const accepted = controller.acceptDynamicGeometry(prepared, { world, fixedStep: 1 }).unwrap();
    expect(world.get(entity, MeshFilter).unwrap().assetHandle).toBe(meshB);
    controller.onFrameSubmitted(world, { frameId: 5, deviceGeneration: 1 });
    expect(controller.dynamicGeometryReceipt(accepted)).toMatchObject({
      frameId: 5,
      recordStageConsumed: true,
    });
    controller.retireDynamicGeometry(accepted).unwrap();
    expect(controller.isDynamicGeometryCurrent(accepted)).toBe(false);
    const hold = controller.prepareMeshResidency(world, meshB).unwrap();
    controller.reset();
    expect(hold.isCurrent()).toBe(false);
    hold.cancel();
    assets.dispose();
  });

  it('keeps readShaderManifest non-blocking and validates tightly packed premultiplied RGBA8 UI paint', async () => {
    let resolveManifest!: (text: string) => void;
    const onText = vi.fn();
    const handle = startNonBlockingShaderManifest(
      {
        shaderManifestUrl: '/deferred.json',
        readShaderManifest: () =>
          new Promise<string>((resolve) => {
            resolveManifest = resolve;
          }),
      },
      onText,
    );
    expect(handle.isReady()).toBe(false);
    resolveManifest('{"templates":{}}');
    const settled = await handle.initialization;
    expect(settled.ok).toBe(true);
    expect(handle.isReady()).toBe(true);
    expect(onText).toHaveBeenCalledWith('{"templates":{}}');

    expect(() => validateUiRgba8PaintBytes(new Uint8Array(10), 4, 4)).toThrow(
      'UI paint must return tightly packed premultiplied sRGB RGBA8',
    );
    expect(validateUiRgba8PaintBytes(new Uint8Array(64), 4, 4).byteLength).toBe(64);
  });

  it('normalizes fallback 8-bit linear-hdr readbacks to packed rgba16float and preserves native rgba16float', () => {
    const nativePixels = new Uint8Array(16);
    const nativeRes = normalizeLinearHdrReadback({
      width: 2,
      height: 1,
      format: 'rgba16float',
      pixels: nativePixels,
    });
    expect(nativeRes.pixels).toBe(nativePixels);
    expect(nativeRes.format).toBe('rgba16float');

    // 2x1 rgba8unorm: [255, 0, 128, 255] and [0, 255, 0, 0]
    const rgbaRes = normalizeLinearHdrReadback({
      width: 2,
      height: 1,
      format: 'rgba8unorm',
      pixels: new Uint8Array([255, 0, 128, 255, 0, 255, 0, 0]),
    });
    expect(rgbaRes.format).toBe('rgba16float');
    expect(rgbaRes.pixels.byteLength).toBe(16);
    const view = new DataView(rgbaRes.pixels.buffer);
    // 1.0 in IEEE-754 float16 = 0x3c00, 0.0 = 0x0000, ~0.502 = 0x3804
    expect(view.getUint16(0, true)).toBe(0x3c00);
    expect(view.getUint16(2, true)).toBe(0x0000);
    expect(view.getUint16(4, true)).toBeGreaterThanOrEqual(0x3800);
    expect(view.getUint16(6, true)).toBe(0x3c00);
    expect(view.getUint16(8, true)).toBe(0x0000);
    expect(view.getUint16(10, true)).toBe(0x3c00);
    expect(view.getUint16(12, true)).toBe(0x0000);
    expect(view.getUint16(14, true)).toBe(0x0000);

    // bgra8unorm swaps R and B channels
    const bgraRes = normalizeLinearHdrReadback({
      width: 1,
      height: 1,
      format: 'bgra8unorm',
      pixels: new Uint8Array([0, 0, 255, 255]),
    });
    const bgraView = new DataView(bgraRes.pixels.buffer);
    expect(bgraView.getUint16(0, true)).toBe(0x3c00); // R = 1.0
    expect(bgraView.getUint16(4, true)).toBe(0x0000); // B = 0.0
  });

  it('reports true consolidated executed graph pass names without fabricated compat maps', () => {
    const executed = [
      'standard-forward-opaque',
      'post-scene-color-half',
      'bloom-prefilter',
      'bloom-down-1',
      'bloom-down-2',
      'bloom-up-2',
      'bloom-up-1',
      'bloom-up-0',
      'standard-grade',
      '__compat-capture.standard-grade-output',
      'smaa-blend',
      'standard-encode',
      'standard-final',
    ];
    expect(collectExecutedCompatPassNames(executed)).toEqual([
      'standard-forward-opaque',
      'main',
      'post-scene-color-half',
      'bloom-prefilter',
      'bloom-down-1',
      'bloom-down-2',
      'bloom-up-2',
      'bloom-up-1',
      'bloom-up-0',
      'standard-grade',
      'smaa-blend',
      'standard-encode',
      'standard-final',
      'forward-display-draws',
    ]);
    expect(
      collectExecutedCompatPassNames([
        'standard-forward-opaque',
        'smaa-edges',
        'smaa-weights',
        'smaa-blend',
      ]).filter((n) => n.startsWith('smaa-')),
    ).toEqual([
      'smaa-area-upload',
      'smaa-search-upload',
      'smaa-edges',
      'smaa-weights',
      'smaa-blend',
    ]);
    expect(
      collectExecutedCompatPassNames([
        'standard-forward-opaque',
        'standard-transparent-pre',
        'standard-transmission-copy-1',
        'standard-transmission-mipgen-1',
        'standard-transmission-back',
        'standard-transmission-copy-2',
        'standard-transmission-mipgen-2',
        'standard-forward-transparent',
      ]),
    ).toEqual([
      'standard-forward-opaque',
      'main',
      'transparent-before-transmission',
      'transmission-backdrop-pre-copy',
      'transmission-backdrop-pre-mip',
      'transmission-backs',
      'transmission-backdrop-copy',
      'transmission-backdrop-mip',
      'transmission-forward',
      'forward-display-draws',
    ]);
    expect(
      mapCompatOutputGraphPassNames(
        [
          'standard-hdr-readback',
          'standard-grade',
          'barrel-distortion',
          'standard-ldr-readback',
          'standard-encode',
          'standard-final',
          'standard-readback',
        ],
        ['linear-hdr', 'linear-ldr', 'final-display'],
      ),
    ).toEqual([
      'linear-hdr-observation',
      'standard-grade',
      'barrel-distortion',
      'linear-ldr-observation',
      'standard-encode',
      'standard-final',
      'final-display-observation',
    ]);

    expect(isBloomGraphPassName('bloom-prefilter')).toBe(true);
    expect(isBloomGraphPassName('bloom-down-1')).toBe(true);
    expect(isBloomGraphPassName('bloom-up-0')).toBe(true);
    expect(isBloomGraphPassName('bloom-downsample')).toBe(true);
    expect(isBloomGraphPassName('post-scene-color-half')).toBe(false);
    expect(isBloomGraphPassName('standard-grade')).toBe(false);

    const timing = buildTimingObservationFromData(
      {
        frameId: 1,
        deviceGeneration: 1,
        graphGeneration: 1,
        backendKind: 'webgpu',
        passNames: ['post-scene-color-half', 'bloom-prefilter', 'bloom-down-1', 'standard-grade'],
        handle: undefined,
      },
      {
        timestampPeriodNanoseconds: 1,
        passCapacity: 16,
        droppedPassCount: 0,
        passes: [
          {
            labelId: 1,
            passKind: 'raster',
            executionIndex: 0,
            beginningTick: 0n,
            endTick: 100n,
            durationNanoseconds: 100,
            equalTicks: false,
            invertedTicks: false,
          },
          {
            labelId: 2,
            passKind: 'raster',
            executionIndex: 1,
            beginningTick: 100n,
            endTick: 250n,
            durationNanoseconds: 150,
            equalTicks: false,
            invertedTicks: false,
          },
          {
            labelId: 3,
            passKind: 'raster',
            executionIndex: 2,
            beginningTick: 250n,
            endTick: 350n,
            durationNanoseconds: 100,
            equalTicks: false,
            invertedTicks: false,
          },
          {
            labelId: 4,
            passKind: 'raster',
            executionIndex: 3,
            beginningTick: 350n,
            endTick: 500n,
            durationNanoseconds: 150,
            equalTicks: false,
            invertedTicks: false,
          },
        ],
      },
    );
    expect(timing.status).toBe('complete');
    if (timing.status === 'complete') {
      expect(timing.frame.passes.map((p) => p.passName)).toEqual([
        'post-scene-color-half',
        'bloom-prefilter',
        'bloom-down-1',
        'standard-grade',
      ]);
    }
  });

  it('wires outputDither, outputContract, outputColorSpace, and premultipliedAlpha policy overrides', () => {
    const policy = createStandardCompatOutputPolicy();
    const defaultProfile = { renderPath: 'forward' as const };
    expect(buildStandardOutputWorldOptions(policy, defaultProfile, 'srgb')).toEqual({
      outputColorSpace: 'srgb',
      portableOutputContract: false,
      outputDither: true,
      outputContract: 'standard-output-v2',
    });

    const requestedSpace = applyStandardCompatOutputPolicy(policy, {
      outputDither: false,
      outputContract: 'standard-output-v1',
      outputColorSpace: 'display-p3',
      premultipliedAlpha: true,
    });
    expect(requestedSpace).toBe('display-p3');
    expect(buildStandardOutputWorldOptions(policy, defaultProfile, 'display-p3')).toEqual({
      outputColorSpace: 'display-p3',
      portableOutputContract: true,
      outputDither: false,
      outputContract: 'standard-output-v1',
      premultipliedAlpha: true,
    });

    // Calling configureStandard(undefined) resets policy overrides cleanly.
    expect(applyStandardCompatOutputPolicy(policy, undefined)).toBeUndefined();
    expect(buildStandardOutputWorldOptions(policy, defaultProfile, 'srgb')).toEqual({
      outputColorSpace: 'srgb',
      portableOutputContract: false,
      outputDither: true,
      outputContract: 'standard-output-v2',
    });
  });
  it('distinguishes explicit profile AO configs (including forward ssao) from inherited default profile spreads', () => {
    expect(isExplicitProfileAoConfig(undefined)).toBe(false);
    expect(isExplicitProfileAoConfig(DEFAULT_STANDARD_PROFILE.ambientOcclusion)).toBe(false);
    expect(
      isExplicitProfileAoConfig(Object.freeze({ enabled: true, method: 'ssao' as const })),
    ).toBe(false);
    expect(isExplicitProfileAoConfig({ enabled: true, method: 'ssao' })).toBe(true);
    expect(isExplicitProfileAoConfig({ enabled: true, method: 'gtao' })).toBe(true);
    expect(isExplicitProfileAoConfig({ enabled: false, method: 'ssao' })).toBe(false);

    const gtaoState = createCompatGtaoState();
    let currentAo = DEFAULT_STANDARD_PROFILE.ambientOcclusion;
    // Spreading inspect().profile without replacing ambientOcclusion keeps explicitProfileAo false.
    updateExplicitProfileAoState(gtaoState, currentAo, currentAo);
    expect(gtaoState.explicitProfileAo).toBe(false);

    // Explicitly passing { enabled: true, method: 'ssao' } (unlit-ao) activates explicitProfileAo.
    const explicitSsao = { enabled: true, method: 'ssao' as const };
    updateExplicitProfileAoState(gtaoState, explicitSsao, currentAo);
    currentAo = explicitSsao;
    expect(gtaoState.explicitProfileAo).toBe(true);

    // Subsequent unrelated profile spread preserves explicitProfileAo = true.
    updateExplicitProfileAoState(gtaoState, currentAo, currentAo);
    expect(gtaoState.explicitProfileAo).toBe(true);

    // Resetting to DEFAULT_STANDARD_PROFILE.ambientOcclusion or enabled: false clears it.
    updateExplicitProfileAoState(gtaoState, DEFAULT_STANDARD_PROFILE.ambientOcclusion, currentAo);
    expect(gtaoState.explicitProfileAo).toBe(false);
  });

  it('computes entity world bounds from mesh.aabb, bounded vertex count, and Instances transforms', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    // 1) Explicit mesh.aabb Float32Array[6] with elevated Y + world GlobalTransform (no CPU vertices required)
    const elevated = createPrimitiveMesh('cube').unwrap();
    const handleAabb = assets.create(elevated).unwrap();
    const explicitRegistry = {
      read: () => ({
        ok: true as const,
        value: {
          kind: 'mesh' as const,
          aabb: new Float32Array([10, 20, 30, 12, 24, 32]),
        },
      }),
    } as unknown as AssetRegistry;
    const entityAabb = world
      .spawn(
        { component: Transform, data: { pos: [5, 0, -5] } },
        {
          component: GlobalTransform,
          data: {
            world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, -5, 1]),
          },
        },
        { component: MeshFilter, data: { assetHandle: handleAabb } },
      )
      .unwrap();
    const worldWithoutAssets = {
      get: world.get.bind(world),
      assets: undefined,
    } as unknown as World;
    const boundsAabb = computeEntityWorldBounds(worldWithoutAssets, entityAabb, explicitRegistry);
    expect(boundsAabb).toBeDefined();
    expect(boundsAabb?.min[0]).toBeCloseTo(15);
    expect(boundsAabb?.min[1]).toBeCloseTo(20);
    expect(boundsAabb?.min[2]).toBeCloseTo(25);
    expect(boundsAabb?.max[0]).toBeCloseTo(17);
    expect(boundsAabb?.max[1]).toBeCloseTo(24);
    expect(boundsAabb?.max[2]).toBeCloseTo(27);

    // 2) Static-streams mesh: normals/UVs follow positions in shared vertices buffer;
    //    computeMeshLocalBounds must bound by win.count so normals never drag AABB to (0,-1,0)
    const staticStreamsVertices = new Float32Array([
      10, 10, 10, 12, 12, 12, 14, 14, 14, 0, -1, 0, 0, -1, 0, 0, -1, 0,
    ]);
    const paddedRegistry = {
      read: () => ({
        ok: true as const,
        value: {
          kind: 'mesh' as const,
          attributeStorage: 'static-streams' as const,
          vertices: staticStreamsVertices,
          attributes: {
            position: 'float32x3' as const,
            normal: 'float32x3' as const,
          },
          indices: new Uint16Array([0, 1, 2]),
        },
      }),
    } as unknown as AssetRegistry;
    const entityPadded = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: handleAabb } },
      )
      .unwrap();
    const boundsPadded = computeEntityWorldBounds(worldWithoutAssets, entityPadded, paddedRegistry);
    expect(boundsPadded).toBeDefined();
    expect(boundsPadded?.min[0]).toBeCloseTo(10);
    expect(boundsPadded?.min[1]).toBeCloseTo(10);
    expect(boundsPadded?.min[2]).toBeCloseTo(10);
    expect(boundsPadded?.max[0]).toBeCloseTo(14);

    // 3) Instanced entity unions world AABB across Instances.transforms
    const instTransforms = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 5, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 200, 15,
      0, 1,
    ]);
    const instEntity = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: handleAabb } },
        { component: Instances, data: { transforms: instTransforms } },
      )
      .unwrap();
    const boundsInst = computeEntityWorldBounds(worldWithoutAssets, instEntity, paddedRegistry);
    expect(boundsInst).toBeDefined();
    expect(boundsInst?.min[0]).toBeCloseTo(110);
    expect(boundsInst?.max[0]).toBeCloseTo(214);
    expect(boundsInst?.min[1]).toBeCloseTo(15);
    expect(boundsInst?.max[1]).toBeCloseTo(29);
    assets.dispose();
  });
});
