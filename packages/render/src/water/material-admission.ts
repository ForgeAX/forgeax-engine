import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { type Mat4, mat4 } from '@forgeax/engine-math';
import type { MaterialSourceSnapshot } from '@forgeax/engine-render-kernel';
import type { WaterRenderSource } from '@forgeax/engine-scene/internal';
import type {
  Asset,
  MaterialProgramAbi,
  MaterialProgramSystemInputs,
  ShaderEntryPointReads,
} from '@forgeax/engine-types';
import { CameraError, validateCameraPerspectiveFov } from '../components/camera';
import type { CameraSnapshot } from '../render-contract';
import type { RenderResourceScope } from '../resource-scope';

export interface WaterMaterialProgramInputs {
  readonly gbuffer?: MaterialProgramAbi['gbuffer'];
  readonly forwardFog?: 'height-vertex/1';
  readonly entryPoints: readonly ShaderEntryPointReads[];
  readonly systemInputs?: MaterialProgramSystemInputs;
}
export function waterMaterialProgramInputs(artifact: {
  readonly program: {
    readonly entryPoints?: readonly ShaderEntryPointReads[] | undefined;
    readonly forwardFog?: 'height-vertex/1' | undefined;
  };
  readonly receipt?: MaterialProgramAbi | undefined;
}): WaterMaterialProgramInputs | undefined {
  const entryPoints = artifact.program.entryPoints ?? artifact.receipt?.entryPoints;
  if (entryPoints === undefined) return undefined;
  const systemInputs = artifact.receipt?.systemInputs;
  const forwardFog = artifact.program.forwardFog ?? artifact.receipt?.forwardFog;
  const gbuffer = artifact.receipt?.gbuffer;
  return Object.freeze({
    entryPoints,
    ...(gbuffer === undefined ? {} : { gbuffer }),
    ...(systemInputs === undefined ? {} : { systemInputs }),
    ...(forwardFog === undefined ? {} : { forwardFog }),
  });
}
export function waterProgramEntryPoints(
  inputs: WaterMaterialProgramInputs | undefined,
): readonly ShaderEntryPointReads[] | undefined {
  return inputs?.systemInputs?.water === 'water-frame/3' ? inputs.entryPoints : undefined;
}
export function waterMaterialReadsBakedSource(
  inputs: WaterMaterialProgramInputs | undefined,
): boolean {
  return (
    waterProgramEntryPoints(inputs)?.some((point) =>
      point.bindings.some((read) => read.group === 2 && read.binding === 24),
    ) === true
  );
}
export function requireWaterBodyBakedSources(
  water: Pick<WaterRenderSource, 'hasBakedQueryGrid'>,
  sources: readonly Readonly<{ guid: string; generation: number }>[],
  inputs: readonly WaterMaterialProgramInputs[],
): void {
  if (!inputs.some(waterMaterialReadsBakedSource)) return;
  for (const source of sources) {
    if (water.hasBakedQueryGrid(source.guid, source.generation)) continue;
    throw {
      code: 'query-data-unavailable',
      expected:
        'a current-generation Baked source for every Body sampled by the candidate Water material',
      hint: 'publish the Body Baked grid, then retry the material replacement',
      detail: { bodyGuid: source.guid, bodyGeneration: source.generation },
    };
  }
}
export function waterMaterialEntryPointReferences(points: readonly ShaderEntryPointReads[]) {
  return Object.freeze(
    points.map((point) =>
      Object.freeze({
        name: point.name,
        stage: point.stage,
        bindings: Object.freeze(
          point.bindings.map((read) =>
            Object.freeze({
              group: read.group,
              binding: read.binding,
              ...(read.fields === undefined ? {} : { fields: read.fields }),
            }),
          ),
        ),
      }),
    ),
  );
}

export type MaterialProgramInputs = WaterMaterialProgramInputs;
export { waterMaterialProgramInputs as materialProgramInputs };

