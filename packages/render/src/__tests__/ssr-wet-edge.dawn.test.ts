import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mat4, vec3 } from '@forgeax/engine-math';
import { expect, it } from 'vitest';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import { gbufferSource } from './standard-gbuffer.fixture';

/** Matches `struct View` byte size in `packages/shader/src/common.wgsl`. */
const VIEW_UNIFORM_BYTES = 1408;

const SIZE = 512;
const EYE = [0.35, 1.1, 5] as const;
const TARGET = [0, 0.4, 0] as const;
/** Thin pier standing on the wet floor: x and z half extent, height. */
const PIER = { half: 0.12, height: 4 } as const;

interface Ray {
  readonly origin: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
}

function pierEntry(ray: Ray): number {
  const lo = [-PIER.half, 0, -PIER.half];
  const hi = [PIER.half, PIER.height, PIER.half];
  let enter = -Infinity;
  let leave = Infinity;
  for (const axis of [0, 1, 2] as const) {
    const a = ((lo[axis] as number) - ray.origin[axis]) / ray.direction[axis];
    const b = ((hi[axis] as number) - ray.origin[axis]) / ray.direction[axis];
    enter = Math.max(enter, Math.min(a, b));
    leave = Math.min(leave, Math.max(a, b));
  }
  return enter > 1e-4 && enter < leave ? enter : Infinity;
}

/** Analytic oracle: does the mirror reflection at this floor pixel see the pier? */
function reflectsPier(inverse: Float32Array, x: number, y: number): boolean | undefined {
  const ndc = [((x + 0.5) / SIZE) * 2 - 1, 1 - ((y + 0.5) / SIZE) * 2];
  const point = (z: number) => {
    const v = [0, 1, 2, 3].map(
      (row) =>
        (inverse[row] as number) * (ndc[0] as number) +
        (inverse[4 + row] as number) * (ndc[1] as number) +
        (inverse[8 + row] as number) * z +
        (inverse[12 + row] as number),
    );
    return [0, 1, 2].map((i) => (v[i] as number) / (v[3] as number));
  };
  const far = point(0.5);
  const d = far.map((value, i) => value - (EYE[i] as number));
  const length = Math.hypot(...d);
  const direction = d.map((value) => value / length) as [number, number, number];
  const floor = direction[1] < 0 ? -EYE[1] / direction[1] : Infinity;
  if (!(floor < pierEntry({ origin: EYE, direction }))) return undefined;
  const hit = EYE.map((value, i) => value + direction[i] * floor) as [number, number, number];
  return Number.isFinite(
    pierEntry({ origin: hit, direction: [direction[0], -direction[1], direction[2]] }),
  );
}

/** Compare the traced mirror coverage with the analytic oracle, row by row. */
function edgeMetrics(words: Uint16Array, inv: Float32Array) {
  const oracle = new Int8Array(SIZE * SIZE).fill(-1);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) {
      const seen = reflectsPier(inv, x, y);
      if (seen !== undefined) oracle[y * SIZE + x] = seen ? 1 : 0;
    }
  // Half floats: 0x3800 is 0.5. The pier's red radiance traces to about 0.8.
  const traced01 = (x: number, y: number) => {
    const offset = (y * SIZE + x) * 4;
    return (words[offset + 3] ?? 0) >= 0x3800 && (words[offset] ?? 0) >= 0x3800 ? 1 : 0;
  };
  let interior = 0;
  let misses = 0;
  let exterior = 0;
  let falseHits = 0;
  const edgeErrors: number[] = [];
  for (let y = 1; y < SIZE - 1; y++) {
    let oracleEdge = -1;
    let tracedEdge = -1;
    for (let x = 1; x < SIZE - 1; x++) {
      const footprint = [-1, 0, 1].flatMap((dy) =>
        [-1, 0, 1].map((dx) => oracle[(y + dy) * SIZE + x + dx]),
      );
      const value = traced01(x, y);
      if (footprint.every((v) => v === 1)) {
        interior++;
        if (value === 0) misses++;
      }
      if (footprint.every((v) => v === 0)) {
        exterior++;
        if (value === 1) falseHits++;
      }
      if (oracleEdge < 0 && oracle[y * SIZE + x] === 1) oracleEdge = x;
      if (tracedEdge < 0 && value === 1 && oracle[y * SIZE + x] !== -1) tracedEdge = x;
    }
    if (oracleEdge >= 0) edgeErrors.push(tracedEdge < 0 ? SIZE : Math.abs(tracedEdge - oracleEdge));
  }
  return { interior, misses, exterior, falseHits, edgeErrors };
}

