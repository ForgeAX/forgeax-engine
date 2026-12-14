import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  type KernelAssetApi,
  type KernelStandardSceneRenderer,
  ok,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import { describe, expect, it, vi } from 'vitest';
import { Camera, perspective } from '../components/camera';
import type { RenderFeature, RenderFeaturePlanContext } from '../features/types';
import { adaptRenderFeatureToKernel } from '../kernel/feature-bridge';
import { resolveKernelCapabilities } from '../kernel/kernel-render-capabilities';
import { KernelRenderHost } from '../kernel/kernel-render-host';

const webgl2Caps: RhiCaps = {
  backendKind: 'wgpu-webgl2',
  compute: false,
  storageBuffer: false,
  storageTexture: false,
  depthTextureLoad: false,
  indirectDrawing: false,
  firstInstanceIndirect: false,
  multiDrawIndirect: false,
  pushConstants: false,
  textureBindingArray: false,
  samplerAliasing: true,
  timestampQuery: false,
  timestampPeriodNanoseconds: null,
  float32Filterable: false,
  textureImport: false,
  externalTexture: false,
  rgba16floatRenderable: false,
  rgba32floatRenderable: false,
  rg16floatRenderable: false,
  rg11b10ufloatRenderable: false,
  maxColorAttachments: 4,
  textureCompressionBc: false,
  textureCompressionEtc2: false,
  textureCompressionAstc: false,
  rayQuery: { supported: false, reason: 'backend-has-no-ray-query' },
};

function createMockKernelAssets() {
  let nextId = 1;
  const registerShaderProgram = vi.fn(() => ok(nextId++ as ShaderProgramId));
  const createBuffer = vi.fn(() => ok(nextId++ as never));
  const createTexture = vi.fn(() => ok(nextId++ as never));
  const assets = {
    registerShaderProgram,
    destroyShaderProgram: vi.fn(() => ok(undefined)),
    createBuffer,
    writeBuffer: vi.fn(() => ok(undefined)),
    destroyBuffer: vi.fn(() => ok(undefined)),
    createTexture,
    writeTexture: vi.fn(() => ok(undefined)),
    destroyTexture: vi.fn(() => ok(undefined)),
    createSampler: vi.fn(() => ok(nextId++ as never)),
    destroySampler: vi.fn(() => ok(undefined)),
  } as unknown as KernelAssetApi;
  return { assets, registerShaderProgram, createBuffer, createTexture };
}

function createMockRenderer(opts: {
  readonly backendKind?: string;
  readonly supportsScene4Bgl: boolean;
  readonly supportsCompute: boolean;
  readonly supportsForwardExtras?: boolean;
  readonly supportsExtendedLighting?: boolean;
  readonly supportsHdrColorTargets?: boolean;
  readonly supportsDepth32FloatStencil8?: boolean;
  readonly supportsRg11b10ufloatRenderable?: boolean;
  readonly supportsIndirectFirstInstance?: boolean;
  readonly supportsSceneAccel?: boolean;
  readonly deviceLimits?: Readonly<Record<string, number>>;
}) {
  const mock = createMockKernelAssets();
  const kernel = {
    assets: mock.assets,
    ...(opts.backendKind === undefined ? {} : { backendKind: opts.backendKind }),
    supportsCompute: () => opts.supportsCompute,
    supportsHdrColorTargets: () => opts.supportsHdrColorTargets ?? opts.supportsScene4Bgl,
    supportsDepth32FloatStencil8: () => opts.supportsDepth32FloatStencil8 ?? false,
    supportsRg11b10ufloatRenderable: () => opts.supportsRg11b10ufloatRenderable ?? false,
    supportsIndirectFirstInstance: () => opts.supportsIndirectFirstInstance ?? false,
    supportsSceneAccel: () => opts.supportsSceneAccel ?? false,
    deviceLimits: () => opts.deviceLimits,
  };
  const registeredFeatures = new Map<string, unknown>();
  const renderer = {
    kernel,
    supportsScene4Bgl: opts.supportsScene4Bgl,
    supportsCompute: opts.supportsCompute,
    supportsForwardExtras: opts.supportsForwardExtras ?? opts.supportsScene4Bgl,
    supportsExtendedLighting: opts.supportsExtendedLighting ?? opts.supportsScene4Bgl,
    createSceneSource: () =>
      ok({
        namespace: 'ecs',
        hasMesh: () => false,
        ensureMesh: () => ok(1),
        removeMesh: () => {},
        hasMaterial: () => false,
        ensureMaterial: () => ok(1),
        removeMaterial: () => {},
        hasTexture: () => false,
        ensureTexture: () => ok(1),
        removeTexture: () => {},
        syncIncremental: () => ok({ upserted: 0, removed: 0, dirtyTransforms: 0, skipped: false }),
        dispose: () => {},
      }),
    registerFeature: vi.fn((f: { readonly name: string }) => {
      registeredFeatures.set(f.name, f);
      return ok(undefined);
    }),
    unregisterFeature: vi.fn((name: string) => registeredFeatures.delete(name)),
    setFeatureEnabled: vi.fn(() => true),
    setTrimHook: vi.fn(),
    invalidateFeatureGraph: vi.fn(),
    registerExternalTexture: vi.fn(),
    unregisterExternalTexture: vi.fn(() => true),
    dispose: vi.fn(),
  } as unknown as KernelStandardSceneRenderer;
  return { renderer, mock, registeredFeatures };
}

