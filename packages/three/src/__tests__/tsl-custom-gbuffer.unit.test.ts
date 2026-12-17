import { buildKernel4BglCustomGBufferWgsl } from '@forgeax/engine-render-kernel';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import { DataTexture, RGBAFormat, UnsignedByteType } from 'three/src/Three.Core.js';
import { texture, uv, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';

describe('Direct TSL custom G-Buffer shader lowering', () => {
  it('generates a custom G-Buffer shader that skips hijacked standard slots and evaluates TSL albedo', () => {
    const maskTex = new DataTexture(
      new Uint8Array([255, 0, 0, 255]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    const mat = new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0.1 });
    mat.colorNode = vec3(0.12, 0.12, 0.13).mul(texture(maskTex, uv()).r);

    const plan = prepareDirectNodeSurface(mat, false);
    expect(plan).toBeDefined();
    expect(plan?.gbufferShaderKey).toMatch(/^three-wgsl-gbuffer:r:/);
    expect(plan?.gbufferWgsl).toBeDefined();
    const wgsl = plan?.gbufferWgsl ?? '';
    expect(wgsl).toContain('struct GBufferOut');
    expect(wgsl).toContain('@location(0) normal_out: vec4<f32>');
    expect(wgsl).toContain('@location(1) diffuse_out: vec4<f32>');
    expect(wgsl).toContain('@location(2) metal_rough_out: vec4<f32>');
    expect(wgsl).toContain('@location(3) roughness_out: vec4<f32>');
    expect(wgsl).toContain('forgeax_tsl_eval(');
    // Hijacked slot 0 (t_albedo) must not be blindly sampled as standard PBR albedo before TSL eval.
    expect(wgsl).not.toContain('let tex = textureSample(t_albedo, s_albedo, sample_uv);');
  });

  it('buildKernel4BglCustomGBufferWgsl honors skipStdSamples and supports optional frag_depth', () => {
    const wgsl = buildKernel4BglCustomGBufferWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '  base = vec3<f32>(0.25, 0.25, 0.25);',
      skipStdSamples: { albedo: true, normal: true, mr: true, occlusion: true },
      fsWritesFragDepth: true,
    });
    expect(wgsl).toContain('@builtin(frag_depth) depth: f32');
    expect(wgsl).toContain('out.depth = frag_depth_out;');
    expect(wgsl).not.toContain('textureSample(t_albedo');
    expect(wgsl).not.toContain('textureSample(t_normal');
    expect(wgsl).not.toContain('textureSample(t_metallic_roughness');
    expect(wgsl).not.toContain('textureSample(t_occlusion');
  });
});
