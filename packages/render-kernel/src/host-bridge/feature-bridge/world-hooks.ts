import type { MeshAsset } from '@forgeax/engine-types';
import { kernelMat4Multiply } from '../../core-index.js';
import { readEnvironmentHandle, resolveEnvironmentHandle } from '../environment-handle.js';
import {
  isIdentityMat4At,
  resolveDirectionalDirection,
  writeKernelPoseMatrixAt,
} from '../scene-helpers.js';
import type { FeatureBridgeWorldHooks, RawSceneDepthDraw, RawWorldSdfRow } from './adapter.js';

interface QueryRowsLike {
  forEach(
    fn: (row: {
      readonly entity: unknown;
      get<T = Record<string, unknown>>(comp: unknown): T;
    }) => void,
  ): void;
}

interface QueryableWorldLike {
  readonly assets?:
    | { readonly read?: (h: number) => { readonly ok: boolean; readonly value?: unknown } }
    | undefined;
  query(spec: { readonly read: readonly unknown[]; readonly optional?: readonly unknown[] }): {
    readonly ok: boolean;
    readonly value?: QueryRowsLike;
  };
}

export interface FeatureBridgeWorldRead {
  getFieldValue(entity: unknown, component: unknown, fieldName: string): number | undefined;
  getArrayLength(entity: unknown, component: unknown, fieldName: string): number | undefined;
  getArrayElement(
    entity: unknown,
    component: unknown,
    fieldName: string,
    index: number,
  ): number | undefined;
  copyArray(
    entity: unknown,
    component: unknown,
    fieldName: string,
    target: Float32Array,
  ): number | undefined;
}

export interface FeatureBridgeEcsComponents {
  readonly PostProcessParams: unknown;
  readonly Fog: unknown;
  readonly DirectionalLight: unknown;
  readonly Skylight: unknown;
  readonly MeshFilter: unknown;
  readonly MeshRenderer: unknown;
  readonly Transform: unknown;
  readonly GlobalTransform: unknown;
  readonly Visibility: unknown;
  readonly Instances: unknown;
  readonly hiddenVisibilityValue: unknown;
  readonly getWorldRead?: ((world: unknown) => FeatureBridgeWorldRead | undefined) | undefined;
  readonly meshPositionWindow: (mesh: MeshAsset) =>
    | {
        readonly data: ArrayLike<number>;
        readonly offset: number;
        readonly stride: number;
        readonly count: number;
      }
    | undefined;
}

function expandEntityPoses(
  worldMat: Float32Array,
  inst: { readonly transforms?: Float32Array } | undefined,
): readonly Float32Array[] {
  if (!inst?.transforms) return [worldMat];
  const len = inst.transforms.length;
  if (len < 16 || len % 16 !== 0) return [];
  const out: Float32Array[] = [];
  for (let i = 0; i < len / 16; i += 1) {
    out.push(
      kernelMat4Multiply(
        worldMat,
        inst.transforms.subarray(i * 16, (i + 1) * 16),
        new Float32Array(16),
      ),
    );
  }
  return out;
}

function readWorldPostProcessParams(
  c: FeatureBridgeEcsComponents,
  w: unknown,
  identity: string,
): Uint8Array | undefined {
  let wp: Uint8Array | undefined;
  const q = (w as QueryableWorldLike).query({ read: [c.PostProcessParams] });
  if (q.ok && q.value) {
    q.value.forEach((r) => {
      if (wp) return;
      const pp = r.get<{ readonly shader: string; readonly data: Uint8Array }>(c.PostProcessParams);
      if (pp.shader === identity && pp.data.byteLength > 0) wp = pp.data;
    });
  }
  return wp;
}

function arrEl(
  read: FeatureBridgeWorldRead,
  entity: unknown,
  comp: unknown,
  field: string,
  index: number,
  fallback: number,
): number {
  return read.getArrayElement(entity, comp, field, index) ?? fallback;
}

