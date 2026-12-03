#define_import_path forgeax_ray::irradiance_field
#import forgeax_view::common::{View}
#import forgeax_pbr::ibl_shared::{importanceSampleGGX}
#import forgeax_pbr::gbuffer::{loadStandardGBufferNormalRoughness, loadStandardGBufferValid, decodeStandardGBufferNormal, standardGBufferValid, STANDARD_GBUFFER_SCREEN_TRACE_CLASSIFIED_BIT, STANDARD_GBUFFER_SCREEN_TRACE_BACKFACE_DIFFUSE_BIT}
#import forgeax_scene_temporal::{unpackSceneTemporalV1}
#import forgeax_pbr::lighting_attenuation::{evalDistanceAttenuation, evalSpotAttenuation, decodeSpotDecay}
#import forgeax_ray::irradiance_field_sample::{sampleIrradianceField, irradianceFieldSpacing, sampleRadianceCacheAt, radianceCacheConeAngle}
#ifdef IRRADIANCE_FIELD_VISIBILITY
#import forgeax_ray::field_visibility::{fieldCanonicalValidateStride, fieldCanonicalSetReady}
#endif

// Must match packIrradianceFieldFrame() in render/raytracing/irradiance-field.ts.
struct FieldFrame { schedule: vec4u, cards: vec4u, atlas: vec4u, environment: vec4f, trace: vec4f, gather: vec4u, query: vec4u }
struct FieldLight { positionKind: vec4f, radiance: vec4f, directionRange: vec4f, cone: vec4f }
struct CardSurface { position: vec3f, mask: u32, normal: vec3f, valid: u32, albedo: vec4f, emission: vec4f }

// Unique group-0 bindings per entry point; each pipeline layout names only its own.
@group(0) @binding(0) var<uniform> fieldFrame: FieldFrame;
@group(0) @binding(1) var<uniform> fieldLights: array<FieldLight, 32>;
@group(0) @binding(2) var<storage, read> cardSurfaces: array<CardSurface>;
@group(0) @binding(3) var<storage, read_write> cardDirectOut: array<vec4f>;
@group(0) @binding(4) var<storage, read> cardDirect: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> cardLit: array<vec4f>;
@group(0) @binding(6) var gbufferDepth: texture_depth_2d;
@group(0) @binding(7) var gbufferNormal: texture_2d<u32>;
@group(0) @binding(8) var<uniform> view: View;
@group(0) @binding(9) var<storage, read_write> gathered: array<vec4f>;
@group(0) @binding(10) var<storage, read> gatheredIn: array<vec4f>;
@group(0) @binding(11) var<storage, read_write> upsampled: array<vec4f>;
// Lite reflections: per pixel trace ray and the specular radiance signal.
// Layout must match IRRADIANCE_FIELD_REFLECTION_RAY_BYTES in render/raytracing/irradiance-field.ts.
struct FieldReflectionRay { originWeight: vec4f, directionDistance: vec4f, fallback: vec4f }
@group(0) @binding(12) var<storage, read_write> reflectionRays: array<FieldReflectionRay>;
@group(0) @binding(13) var<storage, read_write> reflectionSignal: array<vec4f>;
// Lite reflection denoiser. Layout must match
// IRRADIANCE_FIELD_REFLECTION_HISTORY_BYTES in render/raytracing/irradiance-field.ts.
// radiance.w = accumulated frames, position.w = 1 for a valid receiver.
struct ReflectionHistory { radiance: vec4f, normalRoughness: vec4f, position: vec4f }
@group(0) @binding(14) var<storage, read> reflectionTraced: array<vec4f>;
@group(0) @binding(15) var<storage, read> reflectionPrevious: array<ReflectionHistory>;
@group(0) @binding(16) var<storage, read_write> reflectionHistory: array<ReflectionHistory>;
@group(0) @binding(17) var gbufferMotion: texture_2d<f32>;
@group(0) @binding(18) var<storage, read> reflectionAccumulated: array<ReflectionHistory>;
@group(0) @binding(19) var<storage, read_write> reflectionDenoised: array<vec4f>;
// The traced rays read back by the denoiser: fallback.w is the hit distance.
@group(0) @binding(20) var<storage, read> reflectionTracedRays: array<FieldReflectionRay>;
// UE 5.8 Lumen Reflections tile classification, half-res rough specular,
// compacted indirect ray lists, and temporal second-moment variance buffers.
@group(0) @binding(21) var<storage, read_write> reflectionRoughOut: array<vec4f>;
@group(0) @binding(22) var<storage, read> reflectionRoughIn: array<vec4f>;
@group(0) @binding(23) var<storage, read_write> reflectionArgs: array<atomic<u32>>;
@group(0) @binding(25) var<storage, read_write> reflectionListsOut: array<u32>;
@group(0) @binding(26) var<storage, read> reflectionListsIn: array<u32>;
@group(0) @binding(29) var<storage, read_write> reflectionMomentsOut: array<f32>;
@group(0) @binding(30) var<storage, read> reflectionMomentsIn: array<f32>;

const INV_PI = 0.318309886183790671538;

fn fieldLinearId(gid: vec3u, groups: vec3u) -> u32 { return gid.x + gid.y * groups.x * 64u; }

// Budgeted tile i -> atlas texel, shared by every Card stage.
fn cardTexel(i: u32) -> u32 {
  let res = fieldFrame.atlas.y;
  let tile = (fieldFrame.cards.x + i / (res * res)) % fieldFrame.cards.z;
  let localTexel = i % (res * res);
  let tilesPerRow = fieldFrame.atlas.x / res;
  let pixel = vec2u((tile % tilesPerRow) * res + localTexel % res, (tile / tilesPerRow) * res + localTexel / res);
  return pixel.y * fieldFrame.atlas.x + pixel.x;
}

// Card direct lighting: Lambert over visible analytic lights plus emission.
// Visibility was resolved through the Global SDF by the card-surface stage.
@compute @workgroup_size(64) fn lightCards(@builtin(global_invocation_id) gid: vec3u,
    @builtin(num_workgroups) groups: vec3u) {
  let res = fieldFrame.atlas.y;
  let i = fieldLinearId(gid, groups);
  if (i >= fieldFrame.cards.y * res * res) { return; }
  let texel = cardTexel(i);
  let s = cardSurfaces[texel];
  if (s.valid == 0u) { cardDirectOut[texel] = vec4f(0.0); return; }
  var irradiance = vec3f(0.0);
  for (var l = 0u; l < fieldFrame.cards.w; l++) {
    if ((s.mask & (1u << l)) == 0u) { continue; }
    let light = fieldLights[l];
    let kind = u32(light.positionKind.w);
    var incoming = normalize(-light.directionRange.xyz);
    var scale = 1.0;
    if (kind >= 2u) {
      let delta = light.positionKind.xyz - s.position;
      let distance = length(delta);
      incoming = delta / max(distance, 1e-8);
      scale = evalDistanceAttenuation(distance * distance, light.directionRange.w, light.radiance.w, 1e-4);
      if (kind == 3u) {
        scale = evalSpotAttenuation(light.positionKind.xyz, light.directionRange.xyz, s.position,
          light.cone.x, light.cone.y, light.directionRange.w, decodeSpotDecay(bitcast<u32>(light.radiance.w)));
      }
    }
    irradiance += light.radiance.xyz * (scale * max(dot(s.normal, incoming), 0.0));
  }
  cardDirectOut[texel] = vec4f(s.albedo.xyz * irradiance * INV_PI + s.emission.xyz, 1.0);
}

// Radiosity feedback: the field's previous result relights the Cards, so each
// submitted frame adds one diffuse bounce until hysteresis converges.
@compute @workgroup_size(64) fn radiateCards(@builtin(global_invocation_id) gid: vec3u,
    @builtin(num_workgroups) groups: vec3u) {
  let res = fieldFrame.atlas.y;
  let i = fieldLinearId(gid, groups);
  if (i >= fieldFrame.cards.y * res * res) { return; }
  let texel = cardTexel(i);
  let s = cardSurfaces[texel];
  var radiance = cardDirect[texel].xyz;
  if (s.valid != 0u && (fieldFrame.atlas.w & 1u) != 0u) {
    let fieldValue = sampleIrradianceField(s.position, s.normal, vec3f(0.0));
    radiance += s.albedo.xyz * fieldValue.xyz * fieldValue.w;
  }
  cardLit[texel] = vec4f(radiance, f32(s.valid));
}

