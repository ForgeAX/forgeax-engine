import { mat4, vec3 } from '@forgeax/engine-math';
import {
  createPlanarMipDownsampleShader,
  createPlanarReflectionKernelFeature,
  installPlanarMipPasses,
  type KernelAssetApi,
  type KernelGraphTextureHandle,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  PLANAR_MIP_DOWNSAMPLE_WGSL,
  PLANAR_REFLECTION_INLINE_EXTRA_KEY,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL,
  PLANAR_REFLECTION_COMPOSITE_WGSL,
} from '@forgeax/engine-shader';
import { describe, expect, it, vi } from 'vitest';
import { buildPlanarReflectionView } from '../capture/planar-view';

const plane = [0, 1, 0, 0] as const;
function camera(orthographic = false) {
  const view = mat4.lookAt(mat4.create(), [0, 3, 5], [0, 0, 0], [0, 1, 0]);
  const world = mat4.invert(mat4.create(), view);
  const projection = orthographic
    ? mat4.orthographicReverseZ(mat4.create(), -4, 4, 4, -4, 0.1, 100)
    : mat4.perspectiveReverseZ(mat4.create(), Math.PI / 3, 1, 0.1, 100);
  return { world, projection };
}

describe('planar reflection camera', () => {
  it.each([
    false,
    true,
  ])('reflects the camera and clips the opposite half space (ortho=%s)', (ortho) => {
    const source = camera(ortho);
    const result = buildPlanarReflectionView({ ...source, plane, clipBias: 0 });
    expect(result).toBeDefined();
    if (result === undefined) throw new Error('Reflection view missing');
    [0, -3, 5].forEach((v, i) => {
      expect(result.position[i]).toBeCloseTo(v, 5);
    });
    for (const y of [-0.2, 0, 0.2]) {
      const ndc = mat4.transformVec3(vec3.create(), result.viewProjection, [0, y, 0]);
      if (y < 0) expect(ndc[2]).toBeGreaterThan(1);
      if (y === 0) expect(ndc[2]).toBeCloseTo(1, 5);
      if (y > 0) expect(ndc[2]).toBeLessThan(1);
    }
    const m = result.world;
    const determinant =
      (m[0] ?? 0) * ((m[5] ?? 0) * (m[10] ?? 0) - (m[6] ?? 0) * (m[9] ?? 0)) -
      (m[4] ?? 0) * ((m[1] ?? 0) * (m[10] ?? 0) - (m[2] ?? 0) * (m[9] ?? 0)) +
      (m[8] ?? 0) * ((m[1] ?? 0) * (m[6] ?? 0) - (m[2] ?? 0) * (m[5] ?? 0));
    expect(determinant).toBeCloseTo(1, 5);
    expect(source.projection).toEqual(camera(ortho).projection);
  });

  it('rejects the back face and preserves a vertical translated plane', () => {
    const source = camera();
    expect(
      buildPlanarReflectionView({ ...source, plane: [0, -1, 0, 0], clipBias: 0 }),
    ).toBeUndefined();
    const reflected = buildPlanarReflectionView({ ...source, plane: [-1, 0, 0, 2], clipBias: 0 });
    expect(reflected?.position[0]).toBeCloseTo(4);
  });

  it('widens only the capture projection and keeps the biased clip plane', () => {
    const source = camera();
    const clipped = buildPlanarReflectionView({ ...source, plane, clipBias: 0.02 });
    const widened = buildPlanarReflectionView({
      ...source,
      plane,
      clipBias: 0.02,
      extraFovDegrees: 10,
    });
    if (clipped === undefined || widened === undefined) throw new Error('Reflection view missing');
    expect(widened.projection[5]).toBeCloseTo(1 / Math.tan((40 * Math.PI) / 180), 5);
    expect(widened.projection[5]).toBeLessThan(clipped.projection[5] ?? 0);
    expect(
      mat4.transformVec3(vec3.create(), widened.viewProjection, [0, 0.01, 0])[2],
    ).toBeGreaterThan(1);
    expect(mat4.transformVec3(vec3.create(), widened.viewProjection, [0, 0.03, 0])[2]).toBeLessThan(
      1,
    );
    expect(source.projection).toEqual(camera().projection);
  });

  it('skips an otherwise valid camera looking away from the plane', () => {
    const world = mat4.invert(
      mat4.create(),
      mat4.lookAt(mat4.create(), [0, 3, 5], [0, 10, 10], [0, 1, 0]),
    );
    expect(
      buildPlanarReflectionView({ world, projection: camera().projection, plane, clipBias: 0 }),
    ).toBeUndefined();
  });

  it('validates degenerate/non-finite planes and bias', () => {
    for (const bad of [
      [0, 0, 0, 0],
      [0, NaN, 0, 0],
      [0, 1, 0, Infinity],
    ]) {
      expect(() => buildPlanarReflectionView({ ...camera(), plane: bad, clipBias: 0 })).toThrow();
    }
    expect(() => buildPlanarReflectionView({ ...camera(), plane, clipBias: -1 })).toThrow();
  });
});

