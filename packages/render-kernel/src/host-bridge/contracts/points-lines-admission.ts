import { err, type MaterialAsset, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  type LineCap,
  type LineWidthUnits,
  lineCapFromU32,
  lineWidthUnitsFromU32,
  type PointShape,
  PointShapeValue,
  type PointSizeUnits,
  PointSizeUnitsValue,
  pointShapeFromU32,
  pointSizeUnitsFromU32,
} from './color-space.js';
import type {
  PointsLinesBudgetExceededError,
  PointsLinesInvalidStyleError,
  PointsLinesMaterialUnsupportedError,
  PointsLinesStyleUnsupportedError,
  PointsLinesTopologyMismatchError,
} from './render-errors.js';
import {
  PointsLinesBudgetExceededError as BudgetError,
  PointsLinesInvalidStyleError as InvalidStyleError,
  PointsLinesMaterialUnsupportedError as MaterialError,
  PointsLinesTopologyMismatchError as TopologyError,
} from './render-errors.js';
export type PointsStyleInput = {
  readonly [K in 'size' | 'minPixelSize' | 'sizeUnits' | 'shape']?: number;
};
export type LinesStyleInput = {
  readonly [K in 'width' | 'widthUnits' | 'cap' | 'dashSize' | 'gapSize']?: number;
} & { readonly dashOffset?: number };
export type PointsLinesAdmissionLimits = { readonly [K in 'maxPoints' | 'maxSegments']?: number };
export interface PointsLinesAdmissionInput {
  readonly entity: number;
  readonly points?: PointsStyleInput;
  readonly lines?: LinesStyleInput;
  readonly mesh: MeshAsset;
  readonly material: MaterialAsset;
  readonly limits?: PointsLinesAdmissionLimits;
  readonly materialId?: string;
}
type AdmittedPointsLinesStyle =
  | {
      readonly component: 'Points';
      readonly shape: PointShape;
      readonly size: number;
      readonly sizeUnits: PointSizeUnits;
    }
  | (Readonly<Record<'width' | 'dashSize' | 'gapSize' | 'dashOffset', number>> & {
      readonly component: 'Lines';
      readonly widthUnits: LineWidthUnits;
      readonly cap: LineCap;
    });
export type PointsLinesAdmission = AdmittedPointsLinesStyle & {
  readonly pointCount: number;
  readonly segmentCount: number;
  readonly submeshes: readonly number[];
};
export type PointsLinesAdmissionError =
  | PointsLinesInvalidStyleError
  | PointsLinesTopologyMismatchError
  | PointsLinesStyleUnsupportedError
  | PointsLinesMaterialUnsupportedError
  | PointsLinesBudgetExceededError;
