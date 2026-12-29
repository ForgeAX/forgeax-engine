import { World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  Camera,
  CapsuleShadow,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  SpotLight,
  TONEMAP_ACES_FILMIC,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

let originalNavigatorGpu: unknown;
let hadNavigator = false;
let dawnAvailable = false;

beforeAll(async () => {
  try {
    const { create, globals } = await import('upstream-webgpu');
    Object.assign(globalThis, globals);
    hadNavigator = 'navigator' in globalThis && globalThis.navigator !== undefined;
    if (!hadNavigator) {
      Object.defineProperty(globalThis, 'navigator', {
        value: {},
        configurable: true,
        writable: true,
      });
    }
    const nav = globalThis.navigator as { gpu?: unknown };
    originalNavigatorGpu = nav.gpu;
    const gpu = create([]);
    gpu.getPreferredCanvasFormat = () => 'rgba8unorm';
    Object.defineProperty(nav, 'gpu', { value: gpu, configurable: true, writable: true });
    dawnAvailable = true;
  } catch {
    dawnAvailable = false;
  }
});

afterAll(() => {
  if (dawnAvailable) {
    const nav = globalThis.navigator as { gpu?: unknown };
    if (originalNavigatorGpu === undefined) {
      delete nav.gpu;
    } else {
      Object.defineProperty(nav, 'gpu', {
        value: originalNavigatorGpu,
        configurable: true,
        writable: true,
      });
    }
  }
});

describe('Module 1 Wave M1-B: real Dawn GPU diagnostics parity on KernelCompatRenderer', () => {
  it('runs SSR probe, shadowWorkload, staticShadowBudgetBytes, reflectionFallbackReadback, renderScene.gpuDriven, and nativeDevice() on real Dawn Metal GPU', async () => {
    if (!dawnAvailable) return;

    const created = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: 128,
      height: 96,
      staticShadowBudgetBytes: 32 * 1024 * 1024,
      shadowWorkload: true,
      ssrIdentity: { hostId: 'dawn-m1b', buildId: 'dawn-m1b-test' } as never,
      captureReflectionFallbackReadback: true,
      featureTextureReadbackBudgetBytes: 256 * 1024,
      standardProfile: {
        renderPath: 'deferred',
        ambientOcclusion: { enabled: true, method: 'ssao' },
      } as never,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { renderer, assets, initialization } = created.value;
    try {
      const initRes = await initialization;
      expect(initRes.ok).toBe(true);

      const nativeDev = renderer.nativeDevice?.();
      expect(nativeDev?.ok).toBe(true);

      const world = new World({ assets });
      registerPropagateTransforms(world);

      const rawCube = createPrimitiveMesh('cube').unwrap();
      const cube = assets.create(rawCube).unwrap();
      const posAttr = rawCube.attributes.position;
      const vCount = posAttr instanceof Float32Array ? posAttr.length / 3 : 24;
      const skinnedAttrs = {
        ...rawCube.attributes,
        skinIndex: new Uint16Array(vCount * 4),
        skinWeight: Float32Array.from({ length: vCount * 4 }, (_, i) => (i % 4 === 0 ? 1 : 0)),
      };
      const skinnedCube = assets
        .create({
          ...rawCube,
          attributes: skinnedAttrs,
          vertices: packInterleavedVertexAttributes(skinnedAttrs, vCount).unwrap().vertices,
        })
        .unwrap();
      const ibm = new Float32Array(16);
      ibm[0] = ibm[5] = ibm[10] = ibm[15] = 1;
      const skeleton = assets
        .create({
          kind: 'skeleton',
          jointCount: 1,
          inverseBindMatrices: ibm,
          bounds: new Float32Array([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]),
          shadowCapsules: {
            joints: new Uint16Array([0]),
            shapes: new Float32Array([0, -0.4, 0, 0, 0.4, 0, 0.25]),
          },
        })
        .unwrap();
      const joint = world.spawn({ component: Transform, data: { pos: [0, 0, 0] } }).unwrap();
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: skinnedCube } },
        { component: MeshRenderer, data: {} },
        { component: Skin, data: { skeleton, joints: new Uint32Array([joint]) } },
        { component: CapsuleShadow, data: {} },
      );
      world.spawn(
        { component: Transform, data: { pos: [2, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: cube } },
        { component: MeshRenderer, data: {} },
        { component: Visibility, data: { state: VisibilityStateValue.hidden } },
      );
      world.spawn({
        component: DirectionalLight,
        data: { direction: [-0.4, -0.7, -0.5], color: [1, 1, 1], intensity: 1.5, castShadow: true },
      });
      world.spawn(
        { component: Transform, data: { pos: [0, 3, 2] } },
        { component: SpotLight, data: { color: [1, 1, 1], intensity: 2, castShadow: true } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0, 1, 4] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 128 / 96 }),
            tonemap: TONEMAP_ACES_FILMIC,
          },
        },
      );
      world.update(1 / 60);

      const lease = renderer.attach(world).unwrap();
      renderer.requestObservation?.(['feature-texture']).unwrap();
      const receipt = renderer.draw({ source: lease, sampleTimeSeconds: 0.016 }).unwrap();
      const completed = await receipt.completed;
      expect(completed.ok).toBe(true);

      expect(receipt.shadowWorkload).toBeDefined();
      expect(receipt.shadowWorkload?.frameId).toBe(receipt.frameId);

      const obs = (
        await renderer.observe(receipt, { include: ['feature-texture', 'draws'] })
      ).unwrap();
      expect(obs.observations?.some((o) => o.domain === 'feature-texture')).toBe(true);
      expect(obs.draws).toEqual({
        status: 'unavailable',
        reason: 'unsupported-lane',
        draws: [],
      });

      const info = renderer.inspect();
      expect(info.ssrDependencies?.work.temporalDemand).toBe(0);
      expect(info.reflectionProbes?.reflectionFallbackReadback?.readbackStatus).toBe('complete');
      expect(info.shadowRaster?.passCount).toBeGreaterThan(0);
      expect(info.shadowRaster?.views.some((v) => v.identity.layer === 'static')).toBe(true);
      expect(info.capsuleShadow?.capsuleCount).toBe(1);
      expect(info.renderScene?.gpuDriven.submitted).toBe(true);
      expect(info.renderScene?.gpuDriven.indirectDrawCount).toBeGreaterThan(0);
      expect(info.renderScene?.gpuDriven.cpuFallbackDrawItems).toBe(0);
      expect(info.output?.surfaceStorage).toBe('rgba8unorm');
      expect(info.visibilityStats?.explicitlyHidden).toBe(1);
      expect(info.extendedLighting?.failure).toBeUndefined();
      expect(info.bindGroupCounts?.createBindGroup).toBe(0);

      // RenderTargetAuthoring round-trip on real Dawn Metal GPU host.
      const rtRes = renderer.createRenderTarget({
        shape: '2d',
        width: 64,
        height: 64,
        format: 'rgba8unorm',
        mipLevels: 1,
        sampleCount: 1,
        sampled: true,
        readback: false,
      });
      expect(rtRes.ok).toBe(true);
      if (!rtRes.ok) return;
      const rt = rtRes.value;
      expect(
        renderer.resizeRenderTarget(rt, {
          shape: '2d',
          width: 96,
          height: 96,
          format: 'rgba8unorm',
          mipLevels: 1,
          sampleCount: 1,
          sampled: true,
          readback: false,
        }).ok,
      ).toBe(true);
      expect(
        renderer.createRenderTargetTextureSource(rt, {
          aspect: 'color',
          dimension: '2d',
          mipLevel: 0,
        }).ok,
      ).toBe(true);
      expect(renderer.destroyRenderTarget(rt).ok).toBe(true);
    } finally {
      await renderer.dispose();
    }
  });
});
