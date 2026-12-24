
__FX_TPL_0__
__FX_TPL_1__
__FX_TPL_2__

struct ForwardContactView {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  lightDirRayLen : vec4<f32>, // xyz = directional light dir, w = contact ray length
  temporalProjection : vec4<f32>, // x = near, y = far, z = orthographic, w = unused
};

@group(0) @binding(0) var<uniform> view : ForwardContactView;
@group(1) @binding(0) var sceneDepth : texture_depth_2d;
@group(1) @binding(1) var<uniform> frame : vec4<f32>;
@group(1) @binding(3) var capsules : texture_2d<f32>;
@group(1) @binding(4) var capsuleTiles : texture_2d<u32>;

const CONTACT_SHADOW_MAX_STEPS : f32 = 8.0;

fn contactShadowLinearDepth(value : f32, near : f32, far : f32, orthographic : bool) -> f32 {
  return select(near / max(value + (1.0 - value) * (near / far), 1e-7), far - value * (far - near), orthographic);
}

struct ContactShadowHit {
  pixel : vec2<i32>,
  visibility : f32,
};

fn traceDirectionalContactShadow(
  position : vec3<f32>,
  normal : vec3<f32>,
  originPixel : vec2<i32>,
  temporalPhase : f32,
) -> ContactShadowHit {
  let miss = ContactShadowHit(vec2<i32>(0), 1.0);
  let rayLength = view.lightDirRayLen.w;
  if (rayLength <= 0.0) { return miss; }
  let toLight = normalize(-view.lightDirRayLen.xyz);
  if (dot(normal, toLight) <= 0.0) { return miss; }
  let near = view.temporalProjection.x;
  let far = view.temporalProjection.y;
  let orthographic = view.temporalProjection.z > 0.5;
  let origin = position + normal * (0.001 * abs((view.worldViewProj * vec4<f32>(position, 1.0)).w));
  let clipStart = view.worldViewProj * vec4<f32>(origin, 1.0);
  var clipEnd = view.worldViewProj * vec4<f32>(origin + toLight * rayLength, 1.0);
  let minW = near * 0.5;
  if (!orthographic && clipEnd.w < minW) {
    clipEnd = mix(clipStart, clipEnd, (clipStart.w - minW) / max(clipStart.w - clipEnd.w, 1e-6));
  }
  let dims = vec2<f32>(textureDimensions(sceneDepth));
  let screenStart = clipStart.xy / clipStart.w;
  let screenEnd = clipEnd.xy / clipEnd.w;
  let pixelSpan = length((screenEnd - screenStart) * dims * 0.5);
  if (pixelSpan < 1.5) { return miss; }
  let steps = clamp(ceil(pixelSpan / 4.0), 3.0, CONTACT_SHADOW_MAX_STEPS);
  let noiseCoord = vec2<f32>(originPixel) + 5.588238 * temporalPhase;
  let jitter = fract(52.9829189 * fract(dot(noiseCoord, vec2<f32>(0.06711056, 0.00583715))));
  let startDistance = select(clipStart.w, contactShadowLinearDepth(clipStart.z / clipStart.w, near, far, true), orthographic);
  let endDistance = select(clipEnd.w, contactShadowLinearDepth(clipEnd.z / clipEnd.w, near, far, true), orthographic);
  let thickness = max(abs(endDistance - startDistance) / steps * 2.0, rayLength * 0.25) + startDistance * 0.002;
  for (var i = 0.0; i < steps; i += 1.0) {
    let t = (i + jitter) / steps;
    let clip = mix(clipStart, clipEnd, t);
    let ndc = clip.xyz / clip.w;
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (any(uv < vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { break; }
    let pixel = vec2<i32>(uv * dims);
    if (all(pixel == originPixel)) { continue; }
    let sceneDepthValue = textureLoad(sceneDepth, pixel, 0);
    if (sceneDepthValue <= 0.0) { continue; }
    let sceneDistance = contactShadowLinearDepth(sceneDepthValue, near, far, orthographic);
    let rayDistance = select(clip.w, contactShadowLinearDepth(ndc.z, near, far, true), orthographic);
    let delta = rayDistance - sceneDistance;
    if (delta > 0.0 && delta < thickness) {
      return ContactShadowHit(pixel, t * t);
    }
  }
  return miss;
}

fn capsuleTexel(index : u32) -> vec4<f32> {
  let width = textureDimensions(capsules).x;
  return textureLoad(capsules, vec2<i32>(i32(index % width), i32(index / width)), 0);
}

fn capsuleTileWord(index : u32) -> u32 {
  let width = textureDimensions(capsuleTiles).x;
  let texel = index / 4u;
  return textureLoad(capsuleTiles, vec2<i32>(i32(texel % width), i32(texel / width)), 0)[index % 4u];
}

fn capsuleShadow(position : vec3<f32>, pixel : vec2<i32>) -> f32 {
  if (frame.z <= 0.0) { return 1.0; }
  let tile = vec2<u32>(pixel) / 16u;
  let header = capsuleTileWord(tile.y * u32(frame.w) + tile.x);
  let count = min(header & 63u, 32u);
  let offset = header >> 6u;
  let toLight = normalize(-view.lightDirRayLen.xyz);
  var visibility = 1.0;
  for (var i = 0u; i < count; i++) {
    let index = capsuleTileWord(offset + i) * 2u;
    let start = capsuleTexel(index);
    let end = capsuleTexel(index + 1u);
    visibility *= capsuleVisibility(position, toLight, start.xyz, start.w, end.xyz, end.w, frame.z);
    if (visibility <= 0.001) { break; }
  }
  return visibility;
}

@vertex fn vs_main(@builtin(vertex_index) index : u32) -> FullscreenOutput {
  return fullscreen_triangle(index);
}

@fragment fn fs_main(input : FullscreenOutput) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(input.position.xy);
  let depth = textureLoad(sceneDepth, pixel, 0);
  if (depth <= 0.0) { return vec4<f32>(1.0); }
  if (frame.y > 0.0) {
    let fallback = depthSurfaceCameraFacing(view.worldViewProj, view.temporalProjection.z > 0.5);
    let surface = reconstructDepthSurface(sceneDepth, pixel, depth, view.inverseViewProj, fallback);
    let contact = traceDirectionalContactShadow(surface.position, surface.normal, pixel, frame.x);
    return vec4<f32>(capsuleShadow(surface.position, pixel) * contact.visibility);
  }
  let position = depthSurfacePosition(vec2<f32>(pixel),
    1.0 / vec2<f32>(textureDimensions(sceneDepth)), depth, view.inverseViewProj);
  return vec4<f32>(capsuleShadow(position, pixel));
}
