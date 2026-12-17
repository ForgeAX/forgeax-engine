import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import { BoxGeometry, Mesh, NoColorSpace, PerspectiveCamera, Scene } from 'three/src/Three.Core.js';
import { clamp, float, mix, smoothstep, vec3, vec4 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';
import {
  compileFullscreenFragmentWithWgslBuilder,
  createConcreteWgslNodeBuilder,
  createThreeWgslBuilderHost,
  toConcreteWgslFloatLiteral,
} from '../direct/direct-tsl-wgsl-host';

describe('direct TSL concrete WGSL float literals', () => {
  it('appends f suffix only to bare finite float literals', () => {
    expect(toConcreteWgslFloatLiteral('0')).toBe('0f');
    expect(toConcreteWgslFloatLiteral('1.0')).toBe('1.0f');
    expect(toConcreteWgslFloatLiteral('0.58')).toBe('0.58f');
    expect(toConcreteWgslFloatLiteral('-0.25')).toBe('-0.25f');
    expect(toConcreteWgslFloatLiteral('+3.14')).toBe('+3.14f');
    expect(toConcreteWgslFloatLiteral('.5')).toBe('.5f');
    expect(toConcreteWgslFloatLiteral('1e-5')).toBe('1e-5f');
    expect(toConcreteWgslFloatLiteral('1.5E+2')).toBe('1.5E+2f');
    // Already suffixed or non-literal expressions must pass through unchanged.
    expect(toConcreteWgslFloatLiteral('0.58f')).toBe('0.58f');
    expect(toConcreteWgslFloatLiteral('0.58h')).toBe('0.58h');
    expect(toConcreteWgslFloatLiteral('NaN')).toBe('NaN');
    expect(toConcreteWgslFloatLiteral('Infinity')).toBe('Infinity');
    expect(toConcreteWgslFloatLiteral('-Infinity')).toBe('-Infinity');
    expect(toConcreteWgslFloatLiteral('( 1.0 + 2.0 )')).toBe('( 1.0 + 2.0 )');
    expect(toConcreteWgslFloatLiteral('vec3<f32>( 0.0 )')).toBe('vec3<f32>( 0.0 )');
  });

  it('emits concrete f32 literals from createConcreteWgslNodeBuilder.generateConst without altering int/uint/bool', () => {
    const host = createThreeWgslBuilderHost({ lightingEnabled: false });
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicNodeMaterial());
    const builder = createConcreteWgslNodeBuilder(mesh, host.renderer) as unknown as {
      generateConst(type: string, value?: unknown): string;
    };

    expect(builder.generateConst('float', 0)).toBe('0.0f');
    expect(builder.generateConst('float', 0.58)).toBe('0.58f');
    expect(builder.generateConst('float', -1.25)).toBe('-1.25f');
    expect(builder.generateConst('float', 1e-7)).toBe('1e-7f');
    expect(builder.generateConst('uint', 3)).toBe('3u');
    expect(builder.generateConst('int', -2)).toBe('-2');
    expect(builder.generateConst('bool', true)).toBe('true');
  });

  it('compiles constant mix/clamp/smoothstep bark expressions with concrete f32 literals in fullscreen WGSL', () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    const ao = clamp(float(1), float(0), float(1));
    const barkGain = mix(float(0.58), float(1.04), ao);
    const edge = smoothstep(float(0.0), float(1.0), float(0.5));
    const frag = vec4(vec3(barkGain.mul(edge)), float(1.0));

    const compiled = compileFullscreenFragmentWithWgslBuilder(frag, {
      scene,
      camera,
      outputColorSpace: NoColorSpace,
    });

    expect(compiled.wgsl).toContain('0.58f');
    expect(compiled.wgsl).toContain('1.04f');
    expect(compiled.wgsl).not.toMatch(/mix\(\s*0\.58\s*,\s*1\.04\s*,/);
    expect(compiled.wgsl).not.toMatch(/smoothstep\(\s*0\.0\s*,\s*1\.0\s*,\s*0\.5\s*\)/);
  });

  it('compiles constant mix/clamp bark node surface without bare AbstractFloat arguments', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const mat = new MeshBasicNodeMaterial();
    const ao = clamp(float(1), float(0), float(1));
    mat.colorNode = vec3(mix(float(0.58), float(1.04), ao)).mul(
      smoothstep(float(0.0), float(1.0), float(0.5)),
    );

    const compiled = prepareDirectNodeSurface(mat, false, undefined, geo);

    expect(compiled).toBeDefined();
    expect(compiled?.wgsl).toContain('0.58f');
    expect(compiled?.wgsl).toContain('1.04f');
    expect(compiled?.wgsl).not.toMatch(/mix\(\s*0\.58\s*,\s*1\.04\s*,/);
  });
});