// Closed direct-only path. Preserve the feedback-off output, including alpha
// from the surface validity rather than the independent direct-light alpha.
@compute @workgroup_size(64) fn copyDirectCards(@builtin(global_invocation_id) gid: vec3u,
    @builtin(num_workgroups) groups: vec3u) {
  let res = fieldFrame.atlas.y;
  let i = fieldLinearId(gid, groups);
  if (i >= fieldFrame.cards.y * res * res) { return; }
  let texel = cardTexel(i);
  cardLit[texel] = vec4f(cardDirect[texel].xyz, f32(cardSurfaces[texel].valid));
}

fn receiverPosition(pixel: vec2u, depth: f32, extent: vec2u) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(extent);
  let p = view.inverseViewProj * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), depth, 1.0);
  return p.xyz / p.w;
}

// One receiver per gather texel. Half resolution reads the even full pixel.
#ifdef IRRADIANCE_FIELD_VISIBILITY
@compute @workgroup_size(64) fn gatherField(@builtin(global_invocation_id) gid: vec3u,
#else
@compute @workgroup_size(64) fn gatherBakedField(@builtin(global_invocation_id) gid: vec3u,
#endif
    @builtin(num_workgroups) groups: vec3u) {
  let i = fieldLinearId(gid, groups);
  let size = fieldFrame.gather.xy;
  if (i >= size.x * size.y) { return; }
  let extent = fieldFrame.gather.zw;
  let scale = select(1u, 2u, any(size != extent));
  let pixel = min(vec2u(i % size.x, i / size.x) * scale, extent - vec2u(1u));
  gathered[i] = vec4f(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let depth = textureLoad(gbufferDepth, vec2i(pixel), 0);
  // Reverse-Z depth 1 is the valid near plane; depth 0 remains the clear value.
  if (!(depth > 0.0 && depth <= 1.0) || !loadStandardGBufferValid(gbufferNormal, vec2i(pixel))) { return; }
  let position = receiverPosition(pixel, depth, extent);
  let normal = loadStandardGBufferNormalRoughness(gbufferNormal, vec2i(pixel)).xyz;
  let toView = view.cameraPos - position;
  let value = sampleIrradianceField(position, normal, toView / max(length(toView), 1e-8));
  if (value.w < 0.0) { gathered[i] = value; return; }
  gathered[i] = select(vec4f(0.0), vec4f(value.xyz, 1.0), value.w > 0.0);
}

// Joint bilateral upsample from half resolution. Pixels with no compatible
// half-resolution neighbor sample the field directly instead of leaving holes.
#ifdef IRRADIANCE_FIELD_VISIBILITY
@compute @workgroup_size(64) fn upsampleField(@builtin(global_invocation_id) gid: vec3u,
#else
@compute @workgroup_size(64) fn upsampleBakedField(@builtin(global_invocation_id) gid: vec3u,
#endif
    @builtin(num_workgroups) groups: vec3u) {
  let i = fieldLinearId(gid, groups);
  let extent = fieldFrame.gather.zw;
  if (i >= extent.x * extent.y) { return; }
  upsampled[i] = vec4f(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let pixel = vec2u(i % extent.x, i / extent.x);
  let depth = textureLoad(gbufferDepth, vec2i(pixel), 0);
  if (!(depth > 0.0 && depth <= 1.0) || !loadStandardGBufferValid(gbufferNormal, vec2i(pixel))) { return; }
  let position = receiverPosition(pixel, depth, extent);
  let normal = loadStandardGBufferNormalRoughness(gbufferNormal, vec2i(pixel)).xyz;
  let size = fieldFrame.gather.xy;
  let spacing = irradianceFieldSpacing();
  let xy = clamp(vec2f(pixel) * 0.5, vec2f(0.0), vec2f(size - vec2u(1u)));
  let base = vec2u(min(floor(xy), vec2f(max(size, vec2u(2u)) - vec2u(2u))));
  let f = xy - vec2f(base);
  var sum = vec3f(0.0);
  var total = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2u(tap & 1u, tap >> 1u);
    let g = min(base + offset, size - vec2u(1u));
    let value = gatheredIn[g.y * size.x + g.x];
    if (value.w == 0.0) { continue; }
    let source = min(g * 2u, extent - vec2u(1u));
    let sourceDepth = textureLoad(gbufferDepth, vec2i(source), 0);
    let sourcePosition = receiverPosition(source, sourceDepth, extent);
    if (!loadStandardGBufferValid(gbufferNormal, vec2i(source))) { continue; }
    let sourceNormal = loadStandardGBufferNormalRoughness(gbufferNormal, vec2i(source)).xyz;
    let axis = select(vec2f(1.0) - f, f, offset > vec2u(0u));
    let plane = abs(dot(sourcePosition - position, normal)) / (0.25 * spacing);
    let weight = axis.x * axis.y * exp(-plane * plane) * pow(max(dot(sourceNormal, normal), 0.0), 8.0);
    if (!(weight > 1e-4)) { continue; }
    if (value.w < 0.0) { return; }
    sum += value.xyz * weight;
    total += weight;
  }
  if (total > 0.0) { upsampled[i] = vec4f(sum / total, 1.0); return; }
  let toView = view.cameraPos - position;
  let value = sampleIrradianceField(position, normal, toView / max(length(toView), 1e-8));
  upsampled[i] = select(vec4f(0.0), vec4f(value.xyz, 1.0), value.w > 0.0);
}

// UE LumenCombineReflectionsAlpha: the traced share of the reflection signal.
fn reflectionTracedFraction(roughness: f32, flags: u32) -> f32 {
  let configured = bitcast<f32>(fieldFrame.query.z);
  // Classified two-sided foliage caps dedicated tracing at roughness 0.2.
  let foliage = (flags & STANDARD_GBUFFER_SCREEN_TRACE_CLASSIFIED_BIT) != 0u &&
    (flags & STANDARD_GBUFFER_SCREEN_TRACE_BACKFACE_DIFFUSE_BIT) != 0u;
  let limit = select(configured, min(configured, 0.2), foliage);
  let fade = max(bitcast<f32>(fieldFrame.query.w), 1e-3);
  return clamp((limit - roughness) / fade, 0.0, 1.0);
}

// UE LumenReflections GGXSamplingBias trims the extreme grazing GGX tail to
// suppress 1-spp fireflies without distorting the core specular lobe.
const REFLECTION_GGX_SAMPLING_BIAS = 0.1;

// Spatially blue Interleaved Gradient Noise + temporal R2 quasi-random sequence.
fn reflectionBlueSample(pixel: vec2u, frameIndex: u32, attempt: u32) -> vec2f {
  let p = vec2f(pixel);
  let spatial = vec2f(
    fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715)))),
    fract(52.9829189 * fract(dot(p + vec2f(17.0, 59.0), vec2f(0.06711056, 0.00583715)))),
  );
  let idx = f32((frameIndex * 4u + attempt) & 1023u);
  let r2 = fract(vec2f(0.7548776662, 0.5698402910) * idx);
  return fract(spatial + r2);
}

#ifdef IRRADIANCE_FIELD_VISIBILITY
var<workgroup> reflectionCanonicalValid: atomic<u32>;
#endif
var<workgroup> wgReflectionTracedCount: atomic<u32>;
var<workgroup> wgReflectionRayBase: atomic<u32>;

// UE LumenReflectionCommon.ush:202-207 (ZOrder2D): Morton curve over 8x8 tile
// so compacted ray lists retain 2D spatial locality for RT core traversal.
fn reflectionZOrder2D(idx: u32) -> vec2u {
  let x = (idx & 1u) | ((idx & 4u) >> 1u) | ((idx & 16u) >> 2u);
  let y = ((idx & 2u) >> 1u) | ((idx & 8u) >> 2u) | ((idx & 32u) >> 3u);
  return vec2u(x, y);
}

fn reflectionDominantDirection(n: vec3f, v: vec3f, roughness: f32) -> vec3f {
  let alpha = max(roughness * roughness, 1e-4);
  let mirror = reflect(-v, n);
  let lerpFactor = (1.0 - alpha) * (sqrt(1.0 - alpha) + alpha);
  return normalize(mix(n, mirror, lerpFactor));
}

// Normal-mapped grazing folds (e.g. embossed metallic cloth) can tilt the
// shading normal slightly past dot(v, n) == 0 on individual TSR jitter phases.
// Lift v into the positive hemisphere instead of dropping the reflection pixel
// to invalid (w = 0), matching UE LumenReflections.usf which never discards
// valid G-buffer receivers on grazing normal-map perturbation.
fn reflectionHemisphereView(v: vec3f, n: vec3f) -> vec3f {
  let ndotv = dot(v, n);
  if (ndotv >= 0.01) { return v; }
  return normalize(v + n * (0.01 - ndotv));
}

