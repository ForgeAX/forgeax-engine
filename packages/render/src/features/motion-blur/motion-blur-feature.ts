import type { RenderGraphBuilder, RenderGraphError } from '@forgeax/engine-render-graph';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RenderError } from '../../errors/render';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../../render-pipeline';
import { SCENE_DATA_TEMPORAL_V1_SCHEMA } from '../../temporal/scene-data';
import { addTypedFullscreenPass } from '../../typed-render-graph-primitives';
import type {
  RenderFeaturePlan,
  RenderFeaturePlanContext,
  RenderFeaturePlanView,
  RenderFeatureWorkPlan,
} from '../plan';
import { captureUnusedSurfaceData } from '../surface-data-usage';
import type { RenderFeature, RenderFeatureExtractContext } from '../types';
import { MOTION_BLUR_FEATURE_IDENTITY } from './motion-blur-execution';
import {
  MOTION_BLUR_PARAMS_BYTE_SIZE,
  type MotionBlurParams,
  motionBlurTemporalDemand,
  packMotionBlurParams,
  validateMotionBlurParams,
} from './motion-blur-params';

export { MOTION_BLUR_FEATURE_IDENTITY } from './motion-blur-execution';

export function addMotionBlurPass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: RenderPipelineTarget,
  temporal: RenderPipelineTarget,
  output: RenderPipelineTarget,
): Result<void, RenderGraphError> {
  return addTypedFullscreenPass(graph, {
    name: 'motion-blur',
    shader: MOTION_BLUR_FEATURE_IDENTITY,
    input,
    additionalReads: [{ key: 'scene-temporal', target: temporal }],
    outputs: [output],
  });
}

interface MotionBlurSourceFrame {
  readonly params: MotionBlurParams;
}
interface MotionBlurFrameTiming {
  readonly frameDeltaSeconds: number;
  readonly reset: boolean;
}

export interface MotionBlurFeatureInput {
  readonly params: Partial<MotionBlurParams> | undefined;
  readonly frameDeltaSeconds?: number;
  readonly reset?: boolean;
}

/**
 * Compute owner for the long-vector lane.  The summary is one 32-byte record
 * per 16x16 tile and the reconstruction is fused: a long vector reuses an
 * even-pixel (half-resolution) source lattice and performs depth-guided
 * acceptance in the same dispatch. There is no scatter, atomic, or
 * radius-squared neighbourhood work.
 */
