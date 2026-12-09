import { describe, expect, it } from 'vitest';
import {
  BINDING_KIND_BUFFER,
  BINDING_KIND_SCENE_RT_INSTANCES,
  BINDING_KIND_SCENE_TLAS,
  CMD_DEF_BINDING_SET,
  cmdHeader,
  FrameRecorder,
} from '../command-stream.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import type { BufferId, ShaderProgramId } from '../handles.js';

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
});
