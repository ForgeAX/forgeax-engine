/// <reference types="@webgpu/types" />

import { describe, expect, it } from 'vitest';
import {
  DELTA_FLAG_BASELINE,
  DRAW_FLAG_INSTANCING,
  type MaterialId,
  type MeshId,
  OBJ_FLAG_VISIBLE,
  PASS_TAG_FORWARD_OPAQUE,
  type RenderObjectId,
  SORT_MATERIAL_PSO,
  TEXTURE_FORMAT_RGBA8_UNORM,
} from '../index.js';
import type { WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

// Position-only shader: pooled meshes are addressed through base vertex / first index.
const WGSL_GREEN = `
@vertex
fn vs_main(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 1.0, 0.0, 1.0);
}
`;

// Reads the vertex index: a pooled base vertex would shift it past each mesh's own range,
// so this pipeline must be served by an exact buffer offset instead.
const WGSL_VERTEX_INDEX = `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) in_range: u32,
};
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @builtin(vertex_index) idx: u32) -> VsOut {
  var o: VsOut;
  o.pos = vec4<f32>(pos, 1.0);
  o.in_range = select(0u, 1u, idx < 4u);
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(f32(in.in_range), 0.0, 1.0 - f32(in.in_range), 1.0);
}
`;

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SIZE = 32;
const VERTEX_LAYOUT = [
  { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as const }] },
];

