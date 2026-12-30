#define_import_path forgeax_ssr::ray
#import forgeax_view::common::{View}
#import forgeax_depth_pyramid::sample::{depthPyramidViewportCell, depthPyramidViewportCells, linearizeViewDepth, projectViewDepth}

struct SsrRayHit {
  uv: vec2f,
  depth: f32,
  found: bool,
};

fn ssrVignette(uv: vec2f) -> f32 {
  let border = saturate(abs(uv * 2.0 - 1.0) * 5.0 - 4.0);
  return saturate(1.0 - dot(border, border));
}

fn ssrClipUv(clip: vec4f) -> vec2f {
  return clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
}

// Correlate the pixel and submitted temporal sample, but decorrelate the
// samples within a pixel. Temporal phase zero always takes the mirror ray.
fn ssrRandomBits(value: u32) -> u32 {
  let state = value * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

// Step offset of a temporal view's march. Interleaved gradient noise of the
// pixel spreads fixed-step bands under the main AA; the golden-ratio step of
// the temporal phase (32-bit fixed point, exact for every phase) rotates it
// each frame, so every pixel's offsets are low-discrepancy in time and share
// one temporal mean. A short repeating cycle instead leaves each pixel a fixed
// subset whose mean follows the noise pattern: a still checker grain.
fn ssrStepOffset(pixel: vec2f, phase: f32) -> f32 {
  let gradient = fract(52.9829189 * fract(dot(pixel, vec2f(0.06711056, 0.00583715))));
  let rotation = f32((u32(phase) * 2654435769u) >> 8u) / 16777216.0;
  return fract(gradient + rotation) - 0.5;
}

fn ssrReflectionDirection(
  normal: vec3f, toCamera: vec3f, roughness: f32, pixel: vec2u, phase: u32, ray: u32,
) -> vec3f {
  if (phase == 0u || roughness < 0.1) {
    return reflect(-toCamera, normal);
  }

  let seed = ssrRandomBits(pixel.x ^ ssrRandomBits(pixel.y) ^ ssrRandomBits(phase * 16u + ray));
  let sample = vec2f(f32(seed & 65535u), f32(seed >> 16u)) / 65536.0;
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(normal.z) > 0.99);
  let tangent = normalize(cross(up, normal));
  let bitangent = cross(normal, tangent);
  let view = vec3f(dot(tangent, toCamera), dot(bitangent, toCamera), max(dot(normal, toCamera), 0.0));
  let alpha = roughness * roughness;
  let stretchedView = normalize(vec3f(alpha * view.xy, view.z));

  // Sample the GGX visible-normal distribution on a spherical cap in the
  // stretched frame, then transform the microfacet back into world space.
  let phi = 6.28318530718 * sample.x;
  let capZ = 1.0 - sample.y * (1.0 + stretchedView.z);
  let capRadius = sqrt(max(0.0, 1.0 - capZ * capZ));
  let halfStretched = stretchedView + vec3f(cos(phi) * capRadius, sin(phi) * capRadius, capZ);
  let halfLocal = normalize(vec3f(alpha * halfStretched.xy, max(0.0, halfStretched.z)));
  let halfWorld = tangent * halfLocal.x + bitangent * halfLocal.y + normal * halfLocal.z;
  return reflect(-toCamera, halfWorld);
}

fn ssrCrossingFraction(previousGap: f32, currentGap: f32) -> f32 {
  let denominator = previousGap - currentGap;
  // A ray entering tolerance from behind selects the later sample.
  return saturate(select(1.0, previousGap / denominator, abs(denominator) > 1e-8));
}

// Binary-search halvings of the bracketing march step. Each halves the hit
// interval; six take a 64-pixel step below one pixel before the final secant.
const SSR_REFINE_STEPS: u32 = 6u;

// One screen-space march in reverse device Z: start, per-step delta, depth
// tolerance and the hierarchy schedule. The marches below share it.
struct SsrMarch {
  valid: bool,
  start: vec3f,
  step: vec3f,
  tolerance: f32,
  offset: f32,
  lastLevel: u32,
  increment: f32,
};

