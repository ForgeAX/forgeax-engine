import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  buildClusterLod,
  createFlatPlaneClusterMesh,
  createTwoToneGabledHouseMesh,
} from '@forgeax/engine-import';
import { CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL } from '@forgeax/engine-pack';
import type { ViewportOutputMode } from '@forgeax/engine-render-kernel';
import {
  decodeGeometryRoutingPixelReadback,
  extractRawUnpatchedRoutingHitCounts,
  validateSceneGeometryInventory,
  verifyRawRoutingHitsAgainstReferenceMask,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Name, propagateTransforms, scenePlugin, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { DirectionalLight, Materials, MeshFilter, MeshRenderer } from '../../index';
import { renderComponentsPlugin } from '../../plugin';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

const DPDX_ROOF_SURFACE_WGSL = `
#define_import_path s04_test::dpdx_roof
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let grad = clamp(abs(dpdx(input.positionWS.x)) * 8.0, 0.0, 0.25);
  return SurfaceData(
    vec3<f32>(0.85, 0.45 + grad, 0.12),
    normalize(input.vertexNormalWS),
    0.05,
    0.55,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

const DEFORM_ROOF_SURFACE_WGSL = `
#define_import_path s04_test::deform_roof
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, surfaceVertex}

fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
  var out = surfaceVertex(input);
  out.positionOS.y += 0.05;
  return out;
}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.2, 0.75, 0.35),
    normalize(input.vertexNormalWS),
    0.0,
    0.6,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

function createShaderAwareRegistry(templates: Readonly<Record<string, string>>) {
  const base = new AssetRegistry();
  const synthetic = new Map<number, MaterialAsset>();
  let nextSynthetic = 900_000;
  const proxy = new Proxy(base, {
    get(target, prop) {
      if (prop === 'shaderRegistry') {
        return { shaderTemplateSources: () => templates };
      }
      if (prop === 'getMaterialProjectionForPayload') {
        return (payload: MaterialAsset) => {
          for (const s of synthetic.values()) {
            if (s === payload) return undefined;
          }
          return target.getMaterialProjectionForPayload(payload);
        };
      }
      if (prop === 'validate' || prop === 'retain' || prop === 'release') {
        return (handle: AssetHandle) =>
          synthetic.has(Number(handle))
            ? { ok: true as const, value: undefined, unwrap: () => undefined }
            : (target[prop] as (h: AssetHandle) => unknown)(handle);
      }
      if (prop === 'revision') {
        return (handle: AssetHandle) =>
          synthetic.has(Number(handle)) ? { ok: true as const, value: 1 } : target.revision(handle);
      }
      if (prop === 'snapshot') {
        return (handle: AssetHandle) => {
          const s = synthetic.get(Number(handle));
          if (s !== undefined) {
            return {
              ok: true as const,
              value: {
                read: () => ({ ok: true as const, value: s }),
                dispose: () => {},
              },
            };
          }
          return target.snapshot(handle);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const registerCustomMaterial = (mat: MaterialAsset): AssetHandle => {
    const id = ++nextSynthetic;
    synthetic.set(id, mat);
    return id as unknown as AssetHandle;
  };
  return { assets: proxy, registerCustomMaterial };
}

function createUvQuadrantTexture(
  c00: readonly [number, number, number],
  c10: readonly [number, number, number],
  c01: readonly [number, number, number],
  c11: readonly [number, number, number],
) {
  const width = 8;
  const height = 8;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = y < 4 ? (x < 4 ? c00 : c10) : x < 4 ? c01 : c11;
      const o = (y * width + x) * 4;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture' as const,
    shape: { viewDimension: '2d' as const, extent: { width, height } },
    format: 'rgba8unorm' as const,
    colorSpace: 'linear' as const,
    mips: { kind: 'none' as const },
    data,
  };
}

function decodeFloat16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Number.POSITIVE_INFINITY : 0;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function readPixelChannel(
  pixels: Uint8Array,
  dv: DataView,
  isF16: boolean,
  pixelIndex: number,
  channel: number,
): number {
  if (isF16) {
    const v = decodeFloat16(dv.getUint16(pixelIndex * 8 + channel * 2, true));
    return Number.isFinite(v) ? v : 0;
  }
  return (pixels[pixelIndex * 4 + channel] ?? 0) / 255;
}

function computeMaskedRgbMae(
  refPixels: Uint8Array,
  candPixels: Uint8Array,
  mask: Uint8Array,
): { readonly mae: number; readonly maxDiff: number; readonly count: number } {
  const refF16 = refPixels.byteLength >= mask.length * 8;
  const candF16 = candPixels.byteLength >= mask.length * 8;
  const refDv = new DataView(refPixels.buffer, refPixels.byteOffset, refPixels.byteLength);
  const candDv = new DataView(candPixels.buffer, candPixels.byteOffset, candPixels.byteLength);
  let sum = 0;
  let maxDiff = 0;
  let count = 0;
  for (let p = 0; p < mask.length; p++) {
    if ((mask[p] ?? 0) === 0) continue;
    count += 1;
    for (let c = 0; c < 3; c++) {
      const rv = readPixelChannel(refPixels, refDv, refF16, p, c);
      const cv = readPixelChannel(candPixels, candDv, candF16, p, c);
      const d = Math.abs(rv - cv);
      sum += d;
      if (d > maxDiff) maxDiff = d;
    }
  }
  return { mae: count > 0 ? sum / (count * 3) : 0, maxDiff, count };
}

function meanMaskRgb(pixels: Uint8Array, mask: Uint8Array): readonly [number, number, number] {
  const isF16 = pixels.byteLength >= mask.length * 8;
  const dv = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let p = 0; p < mask.length; p++) {
    if ((mask[p] ?? 0) !== 1) continue;
    r += readPixelChannel(pixels, dv, isF16, p, 0);
    g += readPixelChannel(pixels, dv, isF16, p, 1);
    b += readPixelChannel(pixels, dv, isF16, p, 2);
    n += 1;
  }
  return n > 0 ? [r / n, g / n, b / n] : [0, 0, 0];
}

function buildObjectIdPixelMask(
  routingRgba: Uint8Array,
  width: number,
  height: number,
  targetObjectId: number,
): Uint8Array {
  const rowBytes = Math.floor(routingRgba.byteLength / height);
  const pixelBytes = rowBytes >= width * 16 ? 16 : 8;
  const dv = new DataView(routingRgba.buffer, routingRgba.byteOffset, routingRgba.byteLength);
  const mask = new Uint8Array(width * height);
  const expected = targetObjectId >>> 0;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowBytes;
    for (let x = 0; x < width; x++) {
      if (dv.getUint32(rowOffset + x * pixelBytes, true) === expected) {
        mask[y * width + x] = 1;
      }
    }
  }
  return mask;
}

function meanHouseWallBandRgb(
  pixels: Uint8Array,
  houseMask: Uint8Array,
  width: number,
  height: number,
  side: 'left' | 'right',
): readonly [number, number, number] {
  const xMin = side === 'left' ? 0 : Math.floor(width * 0.5);
  const xMax = side === 'left' ? Math.floor(width * 0.5) : width;
  let minY = height;
  let maxY = 0;
  for (let y = 0; y < height; y++) {
    for (let x = xMin; x < xMax; x++) {
      if ((houseMask[y * width + x] ?? 0) === 1) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  // Lower 35% of the house silhouette is strictly the wall section (slot 0)
  const bandStart = Math.floor(minY + (maxY - minY) * 0.65);
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const isF16 = pixels.byteLength >= width * height * 8;
  const dv = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  for (let y = bandStart; y <= maxY; y++) {
    for (let x = xMin; x < xMax; x++) {
      const p = y * width + x;
      if ((houseMask[p] ?? 0) !== 1) continue;
      r += readPixelChannel(pixels, dv, isF16, p, 0);
      g += readPixelChannel(pixels, dv, isF16, p, 1);
      b += readPixelChannel(pixels, dv, isF16, p, 2);
      n += 1;
    }
  }
  return n > 0 ? [r / n, g / n, b / n] : [0, 0, 0];
}

function computeRawFloat32DepthDiffStats(
  refRoutingRgba: Uint8Array,
  candRoutingRgba: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
): {
  readonly fullFrameChangedPixels: number;
  readonly insideMaskChangedPixels: number;
  readonly maxAbsDepthDiff: number;
  readonly maxAbsDepthDiffInsideMask: number;
} {
  const rowBytes = Math.floor(refRoutingRgba.byteLength / height);
  const refDv = new DataView(
    refRoutingRgba.buffer,
    refRoutingRgba.byteOffset,
    refRoutingRgba.byteLength,
  );
  const candDv = new DataView(
    candRoutingRgba.buffer,
    candRoutingRgba.byteOffset,
    candRoutingRgba.byteLength,
  );
  let fullFrameChangedPixels = 0;
  let insideMaskChangedPixels = 0;
  let maxAbsDepthDiff = 0;
  let maxAbsDepthDiffInsideMask = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const dRef = refDv.getFloat32(rowOff + x * 16 + 12, true);
      const dCand = candDv.getFloat32(rowOff + x * 16 + 12, true);
      if (dRef !== dCand) {
        fullFrameChangedPixels += 1;
        const diff = Math.abs(dRef - dCand);
        if (diff > maxAbsDepthDiff) maxAbsDepthDiff = diff;
        if ((mask[p] ?? 0) === 1) {
          insideMaskChangedPixels += 1;
          if (diff > maxAbsDepthDiffInsideMask) maxAbsDepthDiffInsideMask = diff;
        }
      }
    }
  }
  return {
    fullFrameChangedPixels,
    insideMaskChangedPixels,
    maxAbsDepthDiff,
    maxAbsDepthDiffInsideMask,
  };
}

function classifyMaskHolesSilhouetteVsInteriorSeam(
  rawHits: Uint8Array,
  refMask: Uint8Array,
  width: number,
  height: number,
  boundaryRadiusPx = 2,
): {
  readonly exteriorSilhouetteHolePixels: number;
  readonly interiorSeamHolePixels: number;
} {
  let exteriorSilhouetteHolePixels = 0;
  let interiorSeamHolePixels = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if ((refMask[p] ?? 0) !== 1 || (rawHits[p] ?? 0) !== 0) continue;
      let nearExterior = false;
      for (let dy = -boundaryRadiusPx; dy <= boundaryRadiusPx && !nearExterior; dy++) {
        const ny = y + dy;
        for (let dx = -boundaryRadiusPx; dx <= boundaryRadiusPx; dx++) {
          const nx = x + dx;
          if (
            nx < 0 ||
            ny < 0 ||
            nx >= width ||
            ny >= height ||
            (refMask[ny * width + nx] ?? 0) === 0
          ) {
            nearExterior = true;
            break;
          }
        }
      }
      if (nearExterior) exteriorSilhouetteHolePixels += 1;
      else interiorSeamHolePixels += 1;
    }
  }
  return { exteriorSilhouetteHolePixels, interiorSeamHolePixels };
}

