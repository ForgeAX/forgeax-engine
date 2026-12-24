import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustMeshOpId,
  rustExecMeshOpPacket,
  rustExtArrayFacesPlacements,
  rustExtArrayMeshPlacements,
  rustExtExtrudeReport,
  rustExtFillHolesReport,
  rustExtOffsetReport,
  rustExtProjectUv,
  rustExtRevolveSurface,
} from '@forgeax/modeling-kernel/poly';
import { type ArrayOptions, computeArrayPlacements } from './array';
import { cos, sin } from './dmath';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import { rejectDerived, resolveSegments, segmentsFor, type Tuple3 } from './geom';
import type { Generations, InvariantCode, InvariantViolation } from './invariants';
import {
  CORNER_CHANNEL_DIMENSIONS,
  type CornerChannelName,
  type EditMesh,
  edgeKey,
  NONE,
} from './mesh';
import type { EditMeshSoaViews, EditMeshStore } from './mesh-store-rust';
import {
  createEditMeshStore,
  kernelErrorToModelingError,
  type RustEditMeshStore,
  resolveAuthorSelector,
  syncTsToRust,
} from './mesh-store-rust';
import { poisonedOperand } from './model-helpers';
import { liveFaceIds } from './model-rust-jobs';
import {
  type Attribution,
  type OpDiagnostic,
  type ProjectOptions,
  type RegionMode,
  type RepairReport,
  type RepairSink,
  type RoleCounts,
  requireFinite,
  requirePositive,
  requireRegionMode,
  requireSegments,
  uvProjectionReport,
} from './ops';
import type {
  BoxOptions,
  ConeOptions,
  CylinderOptions,
  PlaneOptions,
  Point2,
  RevolveOptions,
  SphereOptions,
  TorusOptions,
} from './primitives';
import type { FaceSelector } from './selectors';

export interface RustPeerMesh {
  readonly rustStore: RustEditMeshStore | undefined;
  readonly poisoned: ModelingError | undefined;
  readonly mesh?: EditMesh;
}

/** Resolve active face ids from either an explicit selector or all live faces in `store`. */
export function resolveRustFaces(
  store: RustEditMeshStore,
  faces: FaceSelector | undefined,
): Result<number[], ModelingError> {
  if (faces !== undefined) {
    const res = resolveAuthorSelector(store, faces);
    if (!res.ok) return res;
    if (res.value.length === 0) {
      return err(
        modelingError(
          'model-selection-empty',
          `localized face operation requires at least one matching face (${faces.description})`,
          {
            selector: faces.description,
            domain: faces.domain,
            expectedCardinality: faces.cardinality,
            matched: 0,
            reason: 'empty-local-selection',
          },
        ),
      );
    }
    return res;
  }
  return ok(liveFaceIds(store));
}

export function internRoles(
  store: RustEditMeshStore,
  attribution: Attribution,
  roles: readonly string[],
) {
  if (attribution.label === 0) return;
  for (const role of roles) store.internRole(role);
}

function borrowPeerRustMesh(operand: {
  readonly rustStore: RustEditMeshStore | undefined;
  readonly mesh?: EditMesh;
}): Result<
  { readonly toolStore: RustEditMeshStore; readonly tempStore: RustEditMeshStore | undefined },
  ModelingError
> {
  if (operand.rustStore !== undefined) {
    return ok({ toolStore: operand.rustStore, tempStore: undefined });
  }
  if (operand.mesh !== undefined) {
    const synced = syncTsToRust(operand.mesh);
    if (!synced.ok) return synced;
    return ok({ toolStore: synced.value, tempStore: synced.value });
  }
  const created = createEditMeshStore();
  if (!created.ok) return created;
  const empty = created.value as RustEditMeshStore;
  return ok({ toolStore: empty, tempStore: empty });
}

export function rustBox(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: BoxOptions,
): Result<RoleCounts, ModelingError> {
  const checked1 = requireSegments('segments[0]', options.segments?.[0] ?? 1, 1);
  if (!checked1.ok) return checked1;
  const checked2 = requireSegments('segments[1]', options.segments?.[1] ?? 1, 1);
  if (!checked2.ok) return checked2;
  const checked3 = requireSegments('segments[2]', options.segments?.[2] ?? 1, 1);
  if (!checked3.ok) return checked3;
  internRoles(store, attribution, ['face']);
  const res = store.rustMesh.box({
    size: options.size,
    ...(options.segments === undefined ? {} : { segments: options.segments }),
    ...(options.center === undefined ? {} : { center: options.center }),
    label: attribution.label,
    material: attribution.material,
    tag: attribution.tag,
  });
  return res.ok ? ok({ face: res.value }) : err(kernelErrorToModelingError(res.error));
}