export const MOTION_BLUR_COMPUTE_WGSL = `struct MotionBlurComputeParams {
  shutterAngle : f32,
  maxRadiusPixels : f32,
  sampleCount : u32,
  reset : u32,
  targetFps : f32,
  exposureScale : f32,
  frameDeltaSeconds : f32,
  flags : u32,
};

struct MotionBlurTileSummary {
  // The two motion lanes retain the source pixel that supplied the direction.
  // Those anchors let a bounded midpoint tap hit a sparse source without
  // adding a color read or growing the 32-byte per-tile summary.
  maxMotionAndLength : vec4<f32>,
  secondaryMotionAndDepth : vec4<f32>,
};

struct TemporalSample {
  motion : vec2<f32>,
  depth : f32,
  reactive : f32,
  validDepth : bool,
  motionValid : bool,
};

struct MotionBlurSupport {
  primaryMotion : vec2<f32>,
  secondaryMotion : vec2<f32>,
  primaryAnchor : vec2<i32>,
  secondaryAnchor : vec2<i32>,
  primaryRadius : f32,
  secondaryRadius : f32,
  valid : bool,
  longVector : bool,
};

struct MotionBlurTap {
  pixel : vec2<i32>,
  fallbackPixel : vec2<i32>,
  valid : bool,
  fallbackValid : bool,
};

struct MotionBlurFilter {
  color : array<vec4<f32>, 4>,
  depth : array<f32, 4>,
  coverage : array<f32, 4>,
  receiver : vec2<i32>,
  motion : vec2<f32>,
  radius : f32,
  receiverMask : u32,
  validMask : u32,
  valid : bool,
};

struct MotionBlurCacheSample {
  color : vec4<f32>,
  coverage : f32,
  valid : bool,
};

struct MotionBlurSource {
  pixel : vec2<i32>,
  motion : vec2<f32>,
  depth : f32,
  radius : f32,
  coverage : array<f32, 4>,
  receiverMask : u32,
  valid : bool,
};

struct MotionLanePair {
  primary : vec2<f32>,
  primaryLen : f32,
  primaryAnchor : vec2<i32>,
  secondary : vec2<f32>,
  secondaryLen : f32,
  secondaryAnchor : vec2<i32>,
};

@group(0) @binding(0) var currentColor : texture_2d<f32>;
@group(0) @binding(1) var sceneTemporal : texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> tileSummary : array<MotionBlurTileSummary>;
@group(0) @binding(3) var outputColor : texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var<uniform> params : MotionBlurComputeParams;

// Reconstruct a bounded part of a partially covered opaque edge and fund it
// by attenuating the matching empty-background trail. The fixed factor keeps
// the work and the energy adjustment independent of the blur radius.
const EDGE_FILL_FACTOR : f32 = 0.99;

// One 8x8 workgroup covers a 16x16 tile. Each invocation reads a 2x2
// footprint, then the workgroup reduction combines the values without
// write contention or a serial 256-pixel loop.
var<workgroup> tileMotionScratch : array<vec2<f32>, 64>;
var<workgroup> tileLengthScratch : array<f32, 64>;
var<workgroup> tileSourceScratch : array<vec2<i32>, 64>;
var<workgroup> tileSecondaryMotionScratch : array<vec2<f32>, 64>;
var<workgroup> tileSecondaryLengthScratch : array<f32, 64>;
var<workgroup> tileSecondarySourceScratch : array<vec2<i32>, 64>;
// The reconstruction workgroup owns a 4x4 half-resolution result cache for
// its 8x8 output footprint. Each owner computes the complete bounded support
// filter once. Full-resolution lanes only select a depth-compatible cached
// result after the uniform barrier, with no cross-workgroup dependency.
// Four quadrants are kept per half-cell. Each owner pays four receiver
// center-color reads and at most supportCount (<=15) accepted source-color
// reads; midpoint anchor recovery reuses an existing slot and adds no read
// budget. The shared result retains odd/even coverage instead of spreading an
// odd row across both rows.
var<workgroup> halfFilteredColor : array<vec4<f32>, 64>;
var<workgroup> halfFilteredDepth : array<f32, 64>;
var<workgroup> halfFilteredCoverage : array<f32, 64>;
var<workgroup> halfFilteredReceiver : array<vec2<i32>, 16>;
var<workgroup> halfFilteredMotion : array<vec2<f32>, 16>;
var<workgroup> halfFilteredRadius : array<f32, 16>;
var<workgroup> halfFilteredValid : array<u32, 64>;
var<workgroup> longVectorScratch : array<u32, 64>;
// A reconstruct workgroup covers one 8x8 output footprint. Its first lane
// derives the complete bounded tile neighbourhood once and publishes the top
// two source directions for all lanes and all designated half-resolution
// owners. This keeps summary work O(P/T^2), rather than repeating a tile walk
// per output pixel.
var<workgroup> neighbourhoodMotionClass : u32;
var<workgroup> neighbourhoodPrimaryMotion : vec2<f32>;
var<workgroup> neighbourhoodPrimaryLength : f32;
var<workgroup> neighbourhoodPrimaryAnchor : vec2<i32>;
var<workgroup> neighbourhoodSecondaryMotion : vec2<f32>;
var<workgroup> neighbourhoodSecondaryLength : f32;
var<workgroup> neighbourhoodSecondaryAnchor : vec2<i32>;

// maxRadiusPixels is authored at [0,64], so a 16-pixel tile support reaches
// at most four tiles. Clip the bounded 9x9 window to the authored reach and
// image bounds before testing its workgroup-to-tile AABB distance.
const STATIONARY_MOTION : u32 = 0u;
const SHORT_MOTION : u32 = 1u;
const COMPLEX_MOTION : u32 = 2u;
const MIN_SUPPORT_PIXELS : f32 = 1e-5;
const LONG_SUPPORT_PIXELS : f32 = 8.0;
const MAX_TILE_REACH : i32 = 4;

fn finite(value : f32) -> bool {
  return value == value && abs(value) < 3.402823e+38;
}

fn pixelInBounds(pixel : vec2<i32>, dimensions : vec2<i32>) -> bool {
  return pixel.x >= 0 && pixel.y >= 0 && pixel.x < dimensions.x && pixel.y < dimensions.y;
}

fn decodeDepth(packed : f32) -> f32 {
  if (packed < 0.0) { return 0.0; }
  return exp2(packed) - 1.0;
}

fn temporalAt(pixel : vec2<i32>, dimensions : vec2<i32>) -> TemporalSample {
  let samplePixel = clamp(pixel, vec2<i32>(0), dimensions - vec2<i32>(1));
  let packed = textureLoad(sceneTemporal, samplePixel, 0);
  let invalidMotion = packed.w >= 2.0;
  return TemporalSample(
    packed.xy,
    decodeDepth(packed.z),
    clamp(packed.w - select(0.0, 2.0, invalidMotion), 0.0, 1.0),
    packed.z >= 0.0,
    !invalidMotion,
  );
}

fn depthReject(center : f32, sample : f32) -> bool {
  return sample > center + max(0.01, center * 0.01);
}

fn distinctDirection(a : vec2<f32>, b : vec2<f32>) -> bool {
  let aLength = length(a);
  let bLength = length(b);
  if (aLength <= 1e-5 || bLength <= 1e-5) { return false; }
  // Keep only genuinely different directions. Opposite signs still carry
  // separate source segments, while nearly parallel candidates do not spend
  // the bounded second-direction slot.
  return abs(dot(a / aLength, b / bLength)) < 0.94;
}

fn sourceVelocitySegmentCovers(
  receiverPixel : vec2<i32>,
  sourcePixel : vec2<i32>,
  motionPixels : vec2<f32>,
  radius : f32,
) -> bool {
  let delta = vec2<f32>(receiverPixel - sourcePixel);
  let motionLength = length(motionPixels);
  if (motionLength <= 1e-5 || radius <= 1e-5) { return false; }
  let direction = motionPixels / motionLength;
  let along = dot(delta, direction);
  let perpendicular = abs(delta.x * direction.y - delta.y * direction.x);
  // A source segment owns a one-pixel coverage tube. This is a bounded
  // geometric test, not a radius-sized source scan, and lets a sparse mover
  // cover a static receiver without accepting a far/orthogonal source.
  return abs(along) <= radius + 0.75 && perpendicular <= 0.75;
}

fn symmetricOffset(index : u32, count : u32, motion : vec2<f32>) -> vec2<f32> {
  let denominator = max(f32(count), 1.0);
  return motion * (2.0 * (f32(index) + 0.5) / denominator - 1.0);
}

fn tileIntersectsWorkgroupSupport(
  workgroupBase : vec2<i32>,
  candidateTile : vec2<i32>,
  dimensions : vec2<i32>,
  supportRadius : f32,
) -> bool {
  // A workgroup's 8x8 rectangle is the conservative receiver domain for one
  // shared metadata walk. The AABB lower bound includes every pixel in that
  // rectangle that can reach the candidate tile, including diagonal/sign
  // variants, while rejecting a tile fully outside the support.
  let tileMin = vec2<f32>(candidateTile * 16);
  let tileMax = min(tileMin + vec2<f32>(16.0), vec2<f32>(dimensions));
  let groupMin = vec2<f32>(workgroupBase) + vec2<f32>(0.5);
  let groupMax = min(groupMin + vec2<f32>(8.0), vec2<f32>(dimensions));
  let dx = max(max(tileMin.x - groupMax.x, 0.0), groupMin.x - tileMax.x);
  let dy = max(max(tileMin.y - groupMax.y, 0.0), groupMin.y - tileMax.y);
  let distance = vec2<f32>(dx, dy);
  return dot(distance, distance) <= supportRadius * supportRadius + 1.0;
}

fn considerMotionLane(
  pair : MotionLanePair,
  motion : vec2<f32>,
  len : f32,
  anchor : vec2<i32>,
) -> MotionLanePair {
  var out = pair;
  if (len > out.primaryLen) {
    if (out.primaryLen > 1e-5 && distinctDirection(motion, out.primary) && out.primaryLen > out.secondaryLen) {
      out.secondary = out.primary;
      out.secondaryLen = out.primaryLen;
      out.secondaryAnchor = out.primaryAnchor;
    }
    out.primary = motion;
    out.primaryLen = len;
    out.primaryAnchor = anchor;
  } else if (len > out.secondaryLen && distinctDirection(out.primary, motion)) {
    out.secondary = motion;
    out.secondaryLen = len;
    out.secondaryAnchor = anchor;
  }
  return out;
}

fn scanTileNeighbourhood(workgroupBase : vec2<i32>, dimensions : vec2<i32>) {
  let tiles = (vec2<u32>(dimensions) + vec2<u32>(15)) / vec2<u32>(16);
  let tileCoordinate = workgroupBase / vec2<i32>(16);
  let current = tileSummary[u32(tileCoordinate.y) * tiles.x + u32(tileCoordinate.x)];
  let scale = vec2<f32>(dimensions) * params.exposureScale;
  let curP = current.maxMotionAndLength.xy * scale;
  let curS = current.secondaryMotionAndDepth.xy * scale;
  var best = MotionLanePair(
    curP, length(curP), vec2<i32>(i32(current.maxMotionAndLength.z), i32(current.maxMotionAndLength.w)),
    curS, length(curS), vec2<i32>(i32(current.secondaryMotionAndDepth.z), i32(current.secondaryMotionAndDepth.w)),
  );
  let supportRadius = min(max(params.maxRadiusPixels, 1.0), 64.0);
  let tileReach = min(MAX_TILE_REACH, max(1, i32(ceil(supportRadius / 16.0))));
  let tileMin = max(tileCoordinate - vec2<i32>(tileReach), vec2<i32>(0));
  let tileMax = min(tileCoordinate + vec2<i32>(tileReach), vec2<i32>(tiles) - 1);
  for (var y = tileMin.y; y <= tileMax.y; y += 1) {
    for (var x = tileMin.x; x <= tileMax.x; x += 1) {
      let candidateTile = vec2<i32>(x, y);
      if (all(candidateTile == tileCoordinate) || !tileIntersectsWorkgroupSupport(workgroupBase, candidateTile, dimensions, supportRadius)) { continue; }
      let c = tileSummary[u32(y) * tiles.x + u32(x)];
      if (all(c.maxMotionAndLength.xy == vec2<f32>(0.0))) { continue; }
      let cp = c.maxMotionAndLength.xy * scale;
      best = considerMotionLane(best, cp, length(cp), vec2<i32>(i32(c.maxMotionAndLength.z), i32(c.maxMotionAndLength.w)));
      let cs = c.secondaryMotionAndDepth.xy * scale;
      let csl = length(cs);
      if (csl > best.secondaryLen && distinctDirection(best.primary, cs)) {
        best.secondary = cs;
        best.secondaryLen = csl;
        best.secondaryAnchor = vec2<i32>(i32(c.secondaryMotionAndDepth.z), i32(c.secondaryMotionAndDepth.w));
      }
    }
  }
  let maxLength = max(best.primaryLen, best.secondaryLen);
  let upperRadius = min(maxLength * clamp(params.shutterAngle / 360.0, 0.0, 1.0) * 0.5, params.maxRadiusPixels);
  let safelyShort = params.maxRadiusPixels <= LONG_SUPPORT_PIXELS || upperRadius < LONG_SUPPORT_PIXELS * 0.9999;
  let safelyStationary = upperRadius < MIN_SUPPORT_PIXELS * 0.9999;
  neighbourhoodMotionClass = select(select(COMPLEX_MOTION, SHORT_MOTION, safelyShort), STATIONARY_MOTION, safelyStationary);
  neighbourhoodPrimaryMotion = best.primary;
  neighbourhoodPrimaryLength = best.primaryLen;
  neighbourhoodPrimaryAnchor = best.primaryAnchor;
  neighbourhoodSecondaryMotion = best.secondary;
  neighbourhoodSecondaryLength = best.secondaryLen;
  neighbourhoodSecondaryAnchor = best.secondaryAnchor;
}

fn validMotionParameters() -> bool {
  return
    finite(params.frameDeltaSeconds) &&
    params.frameDeltaSeconds > 0.0 &&
    params.frameDeltaSeconds <= 0.1 &&
    finite(params.exposureScale) &&
    params.exposureScale > 0.0 &&
    finite(params.targetFps) &&
    params.targetFps >= 0.0 &&
    params.targetFps <= 240.0 &&
    params.targetFps == floor(params.targetFps) &&
    params.sampleCount >= 4u &&
    params.maxRadiusPixels > 0.0 &&
    finite(params.maxRadiusPixels) &&
    params.shutterAngle > 0.0;
}

fn sourceMotionPixels(sample : TemporalSample, dimensions : vec2<i32>) -> vec2<f32> {
  return sample.motion * vec2<f32>(dimensions) * params.exposureScale;
}

fn sourceRadius(motionPixels : vec2<f32>, shutter : f32) -> f32 {
  return min(length(motionPixels) * shutter * 0.5, params.maxRadiusPixels);
}

fn resolveMotionBlurSupport(
  pixel : vec2<i32>,
  dimensions : vec2<i32>,
  center : TemporalSample,
  inBounds : bool,
) -> MotionBlurSupport {
  var empty = MotionBlurSupport(
    vec2<f32>(0.0),
    vec2<f32>(0.0),
    vec2<i32>(0),
    vec2<i32>(0),
    0.0,
    0.0,
    false,
    false,
  );
  if (!inBounds || !center.validDepth || !center.motionValid) { return empty; }
  let shutter = clamp(params.shutterAngle / 360.0, 0.0, 1.0);
  let centerMotion = sourceMotionPixels(center, dimensions);
  let centerLength = length(centerMotion);
  var best = MotionLanePair(
    centerMotion, centerLength, pixel,
    neighbourhoodSecondaryMotion, neighbourhoodSecondaryLength, neighbourhoodSecondaryAnchor,
  );
  if (neighbourhoodPrimaryLength > best.primaryLen) {
    if (distinctDirection(best.primary, neighbourhoodPrimaryMotion)) {
      best.secondary = best.primary;
      best.secondaryLen = best.primaryLen;
      best.secondaryAnchor = pixel;
    }
    best.primary = neighbourhoodPrimaryMotion;
    best.primaryLen = neighbourhoodPrimaryLength;
    best.primaryAnchor = neighbourhoodPrimaryAnchor;
  } else if (neighbourhoodPrimaryLength > best.secondaryLen && distinctDirection(best.primary, neighbourhoodPrimaryMotion)) {
    best.secondary = neighbourhoodPrimaryMotion;
    best.secondaryLen = neighbourhoodPrimaryLength;
    best.secondaryAnchor = neighbourhoodPrimaryAnchor;
  }
  if (best.secondaryLen <= 1e-5 || !distinctDirection(best.primary, best.secondary)) {
    best.secondary = vec2<f32>(0.0);
    best.secondaryLen = 0.0;
  }
  empty.primaryMotion = best.primary;
  empty.secondaryMotion = best.secondary;
  empty.primaryAnchor = best.primaryAnchor;
  empty.secondaryAnchor = best.secondaryAnchor;
  empty.primaryRadius = sourceRadius(best.primary, shutter);
  empty.secondaryRadius = sourceRadius(best.secondary, shutter);
  empty.valid = empty.primaryRadius > MIN_SUPPORT_PIXELS || empty.secondaryRadius > MIN_SUPPORT_PIXELS;
  empty.longVector = max(empty.primaryRadius, empty.secondaryRadius) > LONG_SUPPORT_PIXELS;
  return empty;
}

fn sourceAnchorForReceiver(
  receiverPixel : vec2<i32>,
  anchor : vec2<i32>,
  motion : vec2<f32>,
  dimensions : vec2<i32>,
) -> vec2<i32> {
  // A tile summary has one source anchor, while a horizontal source may span
  // the tile's perpendicular axis. Project that anchor onto the receiver's
  // motion line before the midpoint read. The following source footprint
  // validates the projected pixel, so a thin or off-axis source cannot be
  // invented by the projection.
  let motionLength = length(motion);
  if (motionLength <= 1e-5) { return anchor; }
  let direction = motion / motionLength;
  let delta = vec2<f32>(receiverPixel - anchor);
  let perpendicular = delta - direction * dot(delta, direction);
  let projected = vec2<f32>(anchor) + perpendicular;
  let candidate = vec2<i32>(floor(projected + vec2<f32>(0.5)));
  return clamp(candidate, vec2<i32>(0), dimensions - vec2<i32>(1));
}

fn supportTapPixel(
  receiverPixel : vec2<i32>,
  offset : vec2<f32>,
  dimensions : vec2<i32>,
) -> vec2<i32> {
  let dimensionsF = vec2<f32>(dimensions);
  let uv = (vec2<f32>(receiverPixel) + vec2<f32>(0.5) + offset) / dimensionsF;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x >= 1.0 || uv.y >= 1.0) {
    return vec2<i32>(-1);
  }
  return vec2<i32>(floor(uv * dimensionsF));
}

fn supportTap(
  receiverPixel : vec2<i32>,
  index : u32,
  count : u32,
  motion : vec2<f32>,
  radius : f32,
  anchor : vec2<i32>,
  dimensions : vec2<i32>,
) -> MotionBlurTap {
  // Preserve the geometric midpoint as the primary sample. The source anchor
  // is a recovery coordinate for a sparse tile summary, not a replacement for
  // the receiver's authored support. It is tried only when this midpoint has
  // no valid source, and therefore never adds a color read or a tap.
  var fallbackPixel = vec2<i32>(0);
  var fallbackValid = false;
  if (index == count / 2u) {
    fallbackPixel = sourceAnchorForReceiver(receiverPixel, anchor, motion, dimensions);
    fallbackValid = pixelInBounds(fallbackPixel, dimensions);
  }
  let direction = motion / max(length(motion), 1e-5);
  let offset = symmetricOffset(index, count, direction * radius);
  let candidate = supportTapPixel(receiverPixel, offset, dimensions);
  return MotionBlurTap(candidate, fallbackPixel, pixelInBounds(candidate, dimensions), fallbackValid);
}

fn shortSourceCovers(
  receiverPixel : vec2<i32>,
  sourcePixel : vec2<i32>,
  centerDepth : f32,
  shutter : f32,
  dimensions : vec2<i32>,
) -> bool {
  let source = temporalAt(sourcePixel, dimensions);
  if (!source.validDepth || !source.motionValid || depthReject(centerDepth, source.depth)) {
    return false;
  }
  let motionPixels = sourceMotionPixels(source, dimensions);
  let radius = sourceRadius(motionPixels, shutter);
  return sourceVelocitySegmentCovers(receiverPixel, sourcePixel, motionPixels, radius);
}

// A half-resolution owner represents a complete 2x2 receiving footprint. The
// source motion test is evaluated against every receiving pixel in that
// footprint, so odd/even rows and columns remain visible without a second
// filter pass or an unbounded neighbourhood walk.
fn sourceAtFootprint(
  receiverPixel : vec2<i32>,
  sourcePixel : vec2<i32>,
  centerDepth : f32,
  shutter : f32,
  dimensions : vec2<i32>,
) -> MotionBlurSource {
  var selected = MotionBlurSource(vec2<i32>(0), vec2<f32>(0.0), 0.0, 0.0, array<f32, 4>(0.0, 0.0, 0.0, 0.0), 0u, false);
  var selectedDepth = 3.402823e+38;
  var coverage = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
  var selectedReceiverMask = 0u;
  for (var y = 0u; y < 2u; y += 1u) {
    for (var x = 0u; x < 2u; x += 1u) {
      let candidatePixel = sourcePixel + vec2<i32>(i32(x), i32(y));
      if (!pixelInBounds(candidatePixel, dimensions)) { continue; }
      let temporal = temporalAt(candidatePixel, dimensions);
      if (!temporal.validDepth || !temporal.motionValid || depthReject(centerDepth, temporal.depth)) { continue; }
      let motionPixels = sourceMotionPixels(temporal, dimensions);
      let radius = sourceRadius(motionPixels, shutter);
      let q = y * 2u + x;
      let receiver = receiverPixel + vec2<i32>(i32(x), i32(y));
      if (!pixelInBounds(receiver, dimensions) || !sourceVelocitySegmentCovers(receiver, candidatePixel, motionPixels, radius)) { continue; }
      let receiverMask = 1u << q;
      if (!selected.valid || temporal.depth < selectedDepth) {
        selected = MotionBlurSource(candidatePixel, motionPixels, temporal.depth, radius, array<f32, 4>(0.0, 0.0, 0.0, 0.0), receiverMask, true);
        selectedDepth = temporal.depth;
        coverage = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
        selectedReceiverMask = receiverMask;
      }
      if (abs(temporal.depth - selectedDepth) <= 1e-4) {
        coverage[q] += 1.0;
        selectedReceiverMask |= receiverMask;
      }
    }
  }
  if (selected.valid) {
    for (var q = 0u; q < 4u; q += 1u) {
      selected.coverage[q] = min(coverage[q], 1.0) * select(0.0, 1.0, (selectedReceiverMask & (1u << q)) != 0u);
    }
    selected.receiverMask = selectedReceiverMask;
  }
  return selected;
}

fn midpointTileOwnership(
  receiverPixel : vec2<i32>,
  source : MotionBlurSource,
) -> f32 {
  // A recovered tile anchor represents one two-pixel source footprint. The
  // footprint is split across the finite, geometrically derived tile bands of
  // the support segment. One half-cell owner per band claims the represented
  // midpoint slot, rather than painting every receiver in the interval.
  let sourcePixel = source.pixel;
  let motionLength = length(source.motion);
  if (motionLength <= 1e-5 || source.radius <= 1e-5) { return 0.0; }
  let receiverTile = receiverPixel / vec2<i32>(16);
  let sourceTile = sourcePixel / vec2<i32>(16);
  let tileDelta = vec2<f32>(sourceTile - receiverTile);
  let direction = source.motion / motionLength;
  let along = abs(dot(tileDelta, direction));
  let perpendicular = abs(tileDelta.x * direction.y - tileDelta.y * direction.x);
  let tileReach = min(4, max(1, i32(ceil(source.radius / 16.0))));
  if (along < 1.0 || ceil(along) > f32(tileReach) || perpendicular > 1.0) { return 0.0; }
  let groupBase = (receiverPixel / vec2<i32>(8)) * vec2<i32>(8);
  let local = receiverPixel - groupBase;
  let ownerX = select(
    clamp(((sourcePixel.x - groupBase.x) / 2) * 2, 0, 6),
    select(0, 6, sourcePixel.x > receiverPixel.x),
    sourcePixel.x != receiverPixel.x,
  );
  let ownerY = select(
    clamp(((sourcePixel.y - groupBase.y) / 2) * 2, 0, 6),
    select(0, 6, sourcePixel.y > receiverPixel.y),
    sourcePixel.y != receiverPixel.y,
  );
  if (local.x != ownerX || local.y != ownerY) { return 0.0; }
  let sourceFootprintLength = 2.0;
  let supportLength = max(2.0 * source.radius, sourceFootprintLength);
  // Divide the finite footprint ownership over every reachable tile band.
  // This keeps the total recovery mass bounded when the support grows from
  // 32 to 64 pixels while retaining a nonzero owner at any in-view band.
  return min(1.0, sourceFootprintLength / (supportLength * f32(tileReach)));
}

fn integrateLongColor(
  filtered : vec4<f32>,
  validCount : f32,
  hasAcceptedSource : bool,
  uncovered : f32,
  count : u32,
  supportCount : u32,
  centerColor : vec4<f32>,
  centerMoving : bool,
) -> vec4<f32> {
  // Uncovered ownership is decremented at the same time as validCount is incremented
  // for both geometric and midpoint-recovered samples. Keep the derived cap
  // as a guard against floating point accumulation and make the ownership
  // transfer explicit instead of adding an independent brightness term.
  let conservedUncovered = min(
    max(uncovered, 0.0),
    max(f32(supportCount) - validCount, 0.0),
  );
  // A moving receiver can be partially covered at a silhouette edge. Use the
  // accepted foreground only for the receiver's missing current coverage; a
  // fully covered receiver keeps the original center contribution and the
  // Dawn energy contract remains unchanged for uniform opaque surfaces.
  let acceptedColor = select(
    vec3<f32>(0.0),
    filtered.rgb / max(validCount, 1.0),
    hasAcceptedSource && validCount > 0.0,
  );
  // Preserve the color target's authored alpha as the output floor. It is
  // separate from the RGB test below, which identifies an empty background
  // receiver without treating alpha as a scene-coverage attachment.
  let missingForeground = 1.0 - clamp(centerColor.a, 0.0, 1.0);
  let edgeCoverage = select(missingForeground, 1.0, centerMoving);
  let edgeFill = acceptedColor * edgeCoverage * EDGE_FILL_FACTOR;
  let movingFallback = select(centerColor.rgb, edgeFill, hasAcceptedSource && validCount > 0.0);
  let background = select(vec3<f32>(0.0), movingFallback, centerMoving);
  // The accepted colour can come from a transparent receiver's moving
  // foreground. Carry the same bounded support coverage into alpha so that
  // RGB written outside the current silhouette is not composited as black.
  // Preserve the receiver's authored coverage as a floor: blur must not make
  // an already visible pixel disappear.
  let acceptedAlpha = select(
    0.0,
    filtered.a / max(validCount, 1.0),
    validCount > 0.0,
  );
  let acceptedCoverage = validCount + missingForeground * conservedUncovered;
  let reconstructedAlpha = acceptedAlpha * acceptedCoverage / max(f32(count), 1.0);
  let outputAlpha = clamp(max(centerColor.a, reconstructedAlpha), 0.0, 1.0);
  let emptyReceiver =
    !centerMoving &&
    hasAcceptedSource &&
    max(max(abs(centerColor.r), abs(centerColor.g)), abs(centerColor.b)) < 1e-4;
  let sourceScale = select(1.0, 1.0 - EDGE_FILL_FACTOR, emptyReceiver);
  let sourceContribution = filtered.rgb * sourceScale;
  let trailScale = select(1.0, 1.0 - EDGE_FILL_FACTOR, emptyReceiver);
  let trailContribution = background * conservedUncovered * trailScale;
  return vec4<f32>(
    (sourceContribution + centerColor.rgb + trailContribution) / max(f32(count), 1.0),
    outputAlpha,
  );
}

fn longSupportFilter(
  receiverPixel : vec2<i32>,
  support : MotionBlurSupport,
  centerDepth : f32,
  dimensions : vec2<i32>,
) -> MotionBlurFilter {
  var empty = MotionBlurFilter(
    array<vec4<f32>, 4>(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0)),
    array<f32, 4>(0.0, 0.0, 0.0, 0.0),
    array<f32, 4>(0.0, 0.0, 0.0, 0.0),
    receiverPixel, vec2<f32>(0.0), 0.0, 0u, 0u, false,
  );
  if (!support.valid) { return empty; }
  let count = min(params.sampleCount, 16u);
  let supportCount = max(count - 1u, 1u);
  let useSecondDirection = support.secondaryRadius > 1e-5 && distinctDirection(support.primaryMotion, support.secondaryMotion);
  let primaryCount = select(supportCount, max(supportCount / 2u, 1u), useSecondDirection);
  let secondaryCount = max(supportCount - primaryCount, 1u);
  let shutter = clamp(params.shutterAngle / 360.0, 0.0, 1.0);
  var filtered = array<vec4<f32>, 4>(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0));
  var validCount = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
  var hasAccepted = array<bool, 4>(false, false, false, false);
  let sf = f32(supportCount);
  var uncovered = array<f32, 4>(sf, sf, sf, sf);
  var nearestDepth = array<f32, 4>(3.402823e+38, 3.402823e+38, 3.402823e+38, 3.402823e+38);
  var midpointFallbackPixel = vec2<i32>(0);
  var midpointFallbackValid = false;
  var midpointFallbackRadius = 0.0;
  for (var index = 0u; index < 16u; index += 1u) {
    if (index >= supportCount) { break; }
    let secondDirection = useSecondDirection && index >= primaryCount;
    let selectedRadius = select(support.primaryRadius, support.secondaryRadius, secondDirection);
    let tap = supportTap(
      receiverPixel,
      select(index, index - primaryCount, secondDirection),
      select(primaryCount, secondaryCount, secondDirection),
      select(support.primaryMotion, support.secondaryMotion, secondDirection),
      selectedRadius,
      select(support.primaryAnchor, support.secondaryAnchor, secondDirection),
      dimensions,
    );
    var source = MotionBlurSource(vec2<i32>(0), vec2<f32>(0.0), 0.0, 0.0, array<f32, 4>(0.0, 0.0, 0.0, 0.0), 0u, false);
    if (tap.valid) {
      source = sourceAtFootprint(receiverPixel, tap.pixel, centerDepth, shutter, dimensions);
    }
    if (!source.valid) {
      if (tap.fallbackValid && selectedRadius > midpointFallbackRadius) {
        midpointFallbackPixel = tap.fallbackPixel;
        midpointFallbackValid = true;
        midpointFallbackRadius = selectedRadius;
      }
      continue;
    }
    let sampleColor = colorAt(source.pixel, dimensions);
    for (var q = 0u; q < 4u; q += 1u) {
      if ((source.receiverMask & (1u << q)) != 0u) {
        let cov = source.coverage[q];
        filtered[q] += sampleColor * cov;
        validCount[q] += cov;
        hasAccepted[q] = true;
        uncovered[q] = max(uncovered[q] - cov, 0.0);
        nearestDepth[q] = min(nearestDepth[q], source.depth);
      }
    }
  }
  if (midpointFallbackValid && max(support.primaryRadius, support.secondaryRadius) > 32.0) {
    let fallbackSource = sourceAtFootprint(receiverPixel, midpointFallbackPixel, centerDepth, shutter, dimensions);
    if (fallbackSource.valid) {
      let midpointWeight = midpointTileOwnership(receiverPixel, fallbackSource);
      if (midpointWeight > 0.0) {
        let fallbackColor = colorAt(fallbackSource.pixel, dimensions);
        for (var q = 0u; q < 4u; q += 1u) {
          if (validCount[q] <= 0.0 && (fallbackSource.receiverMask & (1u << q)) != 0u) {
            let ownedWeight = min(fallbackSource.coverage[q] * midpointWeight, uncovered[q]);
            if (ownedWeight > 0.0) {
              filtered[q] += fallbackColor * ownedWeight;
              validCount[q] += ownedWeight;
              hasAccepted[q] = true;
              uncovered[q] = max(uncovered[q] - ownedWeight, 0.0);
              nearestDepth[q] = min(nearestDepth[q], fallbackSource.depth);
            }
          }
        }
      }
    }
  }
  var mask = 0u;
  for (var q = 0u; q < 4u; q += 1u) {
    let qPixel = receiverPixel + vec2<i32>(i32(q & 1u), i32(q >> 1u));
    let moving = temporalAt(qPixel, dimensions);
    let centerMoving = moving.validDepth && moving.motionValid && sourceRadius(sourceMotionPixels(moving, dimensions), shutter) > 1e-5;
    empty.color[q] = integrateLongColor(filtered[q], validCount[q], hasAccepted[q], uncovered[q], count, supportCount, colorAt(qPixel, dimensions), centerMoving);
    empty.depth[q] = select(centerDepth, nearestDepth[q], validCount[q] > 0.0);
    empty.coverage[q] = validCount[q] / max(sf, 1.0);
    if (validCount[q] > 0.0 || centerMoving) { mask |= 1u << q; }
  }
  empty.motion = select(support.primaryMotion, support.secondaryMotion, support.primaryRadius <= 1e-5);
  empty.radius = max(support.primaryRadius, support.secondaryRadius);
  empty.receiverMask = mask;
  empty.validMask = mask;
  empty.valid = mask != 0u;
  return empty;
}

fn colorAt(pixel : vec2<i32>, dimensions : vec2<i32>) -> vec4<f32> {
  return textureLoad(currentColor, clamp(pixel, vec2<i32>(0), dimensions - vec2<i32>(1)), 0);
}

fn cacheFootprintContains(receiverPixel : vec2<i32>, ownerPixel : vec2<i32>) -> bool {
  return
    receiverPixel.x >= ownerPixel.x && receiverPixel.x <= ownerPixel.x + 1 &&
    receiverPixel.y >= ownerPixel.y && receiverPixel.y <= ownerPixel.y + 1;
}

fn cachedSupportCovers(
  receiverPixel : vec2<i32>,
  ownerPixel : vec2<i32>,
  motion : vec2<f32>,
  radius : f32,
) -> bool {
  if (!cacheFootprintContains(receiverPixel, ownerPixel)) { return false; }
  let motionLength = length(motion);
  if (motionLength <= 1e-5 || radius <= 1e-5) { return false; }
  let direction = motion / motionLength;
  let delta = vec2<f32>(receiverPixel - ownerPixel);
  let along = dot(delta, direction);
  let perpendicular = abs(delta.x * direction.y - delta.y * direction.x);
  return abs(along) <= radius + 1.0 && perpendicular <= 1.0;
}

fn cachedDirectionMatches(support : MotionBlurSupport, motion : vec2<f32>) -> bool {
  let motionLength = length(motion);
  if (motionLength <= 1e-5) { return false; }
  let direction = motion / motionLength;
  if (support.primaryRadius > 1e-5 && abs(dot(normalize(support.primaryMotion), direction)) >= 0.94) {
    return true;
  }
  return support.secondaryRadius > 1e-5 && abs(dot(normalize(support.secondaryMotion), direction)) >= 0.94;
}

fn depthGuidedHalfResolutionColor(
  localId : vec3<u32>,
  receiverPixel : vec2<i32>,
  support : MotionBlurSupport,
  centerDepth : f32,
) -> MotionBlurCacheSample {
  let cell = vec2<i32>(localId.xy / vec2<u32>(2));
  let quadrant = (localId.y % 2u) * 2u + (localId.x % 2u);
  var selected = MotionBlurCacheSample(vec4<f32>(0.0), 0.0, false);
  var selectedDelta = 3.402823e+38;
  // Search the bounded adjacent cache cells, but accept only a cell whose
  // authored 2x2 footprint and direction actually cover this receiver.
  for (var y = -1; y <= 1; y += 1) {
    for (var x = -1; x <= 1; x += 1) {
      let candidateCell = cell + vec2<i32>(x, y);
      if (candidateCell.x < 0 || candidateCell.y < 0 || candidateCell.x >= 4 || candidateCell.y >= 4) { continue; }
      let cacheCellIndex = u32(candidateCell.y * 4 + candidateCell.x);
      let index = cacheCellIndex * 4u + quadrant;
      if (
        halfFilteredValid[index] == 0u ||
        depthReject(centerDepth, halfFilteredDepth[index]) ||
        !cachedDirectionMatches(support, halfFilteredMotion[cacheCellIndex]) ||
        !cachedSupportCovers(
          receiverPixel,
          halfFilteredReceiver[cacheCellIndex],
          halfFilteredMotion[cacheCellIndex],
          halfFilteredRadius[cacheCellIndex],
        )
      ) { continue; }
      let delta = abs(halfFilteredDepth[index] - centerDepth);
      if (!selected.valid || delta < selectedDelta) {
        selected.color = halfFilteredColor[index];
        selected.coverage = halfFilteredCoverage[index];
        selectedDelta = delta;
        selected.valid = true;
      }
    }
  }
  return selected;
}

@compute @workgroup_size(8, 8)
fn tile_summary(
  @builtin(global_invocation_id) id : vec3<u32>,
  @builtin(local_invocation_id) localId : vec3<u32>,
  @builtin(local_invocation_index) localIndex : u32,
  @builtin(workgroup_id) workgroupId : vec3<u32>,
) {
  // Reconstruction copies the input on a temporal reset without reading
  // the summaries, so a cut does not need to collect or initialize them.
  if (params.reset != 0u) { return; }
  let dimensions = textureDimensions(sceneTemporal);
  let tiles = (dimensions + vec2<u32>(15)) / vec2<u32>(16);
  let tile = workgroupId.xy;
  let inTile = tile.x < tiles.x && tile.y < tiles.y;
  var best = MotionLanePair(vec2<f32>(0.0), 0.0, vec2<i32>(0), vec2<f32>(0.0), 0.0, vec2<i32>(0));
  for (var localY = 0u; localY < 2u; localY += 1u) {
    for (var localX = 0u; localX < 2u; localX += 1u) {
      let pixel = tile * vec2<u32>(16) + localId.xy * vec2<u32>(2) + vec2<u32>(localX, localY);
      if (!inTile || pixel.x >= dimensions.x || pixel.y >= dimensions.y) { continue; }
      let sample = temporalAt(vec2<i32>(pixel), vec2<i32>(dimensions));
      if (!sample.validDepth || !sample.motionValid) { continue; }
      best = considerMotionLane(best, sample.motion, length(sample.motion * vec2<f32>(dimensions)), vec2<i32>(pixel));
    }
  }
  tileMotionScratch[localIndex] = best.primary;
  tileLengthScratch[localIndex] = best.primaryLen;
  tileSourceScratch[localIndex] = best.primaryAnchor;
  tileSecondaryMotionScratch[localIndex] = best.secondary;
  tileSecondaryLengthScratch[localIndex] = best.secondaryLen;
  tileSecondarySourceScratch[localIndex] = best.secondaryAnchor;
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride = stride / 2u) {
    if (localIndex < stride) {
      let o = localIndex + stride;
      var cur = MotionLanePair(
        tileMotionScratch[localIndex], tileLengthScratch[localIndex], tileSourceScratch[localIndex],
        tileSecondaryMotionScratch[localIndex], tileSecondaryLengthScratch[localIndex], tileSecondarySourceScratch[localIndex],
      );
      cur = considerMotionLane(cur, tileMotionScratch[o], tileLengthScratch[o], tileSourceScratch[o]);
      cur = considerMotionLane(cur, tileSecondaryMotionScratch[o], tileSecondaryLengthScratch[o], tileSecondarySourceScratch[o]);
      tileMotionScratch[localIndex] = cur.primary;
      tileLengthScratch[localIndex] = cur.primaryLen;
      tileSourceScratch[localIndex] = cur.primaryAnchor;
      tileSecondaryMotionScratch[localIndex] = cur.secondary;
      tileSecondaryLengthScratch[localIndex] = cur.secondaryLen;
      tileSecondarySourceScratch[localIndex] = cur.secondaryAnchor;
    }
    workgroupBarrier();
  }
  if (localIndex == 0u && inTile) {
    let tileIndex = tile.y * tiles.x + tile.x;
    tileSummary[tileIndex] = MotionBlurTileSummary(
      vec4<f32>(
        tileMotionScratch[0],
        f32(tileSourceScratch[0].x),
        f32(tileSourceScratch[0].y),
      ),
      vec4<f32>(
        tileSecondaryMotionScratch[0],
        f32(tileSecondarySourceScratch[0].x),
        f32(tileSecondarySourceScratch[0].y),
      ),
    );
  }
}

fn buildLongSupportCache(
  localId : vec3<u32>,
  localIndex : u32,
  workgroupBase : vec2<i32>,
  colorDimensions : vec2<i32>,
  support : MotionBlurSupport,
  centerDepth : f32,
) {
  longVectorScratch[localIndex] = select(0u, 1u, support.longVector);
  workgroupBarrier();
  // A single lane can stop at the first long receiver. The cache still has
  // one uniform producer decision, even for edge workgroups with empty lanes.
  if (localIndex == 0u) {
    for (var index = 1u; index < 64u && longVectorScratch[0] == 0u; index += 1u) {
      longVectorScratch[0] = longVectorScratch[index];
    }
  }
  let anyLongVector = workgroupUniformLoad(&longVectorScratch[0]) != 0u;
  let ownsHalfCell = all(localId.xy % vec2<u32>(2u) == vec2<u32>(0u));
  if (anyLongVector && ownsHalfCell) {
    let sourcePixel = workgroupBase + vec2<i32>(localId.xy);
    let halfIndex = (localId.y / 2u) * 4u + (localId.x / 2u);
    let filtered = longSupportFilter(sourcePixel, support, centerDepth, colorDimensions);
    halfFilteredReceiver[halfIndex] = sourcePixel;
    halfFilteredMotion[halfIndex] = filtered.motion;
    halfFilteredRadius[halfIndex] = filtered.radius;
    let cacheBase = halfIndex * 4u;
    for (var q = 0u; q < 4u; q += 1u) {
      halfFilteredColor[cacheBase + q] = filtered.color[q];
      halfFilteredDepth[cacheBase + q] = filtered.depth[q];
      halfFilteredCoverage[cacheBase + q] = filtered.coverage[q];
      halfFilteredValid[cacheBase + q] = select(0u, 1u, (filtered.validMask & (1u << q)) != 0u);
    }
  }
  workgroupBarrier();
}

@compute @workgroup_size(8, 8)
fn reconstruct(
  @builtin(global_invocation_id) id : vec3<u32>,
  @builtin(local_invocation_id) localId : vec3<u32>,
  @builtin(workgroup_id) workgroupId : vec3<u32>,
) {
  let dimensions = textureDimensions(currentColor);
  let colorDimensions = vec2<i32>(dimensions);
  let pixel = vec2<i32>(id.xy);
  let inBounds = id.x < dimensions.x && id.y < dimensions.y;
  if (params.reset != 0u || !validMotionParameters()) {
    if (inBounds) { textureStore(outputColor, pixel, colorAt(pixel, colorDimensions)); }
    return;
  }
  let workgroupBase = vec2<i32>(workgroupId.xy * vec2<u32>(8));
  let localIndex = localId.y * 8u + localId.x;
  if (localIndex == 0u) {
    scanTileNeighbourhood(workgroupBase, colorDimensions);
  }
  let motionClass = workgroupUniformLoad(&neighbourhoodMotionClass);
  if (motionClass == STATIONARY_MOTION) {
    if (inBounds) { textureStore(outputColor, pixel, colorAt(pixel, colorDimensions)); }
    return;
  }
  let center = temporalAt(pixel, colorDimensions);
  let support = resolveMotionBlurSupport(pixel, colorDimensions, center, inBounds);
  if (motionClass == COMPLEX_MOTION) {
    buildLongSupportCache(localId, localIndex, workgroupBase, colorDimensions, support, center.depth);
  }
  // All lanes of a complex workgroup publish the cache before the edge lanes
  // return. Short-only workgroups go directly to the full-resolution gather.
  if (!inBounds) {
    return;
  }
  if (!support.valid) {
    textureStore(outputColor, pixel, colorAt(pixel, colorDimensions));
    return;
  }
  if (support.longVector) {
    let cached = depthGuidedHalfResolutionColor(
      localId,
      pixel,
      support,
      center.depth,
    );
    if (cached.valid) {
      textureStore(outputColor, pixel, cached.color);
    } else {
      textureStore(outputColor, pixel, colorAt(pixel, colorDimensions));
    }
    return;
  }
  let useSecondDirection = support.secondaryRadius > MIN_SUPPORT_PIXELS;
  let primaryOffset = support.primaryMotion / max(length(support.primaryMotion), 1e-5) * support.primaryRadius;
  let secondaryOffset = support.secondaryMotion / max(length(support.secondaryMotion), 1e-5) * support.secondaryRadius;
  let count = min(params.sampleCount, 16u);
  let supportCount = max(count - 1u, 1u);
  let primaryCount = select(supportCount, max(supportCount / 2u, 1u), useSecondDirection);
  let secondaryCount = max(supportCount - primaryCount, 1u);
  let shutter = clamp(params.shutterAngle / 360.0, 0.0, 1.0);
  let centerMotion = sourceMotionPixels(center, colorDimensions);
  let centerRadius = sourceRadius(centerMotion, shutter);
  let centerMoving = center.validDepth && center.motionValid && centerRadius > MIN_SUPPORT_PIXELS;
  let centerSupportsSelf = centerMoving &&
    sourceVelocitySegmentCovers(pixel, pixel, centerMotion, centerRadius);
  let centerColor = colorAt(pixel, colorDimensions);
  var accum = vec4<f32>(0.0);
  var weight = 0.0;
  for (var index = 0u; index < 16u; index += 1u) {
    if (index >= supportCount) { break; }
    let secondDirection = useSecondDirection && index >= primaryCount;
    let localIndex = select(index, index - primaryCount, secondDirection);
    let localCount = select(primaryCount, secondaryCount, secondDirection);
    let offset = symmetricOffset(localIndex, localCount, select(primaryOffset, secondaryOffset, secondDirection));
    let tapPixel = supportTapPixel(pixel, offset, colorDimensions);
    if (!pixelInBounds(tapPixel, colorDimensions)) { continue; }
    // Several short taps can round back to the receiver. Reuse its
    // metadata and color without changing the tap count or weighting.
    if (all(tapPixel == pixel)) {
      if (centerSupportsSelf) {
        accum += centerColor;
        weight += 1.0;
      }
      continue;
    }
    if (!shortSourceCovers(pixel, tapPixel, center.depth, shutter, colorDimensions)) { continue; }
    let sampleColor = colorAt(tapPixel, colorDimensions);
    accum += sampleColor;
    weight += 1.0;
  }
  textureStore(
    outputColor,
    pixel,
    integrateLongColor(
      accum,
      weight,
      weight > 0.0,
      max(f32(supportCount) - weight, 0.0),
      count,
      supportCount,
      centerColor,
      centerMoving,
    ),
  );
}
`;

