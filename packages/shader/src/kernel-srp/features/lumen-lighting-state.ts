import {
  type ResolvedFrameSolarTransmittance,
  resolveFrameGroundSolarTransmittance,
} from '../ground-solar.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const MIN_RATIO_CLAMP = 1e-5;
const GLOBAL_LIGHTING_CHANGE_RATIO = 4.0;
const MIN_TINT_CHANGE = 0.01;
const NO_MISS_SKY = [0, 0, 0, 0] as const;
const GLOBAL_LIGHTING_CHANGE_INV_RATIO = 0.25;
const MAX_EPOCH_U16 = 65535;
// After a global lighting jump, front-facing visible Surface Cache Direct pages land in 1..2
// frames and Radiosity pages land in 2..5 frames under constrained budgets. Two delayed RC
// catch-up epoch bumps (T+2 after Direct lands, T+5 after Radiosity lands) purge stale Surface
// Cache values baked into Sparse RC on T+0 (at equal per-frame ray budget), while an 8-frame
// FastUpdateMode tail lets Screen Probe GI converge cleanly with zero steady-state cost.
const RC_CATCHUP_DIRECT_FRAME = 2;
const RC_CATCHUP_RADIOSITY_FRAME = 5;
const LOCAL_RAD_SWEEP_FRAME_2 = 6;
const LOCAL_RAD_SWEEP_FRAME_3 = 16;
const LOCAL_RAD_SWEEP_FRAME_4 = 28;
const LOCAL_RC_CATCHUP_FRAME_1 = 2;
const LOCAL_RC_CATCHUP_FRAME_2 = 8;
const LOCAL_RC_CATCHUP_FRAME_3 = 18;
const LOCAL_RC_CATCHUP_FRAME_4 = 30;
const GLOBAL_FAST_UPDATE_TAIL_FRAMES = 8;
const GLOBAL_FAST_UPDATE_FLOOR = 0.9;
const LOCAL_FAST_UPDATE_PLATEAU_FRAMES = 6;
const LOCAL_FAST_UPDATE_TAIL_FRAMES = 18;
const LOCAL_FAST_UPDATE_PEAK = 0.85;
const LOCAL_DIRTY_UNION_WINDOW_FRAMES = 10;
const LOCAL_POS_EPS_SQ = 1e-6;
const LOCAL_PARAM_EPS = 1e-4;
const LOCAL_COLOR_JUMP_THRESHOLD = 0.35;
const LOCAL_DIR_SNAP_DOT_THRESHOLD = 0.7;
const LOCAL_TELEPORT_RANGE_FRACTION = 0.35;
const LOCAL_TELEPORT_MAX_DIST = 2.0;
const LOCAL_CHANGE_CONTINUOUS = 1;
const LOCAL_CHANGE_DISCONTINUOUS = 2;
const LOCAL_BOUNCE_MARGIN_SCALE = 1.45;
const LOCAL_MIN_INFLUENCE_RADIUS = 3.0;

export interface LumenGlobalLightingSnapshot {
  /** RGB and scale used only when a ray misses and no environment cube is declared. */
  readonly missSky: readonly [number, number, number, number];
  readonly solar: ResolvedFrameSolarTransmittance;
  readonly globalLightingEpoch: number;
  readonly rcLightingEpoch: number;
  readonly globalLightingJustChanged: boolean;
  readonly globalFastUpdateAmount: number;
  readonly localLightJustChanged: boolean;
  readonly localChangeScFrame: number;
  readonly localRadSweepScFrame: number;
  readonly localChangeRcFrame: number;
  readonly localFastUpdateAmount: number;
  readonly localDirtySphere: readonly [number, number, number, number];
}

interface TrackedLocalLight {
  key: number;
  kind: number;
  px: number;
  py: number;
  pz: number;
  dx: number;
  dy: number;
  dz: number;
  r: number;
  g: number;
  b: number;
  intensity: number;
  range: number;
  outerCone: number;
  castShadow: number;
}

interface CommittedLightingState {
  initialized: boolean;
  dirValid: boolean;
  dirMax: number;
  skyValid: boolean;
  skyMax: number;
  skySource: KernelStandardPipelineFrame['envCubeSource'];
  readonly tint: [number, number, number];
  epoch: number;
  rcEpoch: number;
  framesSinceChange: number;
  localChangeScFrame: number;
  localRadSweepScFrame: number;
  localChangeRcFrame: number;
  framesSinceLocalChange: number;
  framesSinceLocalJump: number;
  localSphereX: number;
  localSphereY: number;
  localSphereZ: number;
  localSphereR: number;
  localLightCount: number;
  localLights: TrackedLocalLight[];
}