export function rustPlane(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: PlaneOptions,
): Result<RoleCounts, ModelingError> {
  const checked1 = requireSegments('widthSegments', options.widthSegments ?? 1, 1);
  if (!checked1.ok) return checked1;
  const checked2 = requireSegments('heightSegments', options.heightSegments ?? 1, 1);
  if (!checked2.ok) return checked2;
  internRoles(store, attribution, ['face']);
  const res = store.rustMesh.plane({
    width: options.width,
    height: options.height,
    ...(options.widthSegments === undefined ? {} : { widthSegments: options.widthSegments }),
    ...(options.heightSegments === undefined ? {} : { heightSegments: options.heightSegments }),
    ...(options.center === undefined ? {} : { center: options.center }),
    label: attribution.label,
    material: attribution.material,
    tag: attribution.tag,
  });
  return res.ok ? ok({ face: res.value }) : err(kernelErrorToModelingError(res.error));
}

function checkMetricUv(uv: unknown): Result<boolean, ModelingError> {
  if (uv !== undefined && uv !== 'metric') {
    return err(modelingError('model-invalid-argument', "uv is omitted or 'metric'", { uv }));
  }
  return ok(uv === 'metric');
}

function checkRevolveAngle(value: number | undefined): Result<number, ModelingError> {
  const angle = value ?? 360;
  const finite = requireFinite('angle', angle);
  if (!finite.ok) return finite;
  if (angle <= 0 || angle > 360) {
    return err(
      modelingError('model-invalid-argument', 'angle is in degrees, within (0, 360]', { angle }),
    );
  }
  return ok(angle);
}

function revolveRoleCounts(
  report: { readonly side: number; readonly bottom: number; readonly top: number },
  faceRole: boolean,
): RoleCounts {
  if (faceRole) {
    return { face: report.side + report.bottom + report.top };
  }
  const counts: RoleCounts = {};
  if (report.side > 0) counts.side = report.side;
  if (report.bottom > 0) counts.bottom = report.bottom;
  if (report.top > 0) counts.top = report.top;
  return counts;
}

export function rustCylinder(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: CylinderOptions,
): Result<RoleCounts, ModelingError> {
  for (const name of ['radiusTop', 'radiusBottom'] as const) {
    const checked = requireFinite(name, options[name]);
    if (!checked.ok) return checked;
    if (options[name] < 0) {
      return err(
        modelingError('model-invalid-argument', `${name} is >= 0`, { [name]: options[name] }),
      );
    }
  }
  if (options.radiusTop === 0 && options.radiusBottom === 0) {
    return err(
      modelingError('model-invalid-argument', 'radiusTop or radiusBottom is greater than 0', {
        radiusTop: 0,
        radiusBottom: 0,
      }),
    );
  }
  const height = requirePositive('height', options.height);
  if (!height.ok) return height;
  const rows = options.heightSegments ?? 1;
  const checkedRows = requireSegments('heightSegments', rows, 1);
  if (!checkedRows.ok) return checkedRows;
  const radial = resolveSegments(
    'radialSegments',
    options.radialSegments,
    options.tolerance,
    Math.max(options.radiusTop, options.radiusBottom),
    3,
  );
  if (!radial.ok) return radial;
  const checkedRadial = requireSegments('radialSegments', radial.value, 3);
  if (!checkedRadial.ok) return checkedRadial;
  const uv = checkMetricUv(options.uv);
  if (!uv.ok) return uv;
  const { radiusTop: top, radiusBottom: bottom } = options;
  const half = options.height / 2;
  const profile: Point2[] = [];
  const caps = !(options.openEnded ?? false);
  if (caps && bottom > 0) profile.push([0, -half]);
  for (let k = 0; k <= rows; k++) {
    const t = k / rows;
    const r = k === 0 ? bottom : k === rows ? top : bottom + (top - bottom) * t;
    profile.push([r, k === rows ? half : -half + options.height * t]);
  }
  if (caps && top > 0) profile.push([0, half]);
  internRoles(store, attribution, ['side', 'bottom', 'top']);
  const res = rustExtRevolveSurface(
    store.rustMesh,
    profile,
    {
      segments: radial.value,
      angle: 360,
      startAngle: 0,
      metricUv: uv.value,
      ...(options.center === undefined ? {} : { center: options.center }),
    },
    attribution,
  );
  if (res.ok) return ok(revolveRoleCounts(res.value, false));
  const failure = kernelErrorToModelingError(res.error);
  if (failure.code === 'model-degenerate' && failure.detail?.field === 'volume') {
    return err(
      modelingError(
        failure.code,
        failure.expected,
        { ...failure.detail, volume: -1 },
        'list the profile from bottom to top (bottom-to-top order) and keep it free of self-crossings',
      ),
    );
  }
  return err(failure);
}

