import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  packInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { MorphWeights, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { samplerContribution } from '../../../render/src/assets/asset-decoders';
import {
  ANTIALIAS_TEMPORAL_UPSCALER,
  BLOOM_DISABLED,
  BLOOM_ENABLED,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera,
  DirectionalLight,
  DynamicResolution,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  ReflectionProbe,
  ScreenSpaceReflection,
  Skylight,
} from '../../../render/src/index';

import type { ExecutionFrameMessage } from '../execution/protocol';

export function renderValue<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

export function workerFrame(
  world: World,
  frameId: number,
  canvasWidth: number,
  canvasHeight: number,
): ExecutionFrameMessage {
  return {
    kind: 'frame',
    worldIdentity: world.identity,
    frameId,
    deltaSeconds: 1 / 60,
    canvasWidth,
    canvasHeight,
    inputSample: {
      downKeys: new Set(),
      upKeys: new Set(),
      buttons: [false, false, false],
      movementX: 0,
      movementY: 0,
      wheelDelta: 0,
      focused: true,
      pointerLocked: false,
    },
  };
}

export function buildGameTemporalUpscalerScene(opts: {
  readonly bloomEnabled: boolean;
  readonly autoExposure: boolean;
  readonly antialias?: number;
}) {
  const assets = new AssetRegistry();
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const world = new World({ assets });

  const floorGeo = assets.create(createBoxGeometry(6, 0.3, 6).unwrap()).unwrap();
  const moverGeoLod0 = assets.create(createBoxGeometry(0.9, 0.9, 0.9).unwrap()).unwrap();
  const moverGeoLod1 = assets.create(createBoxGeometry(0.88, 0.88, 0.88).unwrap()).unwrap();
  const glassGeo = assets.create(createBoxGeometry(1.1, 1.1, 0.08).unwrap()).unwrap();

  const basePlane = createPlaneGeometry(0.9, 0.9, 3, 3).unwrap();
  const vCount = (basePlane.attributes.position as Float32Array).length / 3;
  const morphMesh = assets
    .create({
      ...basePlane,
      vertices: packInterleavedVertexAttributes(basePlane.attributes, vCount).unwrap().vertices,
      morphTargets: [
        {
          position: Float32Array.from({ length: vCount * 3 }, (_, idx) =>
            idx % 3 === 0 ? 0.35 : 0,
          ),
        },
      ],
      morphWeights: new Float32Array([0]),
    })
    .unwrap();

  const floorMat = assets
    .create(
      Materials.standard({ baseColor: [0.22, 0.26, 0.32, 1], roughness: 0.18, metallic: 0.7 }),
    )
    .unwrap();
  const moverMat = assets
    .create(Materials.standard({ baseColor: [0.92, 0.34, 0.16, 1], roughness: 0.4, metallic: 0.1 }))
    .unwrap();
  const morphMat = assets
    .create(
      Materials.standard({ baseColor: [0.18, 0.82, 0.42, 1], roughness: 0.5, metallic: 0.05 }),
    )
    .unwrap();
  const glassMat = assets
    .create({
      ...Materials.standard({
        baseColor: [0.55, 0.78, 0.98, 0.38],
        roughness: 0.12,
        metallic: 0.0,
      }),
      transparent: true,
    })
    .unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, -1.0, 0]) } },
      { component: MeshFilter, data: { assetHandle: floorGeo } },
      { component: MeshRenderer, data: { materials: [floorMat] } },
    )
    .unwrap();

  const mover = world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([-0.6, -0.1, 0.2]) } },
      { component: MeshFilter, data: { assetHandle: moverGeoLod0 } },
      { component: MeshRenderer, data: { materials: [moverMat] } },
    )
    .unwrap();

  const morphEntity = world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0.65, 0.15, 0.1]) } },
      { component: MeshFilter, data: { assetHandle: morphMesh } },
      { component: MeshRenderer, data: { materials: [morphMat] } },
      { component: MorphWeights, data: { weights: new Float32Array([0]) } },
    )
    .unwrap();

  world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([-0.2, 0.05, 1.1]) } },
      { component: MeshFilter, data: { assetHandle: glassGeo } },
      { component: MeshRenderer, data: { materials: [glassMat] } },
    )
    .unwrap();

  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([3, 5, 4]),
          quat: quat.fromLookAt(quat.create(), [3, 5, 4], [0, 0, 0], [0, 1, 0]),
        },
      },
      {
        component: DirectionalLight,
        data: { color: new Float32Array([1.0, 0.96, 0.9]), intensity: 2.8 },
      },
    )
    .unwrap();

  world.spawn({ component: Skylight, data: { intensity: 0.45 } }).unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, 1.0, 0]) } },
      {
        component: ReflectionProbe,
        data: { halfExtents: new Float32Array([5, 3, 5]), intensity: 0.8 },
      },
    )
    .unwrap();
  world
    .spawn({
      component: ScreenSpaceReflection,
      data: { maxDistance: 25, maxRoughness: 0.6 },
    })
    .unwrap();

  const camera = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([0, 0.5, 3.6]),
          quat: quat.fromLookAt(quat.create(), [0, 0.5, 3.6], [0, -0.1, 0], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 40 }),
          antialias: opts.antialias ?? ANTIALIAS_TEMPORAL_UPSCALER,
          exposureMode: opts.autoExposure ? CAMERA_EXPOSURE_MODE_AUTO : CAMERA_EXPOSURE_MODE_MANUAL,
          exposure: 1.0,
          bloom: opts.bloomEnabled ? BLOOM_ENABLED : BLOOM_DISABLED,
          bloomIntensity: 0.6,
        },
      },
      {
        component: DynamicResolution,
        data: { minScale: 0.5, maxScale: 0.5 },
      },
    )
    .unwrap();

  return { assets, world, camera, mover, moverGeoLod0, moverGeoLod1, morphEntity };
}

