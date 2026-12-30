import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse, validate } from '../../../shader-compiler/src/naga/index';
import { PHYSICAL_IRIDESCENCE_WGSL } from '../feature-physical-iridescence.js';
import { STANDARD_TRANSMISSION_WGSL } from '../feature-physical-transmission.js';
import { buildKernel4BglPbrWgsl, buildKernelUniformPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import { buildKernelDeferredLightingWgsl } from '../kernel/deferred-lighting-wgsl.js';
import { buildKernel4BglPbrOitWgsl, buildKernelUniformPbrOitWgsl } from '../kernel/oit-pbr-wgsl.js';
import { buildStandardMaterial4BglWgsl } from '../kernel-frame/standard-material-shader.js';
import {
  registerPhysicalMaterialWgsl,
  resetPhysicalMaterialWgsl,
} from '../physical-material-registry.js';

const readAsset = (relPath: string) => readFileSync(new URL(relPath, import.meta.url), 'utf8');

async function expectNagaValid(wgsl: string): Promise<void> {
  const parsed = (await parse(wgsl)).unwrap();
  const validated = (await validate(parsed)).unwrap();
  validated.free();
}

describe('Optical PBR parity: single-Fresnel iridescence, envCubeTint, PMREM mip bias & interior-linear transmission', () => {
  it('eliminates Double-Fresnel in iridescence and validates forward, fss, deferred, uniform, and 4BGL WGSL via Naga', async () => {
    registerPhysicalMaterialWgsl({
      iridescence: PHYSICAL_IRIDESCENCE_WGSL,
      transmission: STANDARD_TRANSMISSION_WGSL,
    });
    try {
      const iridSrc = readAsset('../material/physical/iridescence.wgsl');
      expect(iridSrc.indexOf('fn evaluateIridescenceFresnel(')).toBeLessThan(
        iridSrc.indexOf('fn schlickToF0('),
      );
      expect(iridSrc).toContain('fn schlickToF0(');
      expect(iridSrc).toContain('fn evaluateIridescenceIblF0(');
      expect(iridSrc).toContain('fn evaluateIridescenceDirectFresnel(');

      // Forward with iridescence: IBL uses evaluateIridescenceIblF0, direct uses evaluateIridescenceDirectFresnel.
      const fwdIrid = buildStandardMaterial4BglWgsl({
        pass: 'forward',
        iridescence: 1.0,
        transmission: 0.9,
      });
      expect(fwdIrid.wgsl).toContain('evaluateIridescenceIblF0(f0_dielectric, spec_f90');
      expect(fwdIrid.wgsl).toContain('evaluateIridescenceDirectFresnel(f0_dielectric, _f_d_vh');
      expect(fwdIrid.wgsl).toContain('f0_dielectric_ibl * _env_dfg.x');
      await expectNagaValid(fwdIrid.wgsl);

      // Forward without iridescence: keeps zero-overhead Schlick path inside @fragment.
      const fwdPlain = buildStandardMaterial4BglWgsl({ pass: 'forward' });
      const fwdPlainFs = fwdPlain.wgsl.slice(fwdPlain.wgsl.indexOf('@fragment'));
      expect(fwdPlainFs).not.toContain('evaluateIridescenceDirectFresnel(');
      expect(fwdPlainFs).not.toContain('evaluateIridescenceIblF0(');
      await expectNagaValid(fwdPlain.wgsl);

      // Forward screen shadow & Deferred GBuffer passes with iridescence.
      const fssIrid = buildStandardMaterial4BglWgsl({
        pass: 'forward-screen-shadow',
        iridescence: 0.8,
      });
      expect(fssIrid.wgsl).toContain('evaluateIridescenceDirectFresnel(');
      await expectNagaValid(fssIrid.wgsl);

      const gbufFull = buildStandardMaterial4BglWgsl({
        pass: 'deferred-gbuffer-full',
        iridescence: 0.8,
      });
      expect(gbufFull.wgsl).toContain('evaluateIridescenceIblF0(');
      await expectNagaValid(gbufFull.wgsl);

      const gbufCompact = buildStandardMaterial4BglWgsl({
        pass: 'deferred-gbuffer-compact',
        iridescence: 0.8,
      });
      expect(gbufCompact.wgsl).toContain('evaluateIridescenceIblF0(');
      await expectNagaValid(gbufCompact.wgsl);

      // Core 4BGL PBR, Uniform PBR (with iridescence), Deferred lighting, and OIT validate via Naga.
      const core4bgl = buildKernel4BglPbrWgsl({ standardPbrOnly: false });
      expect(core4bgl).toContain('evaluateIridescenceIblF0(');
      await expectNagaValid(core4bgl);

      const uniformIrid = buildKernelUniformPbrWgsl({ layerBits: 16 });
      expect(uniformIrid).toContain('evaluateIridescenceIblF0(');
      expect(uniformIrid).not.toContain('fb_irid_cos2');
      await expectNagaValid(uniformIrid);

      const deferredLighting = buildKernelDeferredLightingWgsl({
        pointShadow: true,
        compact: true,
      });
      expect(deferredLighting).toContain('u_view.surface_mip_bias.yzw');
      await expectNagaValid(deferredLighting);

      const oit4bgl = buildKernel4BglPbrOitWgsl({});
      expect(oit4bgl).toContain('u_view.surface_mip_bias.yzw');
      await expectNagaValid(oit4bgl);

      const oitUniform = buildKernelUniformPbrOitWgsl(false);
      await expectNagaValid(oitUniform);
    } finally {
      resetPhysicalMaterialWgsl();
    }
  });

  it('reads envCubeTint from surface_mip_bias.yzw across Forward, Deferred, Core, and OIT IBL paths', () => {
    const envLookup = readAsset(
      '../kernel/pipeline-assets/material/standard/env-lookup-planar-refl.wgsl',
    );
    expect(envLookup).toContain(
      'let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));',
    );

    const deferred = readAsset(
      '../kernel/pipeline-assets/lighting/deferred/point-shadow-binding.wgsl',
    );
    expect(deferred).toContain(
      'let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));',
    );

    const planarCore = readAsset('../kernel/pipeline-assets/core/planar-refl-world-pos.wgsl');
    expect(planarCore).toContain(
      'let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));',
    );

    const oitEval = readAsset('../kernel/pipeline-assets/material/oit/dynamic-gi-eval-fs-oit.wgsl');
    expect(oitEval).toContain(
      'let _env_tint = max(vec3<f32>(1.0) + u_view.surface_mip_bias.yzw, vec3<f32>(0.0));',
    );
  });

  it('removes the redundant +0.5 mip bias from env-cube-prefilter and keeps single trilinear backdrop sampling', () => {
    const prefilter = readAsset('../render-assets/ecs/gpu-texture/env-cube-prefilter.wgsl');
    expect(prefilter).toContain(
      'let lod = clamp(0.5 * log2(max(saSample / saTexel, 1.0)), 0.0, srcMaxMip);',
    );
    expect(prefilter).not.toContain('+ 0.5, 0.0, srcMaxMip');

    const stdLighting = readAsset('../standard-lighting.wgsl');
    expect(stdLighting).toContain('let margin = vec2<f32>(0.08);');
    expect(stdLighting).toContain(
      'return textureSampleLevel(backdrop, backdropSampler, uv, lod).rgb;',
    );
  });
});