describe('PlanarReflectionKernelFeature (lazy MSAA, inline retirement, pure raster mip chain)', () => {
  function createMockAssets() {
    let nextId = 10;
    const registeredPrograms: {
      readonly id: number;
      readonly code: string;
      readonly label?: string;
    }[] = [];
    const destroyedPrograms: number[] = [];
    const destroyedSamplers: number[] = [];
    const assets = {
      registerShaderProgram: vi.fn((desc: { readonly code: string; readonly label?: string }) => {
        const id = nextId++ as ShaderProgramId;
        registeredPrograms.push({ id, code: desc.code, label: desc.label });
        return ok(id);
      }),
      destroyShaderProgram: vi.fn((id: ShaderProgramId) => {
        destroyedPrograms.push(id);
      }),
      createSampler: vi.fn(() => ok(nextId++ as SamplerId)),
      destroySampler: vi.fn((id: SamplerId) => {
        destroyedSamplers.push(id);
      }),
    } as unknown as KernelAssetApi;
    return { assets, registeredPrograms, destroyedPrograms, destroyedSamplers };
  }

  function createMockGraphBuilder() {
    const createdTextures: string[] = [];
    const addedPasses: { readonly name: string; readonly reads: unknown[] }[] = [];
    const createdViews: { readonly target: unknown; readonly desc: unknown }[] = [];
    const builder = {
      view: vi.fn((target: KernelGraphTextureHandle, desc: unknown) => {
        const handle = { id: createdViews.length + 100, target, desc };
        createdViews.push({ target, desc });
        return handle;
      }),
      createTexture: vi.fn((name: string) => {
        createdTextures.push(name);
        return ok({
          id: createdTextures.length + 200,
          name,
        } as unknown as KernelGraphTextureHandle);
      }),
      addRasterPass: vi.fn((name: string, desc: { readonly reads?: readonly unknown[] }) => {
        addedPasses.push({ name, reads: [...(desc.reads ?? [])] });
        return ok(undefined);
      }),
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    return { builder, createdTextures, addedPasses, createdViews };
  }

  function makeTargets(depthSampleCount: number, withInlineExtra = false) {
    const setCurrentColor = vi.fn();
    const tex = (id: number, sampleCount?: number) =>
      ({
        id,
        ...(sampleCount === undefined ? {} : { sampleCount }),
      }) as unknown as KernelGraphTextureHandle;
    return {
      setCurrentColor,
      targets: {
        sceneColor: tex(1),
        currentColor: tex(1),
        sceneDepth: tex(2, depthSampleCount),
        extras: {
          gbufNormal: tex(3),
          gbufMetalRough: tex(4),
          gbufDiffuse: tex(5),
          ...(withInlineExtra ? { [PLANAR_REFLECTION_INLINE_EXTRA_KEY]: tex(6) } : {}),
        },
        setCurrentColor,
      },
    };
  }

  it('compiles MSAA composite shader strictly lazily and never compiles it on WebGL2 (supportsMsaaDepth: false)', () => {
    const webgl2 = createMockAssets();
    const resWgl = createPlanarReflectionKernelFeature(webgl2.assets, {
      supportsMsaaDepth: false,
      inlineBinding: false,
    });
    expect(resWgl.ok).toBe(true);
    if (!resWgl.ok) return;
    // Zero shaders compiled eagerly at creation time.
    expect(webgl2.registeredPrograms).toHaveLength(0);

    // Even if depth reports sampleCount = 4, supportsMsaaDepth: false must never compile MSAA WGSL.
    const g1 = createMockGraphBuilder();
    const t1 = makeTargets(4);
    expect(resWgl.value.feature.install(g1.builder, t1.targets as never).ok).toBe(true);
    expect(webgl2.registeredPrograms).toHaveLength(1);
    expect(webgl2.registeredPrograms[0]?.code).toBe(PLANAR_REFLECTION_COMPOSITE_WGSL);
    expect(webgl2.registeredPrograms[0]?.code).not.toContain('texture_depth_multisampled_2d');
    resWgl.value.dispose();
    expect(webgl2.destroyedPrograms).toHaveLength(1);
    expect(webgl2.destroyedSamplers).toHaveLength(1);

    // With supportsMsaaDepth: true, 1x depth compiles standard only; 4x depth lazily compiles MSAA.
    const webgpu = createMockAssets();
    const resWgpu = createPlanarReflectionKernelFeature(webgpu.assets, {
      supportsMsaaDepth: true,
      inlineBinding: false,
    });
    expect(resWgpu.ok).toBe(true);
    if (!resWgpu.ok) return;
    expect(webgpu.registeredPrograms).toHaveLength(0);

    const g2 = createMockGraphBuilder();
    expect(resWgpu.value.feature.install(g2.builder, makeTargets(1).targets as never).ok).toBe(
      true,
    );
    expect(webgpu.registeredPrograms).toHaveLength(1);
    expect(webgpu.registeredPrograms[0]?.code).toBe(PLANAR_REFLECTION_COMPOSITE_WGSL);

    const g3 = createMockGraphBuilder();
    expect(resWgpu.value.feature.install(g3.builder, makeTargets(4).targets as never).ok).toBe(
      true,
    );
    expect(webgpu.registeredPrograms).toHaveLength(2);
    expect(webgpu.registeredPrograms[1]?.code).toBe(PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL);
    resWgpu.value.dispose();
    expect(webgpu.destroyedPrograms).toHaveLength(2);
  });

  it('retires the full-res HDR copy overlay completely when inline binding is active', () => {
    const { assets, registeredPrograms } = createMockAssets();
    const res = createPlanarReflectionKernelFeature(assets, {
      inlineBinding: true,
      supportsMsaaDepth: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.isInlineBindingActive()).toBe(true);

    const g1 = createMockGraphBuilder();
    const t1 = makeTargets(1);
    expect(res.value.feature.install(g1.builder, t1.targets as never).ok).toBe(true);
    expect(g1.createdTextures).toHaveLength(0);
    expect(g1.addedPasses).toHaveLength(0);
    expect(t1.setCurrentColor).not.toHaveBeenCalled();
    expect(registeredPrograms).toHaveLength(0);

    // Also retires via graph extras signal even when inlineBinding starts false.
    res.value.setInlineBinding(false);
    expect(res.value.isInlineBindingActive()).toBe(false);
    const g2 = createMockGraphBuilder();
    const t2 = makeTargets(1, true);
    expect(res.value.feature.install(g2.builder, t2.targets as never).ok).toBe(true);
    expect(g2.createdTextures).toHaveLength(0);
    expect(g2.addedPasses).toHaveLength(0);
    expect(registeredPrograms).toHaveLength(0);
    res.value.dispose();
  });

  it('builds planar reflection mip chains via pure raster downsample passes (zero compute)', () => {
    const { assets, registeredPrograms } = createMockAssets();
    const shaderRes = createPlanarMipDownsampleShader(assets, 'rgba16float');
    expect(shaderRes.ok).toBe(true);
    if (!shaderRes.ok) return;
    expect(registeredPrograms[0]?.code).toBe(PLANAR_MIP_DOWNSAMPLE_WGSL);
    expect(PLANAR_MIP_DOWNSAMPLE_WGSL).not.toContain('@compute');
    expect(PLANAR_MIP_DOWNSAMPLE_WGSL).not.toContain('storage');

    const { builder, addedPasses, createdViews } = createMockGraphBuilder();
    const target = { id: 77 as TextureId } as unknown as KernelGraphTextureHandle;
    const emitted = installPlanarMipPasses(builder, {
      prefix: 'planar-mip',
      target,
      mipLevelCount: 5,
      shaderId: shaderRes.value,
      samplerId: 1 as SamplerId,
    });
    expect(emitted).toEqual(ok(4));
    expect(addedPasses.map((p) => p.name)).toEqual([
      'planar-mip.mip-1',
      'planar-mip.mip-2',
      'planar-mip.mip-3',
      'planar-mip.mip-4',
    ]);
    // Verify each pass reads level-1 and writes level (no feedback loop).
    expect(createdViews).toHaveLength(8);
    expect(createdViews[0]?.desc).toMatchObject({ baseMipLevel: 0, mipLevelCount: 1 });
    expect(createdViews[1]?.desc).toMatchObject({ baseMipLevel: 1, mipLevelCount: 1 });
    expect(createdViews[6]?.desc).toMatchObject({ baseMipLevel: 3, mipLevelCount: 1 });
    expect(createdViews[7]?.desc).toMatchObject({ baseMipLevel: 4, mipLevelCount: 1 });
  });
});