fn reflectionLuminance(rgb: vec3f) -> f32 {
  return dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
}

#ifdef IRRADIANCE_FIELD_VISIBILITY
// UE LumenReflections.usf:29-42 (FInitReflectionIndirectArgsCS): reset indirect
// dispatch arguments and atomic compaction counters before tile classification.
// Layout of reflectionArgs (16 u32):
//   [0..2]  active resolve/denoise tile indirect args (activeTiles, 1, 1)
//   [3..5]  compacted trace & fallback indirect args (groupsX, groupsY, 1)
//   [6..8]  inactive rough-only tile indirect args (inactiveTiles, 1, 1)
//   [9]     compacted trace ray count
@compute @workgroup_size(1) fn initReflectionIndirectArgs() {
  if (arrayLength(&reflectionArgs) < 12u) { return; }
  atomicStore(&reflectionArgs[0u], 0u);
  atomicStore(&reflectionArgs[1u], 1u);
  atomicStore(&reflectionArgs[2u], 1u);
  atomicStore(&reflectionArgs[3u], 0u);
  atomicStore(&reflectionArgs[4u], 1u);
  atomicStore(&reflectionArgs[5u], 1u);
  atomicStore(&reflectionArgs[6u], 0u);
  atomicStore(&reflectionArgs[7u], 1u);
  atomicStore(&reflectionArgs[8u], 1u);
  atomicStore(&reflectionArgs[9u], 0u);
  atomicStore(&reflectionArgs[10u], 0u);
  atomicStore(&reflectionArgs[11u], 0u);
}

// UE LumenReflectionTracing.usf:417-431 & LumenReflectionHardwareRayTracing.usf:46-52:
// convert compacted tile & ray counts into indirect dispatch dimensions and publish
// list counts in the reflectionLists header [0..3] so downstream stages need only
// one list buffer binding.
@compute @workgroup_size(1) fn setupReflectionTraceArgs() {
  if (arrayLength(&reflectionArgs) < 12u || arrayLength(&reflectionListsOut) < 5u) { return; }
  let extent = fieldFrame.gather.zw;
  let tiles = (extent + vec2u(7u)) >> vec2u(3u);
  let tileCap = tiles.x * tiles.y;
  let activeTiles = atomicLoad(&reflectionArgs[0u]);
  let inactiveTiles = atomicLoad(&reflectionArgs[6u]);
  let rayCount = atomicLoad(&reflectionArgs[9u]);
  reflectionListsOut[0u] = activeTiles;
  reflectionListsOut[1u] = inactiveTiles;
  reflectionListsOut[2u] = rayCount;
  reflectionListsOut[3u] = tileCap;
  let rayHeader = 4u + 2u * tileCap;
  if (rayHeader < arrayLength(&reflectionListsOut)) {
    reflectionListsOut[rayHeader] = rayCount;
  }
  let maxDim = 65535u;
  if (activeTiles > maxDim) {
    atomicStore(&reflectionArgs[0u], maxDim);
    atomicStore(&reflectionArgs[1u], (activeTiles + maxDim - 1u) / maxDim);
  }
  if (inactiveTiles > maxDim) {
    atomicStore(&reflectionArgs[6u], maxDim);
    atomicStore(&reflectionArgs[7u], (inactiveTiles + maxDim - 1u) / maxDim);
  }
  let groups = (rayCount + 63u) >> 6u;
  let gx = min(groups, maxDim);
  let gy = select(1u, (groups + maxDim - 1u) / maxDim, groups > maxDim);
  atomicStore(&reflectionArgs[3u], gx);
  atomicStore(&reflectionArgs[4u], gy);
  atomicStore(&reflectionArgs[5u], 1u);
}
#endif

// Coarse rough specular gather (UE LumenReflectionsCombine split):
// evaluates the low-frequency cosine-lobe (cone = pi) radiance cache at
// quarter resolution on HD+ viewports (half resolution on tiny viewports),
// selects a representative rough sub-pixel per block, and skips purely glossy
// blocks (traced >= 1), cutting rough specular radiance-cache queries by 16x+.
fn reflectionRoughStep(extent: vec2u) -> u32 {
  return select(2u, 4u, extent.x >= 256u && extent.y >= 256u);
}

