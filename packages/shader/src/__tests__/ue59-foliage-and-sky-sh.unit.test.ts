import { describe, expect, it } from 'vitest';
import { buildKernelDeferredLightingWgsl } from '../kernel/index.js';
import { createAtmosphereSkyKernelFeature } from '../kernel-srp/features/atmosphere-sky-feature.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-srp/kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  ShaderProgramId,
  TextureId,
} from '../kernel-srp/kernel-primitives.js';
import { ok } from '../kernel-srp/kernel-primitives.js';
import { buildStandardMaterial4BglWgsl } from '../kernel-srp/standard-material-shader.js';
import type { KernelStandardPipelineFrame } from '../kernel-srp/types.js';

function makeStubAssets(readback?: {
  readonly beginReadBuffer: (id: BufferId, size: number) => number | undefined;
  readonly pollReadBuffer: (ticket: number) => Uint8Array | undefined;
}): KernelAssetApi & Partial<KernelOwnedAssetApi> {
  let nextTex = 10;
  let nextBuf = 100;
  let nextProg = 1000;
  return {
    createTexture: () => ok(nextTex++ as TextureId),
    destroyTexture: () => {},
    createBuffer: () => ok(nextBuf++ as BufferId),
    destroyBuffer: () => {},
    registerShaderProgram: () => ok(nextProg++ as ShaderProgramId),
    destroyShaderProgram: () => {},
    ...(readback ?? {}),
  } as unknown as KernelAssetApi & Partial<KernelOwnedAssetApi>;
}

describe('UE 5.9 Two-Sided Foliage & glTF diffuse-transmission shader contracts', () => {
  it('preserves 100% front DiffuseColor, UE 5.9 TwoSidedBxDF (a=0.6), and backlit Sky SH on two-sided-foliage', () => {
    for (const opts of [
      { shadingModel: 'two-sided-foliage' as const, diffuseTransmission: 0.55 },
      { shadingModel: 'default-lit' as const, twoSidedFoliage: true, diffuseTransmission: 0.55 },
    ]) {
      const fwd = buildStandardMaterial4BglWgsl({ ...opts, pass: 'forward' }).wgsl;
      expect(fwd).toContain('let base_diff = base * (1.0 - transmission_factor);');
      expect(fwd).not.toContain('base * (1.0 - transmission_factor) * (1.0 - diff_trans_factor)');
      expect(fwd).toContain('d_ggx(saturate(-dot(v, l)), 0.6)');
      expect(fwd).toContain('forward_sky_irradiance(_back_n_rot, u_view.env_sky_sh)');
      expect(fwd).toContain(
        'select(geom_n, -geom_n, diff_trans_factor > 0.0 && dot(geom_n, l) < 0.0)',
      );

      const gbufFull = buildStandardMaterial4BglWgsl({
        ...opts,
        pass: 'deferred-gbuffer-full',
      }).wgsl;
      expect(gbufFull).toContain('STANDARD_GBUFFER_TWO_SIDED_FOLIAGE_BIT');

      const gbufCompact = buildStandardMaterial4BglWgsl({
        ...opts,
        pass: 'deferred-gbuffer-compact',
      }).wgsl;
      expect(gbufCompact).toContain(
        'COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_UE5_BIT',
      );
    }
  });

  it('retains glTF KHR_materials_diffuse_transmission energy conservation and Lambert BTDF when not two-sided-foliage', () => {
    const fwd = buildStandardMaterial4BglWgsl({
      shadingModel: 'default-lit',
      diffuseTransmission: 0.55,
      pass: 'forward',
    }).wgsl;
    expect(fwd).toContain(
      'let base_diff = base * (1.0 - transmission_factor) * (1.0 - diff_trans_factor);',
    );
    expect(fwd).toContain('let _fol_t = max(-_signed_nl, 0.0) * (1.0 / PI);');
    expect(fwd).toContain('forward_sky_irradiance(_back_n_rot, u_view.env_sky_sh)');

    const gbufFull = buildStandardMaterial4BglWgsl({
      shadingModel: 'default-lit',
      diffuseTransmission: 0.55,
      pass: 'deferred-gbuffer-full',
    }).wgsl;
    expect(gbufFull).toContain(
      'out.normal_packed = vec2<u32>(_g_out.normal_roughness.x, _g_out.normal_roughness.y | (0u));',
    );

    const gbufCompact = buildStandardMaterial4BglWgsl({
      shadingModel: 'default-lit',
      diffuseTransmission: 0.55,
      pass: 'deferred-gbuffer-compact',
    }).wgsl;
    expect(gbufCompact).toContain(
      'let _c_model = select(COMPACT_DEFAULT_LIT, COMPACT_TWO_SIDED_FOLIAGE, diff_trans_factor > 0.0);',
    );
  });

  it('decodes UE 5.9 foliage vs glTF diffuse transmission and evaluates backlit Sky SH in deferred lighting', () => {
    const defWgsl = buildKernelDeferredLightingWgsl();
    expect(defWgsl).toContain('COMPACT_TWO_SIDED_FOLIAGE_UE5_BIT');
    expect(defWgsl).toContain('STANDARD_GBUFFER_TWO_SIDED_FOLIAGE_BIT');
    expect(defWgsl).toContain(
      'let front_diff_base = select(base * (1.0 - diffuse_trans.a), base, is_ue5_foliage);',
    );
    expect(defWgsl).toContain('return wrap * d_ggx(saturate(-vdotl), 0.6);');
    expect(defWgsl).toContain('let _back_n_rot = -n_rot;');
    expect(defWgsl).toContain('direct_trans = direct_trans + trans_albedo * back_irr * ao;');
  });
});

