import { describe, expect, it } from 'vitest';
import { ATMOSPHERE_CUBEMAP_WGSL } from '../atmosphere-source.js';
import { buildKernelDeferredLightingWgsl } from '../kernel/index.js';
import { createAtmosphereSkyKernelFeature } from '../kernel-frame/features/atmosphere-sky-feature.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
} from '../kernel-frame/kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  ShaderProgramId,
  TextureId,
} from '../kernel-frame/kernel-primitives.js';
import { ok } from '../kernel-frame/kernel-primitives.js';
import { buildStandardMaterial4BglWgsl } from '../kernel-frame/standard-material-shader.js';
import type { KernelStandardPipelineFrame } from '../kernel-frame/types.js';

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

describe('Two-Sided Foliage & glTF diffuse-transmission shader contracts', () => {
  it('preserves 100% front DiffuseColor, wrapped foliage backscatter (a=0.6), and backlit Sky SH on two-sided-foliage', () => {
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
        'COMPACT_TWO_SIDED_FOLIAGE | COMPACT_TWO_SIDED_FOLIAGE_WRAP_BIT',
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

  it('decodes two-sided foliage vs glTF diffuse transmission and evaluates backlit Sky SH in deferred lighting', () => {
    const defWgsl = buildKernelDeferredLightingWgsl();
    expect(defWgsl).toContain('COMPACT_TWO_SIDED_FOLIAGE_WRAP_BIT');
    expect(defWgsl).toContain('STANDARD_GBUFFER_TWO_SIDED_FOLIAGE_BIT');
    expect(defWgsl).toContain(
      'let front_diff_base = select(base * (1.0 - diffuse_trans.a), base, is_two_sided_foliage);',
    );
    expect(defWgsl).toContain('return wrap * d_ggx(saturate(-vdotl), 0.6);');
    expect(defWgsl).toContain('let _back_n_rot = -n_rot;');
    expect(defWgsl).toContain('direct_trans = direct_trans + trans_albedo * back_irr * ao;');
  });

  it('preserves authored/bent vertex normals across backfaces when twoSidedNormalFlip is false', () => {
    const flipped = buildStandardMaterial4BglWgsl({
      shadingModel: 'two-sided-foliage',
      diffuseTransmission: 0.55,
      pass: 'forward',
    }).wgsl;
    expect(flipped).toContain('let eff_front = is_front != ((raw_mat_flags & 4096u) != 0u);');

    for (const pass of ['forward', 'deferred-gbuffer-full', 'deferred-gbuffer-compact'] as const) {
      const preserved = buildStandardMaterial4BglWgsl({
        shadingModel: 'two-sided-foliage',
        diffuseTransmission: 0.55,
        twoSidedNormalFlip: false,
        pass,
      }).wgsl;
      expect(preserved).toContain('let eff_front = true;');
      expect(preserved).not.toContain('let eff_front = is_front');
    }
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
      let cloudSignature = 'cloud-sig-v1';
      atmo.setCloudSkyCaptureSource?.({
        getSignature: () => cloudSignature,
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
        createTexture: () => ok(nextHandle++ as unknown as KernelGraphTextureHandle),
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
      const previous = frame2?.binding?.skySh;
      expect(atmo.syncIbl?.(true, 'atmo-sig-2').binding?.skySh).toBeUndefined();
      atmo.iblFeature?.onFrameSubmitted?.();
      // Returning to an already verified static sky must restore its SH on this frame.
      expect(atmo.syncIbl?.(true, 'atmo-sig-1').binding?.skySh).toBe(previous);
      // A changed cloud on the first frame of B cannot borrow A's irradiance.
      cloudSignature = 'cloud-sig-v2';
      expect(atmo.syncIbl?.(true, 'atmo-sig-1').binding?.skySh).toBeUndefined();
      expect(whenFinal?.({} as KernelStandardPipelineFrame)).toBe(true);
      atmo.iblFeature?.onFrameSubmitted?.();
      cloudSignature = 'cloud-sig-v1';
      expect(atmo.syncIbl?.(true, 'atmo-sig-1').binding?.skySh).toBe(previous);
      expect(whenFinal?.({} as KernelStandardPipelineFrame)).toBe(true);
      atmo.iblFeature?.onFrameSubmitted?.();
      expect(atmo.syncIbl?.(true, 'atmo-sig-1').binding?.skySh).toBe(previous);
      expect(whenFinal?.({} as KernelStandardPipelineFrame)).toBe(false);
      const original = {
        position: [0, 0, 0] as const,
        lowerHemisphereColor: undefined,
        cloudResolutionDivider: 2,
        realTimeCapture: false,
        timeSlice: false,
      };
      // The component defaults to time slicing, while an absent light uses
      // the fallback settings. This toggle never changes a static cube.
      const staticSky = { ...original, timeSlice: true };
      expect(atmo.syncIbl?.(true, 'atmo-sig-1', true, staticSky).binding?.skySh).toBe(previous);
      expect(whenFinal?.({} as KernelStandardPipelineFrame)).toBe(false);
      expect(atmo.syncIbl?.(false, 'atmo-sig-1').binding).toBeUndefined();
      expect(atmo.syncIbl?.(true, 'atmo-sig-1', true, staticSky).binding?.skySh).toBe(previous);
      expect(whenFinal?.({} as KernelStandardPipelineFrame)).toBe(false);
      for (const changed of [
        { ...original, position: [10, 3, 0] as const },
        { ...original, lowerHemisphereColor: [0.1, 0.2, 0.3] as const },
        { ...original, cloudResolutionDivider: 4 },
      ]) {
        expect(atmo.syncIbl?.(true, 'atmo-sig-1', true, changed).binding?.skySh).toBeUndefined();
        atmo.iblFeature?.onFrameSubmitted?.();
        expect(atmo.syncIbl?.(true, 'atmo-sig-1', true, original).binding?.skySh).toBe(previous);
      }
    } finally {
      atmo.dispose();
    }
  });

  it.each([
    true,
    false,
  ])('separates lower-hemisphere and cloud pass labels on compute=%s', (supportsCompute) => {
    const atmo = createAtmosphereSkyKernelFeature(makeStubAssets(), { supportsCompute }).unwrap();
    let next = 1;
    const names: string[] = [];
    const register = (name: string) => {
      names.push(name);
      return ok(undefined);
    };
    const builder = {
      createTexture: () => ok(next++),
      importTexture: () => ok(next++),
      importBuffer: () => ok(next++),
      addRasterPass: register,
      addComputePass: register,
      addMipGenPass: register,
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    const install = () => {
      names.length = 0;
      atmo.syncIbl?.(true, 'sky', false, {
        realTimeCapture: false,
        timeSlice: false,
        cloudResolutionDivider: 2,
        position: [0, 0, 0],
        lowerHemisphereColor: [0, 0, 0],
      });
      atmo.iblFeature?.install(builder, { extras: {} } as KernelPipelineTargets).unwrap();
    };
    try {
      install();
      expect(names.filter((name) => name.includes('.ibl-cloud-'))).toEqual([]);
      for (let face = 0; face < 6; face++) {
        expect(names).toContain(`kernel.atmosphere-sky.ibl-lower-hemisphere-${face}`);
      }
      atmo.setCloudSkyCaptureSource?.({
        getSignature: () => 'medium',
        prepare: () => ({ shader: 1 as ShaderProgramId, bindings: 1 as BindingSetId }),
      });
      install();
      expect(names.some((name) => name.includes('.ibl-lower-hemisphere-'))).toBe(false);
      for (let face = 0; face < 6; face++) {
        expect(names).toContain(`kernel.atmosphere-sky.ibl-cloud-compose-${face}`);
      }
      expect(names.includes('kernel.atmosphere-sky.ibl-cloud-lut-aerial-360')).toBe(
        supportsCompute,
      );
      expect(names).not.toContain('kernel.atmosphere-sky.ibl-lut-aerial-360');
    } finally {
      atmo.dispose();
    }
  });

  it('renders a low-resolution cloud layer, swaps only completed captures and retries skipped submissions', () => {
    const assets = makeStubAssets();
    const atmo = createAtmosphereSkyKernelFeature(assets, { supportsCompute: true }).unwrap();
    atmo.setCloudSkyCaptureSource?.({
      getSignature: () => 'medium',
      prepare: () => ({ shader: 1 as ShaderProgramId, bindings: 1 as BindingSetId }),
    });
    const capture = {
      realTimeCapture: true,
      timeSlice: true,
      cloudResolutionDivider: 4,
      position: [0, 1.5, 0] as const,
      lowerHemisphereColor: undefined,
    };
    const sync = () => atmo.syncIbl?.(true, 'day', false, capture).binding;
    const initial = sync();
    expect(initial?.inverseExposure).toBe(256);
    const scheduled = new Map<string, () => boolean>();
    const low: number[] = [];
    let id = 1;
    const register = (name: string, pass: { when?: () => boolean }) => {
      if (pass.when && !name.includes('.ibl-lut-')) scheduled.set(name, pass.when);
      return ok(undefined);
    };
    const graph = {
      createTexture: (name: string, desc: { width: number }) => {
        if (name.includes('ibl-cloud-low')) low.push(desc.width);
        return ok(++id);
      },
      importTexture: () => ok(++id),
      importBuffer: () => ok(++id),
      addRasterPass: register,
      addComputePass: register,
      addMipGenPass: (name: string, _texture: unknown, when: () => boolean) =>
        register(name, { when }),
    } as unknown as KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
    try {
      atmo.iblFeature?.install(graph, { extras: {} } as KernelPipelineTargets).unwrap();
      expect(low).toEqual([32, 32, 32, 32, 32, 32]);
      const count = (prefix: string) =>
        [...scheduled].filter(([name, when]) => name.includes(prefix) && when()).length;
      expect(count('ibl-face-')).toBe(6);
      expect(count('ibl-cloud-face-')).toBe(6);
      expect(count('ibl-cloud-compose-')).toBe(6);
      expect(count('ibl-cloud-lut-aerial-360')).toBe(1);
      expect(count('ibl-pmrem-')).toBe(48);
      expect(count('ibl-sh-')).toBe(2);
      atmo.iblFeature?.onFrameSubmitted?.();
      for (let step = 0; step < 16; step++) {
        expect(sync()?.textureId).toBe(initial?.textureId);
        const draws = () => [
          count('ibl-face-'),
          count('ibl-cloud-face-'),
          count('ibl-cloud-compose-'),
          count('ibl-cloud-lut-aerial-360'),
          count('ibl-mipgen'),
          count('ibl-pmrem-'),
          count('ibl-sh-'),
        ];
        const expected = [
          step < 3 ? 2 : 0,
          step >= 3 && step < 6 ? 2 : 0,
          step >= 3 && step < 6 ? 2 : 0,
          step >= 3 && step < 6 ? 1 : 0,
          step === 6 ? 1 : 0,
          [0, 0, 0, 0, 0, 0, 0, 2, 2, 2, 6, 6, 6, 12, 12, 0][step],
          step === 15 ? 2 : 0,
        ];
        expect(draws()).toEqual(expected);
        atmo.iblFeature?.onFrameDiscarded?.();
        expect(sync()?.textureId).toBe(initial?.textureId);
        expect(draws()).toEqual(expected);
        atmo.iblFeature?.onFrameSubmitted?.();
      }
      expect(sync()?.textureId).not.toBe(initial?.textureId);
      expect(count('ibl-face-')).toBe(2);
      expect(ATMOSPHERE_CUBEMAP_WGSL).toContain('fn atmosphere_cubemap_compose');
    } finally {
      atmo.dispose();
    }
  });
});
