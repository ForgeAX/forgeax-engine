import type { MeshAsset } from '@forgeax/engine-types';
import { kernelMat4Multiply } from '../../core-index.js';
import { resolveDirectionalDirection, writeKernelPoseMatrixAt } from '../scene-helpers.js';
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

function readWorldFog(c: FeatureBridgeEcsComponents, w: unknown) {
  let out:
    | {
        readonly color: readonly [number, number, number];
        readonly density: number;
        readonly heightFalloff: number;
        readonly maxOpacity: number;
      }
    | undefined;
  const q = (w as QueryableWorldLike).query({ read: [c.Fog] });
  if (q.ok && q.value) {
    q.value.forEach((row) => {
      if (out) return;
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
  let directional:
    | {
        readonly direction: readonly [number, number, number];
        readonly color: readonly [number, number, number];
        readonly intensity: number;
        readonly lightingChannels: number;
      }
    | undefined;
  const dq = world.query({
    read: [c.DirectionalLight],
    optional: [c.Transform, c.GlobalTransform],
  });
  if (dq.ok && dq.value) {
    const dirMat = new Float32Array(16);
    dq.value.forEach((row) => {
      if (directional) return;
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
      const s = row.get<{
        readonly color: ArrayLike<number>;
        readonly intensity: number;
        readonly rotation?: ArrayLike<number>;
        readonly equirect?: unknown;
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
        hasEquirect: Number(s.equirect) > 0,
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