describe('Atmosphere + Skylight IBL SH & GGX PMREM pipeline', () => {
  it('installs GGX PMREM + cosine irradiance mips (m0..m7) and delivers Sky SH even with cloud capture active', () => {
    let ticketCounter = 0;
    let readyBytes: Uint8Array | undefined;
    const assets = makeStubAssets({
      beginReadBuffer: (_id, size) => {
        expect(size).toBe(112);
        return ++ticketCounter;
      },
      pollReadBuffer: () => readyBytes,
    });
    const atmo = createAtmosphereSkyKernelFeature(assets, { supportsCompute: true }).unwrap();
    try {
      atmo.setCloudSkyCaptureSource?.({
        getSignature: () => 'cloud-sig-v1',
        prepare: () => ({ shader: 1 as ShaderProgramId, bindings: 1 as BindingSetId }),
      });

      const first = atmo.syncIbl?.(true, 'atmo-sig-1');
      expect(first?.binding?.mipCount).toBe(8);
      expect(first?.needsEnable).toBe(true);
      expect(first?.binding?.skySh).toBeUndefined();

      const passNames: string[] = [];
      let whenFinal: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
      let nextHandle = 1;
      const builder = {
        importTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
        importBuffer: () => ok(nextHandle++ as never),
        addRasterPass: (
          name: string,
          desc: { readonly when?: (frame: KernelStandardPipelineFrame) => boolean },
        ) => {
          passNames.push(name);
          if (name === 'kernel.atmosphere-sky.ibl-pmrem-m7-f5') whenFinal = desc.when;
          return ok(undefined);
        },
        addComputePass: (name: string) => {
          passNames.push(name);
          return ok(undefined);
        },
        addMipGenPass: (name: string) => {
          passNames.push(name);
          return ok(undefined);
        },
      } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
      const targets = { extras: {} } as unknown as KernelPipelineTargets;
      atmo.iblFeature?.install(builder, targets).unwrap();

      const mipGenIdx = passNames.indexOf('kernel.atmosphere-sky.ibl-mipgen');
      const pmremStartIdx = passNames.indexOf('kernel.atmosphere-sky.ibl-pmrem-m0-f0');
      const pmremEndIdx = passNames.indexOf('kernel.atmosphere-sky.ibl-pmrem-m7-f5');
      expect(mipGenIdx).toBeGreaterThan(-1);
      expect(pmremStartIdx).toBeGreaterThan(mipGenIdx);
      expect(pmremEndIdx).toBe(pmremStartIdx + 8 * 6 - 1);

      // Simulate Frame 0 GPU execution + submission commit.
      expect(whenFinal?.({} as KernelStandardPipelineFrame)).toBe(true);
      atmo.iblFeature?.onFrameSubmitted?.();

      // Frame 1: syncIbl matches composedSig (atmo + cloud) and begins async SH readback.
      const frame1 = atmo.syncIbl?.(true, 'atmo-sig-1');
      expect(frame1?.binding?.skySh).toBeUndefined();
      expect(ticketCounter).toBe(1);

      // Frame 2: pollReadBuffer completes and returns L2 Sky SH coefficients.
      const shData = new Float32Array(28);
      shData[3] = 0.42;
      shData[7] = 0.58;
      shData[11] = 0.91;
      readyBytes = new Uint8Array(shData.buffer);
      const frame2 = atmo.syncIbl?.(true, 'atmo-sig-1');
      expect(frame2?.binding?.skySh).toBeDefined();
      expect(frame2?.binding?.skySh?.[3]).toBeCloseTo(0.42, 5);
      expect(frame2?.binding?.skySh?.[7]).toBeCloseTo(0.58, 5);
      expect(frame2?.binding?.skySh?.[11]).toBeCloseTo(0.91, 5);
    } finally {
      atmo.dispose();
    }
  });

  it('preserves full RGB OuterSpaceIlluminance and UE 5.9 sunlit lower-hemisphere ground bounce in SkyLight capture', () => {
    const assets = makeStubAssets();
    const atmo = createAtmosphereSkyKernelFeature(assets, {
      supportsCompute: true,
      groundColor: [0.25, 0.04, 0.01],
    }).unwrap();
    try {
      atmo.syncIbl?.(true, 'golden-hour-sig');
      let face0Prepare:
        | ((frame: KernelStandardPipelineFrame, res: Record<string, unknown>) => void)
        | undefined;
      let nextHandle = 1;
      const builder = {
        importTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
        importBuffer: () => ok(nextHandle++ as never),
        addRasterPass: (
          name: string,
          desc: {
            readonly prepare?: (
              frame: KernelStandardPipelineFrame,
              res: Record<string, unknown>,
            ) => void;
          },
        ) => {
          if (name === 'kernel.atmosphere-sky.ibl-face-0') face0Prepare = desc.prepare;
          return ok(undefined);
        },
        addComputePass: () => ok(undefined),
        addMipGenPass: () => ok(undefined),
      } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
      atmo.iblFeature
        ?.install(builder, { extras: {} } as unknown as KernelPipelineTargets)
        .unwrap();
      expect(face0Prepare).toBeDefined();

      let capturedUbo: Float32Array | undefined;
      const stubRes = {
        writeUniform: (bytes: Uint8Array) => {
          capturedUbo = new Float32Array(
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          );
          return { offset: 0, length: bytes.byteLength };
        },
        beginBindingSet: () => ({
          bindUniformSlice: () => {},
          bindSampler: () => {},
          finish: () => 1,
        }),
        bindTexture: () => {},
      };

      const makeFrame = (
        sunDir: readonly [number, number, number],
        overrides?: Partial<KernelStandardPipelineFrame>,
      ) =>
        ({
          width: 1280,
          height: 720,
          camera: {
            position: [0, 5, 0],
            viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
            near: 0.1,
            far: 1000,
          },
          lights: [
            {
              kind: 'directional',
              direction: sunDir,
              color: [1.43, 0.92, 0.52],
              intensity: 9.2,
            },
          ],
          envCubeTint: [0.314, 0.456, 1.0],
          envCubeGroundColor: [0.392, 0.054, 0.011],
          postSampler: 1,
          ...overrides,
        }) as unknown as KernelStandardPipelineFrame;

      // Golden-hour sun (~21.7° elevation, direction from light toward scene has y = -0.37):
      face0Prepare?.(makeFrame([0.58, -0.37, 0.725]), stubRes);
      expect(capturedUbo).toBeDefined();
      // Full RGB OuterSpaceIlluminance * tint (NOT scalar luminance * tint):
      expect(capturedUbo?.[20]).toBeCloseTo(1.43 * 9.2 * 0.314, 2);
      expect(capturedUbo?.[21]).toBeCloseTo(0.92 * 9.2 * 0.456, 2);
      expect(capturedUbo?.[22]).toBeCloseTo(0.52 * 9.2 * 1.0, 2);
      // Warm sunlit terracotta lower-hemisphere bounce in view.groundSolar (uniformly tinted & dimmer than sky):
      expect(capturedUbo?.[347]).toBe(1);
      expect(capturedUbo?.[344]).toBeGreaterThan(0.005);
      expect(capturedUbo?.[344]).toBeLessThan(0.03);
      expect(
        (capturedUbo?.[344] ?? 0) / Math.max(capturedUbo?.[346] ?? 1e-6, 1e-6),
      ).toBeGreaterThan(10);
      // Skylight.groundColor overrides atmosphere ground albedo for capture only:
      expect(capturedUbo?.[292 + 16]).toBeCloseTo(0.392, 3);

      // Night sun below horizon (direction toward scene y = +0.3 -> sun elevation < 0):
      face0Prepare?.(makeFrame([0, 0.3, 0.95]), stubRes);
      expect(capturedUbo?.[347]).toBe(0);
      expect(capturedUbo?.[344]).toBe(0);
    } finally {
      atmo.dispose();
    }
  });
});