function writePoseMatrixNarrow(
  read: FeatureBridgeWorldRead,
  c: FeatureBridgeEcsComponents,
  entity: unknown,
  out: Float32Array,
): boolean {
  const hasTr = read.getArrayLength(entity, c.Transform, 'pos') !== undefined;
  if (hasTr) {
    const tr = c.Transform;
    const x = arrEl(read, entity, tr, 'quat', 0, 0);
    const y = arrEl(read, entity, tr, 'quat', 1, 0);
    const z = arrEl(read, entity, tr, 'quat', 2, 0);
    const w = arrEl(read, entity, tr, 'quat', 3, 1);
    const sx = arrEl(read, entity, tr, 'scale', 0, 1);
    const sy = arrEl(read, entity, tr, 'scale', 1, 1);
    const sz = arrEl(read, entity, tr, 'scale', 2, 1);
    const [x2, y2, z2] = [x + x, y + y, z + z];
    const [xx, xy, xz] = [x * x2, x * y2, x * z2];
    const [yy, yz, zz] = [y * y2, y * z2, z * z2];
    const [wx, wy, wz] = [w * x2, w * y2, w * z2];
    out[0] = (1 - (yy + zz)) * sx;
    out[1] = (xy + wz) * sx;
    out[2] = (xz - wy) * sx;
    out[3] = 0;
    out[4] = (xy - wz) * sy;
    out[5] = (1 - (xx + zz)) * sy;
    out[6] = (yz + wx) * sy;
    out[7] = 0;
    out[8] = (xz + wy) * sz;
    out[9] = (yz - wx) * sz;
    out[10] = (1 - (xx + yy)) * sz;
    out[11] = 0;
    out[12] = arrEl(read, entity, tr, 'pos', 0, 0);
    out[13] = arrEl(read, entity, tr, 'pos', 1, 0);
    out[14] = arrEl(read, entity, tr, 'pos', 2, 0);
    out[15] = 1;
    if (!isIdentityMat4At(out, 0)) return true;
  }
  if (read.copyArray(entity, c.GlobalTransform, 'world', out) === 16) return true;
  return hasTr;
}

function readWorldFog(c: FeatureBridgeEcsComponents, w: unknown) {
  let out:
    | {
        readonly color: readonly [number, number, number];
        readonly density: number;
        readonly heightFalloff: number;
        readonly maxOpacity: number;
      }
    | undefined;
  const read = c.getWorldRead?.(w);
  const q = (w as QueryableWorldLike).query({ read: [c.Fog] });
  if (q.ok && q.value) {
    q.value.forEach((row) => {
      if (out) return;
      if (read !== undefined) {
        out = {
          color: [
            Number(read.getArrayElement(row.entity, c.Fog, 'color', 0)),
            Number(read.getArrayElement(row.entity, c.Fog, 'color', 1)),
            Number(read.getArrayElement(row.entity, c.Fog, 'color', 2)),
          ],
          density: read.getFieldValue(row.entity, c.Fog, 'density') ?? 0,
          heightFalloff: read.getFieldValue(row.entity, c.Fog, 'heightFalloff') ?? 0,
          maxOpacity: read.getFieldValue(row.entity, c.Fog, 'maxOpacity') ?? 0,
        };
        return;
      }
      const f = row.get<{
        readonly color: ArrayLike<number>;
        readonly density: number;
        readonly heightFalloff: number;
        readonly maxOpacity: number;
      }>(c.Fog);
      out = {
        color: [Number(f.color[0]), Number(f.color[1]), Number(f.color[2])],
        density: f.density,
        heightFalloff: f.heightFalloff,
        maxOpacity: f.maxOpacity,
      };
    });
  }
  return out;
}