interface PendingLightingState {
  active: boolean;
  dirValid: boolean;
  dirMax: number;
  skyValid: boolean;
  skyMax: number;
  skySource: KernelStandardPipelineFrame['envCubeSource'];
  readonly tint: [number, number, number];
  epoch: number;
  rcEpoch: number;
  framesSinceChange: number;
  localChangeScFrame: number;
  localRadSweepScFrame: number;
  localChangeRcFrame: number;
  framesSinceLocalChange: number;
  framesSinceLocalJump: number;
  localSphereX: number;
  localSphereY: number;
  localSphereZ: number;
  localSphereR: number;
  localLightCount: number;
  localLights: TrackedLocalLight[];
}

function rgbMax(r: number, g: number, b: number): number {
  const mr = Number.isFinite(r) ? Math.max(0, r) : 0;
  const mg = Number.isFinite(g) ? Math.max(0, g) : 0;
  const mb = Number.isFinite(b) ? Math.max(0, b) : 0;
  return Math.max(mr, mg, mb);
}

function exceedsUeGlobalChangeThreshold(oldMax: number, newMax: number): boolean {
  const ratio = Math.max(oldMax, MIN_RATIO_CLAMP) / Math.max(newMax, MIN_RATIO_CLAMP);
  return ratio > GLOBAL_LIGHTING_CHANGE_RATIO || ratio < GLOBAL_LIGHTING_CHANGE_INV_RATIO;
}

function measurePrimaryDirectionalMax(
  lights: KernelStandardPipelineFrame['lights'],
  solar: ResolvedFrameSolarTransmittance,
): { readonly valid: boolean; readonly max: number } {
  if (lights === undefined) return { valid: false, max: 0 };
  const primaryIdx = lights.findIndex((l) => l?.kind === 'directional');
  const l = primaryIdx >= 0 ? lights[primaryIdx] : undefined;
  if (l === undefined) return { valid: false, max: 0 };
  const intensity =
    (Number.isFinite(l.intensity) ? Math.max(0, l.intensity) : 0) *
    (l.indirectLightingIntensity !== undefined && Number.isFinite(l.indirectLightingIntensity)
      ? Math.max(0, l.indirectLightingIntensity)
      : 1);
  const trans = primaryIdx === solar.sunLightIndex ? solar.transmittance : ([1, 1, 1] as const);
  return {
    valid: true,
    max: rgbMax(
      (l.color[0] ?? 1) * intensity * trans[0],
      (l.color[1] ?? 1) * intensity * trans[1],
      (l.color[2] ?? 1) * intensity * trans[2],
    ),
  };
}

function estimatePhysicalAtmosphereSkyFactor(
  atmo: KernelStandardPipelineFrame['atmosphereAerial'],
): number {
  if (atmo === undefined) return 1.0;
  const sunDir = atmo.sunDirection;
  const sinElev = Number.isFinite(sunDir[1]) ? Math.max(-1, Math.min(1, sunDir[1])) : 0;
  const sunScale =
    Math.max(0, Number.isFinite(atmo.sunIntensity) ? atmo.sunIntensity : 1) *
    Math.max(0, Number.isFinite(atmo.exposureScale) ? atmo.exposureScale : 1) *
    rgbMax(atmo.sunColor[0] ?? 1, atmo.sunColor[1] ?? 1, atmo.sunColor[2] ?? 1);
  if (sunScale <= 0) return 0;
  if (sinElev >= 0) {
    return sunScale * (0.15 + 0.85 * sinElev);
  }
  const elevDeg = (Math.asin(sinElev) * 180) / Math.PI;
  if (elevDeg <= -14) return 0;
  // Smooth physical Rayleigh twilight falloff across civil/nautical twilight (0 deg -> -14 deg).
  return sunScale * 0.15 * 2 ** (elevDeg * 0.75);
}

// ECS views always carry a Skylight decision, including an explicit zero when absent.
// A direct pipeline user without a scene lighting input may still author a GI fallback.
function resolveMissSky(
  frame: KernelStandardPipelineFrame,
  color: readonly [number, number, number] | undefined,
  intensity: number | undefined,
): LumenGlobalLightingSnapshot['missSky'] {
  if (frame.envCubeSource !== undefined || frame.envCubeTextureId !== undefined) return NO_MISS_SKY;
  const sky = frame.skylight;
  if (sky !== undefined) {
    const scale = sky.intensity ?? frame.fallbackAmbient[3];
    return scale > 0 ? [sky.skyColor[0], sky.skyColor[1], sky.skyColor[2], scale] : NO_MISS_SKY;
  }
  const rgb = color ?? frame.fallbackAmbient;
  const scale =
    color !== undefined || intensity !== undefined ? (intensity ?? 1) : frame.fallbackAmbient[3];
  return scale > 0 ? [rgb[0], rgb[1], rgb[2], scale] : NO_MISS_SKY;
}