// A thin, tall pier over a near-mirror wet floor, traced by the production SSR
// kernel with the temporal mirror budget (24 jittered steps). The reflected
// pier edge must follow the analytic mirror image: no stair steps along the
// edge (the hit snapped to the march lattice), no columns from furthest-depth
// cells, and no lost edge pixels inside those cells.
it.each([
  1, 2, 3,
])('reflects a thin pier on a wet floor with a continuous edge (temporal phase %i)', async (phase) => {
  const compiler = await import(
    /* @vite-ignore */ new URL('../../../shader-compiler/dist/index.mjs', import.meta.url).href
  );
  const source = (name: string) =>
    readFileSync(resolve(`packages/shader/src/${name}.wgsl`), 'utf8');
  const compile = async (name: string, id: string) => {
    const result = await compiler.compileShader(source(name), {
      id,
      imports: {
        'forgeax_view::common': source('common'),
        'forgeax_pbr::gbuffer': gbufferSource,
        forgeax_scene_temporal: source('scene-temporal'),
        'forgeax_depth_pyramid::sample': source('depth-pyramid-sample'),
        'forgeax_ssr::ray': source('ssr-ray'),
      },
    });
    if (!result.ok) throw result.error;
    return result.value.wgsl;
  };
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  try {
    const half = SIZE / 2;
    const projection = mat4.create();
    const camera = mat4.create();
    const vp = mat4.create();
    const inverse = mat4.create();
    mat4.perspectiveReverseZ(projection, Math.PI / 3, 1, 0.1, 40);
    mat4.lookAt(camera, vec3.create(...EYE), vec3.create(...TARGET), vec3.create(0, 1, 0));
    mat4.multiply(vp, projection, camera);
    mat4.invert(inverse, vp);
    const values = new Float32Array(VIEW_UNIFORM_BYTES / 4);
    values.set(vp);
    values.set(EYE, 24);
    values.set(inverse, 44);
    values.set([0.1, 40, 0, 0], 228);
    values.set([30, 0.2, 0.6, 1], 236);
    // The Deferred TSR mirror budget the view owner uploads: 8 steps x 4 rays
    // (24 steps for a mirror ray), full-resolution trace, a temporal phase.
    values.set([1, 8, 4, phase], 324);
    const view = device.createBuffer({
      size: VIEW_UNIFORM_BYTES,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(view, 0, values);
    const vpBuffer = device.createBuffer({
      size: 64,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(vpBuffer, 0, Float32Array.from([...vp]));
    const sampled = GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_RENDER_ATTACHMENT;
    const depth = device.createTexture({
      size: [SIZE, SIZE],
      format: 'depth32float',
      usage: sampled,
    });
    const color = () =>
      device.createTexture({ size: [SIZE, SIZE], format: 'rgba16float', usage: sampled });
    const normal = device.createTexture({ size: [SIZE, SIZE], format: 'r32uint', usage: sampled });
    const radiance = color();
    const fallback = color();
    const temporal = color();
    const pyramid = device.createTexture({
      size: [half, half],
      mipLevelCount: 9,
      format: 'r32float',
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_STORAGE_BINDING,
    });
    const traced = device.createTexture({
      size: [SIZE, SIZE],
      format: 'rgba16float',
      usage: GPU_TEXTURE_USAGE_STORAGE_BINDING | GPU_TEXTURE_USAGE_COPY_SRC,
    });
    const reactive = device.createTexture({
      size: [SIZE, SIZE],
      format: 'r32float',
      usage: GPU_TEXTURE_USAGE_STORAGE_BINDING,
    });
    const f = (value: number) => value.toFixed(6);
    const seed = device.createShaderModule({
      code: `
${gbufferSource.replace(/^#define_import_path.*$/gm, '')}
@group(0) @binding(0) var<uniform> vp: mat4x4<f32>;
@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4<f32> {
 let p=array<vec2<f32>,3>(vec2<f32>(-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0));return vec4<f32>(p[i],0.0,1.0);
}
struct Out { @builtin(frag_depth) depth:f32, @location(0) normal:u32, @location(1) color:vec4<f32>, @location(2) fallback:vec4<f32>, @location(3) temporal:vec4<f32> };
fn unproject(ndc:vec2<f32>, z:f32)->vec3<f32> {
 let inv=mat4x4<f32>(${[...inverse].map(f).join(',')});
 let v=inv*vec4<f32>(ndc,z,1.0);return v.xyz/v.w;
}
@fragment fn fs(@builtin(position) p:vec4<f32>)->Out {
 let ndc=vec2<f32>(p.x/${SIZE}.0*2.0-1.0,1.0-p.y/${SIZE}.0*2.0);
 let eye=vec3<f32>(${EYE.map(f).join(',')});
 let d=normalize(unproject(ndc,0.5)-eye);
 let lo=vec3<f32>(${f(-PIER.half)},0.0,${f(-PIER.half)});let hi=vec3<f32>(${f(PIER.half)},${f(PIER.height)},${f(PIER.half)});
 let a=(lo-eye)/d;let b=(hi-eye)/d;
 let enter=max(max(min(a.x,b.x),min(a.y,b.y)),min(a.z,b.z));let leave=min(min(max(a.x,b.x),max(a.y,b.y)),max(a.z,b.z));
 var t=select(1e6,-eye.y/d.y,d.y<0.0);var n=vec3<f32>(0.0,1.0,0.0);var c=vec3<f32>(0.1,0.2,0.4);var roughness=0.02;
 var valid=t<1e5;
 if (enter>0.0 && enter<leave && enter<t) {
  t=enter;let hit=eye+d*t;n=vec3<f32>(0.0);
  let q=(hit-(lo+hi)*0.5)/((hi-lo)*0.5);let aq=abs(q);
  if(aq.x>=aq.y && aq.x>=aq.z){n.x=sign(q.x);}else if(aq.y>=aq.z){n.y=sign(q.y);}else{n.z=sign(q.z);}
  c=vec3<f32>(1.0,0.05,0.02);roughness=0.6;valid=true;
 }
 var out:Out;
 if (!valid) { out.depth=0.0;out.normal=0u;out.color=vec4<f32>(0.0);out.fallback=vec4<f32>(0.0);out.temporal=vec4<f32>(0.0);return out; }
 let clip=vp*vec4<f32>(eye+d*t,1.0);
 out.depth=clamp(clip.z/clip.w,0.0,1.0);out.normal=encodeStandardNormalRoughness(n,roughness);out.color=vec4<f32>(c,1.0);out.fallback=vec4<f32>(0.1,0.1,0.1,1.0);out.temporal=vec4<f32>(0.0);return out;
}`,
    });
    const seedPipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: seed, entryPoint: 'vs' },
      fragment: {
        module: seed,
        entryPoint: 'fs',
        targets: [
          { format: 'r32uint' },
          ...Array.from({ length: 3 }, () => ({ format: 'rgba16float' as const })),
        ],
      },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    });
    const compute = async (name: string, id: string, entryPoint: string) =>
      device.createComputePipelineAsync({
        layout: 'auto',
        compute: {
          module: device.createShaderModule({ code: await compile(name, id) }),
          entryPoint,
        },
      });
    const seedPyramid = await compute(
      'depth-pyramid-seed',
      'forgeax_depth_pyramid::seed',
      'depth_pyramid_seed',
    );
    const reducePyramid = await compute(
      'depth-pyramid-reduce',
      'forgeax_depth_pyramid::reduce',
      'depth_pyramid_reduce',
    );
    const trace = await compute('ssr-trace', 'forgeax_ssr::trace', 'ssr_trace');
    const encoder = device.createCommandEncoder();
    const raster = encoder.beginRenderPass({
      colorAttachments: [normal, radiance, fallback, temporal].map((t) => ({
        view: t.createView(),
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearValue: [0, 0, 0, 0],
      })),
      depthStencilAttachment: {
        view: depth.createView(),
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    raster.setPipeline(seedPipeline);
    raster.setBindGroup(
      0,
      device.createBindGroup({
        layout: seedPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: vpBuffer } }],
      }),
    );
    raster.draw(3);
    raster.end();
    const dispatch = (
      pipeline: GPUComputePipeline,
      entries: GPUBindGroupEntry[],
      extent: number,
    ) => {
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }),
      );
      pass.dispatchWorkgroups(Math.ceil(extent / 8), Math.ceil(extent / 8));
      pass.end();
    };
    for (let level = 0; level < 9; level++) {
      dispatch(
        level === 0 ? seedPyramid : reducePyramid,
        [
          {
            binding: 0,
            resource:
              level === 0
                ? depth.createView()
                : pyramid.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }),
          },
          { binding: 1, resource: pyramid.createView({ baseMipLevel: level, mipLevelCount: 1 }) },
          ...(level === 0 ? [{ binding: 2, resource: { buffer: view } }] : []),
        ],
        half >> level,
      );
    }
    dispatch(
      trace,
      [depth, normal, radiance, pyramid, traced]
        .map<GPUBindGroupEntry>((t, binding) => ({ binding, resource: t.createView() }))
        .concat([
          { binding: 5, resource: { buffer: view } },
          { binding: 6, resource: fallback.createView() },
          { binding: 7, resource: temporal.createView() },
          { binding: 8, resource: reactive.createView() },
          { binding: 13, resource: radiance.createView() },
        ]),
      SIZE,
    );
    const readback = device.createBuffer({
      size: SIZE * SIZE * 8,
      usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST,
    });
    encoder.copyTextureToBuffer({ texture: traced }, { buffer: readback, bytesPerRow: SIZE * 8 }, [
      SIZE,
      SIZE,
    ]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPU_BUFFER_USAGE_MAP_READ);
    const words = new Uint16Array(readback.getMappedRange().slice(0));
    readback.unmap();
    expect(await device.popErrorScope()).toBeNull();

    const { interior, misses, exterior, falseHits, edgeErrors } = edgeMetrics(
      words,
      Float32Array.from(inverse),
    );
    expect(interior).toBeGreaterThan(2000);
    expect(exterior).toBeGreaterThan(20000);
    // The reflected left edge of the pier, row by row: every row within a pixel.
    expect(edgeErrors.length).toBeGreaterThan(100);
    expect(Math.max(...edgeErrors)).toBeLessThanOrEqual(1);
    expect(misses / interior).toBeLessThan(0.002);
    expect(falseHits).toBe(0);
  } finally {
    device.destroy();
  }
}, 30_000);
