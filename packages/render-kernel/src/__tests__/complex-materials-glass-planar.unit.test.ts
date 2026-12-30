import { PLANAR_REFLECTION_WGSL } from '@forgeax/engine-shader';
import { PLANAR_MIP_DOWNSAMPLE_WGSL } from '@forgeax/engine-shader/feature-planar-reflection';
import { packMaterialParams } from '@forgeax/engine-shader/kernel-frame';
import { isBuiltinStandardRuntimeSurface } from '@forgeax/engine-types/internal/material-static-switches';
import { describe, expect, it } from 'vitest';
import { MaterialTransmissionContractError } from '../host-bridge/contracts/materials.js';
import {
  KernelCustomSurfaceSync,
  readCustomSurfaceModuleName,
} from '../host-bridge/custom-surface-sync.js';
import type { ReflectionComponentTokens } from '../host-bridge/reflection-sync.js';
import {
  buildStandardMaterial4BglWgsl,
  decodeKernelMaterialInput,
  EcsReflectionSync,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelReflectionHostAdapter,
  type KernelReflectionSyncContext,
  type KernelStandardCameraInput,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  MaterialAuthoringContractError,
  Materials,
  ok,
  type PlanarReflectionKernelFeatureHandle,
} from '../index.js';
import { OBJ_FLAG_CAST_SHADOW } from '../scene-delta.js';
import { computeRetainedRowFlags } from '../scene-sync-primitives.js';