function measureEffectiveSkylightMax(
  frame: KernelStandardPipelineFrame,
  missSky: LumenGlobalLightingSnapshot['missSky'],
): { readonly valid: boolean; readonly max: number } {
  if (frame.envCubeTextureId !== undefined) {
    const envCubeIntensity = Math.max(0, frame.envCubeIntensity ?? 1.0);
    if (envCubeIntensity > 1e-4) {
      // Fixed specified equirect cubemaps do not depend on background atmosphere sun elevation;
      // only physical-atmosphere captures track atmosphere sky luminance.
      if (frame.envCubeSource === 'specified-equirect') {
        return { valid: true, max: envCubeIntensity };
      }
      const skyScale = estimatePhysicalAtmosphereSkyFactor(frame.atmosphereAerial);
      const tint = frame.envCubeTint;
      const gain = tint === undefined ? 1 : rgbMax(tint[0], tint[1], tint[2]);
      return { valid: true, max: envCubeIntensity * gain * skyScale };
    }
  }
  const [r, g, b, scale] = missSky;
  return { valid: scale > 0, max: rgbMax(r * scale, g * scale, b * scale) };
}

function encodeLocalKind(kind: string | undefined): number {
  if (kind === 'point') return 1;
  if (kind === 'spot') return 2;
  if (kind === 'rect') return 3;
  return 0;
}

function localInfluenceRadius(range: number): number {
  const safeRange = Number.isFinite(range) && range > 0 && range < 1e4 ? range : 12.0;
  return Math.max(safeRange * LOCAL_BOUNCE_MARGIN_SCALE, LOCAL_MIN_INFLUENCE_RADIUS);
}

function mergeBoundingSphere(
  ax: number,
  ay: number,
  az: number,
  ar: number,
  bx: number,
  by: number,
  bz: number,
  br: number,
  out: [number, number, number, number],
): void {
  if (ar <= 0) {
    out[0] = bx;
    out[1] = by;
    out[2] = bz;
    out[3] = br;
    return;
  }
  if (br <= 0) {
    out[0] = ax;
    out[1] = ay;
    out[2] = az;
    out[3] = ar;
    return;
  }
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const dist = Math.hypot(dx, dy, dz);
  if (dist + br <= ar) {
    out[0] = ax;
    out[1] = ay;
    out[2] = az;
    out[3] = ar;
    return;
  }
  if (dist + ar <= br) {
    out[0] = bx;
    out[1] = by;
    out[2] = bz;
    out[3] = br;
    return;
  }
  const newR = 0.5 * (dist + ar + br);
  const t = dist > 1e-6 ? (newR - ar) / dist : 0;
  out[0] = ax + dx * t;
  out[1] = ay + dy * t;
  out[2] = az + dz * t;
  out[3] = newR;
}

function trackedLightDiffers(a: TrackedLocalLight, b: TrackedLocalLight): boolean {
  // A disabled light has no GI footprint. Detect on/off transitions before the motion tolerances.
  if (a.intensity === 0 || b.intensity === 0) return a.intensity !== b.intensity;
  if (a.kind !== b.kind || a.castShadow !== b.castShadow) return true;
  const dpx = a.px - b.px;
  const dpy = a.py - b.py;
  const dpz = a.pz - b.pz;
  if (dpx * dpx + dpy * dpy + dpz * dpz > LOCAL_POS_EPS_SQ) return true;
  const ddx = a.dx - b.dx;
  const ddy = a.dy - b.dy;
  const ddz = a.dz - b.dz;
  if (ddx * ddx + ddy * ddy + ddz * ddz > LOCAL_POS_EPS_SQ) return true;
  return (
    Math.abs(a.r - b.r) > LOCAL_PARAM_EPS ||
    Math.abs(a.g - b.g) > LOCAL_PARAM_EPS ||
    Math.abs(a.b - b.b) > LOCAL_PARAM_EPS ||
    Math.abs(a.intensity - b.intensity) > LOCAL_PARAM_EPS ||
    Math.abs(a.range - b.range) > LOCAL_PARAM_EPS ||
    Math.abs(a.outerCone - b.outerCone) > LOCAL_PARAM_EPS
  );
}

