import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STANDARD_OUTPUT_V2_WGSL } from '../standard-output-source';

const shaderRoot = resolve(import.meta.dirname, '..');
const outputEncoding = readFileSync(resolve(shaderRoot, 'output-encoding.wgsl'), 'utf8');
const tonemap = readFileSync(resolve(shaderRoot, 'tonemap.wgsl'), 'utf8');

describe('Standard output shader domain contract', () => {
  it('owns the only explicit linear-LDR to display-sRGB conversion', () => {
    expect(outputEncoding).toContain('linearToSrgbOetf');
    expect(outputEncoding.match(/linearToSrgbOetf\s*\(/g)).toHaveLength(1);
    expect(outputEncoding).toContain('fn encodeOutput');
    expect(outputEncoding).toContain('return vec4<f32>(encoded, alpha);');
    expect(tonemap).toContain('#import forgeax_view::output_encoding');
    expect(tonemap).not.toContain('linearToSrgbOetf(mapped)');
  });

  it('keeps tone mapping in linear HDR to linear LDR and preserves alpha', () => {
    expect(readFileSync(resolve(shaderRoot, 'tone-mapping.wgsl'), 'utf8')).toContain(
      'fn toneMapLinearLdr',
    );
    expect(tonemap).toContain('#import forgeax_view::tone_mapping::{mapTone}');
    expect(tonemap).toContain('fn mapTonemap');
    expect(tonemap).toContain('fn fs_tone_only');
    expect(tonemap).toContain('return vec4<f32>(mapTonemap(source.rgb), source.a);');
    expect(tonemap).toContain('fn fs_encode_only');
    expect(tonemap).toContain('return encodeFinal(source.rgb, source.a, in.position);');
    expect(tonemap).not.toContain('encodedDestinationBlend');
    expect(tonemap).toContain('ditherUnorm8(encoded.rgb, position.xy)');
  });

  it('fails closed when a route has no declared output encoding owner', () => {
    const source = `${outputEncoding}\n${tonemap}`;
    expect(source.match(/fn encodeOutput/g)).toHaveLength(1);
    // Output encoding has one owner; the tonemap pass only uses the OETF to index
    // the display LUT in sRGB (sampleOutputLut), never to encode the attachment.
    expect(outputEncoding.match(/linearToSrgbOetf\s*\(/g)).toHaveLength(1);
    expect(tonemap.match(/linearToSrgbOetf\s*\(/g)).toHaveLength(1);
    expect(tonemap).toMatch(/fn sampleOutputLut[^}]*linearToSrgbOetf\s*\(/);
    expect(source).not.toMatch(/srgb.*attachment.*and.*explicit|explicit.*and.*srgb.*attachment/i);
  });

  it('keeps standard-output-v2 display encoding, Display-P3 gamut, and UNORM8 dither single-authority', () => {
    expect(STANDARD_OUTPUT_V2_WGSL).toContain('fn encodeGrade(');
    expect(STANDARD_OUTPUT_V2_WGSL).toContain('toOutputGamut(linear, output.policy.x)');
    expect(STANDARD_OUTPUT_V2_WGSL).toContain('ditherUnorm8(encoded.rgb, input.position.xy)');
    expect(STANDARD_OUTPUT_V2_WGSL).toContain('ditherUnorm8(result, position)');
    expect(STANDARD_OUTPUT_V2_WGSL).toContain('const DITHER_AT_FINISH: u32 = 1u;');
    expect(STANDARD_OUTPUT_V2_WGSL).toContain('const DITHER_AT_ENCODING: u32 = 2u;');
    expect(STANDARD_OUTPUT_V2_WGSL).not.toContain('struct OutputUniform');
  });
});