/** Active work that declares `requiredCapabilities: ['compute']` (restored from pre-deletion contract). */
function preparedComputeFeature(
  active: () => boolean = () => true,
  onPlan?: (ctx: RenderFeaturePlanContext) => void,
): RenderFeature<{ readonly draw: boolean }> {
  return {
    identity: 'synthetic.capability.prepared',
    requiredCapabilities: ['compute'],
    requiresPreparation: () => true,
    extract: () => ok({ draw: active() }),
    plan: (data, ctx) => {
      onPlan?.(ctx);
      if (!data.draw) return ok({ work: [] });
      return ok({
        work: [
          {
            scope: { view: 'main' },
            resources: [
              {
                kind: 'fullscreen-program' as const,
                name: 'synthetic.capability.prepared.program',
                source: 'synthetic',
              },
            ],
            passes: [],
          },
        ],
      });
    },
  };
}

describe('CAP-P0-1: feature capability presentation & real kernel caps plumbing', () => {
  it('presents without a feature the device cannot prepare and reports render-feature-capability-missing once', () => {
    const { assets, registerShaderProgram } = createMockKernelAssets();
    const errors: unknown[] = [];
    const observedCaps: RhiCaps[] = [];
    let isActive = true;
    const adapted = adaptRenderFeatureToKernel(
      preparedComputeFeature(
        () => isActive,
        (ctx) => observedCaps.push(ctx.caps),
      ),
      assets,
      'rgba8unorm',
      {
        caps: webgl2Caps,
        onError: (e) => errors.push(e),
      },
    );
    const world = new World();

    // Frame 1: active compute work on WebGL2 disables cleanly and reports error once.
    const changed1 = adapted.prepareForFrame(world, 1, 64, 64);
    expect(changed1).toBe(true);
    expect(registerShaderProgram).not.toHaveBeenCalled();
    expect(observedCaps[0]).toMatchObject({
      backendKind: 'wgpu-webgl2',
      compute: false,
      storageBuffer: false,
      storageTexture: false,
      indirectDrawing: false,
      maxColorAttachments: 4,
      rgba16floatRenderable: false,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      code: 'device-operation-failed',
      detail: {
        cause: {
          code: 'render-feature-capability-missing',
          detail: { capability: 'compute' },
        },
      },
    });
    expect(adapted.isFailed()).toBe(false);
    expect(adapted.getSourceFeedback()).toBeUndefined();
    expect(adapted.getDiagnostics(3)).toMatchObject({
      identity: 'synthetic.capability.prepared',
      order: 3,
      status: 'disabled',
      latestError: {
        code: 'render-feature-capability-missing',
        detail: { capability: 'compute', order: 3 },
      },
    });

    // Frame 2: remains disabled without emitting duplicate errors or compiling shaders.
    const changed2 = adapted.prepareForFrame(world, 2, 64, 64);
    expect(changed2).toBe(false);
    expect(errors).toHaveLength(1);
    expect(registerShaderProgram).not.toHaveBeenCalled();
    expect(adapted.getDiagnostics(3)).toMatchObject({ status: 'disabled' });

    // Frame 3: when authored feature becomes inactive (empty plan), it recovers cleanly without error.
    isActive = false;
    const changed3 = adapted.prepareForFrame(world, 3, 64, 64);
    expect(changed3).toBe(true);
    expect(errors).toHaveLength(1);
    expect(adapted.getDiagnostics(3)).toMatchObject({
      status: 'active',
      latestError: undefined,
    });

    adapted.dispose();
  });

  it('keeps an inactive compute-requiring feature allocation-free and active on WebGL2', () => {
    const { assets, registerShaderProgram } = createMockKernelAssets();
    const errors: unknown[] = [];
    const adapted = adaptRenderFeatureToKernel(
      preparedComputeFeature(() => false),
      assets,
      'rgba8unorm',
      {
        caps: webgl2Caps,
        onError: (e) => errors.push(e),
      },
    );
    const world = new World();
    adapted.prepareForFrame(world, 1, 64, 64);
    expect(errors).toEqual([]);
    expect(registerShaderProgram).not.toHaveBeenCalled();
    expect(adapted.getDiagnostics(0)).toMatchObject({
      status: 'active',
      latestError: undefined,
    });
    adapted.dispose();
  });

  it('reports real WebGL2, WebGPU, and Native capabilities from KernelRenderHost.getKernelCapabilities()', () => {
    // 1. WebGL2 kernel (no storage buffers, no compute)
    const webgl2Mock = createMockRenderer({
      supportsScene4Bgl: false,
      supportsCompute: false,
      supportsHdrColorTargets: false,
      deviceLimits: { maxColorAttachments: 4, maxSampledTexturesPerShaderStage: 16 },
    });
    const webgl2Host = KernelRenderHost.fromRenderer(webgl2Mock.renderer).unwrap();
    const glCaps = webgl2Host.getKernelCapabilities();
    expect(glCaps.backendKind).toBe('wgpu-webgl2');
    expect(glCaps.supportsCompute).toBe(false);
    expect(glCaps.supportsStorageBuffer).toBe(false);
    expect(glCaps.rhiCaps).toMatchObject({
      backendKind: 'wgpu-webgl2',
      compute: false,
      storageBuffer: false,
      storageTexture: false,
      depthTextureLoad: false,
      indirectDrawing: false,
      rgba16floatRenderable: false,
      maxColorAttachments: 4,
      rayQuery: { supported: false, reason: 'backend-has-no-ray-query' },
    });
    webgl2Host.dispose();

    // 2. WebGPU kernel (storage + compute + D32S8 + rg11b10ufloat)
    const webgpuMock = createMockRenderer({
      supportsScene4Bgl: true,
      supportsCompute: true,
      supportsHdrColorTargets: true,
      supportsDepth32FloatStencil8: true,
      supportsRg11b10ufloatRenderable: true,
      supportsIndirectFirstInstance: true,
      deviceLimits: { maxColorAttachments: 8, maxSampledTexturesPerShaderStage: 30 },
    });
    const webgpuHost = KernelRenderHost.fromRenderer(webgpuMock.renderer).unwrap();
    const gpuCaps = webgpuHost.getKernelCapabilities();
    expect(gpuCaps.backendKind).toBe('webgpu');
    expect(gpuCaps.supportsCompute).toBe(true);
    expect(gpuCaps.supportsStorageBuffer).toBe(true);
    expect(gpuCaps.rhiCaps).toMatchObject({
      backendKind: 'webgpu',
      compute: true,
      storageBuffer: true,
      storageTexture: true,
      indirectDrawing: true,
      firstInstanceIndirect: true,
      rgba16floatRenderable: true,
      rg11b10ufloatRenderable: true,
      maxColorAttachments: 8,
    });
    webgpuHost.dispose();

    // 3. Native Rust wgpu kernel with ray query
    const nativeMock = createMockRenderer({
      backendKind: 'rust-wgpu-native',
      supportsScene4Bgl: true,
      supportsCompute: true,
      supportsSceneAccel: true,
      deviceLimits: {
        maxColorAttachments: 8,
        maxBlasGeometryCount: 4096,
        maxBlasPrimitiveCount: 1_000_000,
        maxTlasInstanceCount: 8192,
        maxAccelerationStructuresPerShaderStage: 4,
      },
    });
    const nativeHost = KernelRenderHost.fromRenderer(nativeMock.renderer).unwrap();
    const nativeCaps = nativeHost.getKernelCapabilities();
    expect(nativeCaps.backendKind).toBe('wgpu-native');
    expect(nativeCaps.rhiCaps.rayQuery).toEqual({
      supported: true,
      maxBlasGeometryCount: 4096,
      maxBlasPrimitiveCount: 1_000_000,
      maxTlasInstanceCount: 8192,
      maxAccelerationStructuresPerShaderStage: 4,
    });
    nativeHost.dispose();
  });

  it('forwards KernelRenderHost WebGL2 capabilities into installed RenderFeatures and disables compute-only work', () => {
    const webgl2Mock = createMockRenderer({
      supportsScene4Bgl: false,
      supportsCompute: false,
      supportsHdrColorTargets: false,
      deviceLimits: { maxColorAttachments: 4, maxSampledTexturesPerShaderStage: 16 },
    });
    const host = KernelRenderHost.fromRenderer(webgl2Mock.renderer).unwrap();
    const seenCaps: RhiCaps[] = [];
    const seenLimits: (Readonly<Record<string, number>> | undefined)[] = [];
    const featureErrors: unknown[] = [];
    host.setFeatureErrorListener((err) => featureErrors.push(err));

    const computeOnlyFeature: RenderFeature<{ readonly active: boolean }> = {
      identity: 'test.gpu-particles-like',
      requiredCapabilities: ['compute', 'indirectDrawing'],
      extract: () => ok({ active: true }),
      plan: (_data, ctx) => {
        seenCaps.push(ctx.caps);
        seenLimits.push((ctx as { readonly limits?: Readonly<Record<string, number>> }).limits);
        return ok({
          work: [
            {
              scope: { view: 'main' },
              resources: [
                {
                  kind: 'compute-program',
                  name: 'sim',
                  program: {
                    shader: '@compute @workgroup_size(1) fn cs_main() {}',
                    computeEntry: 'cs_main',
                  },
                },
              ],
              passes: [],
            },
          ],
        });
      },
    };

    host.installRenderFeature(computeOnlyFeature).unwrap();
    const world = new World();
    const camEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      )
      .unwrap() as EntityHandle;
    host.prepareBatchFeatures(
      world,
      [{ cameraEntity: camEntity, width: 128, height: 128, render: true }],
      1,
    );

    expect(seenCaps).toHaveLength(1);
    expect(seenCaps[0]).toMatchObject({
      backendKind: 'wgpu-webgl2',
      compute: false,
      storageBuffer: false,
      indirectDrawing: false,
      maxColorAttachments: 4,
    });
    expect(seenLimits[0]).toEqual({
      maxColorAttachments: 4,
      maxSampledTexturesPerShaderStage: 16,
    });
    expect(webgl2Mock.mock.registerShaderProgram).not.toHaveBeenCalled();
    expect(featureErrors).toHaveLength(1);
    const diag = host
      .getFeatureDiagnostics()
      .find((entry) => entry.identity === 'test.gpu-particles-like');
    expect(diag).toMatchObject({
      identity: 'test.gpu-particles-like',
      status: 'disabled',
      latestError: {
        code: 'render-feature-capability-missing',
        detail: { capability: 'compute' },
      },
    });

    host.dispose();
  });

  it('preserves `this` binding when probing prototype capability methods on class-based kernels', () => {
    class StatefulWasmLikeKernel {
      private disposed = false;
      readonly backendKind = 'rust-wgpu-wasm';
      supportsHdrColorTargets(): boolean {
        return !this.disposed;
      }
      supportsDepth32FloatStencil8(): boolean {
        return !this.disposed;
      }
      supportsRg11b10ufloatRenderable(): boolean {
        return !this.disposed;
      }
      supportsIndirectFirstInstance(): boolean {
        return !this.disposed;
      }
      supportsSceneAccel(): boolean {
        return false;
      }
      deviceLimits(): Readonly<Record<string, number>> | undefined {
        return this.disposed ? undefined : { maxColorAttachments: 8 };
      }
    }

    const kernel = new StatefulWasmLikeKernel();
    const caps = resolveKernelCapabilities(
      kernel as never,
      {
        supportsScene4Bgl: true,
        supportsCompute: true,
        supportsForwardExtras: true,
        supportsExtendedLighting: true,
      },
      'rgba16float',
    );
    expect(caps.supportsHdrColorTargets).toBe(true);
    expect(caps.supportsDepth32FloatStencil8).toBe(true);
    expect(caps.supportsRg11b10ufloatRenderable).toBe(true);
    expect(caps.rhiCaps.firstInstanceIndirect).toBe(true);
    expect(caps.rhiCaps.maxColorAttachments).toBe(8);
  });
});
