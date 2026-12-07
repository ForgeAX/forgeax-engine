// Cube shadows from several point lights at once on a real device: each caster darkens the floor
// behind its own blocker, at a light index far past the first rows of the light table.

import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { describe, expect, it } from 'vitest';
import {
  createRenderKernel,
  type KernelStandardLightInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';

const SIZE = 512;
const FLOOR_HALF = 14;
const CAMERA_Z = 30;
const FOV = (40 * Math.PI) / 180;
const LIGHT_HEIGHT = 2;
const BLOCKER_HEIGHT = 1;
const BLOCKER_HALF = 0.3;
/** Light centres on the floor plane; far enough apart that neither reaches the other's patch. */
const CASTER_X = [-6, 0, 6] as const;
const RANGE = 4;
/** Unrelated lights ahead of the casters in the table, parked outside the picture. */
const FILLER_LIGHTS = 70;

const FLOOR_VERTS = packKernelMeshVertices(
  [
    -FLOOR_HALF,
    -FLOOR_HALF,
    0,
    FLOOR_HALF,
    -FLOOR_HALF,
    0,
    FLOOR_HALF,
    FLOOR_HALF,
    0,
    -FLOOR_HALF,
    FLOOR_HALF,
    0,
  ],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

// A two-sided plate, so the shadow pass keeps it whichever face it culls.
const B = BLOCKER_HALF;
const PLATE_VERTS = packKernelMeshVertices(
  [-B, -B, 0, B, -B, 0, B, B, 0, -B, B, 0, -B, -B, 0, -B, B, 0, B, B, 0, B, -B, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1],
  [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 0, 1, 1, 1, 1, 0],
);
const PLATE_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function translation(x: number, y: number, z: number): Float32Array {
  const m = new Float32Array(IDENTITY);
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

/**
 * Each plate sits half a metre to +x of its light and one metre below it, so its shadow lands
 * on the floor around one metre to +x of the light, clear of the plate as seen from above.
 */
const SHADOW_OFFSET_X = 1.1;
const LIT_OFFSET_X = -1.1;

function lights(casting: readonly boolean[]): KernelStandardLightInput[] {
  const out: KernelStandardLightInput[] = [];
  for (let i = 0; i < FILLER_LIGHTS; i++) {
    out.push({
      id: 1000 + i,
      kind: 'point',
      position: [-200 - i, 200, 1],
      color: [1, 1, 1],
      intensity: 1,
      range: 0.5,
      decay: 2,
    });
  }
  CASTER_X.forEach((x, i) => {
    out.push({
      id: i + 1,
      kind: 'point',
      position: [x, 0, LIGHT_HEIGHT],
      color: [1, 1, 1],
      intensity: 12,
      range: RANGE,
      decay: 2,
      castShadow: casting[i] === true,
    });
  });
  return out;
}

function pixelAt(
  pixels: Uint8Array | Uint8ClampedArray,
  viewProj: Float32Array,
  x: number,
  y: number,
): number {
  const m = viewProj;
  const cx = (m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[12] ?? 0);
  const cy = (m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[13] ?? 0);
  const cw = (m[3] ?? 0) * x + (m[7] ?? 0) * y + (m[15] ?? 1);
  const px = Math.round(((cx / cw) * 0.5 + 0.5) * SIZE - 0.5);
  const py = Math.round((1 - ((cy / cw) * 0.5 + 0.5)) * SIZE - 0.5);
  return pixels[(py * SIZE + px) * 4] ?? 0;
}

describe('standard renderer point-light cube shadows', () => {
  it('shadows each of several casting point lights behind its own blocker', async () => {
    const adapter = await webgpuRhi.requestAdapter();
    if (!adapter.ok) throw new Error(`adapter failed: ${adapter.error.message}`);
    const device = await adapter.value.requestDevice();
    if (!device.ok) throw new Error(`device failed: ${device.error.message}`);
    const kernel = (
      await createRenderKernel({
        device: device.value,
        createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
      })
    ).unwrap();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    try {
      renderer.ensureMesh({ key: 'floor', vertices: FLOOR_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer.ensureMesh({ key: 'plate', vertices: PLATE_VERTS, indices: PLATE_INDICES }).unwrap();
      renderer
        .ensureMaterial({ key: 'matte', baseColor: [1, 1, 1, 1], roughness: 1, metallic: 0 })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, CAMERA_Z], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective(FOV, 1, 0.1, 100, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const objects = [
        {
          entityId: 1,
          meshKey: 'floor',
          materialKey: 'matte',
          worldMatrix: IDENTITY,
          castShadow: false,
          receiveShadow: true,
        },
        ...CASTER_X.map((x, i) => ({
          entityId: 2 + i,
          meshKey: 'plate',
          materialKey: 'matte',
          worldMatrix: translation(x + 0.5, 0, BLOCKER_HEIGHT),
          castShadow: true,
          receiveShadow: false,
        })),
      ];

      const render = async (casting: readonly boolean[], ticket: number) => {
        renderer
          .renderFrame({
            width: SIZE,
            height: SIZE,
            camera: {
              viewProj,
              view,
              position: [0, 0, CAMERA_Z] as const,
              clearColor: [0, 0, 0, 1] as const,
              tonemap: 'none' as const,
              exposure: 1.0,
            },
            ambientColor: [0, 0, 0] as const,
            skylight: { skyColor: [0, 0, 0] as const, intensity: 0 },
            lights: lights(casting),
            objects,
            readbackTicketId: ticket,
          })
          .unwrap();
        return (await renderer.readbackTicket(ticket)).unwrap().pixels;
      };

      const expectPatches = (
        pixels: Uint8Array | Uint8ClampedArray,
        casting: readonly boolean[],
        label: string,
      ) => {
        CASTER_X.forEach((x, i) => {
          const lit = pixelAt(pixels, viewProj, x + LIT_OFFSET_X, 0);
          const behind = pixelAt(pixels, viewProj, x + SHADOW_OFFSET_X, 0);
          expect(lit, `${label} light ${i} open floor`).toBeGreaterThan(60);
          if (casting[i] === true) {
            expect(behind, `${label} light ${i} behind its plate`).toBeLessThan(lit * 0.25);
          } else {
            expect(behind, `${label} light ${i} behind its plate`).toBeGreaterThan(lit * 0.7);
          }
        });
      };

      // No caster: the floor behind every plate is as bright as the open side.
      expectPatches(await render([false, false, false], 9201), [false, false, false], 'none');
      // Three casters at once, each past the seventieth row of the light table.
      expectPatches(await render([true, true, true], 9202), [true, true, true], 'all');
      // Casters change between frames: slots are reassigned and the idle light stops shadowing.
      expectPatches(await render([false, true, true], 9203), [false, true, true], 'last two');
      expectPatches(await render([true, false, false], 9204), [true, false, false], 'first');
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
