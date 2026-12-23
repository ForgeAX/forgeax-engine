// UE 5.9 SMAA Edge Detection Pass (Color & Luminance modes with local contrast adaptation).
// Ported from UE 5.9 SMAA.ush / SMAAEdgeDetectionShader.usf (SMAA v2.8, MIT license).
// See packages/shader/NOTICE for SMAA license attribution.

struct SmaaParams {
  // xy = (1 / width, 1 / height), zw = (width, height)
  rtMetrics: vec4<f32>,
  // x = threshold, y = maxSearchSteps, z = maxSearchStepsDiag, w = cornerRoundingNorm
  quality: vec4<f32>,
  // x = edgeMode (0 = Color, 1 = Luminance), y = enableDiag, z = enableCorner, w = localContrastAdaptationFactor
  flags: vec4<f32>,
  // subsampleIndices for AreaTex row selection (vec4(0.0) for SMAA 1x)
  subsampleIndices: vec4<f32>,
};

struct SmaaEdgesVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) offset0: vec4<f32>,
  @location(2) offset1: vec4<f32>,
  @location(3) offset2: vec4<f32>,
};

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var pointSampler: sampler;
@group(0) @binding(2) var<uniform> params: SmaaParams;

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> SmaaEdgesVsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  let pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  let uv = vec2<f32>(p.x, 1.0 - p.y);

  // UE 5.9 SMAAEdgeDetectionVS
  let m = params.rtMetrics.xyxy;
  let offset0 = m * vec4<f32>(-1.0, 0.0, 0.0, -1.0) + uv.xyxy;
  let offset1 = m * vec4<f32>( 1.0, 0.0, 0.0,  1.0) + uv.xyxy;
  let offset2 = m * vec4<f32>(-2.0, 0.0, 0.0, -2.0) + uv.xyxy;
  return SmaaEdgesVsOut(pos, uv, offset0, offset1, offset2);
}

fn smaaSampleColorPoint(uv: vec2<f32>) -> vec3<f32> {
  return textureSampleLevel(colorTex, pointSampler, uv, 0.0).rgb;
}

fn smaaMaxChannel(c: vec3<f32>) -> f32 {
  return max(max(c.r, c.g), c.b);
}

@fragment
fn fs_main(in: SmaaEdgesVsOut) -> @location(0) vec4<f32> {
  let threshold = vec2<f32>(params.quality.x, params.quality.x);
  let contrastFactor = params.flags.w;
  var edges: vec2<f32>;

  if (params.flags.x < 0.5) {
    // UE 5.9 SMAAColorEdgeDetectionPS (default EdgeMode = 0)
    let C = smaaSampleColorPoint(in.uv);
    let Cleft = smaaSampleColorPoint(in.offset0.xy);
    let Ctop = smaaSampleColorPoint(in.offset0.zw);

    var delta: vec4<f32>;
    delta.x = smaaMaxChannel(abs(C - Cleft));
    delta.y = smaaMaxChannel(abs(C - Ctop));

    edges = step(threshold, delta.xy);
    if (dot(edges, vec2<f32>(1.0, 1.0)) == 0.0) {
      discard;
    }

    let Cright = smaaSampleColorPoint(in.offset1.xy);
    let Cbottom = smaaSampleColorPoint(in.offset1.zw);
    delta.z = smaaMaxChannel(abs(C - Cright));
    delta.w = smaaMaxChannel(abs(C - Cbottom));

    var maxDelta = max(delta.xy, delta.zw);

    let Cleftleft = smaaSampleColorPoint(in.offset2.xy);
    let Ctoptop = smaaSampleColorPoint(in.offset2.zw);
    delta.z = smaaMaxChannel(abs(C - Cleftleft));
    delta.w = smaaMaxChannel(abs(C - Ctoptop));

    maxDelta = max(maxDelta, delta.zw);
    let finalDelta = max(maxDelta.x, maxDelta.y);

    // Local contrast adaptation
    edges *= step(vec2<f32>(finalDelta, finalDelta), contrastFactor * delta.xy);
  } else {
    // UE 5.9 SMAALumaEdgeDetectionPS (EdgeMode = 1)
    let weights = vec3<f32>(0.2126, 0.7152, 0.0722);
    let L = dot(smaaSampleColorPoint(in.uv), weights);
    let Lleft = dot(smaaSampleColorPoint(in.offset0.xy), weights);
    let Ltop = dot(smaaSampleColorPoint(in.offset0.zw), weights);

    var delta: vec4<f32>;
    delta.x = abs(L - Lleft);
    delta.y = abs(L - Ltop);

    edges = step(threshold, delta.xy);
    if (dot(edges, vec2<f32>(1.0, 1.0)) == 0.0) {
      discard;
    }

    let Lright = dot(smaaSampleColorPoint(in.offset1.xy), weights);
    let Lbottom = dot(smaaSampleColorPoint(in.offset1.zw), weights);
    delta.z = abs(L - Lright);
    delta.w = abs(L - Lbottom);

    var maxDelta = max(delta.xy, delta.zw);

    let Lleftleft = dot(smaaSampleColorPoint(in.offset2.xy), weights);
    let Ltoptop = dot(smaaSampleColorPoint(in.offset2.zw), weights);
    delta.z = abs(Lleft - Lleftleft);
    delta.w = abs(Ltop - Ltoptop);

    maxDelta = max(maxDelta, delta.zw);
    let finalDelta = max(maxDelta.x, maxDelta.y);

    // Local contrast adaptation
    edges *= step(vec2<f32>(finalDelta, finalDelta), contrastFactor * delta.xy);
  }

  if (dot(edges, vec2<f32>(1.0, 1.0)) == 0.0) {
    discard;
  }

  return vec4<f32>(edges, 0.0, 0.0);
}
