import { err, type Result } from '@forgeax/engine-types';
import { rustNurbsBirailSurface, rustNurbsSweepSurface } from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from './errors';
import type { Tuple3 } from './geom';
import { type NurbsCurve, type NurbsSurface, unwrapNurbsResult } from './nurbs';

/** Options for an arc-length rail sweep. */
export interface RailSweepOptions {
  /** Normalized arc-length station of each section, increasing from 0 to 1. */
  readonly parameters?: readonly number[];
  /** Rotation-minimizing frame (default) or a frame aligned to a fixed up direction. */
  readonly frame?: 'rmf' | { readonly up: Tuple3 };
  /** Maximum measured between-station deviation in meters (default 1e-5). */
  readonly tolerance?: number;
  /** Maximum loft stations (default 65). */
  readonly maxStations?: number;
  /** Degree along the rail (default 3). */
  readonly degree?: number;
}

/** A rail-sweep surface and its between-station convergence evidence. */
export interface RailSweepResult {
  readonly surface: NurbsSurface;
  readonly stations: number;
  readonly deviation: number;
  readonly converged: boolean;
}

/** Options for a two-rail sweep. */
export interface BirailOptions extends Omit<RailSweepOptions, 'frame'> {
  /** Uniformly scale the section by chord ratio (default), or scale only its width. */
  readonly scale?: 'uniform' | 'width';
}

/** A two-rail sweep and the maximum sampled mismatch at each rail. */
export interface BirailResult extends RailSweepResult {
  readonly railGap: readonly [number, number];
}

function validateSweepFrame(frame: RailSweepOptions['frame']): ModelingError | undefined {
  if (frame === undefined || frame === 'rmf') return undefined;
  if (
    typeof frame !== 'object' ||
    frame === null ||
    !Array.isArray(frame.up) ||
    frame.up.length !== 3
  ) {
    return modelingError('model-invalid-argument', "frame is 'rmf' or has a finite up vector", {
      frame,
    });
  }
  return undefined;
}

/** Sweep compatible sections along a rail using a transported or fixed-up frame. */
export function sweepSurface(
  rail: NurbsCurve,
  sections: readonly NurbsCurve[],
  options: RailSweepOptions = {},
): Result<RailSweepResult, ModelingError> {
  const frameErr = validateSweepFrame(options.frame);
  if (frameErr !== undefined) return err(frameErr);
  return unwrapNurbsResult(rustNurbsSweepSurface(rail, sections, options)) as Result<
    RailSweepResult,
    ModelingError
  >;
}

/** Build a surface between two rails, with sections constrained to both rails. */
export function birailSurface(
  railA: NurbsCurve,
  railB: NurbsCurve,
  sections: readonly NurbsCurve[],
  options: BirailOptions = {},
): Result<BirailResult, ModelingError> {
  return unwrapNurbsResult(rustNurbsBirailSurface(railA, railB, sections, options)) as Result<
    BirailResult,
    ModelingError
  >;
}
