import type { ShaderModule } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { expect, it, vi } from 'vitest';
import { createPostProcessParamsOwner } from '../assembly/post-process-params';
import {
  collectRequiredFullscreenPostProcesses,
  isStandardPostProcessSource,
  registerStandardPostProcessBuiltins,
} from '../assembly/render-feature-post-processes';
import {
  type CompileShaderModule,
  prewarmFullscreenPostProcesses,
} from '../assembly/webgpu-ready-shaders';
import { withBuiltinRenderFeatures } from '../features/builtins';
import { createFullscreenRenderFeature } from '../features/fullscreen';
import { entryHasDepthRead, type PostProcessShaderEntry } from '../fullscreen-post-process-pass';
import { RhiErrorListenerRegistry } from '../lifecycle';

it('prepares standard programs at the native pass and honors explicit feature requirements', async () => {
  const programs = collectRequiredFullscreenPostProcesses([]);
  const [aliased, unused] = programs;
  if (aliased === undefined || unused === undefined) throw new Error('Expected Standard programs');
  const custom = { identity: 'custom-effect', source: 'custom WGSL' };
  const requirements = collectRequiredFullscreenPostProcesses([
    createFullscreenRenderFeature(aliased),
    createFullscreenRenderFeature(custom),
  ]);
  expect(isStandardPostProcessSource(aliased.source)).toBe(true);
  expect(isStandardPostProcessSource(custom.source)).toBe(false);
  expect(() =>
    collectRequiredFullscreenPostProcesses([
      createFullscreenRenderFeature({ ...custom, identity: aliased.identity }),
    ]),
  ).toThrow();

  const module = {} as ShaderModule;
  const compile = vi.fn<CompileShaderModule>().mockResolvedValue(module);
  const seed = vi.fn();
  await prewarmFullscreenPostProcesses(requirements, compile, seed, true);
  expect(compile.mock.calls.map(([source]) => source)).toEqual([aliased.source, custom.source]);
  expect(seed).toHaveBeenCalledTimes(2);
  compile.mockClear();
  await prewarmFullscreenPostProcesses(requirements, compile, seed, false);
  expect(compile.mock.calls.map(([source]) => source)).toContain(unused.source);
  expect(compile).toHaveBeenCalledTimes(requirements.length);
});

it('retains Standard shader parameters across empty Feature frames and device recovery', async () => {
  const adapter = (await rhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  registerStandardPostProcessBuiltins(owner);
  const required = new Map(
    collectRequiredFullscreenPostProcesses(withBuiltinRenderFeatures([])).map((entry) => [
      entry.identity,
      entry.source,
    ]),
  );
  const buffers = new Map<string, object>();
  for (const [id, entry] of owner.builtinEntries) {
    expect(required.get(id)).toBe(entry.source);
    const buffer = owner.getBuffer(id);
    if (entry.params === undefined && !entryHasDepthRead(entry)) expect(buffer, id).toBeUndefined();
    else {
      expect(buffer, id).toBeDefined();
      buffers.set(id, buffer as object);
    }
  }
  expect(buffers.has('forgeax.lens-effects')).toBe(true);
  expect(buffers.has('forgeax.outline.composite')).toBe(true);
  expect(owner.builtinEntries.has('forgeax.smaa.edges')).toBe(true);
  expect(buffers.has('forgeax.lens-flare.composite')).toBe(true);
  const empty = owner.prepare(new Map()).unwrap();
  owner.accept(empty);
  owner.featureEntries = new Map();
  owner.discard(empty);
  for (const [id, buffer] of buffers) expect(owner.getBuffer(id)).toBe(buffer);
  const replacement = (await adapter.requestDevice()).unwrap();
  const recovery = owner.prepareRecovery(replacement).unwrap();
  owner.publishRecovery(recovery);
  for (const [id, buffer] of buffers) {
    expect(owner.getBuffer(id), id).toBeDefined();
    expect(owner.getBuffer(id), id).not.toBe(buffer);
  }
  owner.dispose();
});

it('retains graph-admitted params when native pipeline preparation aborts the frame', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const destroy = vi.spyOn(device, 'destroyBuffer');
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  const entry: PostProcessShaderEntry = {
    source: 'synthetic',
    params: { byteSize: 32, defaultValue: new Uint8Array(32) },
  };
  const entries = new Map([['overlay', entry]]);
  const admitted = owner.prepare(entries).unwrap();
  owner.accept(admitted);
  owner.featureEntries = entries;
  const buffer = owner.getBuffer('overlay');
  expect(buffer).toBeDefined();
  // Graph admission precedes the native shadow PSO preparation barrier.
  owner.discard(admitted);
  expect(destroy.mock.calls.some(([value]) => value === buffer)).toBe(false);
  const reused = owner.prepare(entries).unwrap();
  expect(reused.buffers.get('overlay')).toBe(buffer);
  owner.discard(reused);
  expect(destroy).not.toHaveBeenCalled();
  owner.dispose();
  expect(destroy).toHaveBeenCalledExactlyOnceWith(buffer);
});

