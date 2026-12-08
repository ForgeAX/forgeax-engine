import { mkdirSync, writeFileSync } from 'node:fs';
import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import {
  RAY_QUERY_FEATURE,
  type RhiCommandEncoder,
  type TextureView,
  type Tlas,
} from '@forgeax/engine-rhi';
import * as webgpu from '@forgeax/engine-rhi-webgpu';
import { expect, it } from 'vitest';
import { GlobalSdfQueryStatus } from '../../raytracing/global-sdf-query';
import {
  createHwrtDirectionalShadow,
  HWRT_DIRECTIONAL_SHADOW_WGSL,
} from '../../raytracing/hwrt-shadow';
import {
  IRRADIANCE_FIELD_PENDING_OFFSET,
  IRRADIANCE_FIELD_UNIFORM_BYTES,
} from '../../raytracing/irradiance-field';
import { addWorldAccelerationPass } from '../../raytracing/irradiance-field-graph';
import { kernelGraphAccess, resolveKernelBinding } from '../../raytracing/kernel-graph-access';
import { prepareWorldAcceleration } from '../../raytracing/renderer-world-acceleration';
import { createWorldAcceleration } from '../../raytracing/world-acceleration';
import {
  createWorldSkinDeformer,
  WORLD_SKIN_DEFORM_WGSL,
} from '../../raytracing/world-acceleration-skin';
import { WORLD_TRAVERSAL_ROSTER, worldTraversalWgsl } from '../../raytracing/world-traversal';
import { readBuffer } from './path-tracer.fixture';
import { verifyHardwareWorldCoverage } from './world-acceleration-coverage-native.fixture';
import { verifyHardwareOpaqueEndpoints } from './world-acceleration-endpoints-native.fixture';
import { verifyHardwareHitMotion } from './world-acceleration-motion-native.fixture';

it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'reconstructs hardware hit motion in the previous instance transform',
  verifyHardwareHitMotion,
  30_000,
);

it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'keeps all-opaque hardware endpoints closed without accepting outer auto-commits',
  verifyHardwareOpaqueEndpoints,
  30_000,
);

it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'keeps real MASK candidates unknown before or tied with the closest opaque hardware hit',
  verifyHardwareWorldCoverage,
  30_000,
);

