import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const surfaceSource = readFileSync(
  fileURLToPath(new URL('../surface_v1.wgsl', import.meta.url)),
  'utf8',
);
const defaultSource = readFileSync(
  fileURLToPath(new URL('../default_standard_surface.wgsl', import.meta.url)),
  'utf8',
);

const inputFields = [
  ['positionOS', 'vec3<f32>'],
  ['positionWS', 'vec3<f32>'],
  ['geometricNormalWS', 'vec3<f32>'],
  ['vertexNormalWS', 'vec3<f32>'],
  ['tangentWS', 'vec4<f32>'],
  ['viewDirectionWS', 'vec3<f32>'],
  ['uv0', 'vec2<f32>'],
  ['uv1', 'vec2<f32>'],
  ['uv2', 'vec2<f32>'],
  ['uv3', 'vec2<f32>'],
  ['uv4', 'vec2<f32>'],
  ['uv5', 'vec2<f32>'],
  ['uv6', 'vec2<f32>'],
  ['uv7', 'vec2<f32>'],
  ['vertexColor', 'vec4<f32>'],
  ['frontFacing', 'bool'],
  ['uvFootprint0', 'vec4<f32>'],
  ['uvFootprint1', 'vec4<f32>'],
  ['frameTime', 'f32'],
  ['materialTextureMipBias', 'f32'],
  ['instanceRandom', 'f32'],
  ['instanceColor', 'vec3<f32>'],
  ['instanceCustomDataCount', 'u32'],
  ['instanceCustomDataOffset', 'u32'],
] as const;

const dataFields = [
  ['baseColor', 'vec3<f32>'],
  ['normalWS', 'vec3<f32>'],
  ['metallic', 'f32'],
  ['roughness', 'f32'],
  ['emissive', 'vec3<f32>'],
  ['occlusion', 'f32'],
  ['opacity', 'f32'],
  ['alphaClipThreshold', 'f32'],
  ['reactive', 'f32'],
] as const;

function assertOrderedFields(source: string, fields: readonly (readonly [string, string])[]) {
  let previous = -1;
  for (const [name, type] of fields) {
    const index = new RegExp(`${name}\\s*:\\s*${type.replace(/[<>]/g, '\\$&')}`).exec(
      source,
    )?.index;
    expect(index, `Surface ABI must contain ${name}: ${type}`).toBeGreaterThan(previous);
    previous = index ?? previous;
  }
}

describe('surface_v1 ABI', () => {
  it('publishes one versioned base-only ABI in stable field order', () => {
    expect(surfaceSource).toContain('#define_import_path forgeax_material::surface_v1');
    expect(surfaceSource).toContain('struct SurfaceInput');
    expect(surfaceSource).toContain('struct SurfaceData');
    assertOrderedFields(surfaceSource, inputFields);
    assertOrderedFields(surfaceSource, dataFields);
    expect(surfaceSource).not.toMatch(/clearcoat|anisotropy|sheen|iridescence|specular/);
  });

  it('hands evaluate_surface no sun, sky or camera: lighting belongs to the material model', () => {
    // Lighting reaches a Surface only after the model has run, as the result finish_surface receives.
    expect(surfaceSource).not.toMatch(/SurfaceLight\b|surfaceSun|surfaceSky|surfaceCameraDistance/);
    const input = /struct SurfaceInput \{[^}]*\}/.exec(surfaceSource)?.[0] ?? '';
    expect(input).not.toMatch(/[Ll]ight|direct|indirect/);
    expect(surfaceSource).not.toMatch(/\blight\s*:/);
    const common = readFileSync(fileURLToPath(new URL('../common.wgsl', import.meta.url)), 'utf8');
    expect(common).not.toContain('surfaceLightLanes');
  });

  it('keeps authored Surface entry points free of stage and resource ownership', () => {
    const authoredSource = `
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  return SurfaceData(vec3<f32>(1.0), input.vertexNormalWS, 0.0, 0.5, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
`;
    expect(authoredSource).toMatch(
      /fn\s+evaluate_surface\s*\(input\s*:\s*SurfaceInput\s*\)\s*->\s*SurfaceData/,
    );
    expect(authoredSource.match(/fn\s+evaluate_surface\s*\(/g)).toHaveLength(1);
    expect(authoredSource).not.toMatch(/@(fragment|vertex|compute)|@(group|binding)\s*\(/);
    expect(surfaceSource).not.toMatch(/@(fragment|vertex|compute)|@(group|binding)\s*\(/);
  });

  it('preserves base history and appends conditional shading model inputs', () => {
    const body = /struct\s+SurfaceData\s*\{([\s\S]*?)\}/.exec(surfaceSource)?.[1] ?? '';
    const fields = [...body.matchAll(/^\s*(\w+)\s*:/gm)].map((match) => match[1]);
    expect(fields).toEqual([
      ...dataFields.map(([name]) => name),
      'iris',
      'hairTangentWS',
      'thinSheet',
      'subsurface',
      'diffuseTransmission',
    ]);
    const withoutComments = body.replace(/\/\/[^\n]*/g, '');
    expect(withoutComments).toMatch(/#ifdef EYE_SHADING_MODEL\s+iris : vec4f,\s+#endif/);
    expect(withoutComments).toMatch(/#ifdef HAIR_SHADING_MODEL\s+hairTangentWS : vec3f,\s+#endif/);
    expect(withoutComments).toMatch(/#ifdef THIN_TRANSLUCENT\s+thinSheet : vec4<f32>,\s+#endif/);
    expect(withoutComments).toMatch(
      /#ifdef SURFACE_DIFFUSE_TRANSMISSION\s+diffuseTransmission : vec4<f32>,\s+#endif/,
    );
    expect(withoutComments).toMatch(
      /#ifdef SUBSURFACE_SHADING_MODEL\s+subsurface : vec4<f32>,\s+#endif/,
    );
    expect(surfaceSource).toContain(
      'SurfaceData(vec3<f32>(0.0), input.viewDirectionWS, 0.0, 1.0, emissive, 0.0, opacity, 0.0, 0.0,',
    );
    expect(defaultSource).toMatch(
      /coverage\.clipThreshold,\s*0\.0,\s*#ifdef EYE_SHADING_MODEL\s+vec4f\(plane, mask\),\s*#endif\s*#ifdef HAIR_SHADING_MODEL\s+vec3f\(0\.0\),\s*#endif\s*#ifdef THIN_TRANSLUCENT\s+vec4f\(1\.0\),\s*#endif\s*#ifdef SUBSURFACE_SHADING_MODEL\s+vec4f\(1\.0\),\s*#endif\s*\);/,
    );
  });

  it('keeps the default evaluator in the same Surface ABI family', () => {
    expect(defaultSource).toContain(
      '#define_import_path forgeax_material::default_standard_surface',
    );
    expect(defaultSource).toMatch(
      /fn\s+evaluate_surface\s*\(input\s*:\s*SurfaceInput\s*\)\s*->\s*SurfaceData/,
    );
    expect(defaultSource).toContain('input.vertexNormalWS');
    expect(defaultSource).not.toMatch(/@(fragment|vertex|compute)|@(group|binding)\s*\(/);
  });
});