it('discards params which never entered the accepted graph', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const destroy = vi.spyOn(device, 'destroyBuffer');
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  const candidate = owner
    .prepare(
      new Map([
        [
          'overlay',
          {
            source: 'synthetic',
            params: { byteSize: 32, defaultValue: new Uint8Array(32) },
          },
        ],
      ]),
    )
    .unwrap();
  owner.discard(candidate);
  expect(destroy).toHaveBeenCalledExactlyOnceWith(candidate.buffers.get('overlay'));
  expect(owner.getBuffer('overlay')).toBeUndefined();
});

it('transfers disposal ownership on admission and retires a superseded buffer once', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const destroy = vi.spyOn(device, 'destroyBuffer');
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  const entry: PostProcessShaderEntry = {
    source: 'first',
    params: { byteSize: 32, defaultValue: new Uint8Array(32) },
  };
  const firstEntries = new Map([['overlay', entry]]);
  const first = owner.prepare(firstEntries).unwrap();
  const buffer = first.buffers.get('overlay');
  owner.accept(first);
  owner.featureEntries = firstEntries;
  const replacementEntries = new Map([['overlay', { ...entry, source: 'replacement' }]]);
  owner.accept(owner.prepare(replacementEntries).unwrap());
  owner.featureEntries = replacementEntries;
  await device.queue.onSubmittedWorkDone();
  owner.discard(first);
  expect(destroy.mock.calls.filter(([value]) => value === buffer)).toHaveLength(1);
  owner.dispose();
});

it('keeps accepted candidates detached across builtin registration and late discard', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const destroy = vi.spyOn(device, 'destroyBuffer');
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  const entry: PostProcessShaderEntry = {
    source: 'overlay',
    params: { byteSize: 32, defaultValue: new Uint8Array(32) },
  };
  const entries = new Map([['overlay', entry]]);
  const first = owner.prepare(entries).unwrap();
  owner.accept(first);
  owner.featureEntries = entries;
  const overlay = first.buffers.get('overlay');
  const unregister = owner.registerBuiltinPostProcess('builtin', { ...entry, source: 'builtin' });
  const builtin = owner.getBuffer('builtin');
  expect(first.buffers.has('builtin')).toBe(false);
  const second = owner.prepare(entries).unwrap();
  owner.accept(second);
  owner.discard(first);
  expect(destroy).not.toHaveBeenCalled();
  unregister();
  expect(second.buffers.get('builtin')).toBe(builtin);
  expect(owner.getBuffer('builtin')).toBeUndefined();
  expect(owner.getBuffer('overlay')).toBe(overlay);
  owner.discard(second);
  owner.dispose();
  await device.queue.onSubmittedWorkDone();
  expect(destroy.mock.calls.filter(([buffer]) => buffer === overlay)).toHaveLength(1);
  expect(destroy.mock.calls.filter(([buffer]) => buffer === builtin)).toHaveLength(1);
});