describe('Complex materials, thin-translucent glass, transmission & planar reflection contracts', () => {
  it('routes physical transmission materials to post-backdrop transparent queue 3002 with noBlending and depthWriteEnabled: true by default', () => {
    const iceMat = Materials.standard({
      baseColor: [0.78, 0.92, 0.99, 1],
      roughness: 0.22,
      transmission: 0.62,
      ior: 1.31,
      thickness: 1.85,
      dispersion: 0.06,
      attenuationColor: [0.14, 0.54, 0.88],
      attenuationDistance: 2.2,
    });

    const fwd = iceMat.passes?.[0];
    expect(fwd?.renderState?.depthWriteEnabled).toBe(true);
    expect(fwd?.renderState?.queue).toBe(3002);

    const decoded = decodeKernelMaterialInput({
      key: 'ice-transmissive',
      asset: iceMat,
      vals: (iceMat.values ?? {}) as Record<string, never>,
      isMed: false,
      resolveTex: () => undefined,
    });
    expect(decoded.input.transparent).toBe(true);
    expect(decoded.input.noBlending).toBe(true);
    expect(decoded.input.depthWrite).toBe(true);
    expect(decoded.input.queue).toBe(3002);
    expect(decoded.input.transmission).toBeCloseTo(0.62, 5);
    expect(decoded.input.dispersion).toBeCloseTo(0.06, 5);

    const packed = new Float32Array(80);
    packMaterialParams(decoded.input, packed);
    expect(packed[71]).toBeCloseTo(0.06, 5);

    // Explicit caller override depthWriteEnabled: false must be preserved.
    const noDepthWriteGlass = Materials.standard({
      baseColor: [1, 1, 1, 1],
      roughness: 0.05,
      transmission: 0.9,
      renderState: { depthWriteEnabled: false },
    });
    expect(noDepthWriteGlass.passes?.[0]?.renderState?.depthWriteEnabled).toBe(false);
    const decodedNoDepth = decodeKernelMaterialInput({
      key: 'ice-no-depth-write',
      asset: noDepthWriteGlass,
      vals: (noDepthWriteGlass.values ?? {}) as Record<string, never>,
      isMed: false,
      resolveTex: () => undefined,
    });
    expect(decodedNoDepth.input.depthWrite).toBe(false);

    // Negative or non-finite dispersion violates the transmission contract.
    expect(() =>
      Materials.standard({ baseColor: [1, 1, 1, 1], transmission: 0.8, dispersion: -0.1 }),
    ).toThrow(MaterialTransmissionContractError);
    expect(() =>
      Materials.standard({ baseColor: [1, 1, 1, 1], transmission: 0.8, dispersion: Number.NaN }),
    ).toThrow(MaterialTransmissionContractError);
  });

  it('defaults subsurfaceOpacity to 0.35 for subsurface shadingModel and preserves explicit 0 through extraction', () => {
    const omitted = Materials.surface({
      shadingModel: 'subsurface',
      baseColor: [0.9, 0.7, 0.6, 1],
      subsurfaceColor: [0.95, 0.35, 0.2],
    });
    expect(omitted.values?.subsurfaceOpacity).toBeCloseTo(0.35, 5);
    const decodedOmitted = decodeKernelMaterialInput({
      key: 'sss-omitted',
      asset: omitted,
      vals: (omitted.values ?? {}) as Record<string, never>,
      isMed: false,
      resolveTex: () => undefined,
    });
    expect(decodedOmitted.input.subsurfaceOpacity).toBeCloseTo(0.35, 5);

    const explicitZero = Materials.surface({
      shadingModel: 'subsurface',
      baseColor: [0.9, 0.7, 0.6, 1],
      subsurfaceColor: [0.95, 0.35, 0.2],
      subsurfaceOpacity: 0,
    });
    expect(explicitZero.values?.subsurfaceOpacity).toBe(0);
    const decodedZero = decodeKernelMaterialInput({
      key: 'sss-zero',
      asset: explicitZero,
      vals: (explicitZero.values ?? {}) as Record<string, never>,
      isMed: false,
      resolveTex: () => undefined,
    });
    expect(decodedZero.input.subsurfaceOpacity).toBe(0);
    const packedZero = new Float32Array(80);
    packMaterialParams(decodedZero.input, packedZero);
    expect(packedZero[79]).toBe(0);
  });

  it('enables OBJ_FLAG_CAST_SHADOW for transmissive meshes while keeping non-transmissive alpha blends non-casting', () => {
    const transmissiveFlags = computeRetainedRowFlags(
      true,
      true,
      true,
      false,
      true,
      false,
      false,
      true,
    );
    expect((transmissiveFlags & OBJ_FLAG_CAST_SHADOW) !== 0).toBe(true);
    const transmissiveNoCastFlags = computeRetainedRowFlags(
      false,
      true,
      true,
      false,
      true,
      false,
      false,
      true,
    );
    expect((transmissiveNoCastFlags & OBJ_FLAG_CAST_SHADOW) !== 0).toBe(false);
    const ordinaryBlendFlags = computeRetainedRowFlags(
      true,
      true,
      true,
      false,
      true,
      false,
      false,
      false,
    );
    expect((ordinaryBlendFlags & OBJ_FLAG_CAST_SHADOW) !== 0).toBe(false);
  });

  it('prevents double coverage multiplication in thin-translucent radiance pass WGSL', () => {
    const built = buildStandardMaterial4BglWgsl({
      shadingModel: 'thin-translucent',
      thinTranslucentStage: 'radiance',
      transparent: true,
      additive: true,
    });
    // `_tt_out` is already premultiplied by `_tt_cov`; alpha must be 1.0 so hardware
    // RENDER_STATE_ADDITIVE_BLEND (src-alpha, one) adds `_tt_out` once instead of `_tt_cov^2`.
    expect(built.wgsl).toContain(
      'return finalize_forward_output(_tt_out, 1.0, in.world_pos, in.pos.xy, mat_flags, false);',
    );
    expect(built.wgsl).not.toContain(
      'return finalize_forward_output(_tt_out, _tt_cov, in.world_pos, in.pos.xy, mat_flags, false);',
    );
  });

  it('allows triplanar with clearcoatNormalTexture and extended PBR slots while still rejecting bump/displacement', () => {
    const texRef = { texture: 42 as never, sampler: 7 as never };
    const snowMat = Materials.standard({
      baseColor: [0.85, 0.9, 0.96, 1],
      roughness: 0.8,
      clearcoat: 0.25,
      clearcoatRoughness: 0.22,
      clearcoatNormalTexture: {
        texture: 43 as never,
        sampler: 7 as never,
        coordinates: { transform: { scale: [6, 6] } },
      },
      sheenColor: [0.6, 0.76, 0.96],
      sheenRoughness: 0.45,
      triplanar: { space: 'world', scale: 0.25, sharpness: 3.5 },
    });
    expect(snowMat.values?.triplanarSpace).toBe(1);
    expect(snowMat.values?.clearcoatNormalTexture).toBeDefined();

    // Extended clearcoat/transmission/sheen textures also work with triplanar.
    expect(() =>
      Materials.standard({
        baseColor: [0.8, 0.9, 1, 1],
        clearcoatTexture: texRef,
        transmission: 0.5,
        transmissionTexture: texRef,
        triplanar: { space: 'world', scale: 0.2, sharpness: 3.0 },
      }),
    ).not.toThrow();

    // Bump and displacement maps still report explicit triplanar conflicts.
    expect(() =>
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        bumpTexture: texRef,
        triplanar: { space: 'world', scale: 0.2, sharpness: 3.0 },
      }),
    ).toThrow(MaterialAuthoringContractError);

    expect(() =>
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        displacementTexture: texRef,
        triplanar: { space: 'world', scale: 0.2, sharpness: 3.0 },
      }),
    ).toThrow(MaterialAuthoringContractError);
  });

  it('supports runtime inline surfaceWgsl on Materials.standard and multi-pass thin-translucent Materials.surface', () => {
    const slopeWgsl = /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  let snow = smoothstep(0.55, 0.82, input.vertexNormalWS.y);
  s.baseColor = mix(vec3<f32>(0.06, 0.08, 0.11), vec3<f32>(0.82, 0.88, 0.95), snow);
  s.roughness = mix(0.84, 0.52, snow);
  return s;
}
`;
    const terrainMat = Materials.standard({
      surfaceWgsl: slopeWgsl,
      planarReflection: true,
    });
    const modName = readCustomSurfaceModuleName(terrainMat, 0);
    expect(modName).toMatch(/^inline::surface_[0-9a-f]{16}$/);

    const stainedGlassMat = Materials.surface({
      shadingModel: 'thin-translucent',
      transmittanceColor: [0.92, 0.55, 0.22],
      surfaceCoverage: 1.0,
      roughness: 0.08,
      ior: 1.52,
      surfaceWgsl: /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  s.thinSheet = vec4<f32>(0.9, 0.4, 0.2, 1.0);
  return s;
}
`,
    });
    expect(stainedGlassMat.passes).toHaveLength(2);
    expect(readCustomSurfaceModuleName(stainedGlassMat, 0)).toMatch(/^inline::surface_/);
    expect(readCustomSurfaceModuleName(stainedGlassMat, 1)).toMatch(/^inline::surface_/);

    const sync = new KernelCustomSurfaceSync();
    expect(sync.hasCustomPass(terrainMat, 0)).toBe(true);
    expect(sync.hasCustomPass(stainedGlassMat, 0)).toBe(true);
    expect(sync.hasCustomPass(stainedGlassMat, 1)).toBe(true);
    expect(isBuiltinStandardRuntimeSurface(terrainMat)).toBe(true);
    expect(isBuiltinStandardRuntimeSurface(stainedGlassMat)).toBe(true);
    const cookedCustomMat = Materials.standard({
      surfaceModule: 'game::cooked_only_surface',
      planarReflection: true,
    });
    expect(isBuiltinStandardRuntimeSurface(cookedCustomMat)).toBe(false);
  });

  it('uses 13-tap prefiltered mip downsample for PlanarReflection captures and smooth roughness attenuation', () => {
    // 13-tap Jimenez weights sum to 1.0 (0.125 + 4*0.125 + 4*0.0625 + 4*0.03125 = 1.0).
    expect(PLANAR_MIP_DOWNSAMPLE_WGSL).toContain('0.125');
    expect(PLANAR_MIP_DOWNSAMPLE_WGSL).toContain('0.0625');
    expect(PLANAR_MIP_DOWNSAMPLE_WGSL).toContain('0.03125');
    expect(PLANAR_REFLECTION_WGSL).toContain(
      'let mippedFade = 1.0 - smoothstep(0.55, 0.92, roughness);',
    );

    const comps: ReflectionComponentTokens = {
      Camera: { name: 'Camera' },
      PlanarReflection: { name: 'PlanarReflection' },
      CubeCamera: { name: 'CubeCamera' },
      ReflectionProbe: { name: 'ReflectionProbe' },
      Transform: { name: 'Transform' },
      GlobalTransform: { name: 'GlobalTransform' },
      ClippingPlanes: { name: 'ClippingPlanes' },
    };
    let nextId = 10;
    const assets = {
      createTexture: () => ok(++nextId as never),
      destroyTexture: () => ok(undefined),
      createBuffer: () => ok(++nextId as never),
      destroyBuffer: () => ok(undefined),
      writeBuffer: () => ok(undefined),
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;

    const prefilterRequests: unknown[] = [];
    const featureHandle: PlanarReflectionKernelFeatureHandle = {
      feature: { name: 'kernel.planar-reflection' } as never,
      featureName: 'kernel.planar-reflection',
      setReflection: () => {},
      setInlineBinding: () => {},
      isInlineBindingActive: () => true,
      dispose: () => {},
    };
    const host: KernelReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      inlinePlanarReflection: true,
      setScenePlanarReflection: () => {},
      enablePlanarReflection: () => ok(featureHandle),
      setFeatureEnabled: () => true,
      renderCaptureView: (input) => {
        if (input.postPrefilterMipGens) prefilterRequests.push(...input.postPrefilterMipGens);
        return ok(undefined);
      },
    };

    const view = kernelMat4LookAt([0, 2, 6], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const proj = kernelMat4Perspective(Math.PI / 3, 16 / 9, 0.1, 100, new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
    const camera: KernelStandardCameraInput = {
      view,
      proj,
      viewProj,
      position: [0, 2, 6],
      near: 0.1,
      far: 100,
      clearColor: [0, 0, 0, 1],
      exposure: 1,
      tonemap: 'none',
    };

    const fakeWorld = {
      query: (spec: { read?: readonly unknown[] }) => {
        if (spec.read?.includes(comps.PlanarReflection)) {
          return {
            ok: true,
            value: {
              forEach(fn: (row: { readonly entity: number; get(c: unknown): unknown }) => void) {
                fn({
                  entity: 1,
                  get: (c) => {
                    if (c === comps.Camera)
                      return { aspect: 16 / 9, fov: Math.PI / 3, near: 0.1, far: 100 };
                    if (c === comps.PlanarReflection) {
                      return {
                        target: 0,
                        normal: [0, 1, 0],
                        distance: 0,
                        clipBias: 0.004,
                        distortion: 0.15,
                        distanceFadeStartM: 0.2,
                        distanceFadeEndM: 0.6,
                        angleFadeStartDegrees: 20,
                        angleFadeEndDegrees: 45,
                        captureCullMask: 0xffffffff,
                        captureExtraFovDegrees: 0,
                        resolutionScale: 0.5,
                        generateMipmaps: true,
                        updateIntervalFrames: 1,
                        requestVersion: 0,
                      };
                    }
                    if (c === comps.Transform)
                      return { pos: [0, 2, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1] };
                    return undefined;
                  },
                });
              },
            },
          };
        }
        return { ok: true, value: { forEach() {} } };
      },
      get: () => undefined,
      isAlive: () => true,
    };

    const sync = new EcsReflectionSync();
    const ctx: KernelReflectionSyncContext = {
      frameNumber: 1,
      width: 256,
      height: 144,
      camera,
      activeCameraEntity: 1,
      viewEntity: 1,
      lights: [],
      envBinding: {},
      comps,
    };
    sync.sync(fakeWorld, assets, host, ctx);
    expect(prefilterRequests).toHaveLength(1);
    expect((prefilterRequests[0] as { mipLevelCount: number }).mipLevelCount).toBeGreaterThan(1);
    sync.dispose(assets);
  });
});