export function rustCone(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: ConeOptions,
): Result<RoleCounts, ModelingError> {
  const radius = requirePositive('radius', options.radius);
  if (!radius.ok) return radius;
  return rustCylinder(store, attribution, {
    ...options,
    radiusTop: 0,
    radiusBottom: options.radius,
  } as CylinderOptions);
}

export function rustSphere(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: SphereOptions,
): Result<RoleCounts, ModelingError> {
  const radius = requirePositive('radius', options.radius);
  if (!radius.ok) return radius;
  const width = resolveSegments(
    'widthSegments',
    options.widthSegments,
    options.tolerance,
    options.radius,
    3,
  );
  if (!width.ok) return width;
  const checkedWidth = requireSegments('widthSegments', width.value, 3);
  if (!checkedWidth.ok) return checkedWidth;
  const follows = rejectDerived(
    'heightSegments',
    options.heightSegments,
    options.tolerance,
    'half of widthSegments',
  );
  if (!follows.ok) return follows;
  const derived = options.tolerance !== undefined;
  const h = derived ? Math.max(2, Math.ceil(width.value / 2)) : (options.heightSegments as number);
  const rows = requireSegments('heightSegments', h, 2);
  if (!rows.ok) return rows;
  const uv = checkMetricUv(options.uv);
  if (!uv.ok) return uv;
  const r = options.radius;
  const profile: Point2[] = [[0, -r]];
  for (let k = 1; k < h; k++) {
    const theta = (Math.PI * k) / h;
    profile.push([r * sin(theta), -r * cos(theta)]);
  }
  profile.push([0, r]);
  internRoles(store, attribution, ['face']);
  const res = rustExtRevolveSurface(
    store.rustMesh,
    profile,
    {
      segments: width.value,
      angle: 360,
      startAngle: 0,
      metricUv: uv.value,
      faceRole: true,
      ...(options.center === undefined ? {} : { center: options.center }),
    },
    attribution,
  );
  return res.ok
    ? ok(revolveRoleCounts(res.value, true))
    : err(kernelErrorToModelingError(res.error));
}

export function rustTorus(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: TorusOptions,
): Result<RoleCounts, ModelingError> {
  for (const name of ['radius', 'tube'] as const) {
    const checked = requirePositive(name, options[name]);
    if (!checked.ok) return checked;
  }
  if (options.tube >= options.radius) {
    return err(
      modelingError('model-invalid-argument', 'tube is less than radius', {
        radius: options.radius,
        tube: options.tube,
      }),
    );
  }
  const sections = resolveSegments(
    'radialSegments',
    options.radialSegments,
    options.tolerance,
    options.tube,
    3,
  );
  if (!sections.ok) return sections;
  const checkedSections = requireSegments('radialSegments', sections.value, 3);
  if (!checkedSections.ok) return checkedSections;
  const angle = checkRevolveAngle(options.angle);
  if (!angle.ok) return angle;
  const follows = rejectDerived(
    'tubularSegments',
    options.tubularSegments,
    options.tolerance,
    'the outer ring radius, scaled by angle',
  );
  if (!follows.ok) return follows;
  const derived = options.tolerance !== undefined;
  const ring = derived
    ? segmentsFor(options.radius + options.tube, options.tolerance as number, 3)
    : ok(options.tubularSegments as number);
  if (!ring.ok) return ring;
  const tubular = derived ? Math.max(1, Math.ceil((ring.value * angle.value) / 360)) : ring.value;
  const checkedTubular = requireSegments('tubularSegments', tubular, angle.value === 360 ? 3 : 1);
  if (!checkedTubular.ok) return checkedTubular;
  const uv = checkMetricUv(options.uv);
  if (!uv.ok) return uv;
  const profile: Point2[] = [];
  for (let k = 0; k < sections.value; k++) {
    const v = (2 * Math.PI * k) / sections.value;
    profile.push([options.radius + options.tube * cos(v), options.tube * sin(v)]);
  }
  profile.push(profile[0] as Point2);
  internRoles(store, attribution, ['face']);
  const res = rustExtRevolveSurface(
    store.rustMesh,
    profile,
    {
      segments: checkedTubular.value,
      angle: angle.value,
      startAngle: 90,
      metricUv: uv.value,
      rotateYToZ: true,
      faceRole: true,
      ...(options.center === undefined ? {} : { center: options.center }),
    },
    attribution,
  );
  return res.ok
    ? ok(revolveRoleCounts(res.value, true))
    : err(kernelErrorToModelingError(res.error));
}

