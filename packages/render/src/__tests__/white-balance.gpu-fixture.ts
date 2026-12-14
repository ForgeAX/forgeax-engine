import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { halfFloat } from '@forgeax/engine-math';
import {
  buildFrameModel,
  decodeTape,
  openReplay,
  tapeDigest,
  workOutputs,
} from '@forgeax/engine-rhi-debug';
import { assert, expect } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { packTonemapOutputUbo } from '../../../render-kernel/src/pipeline/output-effects';
import { GPU_SHADER_STAGE_FRAGMENT } from '../gpu-stage';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import { whiteBalanceCases } from './white-balance-reference.fixture';

function decode(bytes: Uint8Array): number[] {
  return Array.from(new Uint16Array(bytes.slice(0, 8).buffer), halfFloat.f16ToF32);
}

const readShader = (name: string) =>
  readFileSync(resolve(process.cwd(), `packages/shader/src/${name}.wgsl`), 'utf8');

async function compileStandardOutputV2(): Promise<string> {
  const compiler = (await import(
    /* @vite-ignore */ new URL('../../../shader-compiler/dist/index.mjs', import.meta.url).href
  )) as {
    compileShader(
      source: string,
      options: { id: string; imports: Record<string, string> },
    ): Promise<{ ok: boolean; value?: { wgsl: string }; error?: unknown }>;
  };
  const compiled = await compiler.compileShader(
    `${readShader('standard-output-v2')}
@fragment fn fs_white_balance_hdr(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let scene = sampleScene(input.uv);
  let exposed = clamp(scene.rgb, vec3<f32>(-65504.0), vec3<f32>(65504.0)) * max(candidate.x, 0.0);
  let balanced = vec3<f32>(
    dot(output.whiteBalanceR.xyz, exposed),
    dot(output.whiteBalanceG.xyz, exposed),
    dot(output.whiteBalanceB.xyz, exposed),
  );
  return vec4<f32>(balanced, scene.a);
}
`,
    {
      id: 'forgeax_view::standard_output_v2',
      imports: {
        'forgeax_view::common': readShader('common'),
        'forgeax_view::output_encoding': readShader('output-encoding'),
        'forgeax_view::tone_mapping': readShader('tone-mapping'),
        'forgeax_view::smaa_blend': readShader('smaa-blend'),
      },
    },
  );
  if (!compiled.ok || !compiled.value) {
    throw new Error(`Failed to compile standard-output-v2.wgsl: ${String(compiled.error)}`);
  }
  return compiled.value.wgsl;
}