fn ssrMarch(
  pyramid: texture_2d<f32>, view: View, size: vec2u, origin: vec3f, direction: vec3f,
  roughness: f32, stepCount: u32,
) -> SsrMarch {
  var march: SsrMarch;
  let startClip = view.worldViewProj * vec4f(origin, 1.0);
  if (!(startClip.w > 0.0 && startClip.z > 0.0 && startClip.z <= startClip.w && view.ssrParams.x > 0.0)) {
    return march;
  }
  let projection = view.temporalProjection;
  let start = startClip.xyz / startClip.w;
  let distance = linearizeViewDepth(start.z, projection);
  // extends the projected ray to the viewport edge. Here the authored
  // world-space maximum also bounds that extension.
  let travel = view.ssrParams.x;
  let delta = view.worldViewProj * vec4f(direction * travel, 0.0);
  // Keep the projected endpoint on the near side of neither the camera nor
  // its near plane; the same homogeneous clip equation also works in ortho.
  let nearSlope = delta.w - delta.z;
  let nearFactor = min(1.0, 0.95 * (startClip.w - startClip.z) / max(-nearSlope, 1e-7));
  let endFactor = select(1.0, nearFactor, nearSlope < 0.0);
  let to = startClip + delta * endFactor;
  let span = to.xyz / to.w - start;
  let edge = (sign(span.xy) - start.xy) /
    select(vec2f(1.0), span.xy, abs(span.xy) > vec2f(1e-7));
  let clip = saturate(min(
    select(1.0, edge.x, abs(span.x) > 1e-7),
    select(1.0, edge.y, abs(span.y) > 1e-7),
  ));
  march.step = span * clip / f32(stepCount);
  if (length(march.step.xy * vec2f(size)) < 0.0625) { return march; }
  let toleranceDistance = min(distance, travel * endFactor);
  let axialDepth = projectViewDepth(distance + toleranceDistance, projection);
  let slope = (start.z - axialDepth) * 4.0 / f32(stepCount);
  march.tolerance = max(select(abs(march.step.z), 0.0, projection.z > 0.5), slope);
  let extent = textureDimensions(pyramid, 0);
  // A complete pyramid's level count can also be derived for WebGL2, which
  // lacks textureQueryLevels in GLSL ES 3.00.
  march.lastLevel = u32(floor(log2(f32(max(extent.x, extent.y)))));
  march.increment = 8.0 * roughness / f32(stepCount);
  // The non-temporal route always uses the same unshifted sample locations.
  let phase = view.ssrQuality.w;
  if (phase > 0.0) {
    let startUv = start.xy * vec2f(0.5, -0.5) + 0.5;
    march.offset = ssrStepOffset(floor(startUv * vec2f(size)), phase);
  }
  march.start = start;
  march.valid = true;
  return march;
}

fn ssrMarchUv(position: vec3f) -> vec2f {
  return position.xy * vec2f(0.5, -0.5) + 0.5;
}

// The coarse depth-pyramid bound of the cell a sample falls in. Mirror rays read
// level 0 (two-pixel cells); rough rays climb with distance as in SSR.
fn ssrCoarseZ(pyramid: texture_2d<f32>, view: View, march: SsrMarch, uv: vec2f, index: u32, size: vec2u) -> f32 {
  let level = min(march.lastLevel, u32(f32(index / 2u) * march.increment + 0.5));
  let cell = depthPyramidViewportCell(uv, pyramid, level, size);
  return projectViewDepth(textureLoad(pyramid, vec2i(cell), level).r, view.temporalProjection);
}

// Behind the sampled surface, by less than twice the tolerance.
fn ssrWithinThickness(gap: f32, tolerance: f32) -> bool {
  return abs(gap + tolerance) < tolerance;
}

