
struct PunctualProjectionVertex {
  @builtin(position) position : vec4<f32>,
  @location(0) @interpolate(flat) lightSlot : u32,
};

@vertex fn vs_punctual(@builtin(vertex_index) index : u32,
    @builtin(instance_index) slot : u32) -> PunctualProjectionVertex {
  let clip = fullscreen_triangle(index).position;
  return PunctualProjectionVertex(vec4<f32>(clip.xy, 1.0, 1.0), slot);
}

// Reverse-Z shadow frustum proxy winding (forward-directional-shadow.wgsl).
const shadowFrustumTriangles = array<u32, 36>(
  0u, 2u, 1u, 1u, 2u, 3u, 4u, 5u, 6u, 5u, 7u, 6u,
  0u, 1u, 4u, 1u, 5u, 4u, 2u, 6u, 3u, 3u, 6u, 7u,
  0u, 4u, 2u, 2u, 4u, 6u, 1u, 3u, 5u, 3u, 7u, 5u,
);

@vertex fn vs_spot_volume(@builtin(vertex_index) index : u32,
    @builtin(instance_index) slot : u32) -> PunctualProjectionVertex {
  let corner = shadowFrustumTriangles[index];
  let tile = lights[slot].metadata.y & 3u;
  let shadowClip = vec4<f32>(f32(corner & 1u) * 2.0 - 1.0,
    f32((corner >> 1u) & 1u) * 2.0 - 1.0, f32(corner >> 2u), 1.0);
  let clip = screenToShadow.spotVolume[tile] * shadowClip;
  return PunctualProjectionVertex(clip, slot);
}

__FX_TPL_0__

@vertex fn vs_point_volume(@builtin(vertex_index) index : u32,
    @builtin(instance_index) slot : u32) -> PunctualProjectionVertex {
  let light = lights[slot];
  let n = SPHERE_PROXY[SPHERE_PROXY_TRIANGLES[index]];
  let world = light.position.xyz + (0.662 * inverseSqrt(max(light.position.w, 1e-12))) * n;
  let clip = view.worldViewProj * vec4<f32>(world, 1.0);
  return PunctualProjectionVertex(clip, slot);
}

fn punctualRangeReaches(lightPos : vec3<f32>, worldPos : vec3<f32>, invRangeSquared : f32) -> bool {
  let toLight = lightPos - worldPos;
  let dSquared = max(dot(toLight, toLight), 1e-4);
  return !(dSquared * invRangeSquared >= 1.0);
}

fn spotConeReaches(lightPos : vec3<f32>, lightDir : vec3<f32>, cosInner : f32, cosOuter : f32,
    worldPos : vec3<f32>) -> bool {
  let l = normalize(lightPos - worldPos);
  let cosTheta = dot(l, -normalize(lightDir));
  return smoothstep(cosOuter, max(cosInner, cosOuter + 1e-5), cosTheta) > 0.0;
}

struct PunctualReceiver {
  clip : vec4<f32>,
  position : vec3<f32>,
  covered : bool,
};

fn punctualReceiver(in : PunctualProjectionVertex, light : DirectLightSlot) -> PunctualReceiver {
  let depth = textureLoad(sceneDepth, vec2<i32>(in.position.xy), 0);
  if (depth <= 0.0) { return PunctualReceiver(vec4<f32>(0.0), vec3<f32>(0.0), false); }
  let clip = receiverClip(in.position.xy, depth);
  let homogeneous = view.inverseViewProj * clip;
  let position = homogeneous.xyz / homogeneous.w;
  return PunctualReceiver(clip, position,
    punctualRangeReaches(light.position.xyz, position, light.position.w));
}

fn spotReceiver(in : PunctualProjectionVertex, light : DirectLightSlot) -> PunctualReceiver {
  var receiver = punctualReceiver(in, light);
  if (!receiver.covered) { return receiver; }
  receiver.covered = spotConeReaches(light.position.xyz, light.direction.xyz,
    light.colorTimesIntensity.w, light.direction.w, receiver.position);
  return receiver;
}