function maxRgbChannelDeltaAtPixel(
  pixelsA: Uint8Array,
  pixelsB: Uint8Array,
  width: number,
  height: number,
  pixelIndex: number,
): number {
  const isF16A = pixelsA.byteLength >= width * height * 8;
  const isF16B = pixelsB.byteLength >= width * height * 8;
  const dvA = new DataView(pixelsA.buffer, pixelsA.byteOffset, pixelsA.byteLength);
  const dvB = new DataView(pixelsB.buffer, pixelsB.byteOffset, pixelsB.byteLength);
  let maxDelta = 0;
  for (let c = 0; c < 3; c++) {
    const d = Math.abs(
      readPixelChannel(pixelsA, dvA, isF16A, pixelIndex, c) -
        readPixelChannel(pixelsB, dvB, isF16B, pixelIndex, c),
    );
    if (d > maxDelta) maxDelta = d;
  }
  return maxDelta;
}

function buildSideLitShadowReceiverMask(
  refNoShadowPixels: Uint8Array,
  refShadowPixels: Uint8Array,
  houseMask: Uint8Array,
  width: number,
  height: number,
): { readonly mask: Uint8Array; readonly count: number } {
  const mask = new Uint8Array(width * height);
  let count = 0;
  for (let p = 0; p < width * height; p++) {
    if (
      (houseMask[p] ?? 0) === 0 &&
      maxRgbChannelDeltaAtPixel(refNoShadowPixels, refShadowPixels, width, height, p) > 0.04
    ) {
      mask[p] = 1;
      count += 1;
    }
  }
  return { mask, count };
}

function countMissingShadowPixelsOnMask(
  shadowOffPixels: Uint8Array,
  shadowOnPixels: Uint8Array,
  shadowMask: Uint8Array,
  width: number,
  height: number,
): number {
  let missing = 0;
  for (let p = 0; p < width * height; p++) {
    if (
      (shadowMask[p] ?? 0) === 1 &&
      maxRgbChannelDeltaAtPixel(shadowOffPixels, shadowOnPixels, width, height, p) < 0.01
    ) {
      missing += 1;
    }
  }
  return missing;
}

function resolveExpectedDeviceVbRasterMode(
  requestedRaster: 'none' | 'primitive-index' | 'manual-index',
  supportsNativePrimIdx: boolean,
): 'primitive-index' | 'manual-index' {
  return requestedRaster === 'primitive-index' && supportsNativePrimIdx
    ? 'primitive-index'
    : 'manual-index';
}

