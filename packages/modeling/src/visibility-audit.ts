import { ok, type Result } from '@forgeax/engine-types';
import { TriangleBvh } from './compute/bvh';
import { cos, sin } from './dmath';
import { invalidArgument as fail, type ModelingError } from './errors';
import { occlusionFaces } from './face-triangles';
import { dot, faceCentroid, faceNewell, length, normalize, sub, type Tuple3 } from './geom';
import { type EditMesh, PART_ROLES, type PartRole, partRole } from './mesh';
import { vertexComponents } from './mesh-topology';

export interface VisibilityOptions {
  /** Viewpoints on a Fibonacci sphere around the bounding box (default 96). */
  readonly views?: number;
  /** Roles that block sight (default form and detail: a tool is never part of the asset). */
  readonly occluders?: readonly PartRole[];
  /** Sample points per face: the centroid, or the centroid and three points toward its corners (default 1). */
  readonly samples?: 1 | 4;
  /** Exposure under which a part counts as hidden (default 0.02). */
  readonly minVisible?: number;
}

export const VISIBILITY_FINDINGS = ['detail-seen', 'tool-seen', 'form-hidden'] as const;
export type VisibilityFindingCode = (typeof VISIBILITY_FINDINGS)[number];

export interface PartVisibility {
  readonly part: number;
  readonly role: PartRole;
  readonly faces: number;
  readonly area: number;
  /** Area-weighted share of the viewpoints facing a face that see it (0 hidden, 1 fully exposed). */
  readonly visible: number;
  /** Viewpoints that see any face of the part. */
  readonly views: number;
  readonly tags: readonly string[];
}

export interface VisibilityFinding {
  readonly code: VisibilityFindingCode;
  readonly part: number;
  readonly role: PartRole;
  readonly visible: number;
  readonly faces: readonly number[];
  readonly hint: string;
}

export interface VisibilityAudit {
  readonly views: number;
  readonly parts: readonly PartVisibility[];
  readonly findings: readonly VisibilityFinding[];
  readonly byRole: Readonly<Record<PartRole, { parts: number; area: number; visibleArea: number }>>;
}

export const DEFAULT_VIEWS = 96;
export const MAX_VIEWS = 4096;
const MAX_FACES = 32;
/** A viewpoint counts as facing a face when it is this far (cosine) above the face plane. */
export const FACING = 0.15;
const RANGE = 2;

export function visibilityScene(mesh: EditMesh, blocking: readonly PartRole[], views: number) {
  const { positions, indices, triangleFace, lo, hi } = occlusionFaces(mesh, mesh.faces(), blocking);
  const diagonal = Math.max(1e-9, length(sub(hi, lo)));
  const center: Tuple3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const bvh = indices.length === 0 ? undefined : new TriangleBvh(positions, indices);

  const golden = Math.PI * (3 - Math.sqrt(5));
  const eyes = Array.from({ length: views }, (_, i): Tuple3 => {
    const y = 1 - (2 * (i + 0.5)) / views;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    return [
      center[0] + cos(golden * i) * r * RANGE * diagonal,
      center[1] + y * RANGE * diagonal,
      center[2] + sin(golden * i) * r * RANGE * diagonal,
    ];
  });
  const direction: Tuple3 = [0, 0, 0];
  const scratch = { inverse: [0, 0, 0], stack: [] as number[] };
  let excluded = -1,
    otherExcluded = -1;
  const accept = (triangle: number) => {
    const source = triangleFace[triangle];
    return source !== excluded && source !== otherExcluded;
  };

  /** Accumulate viewpoints for this sample. The scene owns the synchronous ray traversal scratch. */
  return (
    point: Tuple3,
    face: number,
    normal: Tuple3,
    exposure: { facing: number; seen: number },
    seenViews?: Uint8Array,
    otherFace = -1,
    otherNormal?: Tuple3,
  ) => {
    excluded = face;
    otherExcluded = otherFace;
    for (let v = 0; v < eyes.length; v++) {
      const eye = eyes[v] as Tuple3;
      direction[0] = eye[0] - point[0];
      direction[1] = eye[1] - point[1];
      direction[2] = eye[2] - point[2];
      const distance = length(direction);
      if (distance > 0) {
        direction[0] /= distance;
        direction[1] /= distance;
        direction[2] /= distance;
      } else direction.fill(0);
      if (dot(direction, normal) < FACING && (!otherNormal || dot(direction, otherNormal) < FACING))
        continue;
      exposure.facing++;
      if (bvh?.raycast(point, direction, distance, true, accept, undefined, scratch) !== undefined)
        continue;
      exposure.seen++;
      if (seenViews) seenViews[v] = 1;
    }
  };
}

