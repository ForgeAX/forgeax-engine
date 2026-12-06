#define_import_path forgeax_view::light_function_atlas_debug_pip

// Zero-copy GPU debug Picture-in-Picture overlay for the live Light Function Atlas.
// Draws a 2-triangle quad (draw(6, 1, 0, 0), no vertex buffer) directly into
// the output color attachment using normalized screen UV coordinates.
struct LightFunctionAtlasDebugPipParams {
  // xy = normalized top-left corner in screen UV [0, 1] (0,0 = top-left)
  // zw = normalized width and height in screen UV [0, 1]
  rectUv     : vec4<f32>,
  // x = edgeSize (e.g. 4.0 for 4x4 grid)
  // y = formatFlags (0 = rgba8 sqrt, 1 = r8 sqrt, 2 = rgba16f linear)
  // z = gridLineOpacity (0.0 disables grid overlay)
  // w = encodeSrgb (0.0 = linear output, > 0.5 = apply sRGB OETF)
  gridFormat : vec4<f32>,
};

@group(0) @binding(0) var<uniform> pipParams : LightFunctionAtlasDebugPipParams;
@group(0) @binding(1) var pipAtlasTexture : texture_2d<f32>;
@group(0) @binding(2) var pipAtlasSampler : sampler;

struct LightFunctionPipVertexOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv             : vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex : u32) -> LightFunctionPipVertexOutput {
  var quadUvs = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let localUv = quadUvs[vertexIndex];
  let screenUv = pipParams.rectUv.xy + localUv * pipParams.rectUv.zw;
  let ndc = vec2<f32>(screenUv.x * 2.0 - 1.0, 1.0 - screenUv.y * 2.0);
  var out : LightFunctionPipVertexOutput;
  out.position = vec4<f32>(ndc, 0.0, 1.0);
  out.uv = localUv;
  return out;
}

fn pipLinearToSrgb(color : vec3<f32>) -> vec3<f32> {
  let safe = max(color, vec3<f32>(0.0));
  let high = pow(safe, vec3<f32>(0.41666)) * vec3<f32>(1.055) - vec3<f32>(0.055);
  let low = safe * vec3<f32>(12.92);
  return select(high, low, safe <= vec3<f32>(0.0031308));
}

@fragment
fn fs_main(in : LightFunctionPipVertexOutput) -> @location(0) vec4<f32> {
  // Compute derivatives in uniform control flow for strict WGSL uniformity.
  let borderFw = max(fwidth(in.uv), vec2<f32>(1e-4));
  let raw = textureSampleLevel(pipAtlasTexture, pipAtlasSampler, in.uv, 0.0);
  let formatFlags = u32(round(pipParams.gridFormat.y));
  var linearColor : vec3<f32>;
  if (formatFlags == 1u) {
    let r = raw.r;
    linearColor = vec3<f32>(r * r);
  } else if (formatFlags == 2u) {
    // Soft-compress HDR values above 1.0 so peaks remain visible in the preview.
    let hdr = max(raw.rgb, vec3<f32>(0.0));
    linearColor = hdr / (vec3<f32>(1.0) + max(hdr - vec3<f32>(1.0), vec3<f32>(0.0)));
  } else {
    linearColor = raw.rgb * raw.rgb;
  }

  var color = select(
    clamp(linearColor, vec3<f32>(0.0), vec3<f32>(1.0)),
    clamp(pipLinearToSrgb(linearColor), vec3<f32>(0.0), vec3<f32>(1.0)),
    pipParams.gridFormat.w > 0.5,
  );

  let gridOpacity = clamp(pipParams.gridFormat.z, 0.0, 1.0);
  if (gridOpacity > 0.0) {
    let edge = max(pipParams.gridFormat.x, 1.0);
    let cellCoord = in.uv * edge;
    let distToGrid = min(fract(cellCoord), vec2<f32>(1.0) - fract(cellCoord));
    let fw = borderFw * edge;
    let gridLine = 1.0 - min(
      smoothstep(0.0, fw.x * 1.25, distToGrid.x),
      smoothstep(0.0, fw.y * 1.25, distToGrid.y),
    );
    let borderDist = min(in.uv, vec2<f32>(1.0) - in.uv);
    let borderLine = 1.0 - min(
      smoothstep(0.0, borderFw.x * 1.5, borderDist.x),
      smoothstep(0.0, borderFw.y * 1.5, borderDist.y),
    );
    let lineMask = max(gridLine * gridOpacity, borderLine * min(gridOpacity * 1.5, 0.85));
    color = mix(color, vec3<f32>(0.85, 0.9, 1.0), lineMask);
  }

  return vec4<f32>(color, 1.0);
}
