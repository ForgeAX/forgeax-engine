import { withBuildGpuDevice } from '@forgeax/engine/devkit/plugin-build';
import {
  type BakeOptions,
  type BakeSlot,
  bakeMaps,
  type Model,
  packTextureWithGpuMips,
} from '@forgeax/engine/modeling';
import type { MeshAsset, TextureAsset } from '@forgeax/engine/types';
import { bellFinish, bellModel, bellWeather } from './accumulator-model.ts';
import { dockRibModel } from './dock-rib-model.ts';
import { fanCastingModel, fanFinish, fanWeather } from './fan-casting-model.ts';
import { liftFinish, liftPumpModel, liftWeather } from './lift-pump-model.ts';
import { finish, pumpModel, smooth } from './pump-model.ts';
import { catcherFinish, catcherModel, catchmentWeather } from './rain-catcher-model.ts';
import { driveFinish, recorderDriveModel } from './recorder-drive-model.ts';
import { sheaveModel } from './sheave-model.ts';
import { sorterFinish, sorterModel, sorterPatina } from './sorter-shell-model.ts';
import { valveFinish, valveModel, valvePatina } from './valve-model.ts';

export type BakedTextureSet = {
  baseColor: TextureAsset;
  normal: TextureAsset;
  ormh: TextureAsset;
};

export type BakeResult = {
  readonly low: MeshAsset;
  readonly textures: BakedTextureSet;
  readonly receipt: {
    readonly resolution: number;
    readonly lowTriangles: number;
    readonly highTriangles: number;
    readonly modelMs: number;
    readonly bakeMs: number;
    readonly finishMs: number;
    readonly deviceAvailable: boolean;
    readonly report: unknown;
    readonly issues: readonly unknown[];
    readonly pass: boolean;
    readonly provenance: unknown;
  };
};

type BakeRecipe = (resolution: number) => { readonly base: Model; readonly detail: Model };
type BakeBounds = {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
};
type BakeWeatherFn = (
  maps: Readonly<Record<string, TextureAsset>>,
  bounds: BakeBounds,
) => void;

function dropTopMip(map: TextureAsset): TextureAsset {
  if (map.shape.viewDimension !== '2d') return map;
  const { width, height } = map.shape.extent;
  const levelCount =
    map.mips && 'levelCount' in map.mips && typeof map.mips.levelCount === 'number'
      ? map.mips.levelCount - 1
      : 1;
  return {
    ...map,
    data: map.data.slice(width * height * 4),
    shape: {
      viewDimension: '2d',
      extent: { width: width / 2, height: height / 2 },
    },
    mips: map.mips && 'levelCount' in map.mips ? { ...map.mips, levelCount } : map.mips,
  };
}

function applyPatina(maps: Readonly<Record<string, TextureAsset>>, bounds: BakeBounds): void {
  const color = maps.baseColor!.data;
  const orm = maps.ormh!.data;
  const coords = maps.position!.data;
  const cavity = maps.cavity!.data;
  const wear = maps.edgeWear!.data;
  // The position map encodes each axis across the complete bake bounds in
  // eight bits. It is suitable for broad deposits. Fine grain is per texel.
  const scale = bounds.max.map((max, i) => (max - bounds.min[i]!) / 255) as [
    number,
    number,
    number,
  ];
  for (let i = 0; i < color.length; i += 4) {
    const x = bounds.min[0] + coords[i]! * scale[0];
    const y = bounds.min[1] + coords[i + 1]! * scale[1];
    const z = bounds.min[2] + coords[i + 2]! * scale[2];
    const noise = Math.imul((i >>> 2) ^ 0x2f1bd817, 0x85ebca6b);
    const sand = ((noise ^ (noise >>> 13)) >>> 0) / 4294967296;
    const streak =
      0.51 +
      0.23 * Math.sin(x * 0.83 + z * 0.64 + y * 0.047) +
      0.21 * Math.sin(x * 0.57 - z * 0.61 + y * 0.017);
    const pore = cavity[i]! / 255;
    const edge = wear[i]! / 255;
    const tarnish = pore * 0.27 + Math.max(0, streak - 0.56) * 0.22;
    const abrasion = Math.max(0, edge - 0.61) * (0.26 + 0.37 * sand);
    for (let c = 0; c < 3; c++) {
      const value = color[i + c]! * (1 - tarnish) * (0.992 + 0.016 * sand);
      color[i + c] = Math.min(255, value + (178 - value) * abrasion);
    }
    orm[i + 1] = Math.min(255, orm[i + 1]! + tarnish * 37 + (sand - 0.5) * 3);
  }
}

