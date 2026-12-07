// Local-light scalability acceptance on a real device: every light in a table far larger than
// the former 48-light view-uniform limit shades its own patch, through light-table changes.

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

const GRID = 16;
const SPACING = 1.25;
const RANGE = 0.6;
const HEIGHT = 0.35;
const SIZE = 512;
const FLOOR_HALF = 14;
const CAMERA_Z = 30;
const FOV = (40 * Math.PI) / 180;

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
const FLOOR_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function cellCenter(cell: number): readonly [number, number] {
  const cx = cell % GRID;
  const cy = Math.floor(cell / GRID);
  return [(cx - (GRID - 1) / 2) * SPACING, (cy - (GRID - 1) / 2) * SPACING];
}

/** Three channel bits from the light index; never all low, so every light is visible. */
function colorBits(light: number): readonly [boolean, boolean, boolean] {
  const code = (light % 7) + 1;
  return [(code & 1) !== 0, (code & 2) !== 0, (code & 4) !== 0];
}

/** Light `i` sits over cell `(i + shift) mod count`; ranges never overlap a neighbouring cell. */
function gridLights(count: number, shift: number): KernelStandardLightInput[] {
  const lights: KernelStandardLightInput[] = [];
  for (let i = 0; i < count; i++) {
    const [x, y] = cellCenter((i + shift) % (GRID * GRID));
    const bits = colorBits(i);
    lights.push({
      id: i + 1,
      kind: 'point',
      position: [x, y, HEIGHT],
      color: [bits[0] ? 1 : 0, bits[1] ? 1 : 0, bits[2] ? 1 : 0],
      intensity: 3,
      range: RANGE,
      decay: 2,
    });
  }
  return lights;
}

function pixelAt(
  pixels: Uint8Array | Uint8ClampedArray,
  viewProj: Float32Array,
  x: number,
  y: number,
): readonly [number, number, number] {
  const m = viewProj;
  const cx = (m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[12] ?? 0);
  const cy = (m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[13] ?? 0);
  const cw = (m[3] ?? 0) * x + (m[7] ?? 0) * y + (m[15] ?? 1);
  const px = Math.round(((cx / cw) * 0.5 + 0.5) * SIZE - 0.5);
  const py = Math.round((1 - ((cy / cw) * 0.5 + 0.5)) * SIZE - 0.5);
  const o = (py * SIZE + px) * 4;
  return [pixels[o] ?? 0, pixels[o + 1] ?? 0, pixels[o + 2] ?? 0];
}

describe('standard renderer local lights beyond the former fixed limit', () => {
  it('shades each of 256 point lights on its own patch and follows table changes', async () => {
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
      renderer.ensureMesh({ key: 'floor', vertices: FLOOR_VERTS, indices: FLOOR_INDICES }).unwrap();
      renderer
        .ensureMaterial({ key: 'matte', baseColor: [1, 1, 1, 1], roughness: 1, metallic: 0 })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, CAMERA_Z], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective(FOV, 1, 0.1, 100, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const frame = (lights: KernelStandardLightInput[], ticket: number) => ({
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
        lights,
        objects: [{ entityId: 1, meshKey: 'floor', materialKey: 'matte', worldMatrix: IDENTITY }],
        readbackTicketId: ticket,
      });

      const render = async (lights: KernelStandardLightInput[], ticket: number) => {
        renderer.renderFrame(frame(lights, ticket)).unwrap();
        return (await renderer.readbackTicket(ticket)).unwrap().pixels;
      };

      const expectLight = (
        pixels: Uint8Array | Uint8ClampedArray,
        light: number,
        cell: number,
        label: string,
      ) => {
        const [x, y] = cellCenter(cell);
        const rgb = pixelAt(pixels, viewProj, x, y);
        const bits = colorBits(light);
        for (let c = 0; c < 3; c++) {
          const value = rgb[c] ?? 0;
          if (bits[c]) expect(value, `${label} light ${light} channel ${c}`).toBeGreaterThan(90);
          else expect(value, `${label} light ${light} channel ${c}`).toBeLessThan(12);
        }
      };
      const expectDark = (pixels: Uint8Array | Uint8ClampedArray, cell: number, label: string) => {
        const [x, y] = cellCenter(cell);
        const rgb = pixelAt(pixels, viewProj, x, y);
        expect(Math.max(rgb[0], rgb[1], rgb[2]), `${label} cell ${cell}`).toBeLessThan(12);
      };

      // All 256 lights: every cell carries exactly its own light.
      const full = await render(gridLights(256, 0), 9101);
      for (let i = 0; i < 256; i++) expectLight(full, i, i, 'full');
      // Between four lights nothing reaches the floor.
      const [gx, gy] = cellCenter(0);
      const gap = pixelAt(full, viewProj, gx + SPACING / 2, gy + SPACING / 2);
      expect(Math.max(gap[0], gap[1], gap[2])).toBeLessThan(12);

      // Every light moves 37 cells: the tree is rebuilt and old cells hand over to new lights.
      const moved = await render(gridLights(256, 37), 9102);
      for (let i = 0; i < 256; i++) expectLight(moved, i, (i + 37) % 256, 'moved');

      // Shrinking the table removes the lights past the new end, wherever they were.
      const fewer = await render(gridLights(60, 37), 9103);
      for (let i = 0; i < 60; i++) expectLight(fewer, i, (i + 37) % 256, 'fewer');
      for (let i = 60; i < 256; i += 7) expectDark(fewer, (i + 37) % 256, 'fewer');

      // An empty table leaves the floor unlit and the walk well formed.
      const none = await render([], 9104);
      for (let cell = 0; cell < 256; cell += 5) expectDark(none, cell, 'none');

      // Growing back past the first capacity (and adding one unbounded light) still resolves.
      const mixed = gridLights(256, 0);
      mixed.splice(100, 0, {
        id: 9000,
        kind: 'directional',
        direction: [0, 0, -1],
        color: [0, 0, 1],
        intensity: 0.02,
      });
      const regrown = await render(mixed, 9105);
      // Cell 3 holds light 3 (code 4: blue only); cell 200 holds light 200 shifted to index 201.
      expectLight(regrown, 3, 3, 'regrown');
      const [fx, fy] = cellCenter(200);
      const far = pixelAt(regrown, viewProj, fx, fy);
      const bits = colorBits(200);
      expect(far[0], 'regrown light 200 red').toBeGreaterThan(bits[0] ? 90 : -1);
      expect(far[1], 'regrown light 200 green').toBeGreaterThan(bits[1] ? 90 : -1);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
