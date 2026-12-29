import { type AssetError, ok, type Result } from '@forgeax/engine-types';
import { type MeshCardLayout, meshCardFailure } from './mesh-card-layout';

const MAX_ARTIFACT_BYTES = 256 * 1024;

function isFiniteVec3(value: unknown): value is readonly [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((x) => typeof x === 'number' && Number.isFinite(Math.fround(x)))
  );
}

function dot3(a: readonly number[], b: readonly number[]): number {
  return a.reduce((sum, x, i) => sum + x * (b[i] ?? NaN), 0);
}

function isNonNegativeSafeInt(x: number): boolean {
  return Number.isSafeInteger(x) && x >= 0;
}

function hasValidMeshCardIdentityAndBounds(layout: MeshCardLayout): boolean {
  return (
    Boolean(layout) &&
    /^[a-f0-9]{64}$/.test(layout.meshDigest) &&
    /^[a-f0-9]{64}$/.test(layout.sidednessDigest) &&
    Boolean(layout.bounds) &&
    isFiniteVec3(layout.bounds.min) &&
    isFiniteVec3(layout.bounds.max) &&
    !layout.bounds.min.some((x, i) => x > (layout.bounds.max[i] ?? -Infinity)) &&
    Array.isArray(layout.cards) &&
    layout.cards.length <= 64 &&
    (layout.mostlyTwoSided === undefined || typeof layout.mostlyTwoSided === 'boolean') &&
    Boolean(layout.sampling)
  );
}

function hasValidMeshCardSampling(layout: MeshCardLayout): boolean {
  const s = layout.sampling;
  return (
    Number.isInteger(s.resolution) &&
    s.resolution >= 8 &&
    s.resolution <= 32 &&
    Number.isFinite(s.spacing) &&
    s.spacing > 0 &&
    isNonNegativeSafeInt(s.rays) &&
    isNonNegativeSafeInt(s.surfels) &&
    s.surfels <= 32768 &&
    isNonNegativeSafeInt(s.rejectedInside) &&
    Number.isFinite(s.weightedCoverage) &&
    s.weightedCoverage >= 0 &&
    Number.isFinite(s.representedWeight) &&
    s.representedWeight >= 0 &&
    s.representedWeight <= s.weightedCoverage + 1e-8 &&
    (layout.cards.length !== 0 || s.representedWeight === 0)
  );
}

function hasOrthonormalRightHandedAxes(
  u: readonly [number, number, number],
  v: readonly [number, number, number],
  n: readonly [number, number, number],
): boolean {
  if ([u, v, n].some((axis) => Math.abs(dot3(axis, axis) - 1) > 1e-5)) return false;
  if (Math.abs(dot3(u, v)) > 1e-5 || Math.abs(dot3(u, n)) > 1e-5 || Math.abs(dot3(v, n)) > 1e-5) {
    return false;
  }
  const cross: readonly [number, number, number] = [
    u[1] * n[2] - u[2] * n[1],
    u[2] * n[0] - u[0] * n[2],
    u[0] * n[1] - u[1] * n[0],
  ];
  return dot3(cross, v) >= 1 - 1e-5;
}

function isValidMeshCardProjection(card: MeshCardLayout['cards'][number]): boolean {
  if (
    !card ||
    !isFiniteVec3(card.origin) ||
    !isFiniteVec3(card.u) ||
    !isFiniteVec3(card.v) ||
    !isFiniteVec3(card.n)
  ) {
    return false;
  }
  if (
    ![card.width, card.height, card.depth].every((x) => x > 0 && Number.isFinite(Math.fround(x)))
  ) {
    return false;
  }
  return hasOrthonormalRightHandedAxes(card.u, card.v, card.n);
}

export function validateMeshCardLayout(layout: MeshCardLayout): Result<void, AssetError> {
  if (!hasValidMeshCardIdentityAndBounds(layout)) {
    return meshCardFailure('invalid mesh card layout identity or bounds', null);
  }
  if (!hasValidMeshCardSampling(layout)) {
    return meshCardFailure('invalid card sampling and coverage evidence', layout.sampling);
  }
  for (const card of layout.cards) {
    if (!isValidMeshCardProjection(card)) {
      return meshCardFailure('card requires finite orthonormal axes and positive extents', card);
    }
  }
  return ok(undefined);
}

/** Card layouts describe static triangle-list geometry; the producer and every decoder admit them by this rule. */
export function admitsMeshCardLayout(mesh: {
  readonly submeshes: readonly { readonly topology?: unknown }[];
  readonly morphTargets?: unknown;
  readonly skinIndex?: unknown;
}): boolean {
  return (
    mesh.submeshes.every((section) => section.topology === 'triangle-list') &&
    mesh.morphTargets === undefined &&
    mesh.skinIndex === undefined
  );
}

/** Pack/DDC owns byte integrity; this codec owns representation version and geometry identity. */
export function encodeMeshCardLayout(layout: MeshCardLayout): Result<Uint8Array, AssetError> {
  const valid = validateMeshCardLayout(layout);
  if (!valid.ok) return valid;
  const bytes = new TextEncoder().encode(JSON.stringify({ version: 2, layout }));
  return bytes.byteLength <= MAX_ARTIFACT_BYTES
    ? ok(bytes)
    : meshCardFailure('card artifact exceeds 256 KiB metadata limit', bytes.byteLength);
}

export function decodeMeshCardLayout(
  bytes: Uint8Array,
  expectedMeshDigest: string,
): Result<MeshCardLayout, AssetError> {
  if (bytes.byteLength > MAX_ARTIFACT_BYTES)
    return meshCardFailure('card artifact exceeds 256 KiB metadata limit', bytes.byteLength);
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (parsed.version !== 2 || parsed.layout?.meshDigest !== expectedMeshDigest)
      return meshCardFailure(
        'unsupported card artifact version or stale source geometry',
        expectedMeshDigest,
      );
    const valid = validateMeshCardLayout(parsed.layout);
    return valid.ok ? ok(parsed.layout) : valid;
  } catch {
    return meshCardFailure('malformed card artifact', null);
  }
}