function positiveDimension(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0 ? Math.ceil(value as number) : 1;
}

export function planMotionBlur(
  params: MotionBlurParams,
  context: RenderFeaturePlanView & Pick<RenderFeaturePlanContext, 'caps'>,
  temporal: MotionBlurFrameTiming = {
    frameDeltaSeconds: 1 / 60,
    reset: false,
  },
): Result<RenderFeatureWorkPlan, RenderError> {
  if (!motionBlurTemporalDemand(params)) return ok({ resources: [], passes: [] });
  try {
    const sceneTemporal = context.sceneData.require(SCENE_DATA_TEMPORAL_V1_SCHEMA);
    const outputFormat =
      context.targets.find((target) => target.name === 'motion-output')?.format ?? 'rgba16float';
    const computeCapable =
      context.caps.compute === true &&
      context.caps.storageBuffer === true &&
      context.caps.storageTexture === true &&
      context.caps.rgba16floatRenderable === true &&
      outputFormat === 'rgba16float';
    if (computeCapable) {
      const width = positiveDimension(context.frame.width);
      const height = positiveDimension(context.frame.height);
      const tileWidth = Math.max(1, Math.ceil(width / 16));
      const tileHeight = Math.max(1, Math.ceil(height / 16));
      return ok({
        resources: [
          {
            kind: 'compute-program',
            name: 'motion-blur-compute',
            program: {
              wgsl: MOTION_BLUR_COMPUTE_WGSL,
              entryPoints: ['tile_summary', 'reconstruct'],
              bindings: [
                {
                  entries: [
                    {
                      binding: 0,
                      visibility: 4,
                      texture: { sampleType: 'float', viewDimension: '2d' },
                    },
                    {
                      binding: 1,
                      visibility: 4,
                      texture: { sampleType: 'float', viewDimension: '2d' },
                    },
                    { binding: 2, visibility: 4, buffer: { type: 'storage' } },
                    {
                      binding: 3,
                      visibility: 4,
                      storageTexture: {
                        access: 'write-only',
                        format: 'rgba16float',
                        viewDimension: '2d',
                      },
                    },
                    { binding: 4, visibility: 4, buffer: { type: 'uniform' } },
                  ],
                },
              ],
            },
          },
          {
            kind: 'buffer',
            name: 'motion-blur-tile-summary',
            size: tileWidth * tileHeight * 32,
            usage: ['storage'] as const,
          },
          {
            kind: 'buffer',
            name: 'motion-blur-compute-params',
            size: MOTION_BLUR_PARAMS_BYTE_SIZE,
            usage: ['uniform'] as const,
            data: packMotionBlurParams(
              params,
              params.targetFps,
              temporal.frameDeltaSeconds,
              temporal.reset,
            ),
          },
          {
            kind: 'prepared-gpu-resource',
            name: 'motion-blur-input',
            resource: { kind: 'texture-view' as const, value: undefined },
            logicalTarget: 'motion-input',
          },
          {
            kind: 'prepared-gpu-resource',
            name: 'motion-blur-temporal',
            resource: { kind: 'texture-view' as const, value: undefined },
            logicalTarget: sceneTemporal,
          },
          {
            kind: 'prepared-gpu-resource',
            name: 'motion-blur-output',
            resource: { kind: 'texture-view' as const, value: undefined },
            logicalTarget: 'motion-output',
          },
          {
            kind: 'compute-bindings',
            name: 'motion-blur-compute-bindings',
            program: 'motion-blur-compute',
            entries: [
              { binding: 0, resource: 'motion-blur-input' },
              { binding: 1, resource: 'motion-blur-temporal' },
              { binding: 2, resource: 'motion-blur-tile-summary' },
              { binding: 3, resource: 'motion-blur-output' },
              { binding: 4, resource: 'motion-blur-compute-params' },
            ],
          },
        ],
        passes: [
          {
            kind: 'compute',
            name: 'motion-blur-tile-summary',
            program: 'motion-blur-compute',
            bindings: 'motion-blur-compute-bindings',
            dispatches: [
              {
                kind: 'direct',
                entryPoint: 'tile_summary',
                workgroups: [tileWidth, tileHeight, 1],
              },
            ],
          },
          {
            kind: 'compute',
            // Keep the public post-process identity stable while the compute
            // lane adds its private tile-summary producer before it.
            name: 'motion-blur',
            program: 'motion-blur-compute',
            bindings: 'motion-blur-compute-bindings',
            dispatches: [
              {
                kind: 'direct',
                entryPoint: 'reconstruct',
                workgroups: [
                  Math.max(1, Math.ceil(width / 8)),
                  Math.max(1, Math.ceil(height / 8)),
                  1,
                ],
              },
            ],
          },
        ],
      });
    }
    const fullscreen = {
      kind: 'fullscreen-program' as const,
      name: 'motion-blur',
      source: 'forgeax::shader::motion-blur',
      reads: ['scene-color', 'scene-temporal'] as const,
      params: {
        byteSize: MOTION_BLUR_PARAMS_BYTE_SIZE,
        defaultValue: new Uint8Array(MOTION_BLUR_PARAMS_BYTE_SIZE),
      },
    };
    return ok({
      resources: [
        fullscreen,
        {
          kind: 'graphics-program',
          name: 'motion-blur-pipeline',
          program: {
            shader: MOTION_BLUR_FEATURE_IDENTITY,
            vertexLayout: 'none',
            colorFormats: [outputFormat],
            sampleCount: 1,
          },
        },
        {
          kind: 'graphics-bindings',
          name: 'motion-blur-bindings',
          program: 'motion-blur-pipeline',
          values: {
            group: 1,
            fullscreen: true,
            shader: MOTION_BLUR_FEATURE_IDENTITY,
            input: 'motion-input',
            temporal: sceneTemporal,
          },
          logicalTargets: { input: 'motion-input' },
        },
      ],
      passes: [
        {
          kind: 'raster',
          name: 'motion-blur',
          colorAttachments: [{ target: 'motion-output', loadOp: 'clear', storeOp: 'store' }],
          sampledTargets: ['motion-input', sceneTemporal],
          draws: [
            {
              program: 'motion-blur-pipeline',
              bindings: ['motion-blur-bindings'],
              vertexData: [],
              vertexLayout: 'none',
              draw: { kind: 'draw', vertexCount: 3, instanceCount: 1 },
            },
          ],
        },
      ],
    });
  } catch (cause) {
    return err(cause as RenderError);
  }
}