it('reuses the active params map as the steady-state candidate and rebuilds on any change', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  const entry: PostProcessShaderEntry = {
    source: 'steady',
    params: { byteSize: 32, defaultValue: new Uint8Array(32) },
  };
  const entries = new Map([['overlay', entry]]);
  const first = owner.prepare(entries).unwrap();
  owner.accept(first);
  owner.featureEntries = entries;
  const steady = owner.prepare(entries).unwrap();
  // Unchanged declarations: the active map itself, with nothing created.
  expect(steady.buffers).toBe(first.buffers);
  expect(steady.created).toEqual([]);
  owner.accept(steady);
  expect(owner.getBuffer('overlay')).toBe(first.buffers.get('overlay'));
  // An added declaration and a replaced params value each need a new candidate.
  const added = new Map([
    ['overlay', entry],
    ['tint', { source: 'tint', params: { byteSize: 16, defaultValue: new Uint8Array(16) } }],
  ]);
  const grown = owner.prepare(added).unwrap();
  expect(grown.buffers).not.toBe(first.buffers);
  expect(grown.buffers.get('overlay')).toBe(first.buffers.get('overlay'));
  owner.discard(grown);
  const edited = owner
    .prepare(
      new Map([
        [
          'overlay',
          { ...entry, params: { byteSize: 32, defaultValue: new Uint8Array(32).fill(1) } },
        ],
      ]),
    )
    .unwrap();
  expect(edited.buffers).not.toBe(first.buffers);
  expect(edited.buffers.get('overlay')).not.toBe(first.buffers.get('overlay'));
  owner.discard(edited);
  // A removed declaration orphans the active buffer, so the map is rebuilt.
  const removed = owner.prepare(new Map()).unwrap();
  expect(removed.buffers).not.toBe(first.buffers);
  expect(removed.buffers.size).toBe(0);
  owner.dispose();
});

it('keeps simultaneous draws distinct, reuses their slots after submission and retires surplus on the owning queue', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const retire: Array<() => void> = [];
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
    (owningDevice, release) => {
      expect(owningDevice).toBe(device);
      retire.push(release);
    },
  );
  const unregister = owner.registerBuiltinPostProcess('effect', {
    source: 'effect',
    params: { byteSize: 32, defaultValue: new Uint8Array(32) },
  });
  const primary = owner.getBuffer('effect');
  const create = vi.spyOn(device, 'createBuffer');
  const destroy = vi.spyOn(device, 'destroyBuffer');
  owner.beginRecording();
  expect(owner.getBuffer('effect', 'write')).toBe(primary);
  const duplicate = owner.getBuffer('effect', 'write');
  expect(duplicate).toBeDefined();
  expect(duplicate).not.toBe(primary);
  expect(owner.getBuffer('effect')).toBe(primary);
  owner.finishRecording();
  for (let frame = 0; frame < 60; frame++) {
    owner.beginRecording();
    expect(owner.getBuffer('effect', 'write')).toBe(primary);
    expect(owner.getBuffer('effect', 'write')).toBe(duplicate);
    owner.finishRecording();
  }
  expect(create).toHaveBeenCalledTimes(1);
  expect(retire).toHaveLength(0);
  owner.beginRecording();
  expect(owner.getBuffer('effect', 'write')).toBe(primary);
  owner.finishRecording();
  expect(retire).toHaveLength(1);
  expect(destroy).not.toHaveBeenCalled();
  retire.pop()?.();
  expect(destroy).toHaveBeenCalledExactlyOnceWith(duplicate);
  unregister();
  owner.dispose();
});

it('allocates one recovery buffer when a feature also declares a builtin effect', async () => {
  const adapter = (await rhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const replacement = (await adapter.requestDevice()).unwrap();
  const owner = createPostProcessParamsOwner(
    { device, errorRegistry: new RhiErrorListenerRegistry() },
    vi.fn(),
  );
  const effect = { source: 'shared', params: { byteSize: 32, defaultValue: new Uint8Array(32) } };
  owner.registerBuiltinPostProcess('shared', effect);
  owner.featureEntries = new Map([['shared', effect]]);
  const create = vi.spyOn(replacement, 'createBuffer');
  const destroy = vi.spyOn(replacement, 'destroyBuffer');
  const recovery = owner.prepareRecovery(replacement).unwrap();
  owner.discardRecovery(recovery);
  owner.dispose();
  expect(create).toHaveBeenCalledTimes(1);
  expect(destroy).toHaveBeenCalledExactlyOnceWith(create.mock.results[0]?.value.unwrap());
});