function finiteOr(v: number | undefined, fallback: number): number {
  return Number.isFinite(v) ? (v as number) : fallback;
}

function emptyTrackedLight(): TrackedLocalLight {
  return {
    key: 0,
    kind: 0,
    px: 0,
    py: 0,
    pz: 0,
    dx: 0,
    dy: -1,
    dz: 0,
    r: 1,
    g: 1,
    b: 1,
    intensity: 0,
    range: 10,
    outerCone: 0,
    castShadow: 0,
  };
}

function writeTrackedLocalLight(
  slot: TrackedLocalLight,
  l: NonNullable<KernelStandardPipelineFrame['lights']>[number],
  kind: number,
  index: number,
): void {
  const pos = l.position;
  const dir = l.direction;
  const col = l.color;
  slot.key = typeof l.id === 'number' ? l.id : -(index + 1);
  slot.kind = kind;
  slot.px = pos ? pos[0] : 0;
  slot.py = pos ? pos[1] : 0;
  slot.pz = pos ? pos[2] : 0;
  slot.dx = dir ? dir[0] : 0;
  slot.dy = dir ? dir[1] : -1;
  slot.dz = dir ? dir[2] : 0;
  slot.r = col[0];
  slot.g = col[1];
  slot.b = col[2];
  slot.intensity =
    Math.max(0, finiteOr(l.intensity, 0)) *
    (l.indirectLightingIntensity !== undefined
      ? Math.max(0, finiteOr(l.indirectLightingIntensity, 1))
      : 1);
  slot.range = finiteOr(l.range, 12.0);
  slot.outerCone = finiteOr(l.outerConeCos, 0);
  slot.castShadow = l.castShadow ? 1 : 0;
}

function detectGlobalLightingChange(
  committed: CommittedLightingState,
  dir: { readonly valid: boolean; readonly max: number },
  sky: { readonly valid: boolean; readonly max: number },
  source: KernelStandardPipelineFrame['envCubeSource'],
  tint: readonly [number, number, number] | undefined,
): boolean {
  if (!committed.initialized) return false;
  const prevDirMax = committed.dirValid ? committed.dirMax : 0;
  const currDirMax = dir.valid ? dir.max : 0;
  const prevSkyMax = committed.skyValid ? committed.skyMax : 0;
  const currSkyMax = sky.valid ? sky.max : 0;
  if (
    exceedsUeGlobalChangeThreshold(prevDirMax, currDirMax) ||
    exceedsUeGlobalChangeThreshold(prevSkyMax, currSkyMax) ||
    (sky.valid && committed.skyValid && committed.skySource !== source)
  ) {
    return true;
  }
  if (source !== 'physical-atmosphere' || currSkyMax <= MIN_RATIO_CLAMP) return false;
  for (let i = 0; i < 3; i++) {
    const prev = committed.tint[i] ?? 1;
    const next = tint?.[i] ?? 1;
    if (exceedsUeGlobalChangeThreshold(prev, next) && Math.abs(prev - next) > MIN_TINT_CHANGE) {
      return true;
    }
  }
  return false;
}

function findTrackedLight(
  list: readonly TrackedLocalLight[],
  count: number,
  key: number,
): TrackedLocalLight | undefined {
  for (let i = 0; i < count; i++) {
    const cand = list[i] as TrackedLocalLight;
    if (cand.key === key) return cand;
  }
  return undefined;
}

function mergeLightSphere(sp: [number, number, number, number], light: TrackedLocalLight): void {
  // On shutdown only the previous, illuminated position needs invalidation.
  if (light.intensity === 0) return;
  mergeBoundingSphere(
    sp[0],
    sp[1],
    sp[2],
    sp[3],
    light.px,
    light.py,
    light.pz,
    localInfluenceRadius(light.range),
    sp,
  );
}