const INACTIVE_MOTION_BLUR_FRAME: Readonly<Record<string, MotionBlurSourceFrame>> = Object.freeze(
  {},
);

export function createMotionBlurFeature(): RenderFeature<
  Readonly<Record<string, MotionBlurSourceFrame>>
> {
  return Object.freeze(
    captureUnusedSurfaceData({
      identity: MOTION_BLUR_FEATURE_IDENTITY,
      inactiveSourceData: INACTIVE_MOTION_BLUR_FRAME,
      shaderModuleMode: 'immediate' as const,
      extract: (context: RenderFeatureExtractContext) => {
        const frames: Record<string, MotionBlurSourceFrame> = Object.create(null);
        for (const view of context.views) {
          if (!view.render) continue;
          const input = view.selectedCamera?.motionBlur;
          if (input === undefined) continue;
          const validated = validateMotionBlurParams(input);
          if (!validated.ok) return err(validated.error as unknown as RenderError);
          frames[view.identity] = { params: validated.value };
        }
        return ok(Object.keys(frames).length === 0 ? INACTIVE_MOTION_BLUR_FRAME : frames);
      },
      plan: (
        frames: Readonly<Record<string, MotionBlurSourceFrame>>,
        context: RenderFeaturePlanContext,
      ): Result<RenderFeaturePlan, RenderError> => {
        const work: RenderFeaturePlan['work'][number][] = [];
        for (const view of context.views) {
          const frame = frames[view.identity];
          if (!view.render || frame?.params === undefined || view.motionBlur === undefined)
            continue;
          const planned = planMotionBlur(
            frame.params,
            { ...view, caps: context.caps },
            {
              frameDeltaSeconds: view.motionBlur?.frameDeltaSeconds ?? 1 / 60,
              reset: view.motionBlur?.reset === true,
            },
          );
          if (!planned.ok) return planned;
          work.push({ scope: { view: view.identity }, ...planned.value });
        }
        return ok({ work });
      },
    }),
  );
}