/** Exercise the production standard-output-v2 white-balance shader, capture its draws and compare live/replay HDR pixels. */
export async function captureWhiteBalance() {
  const wgsl = await compileStandardOutputV2();
  const recorder = attachRecorder(webgpu).unwrap();
  const device = (
    await (await recorder.backend.rhi.requestAdapter()).unwrap().requestDevice()
  ).unwrap();
  const nativeDevice = recorder.backend.unwrapDeviceForSurface(device).unwrap();
  const raw = webgpu._internal_getRawDevice(nativeDevice);
  assert(raw);
  const errors: string[] = [];
  raw.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const createModule = recorder.backend.createShaderModuleImmediate;
  assert(createModule);
  const module = createModule(device, {
    label: 'white-balance-standard-output-v2',
    code: wgsl,
  }).unwrap();
  const bgl = device
    .createBindGroupLayout({
      label: 'white-balance-bgl',
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        { binding: 1, visibility: GPU_SHADER_STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPU_SHADER_STAGE_FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 3, visibility: GPU_SHADER_STAGE_FRAGMENT, buffer: { type: 'uniform' } },
      ],
    })
    .unwrap();
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] }).unwrap();
  const pipeline = device
    .createRenderPipeline({
      label: 'white-balance-fs-grade',
      layout: pipelineLayout,
      vertex: { module, entryPoint: 'vs_main', buffers: [] },
      fragment: {
        module,
        entryPoint: 'fs_white_balance_hdr',
        targets: [{ format: 'rgba16float' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    })
    .unwrap();
  const sampler = device.createSampler({ minFilter: 'nearest', magFilter: 'nearest' }).unwrap();
  const capture = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  const live: number[][] = [];
  try {
    for (const sample of whiteBalanceCases) {
      const inputTex = device
        .createTexture({
          label: `${sample.name}.input`,
          size: { width: 1, height: 1 },
          format: 'rgba16float',
          usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
        })
        .unwrap();
      const outputTex = device
        .createTexture({
          label: `${sample.name}.output`,
          size: { width: 1, height: 1 },
          format: 'rgba16float',
          usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
        })
        .unwrap();
      const inputView = device.createTextureView(inputTex, {}).unwrap();
      const outputView = device.createTextureView(outputTex, {}).unwrap();
      const paramsBuf = device
        .createBuffer({
          size: 160,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        })
        .unwrap();
      const candidateBuf = device
        .createBuffer({
          size: 16,
          usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        })
        .unwrap();
      const staging = device
        .createBuffer({
          size: 256,
          usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
        })
        .unwrap();
      // Pack white-balance matrix using the live production output-effects owner.
      const kernelTonemapUbo = new Float32Array(40);
      packTonemapOutputUbo(
        kernelTonemapUbo,
        {
          position: [0, 0, 0],
          target: [0, 0, -1],
          up: [0, 1, 0],
          fovY: Math.PI / 3,
          near: 0.1,
          far: 100,
          exposure: 1,
          outputEffects: { temperature: sample.temperature, tint: sample.tint },
        },
        0,
      );
      const paramsF32 = new Float32Array(40);
      const paramsU32 = new Uint32Array(paramsF32.buffer);
      // exposureTone: neutral candidate, manual exposure = 1, white point = 1, tone mode = 0 (none)
      paramsF32[0] = 1;
      paramsF32[1] = 1;
      paramsF32[2] = 1;
      paramsF32[3] = 0;
      // whiteBalanceR / G / B rows from packTonemapOutputUbo (offsets 4, 8, 12)
      paramsF32[4] = kernelTonemapUbo[4] ?? 1;
      paramsF32[5] = kernelTonemapUbo[5] ?? 0;
      paramsF32[6] = kernelTonemapUbo[6] ?? 0;
      paramsF32[8] = kernelTonemapUbo[8] ?? 0;
      paramsF32[9] = kernelTonemapUbo[9] ?? 1;
      paramsF32[10] = kernelTonemapUbo[10] ?? 0;
      paramsF32[12] = kernelTonemapUbo[12] ?? 0;
      paramsF32[13] = kernelTonemapUbo[13] ?? 0;
      paramsF32[14] = kernelTonemapUbo[14] ?? 1;
      // policy.y = 1u (linear Grade seam, bypass sRGB encoding)
      paramsU32[37] = 1;
      device.queue.writeBuffer(paramsBuf, 0, paramsF32).unwrap();
      device.queue
        .writeBuffer(candidateBuf, 0, new Float32Array([sample.exposure, 1, 1, 1]))
        .unwrap();
      const bindGroup = device
        .createBindGroup({
          layout: bgl,
          entries: [
            { binding: 0, resource: { kind: 'textureView', value: inputView } },
            { binding: 1, resource: { kind: 'sampler', value: sampler } },
            { binding: 2, resource: { kind: 'buffer', value: { buffer: paramsBuf } } },
            { binding: 3, resource: { kind: 'buffer', value: { buffer: candidateBuf } } },
          ],
        })
        .unwrap();
      try {
        const encoder = device.createCommandEncoder().unwrap();
        const clearPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: inputView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [...sample.rgb, 0.75],
            },
          ],
        });
        clearPass.end();
        const gradePass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: outputView,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, 0, 0],
            },
          ],
        });
        gradePass.setPipeline(pipeline);
        gradePass.setBindGroup(0, bindGroup);
        gradePass.draw(3);
        gradePass.end();
        encoder.copyTextureToBuffer(
          { texture: outputTex },
          { buffer: staging, bytesPerRow: 256, rowsPerImage: 1 },
          { width: 1, height: 1, depthOrArrayLayers: 1 },
        );
        device.queue.submit([encoder.finish().unwrap()]).unwrap();
        await device.queue.onSubmittedWorkDone();
        const mapped = (await staging.mapAsync(GPU_BUFFER_USAGE_MAP_READ)).unwrap();
        live.push(decode(new Uint8Array(mapped.getMappedRange().unwrap())));
        mapped.unmap();
      } finally {
        device.destroyTexture(inputTex).unwrap();
        device.destroyTexture(outputTex).unwrap();
        device.destroyBuffer(paramsBuf).unwrap();
        device.destroyBuffer(candidateBuf).unwrap();
        device.destroyBuffer(staging).unwrap();
      }
    }
    (await recorder.frameBoundary()).unwrap();
    const { bytes } = (await capture).unwrap();
    const tape = decodeTape(bytes).unwrap();
    const model = buildFrameModel(tape);
    const fresh = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
    const replay = (
      await openReplay(tape, { device: fresh, createShaderModule: webgpu.createShaderModule })
    ).unwrap();
    const replayed: number[][] = [];
    const inputs: number[][] = [];
    const candidates: number[] = [];
    try {
      const plans = model.works.map((work) => {
        const output = workOutputs(work).find((entry) => entry.name === 'color0');
        assert(output);
        const source = work.bindings.find(
          (binding) => binding.groupIndex === 0 && binding.binding === 0,
        )?.resourceId;
        assert(source);
        const candidate = work.bindings.find(
          (binding) => binding.groupIndex === 0 && binding.binding === 3,
        )?.resourceId;
        return {
          work,
          ids: [output.request.resourceId, source, ...(candidate ? [candidate] : [])],
        };
      });
      const reads = (
        await replay.readAtWorks(
          plans.flatMap(({ work, ids }) =>
            ids.map((resourceId) => ({ resourceId, workIndex: work.workIndex })),
          ),
        )
      ).unwrap();
      let cursor = 0;
      const next = () => {
        const read = reads[cursor++];
        assert(read);
        return read.unwrap().bytes;
      };
      for (const [planIndex, plan] of plans.entries()) {
        replayed.push(decode(next()));
        inputs.push(decode(next()));
        if (plan.ids.length === 3) {
          const data = next();
          const value = new DataView(data.buffer, data.byteOffset, data.byteLength).getFloat32(
            0,
            true,
          );
          if (whiteBalanceCases[planIndex]?.exposure !== 1) {
            candidates.push(value);
          }
        }
      }
    } finally {
      (await replay.dispose()).unwrap();
      webgpu.disposeDevice(fresh);
    }
    return {
      bytes,
      digest: tapeDigest(bytes),
      live,
      replayed,
      inputs,
      candidates,
      errors,
      works: model.works.map((work) => ({
        workIndex: work.workIndex,
        pipeline: work.pipeline,
        bindings: work.bindings,
      })),
      unseededResources: model.unseededResources,
    };
  } finally {
    (await recorder.dispose()).unwrap();
    webgpu.disposeDevice(nativeDevice);
  }
}

export function verifyWhiteBalance(evidence: Awaited<ReturnType<typeof captureWhiteBalance>>) {
  expect(evidence.errors).toEqual([]);
  expect(evidence.works).toHaveLength(whiteBalanceCases.length);
  expect(evidence.replayed).toEqual(evidence.live);
  expect(evidence.inputs).toEqual(whiteBalanceCases.map((sample) => [...sample.rgb, 0.75]));
  expect(evidence.candidates).toEqual([2]);
  for (const [index, sample] of whiteBalanceCases.entries()) {
    const actual = evidence.live[index];
    assert(actual);
    expect(actual[3]).toBe(0.75);
    for (const [channel, expected] of sample.expected.entries()) {
      // Half-float target rounding; much smaller than the original color-space error.
      expect(Math.abs((actual[channel] ?? Number.NaN) - expected), sample.name).toBeLessThan(0.004);
    }
  }
}