export function rustRevolve(
  store: RustEditMeshStore,
  attribution: Attribution,
  options: RevolveOptions,
): Result<RoleCounts, ModelingError> {
  const angle = checkRevolveAngle(options.angle);
  if (!angle.ok) return angle;
  const checked = requireSegments('segments', options.segments, angle.value === 360 ? 3 : 1);
  if (!checked.ok) return checked;
  const uv = checkMetricUv(options.uv);
  if (!uv.ok) return uv;
  internRoles(store, attribution, ['side', 'bottom', 'top']);
  const res = rustExtRevolveSurface(
    store.rustMesh,
    options.points,
    {
      segments: checked.value,
      angle: angle.value,
      startAngle: 0,
      metricUv: uv.value,
    },
    attribution,
  );
  if (res.ok) return ok(revolveRoleCounts(res.value, false));
  const failure = kernelErrorToModelingError(res.error);
  if (failure.code === 'model-degenerate' && failure.detail?.field === 'volume') {
    return err(
      modelingError(
        failure.code,
        failure.expected,
        { ...failure.detail, volume: -1 },
        'list the profile from bottom to top (bottom-to-top order) and keep it free of self-crossings',
      ),
    );
  }
  return err(failure);
}

export function rustExtrude(
  store: RustEditMeshStore,
  ids: readonly number[],
  attribution: Attribution,
  options: { readonly distance: number; readonly region: RegionMode },
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const distance = requireFinite('distance', options.distance);
  if (!distance.ok) return distance;
  if (options.distance === 0) {
    return err(modelingError('model-invalid-argument', 'distance is non-zero', { distance: 0 }));
  }
  const region = requireRegionMode(options.region);
  if (!region.ok) return region;
  internRoles(store, attribution, ['top', 'side']);
  const res = rustExtExtrudeReport(store.rustMesh, ids, {
    distance: options.distance,
    region: options.region,
    label: attribution.label,
    tolerance,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const { top, side, displacedGroupCount, displacedGroups, volumeWarn, volumeChange } = res.value;
  if (displacedGroupCount > 0) {
    diagnostics.push({
      severity: 'warn',
      message: `${displacedGroupCount} extruded group(s) moved by other than distance ${options.distance} along their normal`,
      detail: { distance: options.distance, groups: displacedGroups },
    });
  }
  if (volumeWarn) {
    diagnostics.push({
      severity: 'warn',
      message: `the closed mesh volume changed by ${volumeChange}, against the sign of distance ${options.distance}; check for inverted faces or self-intersection`,
      detail: { distance: options.distance, volumeChange },
    });
  }
  const counts: RoleCounts = {};
  if (top > 0) counts.top = top;
  if (side > 0) counts.side = side;
  return ok(counts);
}

export function rustInset(
  store: RustEditMeshStore,
  ids: readonly number[],
  attribution: Attribution,
  options: { readonly thickness: number; readonly region: RegionMode },
): Result<RoleCounts, ModelingError> {
  const thickness = requirePositive('thickness', options.thickness);
  if (!thickness.ok) return thickness;
  const region = requireRegionMode(options.region);
  if (!region.ok) return region;
  internRoles(store, attribution, ['inner', 'rim']);
  const res = store.rustMesh.inset(ids, {
    thickness: options.thickness,
    region: options.region,
    label: attribution.label,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const counts: RoleCounts = {};
  if (res.value.inner > 0) counts.inner = res.value.inner;
  if (res.value.rim > 0) counts.rim = res.value.rim;
  return ok(counts);
}

const OFFSET_MITER_LIMIT = 4;

export function rustOffset(
  store: RustEditMeshStore,
  ids: readonly number[],
  attribution: Attribution,
  options: { readonly distance: number; readonly region: RegionMode },
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const distance = requireFinite('distance', options.distance);
  if (!distance.ok) return distance;
  if (options.distance === 0) {
    return err(modelingError('model-invalid-argument', 'distance is non-zero', { distance: 0 }));
  }
  const region = requireRegionMode(options.region);
  if (!region.ok) return region;
  internRoles(store, attribution, ['top', 'side']);
  const res = rustExtOffsetReport(store.rustMesh, ids, {
    distance: options.distance,
    region: options.region,
    label: attribution.label,
    tolerance,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  const { top, side, offFaces, clampedFaces, minMoved, maxMoved } = res.value;
  if (offFaces > 0) {
    diagnostics.push({
      severity: 'warn',
      message:
        clampedFaces > 0
          ? `${offFaces} face plane(s) moved by other than distance; ${clampedFaces} touch corners clamped at the miter limit of ${OFFSET_MITER_LIMIT} x distance`
          : `${offFaces} face plane(s) moved by other than distance: their corners join more than three face directions (curved region)`,
      detail: {
        faces: offFaces,
        clampedFaces,
        distance: options.distance,
        minMoved,
        maxMoved,
      },
    });
  }
  const counts: RoleCounts = {};
  if (top > 0) counts.top = top;
  if (side > 0) counts.side = side;
  return ok(counts);
}

export function rustAppend(
  store: RustEditMeshStore,
  attribution: Attribution,
  isSelf: boolean,
  operand: RustPeerMesh,
  translate: Tuple3 | undefined,
): Result<RoleCounts, ModelingError> {
  if (isSelf) {
    return err(
      modelingError('model-invalid-argument', 'the operand is another session or snapshot', {}),
    );
  }
  if (operand.poisoned !== undefined) {
    return err(poisonedOperand(operand.poisoned));
  }
  const borrowed = borrowPeerRustMesh(operand);
  if (!borrowed.ok) return borrowed;
  const { toolStore: srcStore, tempStore } = borrowed.value;
  try {
    if (srcStore.faceCount === 0) {
      return err(modelingError('model-op-no-effect', 'the appended mesh has faces', {}));
    }
    for (const name of srcStore.tagNames) store.internTag(name, true);
    const v = srcStore.views();
    for (let f = 0; f < v.faceHighWater; f++) {
      if (((v.fGen[f] ?? 0) & 0x8000_0000) === 0 || (v.fHalf[f] ?? -1) < 0) continue;
      const matName = srcStore.materialNames[v.fMaterial[f] ?? 0];
      if (matName !== undefined && matName.length > 0) store.internMaterial(matName);
      if (attribution.label === 0) {
        const li = v.fLabel[f] ?? 0;
        if (li > 0) {
          const labelName = srcStore.labelNames[li];
          if (labelName !== undefined && labelName.length > 0) store.internLabel(labelName);
          const ri = v.fRole[f] ?? 0;
          if (ri > 0) {
            const roleName = srcStore.roleNames[ri];
            if (roleName !== undefined && roleName.length > 0) store.internRole(roleName);
          }
        }
      }
    }
    if (attribution.label !== 0) {
      internRoles(store, attribution, ['part']);
    }
    const res = store.rustMesh.appendMesh(srcStore.rustMesh, {
      ...(translate === undefined ? {} : { translate }),
      label: attribution.label,
      tag: attribution.tag,
    });
    return res.ok ? ok({ part: res.value }) : err(kernelErrorToModelingError(res.error));
  } finally {
    tempStore?.dispose();
  }
}

export function rustFillHoles(
  store: RustEditMeshStore,
  attribution: Attribution,
  ids: readonly number[],
  material: string | undefined,
  tolerance: number,
  repair: RepairSink,
): Result<RoleCounts, ModelingError> {
  internRoles(store, attribution, ['cap']);
  const res = rustExtFillHolesReport(store.rustMesh, ids, {
    ...(material === undefined ? {} : { material: attribution.material }),
    tolerance,
    label: attribution.label,
    tag: attribution.tag,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  repair({
    op: 'fillHoles',
    changed: res.value.caps,
    sites: res.value.sites.map((s) => ({
      at: [s.at[0], s.at[1], s.at[2]] as Tuple3,
      deviation: s.deviation,
    })),
    largestLoop: res.value.largestLoop,
    nonplanar: res.value.nonplanar,
  });
  return ok({ cap: res.value.caps });
}

export function rustArrayFaces(
  store: RustEditMeshStore,
  ids: readonly number[],
  attribution: Attribution,
  options: ArrayOptions,
  prefix: string,
  tolerance: number,
): Result<RoleCounts, ModelingError> {
  const placed = computeArrayPlacements(options, tolerance);
  if (!placed.ok) return placed;
  const count = placed.value.length / 12;
  const res = rustExtArrayFacesPlacements(store.rustMesh, ids, placed.value, prefix, {
    label: attribution.label,
    tag: attribution.tag,
  });
  if (!res.ok) {
    if (res.error.code === 'kernel-precondition' && res.error.field === 'sharedVertices') {
      const sharedVertices = Number.parseInt(res.error.message, 10);
      return err(
        modelingError(
          'model-precondition',
          'the arrayed faces share no vertex with other faces (onCurve moves the original)',
          { sharedVertices: Number.isFinite(sharedVertices) ? sharedVertices : 1 },
          'select whole parts, or disconnect() the faces first',
        ),
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  internRoles(store, attribution, ['copy']);
  for (let i = 0; i < count; i++) store.internTag(`${prefix}:${i}`, true);
  const counts: RoleCounts = {};
  if (res.value.moved > 0) counts.moved = res.value.moved;
  if (res.value.copy > 0) counts.copy = res.value.copy;
  return ok(counts);
}

export function rustArrayPeer(
  store: RustEditMeshStore,
  attribution: Attribution,
  isSelf: boolean,
  operand: RustPeerMesh,
  options: ArrayOptions,
  prefix: string,
  tolerance: number,
): Result<RoleCounts, ModelingError> {
  if (isSelf) {
    return err(modelingError('model-invalid-argument', 'the operand is another session', {}));
  }
  if (operand.poisoned !== undefined) {
    return err(poisonedOperand(operand.poisoned));
  }
  const placed = computeArrayPlacements(options, tolerance);
  if (!placed.ok) return placed;
  const count = placed.value.length / 12;
  const borrowed = borrowPeerRustMesh(operand);
  if (!borrowed.ok) return borrowed;
  const { toolStore: srcStore, tempStore } = borrowed.value;
  try {
    if (srcStore.faceCount === 0) {
      return err(modelingError('model-op-no-effect', 'the appended mesh has faces', {}));
    }
    if (attribution.label === 0) {
      store.syncNameTablesFrom(srcStore);
    } else {
      for (const name of srcStore.tagNames) store.internTag(name, true);
      for (let i = 1; i < srcStore.materialNames.length; i++) {
        store.internMaterial(srcStore.materialNames[i] ?? '');
      }
      internRoles(store, attribution, ['copy']);
    }
    for (let i = 0; i < count; i++) store.internTag(`${prefix}:${i}`, true);
    const res = rustExtArrayMeshPlacements(
      store.rustMesh,
      srcStore.rustMesh,
      placed.value,
      prefix,
      {
        label: attribution.label,
        tag: attribution.tag,
      },
    );
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    return ok({ copy: res.value.copy });
  } finally {
    tempStore?.dispose();
  }
}

export function rustUvProject(
  store: RustEditMeshStore,
  options: ProjectOptions & { readonly faces?: FaceSelector },
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const ids = resolveRustFaces(store, options.faces);
  if (!ids.ok) return ids;
  const result = rustExtProjectUv(store.rustMesh, ids.value, options, tolerance);
  return result.ok
    ? uvProjectionReport(ids.value.length, result.value, diagnostics)
    : err(kernelErrorToModelingError(result.error));
}

/** Execute a packet-dispatched Rust operator and map its structured response into Model contracts. */
export function applyRustOpPacket(
  store: RustEditMeshStore,
  opId: RustMeshOpId | number,
  payload: Uint8Array,
  diagnostics?: OpDiagnostic[],
  repair?: RepairSink,
): Result<RoleCounts, ModelingError> {
  const exec = rustExecMeshOpPacket(store.rustMesh, opId, payload);
  if (!exec.ok) return err(kernelErrorToModelingError(exec.error));
  const res = exec.value;
  if (!res.ok) {
    const e = res.error;
    return err(
      modelingError(
        e.code as ModelingErrorCode,
        e.expected,
        e.detail ?? {},
        e.hint === null || e.hint === undefined ? undefined : e.hint,
      ),
    );
  }
  if (res.newNames !== undefined) {
    store.registerRustNames(res.newNames);
  }
  if (diagnostics !== undefined) {
    for (const d of res.diagnostics) {
      diagnostics.push(
        d.detail === undefined
          ? { severity: d.severity, message: d.message }
          : { severity: d.severity, message: d.message, detail: d.detail },
      );
    }
  }
  if (repair !== undefined && res.repair !== undefined) {
    repair(res.repair as unknown as RepairReport);
  }
  const counts: RoleCounts = {};
  for (const [role, count] of Object.entries(res.roles)) {
    if (count > 0) counts[role] = count;
  }
  return ok(counts);
}

/** Execute a packet-dispatched Rust operator and return its raw decoded `extra` payload. */
export function execRustOpPacketWithExtra(
  store: RustEditMeshStore,
  opId: RustMeshOpId | number,
  payload: Uint8Array,
  diagnostics?: OpDiagnostic[],
  repair?: RepairSink,
): Result<{ readonly counts: RoleCounts; readonly extra: unknown }, ModelingError> {
  const exec = rustExecMeshOpPacket(store.rustMesh, opId, payload);
  if (!exec.ok) return err(kernelErrorToModelingError(exec.error));
  const res = exec.value;
  if (!res.ok) {
    const e = res.error;
    return err(
      modelingError(
        e.code as ModelingErrorCode,
        e.expected,
        e.detail ?? {},
        e.hint === null || e.hint === undefined ? undefined : e.hint,
      ),
    );
  }
  if (res.newNames !== undefined) store.registerRustNames(res.newNames);
  if (diagnostics !== undefined) {
    for (const d of res.diagnostics) {
      diagnostics.push(
        d.detail === undefined
          ? { severity: d.severity, message: d.message }
          : { severity: d.severity, message: d.message, detail: d.detail },
      );
    }
  }
  if (repair !== undefined && res.repair !== undefined) {
    repair(res.repair as unknown as RepairReport);
  }
  const counts: RoleCounts = {};
  for (const [role, count] of Object.entries(res.roles)) {
    if (count > 0) counts[role] = count;
  }
  return ok({ counts, extra: res.extra });
}

const INVARIANT_LIMIT = 16;
const SLOT_ALIVE = 0x80000000;
const SLOT_GEN_MASK = 0x7fffffff;
const CORNER_CHANNEL_NAMES = Object.keys(CORNER_CHANNEL_DIMENSIONS) as CornerChannelName[];

/** Snapshot live-slot generations directly from an `EditMeshStore`'s zero-copy SoA views. */
export function generationsOfStore(store: EditMeshStore, replaceEpoch = 0): Generations {
  const v = store.views();
  const vertices = new Uint32Array(v.vertexHighWater);
  const faces = new Uint32Array(v.faceHighWater);
  for (let i = 0; i < vertices.length; i++) vertices[i] = (v.vGen[i] as number) & SLOT_GEN_MASK;
  for (let f = 0; f < faces.length; f++) faces[f] = (v.fGen[f] as number) & SLOT_GEN_MASK;
  return { vertices, faces, replaceEpoch };
}

type ViolationReporter = (code: InvariantCode, detail: Record<string, unknown>) => void;

function isStoreVertAlive(v: EditMeshSoaViews, id: number): boolean {
  return id >= 0 && id < v.vertexHighWater && ((v.vGen[id] as number) & SLOT_ALIVE) !== 0;
}

function isStoreFaceAlive(v: EditMeshSoaViews, id: number): boolean {
  return id >= 0 && id < v.faceHighWater && ((v.fGen[id] as number) & SLOT_ALIVE) !== 0;
}

function validateStoreEdges(v: EditMeshSoaViews, halves: number, report: ViolationReporter): void {
  const seenEdges = new Set<number>();
  for (let e = 0; e * 2 < halves; e++) {
    const a = v.hVert[e * 2] as number;
    const b = v.hVert[e * 2 + 1] as number;
    if (a === NONE || b === NONE) {
      if (a !== b || v.hFace[e * 2] !== NONE || v.hFace[e * 2 + 1] !== NONE) {
        report('dead-reference', { edge: e, vertices: [a, b] });
      }
      continue;
    }
    if (a === b || !isStoreVertAlive(v, a) || !isStoreVertAlive(v, b)) {
      report('dead-reference', { edge: e, vertices: [a, b] });
    }
    const key = edgeKey(a, b);
    if (seenEdges.has(key)) report('edge-index', { edge: e, vertices: [a, b] });
    else seenEdges.add(key);
    if (v.hFace[e * 2] === NONE && v.hFace[e * 2 + 1] === NONE) {
      report('dead-reference', { edge: e, faces: 'none' });
    }
  }
}

function validateStoreFaceLoop(
  v: EditMeshSoaViews,
  f: number,
  halves: number,
  report: ViolationReporter,
): number {
  const start = v.fHalf[f] as number;
  if (start < 0 || start >= halves) {
    report('face-loop', { face: f, start });
    return 0;
  }
  let h = start;
  let length = 0;
  const visited = new Set<number>();
  do {
    length++;
    const vert = v.hVert[h] as number;
    if (visited.has(vert)) report('face-loop', { face: f, repeatedVertex: vert });
    visited.add(vert);
    const next = v.hNext[h] as number;
    if (v.hFace[h] !== f || next < 0 || next >= halves || v.hPrev[next] !== h) {
      report('face-loop', { face: f, half: h });
      break;
    }
    if (v.hVert[h ^ 1] !== v.hVert[next]) report('twin', { face: f, half: h });
    if (!isStoreVertAlive(v, vert)) report('dead-reference', { face: f, half: h, vertex: vert });
    h = next;
  } while (h !== start && length <= halves);
  if (length !== v.fLen[f] || length < 3) {
    report('face-loop', { face: f, length, fLen: v.fLen[f] });
  }
  return length;
}

function validateStoreFaces(v: EditMeshSoaViews, halves: number, report: ViolationReporter): void {
  let faceHalves = 0;
  for (let f = 0; f < v.faceHighWater; f++) {
    if (!isStoreFaceAlive(v, f)) continue;
    faceHalves += validateStoreFaceLoop(v, f, halves, report);
  }
  let owned = 0;
  for (let h = 0; h < halves; h++) {
    const f = v.hFace[h] as number;
    if (f === NONE) continue;
    owned++;
    if (!isStoreFaceAlive(v, f)) report('dead-reference', { half: h, face: f });
  }
  if (owned !== faceHalves) report('face-loop', { halvesWithFace: owned, inLoops: faceHalves });
}

function validateStoreGenerations(
  v: EditMeshSoaViews,
  since: Generations | undefined,
  replaceEpoch: number,
  report: ViolationReporter,
): void {
  for (let i = 0; i < v.vertexHighWater; i++) {
    const gen = v.vGen[i] as number;
    if ((gen & SLOT_ALIVE) !== 0 && (gen & SLOT_GEN_MASK) === 0) {
      report('generation', { vertex: i });
    }
  }
  for (let f = 0; f < v.faceHighWater; f++) {
    const gen = v.fGen[f] as number;
    if ((gen & SLOT_ALIVE) !== 0 && (gen & SLOT_GEN_MASK) === 0) {
      report('generation', { face: f });
    }
  }
  if (since === undefined || since.replaceEpoch !== replaceEpoch) return;
  for (let i = 0; i < Math.min(since.vertices.length, v.vertexHighWater); i++) {
    if (((v.vGen[i] as number) & SLOT_GEN_MASK) < (since.vertices[i] as number)) {
      report('generation', { vertex: i });
    }
  }
  for (let f = 0; f < Math.min(since.faces.length, v.faceHighWater); f++) {
    if (((v.fGen[f] as number) & SLOT_GEN_MASK) < (since.faces[f] as number)) {
      report('generation', { face: f });
    }
  }
  if (v.vertexHighWater < since.vertices.length || v.faceHighWater < since.faces.length) {
    report('generation', { highWater: 'decreased' });
  }
}

/** Validate half-edge, storage and generation invariants directly on an `EditMeshStore`. */
export function debugValidateStore(
  store: EditMeshStore,
  since?: Generations,
  replaceEpoch = 0,
): InvariantViolation[] {
  const out: InvariantViolation[] = [];
  const report: ViolationReporter = (code, detail) => {
    if (out.length < INVARIANT_LIMIT) out.push({ code, detail });
  };
  const v = store.views();
  const halves = v.halfHighWater;
  validateStoreEdges(v, halves, report);
  validateStoreFaces(v, halves, report);
  for (const name of CORNER_CHANNEL_NAMES) {
    const ch = store.channelViews(name);
    if (ch === undefined) continue;
    const dim = CORNER_CHANNEL_DIMENSIONS[name];
    if (ch.dim !== dim || ch.set.length < halves || ch.values.length < halves * dim) {
      report('corner-storage', { channel: name, set: ch.set.length, halves });
    }
  }
  if (v.fTags.length < v.faceHighWater * v.tagWords) {
    report('corner-storage', { tags: v.fTags.length, faces: v.faceHighWater });
  }
  validateStoreGenerations(v, since, replaceEpoch, report);
  return out;
}