function decodeHalfFloat(bits: number): number {
  const s = (bits & 0x8000) !== 0 ? -1 : 1;
  const e = (bits >> 10) & 0x1f;
  const m = bits & 0x03ff;
  if (e === 0) return m === 0 ? 0 : s * 2 ** -14 * (m / 1024);
  if (e === 0x1f) return m === 0 ? s * Number.POSITIVE_INFINITY : Number.NaN;
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

export function decodeHdrBytesToRgb(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRow?: number,
): Float32Array {
  const rowBytes = bytesPerRow ?? Math.floor(bytes.byteLength / Math.max(1, height));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = y * rowBytes + x * 8;
      const dst = (y * width + x) * 3;
      out[dst + 0] = decodeHalfFloat(view.getUint16(off + 0, true));
      out[dst + 1] = decodeHalfFloat(view.getUint16(off + 2, true));
      out[dst + 2] = decodeHalfFloat(view.getUint16(off + 4, true));
    }
  }
  return out;
}

export interface PixelDiffStats {
  readonly mae: number;
  readonly maxAbsDiff: number;
  readonly localRoiMae: number;
  readonly localRoiMaxAbsDiff: number;
}

export function compareHdrRgbDetailed(
  a: Float32Array,
  b: Float32Array,
  width: number,
  height: number,
  roi: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  },
): PixelDiffStats {
  let diffSum = 0;
  let count = 0;
  let maxAbsDiff = 0;
  let roiSum = 0;
  let roiCount = 0;
  let localRoiMaxAbsDiff = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs((a[i + c] ?? 0) - (b[i + c] ?? 0));
        diffSum += d;
        count += 1;
        if (d > maxAbsDiff) maxAbsDiff = d;
        if (x >= roi.minX && x <= roi.maxX && y >= roi.minY && y <= roi.maxY) {
          roiSum += d;
          roiCount += 1;
          if (d > localRoiMaxAbsDiff) localRoiMaxAbsDiff = d;
        }
      }
    }
  }
  return {
    mae: count > 0 ? diffSum / count : 0,
    maxAbsDiff,
    localRoiMae: roiCount > 0 ? roiSum / roiCount : 0,
    localRoiMaxAbsDiff,
  };
}

export function advanceGameTemporalUpscalerSceneFrame(
  scene: ReturnType<typeof buildGameTemporalUpscalerScene>,
  f: number,
): void {
  scene.world
    .set(scene.mover, Transform, {
      pos: new Float32Array([-0.6 + f * 0.24, -0.1, 0.2]),
    })
    .unwrap();
  if (f === 3) {
    scene.world.set(scene.mover, MeshFilter, { assetHandle: scene.moverGeoLod1 }).unwrap();
  }
  scene.world
    .set(scene.morphEntity, MorphWeights, {
      weights: new Float32Array([f * 0.25]),
    })
    .unwrap();
  scene.world.update(1 / 60).unwrap();
  propagateTransforms(scene.world);
}
