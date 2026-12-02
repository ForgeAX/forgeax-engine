import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  translateGlslStage,
  type WebGlDialectOptions,
} from '@forgeax/engine-shader-compiler/program';
import { describe, expect, it } from 'vitest';
import { assembleThreeGlsl, type ThreeGlslSource, writeThreeUniforms } from '../glsl-program';

const dialect: WebGlDialectOptions = { group: 1, uniformBinding: 0, nextBinding: 1 };
const attributes = { position: 0, normal: 1, uv: 2, color: 3, tangent: 4 };
const quad =
  'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/** Both stages of a material, linked by the varyings the vertex stage writes. */
async function translate(source: ThreeGlslSource, webgl: Partial<WebGlDialectOptions> = {}) {
  const stages = await assembleThreeGlsl(source);
  const vertex = (
    await translateGlslStage(stages.vertex, {
      stage: 'vertex',
      webgl: { ...dialect, inputLocations: attributes },
    })
  ).unwrap();
  const fragment = (
    await translateGlslStage(stages.fragment, {
      stage: 'fragment',
      webgl: {
        ...dialect,
        ...webgl,
        inputLocations: Object.fromEntries(
          vertex.interface.filter(({ input }) => !input).map((v) => [v.name, v.location]),
        ),
      },
    })
  ).unwrap();
  return { vertex, fragment };
}