function readWorldLighting(c: FeatureBridgeEcsComponents, w: unknown) {
  const world = w as QueryableWorldLike;
  const read = c.getWorldRead?.(w);
  let directional:
    | {
        readonly direction: readonly [number, number, number];
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly lightingChannels: number;
      }
    | undefined;
  const dq =
    read !== undefined
      ? world.query({ read: [c.DirectionalLight] })
      : world.query({
          read: [c.DirectionalLight],
          optional: [c.Transform, c.GlobalTransform],
        });
  if (dq.ok && dq.value) {
    let dirMat: Float32Array | undefined;
    dq.value.forEach((row) => {
      if (directional) return;
      if (read !== undefined) {
        let worldMat: Float32Array | undefined;
        const hasDir =
          read.getArrayLength(row.entity, c.DirectionalLight, 'direction') !== undefined;
        const dx = hasDir
          ? (read.getArrayElement(row.entity, c.DirectionalLight, 'direction', 0) ?? 0)
          : 0;
        const dy = hasDir
          ? (read.getArrayElement(row.entity, c.DirectionalLight, 'direction', 1) ?? 0)
          : 0;
        const dz = hasDir
          ? (read.getArrayElement(row.entity, c.DirectionalLight, 'direction', 2) ?? 0)
          : 0;
        const dl = Math.hypot(dx, dy, dz);
        let direction: readonly [number, number, number];
        if (dl > 1e-6) {
          direction = [dx / dl, dy / dl, dz / dl];
        } else {
          dirMat ??= new Float32Array(16);
          if (writePoseMatrixNarrow(read, c, row.entity, dirMat)) worldMat = dirMat;
          direction = resolveDirectionalDirection(undefined, worldMat);
        }
        directional = {
          direction,
          color: [
            Number(read.getArrayElement(row.entity, c.DirectionalLight, 'color', 0)),
            Number(read.getArrayElement(row.entity, c.DirectionalLight, 'color', 1)),
            Number(read.getArrayElement(row.entity, c.DirectionalLight, 'color', 2)),
          ],
          intensity: read.getFieldValue(row.entity, c.DirectionalLight, 'intensity') ?? 0,
          lightingChannels: 0xffff_ffff,
        };
        return;
      }
      const d = row.get<{
        readonly direction: ArrayLike<number>;
        readonly color: ArrayLike<number>;
        readonly intensity: number;
      }>(c.DirectionalLight);
      const gt = row.get(c.GlobalTransform) as
        | { readonly world?: Float32Array | ArrayLike<number> }
        | undefined;
      const tr = row.get(c.Transform) as
        | Readonly<Record<'pos' | 'quat' | 'scale', ArrayLike<number>>>
        | undefined;
      let worldMat: Float32Array | undefined;
      if (gt !== undefined || tr !== undefined) {
        dirMat ??= new Float32Array(16);
        writeKernelPoseMatrixAt(gt, tr, dirMat, 0);
        worldMat = dirMat;
      }
      directional = {
        direction: resolveDirectionalDirection(d.direction, worldMat),
        color: [Number(d.color[0]), Number(d.color[1]), Number(d.color[2])],
        intensity: d.intensity,
        lightingChannels: 0xffff_ffff,
      };
    });
  }
  let skylight:
    | {
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly rotation: readonly [number, number, number, number];
        readonly hasEquirect: boolean;
      }
    | undefined;
  const sq = world.query({ read: [c.Skylight] });
  if (sq.ok && sq.value) {
    sq.value.forEach((row) => {
      if (skylight) return;
      if (read !== undefined) {
        const hasRot = read.getArrayLength(row.entity, c.Skylight, 'rotation') !== undefined;
        const rx = hasRot
          ? Number(read.getArrayElement(row.entity, c.Skylight, 'rotation', 0) ?? 0)
          : 0;
        const ry = hasRot
          ? Number(read.getArrayElement(row.entity, c.Skylight, 'rotation', 1) ?? 0)
          : 0;
        const rz = hasRot
          ? Number(read.getArrayElement(row.entity, c.Skylight, 'rotation', 2) ?? 0)
          : 0;
        const rw = hasRot
          ? Number(read.getArrayElement(row.entity, c.Skylight, 'rotation', 3) ?? 1)
          : 1;
        const rl = Math.hypot(rx, ry, rz, rw) || 1;
        skylight = {
          color: [
            Number(read.getArrayElement(row.entity, c.Skylight, 'color', 0)),
            Number(read.getArrayElement(row.entity, c.Skylight, 'color', 1)),
            Number(read.getArrayElement(row.entity, c.Skylight, 'color', 2)),
          ],
          intensity: read.getFieldValue(row.entity, c.Skylight, 'intensity') ?? 0,
          rotation: [rx / rl, ry / rl, rz / rl, rw / rl],
          hasEquirect: readEnvironmentHandle(read, row.entity, c.Skylight) > 0,
        };
        return;
      }
      const s = row.get<{
        readonly color: ArrayLike<number>;
        readonly intensity: number;
        readonly rotation?: ArrayLike<number>;
        readonly equirect?: unknown;
        readonly generatedEquirect?: unknown;
      }>(c.Skylight);
      const [rx, ry, rz, rw] = [
        Number(s.rotation?.[0] ?? 0),
        Number(s.rotation?.[1] ?? 0),
        Number(s.rotation?.[2] ?? 0),
        Number(s.rotation?.[3] ?? 1),
      ];
      const rl = Math.hypot(rx, ry, rz, rw) || 1;
      skylight = {
        color: [Number(s.color[0]), Number(s.color[1]), Number(s.color[2])],
        intensity: s.intensity,
        rotation: [rx / rl, ry / rl, rz / rl, rw / rl],
        hasEquirect: resolveEnvironmentHandle(s.equirect, s.generatedEquirect) > 0,
      };
    });
  }
  return directional || skylight ? { directional, skylight } : undefined;
}