export async function bakeLiftPump(resolution: number): Promise<BakeResult> {
  const result = await bakeArchitecture(
    resolution,
    liftPumpModel,
    liftFinish,
    { offset: 0.073, maxRay: 0.212 },
    liftWeather,
    0.11,
  );
  for (const key of ['baseColor', 'ormh'] as const) {
    // Slow color and material changes occupy 128 px. Preserve the resolving
    // power of the 512 px normal atlas for the cast shoulder and clamp seats.
    let map = result.textures[key];
    while (map.shape.extent.width > 128) map = dropTopMip(map);
    result.textures[key] = map;
  }
  return result;
}

export const bakePumpHouse = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(resolution, pumpModel);
export const bakeDockRibs = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(resolution, dockRibModel, finish, { offset: 0.02, maxRay: 0.308 });
export const bakeSheave = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(resolution, sheaveModel, finish, { offset: 0.04, maxRay: 0.105 }, applyPatina, 0.09);

export async function bakeFanCasting(resolution: number): Promise<BakeResult> {
  const result = await bakeArchitecture(
    resolution,
    fanCastingModel,
    fanFinish,
    { offset: 0.068, maxRay: 0.22 },
    fanWeather,
    0.14,
  );
  // The first lower GPU mip already incorporates normal variance into roughness.
  result.textures.ormh = dropTopMip(result.textures.ormh);
  return result;
}

export const bakeRecorderDrive = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(
    resolution,
    recorderDriveModel,
    driveFinish,
    { offset: 0.019, maxRay: 0.083 },
    applyPatina,
    0.062,
  );
export const bakeBell = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(resolution, bellModel, bellFinish, { offset: 0.084, maxRay: 0.21 }, bellWeather, 0.16);
export const bakeCatcher = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(
    resolution,
    catcherModel,
    catcherFinish,
    { offset: 0.061, maxRay: 0.157 },
    catchmentWeather,
    0.12,
  );
export const bakeSorter = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(
    resolution,
    sorterModel,
    sorterFinish,
    { offset: 0.036, maxRay: 0.094 },
    sorterPatina,
    0.085,
  );
export const bakeValve = (resolution: number): Promise<BakeResult> =>
  bakeArchitecture(
    resolution,
    valveModel,
    valveFinish,
    { offset: 0.0025, maxRay: 0.016 },
    valvePatina,
    0.028,
  );

async function bakeArchitecture(
  resolution: number,
  recipe: BakeRecipe,
  slots: Readonly<Record<string, BakeSlot>> = finish,
  cage: { readonly offset: number; readonly maxRay: number } = { offset: 0.078, maxRay: 0.308 },
  weather: BakeWeatherFn = applyPatina,
  aoDistance = 0.16,
): Promise<BakeResult> {
  const start = performance.now();
  const { base, detail } = recipe(resolution);
  const low = base.toMesh({ normals: smooth }).unwrap().mesh;
  const high = detail.toMesh({ normals: smooth }).unwrap().mesh;
  const modelMs = performance.now() - start;
  const opts: BakeOptions = {
    base,
    detail,
    resolution,
    maps: ['normal', 'ormh', 'baseColor', 'position', 'edgeWear', 'cavity'],
    normals: smooth,
    detailNormals: smooth,
    backend: 'rust',
    tags: { groupPrefix: 'bake:' },
    slots,
    cage,
    direction: 'averaged',
    protectMip: 0,
    ao: { rays: 12, distance: aoDistance, denoise: 2 },
    mips: false,
    filter: 'bspline',
  };
  const baked = bakeMaps(opts).unwrap();
  const bakeMs = performance.now() - start - modelMs;
  const bakeErrors = baked.issues.filter((issue) => issue.severity === 'error');
  if (bakeErrors.length > 0) {
    throw Error(`Architectural bake checks: ${JSON.stringify(bakeErrors)}`);
  }
  if (!baked.provenance.positionBounds) throw Error('Architectural bake missing position bounds');
  weather(baked.textures, baked.provenance.positionBounds);
  const { textures, deviceAvailable } = await withBuildGpuDevice(async (device) => {
    const normal = (
      await packTextureWithGpuMips(baked.textures.normal!, { layout: 'normal' }, device)
    ).unwrap();
    const ormh = (
      await packTextureWithGpuMips(
        baked.textures.ormh!,
        { layout: 'ormh', roughnessFromNormal: baked.textures.normal! },
        device,
      )
    ).unwrap();
    const baseColor = (
      await packTextureWithGpuMips(baked.textures.baseColor!, { layout: 'color' }, device)
    ).unwrap();
    return {
      textures: { baseColor, normal, ormh },
      deviceAvailable: Boolean(device),
    };
  });
  return {
    low,
    textures,
    receipt: {
      resolution,
      lowTriangles: (low.indices?.length ?? 0) / 3,
      highTriangles: (high.indices?.length ?? 0) / 3,
      modelMs,
      bakeMs,
      finishMs: performance.now() - start - modelMs - bakeMs,
      deviceAvailable,
      report: baked.report,
      issues: baked.issues,
      pass: baked.pass,
      provenance: baked.provenance,
    },
  };
}