function trackedLightHasDiscontinuousJump(a: TrackedLocalLight, b: TrackedLocalLight): boolean {
  if (a.kind !== b.kind || a.castShadow !== b.castShadow) return true;
  if (exceedsUeGlobalChangeThreshold(a.intensity, b.intensity)) return true;
  if (a.intensity > LOCAL_PARAM_EPS || b.intensity > LOCAL_PARAM_EPS) {
    const maxColDelta = Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b));
    if (maxColDelta > LOCAL_COLOR_JUMP_THRESHOLD) return true;
  }
  const dx = a.px - b.px;
  const dy = a.py - b.py;
  const dz = a.pz - b.pz;
  const maxRange = Math.max(a.range, b.range, 4.0);
  const teleportLimit = Math.min(maxRange * LOCAL_TELEPORT_RANGE_FRACTION, LOCAL_TELEPORT_MAX_DIST);
  if (dx * dx + dy * dy + dz * dz > teleportLimit * teleportLimit) return true;
  if (a.kind === 2) {
    const dirDot = a.dx * b.dx + a.dy * b.dy + a.dz * b.dz;
    if (dirDot < LOCAL_DIR_SNAP_DOT_THRESHOLD) return true;
  }
  return false;
}

function accumulateLocalDirtySphere(
  prevLights: readonly TrackedLocalLight[],
  prevCount: number,
  currLights: readonly TrackedLocalLight[],
  currCount: number,
  sp: [number, number, number, number],
): number {
  let changeFlags = 0;
  for (let i = 0; i < currCount; i++) {
    const cur = currLights[i] as TrackedLocalLight;
    const prev = findTrackedLight(prevLights, prevCount, cur.key);
    if (prev === undefined) {
      if (cur.intensity > 1e-5) {
        changeFlags |= LOCAL_CHANGE_CONTINUOUS | LOCAL_CHANGE_DISCONTINUOUS;
        mergeLightSphere(sp, cur);
      }
    } else if (trackedLightDiffers(prev, cur)) {
      changeFlags |= LOCAL_CHANGE_CONTINUOUS;
      if (trackedLightHasDiscontinuousJump(prev, cur)) {
        changeFlags |= LOCAL_CHANGE_DISCONTINUOUS;
      }
      mergeLightSphere(sp, prev);
      mergeLightSphere(sp, cur);
    }
  }
  for (let j = 0; j < prevCount; j++) {
    const prev = prevLights[j] as TrackedLocalLight;
    if (prev.intensity > 1e-5 && findTrackedLight(currLights, currCount, prev.key) === undefined) {
      changeFlags |= LOCAL_CHANGE_CONTINUOUS | LOCAL_CHANGE_DISCONTINUOUS;
      mergeLightSphere(sp, prev);
    }
  }
  return changeFlags;
}

function advanceLocalState(
  committed: CommittedLightingState,
  pending: PendingLightingState,
  changeFlags: number,
  curScFrame: number,
  curRcFrame: number,
  sp: [number, number, number, number],
): void {
  const localChanged = changeFlags !== 0;
  const localJumped = (changeFlags & LOCAL_CHANGE_DISCONTINUOUS) !== 0;
  let nextSc = committed.localChangeScFrame;
  let nextRad = committed.localRadSweepScFrame;
  let nextRc = committed.localChangeRcFrame;
  let nextFrames = committed.framesSinceLocalChange;
  let nextJumpFrames = Math.min(committed.framesSinceLocalJump + 1, LOCAL_RC_CATCHUP_FRAME_4 + 1);
  let sx = committed.localSphereX;
  let sy = committed.localSphereY;
  let sz = committed.localSphereZ;
  let sr = committed.localSphereR;
  if (localChanged) {
    nextSc = curScFrame;
    nextRc = curRcFrame;
    if (localJumped) {
      nextRad = curScFrame;
      nextJumpFrames = 0;
    }
    if (committed.framesSinceLocalChange <= LOCAL_DIRTY_UNION_WINDOW_FRAMES && sr > 0) {
      mergeBoundingSphere(sx, sy, sz, sr, sp[0], sp[1], sp[2], sp[3], sp);
    }
    sx = sp[0];
    sy = sp[1];
    sz = sp[2];
    sr = sp[3];
    nextFrames = 0;
  } else if (committed.localChangeScFrame > 0) {
    nextFrames = Math.min(committed.framesSinceLocalChange + 1, LOCAL_RC_CATCHUP_FRAME_4 + 1);
    if (
      committed.localRadSweepScFrame > 0 &&
      (nextJumpFrames === LOCAL_RAD_SWEEP_FRAME_2 ||
        nextJumpFrames === LOCAL_RAD_SWEEP_FRAME_3 ||
        nextJumpFrames === LOCAL_RAD_SWEEP_FRAME_4)
    ) {
      nextRad = curScFrame;
    }
    if (
      nextFrames === LOCAL_RC_CATCHUP_FRAME_1 ||
      nextFrames === LOCAL_RC_CATCHUP_FRAME_2 ||
      nextFrames === LOCAL_RC_CATCHUP_FRAME_3 ||
      nextFrames === LOCAL_RC_CATCHUP_FRAME_4
    ) {
      nextRc = curRcFrame;
    }
  }
  pending.localChangeScFrame = nextSc;
  pending.localRadSweepScFrame = nextRad;
  pending.localChangeRcFrame = nextRc;
  pending.framesSinceLocalChange = nextFrames;
  pending.framesSinceLocalJump = nextJumpFrames;
  pending.localSphereX = sx;
  pending.localSphereY = sy;
  pending.localSphereZ = sz;
  pending.localSphereR = sr;
}