function samplePoints(mesh: EditMesh, f: number, count: 1 | 4): Tuple3[] {
  const c = faceCentroid(mesh, f);
  if (count === 1) return [c];
  const points = [c];
  const n = mesh.fLen[f] as number;
  let half = mesh.fHalf[f] as number;
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === Math.floor(n / 3) || i === Math.floor((2 * n) / 3)) {
      const at = 3 * (mesh.hVert[half] as number);
      points.push([
        (c[0] + (mesh.pos[at] as number)) / 2,
        (c[1] + (mesh.pos[at + 1] as number)) / 2,
        (c[2] + (mesh.pos[at + 2] as number)) / 2,
      ]);
    }
    half = mesh.hNext[half] as number;
  }
  return points;
}

/**
 * Measure, from a sphere of viewpoints, how much of each part (vertex-connected component)
 * can be seen, and report parts whose role disagrees with it. Reads the mesh only.
 */
export function auditVisibility(
  mesh: EditMesh,
  faces: readonly number[],
  options: VisibilityOptions,
): Result<VisibilityAudit, ModelingError> {
  const views = options.views ?? DEFAULT_VIEWS;
  if (!Number.isInteger(views) || views < 6 || views > MAX_VIEWS)
    return fail(`views is an integer in [6, ${MAX_VIEWS}]`, { code: 'views', views });
  const samples = options.samples ?? 1;
  if (samples !== 1 && samples !== 4)
    return fail('samples is 1 or 4', { code: 'samples', samples });
  const minVisible = options.minVisible ?? 0.02;
  if (!(minVisible >= 0 && minVisible <= 1))
    return fail('minVisible is in [0, 1]', { code: 'minVisible', minVisible });
  const blocking = options.occluders ?? ['form', 'detail'];
  const unknown = blocking.filter((r) => !PART_ROLES.includes(r));
  if (unknown.length > 0)
    return fail("occluders are 'form', 'detail' or 'tool'", {
      code: 'occluders',
      unknown,
    });

  const byRole = {
    form: { parts: 0, area: 0, visibleArea: 0 },
    detail: { parts: 0, area: 0, visibleArea: 0 },
    tool: { parts: 0, area: 0, visibleArea: 0 },
  };
  if (faces.length === 0) return ok({ views, parts: [], findings: [], byRole });
  const parts: PartVisibility[] = [];
  const findings: VisibilityFinding[] = [];
  const sample = visibilityScene(mesh, blocking, views);
  const byPartRole: Record<PartRole, number[]> = { form: [], detail: [], tool: [] };
  for (const f of faces) byPartRole[partRole(mesh, f)].push(f);
  const components = PART_ROLES.flatMap((role) => vertexComponents(mesh, byPartRole[role])).sort(
    (a, b) => (a[0] as number) - (b[0] as number),
  );
  components.forEach((component, part) => {
    const role = partRole(mesh, component[0] as number);
    let area = 0;
    let exposed = 0;
    const seen = new Uint8Array(views);
    const tags = new Set<string>();
    for (const f of component) {
      for (let t = 0; t < mesh.tagNames.length; t++)
        if (mesh.hasTag(f, t)) tags.add(mesh.tagNames[t] as string);
      const newell = faceNewell(mesh, f);
      const a = length(newell) / 2;
      const n = normalize(newell);
      const points = samplePoints(mesh, f, samples);
      const exposure = { facing: 0, seen: 0 };
      for (const p of points) sample(p, f, n, exposure, seen);
      area += a;
      if (exposure.facing > 0) exposed += (a * exposure.seen) / exposure.facing;
    }
    const visible = area === 0 ? 0 : exposed / area;
    const seenViews = seen.reduce((s, x) => s + x, 0);
    parts.push({
      part,
      role,
      faces: component.length,
      area,
      visible,
      views: seenViews,
      tags: [...tags].sort(),
    });
    byRole[role].parts++;
    byRole[role].area += area;
    byRole[role].visibleArea += exposed;
    const finding = (code: VisibilityFindingCode, hint: string, list: readonly number[]) =>
      findings.push({ code, part, role, visible, faces: list.slice(0, MAX_FACES), hint });
    if (role === 'form' && visible < minVisible)
      finding(
        'form-hidden',
        'interior form part: the low keeps and unwraps it; mark it detail or delete it',
        component,
      );
    if (role === 'detail' && visible >= minVisible)
      finding(
        'detail-seen',
        'the low drops this part: the silhouette changes unless the bake covers it',
        component,
      );
    if (role === 'tool' && visible >= minVisible)
      finding(
        'tool-seen',
        'a cutter left in the session shows from outside: delete it or mark it detail',
        component,
      );
  });
  return ok({ views, parts, findings, byRole });
}