function invalidStyle(
  input: PointsLinesAdmissionInput,
  component: 'Points' | 'Lines' | 'Points/Lines',
  field: string,
  value: number | string | undefined,
  expected: string,
): Result<never, PointsLinesAdmissionError> {
  return err(new InvalidStyleError({ entity: input.entity, component, field, value, expected }));
}
function topologyMismatch(
  input: PointsLinesAdmissionInput,
  submesh: number,
  expected: string,
  actual: string,
): Result<never, PointsLinesAdmissionError> {
  return err(new TopologyError({ entity: input.entity, submesh, expected, actual }));
}
function checkPointsStyle(
  input: PointsLinesAdmissionInput,
  points: PointsStyleInput,
): Result<AdmittedPointsLinesStyle, PointsLinesAdmissionError> {
  const [size, unitsValue] = [points.size ?? 4, points.sizeUnits ?? PointSizeUnitsValue.pixels];
  const shapeValue = points.shape ?? PointShapeValue.square;
  const [sizeUnits, shape] = [pointSizeUnitsFromU32(unitsValue), pointShapeFromU32(shapeValue)];
  if (!Number.isFinite(size) || size <= 0)
    return invalidStyle(input, 'Points', 'size', size, 'finite size > 0');
  const minPixelSize = points.minPixelSize ?? 0;
  return !Number.isFinite(minPixelSize) || minPixelSize < 0
    ? invalidStyle(input, 'Points', 'minPixelSize', minPixelSize, 'finite size >= 0')
    : sizeUnits === undefined
      ? invalidStyle(input, 'Points', 'sizeUnits', unitsValue, "sizeUnits is 'pixels' or 'world'")
      : shape === undefined
        ? invalidStyle(
            input,
            'Points',
            'shape',
            shapeValue,
            "shape is 'square', 'circle' or 'soft'",
          )
        : ok({ component: 'Points', shape, size, sizeUnits });
}
function checkLinesDash(
  input: PointsLinesAdmissionInput,
  width: number,
  widthUnits: 'pixels' | 'world',
  cap: 'butt' | 'round',
): Result<AdmittedPointsLinesStyle, PointsLinesAdmissionError> {
  const [dashSize, gapSize, dashOffset] = [
    input.lines?.dashSize ?? 1,
    input.lines?.gapSize ?? 0,
    input.lines?.dashOffset ?? 0,
  ];
  for (const [field, value, valid, expected] of [
    ['dashSize', dashSize, dashSize > 0, 'finite dashSize > 0'],
    ['gapSize', gapSize, gapSize >= 0, 'finite gapSize >= 0'],
    ['dashOffset', dashOffset, true, 'finite dashOffset'],
  ] as const) {
    if (!Number.isFinite(value) || !valid)
      return invalidStyle(input, 'Lines', field, value, expected);
  }
  return !Number.isFinite(Math.fround(dashSize + gapSize))
    ? invalidStyle(input, 'Lines', 'dashSize', dashSize, 'dashSize + gapSize fits f32')
    : ok({ component: 'Lines', width, widthUnits, cap, dashSize, gapSize, dashOffset });
}
function checkStyle(
  input: PointsLinesAdmissionInput,
): Result<AdmittedPointsLinesStyle, PointsLinesAdmissionError> {
  const [hasPoints, hasLines] = [input.points !== undefined, input.lines !== undefined];
  if (hasPoints && hasLines)
    return invalidStyle(
      input,
      'Points/Lines',
      'components',
      'Points + Lines',
      'exactly one style component',
    );
  if (!hasPoints && !hasLines)
    return invalidStyle(input, 'Points/Lines', 'components', undefined, 'one style component');
  if (hasPoints) return checkPointsStyle(input, input.points ?? {});
  const width = input.lines?.width ?? 1;
  if (!Number.isFinite(width) || width <= 0)
    return invalidStyle(input, 'Lines', 'width', width, 'finite width > 0');
  const widthUnitsValue = input.lines?.widthUnits ?? 0;
  const widthUnits = lineWidthUnitsFromU32(widthUnitsValue);
  if (widthUnits === undefined)
    return invalidStyle(
      input,
      'Lines',
      'widthUnits',
      widthUnitsValue,
      "widthUnits is 'pixels' or 'world'",
    );
  const capValue = input.lines?.cap ?? 0,
    cap = lineCapFromU32(capValue);
  if (cap === undefined)
    return invalidStyle(input, 'Lines', 'cap', capValue, "cap is 'butt' or 'round'");
  return checkLinesDash(input, width, widthUnits, cap);
}
function checkTopology(
  input: PointsLinesAdmissionInput,
  component: 'Points' | 'Lines',
): Result<
  { pointCount: number; segmentCount: number; submeshes: readonly number[] },
  PointsLinesAdmissionError
