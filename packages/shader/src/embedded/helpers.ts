export {
  type ComposeWgslOptions,
  composeWgslModules,
  joinWgsl,
  preprocessWgsl,
  preprocessWgslDefines,
  shaderSection,
  stripShaderDirectives,
  type WgslDefines,
  withoutImportPath,
} from '../wgsl-slice-helpers.js';

export const FULLSCREEN_TRIANGLE_HEADER_WGSL = /* wgsl */ `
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

export interface SurfaceV1PreambleSwitches {
  readonly diffuseTransmission?: boolean | undefined;
  readonly eye?: boolean | undefined;
  readonly hair?: boolean | undefined;
  readonly thinTranslucent?: boolean | undefined;
  readonly subsurface?: boolean | undefined;
  readonly instancePayload?: boolean | undefined;
  readonly fragmentDerivatives?: boolean | undefined;
}
