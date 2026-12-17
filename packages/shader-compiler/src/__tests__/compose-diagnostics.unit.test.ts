import { describe, expect, it } from 'vitest';
import { composeShader } from '../naga/index.js';

// A texture sample under a condition no uniformity analysis can prove uniform.
const PROGRAM = `diagnostic(off, derivative_uniformity);
#define_import_path test::program
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
fn shade(uv: vec2f) -> vec4f {
  if (textureSample(tex, samp, uv).r > 0.5) { return textureSample(tex, samp, uv * 2.0); }
  return vec4f(0.0);
}`;
const ENTRY = `#import test::program::shade
@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f { return shade(uv); }`;

describe('composed diagnostic directives', () => {
  it('keeps an imported module’s global diagnostic filter on the composed shader', async () => {
    const wgsl = await composeShader(ENTRY, { 'test::program': PROGRAM }, {});
    expect(wgsl.startsWith('diagnostic(off, derivative_uniformity);')).toBe(true);
  });

  it('adds no filter to a shader whose sources declare none', async () => {
    const wgsl = await composeShader(
      ENTRY,
      { 'test::program': PROGRAM.replace(/^diagnostic.*\n/, '') },
      {},
    );
    expect(wgsl).not.toContain('diagnostic(');
  });
});