> {
  const expected = component === 'Points' ? 'point-list' : 'line-list';
  let pointCount = 0,
    segmentCount = 0;
  const acceptedSubmeshes: number[] = [];
  let sawNonEmpty = false;
  for (const [submeshIndex, submesh] of input.mesh.submeshes.entries()) {
    const indexed = input.mesh.indices !== undefined && submesh.indexCount > 0;
    const elementCount = indexed ? submesh.indexCount : submesh.vertexCount;
    if (elementCount === 0) continue;
    sawNonEmpty = true;
    const strip = component === 'Lines' && submesh.topology === 'line-strip';
    if (submesh.topology !== expected && !strip)
      return topologyMismatch(input, submeshIndex, expected, submesh.topology);
    if (strip && elementCount < 2)
      return topologyMismatch(
        input,
        submeshIndex,
        'line-strip with at least two vertices',
        'short strip',
      );
    if (component === 'Lines' && !strip && elementCount % 2 !== 0)
      return topologyMismatch(input, submeshIndex, 'line-list pairs', 'line-list odd tail');
    acceptedSubmeshes.push(submeshIndex);
    if (component === 'Points') pointCount += elementCount;
    else segmentCount += strip ? elementCount - 1 : elementCount / 2;
  }
  return !sawNonEmpty
    ? topologyMismatch(input, 0, expected, 'empty-range')
    : ok({ pointCount, segmentCount, submeshes: acceptedSubmeshes });
}
function checkMaterial(input: PointsLinesAdmissionInput): Result<void, PointsLinesAdmissionError> {
  const passes = (input.material.passes ?? []).filter(
    (candidate) =>
      candidate.name !== 'shadow-caster' &&
      (candidate.renderState?.tags as Record<string, unknown> | undefined)?.LightMode !==
        'ShadowCaster',
  );
  const unlitModules = new Set(['forgeax_material::unlit', 'forgeax::default-unlit']);
  if (passes.length !== 1 || passes[0] === undefined) {
    const pass = passes.find((candidate) => candidate.name === 'deferred') ?? passes[0];
    return err(
      new MaterialError({
        entity: input.entity,
        material: input.materialId ?? '<anonymous>',
        pass: pass?.name ?? '<empty>',
        module: pass?.program.module ?? '<empty>',
        reason: 'points-lines admission requires one unlit forward pass',
      }),
    );
  }
  const pass = passes[0];
  return !unlitModules.has(pass.program.module) || pass.name !== 'forward'
    ? err(
        new MaterialError({
          entity: input.entity,
          material: input.materialId ?? '<anonymous>',
          pass: pass.name,
          module: pass.program.module,
          reason: 'points-lines admission requires an engine-owned unlit forward pass',
        }),
      )
    : input.material.parameters?.some((parameter) => parameter.name === 'clippingControl')
      ? err(
          new MaterialError({
            entity: input.entity,
            material: input.materialId ?? '<anonymous>',
            pass: pass.name,
            module: pass.program.module,
            reason:
              'expanded Points/Lines support camera ClippingPlanes; local material clipping requires triangle geometry',
          }),
        )
      : ok(undefined);
}
export function admitPointsLines(
  input: PointsLinesAdmissionInput,
): Result<PointsLinesAdmission, PointsLinesAdmissionError> {
  const style = checkStyle(input);
  if (!style.ok) return style;
  const topology = checkTopology(input, style.value.component);
  if (!topology.ok) return topology;
  const material = checkMaterial(input);
  if (!material.ok) return material;
  if (style.value.component === 'Points' && input.limits?.maxPoints !== undefined)
    if (topology.value.pointCount > input.limits.maxPoints)
      return err(
        new BudgetError({
          lane: 'admission',
          requested: topology.value.pointCount,
          limit: input.limits.maxPoints,
          unit: 'points',
        }),
      );
  if (style.value.component === 'Lines' && input.limits?.maxSegments !== undefined)
    if (topology.value.segmentCount > input.limits.maxSegments)
      return err(
        new BudgetError({
          lane: 'admission',
          requested: topology.value.segmentCount,
          limit: input.limits.maxSegments,
          unit: 'segments',
        }),
      );
  return ok({ ...style.value, ...topology.value });
}