/**
 * UE 5.9 `UpdateGlobalLightingState` (`LumenSceneRendering.cpp:2605-2674`) tracker with
 * explicit prepare / commit / discard semantics so cancelled or failed submissions never
 * lose a pending global lighting epoch or falsely advance history. Also tracks spatially-scoped
 * local-light dirty spheres so moving/toggled/deleted local lights refresh affected Surface Cache
 * Direct + Radiosity pages, Sparse RC probes, and Screen Probe GI without flushing distant regions.
 */
export class LumenGlobalLightingTracker {
  private readonly committed: CommittedLightingState = {
    initialized: false,
    dirValid: false,
    dirMax: 0,
    skyValid: false,
    skyMax: 0,
    skySource: undefined,
    tint: [1, 1, 1],
    epoch: 1,
    rcEpoch: 1,
    framesSinceChange: GLOBAL_FAST_UPDATE_TAIL_FRAMES + 1,
    localChangeScFrame: 0,
    localRadSweepScFrame: 0,
    localChangeRcFrame: 0,
    framesSinceLocalChange: LOCAL_FAST_UPDATE_TAIL_FRAMES + 1,
    framesSinceLocalJump: LOCAL_FAST_UPDATE_TAIL_FRAMES + 1,
    localSphereX: 0,
    localSphereY: 0,
    localSphereZ: 0,
    localSphereR: 0,
    localLightCount: 0,
    localLights: [],
  };

  private readonly pending: PendingLightingState = {
    active: false,
    dirValid: false,
    dirMax: 0,
    skyValid: false,
    skyMax: 0,
    skySource: undefined,
    tint: [1, 1, 1],
    epoch: 1,
    rcEpoch: 1,
    framesSinceChange: GLOBAL_FAST_UPDATE_TAIL_FRAMES + 1,
    localChangeScFrame: 0,
    localRadSweepScFrame: 0,
    localChangeRcFrame: 0,
    framesSinceLocalChange: LOCAL_FAST_UPDATE_TAIL_FRAMES + 1,
    framesSinceLocalJump: LOCAL_FAST_UPDATE_TAIL_FRAMES + 1,
    localSphereX: 0,
    localSphereY: 0,
    localSphereZ: 0,
    localSphereR: 0,
    localLightCount: 0,
    localLights: [],
  };

  private readonly scratchSphere: [number, number, number, number] = [0, 0, 0, 0];

  private lastSnapshot: LumenGlobalLightingSnapshot = {
    missSky: NO_MISS_SKY,
    solar: { sunLightIndex: -1, transmittance: [1, 1, 1] },
    globalLightingEpoch: 1,
    rcLightingEpoch: 1,
    globalLightingJustChanged: false,
    globalFastUpdateAmount: 0,
    localLightJustChanged: false,
    localChangeScFrame: 0,
    localRadSweepScFrame: 0,
    localChangeRcFrame: 0,
    localFastUpdateAmount: 0,
    localDirtySphere: [0, 0, 0, 0],
  };