// Accept a refined crossing only when the ray is behind the surface by less
// than the authored thickness (metres, ScreenSpaceReflection.thickness), by
// less than the bisected interval itself, or by less than `cellDepth` (see
// ssrPyramidRayCellDepth; zero for a receiver in the traced depth). A ray
// passing behind a thin object, such as a lamp in front of a far wall, then
// misses it instead of picking up its colour in a grainy halo.
fn ssrBehindWithinThickness(view: View, front: vec3f, end: vec3f, sceneZ: f32, cellDepth: f32) -> bool {
  let projection = view.temporalProjection;
  let rayDistance = linearizeViewDepth(end.z, projection);
  let behind = rayDistance - linearizeViewDepth(sceneZ, projection);
  let interval = abs(rayDistance - linearizeViewDepth(front.z, projection));
  return behind >= 0.0 && behind <= max(max(view.ssrParams.y, interval), cellDepth);
}

// The depth the ray travels across the one level-0 pyramid cell ending at
// march parameter `t`. A cell holds one depth, so a ray that meets a
// surface inside the cell is behind that depth by up to this much; for a
// grazing mirror ray, such as the reflection of a far shore across a lake,
// that is metres to tens of metres. Where the ray reaches the surface from
// over a farther one (the lake bed seen through the water) there is no
// in-front sample on the surface to bisect toward, and a thickness in metres
// alone rejects the crossing: the reflection fell back to the sky in a bright
// line along the shore.
fn ssrPyramidRayCellDepth(pyramid: texture_2d<f32>, view: View, march: SsrMarch, t: f32, size: vec2u) -> f32 {
  let cells = depthPyramidViewportCells(pyramid, 0u, size);
  let perT = length(march.step.xy * vec2f(0.5, -0.5) * cells);
  let back = march.start + march.step * max(t - 1.0 / max(perT, 1e-6), 0.0);
  let end = march.start + march.step * t;
  let projection = view.temporalProjection;
  return abs(linearizeViewDepth(end.z, projection) - linearizeViewDepth(back.z, projection));
}

fn ssrMarchHit(march: SsrMarch, t: f32) -> SsrRayHit {
  let hit = march.start + march.step * t;
  return SsrRayHit(ssrMarchUv(hit), hit.z, true);
}

// The finest bound the inline Forward trace owns: depth-pyramid level 0.
fn ssrPyramidFineZ(pyramid: texture_2d<f32>, view: View, uv: vec2f, size: vec2u) -> f32 {
  let cell = depthPyramidViewportCell(uv, pyramid, 0u, size);
  return projectViewDepth(textureLoad(pyramid, vec2i(cell), 0).r, view.temporalProjection);
}

// Full-resolution reverse-Z device depth; zero is the empty background.
fn ssrSceneFineZ(depth: texture_depth_2d, uv: vec2f, size: vec2u) -> f32 {
  let pixel = vec2i(clamp(uv * vec2f(size), vec2f(0.0), vec2f(size - 1u)));
  return textureLoad(depth, pixel, 0);
}

// Same reverse-Z device depth from an r32float opaque raw-depth snapshot.
fn ssrSceneFineRawZ(rawDepth: texture_2d<f32>, uv: vec2f, size: vec2u) -> f32 {
  let pixel = vec2i(clamp(uv * vec2f(size), vec2f(0.0), vec2f(size - 1u)));
  return textureLoad(rawDepth, pixel, 0).r;
}

// The depth the ray travels across one full-resolution screen pixel ending at
// march parameter `t`. Mirrors ssrPyramidRayCellDepth for full-res refinement
// when the receiver (such as SingleLayerWater) is not written into `depth`.
fn ssrSceneRayPixelDepth(view: View, march: SsrMarch, t: f32, size: vec2u) -> f32 {
  let perT = length(march.step.xy * vec2f(0.5, -0.5) * vec2f(size));
  let back = march.start + march.step * max(t - 1.0 / max(perT, 1e-6), 0.0);
  let end = march.start + march.step * t;
  let projection = view.temporalProjection;
  return abs(linearizeViewDepth(end.z, projection) - linearizeViewDepth(back.z, projection));
}