async function ensureDawnWebGpu(): Promise<boolean> {
  if (SKIP_DAWN) return false;
  if (typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu) return true;
  try {
    const dawn = await import('@forgeax/engine-dawn-node');
    Object.defineProperty(globalThis, 'navigator', {
      value: { gpu: dawn.create([]) },
      configurable: true,
      writable: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** A quad spanning `[x0, x1]` horizontally and most of the target vertically. */
function quad(x0: number, x1: number): { vertices: Uint8Array; indices: Uint8Array } {
  const v = new Float32Array([x0, -0.8, 0.5, x1, -0.8, 0.5, x1, 0.8, 0.5, x0, 0.8, 0.5]);
  return {
    vertices: new Uint8Array(v.buffer),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer),
  };
}

function createQuad(kernel: WasmWgpuRenderKernel, x0: number, x1: number, label: string): MeshId {
  const { vertices, indices } = quad(x0, x1);
  return kernel.assets
    .createMesh({ vertexLayoutId: 1, vertexCount: 4, indexCount: 6, label }, vertices, indices)
    .unwrap();
}

describe('RenderKernel pooled mesh geometry on Dawn', () => {
  it('draws each pooled mesh from its own range through create, grow, destroy and reuse', async () => {
    if (!(await ensureDawnWebGpu())) return;
    const kernel = await createOwnedHeadlessKernel();
    try {
      const program = (code: string, label: string) =>
        kernel.assets
          .registerShaderProgram({
            code,
            layoutFamilyId: 1,
            colorFormats: ['rgba8unorm'],
            vertexBufferLayouts: VERTEX_LAYOUT,
            label,
          })
          .unwrap();
      const material = (shaderProgramId: ReturnType<typeof program>): MaterialId =>
        kernel.assets
          .createMaterial(
            { shaderProgramId, layoutFamilyId: 1, renderStateBits: 1, queue: 1000 },
            new Uint8Array(16),
          )
          .unwrap();
      const green = material(program(WGSL_GREEN, 'pooled-green'));
      const indexed = material(program(WGSL_VERTEX_INDEX, 'pooled-vertex-index'));

      // Three columns; each mesh covers only its own third of the target.
      const meshes: MeshId[] = [
        createQuad(kernel, -0.95, -0.45, 'left'),
        createQuad(kernel, -0.25, 0.25, 'center'),
        createQuad(kernel, 0.45, 0.95, 'right'),
      ];
      let revision = 0;
      let frame = 0;
      const render = async (materialId: MaterialId, live: readonly MeshId[]) => {
        const delta = kernel.beginSceneDelta();
        delta
          .reset(1, revision + 1, revision, revision === 0 ? DELTA_FLAG_BASELINE : 0)
          .upsertObjects(
            live.map((meshId, i) => ({
              objectId: (i + 1) as RenderObjectId,
              meshId,
              materialId,
              queue: 1000,
              objFlags: OBJ_FLAG_VISIBLE,
              localBoundsMin: [-1, -1, -1] as const,
              localBoundsMax: [1, 1, 1] as const,
            })),
          )
          .setTransforms(
            live.map((_, i) => i + 1),
            new Float32Array(live.flatMap(() => [...IDENTITY])),
          );
        kernel.commitSceneDelta(delta).unwrap();
        revision += 1;
        frame += 1;
        const rec = kernel.beginFrame(frame, SIZE, SIZE).unwrap();
        const cull = kernel.cull({ viewProj: IDENTITY, cameraPos: [0, 0, 0] }).unwrap();
        const color = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, SIZE, SIZE, 1, 1, 1, 0x11);
        rec.beginRenderPass({
          labelId: 1,
          colorAttachments: [{ texture: color, clearColor: [0, 0, 0, 1] }],
        });
        rec.drawRenderers({
          cullId: cull.cullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          queueMin: 0,
          queueMax: 2499,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
        });
        rec.endRenderPass();
        rec.requestReadback(color, frame);
        const receipt = kernel.submitFrame(rec).unwrap();
        expect(receipt.submittedDrawCount).toBe(live.length);
        const { pixels } = (await kernel.readbackTicket(frame)).unwrap();
        // Column centers at clip x = -0.7, 0 and 0.7, plus the two gaps between them.
        return [5, 10, 16, 21, 27].map((x) => {
          const o = (16 * SIZE + x) * 4;
          return [pixels[o], pixels[o + 1], pixels[o + 2]].join(',');
        });
      };
      const GREEN = '0,255,0';
      const IN_RANGE = '255,0,0';
      const CLEAR = '0,0,0';

      expect(await render(green, meshes)).toEqual([GREEN, CLEAR, GREEN, CLEAR, GREEN]);
      // Every mesh keeps vertex indices 0..3 under a vertex_index pipeline.
      expect(await render(indexed, meshes)).toEqual([IN_RANGE, CLEAR, IN_RANGE, CLEAR, IN_RANGE]);

      // Grow the center mesh beyond its range: it moves, the neighbours stay intact.
      const wide = new Float32Array([
        -0.25, -0.8, 0.5, 0.25, -0.8, 0.5, 0.25, 0.8, 0.5, -0.25, 0.8, 0.5,
        // Padding vertices that are never indexed.
        0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5,
      ]);
      kernel.assets.updateMeshVertices?.(meshes[1] as MeshId, new Uint8Array(wide.buffer)).unwrap();
      expect(await render(green, meshes)).toEqual([GREEN, CLEAR, GREEN, CLEAR, GREEN]);

      // Destroy the left mesh and create a new one that can reuse its range.
      kernel.assets.destroyMesh(meshes[0] as MeshId);
      const live = [createQuad(kernel, -0.45, -0.3, 'gap'), meshes[1], meshes[2]] as MeshId[];
      expect(await render(green, live)).toEqual([CLEAR, GREEN, GREEN, CLEAR, GREEN]);
      expect(await render(indexed, live)).toEqual([CLEAR, IN_RANGE, IN_RANGE, CLEAR, IN_RANGE]);
    } finally {
      kernel.dispose();
    }
  }, 60_000);

  // A handle carries a 12-bit generation; every bit of it must reach the pipeline lookup.
  it('draws with a shader program whose handle slot has been reused many times', async () => {
    if (!(await ensureDawnWebGpu())) return;
    const kernel = await createOwnedHeadlessKernel();
    try {
      const register = () =>
        kernel.assets
          .registerShaderProgram({
            code: WGSL_GREEN,
            layoutFamilyId: 1,
            colorFormats: ['rgba8unorm'],
            vertexBufferLayouts: VERTEX_LAYOUT,
            label: 'reused-slot',
          })
          .unwrap();
      const mesh = createQuad(kernel, -0.8, 0.8, 'quad');
      const drawn: string[] = [];
      // Each round retires the previous program, so the next one reuses its slot.
      for (let round = 1; round <= 40; round++) {
        const shaderProgramId = register();
        const materialId = kernel.assets
          .createMaterial(
            { shaderProgramId, layoutFamilyId: 1, renderStateBits: 1, queue: 1000 },
            new Uint8Array(16),
          )
          .unwrap();
        const delta = kernel.beginSceneDelta();
        delta
          .reset(1, round, round - 1, round === 1 ? DELTA_FLAG_BASELINE : 0)
          .upsertObjects([
            {
              objectId: 1 as RenderObjectId,
              meshId: mesh,
              materialId,
              queue: 1000,
              objFlags: OBJ_FLAG_VISIBLE,
              localBoundsMin: [-1, -1, -1] as const,
              localBoundsMax: [1, 1, 1] as const,
            },
          ])
          .setTransforms([1], new Float32Array(IDENTITY));
        kernel.commitSceneDelta(delta).unwrap();
        const rec = kernel.beginFrame(round, SIZE, SIZE).unwrap();
        const cull = kernel.cull({ viewProj: IDENTITY, cameraPos: [0, 0, 0] }).unwrap();
        const color = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, SIZE, SIZE, 1, 1, 1, 0x11);
        rec.beginRenderPass({
          labelId: 1,
          colorAttachments: [{ texture: color, clearColor: [0, 0, 0, 1] }],
        });
        rec.drawRenderers({
          cullId: cull.cullId,
          passTag: PASS_TAG_FORWARD_OPAQUE,
          queueMin: 0,
          queueMax: 2499,
          sortMode: SORT_MATERIAL_PSO,
          drawFlags: DRAW_FLAG_INSTANCING,
        });
        rec.endRenderPass();
        rec.requestReadback(color, round);
        kernel.submitFrame(rec).unwrap();
        const { pixels } = (await kernel.readbackTicket(round)).unwrap();
        const o = (16 * SIZE + 16) * 4;
        drawn.push([pixels[o], pixels[o + 1], pixels[o + 2]].join(','));
        kernel.assets.destroyMaterial(materialId);
        kernel.assets.destroyShaderProgram(shaderProgramId);
      }
      expect(drawn).toEqual(drawn.map(() => '0,255,0'));
    } finally {
      kernel.dispose();
    }
  }, 60_000);
});
