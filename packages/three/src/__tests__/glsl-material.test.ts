import {
  Color,
  DataTexture,
  DepthTexture,
  PerspectiveCamera,
  ShaderMaterial,
  WebGLRenderTarget,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import {
  shaderMaterialProgramKey,
  shaderMaterialValues,
  translateShaderMaterial,
} from '../glsl-material';

const translate = (material: ShaderMaterial) =>
  translateShaderMaterial(material, shaderMaterialProgramKey(material));

describe('mesh ShaderMaterial programs', () => {
  it('describes the uniforms as native parameters and adds the native vertex entry', async () => {
    const map = new DataTexture(new Uint8Array(4), 1, 1);
    const target = new WebGLRenderTarget(4, 4);
    const material = new ShaderMaterial({
      uniforms: {
        tint: { value: new Color(1, 0.5, 0.25) },
        gain: { value: 2 },
        mode: { value: 3 },
        lit: { value: true },
        map: { value: map },
        scene: { value: target.texture },
      },
      vertexShader:
        'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `uniform vec3 tint; uniform float gain; uniform int mode; uniform bool lit;
        uniform sampler2D map; uniform sampler2D scene; varying vec2 vUv;
        void main(){ vec4 c = lit ? texture2D(map, vUv) : texture2D(scene, vUv);
          gl_FragColor = vec4(c.rgb * tint * gain * float(mode), 1.0); }`,
    });
    const program = await translate(material);
    // The block rows, then one texture parameter per sampler in name order.
    const names = program.parameters.map(({ name, type }) => `${name}:${type}`);
    expect(names.slice(-2)).toEqual(['map:texture', 'scene:texture']);
    // A row holding an integer is four scalars: `mode` is the one int, the two bools are uints.
    expect(names.filter((name) => name.endsWith(':i32'))).toHaveLength(1);
    expect(names.filter((name) => name.endsWith(':u32'))).toHaveLength(2);
    expect(program.samplers).toEqual([
      { name: 'map', target: false, depth: false, dimension: '2d' },
      { name: 'scene', target: true, depth: false, dimension: '2d' },
    ]);
    expect(program.byteSize % 16).toBe(0);
    expect(program.words).toHaveLength(program.byteSize / 4);
    // The module is the material compiler's input: its own path, the native
    // draw's data, the parameter block under the names that compiler knows.
    expect(program.source).toMatch(
      /^diagnostic\(off, derivative_uniformity\);\n#define_import_path three_glsl::p[0-9a-f]{24}\n/,
    );
    expect(program.source).toContain('#import forgeax_view::common::{view, meshes, instances}');
    expect(program.source).toMatch(/@group\(1\) @binding\(0\)\s*var<uniform> material: Material;/);
    expect(program.source).toMatch(/@group\(1\) @binding\(1\)\s*var map_sampler: sampler;/);
    expect(program.source).toMatch(/@group\(1\) @binding\(4\)\s*var scene: texture_2d<f32>;/);
    // r187 declares position, normal and uv for every ShaderMaterial; each takes its native stream.
    expect(program.source).toContain(
      '@vertex\nfn vs_main(@location(0) three_in2: vec3<f32>, @location(1) three_in3: vec3<f32>, @location(2) three_in4: vec2<f32>, @builtin(instance_index) three_instance: u32) -> three_vertexOutput',
    );
    expect(program.source).toContain('@fragment');

    // Values are written from the block layout; a second write names only what changed.
    const camera = new PerspectiveCamera(60, 1, 0.1, 10);
    camera.updateMatrixWorld();
    const bytes = new Uint8Array(program.byteSize);
    const first = shaderMaterialValues(program, material.uniforms, camera, 64, bytes, undefined);
    expect(Object.keys(first ?? {})).toHaveLength(
      program.parameters.filter(({ type }) => type !== 'texture').length,
    );
    const previous = bytes.slice();
    expect(
      shaderMaterialValues(program, material.uniforms, camera, 64, bytes, previous),
    ).toBeUndefined();
    Object.assign(material.uniforms.gain ?? {}, { value: 4 });
    Object.assign(material.uniforms.mode ?? {}, { value: -1 });
    const patch = shaderMaterialValues(program, material.uniforms, camera, 64, bytes, previous);
    const changed = Object.entries(patch ?? {});
    expect(changed).toHaveLength(2);
    // `gain` shares the row of `tint`: a vec3 and a float pack into one vec4 parameter.
    expect(changed.map(([, value]) => value)).toEqual(
      expect.arrayContaining([-1, [1, 0.5, 0.25, 4]]),
    );
    // A sampler that starts reading a render target is a different program.
    const before = shaderMaterialProgramKey(material);
    Object.assign(material.uniforms.map ?? {}, { value: target.texture });
    expect(shaderMaterialProgramKey(material)).not.toBe(before);
  });

  it("loads a target's depth texture reversed, through an unfilterable parameter", async () => {
    const depthTexture = new DepthTexture(4, 4);
    const target = new WebGLRenderTarget(4, 4, { depthTexture });
    const material = new ShaderMaterial({
      uniforms: { tDepth: { value: depthTexture } },
      vertexShader: 'void main(){ gl_Position = vec4(position, 1.0); }',
      fragmentShader:
        'uniform sampler2D tDepth; void main(){ gl_FragColor = vec4(texture2D(tDepth, vec2(0.5)).x); }',
    });
    const program = await translate(material);
    expect(program.samplers).toEqual([
      { name: 'tDepth', target: true, depth: true, dimension: '2d' },
    ]);
    expect(program.parameters.at(-1)).toEqual({
      name: 'tDepth',
      type: 'texture',
      sampleType: 'unfilterable-float',
    });
    expect(program.source).toContain('textureLoad(tDepth');
    expect(program.source).not.toContain('textureSample(tDepth');
    target.dispose();
  });

  it('rejects what a native draw cannot supply', async () => {
    const vertexShader = 'void main(){ gl_Position = vec4(position, 1.0); }';
    await expect(
      translate(
        new ShaderMaterial({
          vertexShader:
            'attribute float size; void main(){ gl_Position = vec4(position * size, 1.0); }',
          fragmentShader: 'void main(){ gl_FragColor = vec4(1.0); }',
        }),
      ),
    ).rejects.toThrow(/ShaderMaterial .*no location is known for the input "size"/);
    // A null sampler reads WebGL's zero texture; an undeclared one is an error.
    const empty = await translate(
      new ShaderMaterial({
        uniforms: { map: { value: null } },
        vertexShader,
        fragmentShader:
          'uniform sampler2D map; void main(){ gl_FragColor = texture2D(map, vec2(0.5)); }',
      }),
    );
    expect(empty.emptySamplers).toEqual(['map']);
    expect(empty.samplers.map(({ name }) => name)).toEqual(['map']);
    await expect(
      translate(
        new ShaderMaterial({
          vertexShader,
          fragmentShader:
            'uniform sampler2D map; void main(){ gl_FragColor = texture2D(map, vec2(0.5)); }',
        }),
      ),
    ).rejects.toThrow(/sampler uniform map holds no texture/);
    await expect(
      translate(
        new ShaderMaterial({
          vertexShader,
          fragmentShader: 'void main(){ gl_FragColor = vec4(undeclared); }',
        }),
      ),
    ).rejects.toThrow(/three-invalid-value: ShaderMaterial .*undeclared/);
  });
});