// Fixed-budget screen-space march over the furthest depth hierarchy, refined
// against the pyramid's own level 0. Three sequential non-nested loops run the
// coarse march, the per-cell first-crossing scan and the six bisections so
// register pressure stays low and software Vulkan/SwiftShader compilers avoid
// nested-loop or large-state-machine JIT blowups in Standard/medium shaders.
//
// `receiverInDepth` is false for a medium or water surface drawn over the
// opaque depth it traces. Such a receiver cannot hit itself, so its trace also
// starts at the receiver rather than the first jittered sample (a shore met
// within that offset was skipped), takes any step from in front to behind as a
// candidate however deep (a grazing ray reaches the shore already metres
// behind it), and accepts a crossing within one cell of ray depth. An opaque
// receiver keeps the jittered start and the thickness test alone: it would
// otherwise accept its own grazing surface by the same amounts.
const SSR_CROSSING_SAMPLES: u32 = 32u;
fn traceSsrRay(
  pyramid: texture_2d<f32>, view: View, size: vec2u, origin: vec3f, direction: vec3f,
  roughness: f32, stepCount: u32, receiverInDepth: bool,
) -> SsrRayHit {
  let miss = SsrRayHit(vec2f(0.0), 0.0, false);
  let march = ssrMarch(pyramid, view, size, origin, direction, roughness, stepCount);
  if (!march.valid) { return miss; }
  let startT = max(0.0, march.offset);
  var previous = select(0.0, startT, receiverInDepth);
  var inFront = !receiverInDepth;
  var candFront = 0.0;
  var candBehind = 0.0;
  var foundCand = false;
  for (var index = 0u; index < stepCount; index++) {
    let t = min(f32(stepCount), f32(index + 1u) + march.offset);
    let position = march.start + march.step * t;
    if (!(position.z > 0.0 && position.z <= 1.0)) { break; }
    let uv = ssrMarchUv(position);
    let coarse = ssrCoarseZ(pyramid, view, march, uv, index, size);
    let behindCoarse = coarse > 0.0 && position.z < coarse;
    let inFrontCoarse = coarse <= 0.0 || position.z > coarse;
    let crossed = behindCoarse && inFront && !receiverInDepth;
    if (crossed || (inFront && coarse > 0.0 && ssrWithinThickness(position.z - coarse, march.tolerance))) {
      candFront = previous;
      candBehind = t;
      foundCand = true;
      break;
    }
    inFront = select(inFront || inFrontCoarse, !behindCoarse, !receiverInDepth);
    previous = t;
  }
  if (!foundCand) { return miss; }
  let cells = depthPyramidViewportCells(pyramid, 0u, size);
  let span = length(march.step.xy * vec2f(0.5, -0.5) * cells) * (candBehind - candFront);
  let count = u32(clamp(ceil(span), 1.0, f32(SSR_CROSSING_SAMPLES)));
  var lower = candFront;
  var upper = candBehind;
  for (var sub = 1u; sub <= count; sub++) {
    let t = mix(candFront, candBehind, f32(sub) / f32(count));
    let probe = march.start + march.step * t;
    let fine = ssrPyramidFineZ(pyramid, view, ssrMarchUv(probe), size);
    if (fine > 0.0 && probe.z < fine) { upper = t; break; }
    lower = t;
  }
  for (var refine = 0u; refine < SSR_REFINE_STEPS; refine++) {
    let middle = 0.5 * (lower + upper);
    let probe = march.start + march.step * middle;
    let fine = ssrPyramidFineZ(pyramid, view, ssrMarchUv(probe), size);
    if (fine > 0.0 && probe.z < fine) { upper = middle; } else { lower = middle; }
  }
  let end = march.start + march.step * upper;
  let fine = ssrPyramidFineZ(pyramid, view, ssrMarchUv(end), size);
  let begin = march.start + march.step * lower;
  let cellDepth = select(ssrPyramidRayCellDepth(pyramid, view, march, upper, size), 0.0, receiverInDepth);
  if (fine > 0.0 && end.z < fine && ssrBehindWithinThickness(view, begin, end, fine, cellDepth)) {
    let beginGap = begin.z - ssrPyramidFineZ(pyramid, view, ssrMarchUv(begin), size);
    let hitT = mix(lower, upper, ssrCrossingFraction(beginGap, end.z - fine));
    if (!receiverInDepth || (beginGap > 0.0 && hitT > startT)) {
      return ssrMarchHit(march, hitT);
    }
  }
  return miss;
}