// Dawn has no native Ray Query extension. The native workflow runs this gate
// explicitly; a native device without the feature is a failure, never a skip.
it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'rejects incomplete world traversal across budgeted builds, edits and failed-submit recovery',
  async () => {
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice({ requiredFeatures: [RAY_QUERY_FEATURE as GPUFeatureName] })
    ).unwrap();
    const raw = webgpu._internal_getRawDevice(device);
    if (!raw) throw new Error('native traversal support requires the real device');
    const errors: string[] = [];
    raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    const transform = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
    const geometry = (geometryId: number) => ({
      geometryId,
      positions: new Float32Array([-1, -1, -2, 1, -1, -2, 0, 1, -2]),
    });
    const instance = (id: number, x: number) => ({
      instanceId: id,
      geometryId: id,
      mask: 255,
      transform: transform(x),
    });
    const instances = Array.from({ length: 5 }, (_, i) => instance(i, i === 4 ? 0 : 20));
    const lane = prepareWorldAcceleration(
      device,
      { instances },
      instances.map((i) => geometry(i.geometryId)),
      { instances: 10, triangles: 5 },
    ).unwrap();
    const output = device.createBuffer({ size: 768, usage: 128 | 4 }).unwrap();
    // The first ray crosses only the fifth, initially absent mesh; the second
    // hits resident geometry; the third misses a complete scene. The fourth
    // starts 5 cm from the same blocker: a 20 cm field bias skips it.
    const rays = device.createBuffer({ size: 4 * 48, usage: 128 | 8 }).unwrap();
    const data = new ArrayBuffer(4 * 48);
    const f = new Float32Array(data),
      u = new Uint32Array(data);
    for (const [i, x] of [0, 20, 40, 0].entries()) {
      f.set([x, 0, i === 3 ? -1.95 : 0, 0, 0, 0, -1, 4], i * 12);
      u[i * 12 + 8] = 255;
    }
    device.queue.writeBuffer(rays, 0, new Uint8Array(data)).unwrap();
    const source = worldTraversalWgsl('ray-query');
    const coverageGuard = ` if(traversalInstances[0].x!=0u){result.state.x=${GlobalSdfQueryStatus.missingField}u;return result;}`;
    expect(source.split(coverageGuard)).toHaveLength(2);
    // FALSIFY: the same real scene with only its coverage rejection removed.
    // Partial TLAS hits and misses must disagree with the complete-world contract.
    const precisionOrigin = 'return position + normal * bias;';
    expect(source.split(precisionOrigin)).toHaveLength(2);
    // FALSIFY: the old field-sized origin skips the nearby fourth-ray blocker.
    const modules = [];
    for (const code of [
      source,
      source.replace(coverageGuard, ''),
      source.replace(precisionOrigin, 'return position + normal * fieldBias;'),
    ]) {
      modules.push(
        (
          await webgpu.createShaderModule(device, {
            code: `${code}
@group(0) @binding(7) var<storage,read> rays: array<Ray>;
@group(0) @binding(8) var<storage,read_write> hits: array<Hit>;
@compute @workgroup_size(1) fn verifyWorldSupport(@builtin(global_invocation_id) id:vec3u) {
  if(id.x<arrayLength(&rays)){
    let ray=rays[id.x];
    let origin=worldSurfaceOrigin(ray.origin,vec3f(0,0,-1),0.2);
    hits[id.x]=traceWorld(Ray(origin,ray.tMin,ray.direction,ray.tMax,ray.mask),256u,1.0);
  }
}`,
          })
        ).unwrap(),
      );
    }
    const roster = WORLD_TRAVERSAL_ROSTER['ray-query'];
    const layout = device
      .createBindGroupLayout({
        entries: [
          ...roster.map(([binding, kind]) =>
            kind === 'tlas'
              ? { binding, visibility: 4, accelerationStructure: {} }
              : kind === 'uint'
                ? { binding, visibility: 4, texture: { sampleType: 'uint' as const } }
                : kind === 'float'
                  ? {
                      binding,
                      visibility: 4,
                      texture: { sampleType: 'unfilterable-float' as const },
                    }
                  : { binding, visibility: 4, buffer: { type: 'read-only-storage' as const } },
          ),
          { binding: 7, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 8, visibility: 4, buffer: { type: 'storage' } },
        ],
      })
      .unwrap();
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
    const pipelines = modules.map((module) =>
      device
        .createComputePipeline({
          layout: pipelineLayout,
          compute: { module, entryPoint: 'verifyWorldSupport' },
        })
        .unwrap(),
    );
    const graph = new RenderGraphBuilder<{ readonly encoder: RhiCommandEncoder }>();
    const field = device
      .createBuffer({ size: IRRADIANCE_FIELD_UNIFORM_BYTES, usage: 64 | 12 })
      .unwrap();
    const fieldHandle = graph
      .importBuffer(
        'support.field',
        { size: IRRADIANCE_FIELD_UNIFORM_BYTES, usage: 64 | 12 },
        () => field,
      )
      .unwrap();
    const world = addWorldAccelerationPass(graph, lane, () => lane, fieldHandle).unwrap();
    const worldHandle = (name: keyof typeof world) => {
      const handle = world[name];
      if (handle === undefined) throw new Error(`missing native world ${name}`);
      return handle;
    };
    const destination = graph
      .importBuffer('support.hits', { size: 768, usage: 128 | 4 }, () => output)
      .unwrap();
    const input = graph
      .importBuffer('support.rays', { size: 4 * 48, usage: 128 | 8 }, () => rays)
      .unwrap();
    graph
      .addComputePass('support.trace', {
        accesses: [
          ...roster.map(([, kind, name]) =>
            kernelGraphAccess(kind, worldHandle(name as keyof typeof world), 'storage-write'),
          ),
          { resource: input, usage: 'storage-read' },
          { resource: destination, usage: 'storage-write' },
        ],
        encode: ({ pass, resources }) => {
          for (const [control, pipeline] of pipelines.entries()) {
            const group = device
              .createBindGroup({
                layout,
                entries: [
                  ...roster.map(([binding, kind, name]) => ({
                    binding,
                    resource:
                      kind === 'tlas'
                        ? {
                            kind: 'accelerationStructure' as const,
                            value: resolveKernelBinding(
                              resources,
                              kind,
                              worldHandle(name as keyof typeof world),
                            ) as Tlas,
                          }
                        : kind === 'uint' || kind === 'float'
                          ? {
                              kind: 'textureView' as const,
                              value: resolveKernelBinding(
                                resources,
                                kind,
                                worldHandle(name as keyof typeof world),
                              ) as TextureView,
                            }
                          : {
                              kind: 'buffer' as const,
                              value: resolveKernelBinding(
                                resources,
                                kind,
                                worldHandle(name as keyof typeof world),
                              ) as { buffer: typeof output },
                            },
                  })),
                  {
                    binding: 7,
                    resource: {
                      kind: 'buffer',
                      value: { buffer: resources.buffer(input).unwrap() },
                    },
                  },
                  {
                    binding: 8,
                    resource: {
                      kind: 'buffer',
                      value: {
                        buffer: resources.buffer(destination).unwrap(),
                        offset: control * 256,
                        size: 4 * 64,
                      },
                    },
                  },
                ],
              })
              .unwrap();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(4);
          }
        },
      })
      .unwrap();
    const compiled = graph.compile({ device, surfaceSize: { width: 1, height: 1 } }).unwrap();
    const result: {
      status: string;
      frames: {
        name: string;
        states: number[];
        withoutCoverageGuard: number[];
        withFieldSizedOrigin: number[];
        instances: number[];
        pending: number;
        sampledPending: number;
      }[];
      errors: string[];
      failure?: string;
    } = { status: 'running', frames: [], errors };
    const frame = async (name: string, expected: number[]) => {
      const encoder = device.createCommandEncoder({}).unwrap();
      compiled.execute({ encoder }).unwrap();
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      lane.track(device.queue.onSubmittedWorkDone());
      lane.commit();
      const bytes = await readBuffer(device, output, 768),
        words = new DataView(bytes.buffer);
      const states = [0, 1, 2, 3].map((i) => words.getUint32(i * 64, true));
      const withoutCoverageGuard = [0, 1, 2, 3].map((i) => words.getUint32(256 + i * 64, true));
      const withFieldSizedOrigin = [0, 1, 2, 3].map((i) => words.getUint32(512 + i * 64, true));
      const uniform = await readBuffer(device, field, IRRADIANCE_FIELD_UNIFORM_BYTES);
      const sampledPending = new DataView(uniform.buffer).getUint32(
        IRRADIANCE_FIELD_PENDING_OFFSET,
        true,
      );
      result.frames.push({
        name,
        states,
        withoutCoverageGuard,
        withFieldSizedOrigin,
        instances: [0, 1, 2, 3].map((i) => words.getUint32(i * 64 + 12, true)),
        pending: lane.inspect().pending,
        sampledPending,
      });
      expect(states, name).toEqual(expected);
      if (lane.inspect().pending > 0) {
        expect(withoutCoverageGuard, `${name}:FALSIFY partial world`).toEqual([
          GlobalSdfQueryStatus.miss,
          GlobalSdfQueryStatus.hit,
          GlobalSdfQueryStatus.miss,
          GlobalSdfQueryStatus.miss,
        ]);
        expect(withoutCoverageGuard, `${name}:FALSIFY must reject`).not.toEqual(states);
      } else {
        expect(withoutCoverageGuard, `${name}:complete world control`).toEqual(states);
      }
      if (lane.inspect().pending === 0 && states[3] === GlobalSdfQueryStatus.hit) {
        expect(withFieldSizedOrigin[3], `${name}:FALSIFY field bias skips near blocker`).toBe(
          GlobalSdfQueryStatus.miss,
        );
        expect(withFieldSizedOrigin.slice(0, 3), `${name}:unchanged original rays`).toEqual(
          states.slice(0, 3),
        );
      } else {
        expect(withFieldSizedOrigin, `${name}:origin control without a resident blocker`).toEqual(
          states,
        );
      }
      expect(sampledPending, `${name}:shared sampler coverage`).toBe(lane.inspect().pending);
    };
    const missing = Array(4).fill(GlobalSdfQueryStatus.missingField);
    const complete = [
      GlobalSdfQueryStatus.hit,
      GlobalSdfQueryStatus.hit,
      GlobalSdfQueryStatus.miss,
      GlobalSdfQueryStatus.hit,
    ];
    try {
      await frame('cold-budget', missing);
      await frame('cold-complete', complete);
      expect(result.frames[1]?.instances[0]).toBe(4);
      lane.edit({ moved: [{ index: 4, to: transform(20) }], removed: [], added: [] }).unwrap();
      await frame('moved-blocker', [
        GlobalSdfQueryStatus.miss,
        GlobalSdfQueryStatus.hit,
        GlobalSdfQueryStatus.miss,
        GlobalSdfQueryStatus.miss,
      ]);
      lane
        .edit({
          moved: [],
          removed: [],
          added: Array.from({ length: 5 }, (_, i) => ({
            instance: instance(i + 5, i === 4 ? 0 : 20),
            geometry: geometry(i + 5),
          })),
        })
        .unwrap();
      await frame('added-budget', missing);
      const old = lane.current().tlas;
      // Encode the completion but abandon it before submit or commit.
      compiled.execute({ encoder: device.createCommandEncoder({}).unwrap() }).unwrap();
      await frame('failed-submit-recovery', missing);
      expect(Object.is(lane.current().tlas, old)).toBe(false);
      await frame('recovery-budget', missing);
      await frame('recovery-complete', complete);
      expect(result.frames.at(-1)?.instances[0]).toBe(9);
      lane.edit({ moved: [], removed: [{ index: 9 }], added: [] }).unwrap();
      await frame('removed-blocker', [
        GlobalSdfQueryStatus.miss,
        GlobalSdfQueryStatus.hit,
        GlobalSdfQueryStatus.miss,
        GlobalSdfQueryStatus.miss,
      ]);
      expect(errors).toEqual([]);
      result.status = 'pass';
    } catch (cause) {
      result.status = 'fail';
      result.failure = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      const directory = 'artifacts/irradiance-field/native-world-support';
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${directory}/result.json`, JSON.stringify(result, null, 2));
      await compiled.retire();
      lane.dispose();
      device.destroyBuffer(rays).unwrap();
      device.destroyBuffer(output).unwrap();
      device.destroyBuffer(field).unwrap();
      raw.destroy();
    }
  },
  120000,
);

// Closest-hit identity is unspecified for exact coincident opposite windings.
// Force each valid tied face through the production normal table, while the
// ordinary back and separated-plane controls keep their original orientation.
it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'keeps opposite-winding coverage independent of tied face choice without flipping ordinary backs',
  async () => {
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice({ requiredFeatures: [RAY_QUERY_FEATURE as GPUFeatureName] })
    ).unwrap();
    const raw = webgpu._internal_getRawDevice(device);
    if (!raw) throw new Error('coincident surface gate requires a real native device');
    const errors: string[] = [];
    raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    const positions = new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
    const separate = new Float32Array([...positions, ...positions]);
    for (let i = 3; i < 6; i++) separate[i * 3 + 2] = 0.001;
    const geometries = [
      { geometryId: 0, positions, indices: new Uint32Array([0, 1, 2, 2, 1, 0]) },
      { geometryId: 1, positions, indices: new Uint32Array([0, 1, 2]) },
      { geometryId: 2, positions: separate, indices: new Uint32Array([0, 1, 2, 5, 4, 3]) },
    ];
    const transform = (x: number, mirror = false) => [
      2,
      0,
      0,
      0,
      0,
      3,
      0,
      0,
      0,
      0,
      mirror ? -0.5 : 0.5,
      0,
      x,
      0,
      0,
      1,
    ];
    const instances = [0, 1, 2, 0].map((geometryId, index) => ({
      geometryId,
      instanceId: index + 7,
      mask: 255,
      transform: transform(index * 4, index === 3),
    }));
    const world = createWorldAcceleration(device, {
      maxInstances: 4,
      maxTriangles: 5,
      maxBlasBuildsPerFrame: 3,
    }).unwrap();
    const input = device.createBuffer({ size: 8 * 48, usage: 128 | 8 }).unwrap();
    const output = device.createBuffer({ size: 4 * 8 * 64, usage: 128 | 4 }).unwrap();
    const rays = new DataView(new ArrayBuffer(8 * 48));
    for (let i = 0; i < 8; i++) {
      const originZ = i % 2 === 0 ? 1 : -1;
      rays.setFloat32(i * 48, Math.floor(i / 2) * 4, true);
      rays.setFloat32(i * 48 + 8, originZ, true);
      rays.setFloat32(i * 48 + 12, 1e-4, true);
      rays.setFloat32(i * 48 + 24, -originZ, true);
      rays.setFloat32(i * 48 + 28, 4, true);
      rays.setUint32(i * 48 + 32, 255, true);
    }
    device.queue.writeBuffer(input, 0, rays.buffer).unwrap();
    const source = worldTraversalWgsl('ray-query');
    const selection = 'faceNormals[row.y+c.primitive_index]';
    expect(source.split(selection)).toHaveLength(2);
    const forced = [0, 1].map((face) =>
      source.replace(
        selection,
        `faceNormals[row.y+select(c.primitive_index,${face}u,row.x==7u||row.x==10u)]`,
      ),
    );
    const firstForced = forced[0];
    if (firstForced === undefined) throw new Error('missing tied-face negative control');
    expect(firstForced.split('face.w!=0.0&&')).toHaveLength(2);
    const codes = [source, ...forced, firstForced.replace('face.w!=0.0&&', 'false&&')];
    const layout = device
      .createBindGroupLayout({
        entries: [
          { binding: 0, visibility: 4, accelerationStructure: {} },
          { binding: 1, visibility: 4, texture: { sampleType: 'uint' } },
          { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: 4, texture: { sampleType: 'unfilterable-float' } },
          { binding: 7, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 8, visibility: 4, buffer: { type: 'storage' } },
        ],
      })
      .unwrap();
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
    const result: { adapter: unknown; status: string; rows: number[][]; errors: string[] } = {
      adapter: raw.adapterInfo,
      status: 'running',
      rows: [],
      errors,
    };
    try {
      const pipelines = [];
      for (const code of codes) {
        const module = (
          await webgpu.createShaderModule(device, {
            code: `${code}
@group(0) @binding(7) var<storage,read> rays: array<Ray>;
@group(0) @binding(8) var<storage,read_write> hits: array<Hit>;
@compute @workgroup_size(1) fn verifyCoincidentSurface(@builtin(global_invocation_id) id:vec3u) {
 if(id.x<arrayLength(&rays)){hits[id.x]=traceWorld(rays[id.x],256u,1.0);}
}`,
          })
        ).unwrap();
        pipelines.push(
          device
            .createComputePipeline({
              layout: pipelineLayout,
              compute: { module, entryPoint: 'verifyCoincidentSurface' },
            })
            .unwrap(),
        );
      }
      const encoder = device.createCommandEncoder({}).unwrap();
      for (const instance of instances) {
        const geometry = geometries[instance.geometryId];
        if (geometry === undefined) throw new Error('missing coincident geometry');
        world.set(instance, geometry).unwrap();
      }
      expect(world.update(encoder).unwrap().pending).toBe(0);
      const pass = encoder.beginComputePass({});
      for (const [variant, pipeline] of pipelines.entries()) {
        const group = device
          .createBindGroup({
            layout,
            entries: [
              { binding: 0, resource: { kind: 'accelerationStructure', value: world.tlas } },
              { binding: 1, resource: { kind: 'textureView', value: world.alphaMeta } },
              {
                binding: 2,
                resource: { kind: 'buffer', value: { buffer: world.traversalInstances } },
              },
              { binding: 3, resource: { kind: 'buffer', value: { buffer: world.faceNormals } } },
              { binding: 4, resource: { kind: 'textureView', value: world.alphaAtlas } },
              { binding: 7, resource: { kind: 'buffer', value: { buffer: input } } },
              {
                binding: 8,
                resource: {
                  kind: 'buffer',
                  value: { buffer: output, offset: variant * 512, size: 512 },
                },
              },
            ],
          })
          .unwrap();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(8);
      }
      pass.end();
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      const bytes = await readBuffer(device, output, 2048);
      const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let variant = 0; variant < 4; variant++) {
        const dots: number[] = [];
        for (let ray = 0; ray < 8; ray++) {
          const base = variant * 512 + ray * 64;
          expect(words.getUint32(base, true), `${variant}:${ray}:actual hit`).toBe(
            GlobalSdfQueryStatus.hit,
          );
          const directionZ = ray % 2 === 0 ? -1 : 1;
          dots.push(words.getFloat32(base + 56, true) * directionZ);
          expect(
            words.getFloat32(base + 16, true),
            `${variant}:${ray}:near plane preserved`,
          ).toBeCloseTo(ray === 4 ? 0.9995 : 1, 5);
        }
        result.rows.push(dots);
      }
      for (const [variant, dots] of result.rows.slice(0, 3).entries()) {
        for (const ray of [0, 1, 6, 7])
          expect(dots[ray], `${variant}:${ray}:paired coverage`).toBeLessThan(-0.99);
        expect(dots[2], `${variant}:ordinary front`).toBeLessThan(-0.99);
        for (const ray of [3, 4, 5])
          expect(dots[ray], `${variant}:${ray}:ordinary back retained`).toBeGreaterThan(0.99);
      }
      expect(
        result.rows[3]?.[1],
        'FALSIFY tied back when coverage orientation is removed',
      ).toBeGreaterThan(0.99);
      expect(result.rows[3]).not.toEqual(result.rows[1]);
      expect(errors).toEqual([]);
      result.status = 'pass';
      const directory = 'artifacts/irradiance-field/native-coincident-surface';
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${directory}/hits.bin`, bytes);
    } catch (cause) {
      result.status = 'fail';
      throw cause;
    } finally {
      const directory = 'artifacts/irradiance-field/native-coincident-surface';
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${directory}/result.json`, JSON.stringify(result, null, 2));
      world.dispose();
      device.destroyBuffer(input).unwrap();
      device.destroyBuffer(output).unwrap();
      raw.destroy();
    }
  },
  120000,
);

it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'evaluates MASK alpha-test cutouts in hardware ray_query any-hit traversal and shadows',
  async () => {
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice({ requiredFeatures: [RAY_QUERY_FEATURE as GPUFeatureName] })
    ).unwrap();
    const raw = webgpu._internal_getRawDevice(device);
    if (!raw) throw new Error('MASK any-hit verification requires an actual native device');
    const errors: string[] = [];
    raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    const world = createWorldAcceleration(device, {
      maxInstances: 4,
      maxTriangles: 8,
      maxBlasBuildsPerFrame: 4,
    }).unwrap();
    const quadPos = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]);
    const quadUvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
    const quadIdx = new Uint32Array([0, 1, 2, 0, 2, 3]);
    // 2x2 alpha texture: u < 0.5 (x < 0) is transparent (0), u >= 0.5 (x > 0) is solid (255).
    const maskTex = { width: 2, height: 2, alpha: new Uint8Array([0, 255, 0, 255]) };
    const translateZ = (z: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1];
    const input = device.createBuffer({ size: 4 * 48, usage: 128 | 8 }).unwrap();
    const output = device.createBuffer({ size: 4 * 64, usage: 128 | 4 }).unwrap();
    const layout = device
      .createBindGroupLayout({
        entries: [
          { binding: 0, visibility: 4, accelerationStructure: {} },
          { binding: 1, visibility: 4, texture: { sampleType: 'uint' } },
          { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: 4, texture: { sampleType: 'unfilterable-float' } },
          { binding: 7, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 8, visibility: 4, buffer: { type: 'storage' } },
        ],
      })
      .unwrap();
    try {
      world
        .set(
          {
            instanceId: 101,
            geometryId: 1,
            mask: 0xff,
            transform: translateZ(2),
            surfaceCoverage: 'unknown',
            alphaMask: {
              materials: [
                {
                  alphaCutoff: 0.5,
                  alphaFactor: 1,
                  texture: maskTex,
                  wrapU: 'clamp',
                  wrapV: 'clamp',
                },
              ],
            },
          },
          { geometryId: 1, positions: quadPos, indices: quadIdx, uvs: quadUvs },
        )
        .unwrap();
      world
        .set(
          {
            instanceId: 202,
            geometryId: 2,
            mask: 0xff,
            transform: translateZ(5),
            surfaceCoverage: 'opaque',
          },
          { geometryId: 2, positions: quadPos, indices: quadIdx },
        )
        .unwrap();
      world.prepareAlpha().unwrap();
      const rayData = new ArrayBuffer(4 * 48);
      const rf = new Float32Array(rayData);
      const ru = new Uint32Array(rayData);
      const specs: readonly [number, number][] = [
        [0.6, 10], // solid half of MASK quad -> hit instance 101 at t=2
        [-0.6, 10], // transparent half of MASK quad -> pass through to instance 202 at t=5
        [0.6, 4], // visibility ray through solid half -> hit
        [-0.6, 4], // visibility ray through transparent half -> miss
      ];
      for (const [i, [x, tMax]] of specs.entries()) {
        rf.set([x, 0, 0, 0, 0, 0, 1, tMax], i * 12);
        ru.set([0xff, i >= 2 ? 1 : 0, 0, 0], i * 12 + 8);
      }
      device.queue.writeBuffer(input, 0, new Uint8Array(rayData)).unwrap();
      const code = `${worldTraversalWgsl('ray-query')}
@group(0) @binding(7) var<storage,read> rays: array<Ray>;
@group(0) @binding(8) var<storage,read_write> hits: array<Hit>;
@compute @workgroup_size(1) fn verifyMaskCutout(@builtin(global_invocation_id) id: vec3u) {
 let r = rays[id.x];
 if (r.mask.y != 0u) {
  hits[id.x] = traceWorldVisibility(r, 256u, 1.0);
 } else {
  hits[id.x] = traceWorld(r, 256u, 1.0);
 }
}`;
      const module = (await webgpu.createShaderModule(device, { code })).unwrap();
      const pipeline = device
        .createComputePipeline({
          layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
          compute: { module, entryPoint: 'verifyMaskCutout' },
        })
        .unwrap();
      const encoder = device.createCommandEncoder({}).unwrap();
      expect(world.update(encoder).unwrap().pending).toBe(0);
      const group = device
        .createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: { kind: 'accelerationStructure', value: world.tlas } },
            { binding: 1, resource: { kind: 'textureView', value: world.alphaMeta } },
            {
              binding: 2,
              resource: { kind: 'buffer', value: { buffer: world.traversalInstances } },
            },
            { binding: 3, resource: { kind: 'buffer', value: { buffer: world.faceNormals } } },
            { binding: 4, resource: { kind: 'textureView', value: world.alphaAtlas } },
            { binding: 7, resource: { kind: 'buffer', value: { buffer: input } } },
            { binding: 8, resource: { kind: 'buffer', value: { buffer: output } } },
          ],
        })
        .unwrap();
      const pass = encoder.beginComputePass({});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(4);
      pass.end();
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      const bytes = await readBuffer(device, output, 4 * 64);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      // Ray 0: hits solid half of MASK quad at z=2 (instanceId=101).
      expect(view.getUint32(0, true)).toBe(GlobalSdfQueryStatus.hit);
      expect(view.getUint32(12, true)).toBe(101);
      expect(view.getFloat32(16, true)).toBeCloseTo(2, 4);
      // Ray 1: passes through transparent cutout and hits back wall at z=5 (instanceId=202).
      expect(view.getUint32(64, true)).toBe(GlobalSdfQueryStatus.hit);
      expect(view.getUint32(64 + 12, true)).toBe(202);
      expect(view.getFloat32(64 + 16, true)).toBeCloseTo(5, 4);
      // Ray 2: visibility ray hits solid half of MASK quad.
      expect(view.getUint32(128, true)).toBe(GlobalSdfQueryStatus.hit);
      // Ray 3: visibility ray passes through transparent cutout (unoccluded).
      expect(view.getUint32(192, true)).toBe(GlobalSdfQueryStatus.miss);
      expect(errors).toEqual([]);
    } finally {
      world.dispose();
      device.destroyBuffer(input).unwrap();
      device.destroyBuffer(output).unwrap();
      raw.destroy();
    }
  },
  120000,
);

it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'refits a GPU-skinned dynamic BLAS and updates hardware ray hits and deformed face normals',
  async () => {
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice({ requiredFeatures: [RAY_QUERY_FEATURE as GPUFeatureName] })
    ).unwrap();
    const raw = webgpu._internal_getRawDevice(device);
    if (!raw) throw new Error('GPU skin BLAS refit verification requires an actual native device');
    const errors: string[] = [];
    raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    const world = createWorldAcceleration(device, {
      maxInstances: 2,
      maxTriangles: 4,
      maxBlasBuildsPerFrame: 2,
    }).unwrap();
    const skinModule = (
      await webgpu.createShaderModule(device, { code: WORLD_SKIN_DEFORM_WGSL })
    ).unwrap();
    const deformer = createWorldSkinDeformer(device, skinModule).unwrap();
    // Single triangle at z=2 in bind pose, facing -Z (normal = [0, 0, -1]).
    const restPositions = new Float32Array([-2, -2, 2, 2, -2, 2, 0, 2, 2]);
    const indices = new Uint32Array([0, 2, 1]);
    const jointIndices = new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const jointWeights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    const binding = deformer
      .createBinding({ restPositions, jointIndices, jointWeights, maxJoints: 1 })
      .unwrap();
    const input = device.createBuffer({ size: 48, usage: 128 | 8 }).unwrap();
    const output = device.createBuffer({ size: 64, usage: 128 | 4 }).unwrap();
    const layout = device
      .createBindGroupLayout({
        entries: [
          { binding: 0, visibility: 4, accelerationStructure: {} },
          { binding: 1, visibility: 4, texture: { sampleType: 'uint' } },
          { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: 4, texture: { sampleType: 'unfilterable-float' } },
          { binding: 7, visibility: 4, buffer: { type: 'read-only-storage' } },
          { binding: 8, visibility: 4, buffer: { type: 'storage' } },
        ],
      })
      .unwrap();
    try {
      const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      world
        .set(
          {
            instanceId: 55,
            geometryId: 1,
            mask: 0xff,
            transform: identity,
            surfaceCoverage: 'opaque',
          },
          { geometryId: 1, positions: restPositions, indices, dynamic: true },
        )
        .unwrap();
      const rayBytes = new ArrayBuffer(48);
      new Float32Array(rayBytes).set([0, 0, 0, 0, 0, 0, 1, 10]);
      new Uint32Array(rayBytes).set([0xff, 0, 0, 0], 8);
      device.queue.writeBuffer(input, 0, new Uint8Array(rayBytes)).unwrap();
      const code = `${worldTraversalWgsl('ray-query')}
@group(0) @binding(7) var<storage,read> rays: array<Ray>;
@group(0) @binding(8) var<storage,read_write> hits: array<Hit>;
@compute @workgroup_size(1) fn traceSkin(@builtin(global_invocation_id) id: vec3u) {
 hits[id.x] = traceWorld(rays[id.x], 256u, 1.0);
}`;
      const module = (await webgpu.createShaderModule(device, { code })).unwrap();
      const pipeline = device
        .createComputePipeline({
          layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
          compute: { module, entryPoint: 'traceSkin' },
        })
        .unwrap();
      const traceOnce = async () => {
        const encoder = device.createCommandEncoder({}).unwrap();
        expect(world.update(encoder).unwrap().pending).toBe(0);
        const group = device
          .createBindGroup({
            layout,
            entries: [
              { binding: 0, resource: { kind: 'accelerationStructure', value: world.tlas } },
              { binding: 1, resource: { kind: 'textureView', value: world.alphaMeta } },
              {
                binding: 2,
                resource: { kind: 'buffer', value: { buffer: world.traversalInstances } },
              },
              { binding: 3, resource: { kind: 'buffer', value: { buffer: world.faceNormals } } },
              { binding: 4, resource: { kind: 'textureView', value: world.alphaAtlas } },
              { binding: 7, resource: { kind: 'buffer', value: { buffer: input } } },
              { binding: 8, resource: { kind: 'buffer', value: { buffer: output } } },
            ],
          })
          .unwrap();
        const pass = encoder.beginComputePass({});
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(1);
        pass.end();
        device.queue.submit([encoder.finish().unwrap()]).unwrap();
        const bytes = await readBuffer(device, output, 64);
        const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return {
          status: v.getUint32(0, true),
          t: v.getFloat32(16, true),
          nz: v.getFloat32(56, true),
        };
      };
      // Frame 0: bind pose at z = 2.
      const before = await traceOnce();
      expect(before.status).toBe(GlobalSdfQueryStatus.hit);
      expect(before.t).toBeCloseTo(2, 4);
      expect(before.nz).toBeCloseTo(-1, 4);
      // Frame 1: GPU bone translates mesh by +3 along Z -> now at z = 5!
      const boneMoved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 3, 1]);
      world
        .refitGeometryGpu(1, (encoder, target) => binding.record(encoder, target, boneMoved, 1))
        .unwrap();
      const after = await traceOnce();
      expect(after.status).toBe(GlobalSdfQueryStatus.hit);
      expect(after.t).toBeCloseTo(5, 4);
      expect(after.nz).toBeCloseTo(-1, 4);
      expect(errors).toEqual([]);
    } finally {
      binding.dispose();
      deformer.dispose();
      world.dispose();
      device.destroyBuffer(input).unwrap();
      device.destroyBuffer(output).unwrap();
      raw.destroy();
    }
  },
  120000,
);

it.skipIf(process.env.FORGEAX_WEBGPU_NODE !== 'wgpu-native')(
  'traces real-time HWRT directional shadows with MASK alpha-test cutout and bilateral denoise',
  async () => {
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice({ requiredFeatures: [RAY_QUERY_FEATURE as GPUFeatureName] })
    ).unwrap();
    const raw = webgpu._internal_getRawDevice(device);
    if (!raw) throw new Error('HWRT shadow verification requires an actual native device');
    const errors: string[] = [];
    raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
    const world = createWorldAcceleration(device, {
      maxInstances: 4,
      maxTriangles: 8,
      maxBlasBuildsPerFrame: 4,
    }).unwrap();
    const shadowModule = (
      await webgpu.createShaderModule(device, { code: HWRT_DIRECTIONAL_SHADOW_WGSL })
    ).unwrap();
    const shadow = createHwrtDirectionalShadow(device, shadowModule).unwrap();
    const width = 16;
    const height = 16;
    // Ortho top-down inverseViewProj mapping NDC x=[-1,1] -> world x=[-2,2], NDC y=[-1,1] -> world z=[-2,2], depth=0.5 -> world y=0.
    const invViewProj = new Float32Array([2, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    // Pack normal (0, 1, 0) into 10-bit standard G-buffer encoding: (0+1)/2*1023 = 512, (1+1)/2*1023 = 1023, (0+1)/2*1023 = 512.
    const packedUpNormal = (512 | (1023 << 10) | (512 << 20)) >>> 0;
    const depthTex = device
      .createTexture({
        size: { width, height, depthOrArrayLayers: 1 },
        format: 'depth32float',
        usage: 0x10 | 0x4, // RENDER_ATTACHMENT | TEXTURE_BINDING
      })
      .unwrap();
    const normalTex = device
      .createTexture({
        size: { width, height, depthOrArrayLayers: 1 },
        format: 'rg32uint',
        usage: 0x4 | 0x2, // TEXTURE_BINDING | COPY_DST
      })
      .unwrap();
    const baseline = device
      .createBuffer({ size: width * height * 12, usage: 0x80 | 0x4 }) // STORAGE | COPY_SRC
      .unwrap();
    try {
      const normalBytes = new Uint32Array(width * height * 2);
      for (let i = 0; i < width * height; i++) {
        normalBytes[i * 2] = packedUpNormal;
        normalBytes[i * 2 + 1] = 128;
      }
      device.queue
        .writeTexture(
          { texture: normalTex },
          normalBytes,
          { bytesPerRow: width * 8, rowsPerImage: height },
          { width, height, depthOrArrayLayers: 1 },
        )
        .unwrap();
      // Overhead MASK canopy at y=2 spanning x=[-2,2], z=[-2,2]: left half (u<0.5) opaque, right half (u>=0.5) cutout.
      const positions = new Float32Array([-2, 2, -2, 2, 2, -2, 2, 2, 2, -2, 2, 2]);
      const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
      const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
      const alphaTex = {
        width: 4,
        height: 4,
        alpha: new Uint8Array([255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0]),
      };
      world
        .set(
          {
            instanceId: 1,
            geometryId: 1,
            mask: 0xff,
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            surfaceCoverage: 'unknown',
            alphaMask: { materials: [{ alphaCutoff: 0.5, alphaFactor: 1, texture: alphaTex }] },
          },
          { geometryId: 1, positions, uvs, indices },
        )
        .unwrap();
      const depthView = device.createTextureView(depthTex, { dimension: '2d' }).unwrap();
      const normalView = device.createTextureView(normalTex, { dimension: '2d' }).unwrap();
      const encoder = device.createCommandEncoder({}).unwrap();
      // Clear depth texture to 0.5 (valid surface at y=0).
      const clearPass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
          depthClearValue: 0.5,
        },
      });
      clearPass.end();
      world.prepareAlpha().unwrap();
      expect(world.update(encoder).unwrap().pending).toBe(0);
      shadow
        .record(encoder, {
          width,
          height,
          invViewProj,
          toLight: [0, 1, 0],
          frameIndex: 0,
          acceleration: world,
          sceneDepth: depthView,
          normalRoughness: normalView,
          diffuseGiBaseline: baseline,
          options: { sunAngularRadius: 0, samplesPerPixel: 1, denoisePasses: 1 },
        })
        .unwrap();
      device.queue.submit([encoder.finish().unwrap()]).unwrap();
      const bytes = await readBuffer(device, baseline, width * height * 12);
      const floats = new Float32Array(bytes.buffer, bytes.byteOffset, width * height * 3);
      const visAt = (x: number, y: number) => floats[(y * width + x) * 3] ?? -1;
      // Left side (x=2, y=8): under opaque half of MASK canopy -> occluded (shadow ~ 0).
      expect(visAt(2, 8)).toBeLessThan(0.1);
      // Right side (x=13, y=8): under transparent cutout -> sunlit (shadow ~ 1).
      expect(visAt(13, 8)).toBeGreaterThan(0.9);
      expect(errors).toEqual([]);
    } finally {
      shadow.dispose();
      world.dispose();
      device.destroyBuffer(baseline).unwrap();
      device.destroyTexture(depthTex).unwrap();
      device.destroyTexture(normalTex).unwrap();
      raw.destroy();
    }
  },
  120000,
);
