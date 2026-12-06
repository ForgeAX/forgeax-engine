import { rhi as nullRhi } from '@forgeax/engine-rhi-null';
import { describe, expect, it } from 'vitest';
import {
  BINDING_KIND_BUFFER,
  BINDING_KIND_SCENE_RT_INSTANCES,
  BINDING_KIND_SCENE_RT_TRIANGLES,
  BINDING_KIND_SCENE_TLAS,
  CMD_DEF_BINDING_SET,
  cmdHeader,
  FrameRecorder,
  PHYS_DEF_BINDING_SET,
} from '../command-stream.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { BufferId, ShaderProgramId } from '../handles.js';
import { createRenderKernel } from '../index.js';
import { createLumenHwrtKernelFeature } from '../pipeline/features/lumen-hwrt-feature.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import type { KernelStandardPipelineFrame } from '../pipeline/types.js';
import { RhiPhysicalExecutor } from '../rhi-replay.js';

describe('render-kernel scene acceleration binding ABI', () => {
  it('encodes BINDING_KIND_SCENE_TLAS (6) and BINDING_KIND_SCENE_RT_INSTANCES (7) identically to kernel-wgpu', () => {
    const recorder = new FrameRecorder();
    recorder.reset();
    const outBuf = 42 as BufferId;
    const setId = recorder
      .beginBindingSet()
      .bindSceneTlas(0)
      .bindSceneRtInstances(1)
      .bindBuffer(2, outBuf, 16)
      .finish();

    expect(setId).toBe(1);
    const words = recorder.commandSlice;
    expect(words[0]).toBe(cmdHeader(CMD_DEF_BINDING_SET, 3 + 3 * 3));
    expect(words[1]).toBe(1);
    expect(words[2]).toBe(3);

    // Entry 0: slot 0, kind SCENE_TLAS (6)
    expect(words[3]).toBe((BINDING_KIND_SCENE_TLAS << 16) | 0);
    expect(words[4]).toBe(0);
    expect(words[5]).toBe(0);

    // Entry 1: slot 1, kind SCENE_RT_INSTANCES (7)
    expect(words[6]).toBe((BINDING_KIND_SCENE_RT_INSTANCES << 16) | 1);
    expect(words[7]).toBe(0);
    expect(words[8]).toBe(0);

    // Entry 2: slot 2, kind BUFFER (3)
    expect(words[9]).toBe((BINDING_KIND_BUFFER << 16) | 2);
    expect(words[10]).toBe(42);
    expect(words[11]).toBe(16);
  });

  it('lowers bindSceneTlas and bindSceneRtInstances through CompiledKernelGraph compute passes', () => {
    interface Frame {
      readonly outBuf: BufferId;
      readonly shader: ShaderProgramId;
    }

    const builder = new KernelRenderGraphBuilder<Frame>();
    const outBufHandle = builder.importBuffer('rtOut', (f) => f.outBuf);
    builder.addComputePass('rt-probe', {
      bufferWrites: [outBufHandle],
      encode(pass, frame, resources) {
        const b = resources.beginBindingSet();
        resources.bindSceneTlas(b, 0);
        resources.bindSceneRtInstances(b, 1);
        b.bindBuffer(2, resources.buffer(outBufHandle), 0);
        const setId = b.finish();
        pass.dispatch(frame.shader, setId, 0, 0, 1, 1, 1);
      },
    });
    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const recorder = new FrameRecorder();
    recorder.reset();
    compiled.value.record(recorder, {
      outBuf: 7 as BufferId,
      shader: 9 as ShaderProgramId,
    });

    const words = recorder.commandSlice;
    let foundTlas = false;
    let foundInstances = false;
    for (let cursor = 0; cursor < words.length; ) {
      const hdr = words[cursor] as number;
      const opcode = hdr & 0xffff;
      const len = hdr >>> 16;
      if (opcode === CMD_DEF_BINDING_SET) {
        for (let off = cursor + 3; off < cursor + len; off += 3) {
          const kind = (words[off] as number) >>> 16;
          if (kind === BINDING_KIND_SCENE_TLAS) foundTlas = true;
          if (kind === BINDING_KIND_SCENE_RT_INSTANCES) foundInstances = true;
        }
      }
      cursor += len;
    }
    expect(foundTlas).toBe(true);
    expect(foundInstances).toBe(true);
  });

  it('returns kernel-capability-unsupported when RhiPhysicalExecutor encounters scene acceleration bindings', async () => {
    const adapter = (await nullRhi.requestAdapter()).unwrap();
    const device = (await adapter.requestDevice()).unwrap();
    const exec = new RhiPhysicalExecutor(device);
    const physCmds = new Uint32Array([
      cmdHeader(PHYS_DEF_BINDING_SET, 6),
      1,
      1,
      (BINDING_KIND_SCENE_TLAS << 16) | 0,
      0,
      0,
    ]);
    const res = exec.executePhysicalStream(physCmds, new Uint8Array(0));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('kernel-capability-unsupported');
    }
  });

  it('installs LumenHwrtKernelFeature 5-pass HWRT GI & Reflections topology onto standard KernelRenderGraph', async () => {
    const adapter = (await nullRhi.requestAdapter()).unwrap();
    const device = (await adapter.requestDevice()).unwrap();
    const kernelRes = await createRenderKernel({
      device,
      createShaderModuleImmediate: nullRhi.createShaderModuleImmediate,
    });
    expect(kernelRes.ok).toBe(true);
    if (!kernelRes.ok) return;
    const kernel = kernelRes.value;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const lumenRes = createLumenHwrtKernelFeature(kernel.assets, {
      historyPool,
      raysPerProbe: 2,
      giIntensity: 1.2,
      reflectionsIntensity: 0.9,
    });
    expect(lumenRes.ok).toBe(true);
    if (!lumenRes.ok) return;

    const pipeline = createKernelStandardPipeline({
      supportsScene4Bgl: true,
      mrtGBuffer: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
      sampleCount: 1,
      hasShadow: false,
      hasSkybox: false,
      hasEnvBackground: false,
      hasTransparent: false,
      hasBloom: false,
      hasSsao: false,
      hasFxaa: false,
      hasUiOverlay: false,
      hasDebugLines: false,
      hasReadback: false,
      headless: false,
    });
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const buildRes = pipeline.build(builder, [lumenRes.value.feature]);
    expect(buildRes.ok).toBe(true);
    const compiledRes = builder.compile({ surfaceSize: { width: 320, height: 180 } });
    expect(compiledRes.ok).toBe(true);
    if (!compiledRes.ok) return;

    const info = compiledRes.value.inspect();
    const passNames = info.passes.map((p) => p.name);
    expect(passNames).toContain('lumen-hwrt.hzb');
    expect(passNames).toContain('lumen-hwrt.rc-update');
    expect(passNames).toContain('lumen-hwrt.rc-sh');
    expect(passNames).toContain('lumen-hwrt.sp-gather');
    expect(passNames).toContain('lumen-hwrt.sp-project');
    expect(passNames).toContain('lumen-hwrt.sp-filter');
    expect(passNames).toContain('lumen-hwrt.gi-resolve');
    expect(passNames).toContain('lumen-hwrt.refl-trace');
    expect(passNames).toContain('lumen-hwrt.refl-denoise');
    expect(passNames).toContain('lumen-hwrt.composite');

    const hasProbeRadianceDependency = (from: string, to: string, texture: string) =>
      info.dependencies.some(
        (dependency) =>
          dependency.kind === 'RAW' &&
          dependency.resource === `lumen-hwrt.${texture}` &&
          dependency.fromPass === `lumen-hwrt.${from}` &&
          dependency.toPass === `lumen-hwrt.${to}`,
      );
    expect(hasProbeRadianceDependency('sp-gather', 'sp-filter-oct0', 'sp-oct')).toBe(true);
    expect(hasProbeRadianceDependency('sp-filter-oct0', 'sp-filter-oct1', 'sp-oct-filt')).toBe(
      true,
    );
    expect(hasProbeRadianceDependency('sp-filter-oct1', 'sp-filter-oct2', 'sp-oct')).toBe(true);
    expect(hasProbeRadianceDependency('sp-filter-oct2', 'sp-project', 'sp-oct-filt')).toBe(true);
    expect(hasProbeRadianceDependency('sp-filter-oct2', 'refl-trace', 'sp-oct-filt')).toBe(true);

    // Verify runtime parameter updates & history reset work cleanly without recompiling graph.
    lumenRes.value.setParams({
      giEnabled: true,
      mode: 'irradiance-field',
      hardwareRayQuery: true,
      reflectionsEnabled: false,
      giIntensity: 1.5,
      raysPerProbe: 4,
    });
    lumenRes.value.resetHistory();

    // Verify BINDING_KIND_SCENE_RT_TRIANGLES (8) encodes cleanly on FrameRecorder.
    const rec = new FrameRecorder();
    rec.reset();
    rec.beginBindingSet().bindSceneTlas(0).bindSceneRtInstances(1).bindSceneRtTriangles(2).finish();
    const words = rec.commandSlice;
    expect(words[9]).toBe((BINDING_KIND_SCENE_RT_TRIANGLES << 16) | 2);

    lumenRes.value.dispose();
    historyPool.dispose();
    kernel.dispose();
    // Keep unused type reference alive for compile-time verification.
    const _frameTypeCheck: KernelStandardPipelineFrame | undefined = undefined;
    expect(_frameTypeCheck).toBeUndefined();
  });
});
