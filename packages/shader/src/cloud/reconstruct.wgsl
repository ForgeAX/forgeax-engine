#define_import_path forgeax_cloud::reconstruct

struct CloudReconstructionSample {
  far: vec4f,
  near: vec4f,
  depthMeters: vec4f,
}

// The caller reconstructs a world point from the meter-valued representative distance.
// An invalid homogeneous result deliberately returns an out-of-bounds UV for cold fill.
fn cloud_history_uv(worldPositionMeters: vec3f, previousViewProjection: mat4x4f) -> vec2f {
  let clip = previousViewProjection * vec4f(worldPositionMeters, 1.0);
  if (clip.w <= 0.0) { return vec2f(-1.0); }
  return vec2f(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
}

fn cloud_reconstruct_sample(
  current: CloudReconstructionSample,
  history: CloudReconstructionSample,
  pixel: vec2u,
  pixelOffset: vec2u,
  historyUv: vec2f,
  historyValid: bool,
  currentExposure: f32,
  historyExposure: f32,
  minimumReprojectionDistanceMeters: f32,
  disableDisocclusionDistanceMeters: f32,
) -> CloudReconstructionSample {
  let n = current.depthMeters;
  let h = history.depthMeters;
  let phaseSample = all((pixel % vec2u(2u)) == pixelOffset);
  let validUv = all(historyUv > vec2f(0.0)) && all(historyUv < vec2f(1.0));
  let applyDisocclusion = any(n.yzw < vec3f(disableDisocclusionDistanceMeters)) ||
    any(h.yzw < vec3f(disableDisocclusionDistanceMeters));
  let depthEdge = abs(n.z - n.w) > 2000.0 && abs(n.z - n.y) < abs(n.w - n.y);
  let rejectDepth = (applyDisocclusion && (depthEdge || abs(h.y - n.y) > 2000.0)) || abs(n.z - h.z) > 1000.0;
  if (!historyValid || phaseSample || !validUv || n.x < minimumReprojectionDistanceMeters || rejectDepth) {
    return current;
  }
  let exposure = vec4f(vec3f(currentExposure / historyExposure), 1.0);
  return CloudReconstructionSample(history.far * exposure, history.near * exposure, h);
}

// Phase-aligned bilinear UV into the quarter-res trace target: texel `coord` was traced at
// half-res pixel `coord * 2 + phase` (`(coord * 2 + phase + 0.5) / (traceSize * 2)`), so shifting
// by `(0.5 - phase)` ensures the active phase pixel samples `coord` at its exact texel center
// while the remaining 3 pixels of the 2x2 quad interpolate continuously across neighbors.
fn cloud_reconstruct_phase_uv(pixel: vec2u, phase: vec2u, traceSize: vec2i) -> vec2f {
  return clamp(
    (vec2f(pixel) - vec2f(phase) + vec2f(1.0)) / vec2f(max(traceSize * 2, vec2i(1))),
    vec2f(0.0),
    vec2f(1.0),
  );
}

// UE 5.9-aligned coherent cloud reconstruction: preserves full 4-frame sub-pixel detail on dense
// clouds while stabilizing thin/wispy low-opacity puffs across the 2x2 half-res quad so non-TAA
// paths (SMAA/FXAA) do not exhibit a 2x2 checkerboard when raymarch jitter or disocclusion occurs.
fn cloud_reconstruct_coherent_sample(
  current: CloudReconstructionSample,
  history: CloudReconstructionSample,
  pixel: vec2u,
  pixelOffset: vec2u,
  historyUv: vec2f,
  historyValid: bool,
  currentExposure: f32,
  historyExposure: f32,
  minimumReprojectionDistanceMeters: f32,
  disableDisocclusionDistanceMeters: f32,
) -> CloudReconstructionSample {
  let n = current.depthMeters;
  let h = history.depthMeters;
  let phaseSample = all((pixel % vec2u(2u)) == pixelOffset);
  let validUv = all(historyUv > vec2f(0.0)) && all(historyUv < vec2f(1.0));
  let applyDisocclusion = any(n.yzw < vec3f(disableDisocclusionDistanceMeters)) ||
    any(h.yzw < vec3f(disableDisocclusionDistanceMeters));
  let depthEdge = abs(n.z - n.w) > 2000.0 && abs(n.z - n.y) < abs(n.w - n.y);
  let rejectDepth = (applyDisocclusion && (depthEdge || abs(h.y - n.y) > 2000.0)) || abs(n.z - h.z) > 1000.0;
  if (!historyValid || !validUv || n.x < minimumReprojectionDistanceMeters || rejectDepth) {
    return current;
  }
  let exposure = vec4f(vec3f(currentExposure / historyExposure), 1.0);
  let histFar = history.far * exposure;
  let histNear = history.near * exposure;
  let minTrans = min(current.far.a, histFar.a);
  let thinWeight = smoothstep(0.45, 0.96, minTrans);
  if (phaseSample) {
    let stabilize = thinWeight * 0.65;
    return CloudReconstructionSample(
      mix(current.far, histFar, stabilize),
      mix(current.near, histNear, stabilize),
      n,
    );
  }
  let followCurrent = thinWeight * 0.25;
  return CloudReconstructionSample(
    mix(histFar, current.far, followCurrent),
    mix(histNear, current.near, followCurrent),
    mix(h, n, followCurrent),
  );
}