// The screen-space trace: a single flat loop drives the furthest depth-hierarchy
// march (mode 0), full-resolution crossing/substep bracketing (mode 1), and the
// six full-resolution depth bisections (mode 2). Keeping loop nesting at 1
// avoids exponential software-Vulkan shader compile time while preserving exact
// sub-pixel crossing refinement and silhouette accuracy on the shared furthest HZB.
fn traceSsrRayAtDepth(
  pyramid: texture_2d<f32>, depth: texture_depth_2d, view: View, size: vec2u, origin: vec3f,
  direction: vec3f, roughness: f32, stepCount: u32, receiverInDepth: bool,
) -> SsrRayHit {
  let miss = SsrRayHit(vec2f(0.0), 0.0, false);
  let march = ssrMarch(pyramid, view, size, origin, direction, roughness, stepCount);
  if (!march.valid) { return miss; }
  let stepPixels = length(march.step.xy * vec2f(size));
  let stepBoundLevel = min(march.lastLevel, max(1u, u32(ceil(log2(max(2.0, stepPixels)))) - 1u));
  let crossingSubSteps = u32(clamp(ceil(stepPixels / 4.0), 1.0, 8.0));
  let startT = max(0.0, march.offset);
  var previous = select(0.0, startT, receiverInDepth);
  var prevZ = (march.start + march.step * previous).z;
  var inFront = true;
  // An opaque receiver starts on the traced depth surface. Do not arm a
  // thickness crossing until a stepped sample or substep has moved strictly in
  // front of depth (or into empty sky), preventing zero-advance and discrete
  // staircase self-hits while preserving sub-step contact hits ahead of it.
  var seenInFront = !receiverInDepth;
  var lastGap = 0.0;
  var index = 0u;
  var mode = 0u;
  var subStep = 0u;
  var subCount = 3u;
  var subFromHit = false;
  var front = 0.0;
  var behind = 0.0;
  var refineStep = 0u;
  var candPrev = 0.0;
  var candT = 0.0;
  var candCoarse = 0.0;
  var candIndex = 0u;
  var candPos = vec3f(0.0);
  var candLastGap = 0.0;
  var candInFront = false;
  var guard = 0u;
  let maxIters = stepCount * (1u + 8u + SSR_REFINE_STEPS + 1u);
  while (guard < maxIters) {
    guard += 1u;
    if (mode == 0u) {
      if (index >= stepCount) { break; }
      let t = min(f32(stepCount), f32(index + 1u) + march.offset);
      let position = march.start + march.step * t;
      if (!(position.z > 0.0 && position.z <= 1.0)) { break; }
      let uv = ssrMarchUv(position);
      let coarse = ssrCoarseZ(pyramid, view, march, uv, index, size);
      let sample = ssrSceneFineZ(depth, uv, size);
      let behindCoarse = coarse > 0.0 && position.z < coarse;
      let behindSample = sample > 0.0 && position.z < sample;
      let inFrontStep = (coarse <= 0.0 || position.z > coarse) && (sample <= 0.0 || position.z > sample);
      let crossed = !receiverInDepth && inFront && (behindCoarse || behindSample);
      inFront = !(behindCoarse || behindSample);
      let hasCand = crossed ||
        (seenInFront && (
          (coarse > 0.0 && ssrWithinThickness(position.z - coarse, march.tolerance)) ||
          (sample > 0.0 && ssrWithinThickness(position.z - sample, march.tolerance))
        ));
      candPrev = previous;
      candT = t;
      candCoarse = coarse;
      candIndex = index;
      candPos = position;
      candLastGap = lastGap;
      candInFront = inFrontStep;
      if (hasCand) {
        if (!receiverInDepth && crossingSubSteps > 1u) {
          // Scan forward across the coarse step so a foreground silhouette
          // (e.g. torus or pier over a deeper backdrop) is bracketed first.
          subStep = 1u;
          subCount = crossingSubSteps;
          subFromHit = true;
          mode = 1u;
        } else {
          front = previous;
          behind = t;
          refineStep = 0u;
          mode = 2u;
        }
      } else if (!receiverInDepth || roughness < 0.1 || !seenInFront) {
        // A furthest HZB cell containing sky or a deep backdrop has a deep bound
        // and cannot conservatively skip foreground objects; mirror/water rays
        // probe quarter-substeps directly when the coarse step spans several pixels.
        // Opaque rays that have not yet left the receiver depth also scan
        // substeps so contact geometry inside the first step can still be found
        // once a substep emerges in front of depth.
        if (stepPixels > 4.0) {
          subStep = 1u;
          subCount = 4u;
          subFromHit = false;
          mode = 1u;
        } else if (inFrontStep) {
          seenInFront = true;
        }
      } else {
        if (inFrontStep) { seenInFront = true; }
        let midUv = ssrMarchUv(march.start + march.step * (0.5 * (previous + t)));
        let boundCell = depthPyramidViewportCell(midUv, pyramid, stepBoundLevel, size);
        let stepBound = projectViewDepth(
          textureLoad(pyramid, vec2i(boundCell), stepBoundLevel).r, view.temporalProjection,
        );
        if (stepBound > 0.0 && min(prevZ, position.z) < stepBound) {
          subStep = 1u;
          subCount = 4u;
          subFromHit = false;
          mode = 1u;
        }
      }
      lastGap = position.z - coarse;
      previous = t;
      prevZ = position.z;
      index += 1u;
    } else if (mode == 1u) {
      let invSub = 1.0 / f32(subCount);
      let q = mix(candPrev, candT, f32(subStep) * invSub);
      let p = march.start + march.step * q;
      let inBounds = p.z > 0.0 && p.z <= 1.0;
      let s = select(0.0, ssrSceneFineZ(depth, ssrMarchUv(p), size), inBounds);
      let subHit = seenInFront && s > 0.0 && select(
        p.z < s,
        ssrWithinThickness(p.z - s, march.tolerance),
        receiverInDepth,
      );
      if (subHit) {
        front = mix(candPrev, candT, f32(subStep - 1u) * invSub);
        behind = q;
        refineStep = 0u;
        mode = 2u;
      } else {
        if (inBounds && (s <= 0.0 || p.z > s)) {
          seenInFront = true;
        }
        if (subStep + 1u >= subCount) {
          if (subFromHit) {
            front = mix(candPrev, candT, f32(subCount - 1u) * invSub);
            behind = candT;
            refineStep = 0u;
            mode = 2u;
          } else {
            if (candInFront) { seenInFront = true; }
            mode = 0u;
          }
        } else {
          subStep += 1u;
        }
      }
    } else {
      let middle = 0.5 * (front + behind);
      let probe = march.start + march.step * middle;
      let fine = ssrSceneFineZ(depth, ssrMarchUv(probe), size);
      if (fine > 0.0 && probe.z < fine) { behind = middle; } else { front = middle; }
      refineStep += 1u;
      if (refineStep >= SSR_REFINE_STEPS) {
        let end = march.start + march.step * behind;
        let endFine = ssrSceneFineZ(depth, ssrMarchUv(end), size);
        let begin = march.start + march.step * front;
        let pixelDepth = select(ssrSceneRayPixelDepth(view, march, behind, size), 0.0, receiverInDepth);
        if (endFine > 0.0 && end.z < endFine && ssrBehindWithinThickness(view, begin, end, endFine, pixelDepth)) {
          let beginGap = begin.z - ssrSceneFineZ(depth, ssrMarchUv(begin), size);
          let hitT = mix(front, behind, ssrCrossingFraction(beginGap, end.z - endFine));
          if (!receiverInDepth || (beginGap > 0.0 && hitT > startT)) {
            return ssrMarchHit(march, hitT);
          }
        }
        // No full-resolution crossing in this step: keep the coarse crossing the
        // hierarchy alone would report only if the resolved texel still holds
        // geometry (not cleared sky) and passes the same thickness test.
        if (candCoarse > 0.0 && ssrWithinThickness(candPos.z - candCoarse, march.tolerance) &&
            (!receiverInDepth || (candIndex > 0u && candLastGap > 0.0))) {
          let coarseT = f32(candIndex) + ssrCrossingFraction(candLastGap, candPos.z - candCoarse) + march.offset;
          let coarsePos = march.start + march.step * coarseT;
          if ((!receiverInDepth || coarseT > startT) &&
              ssrSceneFineZ(depth, ssrMarchUv(coarsePos), size) > 0.0 &&
              ssrBehindWithinThickness(view, march.start + march.step * candPrev, candPos, candCoarse, 0.0)) {
            return ssrMarchHit(march, coarseT);
          }
        }
        mode = 0u;
      }
    }
  }
  return miss;
}