describe('Three GLSL programs through the WebGL dialect', () => {
  it('compiles an unmodified WebGL1 ShaderMaterial and reports its interface', async () => {
    const { vertex, fragment } = await translate({
      vertexShader: `varying vec3 vN; varying vec2 vUv;
        void main(){ vUv = uv; vN = normalize(normalMatrix * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `// a comment, a macro and every loose interface WebGL allows
        #define GAIN 2.0
        uniform sampler2D map; uniform float uT, uFade; uniform vec3 tint; uniform bool on;
        uniform vec4 lights[2]; uniform mat3 m; varying vec2 vUv; varying vec3 vN;
        vec4 lookup(sampler2D s, vec2 at){ return texture2D(s, at); }
        void main(){ float map2 = uT; vec3 c = m * tint * GAIN + lights[1].rgb * map2;
          c += lookup(map, vUv).rgb * abs(vN.z);
          gl_FragColor = vec4(on ? c : c.bgr, uFade); }`,
    });
    expect(vertex.interface).toEqual([
      { name: 'position', type: 'vec3<f32>', location: 0, input: true },
      { name: 'normal', type: 'vec3<f32>', location: 1, input: true },
      { name: 'uv', type: 'vec2<f32>', location: 2, input: true },
      { name: 'vN', type: 'vec3<f32>', location: 0, input: false },
      { name: 'vUv', type: 'vec2<f32>', location: 1, input: false },
    ]);
    // The fragment declared its varyings in the other order and still links by name.
    expect(fragment.interface.filter(({ input }) => input)).toEqual([
      { name: 'vUv', type: 'vec2<f32>', location: 1, input: true },
      { name: 'vN', type: 'vec3<f32>', location: 0, input: true },
    ]);
    const globals = fragment.reflection.boundGlobals;
    expect(globals.map(({ name, binding, resourceKind }) => [name, binding, resourceKind])).toEqual(
      [
        ['webgl_uniforms', 0, 'buffer'],
        ['map', 1, 'texture'],
        ['map_sampler', 2, 'sampler'],
      ],
    );
    // Three's built-in fragment uniforms precede the material's own, in declaration order.
    expect(globals[0]?.members?.map(({ name, offset }) => [name, offset])).toEqual([
      ['viewMatrix', 0],
      ['cameraPosition', 64],
      ['isOrthographic', 76],
      ['uT', 80],
      ['uFade', 84],
      ['tint', 96],
      ['on', 108],
      ['lights', 112],
      ['m', 144],
    ]);
    expect(fragment.wgsl).toMatch(
      /fn lookup\(s: texture_2d<f32>, s_sampler: sampler, s_flipped: bool, at: vec2<f32>\)/,
    );
  });

  it('reads a render-target sampler and window coordinates from the bottom-left origin', async () => {
    const { fragment } = await translate(
      {
        vertexShader: quad,
        fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
          void main(){ gl_FragColor = texture2D(tDiffuse, vUv + 0.1) + textureLod(tDiffuse, vUv, 1.0)
            + vec4(gl_FragCoord.xy, vec2(textureSize(tDiffuse, 0))) * 0.0; }`,
      },
      { flippedSamplers: ['tDiffuse'], renderHeightUniform: 'three_renderHeight' },
    );
    expect(fragment.wgsl.match(/1f - /g)).toHaveLength(2);
    expect(fragment.wgsl).toMatch(/gl_FragCoord_1\.y = \(_e\d+ - _e\d+\);/);
    expect(fragment.reflection.boundGlobals[0]?.members?.at(-1)?.name).toBe('three_renderHeight');
  });

  it('resolves Three shader chunks and unrolls marked loops as WebGLProgram does', async () => {
    const stages = await assembleThreeGlsl({
      vertexShader: quad,
      fragmentShader: `#include <common>
        uniform vec3 k[2]; varying vec2 vUv;
        void main(){ vec3 c = vec3(0.0);
          #pragma unroll_loop_start
          for ( int i = 0; i < 2; i ++ ) { c += k[ i ] * PI; }
          #pragma unroll_loop_end
          gl_FragColor = linearToOutputTexel(vec4(c * luminance(c), saturate(vUv.x))); }`,
    });
    expect(stages.fragment).toContain('c += k[ 0 ] * PI;');
    expect(stages.fragment).toContain('c += k[ 1 ] * PI;');
    expect(stages.fragment).not.toContain('#include');
    await expect(
      assembleThreeGlsl({ vertexShader: quad, fragmentShader: '#include <missing_chunk>' }),
    ).rejects.toThrow(/#include <missing_chunk>/);
  });

  it('reports a GLSL error at its source line and rejects what it cannot place', async () => {
    const bad = await translateGlslStage('#version 300 es\nvoid main(){ float x = missing; }', {
      stage: 'fragment',
      webgl: dialect,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatchObject({ code: 'shader-compile-failed' });
    const unlocated = await translateGlslStage(
      '#version 300 es\nprecision highp float; in vec2 nowhere; out vec4 c; void main(){ c = vec4(nowhere, 0., 1.); }',
      { stage: 'fragment', webgl: dialect },
    );
    expect(unlocated.ok).toBe(false);
    if (!unlocated.ok)
      expect(unlocated.error.message).toMatch(/no location is known for the input/);
    // A flipped sampler passed to a function is flipped there too, as FXAA's is.
    const passed = await translate(
      {
        vertexShader: quad,
        fragmentShader:
          'uniform sampler2D t; varying vec2 vUv; vec4 f(sampler2D s){ return texture2D(s, vUv); } void main(){ gl_FragColor = f(t); }',
      },
      { flippedSamplers: ['t'] },
    );
    expect(passed.fragment.wgsl).toMatch(/select\(/);
    expect(passed.fragment.wgsl).toMatch(/f\(t, t_sampler, true/);
  });

  it('flips Y in texelFetch calls for flipped RenderTarget samplers only', async () => {
    const { flipGlslTexelFetchY } = await import('../glsl-program');
    const src = `
      float fetchDepth(const ivec2 uv) { return texelFetch(tDepth, uv.xy, 0).r; }
      float fetchOffset(const ivec2 p) { return texelFetch(tDepth, p - ivec2(0, 2), 0).r; }
      float fetchStatic(const ivec2 p) { return texelFetch(tStatic, p, 0).r; }
    `;
    const flipped = flipGlslTexelFetchY(src, ['tDepth']);
    expect(flipped).toContain(
      'texelFetch(tDepth, ivec2((uv.xy).x, textureSize(tDepth, 0).y - 1 - (uv.xy).y), 0)',
    );
    expect(flipped).toContain(
      'texelFetch(tDepth, ivec2((p - ivec2(0, 2)).x, textureSize(tDepth, 0).y - 1 - (p - ivec2(0, 2)).y), 0)',
    );
    expect(flipped).toContain('texelFetch(tStatic, p, 0)');
  });

  it('packs Three values at the layout the compiler reports', async () => {
    // A raw GLSL ES 3.00 stage names its whole interface itself.
    const fragment = (
      await translateGlslStage(
        `#version 300 es
        precision highp float;
        struct Light { vec3 color; float power; };
        uniform float a; uniform mat3 m; uniform bool on; uniform ivec2 cell; uniform vec4 k[2];
        uniform Light light; uniform float taps[3]; uniform vec2 steps[2]; out vec4 c;
        void main(){ c = vec4(a) + k[0] + vec4(m[0], float(cell.x)) * float(on) + vec4(light.color, light.power)
          + vec4(taps[2], steps[1], steps[0].y); }`,
        { stage: 'fragment', webgl: dialect },
      )
    ).unwrap();
    const block = fragment.reflection.boundGlobals[0];
    const members = block?.members ?? [];
    expect(members.map(({ name, offset }) => [name, offset])).toEqual([
      ['a', 0],
      ['m', 16],
      ['on', 64],
      ['cell', 72],
      ['k', 80],
      ['light', 112],
      // A float or vec2 array element occupies the lead of a 16-byte slot.
      ['taps', 128],
      ['steps', 176],
    ]);
    const bytes = new Uint8Array(block?.span ?? 0);
    writeThreeUniforms(bytes, members, {
      a: { value: 0.5 },
      m: { value: { toArray: () => [1, 2, 3, 4, 5, 6, 7, 8, 9] } },
      on: { value: true },
      cell: { value: [3, -4] },
      k: { value: [[1, 1, 1, 1], new Float32Array([2, 2, 2, 2])] },
      light: { value: { color: { toArray: () => [0.25, 0.5, 0.75] }, power: 8 } },
      taps: { value: [0.1, 0.2, 0.3] },
      steps: { value: [new Float32Array([5, 6]), { toArray: () => [7, 8] }] },
    });
    const view = new DataView(bytes.buffer);
    expect(view.getFloat32(0, true)).toBe(0.5);
    expect([16, 20, 24, 32, 36, 40, 48, 52, 56].map((at) => view.getFloat32(at, true))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    expect(view.getUint32(64, true)).toBe(1);
    expect([view.getInt32(72, true), view.getInt32(76, true)]).toEqual([3, -4]);
    expect([view.getFloat32(80, true), view.getFloat32(96, true)]).toEqual([1, 2]);
    expect([112, 116, 120, 124].map((at) => view.getFloat32(at, true))).toEqual([
      0.25, 0.5, 0.75, 8,
    ]);
    expect([128, 144, 160].map((at) => view.getFloat32(at, true))).toEqual(
      [0.1, 0.2, 0.3].map(Math.fround),
    );
    expect([176, 180, 192, 196].map((at) => view.getFloat32(at, true))).toEqual([5, 6, 7, 8]);
    expect(() => writeThreeUniforms(bytes, members, { a: { value: 'x' } })).toThrow(
      /GLSL uniform a: 1 finite components/,
    );
  });
});

/**
 * Conformance: every program in r187's own shader library must compile
 * untouched. The entries below are the known gaps, each with its cause.
 */
const KNOWN_GAPS: Readonly<Record<string, string>> = {
  // The frontend emits functions in source order and cannot call one declared by prototype.
  'VolumeShader.js:VolumeRenderShader1': 'function prototypes',
};
/** Defines a pass supplies at run time for a library shader that does not default them. */
const RUNTIME_DEFINES: Readonly<Record<string, Record<string, number>>> = {
  'BokehShader2.js:BokehShader': { RINGS: 3, SAMPLES: 4 },
};
/** Library shaders written for RawShaderMaterial. */
const RAW = new Set(['OutputShader.js:OutputShader']);

describe('r187 examples/jsm/shaders conformance', async () => {
  const require = createRequire(import.meta.url);
  const directory = dirname(require.resolve('three/examples/jsm/shaders/CopyShader.js'));
  const programs: [string, ThreeGlslSource][] = [];
  for (const file of readdirSync(directory)
    .filter((name) => name.endsWith('.js'))
    .sort()) {
    const module = (await import(pathToFileURL(join(directory, file)).href)) as Record<
      string,
      unknown
    >;
    for (const [name, shader] of Object.entries(module)) {
      const candidate = shader as Partial<ThreeGlslSource> | null;
      if (
        typeof candidate?.vertexShader !== 'string' ||
        typeof candidate.fragmentShader !== 'string'
      )
        continue;
      const id = `${file}:${name}`;
      programs.push([
        id,
        {
          vertexShader: candidate.vertexShader,
          fragmentShader: candidate.fragmentShader,
          defines: { ...candidate.defines, ...RUNTIME_DEFINES[id] },
          raw: RAW.has(id),
          name,
        },
      ]);
    }
  }

  it('covers the whole library', () => {
    expect(programs.length).toBeGreaterThanOrEqual(64);
  });

  it.each(programs)('%s', async (id, source) => {
    const result = await translate(source).then(
      () => 'compiled',
      (error: unknown) => String((error as Error).message),
    );
    if (id in KNOWN_GAPS)
      expect(result, `${id} now compiles; remove it from KNOWN_GAPS`).not.toBe('compiled');
    else expect(result).toBe('compiled');
  });
});
