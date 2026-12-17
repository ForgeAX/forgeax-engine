import { NoToneMapping, PerspectiveCamera, Scene } from 'three/src/Three.Core.js';
import {
  Fn,
  float,
  metalness,
  mrt,
  normalView,
  output,
  packNormalToRGB,
  pass,
  roughness,
  rtt,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';

describe('compileDirectTslPostGraph PassNode.setMRT channel remap', () => {
  const makeScenePass = () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    return pass(scene, camera);
  };

  it('preserves native G-Buffer bindings when builtin PBR MRT slots use constant placeholders', () => {
    const scenePass = makeScenePass();
    scenePass.setMRT(
      mrt({
        output,
        normal: packNormalToRGB(normalView),
        diffuseColor: vec4(1, 1, 1, 1),
        metalness: float(0),
        roughness: float(0),
      }),
    );

    const outNode = vec4(
      scenePass.getTextureNode('metalness').r,
      scenePass.getTextureNode('roughness').r,
      float(0),
      float(1),
    );
    const plan = compileDirectTslPostGraph(outNode, false, undefined, NoToneMapping);
    expect(plan).toBeDefined();
    expect(plan?.usesGBuffer).toBe(true);
    expect(plan?.passes.some((p) => p.kind === 'builtin-mrt-remap')).toBe(false);
    const outPass = plan?.passes[plan.passes.length - 1];
    expect(outPass?.kind).toBe('wgsl-builder');
    if (outPass?.kind === 'wgsl-builder') {
      const kinds = outPass.inputs.map((i) => i.kind);
      expect(kinds).toContain('gbuf-metalrough');
      expect(kinds).toContain('gbuf-roughness');
    }
  });

  it('emits builtin-mrt-remap for custom packed PBR channels with opaque depth mask', () => {
    const scenePass = makeScenePass();
    const opaqueMask = Fn(
      ({ material }: { readonly material?: { readonly transparent?: boolean } }) =>
        float(material?.transparent ? 0 : 1),
    );
    scenePass.setMRT(
      mrt({
        output,
        normal: packNormalToRGB(normalView),
        metalrough: vec4(roughness, metalness, float(0), opaqueMask()),
      }),
    );

    const outNode = scenePass.getTextureNode('metalrough');
    const plan = compileDirectTslPostGraph(outNode, false, undefined, NoToneMapping);
    expect(plan).toBeDefined();
    expect(plan?.usesGBuffer).toBe(true);
    const remapPass = plan?.passes.find((p) => p.kind === 'builtin-mrt-remap');
    expect(remapPass).toBeDefined();
    if (remapPass?.kind === 'builtin-mrt-remap') {
      expect(remapPass.usesDepth).toBe(true);
      expect(remapPass.debugLabel).toBe('metalrough');
      expect(remapPass.wgsl).toContain(
        'vec4<f32>(gbuf.g, gbuf.r, 0.0, select(1.0, 0.0, depth >= 0.99999))',
      );
    }
  });

  it('populates semantic debugLabel for named RTT/Fn passes with resolution scale and final-output', () => {
    const scenePass = makeScenePass();
    const volumetricFog = Fn(() => scenePass.getTextureNode('output').mul(0.8)).setLayout({
      name: 'volumetricFog',
      type: 'vec4',
      inputs: [],
    });
    const halfRtt = rtt(volumetricFog(), 640, 360);
    halfRtt.setResolutionScale(0.5);
    const outNode = scenePass.getTextureNode('output').add(halfRtt);
    const plan = compileDirectTslPostGraph(outNode, false, undefined, NoToneMapping);
    expect(plan).toBeDefined();
    expect(plan?.passes.some((p) => p.debugLabel === 'volumetricFog@0.5x')).toBe(true);
    expect(plan?.passes.at(-1)?.debugLabel).toContain('final-output');
  });
});