// Identical full-resolution screen-space march using an r32float opaque raw-depth
// snapshot (used by Deferred SingleLayerWater after water depth is written into
// the main depth target, avoiding a second depth-stencil copy).
fn traceSsrRayAtRawDepth(
  pyramid: texture_2d<f32>, rawDepth: texture_2d<f32>, view: View, size: vec2u, origin: vec3f,
  direction: vec3f, roughness: f32, stepCount: u32, receiverInDepth: bool,
) -> SsrRayHit {
  let miss = SsrRayHit(vec2f(0.0), 0.0, false);
  let march = ssrMarch(pyramid, view, size, origin, direction, roughness, stepCount);
  if (!march.valid) { return miss; }
  let stepPixels = length(march.step.xy * vec2f(size));
  let stepBoundLevel = min(march.lastLevel, max(1u, u32(ceil(log2(max(2.0, stepPixels)))) - 1u));
  let crossingSubSteps = u32(clamp(ceil(stepPixels / 4.0), 1.0, 8.0));
  let startT = max(0.0, march.offset);
  var previous = select(0.0, startT, receiverInDepth);
  var prevZ = (march.start + march.step * previous).z;
  var inFront = true;
  var seenInFront = !receiverInDepth;
  var lastGap = 0.0;
  var index = 0u;
  var mode = 0u;
  var subStep = 0u;
  var subCount = 3u;
  var subFromHit = false;
  var front = 0.0;
  var behind = 0.0;
  var refineStep = 0u;
  var candPrev = 0.0;
  var candT = 0.0;
  var candCoarse = 0.0;
  var candIndex = 0u;
  var candPos = vec3f(0.0);
  var candLastGap = 0.0;
  var candInFront = false;
  var guard = 0u;
  let maxIters = stepCount * (1u + 8u + SSR_REFINE_STEPS + 1u);
  while (guard < maxIters) {
    guard += 1u;
    if (mode == 0u) {
      if (index >= stepCount) { break; }
      let t = min(f32(stepCount), f32(index + 1u) + march.offset);
      let position = march.start + march.step * t;
      if (!(position.z > 0.0 && position.z <= 1.0)) { break; }
      let uv = ssrMarchUv(position);
      let coarse = ssrCoarseZ(pyramid, view, march, uv, index, size);
      let sample = ssrSceneFineRawZ(rawDepth, uv, size);
      let behindCoarse = coarse > 0.0 && position.z < coarse;
      let behindSample = sample > 0.0 && position.z < sample;
      let inFrontStep = (coarse <= 0.0 || position.z > coarse) && (sample <= 0.0 || position.z > sample);
      let crossed = !receiverInDepth && inFront && (behindCoarse || behindSample);
      inFront = !(behindCoarse || behindSample);
      let hasCand = crossed ||
        (seenInFront && (
          (coarse > 0.0 && ssrWithinThickness(position.z - coarse, march.tolerance)) ||
          (sample > 0.0 && ssrWithinThickness(position.z - sample, march.tolerance))
        ));
      candPrev = previous;
      candT = t;
      candCoarse = coarse;
      candIndex = index;
      candPos = position;
      candLastGap = lastGap;
      candInFront = inFrontStep;
      if (hasCand) {
        if (!receiverInDepth && crossingSubSteps > 1u) {
          subStep = 1u;
          subCount = crossingSubSteps;
          subFromHit = true;
          mode = 1u;
        } else {
          front = previous;
          behind = t;
          refineStep = 0u;
          mode = 2u;
        }
      } else if (!receiverInDepth || roughness < 0.1 || !seenInFront) {
        if (stepPixels > 4.0) {
          subStep = 1u;
          subCount = 4u;
          subFromHit = false;
          mode = 1u;
        } else if (inFrontStep) {
          seenInFront = true;
        }
      } else {
        if (inFrontStep) { seenInFront = true; }
        let midUv = ssrMarchUv(march.start + march.step * (0.5 * (previous + t)));
        let boundCell = depthPyramidViewportCell(midUv, pyramid, stepBoundLevel, size);
        let stepBound = projectViewDepth(
          textureLoad(pyramid, vec2i(boundCell), stepBoundLevel).r, view.temporalProjection,
        );
        if (stepBound > 0.0 && min(prevZ, position.z) < stepBound) {
          subStep = 1u;
          subCount = 4u;
          subFromHit = false;
          mode = 1u;
        }
      }
      lastGap = position.z - coarse;
      previous = t;
      prevZ = position.z;
      index += 1u;
    } else if (mode == 1u) {
      let invSub = 1.0 / f32(subCount);
      let q = mix(candPrev, candT, f32(subStep) * invSub);
      let p = march.start + march.step * q;
      let inBounds = p.z > 0.0 && p.z <= 1.0;
      let s = select(0.0, ssrSceneFineRawZ(rawDepth, ssrMarchUv(p), size), inBounds);
      let subHit = seenInFront && s > 0.0 && select(
        p.z < s,
        ssrWithinThickness(p.z - s, march.tolerance),
        receiverInDepth,
      );
      if (subHit) {
        front = mix(candPrev, candT, f32(subStep - 1u) * invSub);
        behind = q;
        refineStep = 0u;
        mode = 2u;
      } else {
        if (inBounds && (s <= 0.0 || p.z > s)) {
          seenInFront = true;
        }
        if (subStep + 1u >= subCount) {
          if (subFromHit) {
            front = mix(candPrev, candT, f32(subCount - 1u) * invSub);
            behind = candT;
            refineStep = 0u;
            mode = 2u;
          } else {
            if (candInFront) { seenInFront = true; }
            mode = 0u;
          }
        } else {
          subStep += 1u;
        }
      }
    } else {
      let middle = 0.5 * (front + behind);
      let probe = march.start + march.step * middle;
      let fine = ssrSceneFineRawZ(rawDepth, ssrMarchUv(probe), size);
      if (fine > 0.0 && probe.z < fine) { behind = middle; } else { front = middle; }
      refineStep += 1u;
      if (refineStep >= SSR_REFINE_STEPS) {
        let end = march.start + march.step * behind;
        let endFine = ssrSceneFineRawZ(rawDepth, ssrMarchUv(end), size);
        let begin = march.start + march.step * front;
        let pixelDepth = select(ssrSceneRayPixelDepth(view, march, behind, size), 0.0, receiverInDepth);
        if (endFine > 0.0 && end.z < endFine && ssrBehindWithinThickness(view, begin, end, endFine, pixelDepth)) {
          let beginGap = begin.z - ssrSceneFineRawZ(rawDepth, ssrMarchUv(begin), size);
          let hitT = mix(front, behind, ssrCrossingFraction(beginGap, end.z - endFine));
          if (!receiverInDepth || (beginGap > 0.0 && hitT > startT)) {
            return ssrMarchHit(march, hitT);
          }
        }
        if (candCoarse > 0.0 && ssrWithinThickness(candPos.z - candCoarse, march.tolerance) &&
            (!receiverInDepth || (candIndex > 0u && candLastGap > 0.0))) {
          let coarseT = f32(candIndex) + ssrCrossingFraction(candLastGap, candPos.z - candCoarse) + march.offset;
          let coarsePos = march.start + march.step * coarseT;
          if ((!receiverInDepth || coarseT > startT) &&
              ssrSceneFineRawZ(rawDepth, ssrMarchUv(coarsePos), size) > 0.0 &&
              ssrBehindWithinThickness(view, march.start + march.step * candPrev, candPos, candCoarse, 0.0)) {
            return ssrMarchHit(march, coarseT);
          }
        }
        mode = 0u;
      }
    }
  }
  return miss;
}
