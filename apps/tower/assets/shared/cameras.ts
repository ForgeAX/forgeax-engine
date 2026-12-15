import type { Vec3 } from './hall-layout.ts';
import { ROSE_DEFAULT_SATURATION } from './rose-window-pattern.ts';

export type ReferenceCameraId =
  | 'master'
  | 'overhead'
  | 'player'
  | 'cutaway'
  | 'glass-closeup'
  | 'rgb-projection'
  | 'clockwork-shadow'
  | 'water-reflection';

export interface CameraCutawayState {
  readonly hideRoof: boolean;
  readonly hideEastUpper: boolean;
}

export interface ReferenceCameraSpec {
  readonly id: ReferenceCameraId;
  readonly hotkey: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  readonly queryAlias: string;
  readonly label: string;
  readonly referenceImage: string;
  readonly pos: Vec3;
  readonly target: Vec3;
  readonly fovDeg: number;
  readonly cutaway: CameraCutawayState;
}

const CLOSED_CUTAWAY: CameraCutawayState = Object.freeze({
  hideRoof: false,
  hideEastUpper: false,
});

/**
 * Frozen 8 canonical verification camera presets matching `IMPLEMENTATION_PLAN.md` §5.
 * All 8 views render from the exact same enclosed 3D sanctuary scene; only `overhead` and
 * `cutaway` hide named cutaway groups via runtime visibility toggling.
 */
export const REFERENCE_CAMERAS: readonly ReferenceCameraSpec[] = Object.freeze([
  Object.freeze({
    id: 'master',
    hotkey: 1,
    queryAlias: 'master',
    label: '01 Master Scene',
    referenceImage: '01_scene/01_master_scene.png',
    pos: [0.0, 2.6, 15.8] as const,
    target: [0.0, 7.2, -16.0] as const,
    fovDeg: 48,
    cutaway: CLOSED_CUTAWAY,
  }),
  Object.freeze({
    id: 'overhead',
    hotkey: 2,
    queryAlias: 'overhead',
    label: '02 Overhead Layout',
    referenceImage: '01_scene/02_overhead_layout.png',
    pos: [0.0, 44.0, 0.5] as const,
    target: [0.0, 0.0, -1.0] as const,
    fovDeg: 44,
    cutaway: Object.freeze({ hideRoof: true, hideEastUpper: false }),
  }),
  Object.freeze({
    id: 'player',
    hotkey: 3,
    queryAlias: 'player',
    label: '03 Player View',
    referenceImage: '01_scene/03_player_view.png',
    pos: [0.0, 1.75, 13.5] as const,
    target: [0.0, 4.6, -15.0] as const,
    fovDeg: 52,
    cutaway: CLOSED_CUTAWAY,
  }),
  Object.freeze({
    id: 'cutaway',
    hotkey: 4,
    queryAlias: 'cutaway',
    label: '04 Isometric Cutaway',
    referenceImage: '01_scene/04_isometric_cutaway.png',
    pos: [27.5, 21.0, 22.0] as const,
    target: [-1.5, 5.5, -3.5] as const,
    fovDeg: 36,
    cutaway: Object.freeze({ hideRoof: true, hideEastUpper: true }),
  }),
  Object.freeze({
    id: 'glass-closeup',
    hotkey: 5,
    queryAlias: 'glass',
    label: '05 Stained Glass & Clockwork Closeup',
    referenceImage: '03_material/15_stained_glass_detail.png',
    pos: [3.8, 12.2, -11.8] as const,
    target: [0.4, 12.6, -18.8] as const,
    fovDeg: 34,
    cutaway: CLOSED_CUTAWAY,
  }),
  Object.freeze({
    id: 'rgb-projection',
    hotkey: 6,
    queryAlias: 'rgb',
    label: '06 RGB Window Projection',
    referenceImage: '04_effects/16_rgb_window_projection.png',
    pos: [-6.8, 2.3, 4.5] as const,
    target: [0.5, 4.2, -14.5] as const,
    fovDeg: 46,
    cutaway: CLOSED_CUTAWAY,
  }),
  Object.freeze({
    id: 'clockwork-shadow',
    hotkey: 7,
    queryAlias: 'shadow',
    label: '07 Clockwork Shadow Sweep',
    referenceImage: '04_effects/17_clockwork_shadow.png',
    pos: [6.2, 2.8, 3.2] as const,
    target: [-5.5, 4.5, -11.5] as const,
    fovDeg: 46,
    cutaway: CLOSED_CUTAWAY,
  }),
  Object.freeze({
    id: 'water-reflection',
    hotkey: 8,
    queryAlias: 'water',
    label: '08 Shallow Water Reflection',
    referenceImage: '04_effects/18_shallow_water_reflection.png',
    pos: [-4.6, 0.85, 7.8] as const,
    target: [0.8, 3.2, -15.5] as const,
    fovDeg: 44,
    cutaway: CLOSED_CUTAWAY,
  }),
]);