function collectSceneDepthDraws(
  c: FeatureBridgeEcsComponents,
  w: unknown,
  cullMask: number | undefined,
): readonly RawSceneDepthDraw[] {
  const world = w as QueryableWorldLike;
  const mask = cullMask ?? 0xffff_ffff;
  const q = world.query({
    read: [c.MeshFilter, c.MeshRenderer, c.Transform],
    optional: [c.GlobalTransform, c.Visibility, c.Instances],
  });
  if (!q.ok || !q.value) return [];
  const draws: RawSceneDepthDraw[] = [];
  q.value.forEach((row) => {
    const vis = row.get<{ readonly state?: unknown } | undefined>(c.Visibility);
    const mr = row.get<{ readonly renderLayers: number }>(c.MeshRenderer);
    const mf = row.get<{ readonly assetHandle: number }>(c.MeshFilter);
    if (
      (vis && vis.state === c.hiddenVisibilityValue) ||
      (mr.renderLayers & mask) === 0 ||
      mf.assetHandle === 0
    )
      return;
    const ar = world.assets?.read?.(mf.assetHandle);
    const mesh = ar?.ok ? (ar.value as MeshAsset | undefined) : undefined;
    if (!mesh || mesh.kind !== 'mesh') return;
    const posWin = c.meshPositionWindow(mesh);
    if (!posWin || posWin.count < 3) return;
    const positions = new Float32Array(posWin.count * 3);
    for (let i = 0; i < posWin.count; i += 1) {
      const base = posWin.offset + i * posWin.stride;
      positions[i * 3] = Number(posWin.data[base] ?? 0);
      positions[i * 3 + 1] = Number(posWin.data[base + 1] ?? 0);
      positions[i * 3 + 2] = Number(posWin.data[base + 2] ?? 0);
    }
    const worldMat = new Float32Array(16);
    writeKernelPoseMatrixAt(
      row.get(c.GlobalTransform) as never,
      row.get(c.Transform) as never,
      worldMat,
      0,
    );
    for (const modelMatrix of expandEntityPoses(worldMat, row.get(c.Instances))) {
      draws.push({
        meshKey: `${mf.assetHandle}:${positions.byteLength}:${mesh.indices?.byteLength ?? 0}`,
        positions,
        indices: mesh.indices,
        isUint32: mesh.indices instanceof Uint32Array,
        vertexCount: posWin.count,
        indexCount: mesh.indices?.length ?? 0,
        modelMatrix,
      });
    }
  });
  return draws;
}

function extractSceneSdfRows(c: FeatureBridgeEcsComponents, w: unknown): readonly RawWorldSdfRow[] {
  const world = w as QueryableWorldLike;
  const q = world.query({
    read: [c.MeshFilter, c.MeshRenderer, c.Transform],
    optional: [c.GlobalTransform, c.Visibility, c.Instances],
  });
  if (!q.ok || !q.value) return [];
  const rows: RawWorldSdfRow[] = [];
  q.value.forEach((row) => {
    const vis = row.get<{ readonly state?: unknown } | undefined>(c.Visibility);
    const mf = row.get<{ readonly assetHandle: number }>(c.MeshFilter);
    if ((vis && vis.state === c.hiddenVisibilityValue) || mf.assetHandle === 0) return;
    const ar = world.assets?.read?.(mf.assetHandle);
    const mesh = ar?.ok ? (ar.value as MeshAsset | undefined) : undefined;
    if (!mesh || mesh.kind !== 'mesh' || !mesh.distanceField) return;
    const worldMat = new Float32Array(16);
    writeKernelPoseMatrixAt(
      row.get(c.GlobalTransform) as never,
      row.get(c.Transform) as never,
      worldMat,
      0,
    );
    rows.push({
      entityKey: Number(row.entity),
      mesh,
      transforms: expandEntityPoses(worldMat, row.get(c.Instances)),
    });
  });
  return rows;
}

export function createKernelFeatureBridgeWorldHooks(
  c: FeatureBridgeEcsComponents,
): FeatureBridgeWorldHooks {
  return {
    readWorldParams: (w: unknown, id: string) => readWorldPostProcessParams(c, w, id),
    readWorldFog: (w: unknown) => readWorldFog(c, w),
    readWorldLighting: (w: unknown) => readWorldLighting(c, w),
    collectSceneDepthDraws: (w: unknown, mask: number | undefined) =>
      collectSceneDepthDraws(c, w, mask),
    extractSceneSdfRows: (w: unknown) => extractSceneSdfRows(c, w),
  };
}
