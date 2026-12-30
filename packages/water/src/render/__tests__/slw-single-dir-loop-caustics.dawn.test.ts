import { createShaderProgramCompiler } from '@forgeax/engine-shader-compiler';
import { describe, expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../content.js';
import { createWaterMaterialAsset } from '../../material-family.js';
import { compileSingleLayerWaterProgramSet } from '../slw-material-lowering.js';

function extractWgslFn(source: string, fnName: string): string {
  const start = source.indexOf(`fn ${fnName}(`);
  if (start < 0) {
    throw new Error(`Missing WGSL function ${fnName}`);
  }
  const openBrace = source.indexOf('{', start);
  let depth = 1;
  let cursor = openBrace + 1;
  while (cursor < source.length && depth > 0) {
    const ch = source[cursor];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    cursor += 1;
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced braces in WGSL function ${fnName}`);
  }
  return source.slice(start, cursor);
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

describe('Single-Layer Water single directional shadow loop and single-exit caustics', () => {
  it('evaluates directional shadow and solar transmittance once in fs_main with backlit support, 2-Band SH GI, and out-of-line BRDF call boundary', async () => {
    const mat = createWaterMaterialAsset({
      kind: 'ocean',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
    });
    const programsNoExtras = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
      forwardExtras: false,
    });

    expect(programs.forwardWgsl).toContain('fn kernel_dynamic_gi_translucency_gi_extent(');
    expect(programs.forwardWgsl).not.toContain('fn kernel_dynamic_gi_sample_tr_rc_clipmap(');
    expect(programs.forwardWgsl).not.toContain('fn slwForwardEnvBackgroundRadiance(');
    expect(programs.forwardWgsl).not.toContain('kernel_trace_inline_ssr');

    const compile = createShaderProgramCompiler();
    for (const [label, wgsl] of [
      ['forward', programs.forwardWgsl],
      ['forward-no-extras', programsNoExtras.forwardWgsl],
      ['deferred-full', programs.deferredFullWgsl],
      ['deferred-compact', programs.deferredCompactWgsl],
      ['deferred-full-temporal', programs.deferredFullTemporalWgsl],
      ['deferred-compact-temporal', programs.deferredCompactTemporalWgsl],
    ] as const) {
      expect(wgsl).not.toContain('slwEvalDirectionalVolumeLighting');
      expect(wgsl).not.toContain('fn slwForwardEnvBackgroundRadiance(');
      expect(wgsl).not.toContain('if (light.flags_meta.x != 0u) { _slw_vdir +=');
      expect(wgsl).not.toContain('kernel_trace_inline_ssr');
      expect(wgsl).toContain('const is_transparent = false;');
      expect(wgsl).toContain('const metallic = 0.0;');
      expect(wgsl).not.toContain('var clearcoat');
      expect(wgsl).not.toContain('var sheen');
      expect(wgsl).not.toContain('let transmission');
      expect(wgsl).not.toContain('var anisotropy');

      const resolveSkyIrr = extractWgslFn(wgsl, 'slwResolveSkyDiffuseIrradiance');
      expect(resolveSkyIrr).toContain('return baseHemiRaw;');

      const fsMain = extractWgslFn(wgsl, 'fs_main');
      const resolveIndirect = extractWgslFn(wgsl, 'shadingModelResolveIndirect');
      const onDirLight = extractWgslFn(wgsl, 'shadingModelOnDirectionalLight');
      const samplePlanar = extractWgslFn(wgsl, 'shadingModelSamplePlanarReflection');
      expect(resolveIndirect).toContain('mix(ctx.baseHemiRaw, dynamicGiTrGi.rgb, dynamicGiTrGi.a)');
      expect(resolveIndirect).toContain('slwResolveSkyDiffuseIrradiance(');
      expect(fsMain).not.toContain('u_view.ssr_params.x');
      expect(fsMain).not.toContain('_rp_base.a > 0.0 && metallic > 0.0');
      expect(countOccurrences(fsMain, 'eval_dir_shadow_unified(')).toBe(1);
      expect(countOccurrences(fsMain, 'kernel_eval_solar_transmittance(')).toBe(1);
      expect(fsMain).toContain('(u_view.subsurface_profile_meta.w & 64u) != 0u');
      expect(fsMain).not.toContain('&& dot(n, l) > 0.0');
      expect(fsMain).not.toContain('if (dot(n, l) <= 0.0)');
      expect(countOccurrences(fsMain, 'shadingModelOnDirectionalLight(&sm, l, radiance);')).toBe(1);
      expect(countOccurrences(onDirLight, '(*sm).vdir += slwEvaluateLightPhase(')).toBe(1);
      expect(countOccurrences(onDirLight, '(*sm).causticSunRad = radiance;')).toBe(1);
      const localLoopMarker = fsMain.indexOf('let kind = light.flags_meta.x;');
      const localLoopEnd = fsMain.indexOf('let base_diff =', localLoopMarker);
      expect(localLoopMarker).toBeGreaterThan(0);
      expect(localLoopEnd).toBeGreaterThan(localLoopMarker);
      const dirLoopRegion = fsMain.slice(0, localLoopMarker);
      const localLoopRegion = fsMain.slice(localLoopMarker, localLoopEnd);
      expect(dirLoopRegion).toContain('(u_view.subsurface_profile_meta.w & 64u) != 0u');
      expect(dirLoopRegion).toContain('shadingModelOnDirectionalLight(&sm, l, radiance);');
      expect(localLoopRegion).not.toContain('shadingModelOnDirectionalLight');
      expect(countOccurrences(fsMain, 'eval_pbr_brdf_standard(')).toBe(2);
      expect(fsMain).not.toContain('eval_physical_brdf(');
      expect(countOccurrences(fsMain, 'shadingModelSamplePlanarReflection(')).toBe(1);
      expect(countOccurrences(samplePlanar, 'samplePlanarReflection(')).toBe(1);
      expect(countOccurrences(resolveIndirect, 'kernel_sample_dynamic_gi_translucency_gi(')).toBe(
        1,
      );
      // Single flat discard before lighting prevents Apple Metal SIMD-group normal/specular corruption.
      expect(countOccurrences(fsMain, 'discard;')).toBe(1);

      const applyCaustics = extractWgslFn(wgsl, 'slwApplySeabedCaustics');
      const evalCaustics = extractWgslFn(wgsl, 'slwEvalSeabedCaustics');
      expect(countOccurrences(applyCaustics, 'return ')).toBe(1);
      expect(countOccurrences(evalCaustics, 'return ')).toBe(1);
      expect(applyCaustics).not.toContain('eval_dir_shadow_unified');
      expect(applyCaustics).not.toContain('kernel_eval_solar_transmittance');
      expect(applyCaustics).not.toContain('kernel_cloud_shadow');

      const compiled = await compile(wgsl, {
        id: `slw-single-dir-${label}`,
        renderEntries: { vertex: 'vs_main', fragment: 'fs_main' },
      });
      expect(compiled.ok, `${label} failed compilation`).toBe(true);
    }
  });

  it('executes single-exit slwApplySeabedCaustics and backlit volume phase cleanly on WebGPU GPU', async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) {
      throw new Error('WebGPU adapter required');
    }
    const device = await adapter.requestDevice();
    const mat = createWaterMaterialAsset({
      kind: 'river',
      textures: WATER_CONTENT_TEXTURE_BINDINGS,
    });
    const programs = compileSingleLayerWaterProgramSet({
      asset: mat,
      vertexMode: 'quadtree',
    });

    const helpers = [
      'const SLW_FOUR_PI: f32 = 12.566370614359172;',
      'const SLW_CAUSTIC_TWO_PI: f32 = 6.283185307;',
      'var<private> slwCausticsWaterLevelY: f32 = 0.0;',
      'var<private> slwCausticsFlowVelXZ: vec2<f32> = vec2<f32>(0.0);',
      'var<private> slwCausticsEffIntensity: f32 = 0.0;',
      'struct WaterSceneSample { color: vec3<f32>, rawDepth: f32, uv: vec2<f32> };',
      'struct SingleLayerWaterSurfaceData { scattering: vec3<f32>, absorption: vec3<f32>, colorScaleBehindWater: vec3<f32>, phaseG: f32 };',
      'struct MockView { inv_view_proj: mat4x4<f32>, view_proj: mat4x4<f32>, ssr_proj_meta: vec4<f32>, camera_pos_exposure: vec4<f32> };',
      '@group(0) @binding(0) var<uniform> u_view: MockView;',
      '@group(0) @binding(1) var<storage, read_write> out_buf: array<vec4<f32>>;',
      extractWgslFn(programs.forwardWgsl, 'waterConvertFromDeviceZ'),
      extractWgslFn(programs.forwardWgsl, 'slwSchlickPhase'),
      extractWgslFn(programs.forwardWgsl, 'slwWaterRefract'),
      extractWgslFn(programs.forwardWgsl, 'slwEvaluateLightPhase'),
      extractWgslFn(programs.forwardWgsl, 'slwLuminance'),
      extractWgslFn(programs.forwardWgsl, 'slwResetCausticsSurfaceContext'),
      extractWgslFn(programs.forwardWgsl, 'slwRecordCausticsSurfaceContext'),
      extractWgslFn(programs.forwardWgsl, 'slwCausticHash2'),
      extractWgslFn(programs.forwardWgsl, 'slwCausticVoronoiWeb'),
      extractWgslFn(programs.forwardWgsl, 'slwEvalSeabedCaustics'),
      extractWgslFn(programs.forwardWgsl, 'slwApplySeabedCaustics'),
    ].join('\n');

    const shaderCode = `${helpers}
@compute @workgroup_size(1)
fn main() {
  let surf = SingleLayerWaterSurfaceData(vec3<f32>(0.04, 0.12, 0.18), vec3<f32>(0.25, 0.08, 0.04), vec3<f32>(1.0), 0.35);
  let refrShallow = WaterSceneSample(vec3<f32>(0.55, 0.52, 0.45), 0.5, vec2<f32>(0.5, 0.5));
  let rect = vec4<f32>(0.0, 0.0, 1280.0, 720.0);
  let bdSize = vec2<f32>(1280.0, 720.0);
  let sunDir = normalize(vec3<f32>(0.35, 0.78, 0.52));
  let sunRad = vec3<f32>(4.2, 4.0, 3.6);
  let ambIrr = vec3<f32>(0.35, 0.45, 0.60);
  let eBrdf = vec3<f32>(0.02);
  let viewDir = normalize(vec3<f32>(0.0, 0.85, 0.52));

  // Case 0: Sunlit shallow seabed with river flow advection -> active finite caustics
  slwRecordCausticsSurfaceContext(0.0, vec2<f32>(0.6, -0.25), 1.0);
  let cActive = slwApplySeabedCaustics(
    surf, refrShallow, vec3<f32>(1.25, 0.0, -2.4), 0.85, rect, bdSize, ambIrr, eBrdf, viewDir,
    sunDir, sunRad, 1.333, 2.35, false, false,
  );

  // Case 1: Shadowed / zeroed primary directional radiance -> exact zero caustics
  let cShadowed = slwApplySeabedCaustics(
    surf, refrShallow, vec3<f32>(1.25, 0.0, -2.4), 0.85, rect, bdSize, ambIrr, eBrdf, viewDir,
    sunDir, vec3<f32>(0.0), 1.333, 2.35, false, false,
  );

  // Case 2: Far mesh / underwater camera gate -> exact zero caustics via single exit
  let cFar = slwApplySeabedCaustics(
    surf, refrShallow, vec3<f32>(1.25, 0.0, -2.4), 0.85, rect, bdSize, ambIrr, eBrdf, viewDir,
    sunDir, sunRad, 1.333, 2.35, false, true,
  );

  // Case 3: Backlit wave slope (dot(n, l) < 0) still produces positive underwater volume scattering and sun caustics capture
  let lowSunDir = normalize(vec3<f32>(0.85, 0.25, 0.46));
  let steepBackNormal = normalize(vec3<f32>(-0.75, 0.52, -0.41));
  let rray = slwWaterRefract(viewDir, steepBackNormal, 1.0 / 1.333);
  var vdirAccum = vec3<f32>(0.0);
  var causticSunDir = vec3<f32>(0.0, 1.0, 0.0);
  var causticSunRad = vec3<f32>(0.0);
  if (true) {
    let l = lowSunDir;
    let radiance = sunRad;
    vdirAccum += slwEvaluateLightPhase(rray.w > 0.5, rray.xyz, l, surf.phaseG) * radiance;
    let l2 = dot(l, l);
    if (l2 > 1e-12) {
      let ld = l * inverseSqrt(l2);
      if (ld.y > 0.05 && slwLuminance(radiance) > slwLuminance(causticSunRad)) {
        causticSunDir = ld;
        causticSunRad = radiance;
      }
    }
  }
  let cBacklit = slwApplySeabedCaustics(
    surf, refrShallow, vec3<f32>(1.25, 0.0, -2.4), 0.85, rect, bdSize, ambIrr, eBrdf, viewDir,
    causticSunDir, causticSunRad, 1.333, 2.35, false, false,
  );

  out_buf[0] = vec4<f32>(cActive, dot(steepBackNormal, lowSunDir));
  out_buf[1] = vec4<f32>(cShadowed, slwLuminance(cBacklit));
  out_buf[2] = vec4<f32>(cFar, 0.0);
  out_buf[3] = vec4<f32>(vdirAccum, rray.w);
}`;

    // Identity orthographic-like mapping where ndc (0, 0, 0.5, 1) unprojects to world (1.25, -0.85, -2.4, 1)
    const ubo = new Float32Array(40);
    ubo[0] = 1;
    ubo[5] = 1;
    ubo[10] = 1;
    ubo[12] = 1.25;
    ubo[13] = -0.85;
    ubo[14] = -2.9;
    ubo[15] = 1;
    ubo[16] = 2;
    ubo[21] = 2;
    ubo[26] = 1;
    ubo[31] = 1;
    ubo[32] = 0.1;
    ubo[33] = 1000.0;
    ubo[34] = 0.0;
    ubo[35] = 0.0;
    ubo[36] = 0.0;
    ubo[37] = 8.0;
    ubo[38] = 5.0;
    ubo[39] = 1.0;

    const uboBuf = device.createBuffer({
      size: ubo.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const outBuf = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    try {
      device.queue.writeBuffer(uboBuf, 0, ubo);
      const module = device.createShaderModule({ code: shaderCode });
      const info = await module.getCompilationInfo();
      expect(info.messages.filter((m) => m.type === 'error')).toEqual([]);
      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uboBuf } },
          { binding: 1, resource: { buffer: outBuf } },
        ],
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, readBuf, 0, 64);
      device.queue.submit([encoder.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(readBuf.getMappedRange()).slice();
      readBuf.unmap();

      for (const v of out) {
        expect(Number.isFinite(v)).toBe(true);
      }
      const activeMag = Math.hypot(out[0] ?? 0, out[1] ?? 0, out[2] ?? 0);
      expect(activeMag).toBeGreaterThan(1e-4);
      expect(out[3]).toBeLessThan(0);
      expect(out[4]).toBe(0);
      expect(out[5]).toBe(0);
      expect(out[6]).toBe(0);
      expect(Math.abs(out[7] ?? 0)).toBeGreaterThan(1e-4);
      expect(out[8]).toBe(0);
      expect(out[9]).toBe(0);
      expect(out[10]).toBe(0);
      expect(out[12]).toBeGreaterThan(0);
      expect(out[13]).toBeGreaterThan(0);
      expect(out[14]).toBeGreaterThan(0);
      expect(out[15]).toBe(1);
    } finally {
      uboBuf.destroy();
      outBuf.destroy();
      readBuf.destroy();
      device.destroy();
    }
  });
});
