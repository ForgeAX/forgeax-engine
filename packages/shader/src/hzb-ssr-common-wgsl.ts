// Shared WGSL preprocessing helpers for HZB, SSR, and SSAO/GTAO modules.
import commonSource from './common.wgsl?raw';
import depthPyramidSampleSource from './depth-pyramid-sample.wgsl?raw';
import sceneTemporalSource from './scene-temporal.wgsl?raw';
import standardGBufferSource from './standard-gbuffer.wgsl?raw';

export function preprocessWgsl(
  source: string,
  defines: Readonly<Record<string, boolean>> = {},
): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  let inMultilineImport = false;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (inMultilineImport) {
      if (trimmed.includes('}')) inMultilineImport = false;
      continue;
    }
    if (trimmed.startsWith('#define_import_path')) {
      continue;
    }
    if (trimmed.startsWith('#import')) {
      if (trimmed.includes('{') && !trimmed.includes('}')) inMultilineImport = true;
      continue;
    }
    if (trimmed.startsWith('#if ')) {
      const expr = trimmed.slice(4).trim();
      const negated = expr.startsWith('!');
      const key = negated ? expr.slice(1).trim() : expr;
      const val = Boolean(defines[key]);
      stack.push(negated ? !val : val);
      continue;
    }
    if (trimmed.startsWith('#ifdef ')) {
      const key = trimmed.slice(7).trim();
      stack.push(Boolean(defines[key]));
      continue;
    }
    if (trimmed.startsWith('#ifndef ')) {
      const key = trimmed.slice(8).trim();
      stack.push(!defines[key]);
      continue;
    }
    if (trimmed === '#else') {
      if (stack.length > 0) stack[stack.length - 1] = !stack[stack.length - 1];
      continue;
    }
    if (trimmed === '#endif') {
      stack.pop();
      continue;
    }
    if (stack.every(Boolean)) {
      out.push(line);
    }
  }
  return out.join('\n');
}

export function wgslSection(source: string, startMarker: string, endMarker?: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`hzb-ssr-ssao-wgsl: missing start marker "${startMarker}"`);
  }
  if (endMarker === undefined) return source.slice(start);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) {
    throw new Error(`hzb-ssr-ssao-wgsl: missing end marker "${endMarker}" after "${startMarker}"`);
  }
  return source.slice(start, end);
}

export function stripBindings(wgsl: string): string {
  return wgsl.replace(/^@group\(\d+\)\s+@binding\(\d+\)\s+var[^\n]*\n/gm, '');
}

export const DEPTH_PYRAMID_SAMPLE_BODY = preprocessWgsl(depthPyramidSampleSource);
export const SCENE_TEMPORAL_BODY = preprocessWgsl(sceneTemporalSource);
export const STANDARD_GBUFFER_V2_BODY = preprocessWgsl(standardGBufferSource).replace(
  /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
  'const standardSceneNormalLayout : u32 = 1u;',
);
export const FULLSCREEN_COMMON_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}
`;

export const COMMON_RECONSTRUCT_DEPTH_WGSL = wgslSection(
  preprocessWgsl(commonSource),
  'struct ReconstructedDepthSurface {',
  'fn sampleMaterialTextureLinear(',
);

export const COMMON_SSR_HELPERS_WGSL = wgslSection(
  preprocessWgsl(commonSource),
  'fn screenSpaceReflectionRoughnessFade(',
  'struct Mesh {',
);

// ---------------------------------------------------------------------------
