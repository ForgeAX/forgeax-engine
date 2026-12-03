import type { MaterialSurfacePassKind, PassSelector } from '@forgeax/engine-types';
import type { MaterialSnapshot } from '../render-system-extract';
import type { FrameList } from '../scene/frame-list';
import type { AcceptedMaterial } from '../scene/material-dispatch';
import { matchPass } from '../systems/pass-selector';
import { standardTransmissionValue } from '../transmission/projection';

const WATER_RECORD_PASSES = {
  'water-prepass': ['depth', 'fs_water_prepass'],
  'water-visibility': ['visibility', 'fs_water_visibility'],
  'water-coverage': ['coverage', 'fs_water_coverage'],
  'water-depth-velocity': ['depth-velocity', 'fs_water_depth_velocity'],
  'water-color': ['color', 'fs_water_color'],
  'water-forward-color': ['forward-color', 'fs_water_forward_color'],
  'water-forward-color-temporal': ['forward-color-temporal', 'fs_water_forward_color_temporal'],
  'water-forward-color-velocity': ['forward-color-velocity', 'fs_water_forward_color_velocity'],
  'water-deferred-compact': ['deferred-compact', 'fs_water_deferred_compact'],
  'water-deferred-compact-velocity': [
    'deferred-compact-velocity',
    'fs_water_deferred_compact_velocity',
  ],
  'water-deferred-compact-temporal': [
    'deferred-compact-temporal',
    'fs_water_deferred_compact_temporal',
  ],
  'water-deferred-full': ['deferred-full', 'fs_water_deferred_full'],
  'water-deferred-full-velocity': ['deferred-full-velocity', 'fs_water_deferred_full_velocity'],
  'water-deferred-full-temporal': ['deferred-full-temporal', 'fs_water_deferred_full_temporal'],
  'water-shadow': ['shadow', 'fs_water_shadow'],
  'water-velocity': ['velocity', 'fs_water_velocity'],
} as const satisfies Record<string, readonly [MaterialSurfacePassKind, string]>;

type WaterRecordMode = keyof typeof WATER_RECORD_PASSES;

export function waterRecordPass(mode: MaterialRecordMode | undefined) {
  return mode !== undefined && Object.hasOwn(WATER_RECORD_PASSES, mode)
    ? WATER_RECORD_PASSES[mode as WaterRecordMode]
    : undefined;
}

export function isWaterForwardColorMode(mode: MaterialRecordMode | undefined): boolean {
  return (
    mode === 'water-forward-color' ||
    mode === 'water-forward-color-temporal' ||
    mode === 'water-forward-color-velocity'
  );
}

export type MaterialRecordMode =
  | 'opaque'
  | 'opaque-depth'
  | 'opaque-fogged'
  | 'opaque-unfogged'
  | 'transmission'
  | 'transparent'
  | 'translucent-before-transmission'
  | 'translucent'
  | 'oit-accumulate'
  | 'oit-residual'
  | 'single-layer-medium-nearest-layer'
  | 'single-layer-medium-color'
  | WaterRecordMode;

export function isWaterMaterial(material: MaterialSnapshot): boolean {
  return material.surfaceModel === 'single-layer-water';
}

export function isSurfaceRecordMode(mode: MaterialRecordMode | undefined): boolean {
  return (
    mode === 'single-layer-medium-nearest-layer' ||
    mode === 'single-layer-medium-color' ||
    waterRecordPass(mode) !== undefined
  );
}

export function isMediumMaterial(
  material: Pick<MaterialSnapshot, 'surfaceModel' | 'materialShaderId'>,
): boolean {
  return (
    material.surfaceModel === 'single-layer-medium' ||
    material.surfaceModel === 'single-layer-water' ||
    material.materialShaderId === 'forgeax::single-layer-medium'
  );
}

export function matchesRecordMode(material: MaterialSnapshot, mode: MaterialRecordMode): boolean {
  const medium = isMediumMaterial(material);
  if (waterRecordPass(mode) !== undefined) return isWaterMaterial(material);
  if (mode === 'single-layer-medium-nearest-layer' || mode === 'single-layer-medium-color')
    return medium && !isWaterMaterial(material);
  return matchesOrdinaryRecordMode(material, mode, medium);
}

/** Select one shared material before expanding any of its draw members. */
export function materialMatchesPass(
  material: Pick<AcceptedMaterial, 'snapshot' | 'passes'>,
  selector: PassSelector | undefined,
  mode: MaterialRecordMode | undefined,
  excludeSelector: PassSelector | undefined,
): boolean {
  if (mode !== undefined && !matchesRecordMode(material.snapshot, mode)) return false;
  if (isSurfaceRecordMode(mode)) return true;
  if (selector !== undefined && !material.passes.some((pass) => matchPass(pass.tags, selector)))
    return false;
  if (
    excludeSelector !== undefined &&
    material.passes.some((pass) => matchPass(pass.tags, excludeSelector))
  )
    return false;
  return true;
}

/** FrameList.at also accepts negative and fractional indices. A draw address never does. */
export function submittedMaterialRow(
  slots: FrameList<readonly number[]>,
  row: number,
): readonly number[] | undefined {
  return Number.isInteger(row) && row >= 0 ? slots.at(row) : undefined;
}

/** Resolve a submesh from its submitted row and the fixed, uploaded material table. */
export function materialFromSubmittedSlots(
  materials: readonly MaterialSnapshot[],
  indices: readonly number[] | undefined,
  sourceSlot = 0,
): MaterialSnapshot {
  const slot = indices?.[sourceSlot] ?? indices?.[0];
  const material = slot === undefined ? undefined : materials[slot];
  if (material === undefined) throw new Error('Draw has no fixed submitted material slot');
  return material;
}

function matchesOrdinaryRecordMode(
  material: MaterialSnapshot,
  mode: MaterialRecordMode,
  medium: boolean,
): boolean {
  const transmission = (standardTransmissionValue(material) ?? 0) > 0;
  if (mode === 'translucent' || mode === 'translucent-before-transmission')
    return (transmission || material.transparent === true) && !medium;
  if (mode === 'transmission') return transmission;
  if (mode === 'transparent' || mode === 'oit-accumulate' || mode === 'oit-residual')
    return material.transparent === true && !transmission && !medium;
  const opaque = !transmission && material.transparent !== true && !medium;
  if (mode === 'opaque-fogged') return opaque && material.renderState?.fog !== false;
  if (mode === 'opaque-unfogged') return opaque && material.renderState?.fog === false;
  return opaque;
}