function asymmetricPerspectiveReverseZ(
  out: Mat4,
  t: Readonly<Record<'tanLeft' | 'tanRight' | 'tanUp' | 'tanDown', number>>,
  near: number,
  far: number,
): Mat4 {
  const { tanLeft, tanRight, tanUp, tanDown } = t;
  const validTan =
    [tanLeft, tanRight, tanUp, tanDown].every(Number.isFinite) &&
    tanRight > tanLeft &&
    tanUp > tanDown;
  if (!validTan) {
    throw new CameraError(
      'camera-projection-invalid',
      'asymmetricFov',
      `${tanLeft},${tanRight},${tanDown},${tanUp}`,
      'finite tangents with tanRight > tanLeft and tanUp > tanDown',
      'supply valid OpenXR frustum tangents (tan(angleLeft/Right/Down/Up))',
    );
  }
  if (!Number.isFinite(near) || !(near > 0) || !(far > near)) {
    throw new CameraError(
      'camera-projection-invalid',
      'near/far',
      `${near}/${far}`,
      'finite near > 0 and far > near (or +Infinity)',
      'set Camera.near > 0 and Camera.far > Camera.near',
    );
  }
  const [w, h, inf] = [tanRight - tanLeft, tanUp - tanDown, !Number.isFinite(far) && far > 0];
  out.fill(0);
  out[0] = 2 / w;
  out[5] = 2 / h;
  out[8] = (tanRight + tanLeft) / w;
  out[9] = (tanUp + tanDown) / h;
  out[10] = inf ? 0 : near / (far - near);
  out[11] = -1;
  out[14] = inf ? near : (near * far) / (far - near);
  return out;
}

function computeCameraProjectionMatrix(camera: CameraSnapshot, out: Mat4): Mat4 {
  if (camera.captureProjection !== undefined) {
    out.set(camera.captureProjection);
    out.fill(0, camera.captureProjection.length);
    return out;
  }
  if (camera.projection === 'orthographic') {
    mat4.orthographicReverseZ(
      out,
      camera.orthoLeft,
      camera.orthoRight,
      camera.orthoTop,
      camera.orthoBottom,
      camera.near,
      camera.far,
    );
  } else if (camera.projection === 'asymmetric-fov') {
    asymmetricPerspectiveReverseZ(
      out,
      camera.asymmetricFov ?? {
        tanLeft: camera.orthoLeft,
        tanRight: camera.orthoRight,
        tanUp: camera.orthoTop,
        tanDown: camera.orthoBottom,
      },
      camera.near,
      camera.far,
    );
  } else {
    mat4.perspectiveReverseZ(
      out,
      validateCameraPerspectiveFov(camera.fov),
      camera.aspect,
      camera.near,
      camera.far,
    );
  }
  const [ox, oy] = [camera.projectionOffset?.[0] ?? 0, camera.projectionOffset?.[1] ?? 0];
  for (let c = 0; c < 16; c += 4) {
    const w = out[c + 3] ?? 0;
    out[c] = (out[c] ?? 0) + ox * w;
    out[c + 1] = (out[c + 1] ?? 0) + oy * w;
  }
  return out;
}

export function cameraNearPlaneCornerDistanceM(camera: CameraSnapshot): number {
  const inverse = computeCameraProjectionMatrix(camera, mat4.create());
  mat4.invert(inverse, inverse);
  const x =
    (inverse[0] as number) +
    (inverse[4] as number) +
    (inverse[8] as number) +
    (inverse[12] as number);
  const y =
    (inverse[1] as number) +
    (inverse[5] as number) +
    (inverse[9] as number) +
    (inverse[13] as number);
  const w =
    (inverse[3] as number) +
    (inverse[7] as number) +
    (inverse[11] as number) +
    (inverse[15] as number);
  return Math.hypot(x / w, y / w);
}

export function captureMaterialSource(
  scope: RenderResourceScope,
  root: number,
): MaterialSourceSnapshot | undefined {
  const owner = scope.world?.assets;
  if (owner === undefined) return undefined;
  const records = runtimeAssets(owner);
  const captured = records.snapshot(root).unwrap();
  try {
    const assets: MaterialSourceSnapshot['assets'][number][] = [];
    const pending = [root];
    const seen = new Set<number>();
    while (pending.length > 0) {
      const handle = pending.pop();
      if (handle === undefined || seen.has(handle)) continue;
      seen.add(handle);
      const revision = captured.version(handle).unwrap();
      const value = captured.read<Asset>(handle).unwrap();
      const source = scope.sourceForAsset(handle);
      assets.push(
        Object.freeze({
          handle,
          revision,
          value,
          ...(source === undefined ? {} : { source: Object.freeze({ ...source }) }),
        }),
      );
      pending.push(...records.dependencies(handle).unwrap());
    }
    if (!captured.matchesCurrent())
      throw new Error('Material closure changed during source capture');
    return Object.freeze({
      root,
      revision: captured.version(root).unwrap(),
      assets: Object.freeze(assets),
    });
  } finally {
    captured.dispose();
  }
}

export function materialSourceMatchesCurrent(
  scope: RenderResourceScope,
  source: MaterialSourceSnapshot,
): boolean {
  return source.assets.every((asset) => scope.assetRevision(asset.handle) === asset.revision);
}
