import { AssetError } from '@forgeax/engine-types';

export interface Vec2Point {
  readonly x: number;
  readonly y: number;
}

export type Vec3Point = readonly [number, number, number];

export interface GeometryErrorContext {
  readonly operation?: string;
  readonly contourIndex?: number;
  readonly otherContourIndex?: number;
  readonly edgeIndex?: number;
  readonly otherEdgeIndex?: number;
  readonly pointIndex?: number;
  readonly minEdgeLength?: number;
  readonly bevelSize?: number;
  readonly bevelThickness?: number;
  readonly hint?: string;
}

export function geometryError(
  field: string,
  reason: string,
  context?: GeometryErrorContext,
): AssetError {
  const parts: string[] = [];
  if (context?.operation !== undefined) parts.push(`operation=${context.operation}`);
  if (context?.contourIndex !== undefined) parts.push(`contourIndex=${context.contourIndex}`);
  if (context?.otherContourIndex !== undefined)
    parts.push(`otherContourIndex=${context.otherContourIndex}`);
  if (context?.edgeIndex !== undefined) parts.push(`edgeIndex=${context.edgeIndex}`);
  if (context?.otherEdgeIndex !== undefined) parts.push(`otherEdgeIndex=${context.otherEdgeIndex}`);
  if (context?.pointIndex !== undefined) parts.push(`pointIndex=${context.pointIndex}`);
  if (context?.minEdgeLength !== undefined)
    parts.push(`minEdgeLength=${Number(context.minEdgeLength.toPrecision(4))}`);
  if (context?.bevelSize !== undefined) parts.push(`bevelSize=${context.bevelSize}`);
  if (context?.bevelThickness !== undefined) parts.push(`bevelThickness=${context.bevelThickness}`);
  const formattedReason = parts.length > 0 ? `${reason} (${parts.join(', ')})` : reason;
  return new AssetError({
    code: 'asset-parse-failed',
    expected: `valid procedural ${field}: ${formattedReason}`,
    ...(context?.hint !== undefined ? { hint: context.hint } : {}),
    detail: { field, value: reason, reason },
  });
}