function buildMultiMaterialHouseAssets() {
  const ordinaryHouse = createTwoToneGabledHouseMesh({
    gridSegments: 16,
    halfWidth: 1.5,
    halfLength: 1.4,
    eaveHeight: 1.8,
    ridgeHeight: 3.1,
  });
  const builtRes = buildClusterLod(ordinaryHouse, {
    sourceKey: 's04-dawn/two-tone-gabled-house',
    maxClusterTriangles: 64,
    minClusterTriangles: 32,
    minGroupClusters: 3,
    maxGroupClusters: 6,
  });
  if (!builtRes.ok) throw new Error(builtRes.error.detail);
  const built = builtRes.value;
  expect(built.asset.header.version).toBe(CLUSTER_LOD_BIN_VERSION_MULTI_MATERIAL);
  expect(built.asset.header.materialSectionCount).toBe(2);

  const clusteredHouse: MeshAsset = {
    ...ordinaryHouse,
    clusterLod: built.bytes,
    geometryProvenance: {
      assetLabel: 'two_tone_gabled_house_clod',
      category: 'building',
    },
  };

  const singleSubPedestalBase = createFlatPlaneClusterMesh(12, 12);
  const pedestalRes = buildClusterLod(singleSubPedestalBase, {
    sourceKey: 's04-dawn/preceding-pedestal',
    maxClusterTriangles: 32,
    minClusterTriangles: 12,
    minGroupClusters: 2,
    maxGroupClusters: 4,
  });
  if (!pedestalRes.ok) throw new Error(pedestalRes.error.detail);
  const clusteredPedestal: MeshAsset = {
    ...singleSubPedestalBase,
    clusterLod: pedestalRes.value.bytes,
    geometryProvenance: {
      assetLabel: 'preceding_single_slot_pedestal',
      category: 'arch',
    },
  };

  const groundPlane: MeshAsset = {
    ...createBoxGeometry(22, 0.2, 18).unwrap(),
    geometryProvenance: {
      assetLabel: 'shadow_receiver_ground',
      category: 'terrain',
      ordinaryReason: 'ordinary-ground-receiver',
    },
  };

  return { ordinaryHouse, clusteredHouse, clusteredPedestal, groundPlane, built };
}

