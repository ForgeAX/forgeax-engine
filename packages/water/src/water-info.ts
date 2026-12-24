import type { Vec2, WaterZoneAsset } from './contracts.js';

export type WaterInfoFormat = 'rgba16f' | 'rgba32f';
export type WaterInfoViewMode = 'shared-zone' | 'view-local';

export interface WaterInfoSliceReservation {
  readonly zoneGuid: string;
  readonly viewId: string;
  readonly resourceGroup?: string;
  readonly slice: number;
  readonly deviceGeneration: number;
  readonly reservationGeneration: number;
}

interface WaterInfoFrame {
  readonly zoneGuid: string;
  readonly viewId: string;
  readonly centerXZ: Vec2;
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly maxVelocityMPerSec: number;
  readonly zoneGeneration: number;
  readonly deviceGeneration: number;
  readonly frameGeneration: number;
  readonly sourceDigest: string;
}

export interface WaterInfoContext extends WaterInfoFrame {
  readonly slice: number;
  readonly extentXZ: Vec2;
  readonly format: WaterInfoFormat;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly blurRadius: number;
  readonly graphResourceVersion: string;
}

export interface WaterInfoContextInput extends WaterInfoFrame {
  readonly zone: WaterZoneAsset;
  readonly extentXZ?: Vec2;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isValidWaterInfoScalars(input: WaterInfoContextInput): boolean {
  const finite = [input.waterYMinM, input.waterYMaxM, input.groundYMinM, input.maxVelocityMPerSec];
  const generations = [input.zoneGeneration, input.deviceGeneration, input.frameGeneration];
  return (
    finite.every(Number.isFinite) &&
    generations.every(isNonNegativeSafeInteger) &&
    input.waterYMaxM >= input.waterYMinM &&
    input.maxVelocityMPerSec > 0 &&
    input.sourceDigest.length > 0
  );
}

export function createWaterInfoContext(
  input: WaterInfoContextInput,
  reservation: WaterInfoSliceReservation,
): WaterInfoContext | undefined {
  const { zone } = input;
  const resolvedExtentXZ: Vec2 = input.extentXZ ?? [zone.extentM.spanXM, zone.extentM.spanZM];
  const effectiveViewId = zone.waterInfo.localTessellation ? input.viewId : 'shared';
  const expectedGroup = zone.waterInfo.format === 'rgba32f' ? 'rgba32float' : 'rgba16float';
  const validBounds =
    input.centerXZ.length === 2 &&
    input.centerXZ.every(Number.isFinite) &&
    resolvedExtentXZ.length === 2 &&
    resolvedExtentXZ.every((value) => Number.isFinite(value) && value > 0);
  const validReservation =
    reservation.zoneGuid === input.zoneGuid &&
    reservation.viewId === effectiveViewId &&
    reservation.deviceGeneration === input.deviceGeneration &&
    (reservation.resourceGroup === undefined || reservation.resourceGroup === expectedGroup);
  if (!validBounds || !validReservation || !isValidWaterInfoScalars(input)) return undefined;

  return Object.freeze({
    zoneGuid: input.zoneGuid,
    viewId: effectiveViewId,
    slice: reservation.slice,
    centerXZ: Object.freeze<Vec2>([...input.centerXZ]),
    extentXZ: Object.freeze<Vec2>([...resolvedExtentXZ]),
    waterYMinM: input.waterYMinM,
    waterYMaxM: input.waterYMaxM,
    groundYMinM: input.groundYMinM,
    maxVelocityMPerSec: input.maxVelocityMPerSec,
    format: zone.waterInfo.format,
    widthPx: zone.waterInfo.resolution.widthPx,
    heightPx: zone.waterInfo.resolution.heightPx,
    blurRadius: Math.min(16, Math.max(0, Math.round(zone.waterInfo.blurRadius))),
    zoneGeneration: input.zoneGeneration,
    deviceGeneration: input.deviceGeneration,
    frameGeneration: input.frameGeneration,
    graphResourceVersion: `${input.zoneGuid}:${input.zoneGeneration}:${input.viewId}:${input.deviceGeneration}:${input.frameGeneration}`,
    sourceDigest: input.sourceDigest,
  });
}

/** Serialize one shader-visible 48-byte WaterInfo descriptor in ABI order. */
export function waterInfoDescriptorBytes(context: WaterInfoContext): Uint8Array {
  const bytes = new Uint8Array(48);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, context.slice, true);
  view.setUint32(4, context.widthPx, true);
  view.setUint32(8, context.heightPx, true);
  view.setFloat32(16, context.waterYMinM, true);
  view.setFloat32(20, context.waterYMaxM, true);
  view.setFloat32(24, context.groundYMinM, true);
  view.setFloat32(32, context.centerXZ[0], true);
  view.setFloat32(36, context.centerXZ[1], true);
  view.setFloat32(40, context.extentXZ[0], true);
  view.setFloat32(44, context.extentXZ[1], true);
  return bytes;
}

export function decodeWaterInfoGroundHeight(
  sample: readonly [number, number, number, number],
  context: Pick<WaterInfoContext, 'groundYMinM' | 'waterYMaxM'>,
): number {
  return sample[3] * (context.waterYMaxM - context.groundYMinM) + context.groundYMinM;
}
