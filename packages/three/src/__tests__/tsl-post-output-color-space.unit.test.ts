import {
  ACESFilmicToneMapping,
  NoToneMapping,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
} from 'three/src/Three.Core.js';
import {
  colorSpaceToWorking,
  Fn,
  pass,
  toneMapping,
  toneMappingExposure,
  vec4,
  workingToColorSpace,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';

describe('compileDirectTslPostGraph outputColorTransform & sRGB encoding contract', () => {
  const makeSceneAndPass = () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    const scenePass = pass(scene, camera);
    return { scene, camera, scenePass };
  };

  it('emits Linear->sRGB encoding when outputColorTransform=true with NoToneMapping (BenchmarkScene pattern)', () => {
    const { scenePass } = makeSceneAndPass();
    const input = scenePass.getTextureNode('output');
    // Mirrors game/src/render/benchmark/post.js: grades in sRGB, converts back to linear working
    // space, and relies on RenderPipeline.outputColorTransform=true for final Linear->sRGB.
    const graded = Fn(() => {
      const c = workingToColorSpace(
        toneMapping(ACESFilmicToneMapping, toneMappingExposure, input),
        SRGBColorSpace,
      ).rgb;
      return colorSpaceToWorking(vec4(c, 1.0), SRGBColorSpace);
    })();

    const plan = compileDirectTslPostGraph(graded, true, undefined, NoToneMapping);
    expect(plan).toBeDefined();
    expect(plan?.outputColorTransform).toBe(true);
    const outPass = plan?.passes[plan.passes.length - 1];
    expect(outPass?.kind).toBe('wgsl-builder');
    if (outPass?.kind === 'wgsl-builder') {
      // Must include Three.js sRGB transfer function constants (1.055 * pow(c, 1/2.4) - 0.055 / 12.92).
      expect(outPass.wgsl).toMatch(/1\.055/);
      expect(outPass.wgsl).toMatch(/12\.92/);
      expect(outPass.wgsl).toContain('0.055');
    }
  });

  it('emits both ACESFilmic and Linear->sRGB when outputColorTransform=true with ACESFilmicToneMapping', () => {
    const { scenePass } = makeSceneAndPass();
    const output = vec4(scenePass.getTextureNode('output').rgb.mul(1.2), 1.0);

    const plan = compileDirectTslPostGraph(output, true, undefined, ACESFilmicToneMapping);
    expect(plan).toBeDefined();
    const outPass = plan?.passes[plan.passes.length - 1];
    expect(outPass?.kind).toBe('wgsl-builder');
    if (outPass?.kind === 'wgsl-builder') {
      // ACESFilmic AP1 matrix constant + sRGB transfer function constants.
      expect(outPass.wgsl).toMatch(/0\.59719/);
      expect(outPass.wgsl).toMatch(/1\.055/);
      expect(outPass.wgsl).toMatch(/12\.92/);
    }
  });

  it('does NOT inject RenderOutputNode sRGB encoding when outputColorTransform=false (prevents double gamma on prison/miami/motel)', () => {
    const { scenePass } = makeSceneAndPass();
    // Simple pass-through node with outputColorTransform=false: must NOT apply linear->sRGB.
    const rawOut = vec4(scenePass.getTextureNode('output').rgb.mul(0.5), 1.0);

    const planOff = compileDirectTslPostGraph(rawOut, false, undefined, NoToneMapping);
    const planOn = compileDirectTslPostGraph(rawOut, true, undefined, NoToneMapping);
    expect(planOff).toBeDefined();
    expect(planOn).toBeDefined();
    expect(planOff?.key).not.toBe(planOn?.key);

    const passOff = planOff?.passes[planOff.passes.length - 1];
    const passOn = planOn?.passes[planOn.passes.length - 1];
    expect(passOff?.kind).toBe('wgsl-builder');
    expect(passOn?.kind).toBe('wgsl-builder');
    if (passOff?.kind === 'wgsl-builder' && passOn?.kind === 'wgsl-builder') {
      // outputColorTransform=false must not inject sRGB encoding constants (1.055 / 12.92).
      expect(passOff.wgsl).not.toMatch(/1\.055/);
      expect(passOff.wgsl).not.toMatch(/12\.92/);
      // outputColorTransform=true MUST inject sRGB encoding constants.
      expect(passOn.wgsl).toMatch(/1\.055/);
      expect(passOn.wgsl).toMatch(/12\.92/);
    }
  });
});