#ifdef IRRADIANCE_FIELD_VISIBILITY
@compute @workgroup_size(8, 8) fn gatherRoughReflections(
    @builtin(global_invocation_id) gid: vec3u,
    @builtin(local_invocation_index) lid: u32) {
  if (lid == 0u) { atomicStore(&reflectionCanonicalValid, 1u); }
  workgroupBarrier();
  if (!fieldCanonicalValidateStride(lid, 64u)) { atomicStore(&reflectionCanonicalValid, 0u); }
  workgroupBarrier();
  fieldCanonicalSetReady(atomicLoad(&reflectionCanonicalValid) != 0u);
#else
@compute @workgroup_size(8, 8) fn gatherRoughReflectionsChebyshev(
    @builtin(global_invocation_id) gid: vec3u) {
#endif
  let extent = fieldFrame.gather.zw;
  let step = reflectionRoughStep(extent);
  let roughSize = (extent + vec2u(step - 1u)) / step;
  let g = gid.xy;
  if (g.x >= roughSize.x || g.y >= roughSize.y) { return; }
  let outIdx = g.y * roughSize.x + g.x;
  if (outIdx >= arrayLength(&reflectionRoughOut)) { return; }
  reflectionRoughOut[outIdx] = vec4f(0.0);
  if (any(textureDimensions(gbufferDepth) != extent)) { return; }
  let halfStep = step >> 1u;
  var found = false;
  var chosenSub = 0u;
  var chosenPixel = vec2u(0u);
  var chosenDepth = 0.0;
  var chosenSurface = vec4f(0.0);
  for (var sub = 0u; sub < 4u; sub++) {
    let subOff = vec2u((sub & 1u) * halfStep, (sub >> 1u) * halfStep);
    let cand = min(g * step + subOff, extent - vec2u(1u));
    let d = textureLoad(gbufferDepth, vec2i(cand), 0);
    let packed = textureLoad(gbufferNormal, vec2i(cand), 0).rg;
    if (!(d > 0.0 && d <= 1.0) || !standardGBufferValid(packed)) { continue; }
    let s = decodeStandardGBufferNormal(packed);
    if (reflectionTracedFraction(s.w, packed.y) >= 1.0) { continue; }
    chosenSub = sub;
    chosenPixel = cand;
    chosenDepth = d;
    chosenSurface = s;
    found = true;
    break;
  }
  if (!found) { return; }
  let position = receiverPosition(chosenPixel, chosenDepth, extent);
  let n = chosenSurface.xyz;
  let roughness = chosenSurface.w;
  let toView = view.cameraPos - position;
  let v = reflectionHemisphereView(toView / max(length(toView), 1e-8), n);
  let dominant = reflectionDominantDirection(n, v, roughness);
  let value = sampleRadianceCacheAt(position, n, v, dominant, 3.14159265);
  if (value.w < 0.0) {
    reflectionRoughOut[outIdx] = vec4f(0.0, 0.0, 0.0, -1.0);
    return;
  }
  reflectionRoughOut[outIdx] = vec4f(value.xyz * value.w, 1.0 + f32(chosenSub));
}

// Lite reflections ray generation, 8x8 tile classification, bilateral rough
// upsample, and Morton Z-order ray compaction (UE LumenReflections.usf:72-436
// + LumenReflectionTracing.usf:288-408). Never evaluates Radiance Cache at full
// resolution (rough specular comes strictly from coarse gatherRoughReflections,
// and miss fallback is deferred to miss-only resolveReflectionFallbacks), keeping
// register pressure minimal and occupancy maximal across full-res threads.
#ifdef IRRADIANCE_FIELD_VISIBILITY
@compute @workgroup_size(8, 8) fn generateFieldReflections(
    @builtin(workgroup_id) wid: vec3u,
    @builtin(local_invocation_index) lid: u32) {
#else
// Lightweight reflection generator for hardware ray-query lanes.
@compute @workgroup_size(8, 8) fn generateReflectionsChebyshev(
    @builtin(workgroup_id) wid: vec3u,
    @builtin(local_invocation_index) lid: u32) {
#endif
  if (lid == 0u) {
    atomicStore(&wgReflectionTracedCount, 0u);
    atomicStore(&wgReflectionRayBase, 0u);
  }
  workgroupBarrier();

  let extent = fieldFrame.gather.zw;
  let tiles = (extent + vec2u(7u)) >> vec2u(3u);
  let tileCap = tiles.x * tiles.y;
  let tileCoord = wid.xy;
  let local = reflectionZOrder2D(lid);
  let pixel = tileCoord * 8u + local;
  let inBounds = pixel.x < extent.x && pixel.y < extent.y;
  let i = select(0u, pixel.y * extent.x + pixel.x, inBounds);
  let validBuffers = inBounds && i < arrayLength(&reflectionSignal) &&
    i < arrayLength(&reflectionRays) && all(textureDimensions(gbufferDepth) == extent);

  var hasTraced = false;
  var localSlot = 0u;

  if (validBuffers) {
    reflectionSignal[i] = vec4f(0.0);
#ifdef IRRADIANCE_FIELD_VISIBILITY
    // Global SDF lane traces all pixels directly, so clear untraced ray weights.
    reflectionRays[i] = FieldReflectionRay(vec4f(0.0), vec4f(0.0), vec4f(0.0));
#endif
    let depth = textureLoad(gbufferDepth, vec2i(pixel), 0);
    let packedNormal = textureLoad(gbufferNormal, vec2i(pixel), 0).rg;
    if (depth > 0.0 && depth <= 1.0 && standardGBufferValid(packedNormal)) {
      let position = receiverPosition(pixel, depth, extent);
      let surface = decodeStandardGBufferNormal(packedNormal);
      let n = surface.xyz;
      let roughness = surface.w;
      let toView = view.cameraPos - position;
      let v = reflectionHemisphereView(toView / max(length(toView), 1e-8), n);
      {
        let dominant = reflectionDominantDirection(n, v, roughness);
        let traced = reflectionTracedFraction(roughness, packedNormal.y);
        let pixelCount = extent.x * extent.y;
        let hasScreenProbeRough = pixelCount > 1u && arrayLength(&reflectionRoughIn) >= pixelCount;
        var sp = vec4f(0.0);
        var spValid = false;
        var specAo = 1.0;
        if (hasScreenProbeRough) {
          sp = reflectionRoughIn[i];
          spValid = (sp.w == 1.0 || (sp.w > 2.0 && sp.w <= 3.0)) &&
            all(sp.xyz >= vec3f(0.0)) && all(sp.xyz < vec3f(1e30));
          if (spValid && sp.w > 2.0 && sp.w <= 3.0) {
            specAo = clamp(sp.w - 2.0, 0.0, 1.0);
          }
        }
        var rough = vec3f(0.0);
        var validSignal = true;
        if (traced < 1.0) {
          if (hasScreenProbeRough) {
            // UE LumenScreenProbeGather.usf:1505-1562 + LumenReflectionsCombine.ush:39:
            // reuse full-res directional Screen Probe rough specular + Short-Range AO,
            // avoiding coarse world-probe light leaks and downward-normal washout.
            if (spValid) {
              rough = sp.xyz * ((1.0 - traced) * specAo);
            } else if (traced == 0.0) {
              validSignal = false;
            }
          } else {
            let step = reflectionRoughStep(extent);
            let halfStep = step >> 1u;
            let roughSize = (extent + vec2u(step - 1u)) / step;
            let xy = vec2f(pixel) / f32(step);
            let maxBase = max(roughSize, vec2u(1u)) - vec2u(1u);
            let base = vec2u(min(floor(xy), vec2f(maxBase)));
            let f = clamp(xy - vec2f(base), vec2f(0.0), vec2f(1.0));
            let spacing = irradianceFieldSpacing();
            var sum = vec3f(0.0);
            var total = 0.0;
            var bestFallback = vec3f(0.0);
            var bestPlane = 1e30;
            var hasFallback = false;
            var incomplete = false;
            if (arrayLength(&reflectionRoughIn) >= roughSize.x * roughSize.y) {
              for (var tap = 0u; tap < 4u; tap++) {
                let offset = vec2u(tap & 1u, tap >> 1u);
                let g = min(base + offset, maxBase);
                let val = reflectionRoughIn[g.y * roughSize.x + g.x];
                if (val.w < 0.0) { incomplete = true; break; }
                if (val.w == 0.0) { continue; }
                let subIdx = min(u32(val.w - 0.5), 3u);
                let subOff = vec2u((subIdx & 1u) * halfStep, (subIdx >> 1u) * halfStep);
                let source = min(g * step + subOff, extent - vec2u(1u));
                let sourceDepth = textureLoad(gbufferDepth, vec2i(source), 0);
                if (!(sourceDepth > 0.0 && sourceDepth <= 1.0) ||
                    !loadStandardGBufferValid(gbufferNormal, vec2i(source))) { continue; }
                let sourcePos = receiverPosition(source, sourceDepth, extent);
                let sourceSurf = loadStandardGBufferNormalRoughness(gbufferNormal, vec2i(source));
                let plane = abs(dot(sourcePos - position, n)) / max(0.25 * spacing, 1e-4);
                if (plane < bestPlane) {
                  bestPlane = plane;
                  bestFallback = val.xyz;
                  hasFallback = true;
                }
                let roughWeight = 1.0 / (1.0 + 4.0 * abs(sourceSurf.w - roughness));
                let axis = select(vec2f(1.0) - f, f, offset > vec2u(0u));
                let w = axis.x * axis.y * exp(-plane * plane) * pow(max(dot(sourceSurf.xyz, n), 0.0), 8.0) * roughWeight;
                if (!(w > 1e-4)) { continue; }
                sum += val.xyz * w;
                total += w;
              }
            }
            if (incomplete) {
              validSignal = false;
            } else if (total > 0.0) {
              rough = (sum / total) * (1.0 - traced);
            } else if (hasFallback) {
              rough = bestFallback * (1.0 - traced);
            }
          }
        }
        if (validSignal) {
          reflectionSignal[i] = vec4f(rough, 1.0);
          if (traced > 0.0) {
            var rayDirection = dominant;
            // One GGX lobe sample per pixel and frame (UE GGXSamplingBias = 0.1).
            for (var attempt = 0u; attempt < 4u; attempt++) {
              let u = reflectionBlueSample(pixel, fieldFrame.schedule.w, attempt);
              let biased = vec2f(u.x * (1.0 - REFLECTION_GGX_SAMPLING_BIAS), u.y);
              let l = reflect(-v, importanceSampleGGX(biased, n, roughness));
              if (dot(l, n) > 0.0) { rayDirection = l; break; }
            }
#ifdef IRRADIANCE_FIELD_VISIBILITY
            let rayOrigin = position + n * fieldFrame.trace.y;
#else
            // UE LumenReflectionHardwareRayTracing.cpp:31-43 & .usf:158-170:
            // Bias = 0.1 cm (1e-3 m) and NormalBias = 0.1 cm (1e-3 m), scaled
            // gently with camera distance for Reverse-Z G-buffer precision
            // instead of the coarse software SDF half-voxel clearance.
            let hwBias = max(1e-3, length(toView) * 2e-4);
            let rayOrigin = position + n * (hwBias * saturate(dot(n, rayDirection))) + rayDirection * hwBias;
#endif
            reflectionRays[i] = FieldReflectionRay(
              vec4f(rayOrigin, traced * specAo),
              vec4f(rayDirection, fieldFrame.trace.x),
              vec4f(0.0));
            hasTraced = true;
            localSlot = atomicAdd(&wgReflectionTracedCount, 1u);
          }
        }
      }
    }
  }

  workgroupBarrier();

  let tileInBounds = tileCoord.x < tiles.x && tileCoord.y < tiles.y;
  let tracedCount = atomicLoad(&wgReflectionTracedCount);
  let activeTile = tracedCount > 0u;
  if (lid == 0u && tileInBounds && arrayLength(&reflectionArgs) >= 12u) {
    let packedTile = tileCoord.x | (tileCoord.y << 16u);
    if (activeTile) {
      let baseRay = atomicAdd(&reflectionArgs[9u], tracedCount);
      atomicStore(&wgReflectionRayBase, baseRay);
      let activeIdx = atomicAdd(&reflectionArgs[0u], 1u);
      if (4u + activeIdx < arrayLength(&reflectionListsOut)) {
        reflectionListsOut[4u + activeIdx] = packedTile;
      }
    } else {
      let inactiveIdx = atomicAdd(&reflectionArgs[6u], 1u);
      if (4u + tileCap + inactiveIdx < arrayLength(&reflectionListsOut)) {
        reflectionListsOut[4u + tileCap + inactiveIdx] = packedTile;
      }
    }
  }

  workgroupBarrier();

  if (hasTraced) {
    let dst = 4u + 2u * tileCap + 1u + atomicLoad(&wgReflectionRayBase) + localSlot;
    if (dst < arrayLength(&reflectionListsOut)) {
      reflectionListsOut[dst] = i;
    }
  } else if (validBuffers && activeTile) {
    // Mixed tile: clear untraced pure-rough pixel ray record so temporal sees 0 hit distance.
    reflectionRays[i] = FieldReflectionRay(vec4f(0.0), vec4f(0.0), vec4f(0.0));
  }
}

// UE LumenReflectionHardwareRayTracing.usf:354-368: evaluate Radiance Cache
// fallback ONLY for compacted traced rays that hit backface, unmapped cards,
// or exhausted traversal (signaled by reflectionTracedRays[i].fallback.x > 0.5).
#ifdef IRRADIANCE_FIELD_VISIBILITY
@compute @workgroup_size(64) fn resolveReflectionFallbacks(
    @builtin(global_invocation_id) gid: vec3u,
    @builtin(local_invocation_index) lid: u32,
    @builtin(num_workgroups) groups: vec3u) {
  if (lid == 0u) { atomicStore(&reflectionCanonicalValid, 1u); }
  workgroupBarrier();
  if (!fieldCanonicalValidateStride(lid, 64u)) { atomicStore(&reflectionCanonicalValid, 0u); }
  workgroupBarrier();
  fieldCanonicalSetReady(atomicLoad(&reflectionCanonicalValid) != 0u);
#else
@compute @workgroup_size(64) fn resolveReflectionFallbacksChebyshev(
    @builtin(global_invocation_id) gid: vec3u,
    @builtin(num_workgroups) groups: vec3u) {
#endif
  let t = fieldLinearId(gid, groups);
  if (arrayLength(&reflectionListsIn) < 5u) { return; }
  let rayCount = reflectionListsIn[2u];
  let tileCap = reflectionListsIn[3u];
  if (t >= rayCount) { return; }
  let listIdx = 4u + 2u * tileCap + 1u + t;
  if (listIdx >= arrayLength(&reflectionListsIn)) { return; }
  let i = reflectionListsIn[listIdx];
  if (i >= arrayLength(&reflectionTracedRays) || i >= arrayLength(&reflectionSignal)) { return; }
  let ray = reflectionTracedRays[i];
  if (!(ray.fallback.x > 0.5)) { return; }
  let weight = ray.originWeight.w;
  if (!(weight > 0.0)) { return; }
  let extent = fieldFrame.gather.zw;
  let pixelCount = extent.x * extent.y;
  if (i >= pixelCount || any(textureDimensions(gbufferDepth) != extent)) { return; }
  if (pixelCount > 1u && arrayLength(&reflectionRoughIn) >= pixelCount) {
    // Screen Probe Gather supplies full-res visibility-checked irradiance
    // (D = E / pi), avoiding coarse world-probe light leaks when glossy
    // rays hit backfaces or unmapped Cards near floors and thin curtains.
    let sp = reflectionRoughIn[i];
    let spValid = (sp.w == 1.0 || (sp.w > 2.0 && sp.w <= 3.0)) &&
      all(sp.xyz >= vec3f(0.0)) && all(sp.xyz < vec3f(1e30));
    if (!spValid) {
      reflectionSignal[i] = vec4f(0.0);
      return;
    }
    let sig = reflectionSignal[i];
    reflectionSignal[i] = vec4f(sig.xyz + sp.xyz * weight, sig.w);
    return;
  }
  let pixel = vec2u(i % extent.x, i / extent.x);
  let depth = textureLoad(gbufferDepth, vec2i(pixel), 0);
  if (!(depth > 0.0 && depth <= 1.0) || !loadStandardGBufferValid(gbufferNormal, vec2i(pixel))) { return; }
  let position = receiverPosition(pixel, depth, extent);
  let surface = loadStandardGBufferNormalRoughness(gbufferNormal, vec2i(pixel));
  let n = surface.xyz;
  let toView = view.cameraPos - position;
  let v = reflectionHemisphereView(toView / max(length(toView), 1e-8), n);
  let value = sampleRadianceCacheAt(position, n, v, ray.directionDistance.xyz,
    radianceCacheConeAngle(surface.w));
  if (value.w < 0.0) {
    reflectionSignal[i] = vec4f(0.0);
    return;
  }
  let sig = reflectionSignal[i];
  reflectionSignal[i] = vec4f(sig.xyz + value.xyz * value.w * weight, sig.w);
}

#ifdef IRRADIANCE_FIELD_VISIBILITY

const REFLECTION_MAX_HISTORY = 8.0;
// History clamp half-width in 5x5 neighborhood standard deviations.
const REFLECTION_CLAMP_SIGMA = 2.0;
// UE r.Lumen.Reflections.MaxRayIntensity = 40.0 (LumenReflections.cpp:179-184):
// clamp extreme 1-spp fireflies while preserving linear HDR energy conservation.
const REFLECTION_MAX_RAY_INTENSITY = 40.0;

fn reflectionClampRayIntensity(rgb: vec3f) -> vec3f {
  let peak = max(rgb.r, max(rgb.g, rgb.b));
  return select(rgb, rgb * (REFLECTION_MAX_RAY_INTENSITY / peak), peak > REFLECTION_MAX_RAY_INTENSITY);
}

fn reflectionRgbToYCoCg(rgb: vec3f) -> vec3f {
  let y = 0.25 * rgb.r + 0.5 * rgb.g + 0.25 * rgb.b;
  let co = 0.5 * rgb.r - 0.5 * rgb.b;
  let cg = -0.25 * rgb.r + 0.5 * rgb.g - 0.25 * rgb.b;
  return vec3f(y, co, cg);
}

fn reflectionYCoCgToRgb(ycocg: vec3f) -> vec3f {
  let tmp = ycocg.x - ycocg.z;
  return vec3f(tmp + ycocg.y, ycocg.x + ycocg.z, tmp - ycocg.y);
}

// Temporal history admission (UE LumenReflectionDenoiserTemporal.usf:214-228):
// reject depth disocclusions along the view ray as well as plane/normal/roughness
// mismatches, capping grazing tolerance expansion at 4x so round pillar edges
// never pull history across background disocclusions.
fn sameReflector(position: vec3f, surface: vec4f, other: ReflectionHistory, virtualHit: bool) -> bool {
  if (other.position.w != 1.0) { return false; }
  let toCam = view.cameraPos - position;
  let camDist = length(toCam);
  let viewDir = toCam / max(camDist, 1e-8);
  let ndotv = clamp(dot(viewDir, surface.xyz), 0.25, 1.0);
  let planeTol = max(1e-3, (0.03 * camDist) / ndotv);
  let depthTol = max(1e-3, (0.02 * camDist) / ndotv);
  let delta = other.position.xyz - position;
  // Parallax moves a virtual tap along the receiver. Only its displacement
  // from the tangent plane represents depth error. A surface tap addresses
  // the same world point and must also agree along the view ray.
  let planeDelta = dot(delta, surface.xyz);
  let depthDelta = select(dot(delta, viewDir), planeDelta / ndotv, virtualHit);
  return dot(other.normalRoughness.xyz, surface.xyz) > 0.5 &&
    abs(other.normalRoughness.w - surface.w) < 0.25 &&
    abs(planeDelta) < planeTol && abs(depthDelta) < depthTol;
}

fn sameReflectorPlane(position: vec3f, surface: vec4f, otherPosition: vec3f) -> bool {
  let toCam = view.cameraPos - position;
  let camDist = length(toCam);
  let ndotv = clamp(dot(toCam / max(camDist, 1e-8), surface.xyz), 0.1, 1.0);
  let tolerance = max(1e-3, (0.03 * camDist) / ndotv);
  return abs(dot(otherPosition - position, surface.xyz)) < tolerance;
}

struct ReflectionHistoryTap {
  radiance: vec3f,
  age: f32,
  secondMoment: f32,
  support: f32,
  normalDeviationSq: f32,
}

fn sampleReflectionHistoryAt(uv: vec2f, extent: vec2u, position: vec3f,
    surface: vec4f, virtualHit: bool) -> ReflectionHistoryTap {
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
    return ReflectionHistoryTap(vec3f(0.0), 0.0, 0.0, 0.0, 0.0);
  }
  let coordinate = uv * vec2f(extent) - vec2f(0.5);
  let origin = vec2i(floor(coordinate));
  let f = fract(coordinate);
  let hasMoments = arrayLength(&reflectionMomentsIn) >= extent.x * extent.y;
  var sum = vec3f(0.0);
  var ages = 0.0;
  var momentSum = 0.0;
  var normalDeviationSq = 0.0;
  var support = 0.0;
  for (var tap = 0u; tap < 4u; tap++) {
    let offset = vec2u(tap & 1u, tap >> 1u);
    let q = origin + vec2i(offset);
    if (any(q < vec2i(0)) || any(q >= vec2i(extent))) { continue; }
    let axis = select(vec2f(1.0) - f, f, offset > vec2u(0u));
    let w = axis.x * axis.y;
    if (!(w > 0.0)) { continue; }
    let idx = u32(q.y) * extent.x + u32(q.x);
    let old = reflectionPrevious[idx];
    if (!sameReflector(position, surface, old, virtualHit)) { continue; }
    if (virtualHit) {
      let normalDelta = old.normalRoughness.xyz - surface.xyz;
      normalDeviationSq += w * dot(normalDelta, normalDelta);
    }
    sum += old.radiance.xyz * w;
    ages += old.radiance.w * w;
    if (hasMoments) { momentSum += reflectionMomentsIn[idx] * w; }
    support += w;
  }
  if (!(support > 0.0)) { return ReflectionHistoryTap(vec3f(0.0), 0.0, 0.0, 0.0, 0.0); }
  return ReflectionHistoryTap(sum / support, ages / support, momentSum / support, support, normalDeviationSq / support);
}

// UE LumenReflectionDenoiserCommon.ush:42-48 (GetMaxFramesAccumulated):
// keep full temporal accumulation across the entire traced roughness range
// (including the [0.3, 0.4] fade band where 1-spp GGX lobes are widest).
fn reflectionMaxFrames(roughness: f32) -> f32 {
  return mix(2.0, REFLECTION_MAX_HISTORY, clamp(roughness / 0.05, 0.0, 1.0));
}

// Spatial denoiser lobe blend: near-mirror surfaces keep sharp rays, while
// rough/glossy traced pixels (including the fade band) retain full spatial filtering.
fn reflectionLobeBlend(roughness: f32) -> f32 {
  return smoothstep(0.05, 0.15, roughness);
}

// Previous-frame uv of the reflected image (UE hit-distance reprojection).
// Computes motion as the difference between unjittered current and previous
// projections (matching ssr-temporal.wgsl / ray-screen-probe.wgsl) so TSR
// sub-pixel Halton jitter cancels identically on static cameras instead of
// introducing ±0.5 px bilinear smearing across thin metallic edges.
fn reflectionHistoryUv(position: vec3f, distance: f32, currentUv: vec2f, surfaceUv: vec2f) -> vec2f {
  if (distance == 0.0) { return surfaceUv; }
  let toView = position - view.cameraPos;
  let along = toView / max(length(toView), 1e-8);
  let virtualPoint = select(vec4f(position + along * distance, 1.0), vec4f(along, 0.0),
    distance < 0.0);
  let currentClip = view.temporalCurrentViewProj * virtualPoint;
  let previousClip = view.temporalPreviousViewProj * virtualPoint;
  if (!(currentClip.w > 1e-6) || !(previousClip.w > 1e-6)) { return surfaceUv; }
  let currentUnjittered = currentClip.xy / currentClip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  let previousUnjittered = previousClip.xy / previousClip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  return currentUv - (currentUnjittered - previousUnjittered);
}

// UE LumenReflectionDenoiserClear.usf:21-50: inactive rough-only / sky 8x8 tiles
// copy their bilaterally upsampled rough signal directly to reflectionDenoised and
// invalidate temporal history without entering temporal or spatial denoisers.
@compute @workgroup_size(8, 8) fn copyRoughReflectionTiles(
    @builtin(workgroup_id) wid: vec3u,
    @builtin(local_invocation_id) local: vec3u,
    @builtin(num_workgroups) groups: vec3u) {
  if (arrayLength(&reflectionListsIn) < 5u) { return; }
  let inactiveCount = reflectionListsIn[1u];
  let tileCap = reflectionListsIn[3u];
  let tileSlot = wid.x + wid.y * groups.x;
  if (tileSlot >= inactiveCount) { return; }
  let listIdx = 4u + tileCap + tileSlot;
  if (listIdx >= arrayLength(&reflectionListsIn)) { return; }
  let packed = reflectionListsIn[listIdx];
  let extent = fieldFrame.gather.zw;
  let pixel = vec2u((packed & 0xffffu) * 8u + local.x, (packed >> 16u) * 8u + local.y);
  if (pixel.x >= extent.x || pixel.y >= extent.y) { return; }
  let i = pixel.y * extent.x + pixel.x;
  let count = extent.x * extent.y;
  if (i >= count || i >= arrayLength(&reflectionDenoised) ||
      i >= arrayLength(&reflectionHistory) || i >= arrayLength(&reflectionTraced)) { return; }
  reflectionDenoised[i] = reflectionTraced[i];
  // 4-byte history invalidation (sameReflector checks position.w == 1.0 first),
  // avoiding a 52-byte zero write and skipping dirty RFO writebacks when already clear.
  if (reflectionHistory[i].position.w != 0.0) { reflectionHistory[i].position.w = 0.0; }
}

// 12x12 workgroup LDS cache (UE SHARED_TILE_BORDER = 2, LumenReflectionDenoiserTemporal.usf:68-111)
// for 5x5 (21-tap) denoiser-space YCoCg neighborhood variance clamping and 3x3 closest hit distance.
var<workgroup> wgTempSignal: array<vec4f, 144>;
var<workgroup> wgTempPosHit: array<vec4f, 144>;

fn refAccumStat(idx: u32, m1: ptr<function, vec3f>, m2: ptr<function, vec3f>, taps: ptr<function, f32>) {
  let nSig = wgTempSignal[idx];
  if (nSig.w == 1.0) {
    *m1 += nSig.xyz;
    *m2 += nSig.xyz * nSig.xyz;
    *taps += 1.0;
  }
}

fn refAccumClosest(idx: u32, position: vec3f, surface: vec4f, closest: ptr<function, f32>) {
  let nPosHit = wgTempPosHit[idx];
  if (sameReflectorPlane(position, surface, nPosHit.xyz)) {
    let d = nPosHit.w;
    if (d > 0.0 && (*closest <= 0.0 || d < *closest)) { *closest = d; }
    else if (d < 0.0 && *closest == 0.0) { *closest = -1.0; }
  }
}

// Temporal accumulation (UE LumenReflectionDenoiserTemporal.usf): runs strictly
// on active glossy 8x8 tiles via indirect dispatch, computes 5x5 (21-tap)
// denoiser-space YCoCg neighborhood statistics from LDS (never collapsing sigma
// to 0 on normal-mapped metals), selects between surface and virtual-hit history
// by neighborhood error, and tracks raw luminance second moment E[L^2].
@compute @workgroup_size(8, 8) fn accumulateFieldReflections(
    @builtin(workgroup_id) wid: vec3u,
    @builtin(local_invocation_id) local: vec3u,
    @builtin(local_invocation_index) lid: u32,
    @builtin(num_workgroups) groups: vec3u) {
  let extent = fieldFrame.gather.zw;
  let count = extent.x * extent.y;
  let tileSlot = wid.x + wid.y * groups.x;
  let listsValid = arrayLength(&reflectionListsIn) >= 5u;
  let activeCount = select(0u, reflectionListsIn[0u], listsValid);
  let tileValid = listsValid && tileSlot < activeCount &&
    (4u + tileSlot) < arrayLength(&reflectionListsIn) &&
    arrayLength(&reflectionTraced) >= count &&
    arrayLength(&reflectionPrevious) >= count &&
    arrayLength(&reflectionHistory) >= count &&
    all(textureDimensions(gbufferDepth) == extent) &&
    all(textureDimensions(gbufferMotion) == extent);
  let packed = select(0u, reflectionListsIn[4u + tileSlot], tileValid);
  let tileOrigin = vec2i(i32(packed & 0xffffu) * 8, i32(packed >> 16u) * 8);
  let hasRays = arrayLength(&reflectionTracedRays) >= count;

  // Cooperatively populate 12x12 LDS tile (must remain in uniform control flow).
  // wgTempSignal.w = 1.0 for traced/rough valid pixels, 2.0 for checkerboard-skipped glossy.
  for (var idx = lid; idx < 144u; idx += 64u) {
    var sig = vec4f(0.0);
    var posHit = vec4f(0.0);
    if (tileValid) {
      let lx = i32(idx % 12u);
      let ly = i32(idx / 12u);
      let q = tileOrigin + vec2i(lx - 2, ly - 2);
      if (all(q >= vec2i(0)) && all(q < vec2i(extent))) {
        let j = u32(q.y) * extent.x + u32(q.x);
        let s = reflectionTraced[j];
        if (s.w == 1.0) {
          sig = vec4f(reflectionRgbToYCoCg(reflectionClampRayIntensity(s.xyz)), 1.0);
        }
        // Only the inner 10x10 region needs world position + hit distance.
        if (lx >= 1 && lx <= 10 && ly >= 1 && ly <= 10 && loadStandardGBufferValid(gbufferNormal, q)) {
          let qDepth = textureLoad(gbufferDepth, q, 0);
          if (qDepth > 0.0 && qDepth <= 1.0) {
            let qPos = receiverPosition(vec2u(q), qDepth, extent);
            let d = select(0.0, reflectionTracedRays[j].fallback.w, hasRays);
            posHit = vec4f(qPos, d);
          }
        }
      }
    }
    wgTempSignal[idx] = sig;
    wgTempPosHit[idx] = posHit;
  }
  workgroupBarrier();

  if (!tileValid) { return; }
  let pixel = tileOrigin + vec2i(i32(local.x), i32(local.y));
  if (any(pixel < vec2i(0)) || any(pixel >= vec2i(extent))) { return; }
  let i = u32(pixel.y) * extent.x + u32(pixel.x);
  reflectionHistory[i] = ReflectionHistory(vec4f(0.0), vec4f(0.0), vec4f(0.0));
  let hasMomentsOut = i < arrayLength(&reflectionMomentsOut);
  if (hasMomentsOut) { reflectionMomentsOut[i] = 0.0; }

  let centerIdx = (local.y + 2u) * 12u + (local.x + 2u);
  let centerSig = wgTempSignal[centerIdx];
  if (centerSig.w < 0.5) { return; }
  var current = reflectionTraced[i];
  if (!loadStandardGBufferValid(gbufferNormal, pixel)) { return; }
  let surface = loadStandardGBufferNormalRoughness(gbufferNormal, pixel);
  let position = wgTempPosHit[centerIdx].xyz;

  // Pure rough pixel inside a mixed tile: deterministic cache signal needs no
  // temporal blending or spatial blur (keeps seam-free parity with inactive tiles).
  let tracedWeight = select(0.0, clamp(reflectionTracedRays[i].originWeight.w, 0.0, 1.0), hasRays);
  if (tracedWeight == 0.0) {
    let currentLum = reflectionLuminance(current.xyz);
    reflectionHistory[i] = ReflectionHistory(vec4f(current.xyz, 1.0), surface, vec4f(position, 1.0));
    if (hasMomentsOut) { reflectionMomentsOut[i] = currentLum * currentLum; }
    return;
  }
  let lx0 = local.x + 2u;
  let ly0 = local.y + 2u;
  let r0 = (ly0 - 2u) * 12u + lx0;
  let r1 = (ly0 - 1u) * 12u + lx0;
  let r2 = ly0 * 12u + lx0;
  let r3 = (ly0 + 1u) * 12u + lx0;
  let r4 = (ly0 + 2u) * 12u + lx0;
  let currentLum = reflectionLuminance(current.xyz);
  let centerYc = centerSig.xyz;

  // UE LumenReflectionDenoiserTemporal.usf:73-111: fully unrolled 5x5 (21-tap) neighborhood
  // in denoiser-space YCoCg (zero local arrays -> zero DXC VGPR spills).
  var m1 = centerYc;
  var m2 = centerYc * centerYc;
  var taps = 1.0;
  var closest = wgTempPosHit[centerIdx].w;
  refAccumStat(r0 - 1u, &m1, &m2, &taps); refAccumStat(r0, &m1, &m2, &taps); refAccumStat(r0 + 1u, &m1, &m2, &taps);
  refAccumStat(r1 - 2u, &m1, &m2, &taps); refAccumStat(r1 - 1u, &m1, &m2, &taps); refAccumStat(r1, &m1, &m2, &taps); refAccumStat(r1 + 1u, &m1, &m2, &taps); refAccumStat(r1 + 2u, &m1, &m2, &taps);
  refAccumStat(r2 - 2u, &m1, &m2, &taps); refAccumStat(r2 - 1u, &m1, &m2, &taps); refAccumStat(r2 + 1u, &m1, &m2, &taps); refAccumStat(r2 + 2u, &m1, &m2, &taps);
  refAccumStat(r3 - 2u, &m1, &m2, &taps); refAccumStat(r3 - 1u, &m1, &m2, &taps); refAccumStat(r3, &m1, &m2, &taps); refAccumStat(r3 + 1u, &m1, &m2, &taps); refAccumStat(r3 + 2u, &m1, &m2, &taps);
  refAccumStat(r4 - 1u, &m1, &m2, &taps); refAccumStat(r4, &m1, &m2, &taps); refAccumStat(r4 + 1u, &m1, &m2, &taps);
  refAccumClosest(r1 - 1u, position, surface, &closest); refAccumClosest(r1, position, surface, &closest); refAccumClosest(r1 + 1u, position, surface, &closest);
  refAccumClosest(r2 - 1u, position, surface, &closest); refAccumClosest(r2 + 1u, position, surface, &closest);
  refAccumClosest(r3 - 1u, position, surface, &closest); refAccumClosest(r3, position, surface, &closest); refAccumClosest(r3 + 1u, position, surface, &closest);
  if (taps < 0.5) {
    m1 = centerYc;
    m2 = centerYc * centerYc;
    taps = 1.0;
  }
  let mean = m1 / max(taps, 1.0);
  let sigma = sqrt(max(m2 / max(taps, 1.0) - mean * mean, vec3f(0.0)));
  let spread = sigma * REFLECTION_CLAMP_SIGMA;
  var radiance = current.xyz;
  var age = 1.0;
  var secondMoment = currentLum * currentLum;
  let temporal = unpackSceneTemporalV1(textureLoad(gbufferMotion, pixel, 0));
  if (temporal.motionValid && all(abs(temporal.motionUv) < vec2f(4.0))) {
    let currentUv = (vec2f(pixel) + vec2f(0.5)) / vec2f(extent);
    let surfaceUv = currentUv - temporal.motionUv;
    let surfaceInBounds = all(surfaceUv >= vec2f(0.0)) && all(surfaceUv <= vec2f(1.0));
    var surfaceTap = ReflectionHistoryTap(vec3f(0.0), 0.0, 0.0, 0.0, 0.0);
    var virtualTap = ReflectionHistoryTap(vec3f(0.0), 0.0, 0.0, 0.0, 0.0);
    // Both reprojections need a prior receiver. A virtual hit can still be
    // on screen when its reflecting surface appears for the first time.
    if (surfaceInBounds) {
      surfaceTap = sampleReflectionHistoryAt(surfaceUv, extent, position, surface, false);
      let virtualUv = reflectionHistoryUv(position, closest, currentUv, surfaceUv);
      virtualTap = sampleReflectionHistoryAt(virtualUv, extent, position, surface, true);
    }
    if (virtualTap.support > 0.0 || surfaceTap.support > 0.0) {
      let hitYc = reflectionRgbToYCoCg(virtualTap.radiance);
      let surfYc = reflectionRgbToYCoCg(surfaceTap.radiance);
      let clampedHit = clamp(hitYc, mean - spread, mean + spread);
      let clampedSurf = clamp(surfYc, mean - spread, mean + spread);
      // UE LumenReflectionDenoiserTemporal.usf:495-509: pick whichever history
      // matches the current neighborhood best, avoiding parallax jumps on
      // curved/bumpy metals while preserving virtual-hit tracking on flat reflectors.
      var surfaceAlpha = 0.0;
      if (!(virtualTap.support > 0.0)) {
        surfaceAlpha = 1.0;
      } else if (surfaceTap.support > 0.0) {
        let hitErr = length(mean - hitYc);
        let surfErr = length(mean - surfYc);
        if (hitErr > surfErr + 0.01) {
          // On a flat reflector the traced lobe moves with the virtual hit.
          // Give surface motion weight when the sampled normal changes over
          // the GGX lobe width, or the signal includes the rough surface lobe.
          let lobeWidth = max(surface.w * surface.w, 1e-4);
          let curvature = saturate(virtualTap.normalDeviationSq / (lobeWidth * lobeWidth));
          surfaceAlpha = 0.8 * mix(1.0, curvature, tracedWeight);
        }
      }
      let clampedYCoCg = mix(clampedHit, clampedSurf, surfaceAlpha);
      let historyAge = select(virtualTap.age, surfaceTap.age, surfaceAlpha > 0.5);
      // A static neighborhood can miss a rare bright sample. Weight its clamp
      // as one observation against the history accepted for this receiver.
      let motionPixels = length(temporal.motionUv * vec2f(extent));
      let clipWeight = mix(1.0 / (1.0 + historyAge), 1.0, saturate(motionPixels));
      let historyRgb = mix(virtualTap.radiance, surfaceTap.radiance, surfaceAlpha);
      let history = mix(historyRgb, max(reflectionYCoCgToRgb(clampedYCoCg), vec3f(0.0)), clipWeight);
      let historyMoment = mix(virtualTap.secondMoment, surfaceTap.secondMoment, surfaceAlpha);
      let limit = reflectionMaxFrames(surface.w);
      let n = min(historyAge, limit - 1.0);
      let alpha = 1.0 / (n + 1.0);
      radiance = mix(history, reflectionClampRayIntensity(current.xyz), alpha);
      // UE LumenReflectionDenoiserTemporal.usf:548: accumulate raw input E[L^2]
      // so the spatial filter sees true sample variance.
      secondMoment = mix(historyMoment, currentLum * currentLum, alpha);
      age = n + 1.0;
    }
  }
  reflectionHistory[i] = ReflectionHistory(vec4f(radiance, age), surface, vec4f(position, 1.0));
  if (hasMomentsOut) { reflectionMomentsOut[i] = secondMoment; }
}

// 12x12 workgroup LDS cache for active-tile spatial filtering (8x8 tile + 2px
// apron for disocclusion 5x5 tent): 144 x 48B = 6.9 KB LDS, cutting global
// memory traffic from 9-25 uncached 48B reads/pixel to 2.25 coalesced reads.
var<workgroup> wgSpatialRadAge: array<vec4f, 144>;
var<workgroup> wgSpatialSurf: array<vec4f, 144>;
var<workgroup> wgSpatialPos: array<vec4f, 144>;

// UE LumenReflectionDenoiserSpatial.usf:32-213: indirect active-tile 8x8
// variance-gated bilateral spatial filter over the LDS tile with Karis
// tonemapping and smooth specular-lobe normal/depth/luminance weights.
@compute @workgroup_size(8, 8) fn filterFieldReflections(
    @builtin(workgroup_id) wid: vec3u,
    @builtin(local_invocation_id) local: vec3u,
    @builtin(local_invocation_index) lid: u32,
    @builtin(num_workgroups) groups: vec3u) {
  let extent = fieldFrame.gather.zw;
  let count = extent.x * extent.y;
  let tileSlot = wid.x + wid.y * groups.x;
  let listsValid = arrayLength(&reflectionListsIn) >= 5u;
  let activeCount = select(0u, reflectionListsIn[0u], listsValid);
  let tileValid = listsValid && tileSlot < activeCount &&
    (4u + tileSlot) < arrayLength(&reflectionListsIn) &&
    arrayLength(&reflectionAccumulated) >= count &&
    arrayLength(&reflectionDenoised) >= count;
  let packed = select(0u, reflectionListsIn[4u + tileSlot], tileValid);
  let tileOrigin = vec2i(i32(packed & 0xffffu) * 8, i32(packed >> 16u) * 8);

  // Cooperatively populate 12x12 LDS tile (must remain in uniform control flow).
  for (var idx = lid; idx < 144u; idx += 64u) {
    var radAge = vec4f(0.0);
    var surf = vec4f(0.0);
    var pos = vec4f(0.0);
    if (tileValid) {
      let lx = i32(idx % 12u);
      let ly = i32(idx / 12u);
      let q = tileOrigin + vec2i(lx - 2, ly - 2);
      if (all(q >= vec2i(0)) && all(q < vec2i(extent))) {
        let rec = reflectionAccumulated[u32(q.y) * extent.x + u32(q.x)];
        radAge = rec.radiance;
        surf = rec.normalRoughness;
        pos = rec.position;
      }
    }
    wgSpatialRadAge[idx] = radAge;
    wgSpatialSurf[idx] = surf;
    wgSpatialPos[idx] = pos;
  }
  workgroupBarrier();

  if (!tileValid) { return; }
  let pixel = tileOrigin + vec2i(i32(local.x), i32(local.y));
  if (any(pixel < vec2i(0)) || any(pixel >= vec2i(extent))) { return; }
  let i = u32(pixel.y) * extent.x + u32(pixel.x);
  reflectionDenoised[i] = vec4f(0.0);

  let centerIdx = (local.y + 2u) * 12u + (local.x + 2u);
  let centerPos = wgSpatialPos[centerIdx];
  if (centerPos.w != 1.0) { return; }
  let centerRadAge = wgSpatialRadAge[centerIdx];
  let centerSurf = wgSpatialSurf[centerIdx];

  let roughness = centerSurf.w;
  let lobeBlend = reflectionLobeBlend(roughness);
  let kernelRadius = 8.0 * clamp(roughness * 8.0, 0.0, 1.0);
  if (!(lobeBlend > 0.0) || kernelRadius <= 1.0) {
    reflectionDenoised[i] = vec4f(centerRadAge.xyz, 1.0);
    return;
  }

  let centerLum = reflectionLuminance(centerRadAge.xyz);
  let secondMoment = select(centerLum * centerLum, reflectionMomentsIn[i], i < arrayLength(&reflectionMomentsIn));
  let stdDev = sqrt(max(secondMoment - centerLum * centerLum, 0.0));
  // UE MaxDisocclusionFrames = 2: age=1 -> 1.0, age=2 -> 0.5, age>=3 -> 0.0.
  let disocclusion = 1.0 - clamp((centerRadAge.w - 1.0) * 0.5, 0.0, 1.0);
  let relStdDev = stdDev / max(centerLum, 0.1);
  // Smooth ramp avoids binary on/off popping when relStdDev hovers near 0.5.
  let filterStrength = clamp((relStdDev - 0.15) / 0.35 + disocclusion, 0.0, 1.0);
  if (!(filterStrength > 0.01)) {
    reflectionDenoised[i] = vec4f(centerRadAge.xyz, 1.0);
    return;
  }

  let camDist = max(length(view.cameraPos - centerPos.xyz), 1e-3);
  let invCamDist = 1.0 / camDist;
  let lobeHalfAngle = clamp((roughness * roughness * 1.5707963 + 0.05) * mix(1.0, 4.0, disocclusion), 0.05, 1.5707963);
  let cosLobe = cos(lobeHalfAngle);
  let invCosSpan = 1.0 / max(1.0 - cosLobe, 1e-4);
  let radius = select(1, 2, centerRadAge.w < 4.0 || relStdDev > 0.5);
  let centerWeight = f32((radius + 1) * (radius + 1));
  var sum = centerRadAge.xyz * centerWeight;
  var total = centerWeight;
  for (var dy = -radius; dy <= radius; dy++) {
    let rowBase = u32(i32(local.y) + 2 + dy) * 12u;
    let wy = f32(radius + 1 - abs(dy));
    for (var dx = -radius; dx <= radius; dx++) {
      if (dx == 0 && dy == 0) { continue; }
      let nIdx = rowBase + u32(i32(local.x) + 2 + dx);
      let otherPos = wgSpatialPos[nIdx];
      if (otherPos.w != 1.0) { continue; }
      let relDepth = abs(dot(otherPos.xyz - centerPos.xyz, centerSurf.xyz)) * invCamDist;
      if (relDepth >= 0.05) { continue; }
      let depthWeight = exp2(-10000.0 * relDepth * relDepth);
      let otherSurf = wgSpatialSurf[nIdx];
      let normalWeight = clamp((dot(centerSurf.xyz, otherSurf.xyz) - cosLobe) * invCosSpan, 0.0, 1.0);
      let roughWeight = 1.0 - clamp(abs(otherSurf.w - roughness) * 4.0, 0.0, 1.0);
      let w = f32(radius + 1 - abs(dx)) * wy * depthWeight * normalWeight * roughWeight;
      if (!(w > 1e-4)) { continue; }
      sum += wgSpatialRadAge[nIdx].xyz * w;
      total += w;
    }
  }
  let filtered = sum / max(total, 1e-30);
  reflectionDenoised[i] = vec4f(mix(centerRadAge.xyz, filtered, lobeBlend * filterStrength), 1.0);
}
#endif