  private fillPendingLocalLights(lights: KernelStandardPipelineFrame['lights']): number {
    if (lights === undefined) return 0;
    let count = 0;
    const pool = this.pending.localLights;
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l === undefined || l.kind === 'directional') continue;
      const kind = encodeLocalKind(l.kind);
      if (kind === 0) continue;
      let slot = pool[count];
      if (slot === undefined) {
        slot = emptyTrackedLight();
        pool[count] = slot;
      }
      writeTrackedLocalLight(slot, l, kind, i);
      count++;
    }
    return count;
  }

  private applyPendingGlobalState(
    dir: { readonly valid: boolean; readonly max: number },
    sky: { readonly valid: boolean; readonly max: number },
    source: KernelStandardPipelineFrame['envCubeSource'],
    tint: readonly [number, number, number] | undefined,
    changed: boolean,
    currLocalCount: number,
  ): {
    readonly nextEpoch: number;
    readonly nextRcEpoch: number;
    readonly globalFastUpdateAmount: number;
    readonly localFastUpdateAmount: number;
  } {
    const nextEpoch = changed ? (this.committed.epoch % MAX_EPOCH_U16) + 1 : this.committed.epoch;
    const nextFramesSince = changed
      ? 0
      : Math.min(this.committed.framesSinceChange + 1, GLOBAL_FAST_UPDATE_TAIL_FRAMES + 1);
    const bumpRcEpoch =
      changed ||
      nextFramesSince === RC_CATCHUP_DIRECT_FRAME ||
      nextFramesSince === RC_CATCHUP_RADIOSITY_FRAME;
    const nextRcEpoch = bumpRcEpoch
      ? (this.committed.rcEpoch % MAX_EPOCH_U16) + 1
      : this.committed.rcEpoch;
    const globalFastUpdateAmount = changed
      ? 1.0
      : nextFramesSince <= GLOBAL_FAST_UPDATE_TAIL_FRAMES
        ? GLOBAL_FAST_UPDATE_FLOOR
        : 0.0;
    const jumpAge = this.pending.framesSinceLocalJump;
    const localFastUpdateAmount =
      this.pending.localRadSweepScFrame > 0 && jumpAge <= LOCAL_FAST_UPDATE_TAIL_FRAMES
        ? jumpAge <= LOCAL_FAST_UPDATE_PLATEAU_FRAMES
          ? LOCAL_FAST_UPDATE_PEAK
          : LOCAL_FAST_UPDATE_PEAK *
            (1.0 -
              (jumpAge - LOCAL_FAST_UPDATE_PLATEAU_FRAMES) /
                (LOCAL_FAST_UPDATE_TAIL_FRAMES - LOCAL_FAST_UPDATE_PLATEAU_FRAMES + 1))
        : 0.0;
    const updateAnchor = !this.committed.initialized || changed;

    this.pending.active = true;
    this.pending.dirValid = updateAnchor ? dir.valid : this.committed.dirValid;
    this.pending.dirMax = updateAnchor ? dir.max : this.committed.dirMax;
    this.pending.skyValid = updateAnchor ? sky.valid : this.committed.skyValid;
    this.pending.skyMax = updateAnchor ? sky.max : this.committed.skyMax;
    this.pending.skySource = source;
    for (let i = 0; i < 3; i++)
      this.pending.tint[i] = updateAnchor ? (tint?.[i] ?? 1) : (this.committed.tint[i] ?? 1);
    this.pending.epoch = nextEpoch;
    this.pending.rcEpoch = nextRcEpoch;
    this.pending.framesSinceChange = nextFramesSince;
    this.pending.localLightCount = currLocalCount;
    return { nextEpoch, nextRcEpoch, globalFastUpdateAmount, localFastUpdateAmount };
  }

  prepareFrame(
    frame: KernelStandardPipelineFrame,
    explicitSkyColor: readonly [number, number, number] | undefined,
    explicitSkyIntensity: number | undefined,
    scFrameIndex = 0,
    rcFrameNumber = 1,
  ): LumenGlobalLightingSnapshot {
    const solar = resolveFrameGroundSolarTransmittance(frame.atmosphereAerial, frame.lights);
    const dir = measurePrimaryDirectionalMax(frame.lights, solar);
    const missSky = resolveMissSky(frame, explicitSkyColor, explicitSkyIntensity);
    const sky = measureEffectiveSkylightMax(frame, missSky);

    const source = sky.valid ? frame.envCubeSource : undefined;
    const tint = source === 'physical-atmosphere' ? frame.envCubeTint : undefined;
    const changed = detectGlobalLightingChange(this.committed, dir, sky, source, tint);

    const currLocalCount = this.fillPendingLocalLights(frame.lights);
    const sp = this.scratchSphere;
    sp.fill(0);
    const localChangeFlags = this.committed.initialized
      ? accumulateLocalDirtySphere(
          this.committed.localLights,
          this.committed.localLightCount,
          this.pending.localLights,
          currLocalCount,
          sp,
        )
      : 0;
    const localChanged = localChangeFlags !== 0;

    const curScFrame = Math.max(1, scFrameIndex + 1);
    const curRcFrame = Math.max(1, rcFrameNumber);
    advanceLocalState(this.committed, this.pending, localChangeFlags, curScFrame, curRcFrame, sp);

    const { nextEpoch, nextRcEpoch, globalFastUpdateAmount, localFastUpdateAmount } =
      this.applyPendingGlobalState(dir, sky, source, tint, changed, currLocalCount);

    this.lastSnapshot = {
      solar,
      missSky,
      globalLightingEpoch: nextEpoch,
      rcLightingEpoch: nextRcEpoch,
      globalLightingJustChanged: changed,
      globalFastUpdateAmount,
      localLightJustChanged: localChanged,
      localChangeScFrame: this.pending.localChangeScFrame,
      localRadSweepScFrame: this.pending.localRadSweepScFrame,
      localChangeRcFrame: this.pending.localChangeRcFrame,
      localFastUpdateAmount,
      localDirtySphere: [
        this.pending.localSphereX,
        this.pending.localSphereY,
        this.pending.localSphereZ,
        this.pending.localSphereR,
      ],
    };
    return this.lastSnapshot;
  }

  getLastSnapshot(): LumenGlobalLightingSnapshot {
    return this.lastSnapshot;
  }

  commitSubmitted(): void {
    if (!this.pending.active) return;
    this.committed.initialized = true;
    this.committed.dirValid = this.pending.dirValid;
    this.committed.dirMax = this.pending.dirMax;
    this.committed.skyValid = this.pending.skyValid;
    this.committed.skyMax = this.pending.skyMax;
    this.committed.skySource = this.pending.skySource;
    for (let i = 0; i < 3; i++) this.committed.tint[i] = this.pending.tint[i] ?? 1;
    this.committed.epoch = this.pending.epoch;
    this.committed.rcEpoch = this.pending.rcEpoch;
    this.committed.framesSinceChange = this.pending.framesSinceChange;
    this.committed.localChangeScFrame = this.pending.localChangeScFrame;
    this.committed.localRadSweepScFrame = this.pending.localRadSweepScFrame;
    this.committed.localChangeRcFrame = this.pending.localChangeRcFrame;
    this.committed.framesSinceLocalChange = this.pending.framesSinceLocalChange;
    this.committed.framesSinceLocalJump = this.pending.framesSinceLocalJump;
    this.committed.localSphereX = this.pending.localSphereX;
    this.committed.localSphereY = this.pending.localSphereY;
    this.committed.localSphereZ = this.pending.localSphereZ;
    this.committed.localSphereR = this.pending.localSphereR;
    // Swap local light snapshot arrays in place (zero per-frame heap allocation).
    const tmp = this.committed.localLights;
    this.committed.localLights = this.pending.localLights;
    this.pending.localLights = tmp;
    this.committed.localLightCount = this.pending.localLightCount;
    this.pending.active = false;
  }

  discardPrepared(): void {
    this.pending.active = false;
  }

  reset(): void {
    const nextEpoch = (this.committed.epoch % MAX_EPOCH_U16) + 1;
    const nextRcEpoch = (this.committed.rcEpoch % MAX_EPOCH_U16) + 1;
    this.committed.initialized = false;
    this.committed.dirValid = false;
    this.committed.dirMax = 0;
    this.committed.skyValid = false;
    this.committed.skyMax = 0;
    this.committed.skySource = undefined;
    this.committed.tint.fill(1);
    this.committed.epoch = nextEpoch;
    this.committed.rcEpoch = nextRcEpoch;
    this.committed.framesSinceChange = GLOBAL_FAST_UPDATE_TAIL_FRAMES + 1;
    this.committed.localChangeScFrame = 0;
    this.committed.localRadSweepScFrame = 0;
    this.committed.localChangeRcFrame = 0;
    this.committed.framesSinceLocalChange = LOCAL_FAST_UPDATE_TAIL_FRAMES + 1;
    this.committed.framesSinceLocalJump = LOCAL_FAST_UPDATE_TAIL_FRAMES + 1;
    this.committed.localSphereX = 0;
    this.committed.localSphereY = 0;
    this.committed.localSphereZ = 0;
    this.committed.localSphereR = 0;
    this.committed.localLightCount = 0;
    this.pending.active = false;
    this.lastSnapshot = {
      missSky: NO_MISS_SKY,
      solar: { sunLightIndex: -1, transmittance: [1, 1, 1] },
      globalLightingEpoch: nextEpoch,
      rcLightingEpoch: nextRcEpoch,
      globalLightingJustChanged: false,
      globalFastUpdateAmount: 0,
      localLightJustChanged: false,
      localChangeScFrame: 0,
      localRadSweepScFrame: 0,
      localChangeRcFrame: 0,
      localFastUpdateAmount: 0,
      localDirtySphere: [0, 0, 0, 0],
    };
  }
}
