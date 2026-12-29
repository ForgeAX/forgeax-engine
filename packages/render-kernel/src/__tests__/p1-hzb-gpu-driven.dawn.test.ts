// End-to-end Dawn GPU verification for P1 HZB Occlusion Pyramid + GPU-Driven Compute Culling:
// 1. Reverse-Z HZB mip pyramid construction matches exact conservative NPOT min-depth reduction across all mips.
// 2. Two-phase GPU frustum + HZB occlusion culling visibly culls occluded objects while preserving visible
//    objects and recovering disoccluded objects on moving cameras with zero 1-frame popping / false-cull artifacts.
// 3. Indirect draw path respects WebGPU §22.4 `firstInstanceIndirect` capability gate and `trimPoolTextures()`
//    memory reclamation + clean recovery.

import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  computeHzbPyramidBytes,
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  reduceReverseZHzbLevelCpu,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeBoxGeometry(halfX: number, halfY: number, halfZ: number) {
  const faces: readonly {
    readonly n: readonly [number, number, number];
    readonly c: readonly (readonly [number, number, number])[];
  }[] = [
    {
      n: [0, 0, 1],
      c: [
        [-halfX, -halfY, halfZ],
        [halfX, -halfY, halfZ],
        [halfX, halfY, halfZ],
        [-halfX, halfY, halfZ],
      ],
    },
    {
      n: [0, 0, -1],
      c: [
        [halfX, -halfY, -halfZ],
        [-halfX, -halfY, -halfZ],
        [-halfX, halfY, -halfZ],
        [halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, 1, 0],
      c: [
        [-halfX, halfY, halfZ],
        [halfX, halfY, halfZ],
        [halfX, halfY, -halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, -1, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, -halfY, halfZ],
        [-halfX, -halfY, halfZ],
      ],
    },
    {
      n: [1, 0, 0],
      c: [
        [halfX, -halfY, halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, halfY, -halfZ],
        [halfX, halfY, halfZ],
      ],
    },
    {
      n: [-1, 0, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [-halfX, -halfY, halfZ],
        [-halfX, halfY, halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
  ];
  const pos: number[] = [];
  const norm: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    if (face === undefined) continue;
    const base = f * 4;
    for (const p of face.c) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return {
    vertices: packKernelMeshVertices(pos, norm, uvs),
    indices: new Uint16Array(idx),
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function makeCameraMats(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov: number,
  aspect: number,
  near: number,
  far: number,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const vp = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(fov, aspect, near, far, proj);
  kernelMat4Multiply(proj, view, vp);
  return { view, proj, vp };
}

async function createDawnKernel(options?: {
  readonly disableIndirectFirstInstance?: boolean | undefined;
}) {
  const kernel = await createOwnedHeadlessKernel(undefined, options);
  return { kernel };
}

// Each read through wgpu's WebGPU backend walks the entire feature set across WASM.
function expectNoFeatureReads(device: GPUDevice | undefined, render: () => void): void {
  if (!device) throw new Error('Expected the kernel WebGPU device');
  const descriptor = Object.getOwnPropertyDescriptor(device, 'features');
  const features = device.features;
  let reads = 0;
  Object.defineProperty(device, 'features', {
    configurable: true,
    get() {
      reads++;
      return features;
    },
  });
  try {
    render();
    expect(reads).toBe(0);
  } finally {
    if (descriptor) Object.defineProperty(device, 'features', descriptor);
    else Reflect.deleteProperty(device, 'features');
  }
}

function countRedPixels(pixels: Uint8Array, width: number, height: number): number {
  let count = 0;
  for (let i = 0; i < width * height; i++) {
    const r = pixels[i * 4] ?? 0;
    const g = pixels[i * 4 + 1] ?? 0;
    const b = pixels[i * 4 + 2] ?? 0;
    if (r > 140 && r > g + 60 && r > b + 60) count += 1;
  }
  return count;
}

function countBluePixels(pixels: Uint8Array, width: number, height: number): number {
  let count = 0;
  for (let i = 0; i < width * height; i++) {
    const r = pixels[i * 4] ?? 0;
    const g = pixels[i * 4 + 1] ?? 0;
    const b = pixels[i * 4 + 2] ?? 0;
    if (b > 140 && b > r + 60 && b > g + 60) count += 1;
  }
  return count;
}

describe('P1 HZB Occlusion Pyramid & GPU-Driven Compute Culling (Dawn GPU)', () => {
  it('P1-1: Reverse-Z HZB depth pyramid matches exact conservative NPOT min-depth reduction across all mips', async () => {
    const { kernel } = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const wallGeo = makeBoxGeometry(1.2, 1.2, 0.25);
      renderer
        .ensureMesh({ key: 'wall', vertices: wallGeo.vertices, indices: wallGeo.indices })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-wall',
          baseColor: [0.2, 0.4, 0.9, 1],
          emissive: [0.2, 0.4, 0.9],
          roughness: 0.7,
          metallic: 0.0,
        })
        .unwrap();

      // Deliberately odd NPOT dimensions (95x63 -> 47x31 -> 23x15 -> 11x7 -> 5x3 -> 2x1 -> 1x1).
      const W = 95;
      const H = 63;
      const { view, proj, vp } = makeCameraMats([0, 0, 5], [0, 0, 0], Math.PI / 3, W / H, 0.1, 40);

      renderer
        .renderFrame({
          width: W,
          height: H,
          deferredPath: true,
          occlusionCulling: true,
          camera: {
            view,
            proj,
            viewProj: vp,
            position: [0, 0, 5],
            near: 0.1,
            far: 40,
            exposure: 1.0,
            clearColor: [0.02, 0.02, 0.04, 1],
          },
          lights: [],
          ambient: { color: [1, 1, 1], intensity: 0.6 },
          objects: [
            {
              entityId: 1,
              meshKey: 'wall',
              materialKey: 'mat-wall',
              worldMatrix: translationMat4(0, 0, 0),
            },
          ],
        })
        .unwrap();

      const hzb = renderer.getHzbController();
      expect(hzb).toBeDefined();
      const info = hzb?.getPrevHzbInfo();
      expect(info).toEqual({ width: W, height: H, mipCount: 7 });

      const mip0 = await hzb?.readPrevHzbMip(0);
      expect(mip0).toBeDefined();
      if (mip0 === undefined) return;
      // Center pixel hits the wall (Reverse-Z depth > 0); corner pixel hits sky (depth === 0).
      const centerDepth = mip0.data[Math.floor(H / 2) * W + Math.floor(W / 2)] ?? 0;
      const cornerDepth = mip0.data[0] ?? 1;
      expect(centerDepth).toBeGreaterThan(0.01);
      expect(cornerDepth).toBe(0.0);

      // Verify EVERY coarse mip against exact conservative NPOT CPU min-depth reduction.
      let prevData = mip0.data;
      let prevW = mip0.width;
      let prevH = mip0.height;
      for (let m = 1; m < (info?.mipCount ?? 1); m++) {
        const mip = await hzb?.readPrevHzbMip(m);
        expect(mip).toBeDefined();
        if (mip === undefined) break;
        const expected = reduceReverseZHzbLevelCpu(prevData, prevW, prevH, mip.width, mip.height);
        expect(mip.data.length).toBe(expected.length);
        let maxAbsDiff = 0;
        for (let i = 0; i < expected.length; i++) {
          const diff = Math.abs((mip.data[i] as number) - (expected[i] as number));
          if (diff > maxAbsDiff) maxAbsDiff = diff;
        }
        expect(maxAbsDiff).toBeLessThan(1e-6);
        prevData = mip.data;
        prevW = mip.width;
        prevH = mip.height;
      }
      // Coarsest 1x1 mip must be 0.0 because sky exists in corners (conservative farthest bound).
      expect(prevData[0]).toBe(0.0);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('P1-2: GPU two-phase HZB occlusion culling culls occluded objects and recovers disoccluded objects on camera motion with zero popping', async () => {
    for (const deferredPath of [true, false]) {
      const { kernel } = await createDawnKernel();
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      try {
        const wallGeo = makeBoxGeometry(2.2, 2.2, 0.2);
        const targetGeo = makeBoxGeometry(0.65, 0.65, 0.2);
        renderer
          .ensureMesh({ key: 'wall', vertices: wallGeo.vertices, indices: wallGeo.indices })
          .unwrap();
        renderer
          .ensureMesh({ key: 'target', vertices: targetGeo.vertices, indices: targetGeo.indices })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mat-wall',
            baseColor: [0.0, 0.0, 1.0, 1],
            emissive: [0.0, 0.0, 1.2],
            roughness: 0.8,
            metallic: 0.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mat-hidden',
            baseColor: [1.0, 0.0, 0.0, 1],
            emissive: [1.2, 0.0, 0.0],
            roughness: 0.8,
            metallic: 0.0,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mat-offscreen',
            baseColor: [0.0, 1.0, 0.0, 1],
            emissive: [0.0, 1.2, 0.0],
            roughness: 0.8,
            metallic: 0.0,
          })
          .unwrap();

        const W = 96;
        const H = 96;
        const makeFrame = (
          eye: readonly [number, number, number],
          lookAt: readonly [number, number, number],
          opts: {
            readonly occlusionCulling: boolean;
            readonly geometryLane?: 'automatic' | 'direct';
            readonly readbackTicketId?: number;
          },
        ): KernelStandardFrameInput => {
          const { view, proj, vp } = makeCameraMats(eye, lookAt, Math.PI / 3, W / H, 0.1, 50);
          return {
            width: W,
            height: H,
            deferredPath,
            occlusionCulling: opts.occlusionCulling,
            geometryLane: opts.geometryLane,
            readbackTicketId: opts.readbackTicketId,
            camera: {
              view,
              proj,
              viewProj: vp,
              position: eye,
              near: 0.1,
              far: 50,
              exposure: 1.0,
              clearColor: [0.02, 0.02, 0.04, 1],
            },
            lights: [],
            objects: [
              // Large blue wall in front of camera
              {
                entityId: 1,
                meshKey: 'wall',
                materialKey: 'mat-wall',
                worldMatrix: translationMat4(0, 0, 0),
              },
              // Red target completely hidden behind the wall from [0, 0, 5]
              {
                entityId: 2,
                meshKey: 'target',
                materialKey: 'mat-hidden',
                worldMatrix: translationMat4(0, 0, -2.5),
              },
              // Green box far outside the frustum
              {
                entityId: 3,
                meshKey: 'target',
                materialKey: 'mat-offscreen',
                worldMatrix: translationMat4(30, 0, 0),
              },
            ],
          };
        };

        const frontEye = [0, 0, 5] as const;
        const frontLook = [0, 0, 0] as const;
        // Side camera orbits around the wall so the red box at (0, 0, -2.5) is completely unobstructed!
        const sideEye = [5.5, 0, -2.5] as const;
        const sideLook = [0, 0, -2.5] as const;

        // Frame 1 (Cold Start): prevHzb invalid -> early draws conservatively; zero late occlusions.
        renderer
          .renderFrame(
            makeFrame(frontEye, frontLook, { occlusionCulling: true, readbackTicketId: 1 }),
          )
          .unwrap();
        const hzb = renderer.getHzbController();
        expect(hzb).toBeDefined();
        const c1 = await hzb?.readCullCounters();
        const px1 = (await renderer.readbackTicket(1)).unwrap().pixels;
        expect(c1?.earlyVisible).toBeGreaterThanOrEqual(2);
        expect(c1?.lateOccluded).toBe(0);
        expect(countBluePixels(px1, W, H)).toBeGreaterThan(2000);
        expect(countRedPixels(px1, W, H)).toBe(0);

        // Frame 2 (Stationary): hidden red box behind wall MUST be culled in BOTH early and late!
        expectNoFeatureReads(kernel.assets.nativeGpuDevice?.(), () => {
          renderer
            .renderFrame(
              makeFrame(frontEye, frontLook, { occlusionCulling: true, readbackTicketId: 2 }),
            )
            .unwrap();
        });
        const c2 = await hzb?.readCullCounters();
        const px2 = (await renderer.readbackTicket(2)).unwrap().pixels;
        expect(c2?.earlyCulled).toBeGreaterThanOrEqual(1);
        expect(c2?.lateOccluded).toBeGreaterThanOrEqual(1);
        expect(c2?.lateDisoccluded).toBe(0);
        expect(countBluePixels(px2, W, H)).toBeGreaterThan(2000);
        expect(countRedPixels(px2, W, H)).toBe(0);

        // Frame 3 (Camera Moves Suddenly to Expose Red Box):
        // Early culls red box via prevHzb, Late pass MUST disocclude and draw it on the VERY SAME frame!
        renderer
          .renderFrame(
            makeFrame(sideEye, sideLook, { occlusionCulling: true, readbackTicketId: 3 }),
          )
          .unwrap();
        const c3 = await hzb?.readCullCounters();
        const px3 = (await renderer.readbackTicket(3)).unwrap().pixels;
        expect(c3?.earlyCulled).toBeGreaterThanOrEqual(1);
        expect(c3?.lateDisoccluded).toBeGreaterThanOrEqual(1);
        const disoccludedRed = countRedPixels(px3, W, H);
        expect(disoccludedRed).toBeGreaterThan(100);

        // Compare Frame 3 against direct single-pass ground truth at the exact same side camera pose!
        renderer
          .renderFrame(
            makeFrame(sideEye, sideLook, {
              occlusionCulling: false,
              geometryLane: 'direct',
              readbackTicketId: 4,
            }),
          )
          .unwrap();
        const pxRef = (await renderer.readbackTicket(4)).unwrap().pixels;
        const refRed = countRedPixels(pxRef, W, H);
        expect(disoccludedRed).toBe(refRed);
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    }
  });

  it('P1-3: respects firstInstanceIndirect capability gate and trimPoolTextures() memory reclamation + recovery', async () => {
    // Request a real Dawn WebGPU device WITHOUT 'indirect-first-instance' feature so
    // WebGPU §22.4 indirect firstInstance validation is enforced natively by Dawn.
    const { kernel } = await createDawnKernel({ disableIndirectFirstInstance: true });
    expect(kernel.supportsIndirectFirstInstance()).toBe(false);
    expect(kernel.assets.nativeGpuDevice?.()?.features.has('indirect-first-instance')).toBe(false);
    const deviceErrors: string[] = [];
    const unsubErrors = kernel.onDeviceError((msg) => deviceErrors.push(msg));

    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const boxGeo = makeBoxGeometry(0.6, 0.6, 0.25);
      const wallGeo = makeBoxGeometry(2.0, 2.0, 0.2);
      renderer
        .ensureMesh({ key: 'box', vertices: boxGeo.vertices, indices: boxGeo.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'wall', vertices: wallGeo.vertices, indices: wallGeo.indices })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-a',
          baseColor: [0.0, 0.0, 1.0, 1],
          emissive: [0.0, 0.0, 1.2],
          roughness: 0.7,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-b',
          baseColor: [1.0, 0.0, 0.0, 1],
          emissive: [1.2, 0.0, 0.0],
          roughness: 0.7,
          metallic: 0.0,
        })
        .unwrap();

      const W = 64;
      const H = 64;
      const { view, proj, vp } = makeCameraMats([0, 0, 5], [0, 0, 0], Math.PI / 3, 1, 0.1, 40);
      const buildInput = (ticketId: number): KernelStandardFrameInput => ({
        width: W,
        height: H,
        deferredPath: true,
        occlusionCulling: true,
        readbackTicketId: ticketId,
        camera: {
          view,
          proj,
          viewProj: vp,
          position: [0, 0, 5],
          near: 0.1,
          far: 40,
          exposure: 1.0,
          clearColor: [0.02, 0.02, 0.04, 1],
        },
        lights: [],
        objects: [
          {
            entityId: 1,
            meshKey: 'box',
            materialKey: 'mat-a',
            worldMatrix: translationMat4(-1.0, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'box',
            materialKey: 'mat-b',
            worldMatrix: translationMat4(1.0, 0, 0),
          },
        ],
      });

      // Multi-draw scene with firstInstanceIndirect = false must render both objects cleanly without WebGPU errors!
      renderer.renderFrame(buildInput(1)).unwrap();
      expectNoFeatureReads(kernel.assets.nativeGpuDevice?.(), () => {
        expect(kernel.supportsIndirectFirstInstance()).toBe(false);
        renderer.renderFrame(buildInput(2)).unwrap();
      });
      const pxGated = (await renderer.readbackTicket(2)).unwrap().pixels;
      expect(countBluePixels(pxGated, W, H)).toBeGreaterThan(80);
      expect(countRedPixels(pxGated, W, H)).toBeGreaterThan(80);

      const hzb = renderer.getHzbController();
      expect(hzb).toBeDefined();
      const expectedPyramidBytes = 2 * computeHzbPyramidBytes(W, H);
      expect(hzb?.getPyramidMemoryBytes()).toBe(expectedPyramidBytes);
      expect(hzb?.isHistoryValid()).toBe(true);

      // trimPoolTextures() must reclaim persistent HZB pyramids + pool textures and reset history.
      const freedBytes = renderer.trimPoolTextures().unwrap();
      expect(freedBytes).toBeGreaterThanOrEqual(expectedPyramidBytes);
      expect(hzb?.getPyramidMemoryBytes()).toBe(0);
      expect(hzb?.isHistoryValid()).toBe(false);

      // Recovery frames after trimPoolTextures() must re-allocate cleanly and produce identical visual output.
      renderer.renderFrame(buildInput(3)).unwrap();
      const pxRecovered = (await renderer.readbackTicket(3)).unwrap().pixels;
      expect(hzb?.getPyramidMemoryBytes()).toBe(expectedPyramidBytes);
      expect(hzb?.isHistoryValid()).toBe(true);
      expect(countBluePixels(pxRecovered, W, H)).toBe(countBluePixels(pxGated, W, H));
      expect(countRedPixels(pxRecovered, W, H)).toBe(countRedPixels(pxGated, W, H));
      expect(deviceErrors).toEqual([]);
    } finally {
      unsubErrors();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
