import { expect, it } from 'vitest';
import { APPROXIMATE_DIRECT_DFG_WGSL } from '../embedded-wgsl.js';
import { buildKernel4BglPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import {
  FORWARD_PASS_ALLOWS_SSR_WGSL,
  FORWARD_PASS_FILTER_WGSL,
  FORWARD_PASS_LIGHTING_WGSL,
  FORWARD_PASS_SKIP_CAPTURES_WGSL,
  forwardPassVariant,
} from '../kernel/forward-pass-variant.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP, UNIFORM_UNOCCLUDED_IBL } from '../kernel/shared-pbr-wgsl.js';
import { evaluateF32 } from './evaluate-f32.js';

it('decodes all Forward lighting, shadow and reflection keys on the GPU', async () => {
  const decoded = await evaluateF32(
    64,
    `
@group(0) @binding(0) var<storage, read_write> result: array<f32>;
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id: vec3<u32>) {
  let fx_pass_variant = id.x;
  let lighting = ${FORWARD_PASS_LIGHTING_WGSL} & 56u;
  let filter_code = ${FORWARD_PASS_FILTER_WGSL};
  let trace = select(0u, 1u, ${FORWARD_PASS_ALLOWS_SSR_WGSL});
  let skip_captures = select(0u, 1u, ${FORWARD_PASS_SKIP_CAPTURES_WGSL});
  result[id.x] = f32(256u * skip_captures + 128u * trace + 2u * lighting + filter_code);
}`,
  );
  for (const lighting of [0, 8, 16, 32]) {
    for (let filter = 0; filter <= 8; filter++) {
      const key = forwardPassVariant(filter, lighting);
      expect(decoded[key]).toBe(128 + 2 * lighting + filter);
      if (filter === 8) {
        expect(decoded[forwardPassVariant(filter, lighting, true)]).toBe(2 * lighting + filter);
        expect(decoded[forwardPassVariant(filter, lighting, true, true)]).toBe(
          256 + 2 * lighting + filter,
        );
        expect(forwardPassVariant(filter, lighting, false, true)).toBe(key);
      }
    }
  }
});

it('blends the local probe once with or without a sky cube and additive hemisphere', async () => {
  const source = buildKernel4BglPbrWgsl({ noDiscard: true, standardPbrOnly: true, textureMask: 0 });
  const helper = source.match(/fn sky_diffuse_input[^{}]+\{[^{}]+\}/)?.[0];
  if (!helper) throw new Error('Missing production sky blend');
  const values = await evaluateF32(
    12,
    `
${helper}
@group(0) @binding(0) var<storage, read_write> result: array<f32>;
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id:vec3<u32>) {
  let weight = f32(id.x % 3u) * 0.5;
  let has_env = (id.x / 3u) % 2u != 0u;
  let hemi = vec3<f32>(select(0.0, 2.0, id.x >= 6u));
  let probe = vec3<f32>(7.0);
  let residual = sky_diffuse_input(hemi, probe, weight, has_env);
  let env = select(vec3<f32>(0.0), mix(vec3<f32>(3.0), probe, weight), has_env);
  result[id.x] = (env + residual).r;
}`,
  );
  expect(values).toEqual([0, 3.5, 7, 3, 5, 7, 2, 4.5, 7, 5, 6, 7]);
});

it('matches direct energy to the full split sum including grazing and smooth endpoints', async () => {
  const errors = await evaluateF32(
    33 * 33,
    `
${APPROXIMATE_DIRECT_DFG_WGSL}
@group(0) @binding(0) var<storage, read_write> result: array<f32>;
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id: vec3<u32>) {
  let r = f32(id.x % 33u) / 32.0;
  let v = f32(id.x / 33u) / 32.0;
  let dfg = approximateDirectDfg(r, v);
  let energy = directDfgTerms(r, v).energy;
  result[id.x] = abs(energy - (dfg.x + dfg.y));
}`,
  );
  expect(Math.max(...errors)).toBeLessThanOrEqual(1.2e-7);
});

it('preserves diffuse and specular energy at unit visibility across view angle, roughness and metalness', async () => {
  const shade = (code: string, ao: number) =>
    evaluateF32(
      17 * 17 * 3 * 6,
      `
${code}
@group(0) @binding(0) var<storage, read_write> result: array<f32>;
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x / 6u;
  let r = f32(i % 17u) / 16.0;
  let v = max(0.0001, f32((i / 17u) % 17u) / 16.0);
  let m = f32(i / 289u) * 0.5;
  let base = vec3f(0.0, 0.43, 1.0);
  let light = eval_ibl_multiscatter_dfg(base, base, vec3f(0.04), 1.0, r, m, v, ${ao.toFixed(2)},
    vec3f(2.1, 0.1, 0.9), vec3f(0.9, 0.23, 0.0), vec3f(0.7), approximateDirectDfg(r, v));
  result[id.x] = select(light.diffuse, light.specular, id.x % 6u >= 3u)[id.x % 3u];
}`,
    );
  const regular = await shade(KERNEL_WGSL_IBL_ENERGY_COMP, 1);
  expect(await shade(UNIFORM_UNOCCLUDED_IBL, 1)).toEqual(regular);
  expect(await shade(KERNEL_WGSL_IBL_ENERGY_COMP, 0.25)).not.toEqual(regular);
});