describe.skipIf(SKIP_DAWN)(
  'VG07 Stage S04 multi-material Cluster LOD real-GPU suite [dawn-metal-gpu]',
  () => {
    it('matches whole-ordinary reference across depth, world-normal, UV base-color, material bins, lit CSM shadow, zero seam cracks, non-zero batch indices, and live slot swaps on Standard GBuffer and Visibility Buffer', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 512,
      }).unwrap();

      try {
        const { assets } = createShaderAwareRegistry({});
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const width = 192;
        const height = 128;
        const { ordinaryHouse, clusteredHouse, clusteredPedestal, groundPlane } =
          buildMultiMaterialHouseAssets();

        const wallUvTex = assets
          .create(
            createUvQuadrantTexture(
              [255, 215, 215],
              [215, 255, 215],
              [215, 215, 255],
              [255, 255, 255],
            ),
          )
          .unwrap();
        const roofUvTex = assets
          .create(
            createUvQuadrantTexture(
              [255, 245, 200],
              [200, 240, 255],
              [240, 200, 255],
              [230, 255, 230],
            ),
          )
          .unwrap();
        const redWallMat = assets
          .create(
            Materials.standard({
              baseColor: [0.92, 0.16, 0.14, 1],
              baseColorTexture: wallUvTex,
              roughness: 0.72,
              metallic: 0.04,
            }),
          )
          .unwrap();
        const blueRoofMat = assets
          .create(
            Materials.standard({
              baseColor: [0.14, 0.34, 0.92, 1],
              baseColorTexture: roofUvTex,
              roughness: 0.58,
              metallic: 0.08,
            }),
          )
          .unwrap();
        const goldMat = assets
          .create(
            Materials.standard({
              baseColor: [0.92, 0.78, 0.18, 1],
              roughness: 0.42,
              metallic: 0.25,
            }),
          )
          .unwrap();
        const groundMat = assets
          .create(Materials.standard({ baseColor: [0.76, 0.78, 0.8, 1], roughness: 0.9 }))
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: Float32Array.of(0, 3.8, 8.6),
                quat: Float32Array.of(-0.145, 0, 0, 0.98943),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3.4, aspect: width / height, near: 0.3, far: 60 }),
                tonemap: TONEMAP_NONE,
              },
            },
          )
          .unwrap();
        const sideDir = Float32Array.of(0.67, -0.64, 0.37);
        const dirLightEntity = world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: sideDir,
              color: new Float32Array([1, 0.98, 0.95]),
              intensity: 3.5,
              castShadow: true,
            },
          })
          .unwrap();

        const groundHandle = assets.create(groundPlane).unwrap();
        const pedOrdHandle = assets
          .create({
            ...clusteredPedestal,
            clusterLod: undefined,
            geometryProvenance: {
              assetLabel: 'preceding_single_slot_pedestal_ordinary_ref',
              category: 'arch',
              ordinaryReason: 's04-ordinary-reference-baseline',
            },
          })
          .unwrap();
        const pedClodHandle = assets.create(clusteredPedestal).unwrap();
        const houseOrdHandle = assets.create(ordinaryHouse).unwrap();
        const houseClodHandle = assets.create(clusteredHouse).unwrap();

        const groundEntity = world
          .spawn(
            { component: Name, data: { value: 'ground-receiver' } },
            { component: Transform, data: { pos: Float32Array.of(0, -0.1, 0) } },
            { component: MeshFilter, data: { assetHandle: groundHandle } },
            { component: MeshRenderer, data: { materials: [groundMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        // Spawn preceding single-slot pedestal FIRST so House 1 & House 2 land at non-zero batch indices!
        const pedEntity = world
          .spawn(
            { component: Name, data: { value: 'preceding-pedestal' } },
            { component: Transform, data: { pos: Float32Array.of(0, 0.4, 2.2) } },
            { component: MeshFilter, data: { assetHandle: pedOrdHandle } },
            { component: MeshRenderer, data: { materials: [goldMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        // House 1: [redWallMat, blueRoofMat]; House 2: [blueRoofMat, redWallMat] on the SAME prototype
        const house1 = world
          .spawn(
            { component: Name, data: { value: 'house-1-red-wall-blue-roof' } },
            { component: Transform, data: { pos: Float32Array.of(-2.4, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: houseOrdHandle } },
            { component: MeshRenderer, data: { materials: [redWallMat, blueRoofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const house2 = world
          .spawn(
            { component: Name, data: { value: 'house-2-blue-wall-red-roof' } },
            { component: Transform, data: { pos: Float32Array.of(2.4, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: houseOrdHandle } },
            { component: MeshRenderer, data: { materials: [blueRoofMat, redWallMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        let ticketSeq = 4100;
        let frameSeq = 0;
        const captureView = async (opts: {
          mode: ViewportOutputMode;
          clusterLod: boolean;
          visibilityBuffer: boolean;
          forceManualIndexRaster?: boolean;
          targetPixelsPerEdge?: number;
          withRouting?: boolean;
          withVbGbuffer?: boolean;
        }) => {
          frameSeq += 1;
          host.setViewportOutputMode(opts.mode);
          const ldrTicket = ++ticketSeq;
          const routingTicket = opts.withRouting ? ++ticketSeq : undefined;
          const vbMaskTicket = opts.withVbGbuffer ? ++ticketSeq : undefined;
          const vbGbufTickets: readonly [number, number, number, number] | undefined =
            opts.withVbGbuffer ? [++ticketSeq, ++ticketSeq, ++ticketSeq, ++ticketSeq] : undefined;
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: opts.visibilityBuffer,
              ...(opts.forceManualIndexRaster !== undefined
                ? { visibilityForceManualIndexRaster: opts.forceManualIndexRaster }
                : {}),
              ...(vbMaskTicket !== undefined
                ? { visibilityMaskReadbackTicketId: vbMaskTicket }
                : {}),
              ...(vbGbufTickets !== undefined
                ? { visibilityGbufferReadbackTickets: vbGbufTickets }
                : {}),
              antiAliasing: 'none',
              clusterLod: opts.clusterLod
                ? { enabled: true, targetPixelsPerEdge: opts.targetPixelsPerEdge ?? 0.01 }
                : false,
              ldrReadbackTicketId: ldrTicket,
              ...(routingTicket !== undefined
                ? { geometryRoutingReadbackTicketId: routingTicket }
                : {}),
            })
            .unwrap();
          const receiptKey = { frameId: frameSeq, deviceGeneration: 1, graphGeneration: 1 };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const ldr = (await host.readbackTicket(ldrTicket)).unwrap();
          let rawHits: Uint8Array | undefined;
          let routingDecoded: ReturnType<typeof decodeGeometryRoutingPixelReadback> | undefined;
          if (routingTicket !== undefined) {
            const rrb = (await host.readbackTicket(routingTicket)).unwrap();
            routingDecoded = decodeGeometryRoutingPixelReadback(rrb.pixels, rrb.width, rrb.height);
            await host.resolveReceiptGeometryRoutingObservation({
              ...receiptKey,
              routingPixels: routingDecoded,
            });
            rawHits = extractRawUnpatchedRoutingHitCounts(rrb.pixels, rrb.width, rrb.height);
            // Store per-pixel objectId mask on routingDecoded via raw RGBA bytes
            (routingDecoded as { rawRgba?: Uint8Array }).rawRgba = rrb.pixels;
          }
          let gbufNormalBytes: Uint8Array | undefined;
          let gbufAlbedoBytes: Uint8Array | undefined;
          let vbMaskWords: Uint32Array | undefined;
          if (vbMaskTicket !== undefined && vbGbufTickets !== undefined) {
            const maskRb = (await host.readbackTicket(vbMaskTicket)).unwrap();
            vbMaskWords = new Uint32Array(
              maskRb.pixels.buffer,
              maskRb.pixels.byteOffset,
              maskRb.pixels.byteLength / 4,
            );
            gbufNormalBytes = (await host.readbackTicket(vbGbufTickets[0])).unwrap().pixels;
            await host.readbackTicket(vbGbufTickets[1]);
            gbufAlbedoBytes = (await host.readbackTicket(vbGbufTickets[2])).unwrap().pixels;
            await host.readbackTicket(vbGbufTickets[3]);
          }
          await kernel.onSubmittedWorkDone();
          const inv = host.getSceneGeometryInventory({ world, receipt: receiptKey });
          return {
            pixels: ldr.pixels,
            rawHits,
            routingRgba: (routingDecoded as { rawRgba?: Uint8Array } | undefined)?.rawRgba,
            gbufNormalBytes,
            gbufAlbedoBytes,
            vbMaskWords,
            inv,
          };
        };

        // Build exact silhouette mask of the two houses alone (hide ground & pedestal temporarily)
        world.set(groundEntity, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
        world.set(pedEntity, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
        const houseMaskSnap = await captureView({
          mode: 'lit',
          clusterLod: false,
          visibilityBuffer: false,
          withRouting: true,
        });
        const houseMask = new Uint8Array(width * height);
        let houseMaskCount = 0;
        for (let p = 0; p < houseMask.length; p++) {
          if (((houseMaskSnap.rawHits as Uint8Array)[p] ?? 0) === 1) {
            houseMask[p] = 1;
            houseMaskCount += 1;
          }
        }
        expect(houseMaskCount).toBeGreaterThan(1500);

        // Switch House 1 & House 2 to multi-material .clod while still isolated to verify 0 seam cracks across cuts!
        world.set(house1, MeshFilter, { assetHandle: houseClodHandle }).unwrap();
        world.set(house2, MeshFilter, { assetHandle: houseClodHandle }).unwrap();
        for (const tpe of [0.01, 24.0]) {
          const cutSnap = await captureView({
            mode: 'lit',
            clusterLod: true,
            visibilityBuffer: false,
            targetPixelsPerEdge: tpe,
            withRouting: true,
          });
          const seamCheck = verifyRawRoutingHitsAgainstReferenceMask(
            cutSnap.rawHits as Uint8Array,
            houseMask,
            width,
            height,
          );
          const holeClass = classifyMaskHolesSilhouetteVsInteriorSeam(
            cutSnap.rawHits as Uint8Array,
            houseMask,
            width,
            height,
            2,
          );
          expect(seamCheck.duplicateOverlapInsideMaskPixels).toBe(0);
          // R15: Interior cross-material seam holes must be strictly 0 at both fine and coarse cuts;
          // any coarse-cut differences must lie strictly on the outer silhouette boundary!
          expect(holeClass.interiorSeamHolePixels).toBe(0);
          expect(seamCheck.missingHoleInsideMaskPixels).toBe(
            holeClass.exteriorSilhouetteHolePixels,
          );
          expect(seamCheck.missingHoleInsideMaskPixels).toBeLessThanOrEqual(tpe > 1 ? 16 : 0);
        }

        // Restore ground & preceding single-material pedestal for full multi-mode parity against whole-ordinary reference
        world.set(groundEntity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
        world.set(pedEntity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
        world.set(pedEntity, MeshFilter, { assetHandle: pedOrdHandle }).unwrap();
        world.set(house1, MeshFilter, { assetHandle: houseOrdHandle }).unwrap();
        world.set(house2, MeshFilter, { assetHandle: houseOrdHandle }).unwrap();

        const setDirectionalShadow = (castShadow: boolean) => {
          world
            .set(dirLightEntity, DirectionalLight, {
              direction: sideDir,
              color: Float32Array.of(1, 0.98, 0.95),
              intensity: 3.5,
              castShadow,
            })
            .unwrap();
        };

        // R15: Capture high-contrast side-lit whole-ordinary reference with shadow OFF vs ON
        setDirectionalShadow(false);
        const refNoShadow = await captureView({
          mode: 'lit',
          clusterLod: false,
          visibilityBuffer: false,
          withRouting: true,
        });
        setDirectionalShadow(true);
        const refDeferredLit = await captureView({
          mode: 'lit',
          clusterLod: false,
          visibilityBuffer: false,
          withRouting: true,
        });
        const refVbFull = await captureView({
          mode: 'lit',
          clusterLod: false,
          visibilityBuffer: true,
          withRouting: true,
          withVbGbuffer: true,
        });

        // R15: Hard-fail immediately if ANY reference inventory validation fails (0 missing-ordinary-reason allowed!)
        const refGbufVal = validateSceneGeometryInventory(refDeferredLit.inv, {
          requireVisiblePixels: true,
          requireMatchedReceipt: true,
        });
        const refVbVal = validateSceneGeometryInventory(refVbFull.inv, {
          requireVisiblePixels: true,
          requireMatchedReceipt: true,
        });
        expect(refGbufVal).toEqual({ ok: true, failures: [] });
        expect(refVbVal).toEqual({ ok: true, failures: [] });

        const { mask: shadowReceiverMask, count: shadowReceiverPixels } =
          buildSideLitShadowReceiverMask(
            refNoShadow.pixels,
            refDeferredLit.pixels,
            houseMask,
            width,
            height,
          );
        expect(shadowReceiverPixels).toBeGreaterThanOrEqual(500);

        // Switch pedestal + both houses to Cluster LOD (pedestal is batchSlot 0; houses occupy non-zero batch indices!)
        world.set(pedEntity, MeshFilter, { assetHandle: pedClodHandle }).unwrap();
        world.set(house1, MeshFilter, { assetHandle: houseClodHandle }).unwrap();
        world.set(house2, MeshFilter, { assetHandle: houseClodHandle }).unwrap();

        for (const pathCfg of [
          { label: 'standard-gbuffer', vb: false, manual: false, requestedRaster: 'none' },
          {
            label: 'vb-primitive-index',
            vb: true,
            manual: false,
            requestedRaster: 'primitive-index',
          },
          { label: 'vb-manual-index', vb: true, manual: true, requestedRaster: 'manual-index' },
        ] as const) {
          setDirectionalShadow(false);
          const candShadowOff = await captureView({
            mode: 'lit',
            clusterLod: true,
            visibilityBuffer: pathCfg.vb,
            forceManualIndexRaster: pathCfg.manual,
            withRouting: false,
          });
          setDirectionalShadow(true);
          const candLit = await captureView({
            mode: 'lit',
            clusterLod: true,
            visibilityBuffer: pathCfg.vb,
            forceManualIndexRaster: pathCfg.manual,
            withRouting: true,
            withVbGbuffer: pathCfg.vb,
          });

          const candVal = validateSceneGeometryInventory(candLit.inv, {
            requireVisiblePixels: true,
            requireMatchedReceipt: true,
          });
          expect(candVal).toEqual({ ok: true, failures: [] });

          // 1. Internal same-frame depth match + R15 raw float32 depth diff distribution against ordinary reference
          expect(candLit.inv.visiblePixels.mainPassDepthVerified).toBe(true);
          expect(candLit.inv.visiblePixels.mainDepthUnmatchedPixels).toBe(0);
          expect(candLit.inv.visiblePixels.mainPassOmittedPixels).toBe(0);
          const rawDepthDiff = computeRawFloat32DepthDiffStats(
            refDeferredLit.routingRgba as Uint8Array,
            candLit.routingRgba as Uint8Array,
            houseMask,
            width,
            height,
          );
          expect(rawDepthDiff.maxAbsDepthDiffInsideMask).toBeLessThan(1e-4);
          expect(rawDepthDiff.maxAbsDepthDiff).toBeLessThan(1e-4);

          // 2. Final Lit Color + R15 falsifiable side-lit CSM shadow receiver verification
          expect(
            computeMaskedRgbMae(refDeferredLit.pixels, candLit.pixels, houseMask).mae,
          ).toBeLessThan(0.012);
          const fullMask = new Uint8Array(width * height).fill(1);
          expect(
            computeMaskedRgbMae(refDeferredLit.pixels, candLit.pixels, fullMask).mae,
          ).toBeLessThan(0.012);
          expect(
            computeMaskedRgbMae(refDeferredLit.pixels, candLit.pixels, shadowReceiverMask).mae,
          ).toBeLessThan(0.012);

          expect(
            countMissingShadowPixelsOnMask(
              candShadowOff.pixels,
              candLit.pixels,
              shadowReceiverMask,
              width,
              height,
            ),
          ).toBe(0);
          expect(
            countMissingShadowPixelsOnMask(
              candShadowOff.pixels,
              candShadowOff.pixels,
              shadowReceiverMask,
              width,
              height,
            ),
          ).toBe(shadowReceiverPixels);

          // 3. Verify non-zero batch index & multi-submesh draw records in SceneGeometryInventory
          const h1Obj = candLit.inv.objects.find((o) => o.objectKey === `entity:${Number(house1)}`);
          const h2Obj = candLit.inv.objects.find((o) => o.objectKey === `entity:${Number(house2)}`);
          const expectedPath = pathCfg.vb ? 'cluster-lod-vb' : 'cluster-lod-gbuffer';
          expect(h1Obj?.actualPath).toBe(expectedPath);
          expect(h2Obj?.actualPath).toBe(expectedPath);
          expect(h1Obj?.drawRecords).toHaveLength(2);
          expect(h2Obj?.drawRecords).toHaveLength(2);
          const h2Slots = (h2Obj?.drawRecords ?? []).map((r) => r.batchSlot);
          expect(h2Slots[0]).toBeGreaterThan(0);
          expect(h2Slots[1]).toBe((h2Slots[0] ?? 0) + 1);

          // 4. R15: Explicitly assert both requested rasterMode and actual device rasterMode (isolating automatic manual-index fallback when supportsPrimitiveIndex is false)
          if (pathCfg.vb) {
            const vbDiag = host.renderer.getVisibilityBufferDiagnostics();
            expect(vbDiag?.active).toBe(true);
            expect(vbDiag?.rasterMode).toBe(
              resolveExpectedDeviceVbRasterMode(
                pathCfg.requestedRaster,
                vbDiag?.actualLimits.supportsPrimitiveIndex === true,
              ),
            );
            expect(vbDiag?.finalBinCount).toBeGreaterThanOrEqual(3);
            expect(
              computeMaskedRgbMae(
                refVbFull.gbufNormalBytes as Uint8Array,
                candLit.gbufNormalBytes as Uint8Array,
                houseMask,
              ).mae,
            ).toBeLessThan(0.005);
            expect(
              computeMaskedRgbMae(
                refVbFull.gbufAlbedoBytes as Uint8Array,
                candLit.gbufAlbedoBytes as Uint8Array,
                houseMask,
              ).mae,
            ).toBeLessThan(0.005);

            const matBins = await captureView({
              mode: 'visibility-material-bins',
              clusterLod: true,
              visibilityBuffer: true,
              forceManualIndexRaster: pathCfg.manual,
            });
            const h1WallBin = meanHouseWallBandRgb(
              matBins.pixels,
              houseMask,
              width,
              height,
              'left',
            );
            const h2WallBin = meanHouseWallBandRgb(
              matBins.pixels,
              houseMask,
              width,
              height,
              'right',
            );
            const binDelta =
              Math.abs(h1WallBin[0] - h2WallBin[0]) +
              Math.abs(h1WallBin[1] - h2WallBin[1]) +
              Math.abs(h1WallBin[2] - h2WallBin[2]);
            expect(binDelta).toBeGreaterThan(0.05);
          }
        }

        // 5. Verify distinct instance slot colors BEFORE live swap using exact submesh-0 wall & submesh-1 roof objectId masks!
        const beforeSwap = await captureView({
          mode: 'lit',
          clusterLod: true,
          visibilityBuffer: true,
          withRouting: true,
        });
        const h1WallObjId = host.ecsSource.getEntityRenderObjectId(house1 as EntityHandle, 0) ?? -1;
        const h1RoofObjId = host.ecsSource.getEntityRenderObjectId(house1 as EntityHandle, 1) ?? -1;
        const h2WallObjId = host.ecsSource.getEntityRenderObjectId(house2 as EntityHandle, 0) ?? -1;
        const h2RoofObjId = host.ecsSource.getEntityRenderObjectId(house2 as EntityHandle, 1) ?? -1;
        const h1WallMask = buildObjectIdPixelMask(
          beforeSwap.routingRgba as Uint8Array,
          width,
          height,
          h1WallObjId,
        );
        const h1RoofMask = buildObjectIdPixelMask(
          beforeSwap.routingRgba as Uint8Array,
          width,
          height,
          h1RoofObjId,
        );
        const h2WallMask = buildObjectIdPixelMask(
          beforeSwap.routingRgba as Uint8Array,
          width,
          height,
          h2WallObjId,
        );
        const h2RoofMask = buildObjectIdPixelMask(
          beforeSwap.routingRgba as Uint8Array,
          width,
          height,
          h2RoofObjId,
        );
        expect(h1WallMask.reduce((a, b) => a + b, 0)).toBeGreaterThan(200);
        expect(h1RoofMask.reduce((a, b) => a + b, 0)).toBeGreaterThan(200);
        expect(h2WallMask.reduce((a, b) => a + b, 0)).toBeGreaterThan(200);
        expect(h2RoofMask.reduce((a, b) => a + b, 0)).toBeGreaterThan(200);

        const h1WallBefore = meanMaskRgb(beforeSwap.pixels, h1WallMask);
        const h1RoofBefore = meanMaskRgb(beforeSwap.pixels, h1RoofMask);
        const h2WallBefore = meanMaskRgb(beforeSwap.pixels, h2WallMask);
        const h2RoofBefore = meanMaskRgb(beforeSwap.pixels, h2RoofMask);
        expect(h1WallBefore[0]).toBeGreaterThan(h1WallBefore[2] * 1.8);
        expect(h1RoofBefore[2]).toBeGreaterThan(h1RoofBefore[0] * 1.8);
        expect(h2WallBefore[2]).toBeGreaterThan(h2WallBefore[0] * 1.8);
        expect(h2RoofBefore[0]).toBeGreaterThan(h2RoofBefore[2] * 1.8);

        // 6. Live swap House 2's MeshRenderer.materials to [goldMat, blueRoofMat] -> immediate effect on both slots, zero bleed to House 1!
        world.set(house2, MeshRenderer, { materials: [goldMat, blueRoofMat] }).unwrap();
        for (const vb of [false, true]) {
          const afterSwap = await captureView({
            mode: 'lit',
            clusterLod: true,
            visibilityBuffer: vb,
          });
          const h1WallAfter = meanMaskRgb(afterSwap.pixels, h1WallMask);
          const h1RoofAfter = meanMaskRgb(afterSwap.pixels, h1RoofMask);
          const h2WallAfter = meanMaskRgb(afterSwap.pixels, h2WallMask);
          const h2RoofAfter = meanMaskRgb(afterSwap.pixels, h2RoofMask);
          expect(Math.abs(h1WallAfter[0] - h1WallBefore[0])).toBeLessThan(0.01);
          expect(Math.abs(h1WallAfter[2] - h1WallBefore[2])).toBeLessThan(0.01);
          expect(Math.abs(h1RoofAfter[0] - h1RoofBefore[0])).toBeLessThan(0.01);
          expect(Math.abs(h1RoofAfter[2] - h1RoofBefore[2])).toBeLessThan(0.01);
          expect(h2WallAfter[0]).toBeGreaterThan(h2WallBefore[0] * 1.8);
          expect(h2WallAfter[1]).toBeGreaterThan(h2WallBefore[1] * 1.5);
          expect(h2WallAfter[2]).toBeLessThan(h2WallAfter[1]);
          expect(h2RoofAfter[2]).toBeGreaterThan(h2RoofAfter[0] * 1.8);
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('synchronizes single-instance overflow fallback across all material sections with zero double-draw while keeping sibling multi-material instances clustered', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 256,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const width = 160;
        const height = 112;
        const { ordinaryHouse, clusteredHouse } = buildMultiMaterialHouseAssets();
        const fullHouseTris = Math.floor((ordinaryHouse.indices?.length ?? 0) / 3);

        const wallMat = assets
          .create(Materials.standard({ baseColor: [0.86, 0.22, 0.18, 1], roughness: 0.7 }))
          .unwrap();
        const roofMat = assets
          .create(Materials.standard({ baseColor: [0.18, 0.36, 0.88, 1], roughness: 0.6 }))
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.of(0, 2.2, 6.5) },
            },
            {
              component: Camera,
              data: perspective({ fov: Math.PI / 3, aspect: width / height, near: 0.2, far: 120 }),
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.3, -0.9, -0.3]),
              color: new Float32Array([1, 1, 1]),
              intensity: 2.4,
              castShadow: false,
            },
          })
          .unwrap();

        const ordHandle = assets.create(ordinaryHouse).unwrap();
        const clodHandle = assets.create(clusteredHouse).unwrap();

        // Near house at z = 0 (selects fine clusters -> high index count); Far house at z = -26 (selects coarse clusters -> low index count)
        const nearHouse = world
          .spawn(
            { component: Name, data: { value: 'near-overflow-house' } },
            { component: Transform, data: { pos: Float32Array.of(-1.8, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: ordHandle } },
            { component: MeshRenderer, data: { materials: [wallMat, roofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const farHouse = world
          .spawn(
            { component: Name, data: { value: 'far-clustered-house' } },
            { component: Transform, data: { pos: Float32Array.of(6.5, 0, -26) } },
            { component: MeshFilter, data: { assetHandle: ordHandle } },
            { component: MeshRenderer, data: { materials: [roofMat, wallMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        let ticket = 5200;
        let frameId = 0;
        const renderRouting = async (outputCapacityOverride?: number) => {
          frameId += 1;
          const rt = ++ticket;
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: false,
              antiAliasing: 'none',
              clusterLod: {
                enabled: true,
                targetPixelsPerEdge: 1.5,
                ...(outputCapacityOverride !== undefined ? { outputCapacityOverride } : {}),
              },
              geometryRoutingReadbackTicketId: rt,
            })
            .unwrap();
          const receiptKey = { frameId, deviceGeneration: 1, graphGeneration: 1 };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const rb = (await host.readbackTicket(rt)).unwrap();
          const routingPixels = decodeGeometryRoutingPixelReadback(rb.pixels, rb.width, rb.height);
          await host.resolveReceiptGeometryRoutingObservation({ ...receiptKey, routingPixels });
          await kernel.onSubmittedWorkDone();
          return {
            rawHits: extractRawUnpatchedRoutingHitCounts(rb.pixels, rb.width, rb.height),
            inv: host.getSceneGeometryInventory({ world, receipt: receiptKey }),
          };
        };

        // 1. Ordinary reference single-layer mask (exclude self-overlapping back/roof pixels where ordinary hit != 1)
        const refOrd = await renderRouting();
        const singleLayerMask = new Uint8Array(width * height);
        for (let p = 0; p < singleLayerMask.length; p++) {
          if ((refOrd.rawHits[p] ?? 0) === 1) singleLayerMask[p] = 1;
        }

        // 2. Switch both to Cluster LOD without artificial cap to read exact selected index counts
        world.set(nearHouse, MeshFilter, { assetHandle: clodHandle }).unwrap();
        world.set(farHouse, MeshFilter, { assetHandle: clodHandle }).unwrap();
        const baselineClod = await renderRouting();
        const nearBase = baselineClod.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(nearHouse)}`,
        );
        const farBase = baselineClod.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(farHouse)}`,
        );
        const nearSelectedIndices = (nearBase?.cost.submittedTriangles ?? 0) * 3;
        const farSelectedIndices = (farBase?.cost.submittedTriangles ?? 0) * 3;
        expect(nearSelectedIndices).toBeGreaterThan(farSelectedIndices + 60);

        // 3. Set outputCapacityOverride strictly between farSelectedIndices and nearSelectedIndices!
        const tightCap = Math.floor((nearSelectedIndices + farSelectedIndices) * 0.5);
        const overflowSnap = await renderRouting(tightCap);
        const nearObj = overflowSnap.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(nearHouse)}`,
        );
        const farObj = overflowSnap.inv.objects.find(
          (o) => o.objectKey === `entity:${Number(farHouse)}`,
        );

        // Near house overflowed atomically across BOTH material sections (0 selected, exact full fallback)
        expect(nearObj?.actualPath).toBe('fallback-ordinary');
        expect(nearObj?.cost.submittedTriangles).toBe(fullHouseTris);
        expect(nearObj?.drawRecords).toHaveLength(2);
        for (const rec of nearObj?.drawRecords ?? []) {
          expect(rec.drawKind).toBe('cluster-fallback-indirect');
          expect(rec.triangleCount).toBeGreaterThan(0);
        }

        // Sibling far house in the SAME batch remained clustered with 0 fallback!
        expect(farObj?.actualPath).toBe('cluster-lod-gbuffer');
        expect(farObj?.cost.submittedTriangles).toBeGreaterThan(0);
        expect(farObj?.drawRecords).toHaveLength(2);
        for (const rec of farObj?.drawRecords ?? []) {
          expect(rec.drawKind).toBe('cluster-selected-indirect');
          expect(rec.triangleCount).toBeGreaterThan(0);
        }

        // Verify zero selected+fallback double-draw on the overflowed near house!
        let doubleDrawOnSingleLayerPixels = 0;
        let missingHoleOnLeftHalf = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < Math.floor(width * 0.55); x++) {
            const p = y * width + x;
            if ((singleLayerMask[p] ?? 0) === 1) {
              const h = overflowSnap.rawHits[p] ?? 0;
              const ordH = refOrd.rawHits[p] ?? 0;
              if (h > ordH) doubleDrawOnSingleLayerPixels += 1;
              if (h === 0) missingHoleOnLeftHalf += 1;
            }
          }
        }
        expect(doubleDrawOnSingleLayerPixels).toBe(0);
        expect(missingHoleOnLeftHalf).toBe(0);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('isolates custom incompatible materials (VB dpdx trigger without VB sample mixing, per-instance deform_vertex / alpha-clip, and unknown .clod version) while preserving ordinary, manual LOD, and standalone VB paths', async () => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 256,
      }).unwrap();

      try {
        const { assets, registerCustomMaterial } = createShaderAwareRegistry({
          's04_test::dpdx_roof': DPDX_ROOF_SURFACE_WGSL,
          's04_test::deform_roof': DEFORM_ROOF_SURFACE_WGSL,
        });
        const world = new World({ assets });
        await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

        const width = 160;
        const height = 112;
        const { ordinaryHouse, clusteredHouse } = buildMultiMaterialHouseAssets();

        const wallMat = assets
          .create(Materials.standard({ baseColor: [0.85, 0.2, 0.18, 1], roughness: 0.7 }))
          .unwrap();
        const roofMat = assets
          .create(Materials.standard({ baseColor: [0.18, 0.36, 0.88, 1], roughness: 0.6 }))
          .unwrap();
        const dpdxRoofMat = registerCustomMaterial(
          Materials.standard({ surfaceModule: 's04_test::dpdx_roof', parameters: [], values: {} }),
        );
        const deformRoofMat = registerCustomMaterial(
          Materials.standard({
            surfaceModule: 's04_test::deform_roof',
            parameters: [],
            values: {},
          }),
        );
        const alphaClipRoofMat = assets
          .create(
            Materials.standard({
              baseColor: [0.2, 0.8, 0.3, 1],
              alphaMode: 'mask',
              alphaCutoff: 0.5,
            }),
          )
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(0, 2.5, 9.0) } },
            {
              component: Camera,
              data: perspective({ fov: Math.PI / 3, aspect: width / height, near: 0.2, far: 80 }),
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.3, -0.9, -0.3]),
              color: new Float32Array([1, 1, 1]),
              intensity: 2.5,
              castShadow: false,
            },
          })
          .unwrap();

        const clodHandle = assets.create(clusteredHouse).unwrap();
        const ordBoxMesh = {
          ...createBoxGeometry(1.0, 1.0, 1.0).unwrap(),
          geometryProvenance: {
            assetLabel: 'plain_ordinary_box',
            category: 'prop',
            ordinaryReason: 'intentional-ordinary-prop',
          },
        };
        const ordBoxHandle = assets.create(ordBoxMesh).unwrap();

        const lodCoarseHandle = assets.create(createBoxGeometry(0.9, 0.9, 0.9).unwrap()).unwrap();
        const manualLodMesh: MeshAsset = {
          ...createBoxGeometry(1.1, 1.1, 1.1).unwrap(),
          lods: [{ mesh: lodCoarseHandle, screenSize: 0.15 }],
          geometryProvenance: {
            assetLabel: 'manual_discrete_lod_box',
            category: 'prop',
            ordinaryReason: 'manual-lod-chain',
          },
        };
        const manualLodHandle = assets.create(manualLodMesh).unwrap();

        const badVersionBytes = clusteredHouse.clusterLod?.slice() as Uint8Array;
        new DataView(
          badVersionBytes.buffer,
          badVersionBytes.byteOffset,
          badVersionBytes.byteLength,
        ).setUint32(4, 99, true);
        const badVersionHandle = assets
          .create({
            ...ordinaryHouse,
            clusterLod: badVersionBytes,
            geometryProvenance: { assetLabel: 'bad_v99_clod_house', category: 'building' },
          })
          .unwrap();

        const house1 = world
          .spawn(
            { component: Name, data: { value: 'house-1-clean-clod' } },
            { component: Transform, data: { pos: Float32Array.of(-3.0, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: clodHandle } },
            { component: MeshRenderer, data: { materials: [wallMat, roofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const house2 = world
          .spawn(
            { component: Name, data: { value: 'house-2-custom-roof' } },
            { component: Transform, data: { pos: Float32Array.of(0.2, 0, 0) } },
            { component: MeshFilter, data: { assetHandle: clodHandle } },
            { component: MeshRenderer, data: { materials: [wallMat, dpdxRoofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const ordEntity = world
          .spawn(
            { component: Name, data: { value: 'ordinary-prop' } },
            { component: Transform, data: { pos: Float32Array.of(3.1, 0.5, 0) } },
            { component: MeshFilter, data: { assetHandle: ordBoxHandle } },
            { component: MeshRenderer, data: { materials: [wallMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const manualLodEntity = world
          .spawn(
            { component: Name, data: { value: 'manual-lod-prop' } },
            { component: Transform, data: { pos: Float32Array.of(3.1, 2.0, 0) } },
            { component: MeshFilter, data: { assetHandle: manualLodHandle } },
            { component: MeshRenderer, data: { materials: [roofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const badClodEntity = world
          .spawn(
            { component: Name, data: { value: 'unknown-version-clod-house' } },
            { component: Transform, data: { pos: Float32Array.of(-3.0, 0, -4.5) } },
            { component: MeshFilter, data: { assetHandle: badVersionHandle } },
            { component: MeshRenderer, data: { materials: [wallMat, roofMat] } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        let frameId = 0;
        let ticket = 6100;
        const runStep = async (
          vb: boolean,
        ): Promise<ReturnType<KernelRenderHost['getSceneGeometryInventory']>> => {
          frameId += 1;
          const rt = ++ticket;
          propagateTransforms(world).unwrap();
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              compactGbuffer: true,
              visibilityBuffer: vb,
              antiAliasing: 'none',
              clusterLod: { enabled: true, targetPixelsPerEdge: 1.0 },
              geometryRoutingReadbackTicketId: rt,
            })
            .unwrap();
          const receiptKey = { frameId, deviceGeneration: 1, graphGeneration: 1 };
          host.captureSubmittedGeometryReceipt({
            ...receiptKey,
            width,
            height,
            world,
            captureGpuCounters: true,
          });
          const rb = (await host.readbackTicket(rt)).unwrap();
          const routingPixels = decodeGeometryRoutingPixelReadback(rb.pixels, rb.width, rb.height);
          await host.resolveReceiptGeometryRoutingObservation({ ...receiptKey, routingPixels });
          await kernel.onSubmittedWorkDone();
          return host.getSceneGeometryInventory({ world, receipt: receiptKey });
        };

        // Case A: dpdx roof on House 2 -> VB rejects whole view with explicit trigger, 0 VB samples, Cluster LOD stays active!
        const invDpdx = await runStep(true);
        const vbDiagDpdx = host.renderer.getVisibilityBufferDiagnostics();
        expect(vbDiagDpdx?.active).toBe(false);
        expect(vbDiagDpdx?.reason).toBe('implicit-derivative-or-untraceable-sample');
        expect(vbDiagDpdx?.rejection?.code).toBe('implicit-derivative-or-untraceable-sample');
        expect(vbDiagDpdx?.drawRowCount).toBe(0);
        expect(vbDiagDpdx?.finalBinCount).toBe(0);
        expect(invDpdx.submittedDraws.byActualPath['visibility-buffer']?.objects ?? 0).toBe(0);
        expect(invDpdx.submittedDraws.byActualPath['visibility-buffer']?.triangles ?? 0).toBe(0);

        const h2RoofObjId = host.ecsSource.getEntityRenderObjectId(house2 as EntityHandle, 1);
        expect(vbDiagDpdx?.trigger?.submeshIndex).toBe(1);
        expect(vbDiagDpdx?.trigger?.objectId).toBe(h2RoofObjId);
        expect(invDpdx.visibilityBufferFallbackTrigger?.objectId).toBe(h2RoofObjId);
        expect(invDpdx.visibilityBufferFallbackTrigger?.submeshIndex).toBe(1);

        // Both House 1 & House 2 remain on Cluster LOD; ordinary, manual LOD, and v99 fallback render cleanly
        expect(
          invDpdx.objects.find((o) => o.objectKey === `entity:${Number(house1)}`)?.actualPath,
        ).toBe('cluster-lod-gbuffer');
        expect(
          invDpdx.objects.find((o) => o.objectKey === `entity:${Number(house2)}`)?.actualPath,
        ).toBe('cluster-lod-gbuffer');
        expect(
          invDpdx.objects.find((o) => o.objectKey === `entity:${Number(ordEntity)}`)?.actualPath,
        ).toBe('ordinary-gbuffer');
        const manualLodObj = invDpdx.objects.find(
          (o) => o.objectKey === `entity:${Number(manualLodEntity)}`,
        );
        expect(manualLodObj?.actualPath).toBe('ordinary-gbuffer');
        expect(manualLodObj?.cost.submittedTriangles).toBe(12);
        const badObj = invDpdx.objects.find(
          (o) => o.objectKey === `entity:${Number(badClodEntity)}`,
        );
        expect(badObj?.actualPath).toBe('ordinary-gbuffer');
        expect(badObj?.reason).toContain('cluster-lod-version-unsupported');

        // Case B: deform_vertex on House 2 roof -> ONLY House 2 drops atomically to ordinary-mesh; House 1 stays Cluster LOD
        world.set(house2, MeshRenderer, { materials: [wallMat, deformRoofMat] }).unwrap();
        const invDeform = await runStep(false);
        expect(
          invDeform.objects.find((o) => o.objectKey === `entity:${Number(house1)}`)?.actualPath,
        ).toBe('cluster-lod-gbuffer');
        expect(
          invDeform.objects.find((o) => o.objectKey === `entity:${Number(house2)}`)?.actualPath,
        ).toBe('ordinary-gbuffer');

        // Case C: alpha-clip on House 2 roof -> ONLY House 2 drops atomically to ordinary-mesh; House 1 stays Cluster LOD
        world.set(house2, MeshRenderer, { materials: [wallMat, alphaClipRoofMat] }).unwrap();
        const invMask = await runStep(false);
        expect(
          invMask.objects.find((o) => o.objectKey === `entity:${Number(house1)}`)?.actualPath,
        ).toBe('cluster-lod-gbuffer');
        expect(
          invMask.objects.find((o) => o.objectKey === `entity:${Number(house2)}`)?.actualPath,
        ).toBe('ordinary-gbuffer');

        // Case D: restore standard roof on House 2 -> standalone VB + multi-material Cluster LOD both active together!
        world.set(house2, MeshRenderer, { materials: [roofMat, wallMat] }).unwrap();
        const invRecovered = await runStep(true);
        expect(host.renderer.getVisibilityBufferDiagnostics()?.active).toBe(true);
        expect(invRecovered.visibilityBufferFallbackTrigger).toBeUndefined();
        expect(
          invRecovered.objects.find((o) => o.objectKey === `entity:${Number(house1)}`)?.actualPath,
        ).toBe('cluster-lod-vb');
        expect(
          invRecovered.objects.find((o) => o.objectKey === `entity:${Number(house2)}`)?.actualPath,
        ).toBe('cluster-lod-vb');
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);