export const DEFAULT_CAMERA_ID: ReferenceCameraId = 'master';

export const CAMERA_BY_ID: Readonly<Record<ReferenceCameraId, ReferenceCameraSpec>> = Object.freeze({
  master: REFERENCE_CAMERAS[0]!,
  overhead: REFERENCE_CAMERAS[1]!,
  player: REFERENCE_CAMERAS[2]!,
  cutaway: REFERENCE_CAMERAS[3]!,
  'glass-closeup': REFERENCE_CAMERAS[4]!,
  'rgb-projection': REFERENCE_CAMERAS[5]!,
  'clockwork-shadow': REFERENCE_CAMERAS[6]!,
  'water-reflection': REFERENCE_CAMERAS[7]!,
});

/** Resolves a URL `?view=` query value, camera id, short alias, or hotkey (`1`–`8`). */
export function findCameraByQuery(value: string | null | undefined): ReferenceCameraSpec | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  return REFERENCE_CAMERAS.find(
    (cam) =>
      cam.id === normalized ||
      cam.queryAlias === normalized ||
      String(cam.hotkey) === normalized,
  );
}

export type SanctuaryMode = 'viewer' | 'play';

export interface ViewerQueryParams {
  readonly view: ReferenceCameraId;
  readonly mode: SanctuaryMode;
  readonly dummy: boolean;
  readonly dummyAttack: boolean;
  readonly lf: boolean;
  readonly lfPip: boolean;
  readonly lfSat: number;
  readonly clock: 'play' | 'pause';
  readonly clockTime: number | undefined;
  readonly water: boolean;
  readonly planar: boolean;
  readonly fog: boolean;
  readonly hud: boolean;
  readonly cutawayRoof: boolean | undefined;
  readonly cutawayEastUpper: boolean | undefined;
}

function parseOnOff(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1') return true;
  if (v === 'off' || v === 'false' || v === '0') return false;
  return fallback;
}

function parseOptionalOnOff(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1') return true;
  if (v === 'off' || v === 'false' || v === '0') return false;
  return undefined;
}

function parseFiniteNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parses viewer URL query parameters (`window.location.search` or query string).
 * Defaults produce pure `01_master` framing with HUD hidden (`hud: false`) and
 * cold-grey RGB LightFunction saturation (`lfSat: 0.72`).
 */
export function parseViewerQuery(search: string | URLSearchParams): ViewerQueryParams {
  const params =
    search instanceof URLSearchParams
      ? search
      : new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);

  const resolvedCam = findCameraByQuery(params.get('view'));
  const view: ReferenceCameraId = resolvedCam?.id ?? DEFAULT_CAMERA_ID;

  const rawMode = params.get('mode')?.trim().toLowerCase();
  const mode: SanctuaryMode = rawMode === 'play' ? 'play' : 'viewer';
  const dummy = parseOnOff(params.get('dummy'), mode === 'play');
  const dummyAttack = parseOnOff(params.get('dummyAttack'), false);

  const rawSat = parseFiniteNumber(params.get('lfSat'));
  const lfSat =
    rawSat === undefined ? ROSE_DEFAULT_SATURATION : Math.max(0, Math.min(1.5, rawSat));

  const rawClockTime = parseFiniteNumber(params.get('clockTime'));
  const clockTime = rawClockTime !== undefined && rawClockTime >= 0 ? rawClockTime : undefined;

  const rawClock = params.get('clock')?.trim().toLowerCase();
  let clock: 'play' | 'pause';
  if (rawClock === 'play') {
    clock = 'play';
  } else if (rawClock === 'pause' || rawClock === 'paused') {
    clock = 'pause';
  } else {
    // When an explicit deterministic `clockTime` is requested without `clock=play`, lock on that timestamp.
    clock = clockTime !== undefined ? 'pause' : 'play';
  }

  return Object.freeze({
    view,
    mode,
    dummy,
    dummyAttack,
    lf: parseOnOff(params.get('lf'), true),
    lfPip: parseOnOff(params.get('lfPip'), false),
    lfSat,
    clock,
    clockTime,
    water: parseOnOff(params.get('water'), true),
    planar: parseOnOff(params.get('planar'), true),
    fog: parseOnOff(params.get('fog'), true),
    hud: parseOnOff(params.get('hud'), false),
    cutawayRoof: parseOptionalOnOff(params.get('cutawayRoof')),
    cutawayEastUpper: parseOptionalOnOff(params.get('cutawayEastUpper')),
  });
}
