import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  type DynamicGeometryCandidate,
  type FrameReceipt,
  MeshResidencyError,
  type PreparedPublishedMeshResidency,
  type PublishedMeshPreparation,
  type Renderer,
  RenderPublicationError,
} from '@forgeax/engine-render';
import { err, ok } from '@forgeax/engine-types';
import { afterEach, expect, it, vi } from 'vitest';
import { RenderMeshResidency } from '../execution/render-mesh-residency';
import type {
  MeshResidencyRequest,
  MeshResidencyResponse,
} from '../execution/render-worker-protocol';
import { SourceMeshResidency } from '../execution/source-mesh-residency';

const identity = { source: 'transport-test', epoch: 1 };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function sourceFixture() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const mesh = createBoxGeometry(1, 1, 1).unwrap();
  const meshHandle = assets.create(mesh).unwrap();
  const messages: MeshResidencyRequest[] = [];
  let session: { source: string; epoch: number; generation: number } | undefined = {
    ...identity,
    generation: 7,
  };
  const source = new SourceMeshResidency(world, () =>
    session === undefined
      ? undefined
      : {
          ...session,
          post: (message, transfers) =>
            messages.push(structuredClone(message, { transfer: [...(transfers ?? [])] })),
        },
  );
  const respond = (kind: MeshResidencyResponse['kind'], deviceGeneration = 7, requestId = 1) =>
    source.receive({
      kind,
      requestId,
      identity,
      result: { ok: true, deviceGeneration },
    });
  return {
    world,
    assets,
    mesh,
    meshHandle,
    messages,
    source,
    respond,
    input: { world, entity: 42, meshHandle, mesh, assetRevision: 1 },
    session: (value: typeof session) => {
      session = value;
    },
  };
}
afterEach(() => vi.useRealTimers());

it('changes collective lease currentness before ready, release, clear and session invalidation are observable', async () => {
  const f = sourceFixture(),
    initial = f.source.currentnessToken();
  expect(initial).toBeDefined();
  expect(f.source.currentnessToken()).toBe(initial);
  const pending = f.source.prepare(f.input);
  expect(f.source.currentnessToken()).toBe(initial);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap(),
    ready = f.source.currentnessToken();
  expect(ready).not.toBe(initial);
  expect(f.source.currentnessToken()).toBe(ready);
  expect(lease.isCurrent()).toBe(true);
  f.session({ ...identity, epoch: 2, generation: 7 });
  expect(f.source.currentnessToken()).not.toBe(ready);
  expect(lease.isCurrent()).toBe(false);
  f.session({ ...identity, generation: 7 });
  const returned = f.source.currentnessToken();
  expect(lease.isCurrent()).toBe(true);
  const release = lease.release(true);
  expect(f.source.currentnessToken()).not.toBe(returned);
  expect(lease.isCurrent()).toBe(false);
  f.respond('mesh-released');
  await release;
  const released = f.source.currentnessToken();
  f.source.clear('reset');
  expect(f.source.currentnessToken()).not.toBe(released);
  f.session(undefined);
  expect(f.source.currentnessToken()).toBeUndefined();
});

it('clones only mesh POD and retains source buffers through remote preparation', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  const message = f.messages[0];
  expect(message?.kind).toBe('mesh-prepare');
  if (message?.kind !== 'mesh-prepare') throw new Error('missing preparation');
  expect(message.input).not.toHaveProperty('world');
  expect(message.input.mesh.vertices).toEqual(f.mesh.vertices);
  expect(message.input.mesh.vertices.buffer).not.toBe(f.mesh.vertices.buffer);
  expect(f.mesh.vertices.byteLength).toBeGreaterThan(0);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap();
  expect(lease.isCurrent()).toBe(true);
  const released = lease.release(true);
  expect(lease.isCurrent()).toBe(false);
  f.respond('mesh-released');
  await released;
});

it('fences Mesh retirement by device generation and ignores duplicate ready after retirement', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap();
  f.respond('mesh-retired', 8);
  expect(f.source.holdsPrepared(f.meshHandle, 1)).toBe(true);
  const ready = f.source.currentnessToken();
  f.respond('mesh-retired');
  expect(f.source.currentnessToken()).not.toBe(ready);
  expect(lease.isCurrent()).toBe(false);
  f.respond('mesh-ready');
  expect(f.source.holdsPrepared(f.meshHandle, 1)).toBe(false);
  const released = lease.release(true);
  f.respond('mesh-released');
  await released;
  f.assets.dispose();
});

it('moves an explicitly private snapshot while retaining borrowed World arrays and isolation', async () => {
  const f = sourceFixture();
  const snapshot = structuredClone(f.mesh);
  const expected = structuredClone(snapshot);
  const transfers = [snapshot.vertices.buffer as ArrayBuffer];
  const pending = f.source.prepare({ ...f.input, mesh: snapshot }, { transfers });
  expect(f.messages).toEqual([expect.objectContaining({ kind: 'mesh-reserve', requestId: 1 })]);
  expect(snapshot.vertices.byteLength).toBeGreaterThan(0);
  f.respond('mesh-reserved');
  const message = f.messages[1];
  if (message?.kind !== 'mesh-prepare') throw new Error('missing preparation');
  expect(snapshot.vertices.byteLength).toBe(0);
  expect(f.mesh.vertices.byteLength).toBeGreaterThan(0);
  f.mesh.vertices[0] = 123;
  expect(message.input.mesh).toEqual(expected);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap();
  expect(lease.isCurrent()).toBe(true);
  const released = lease.release(true);
  f.respond('mesh-released');
  await released;
});

it.each([
  false,
  true,
])('waits for release after abort with private transfer=%s and late ready', async (owned) => {
  const f = sourceFixture();
  const abort = new AbortController();
  const settled = vi.fn();
  const snapshot = owned ? structuredClone(f.mesh) : f.mesh;
  const pending = f.source
    .prepare(
      { ...f.input, mesh: snapshot },
      {
        signal: abort.signal,
        ...(owned ? { transfers: [snapshot.vertices.buffer as ArrayBuffer] } : {}),
      },
    )
    .then((result) => {
      settled();
      return result;
    });
  abort.abort();
  expect(f.mesh.vertices.byteLength).toBeGreaterThan(0);
  expect(f.messages[1]).toMatchObject({ kind: 'mesh-release', requestId: 1, evict: true });
  if (owned) {
    f.respond('mesh-reserved');
    expect(f.messages).toHaveLength(2);
    expect(snapshot.vertices.byteLength).toBeGreaterThan(0);
  }
  f.respond('mesh-ready');
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  f.respond('mesh-released');
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: 'dynamic-geometry-gpu-not-ready' },
  });
});

it.each([
  'ready-generation',
  'session-generation',
] as const)('rejects %s mismatch only after cleanup', async (mode) => {
  const f = sourceFixture();
  const settled = vi.fn();
  const pending = f.source.prepare(f.input).then((result) => {
    settled();
    return result;
  });
  if (mode === 'session-generation') f.session({ ...identity, generation: 8 });
  f.respond('mesh-ready', 8);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(f.messages[1]?.kind).toBe('mesh-release');
  f.respond('mesh-released');
  expect((await pending).ok).toBe(false);
});

it('does not accept a release ACK from a different native generation', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const released = (await pending).unwrap().release(true);
  const failed = expect(released).rejects.toMatchObject({ code: 'dynamic-geometry-gpu-not-ready' });
  f.respond('mesh-released', 8);
  await failed;
});

it('invalidates old leases when a replacement epoch keeps the same native generation', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap();
  f.source.clear('worker replaced');
  f.session({ ...identity, epoch: 2, generation: 7 });
  expect(lease.isCurrent()).toBe(false);
  await expect(lease.release(true)).rejects.toMatchObject({
    code: 'dynamic-geometry-gpu-not-ready',
  });
});

it.each([
  'ready',
  'releasing',
  'preparing',
] as const)('settles old lease cleanup only after confirmed receiver disposal: %s', async (state) => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  if (state === 'preparing') {
    f.source.confirmRetirement();
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: 'dynamic-geometry-gpu-not-ready' },
    });
  } else {
    f.respond('mesh-ready');
    const lease = (await pending).unwrap();
    const released = state === 'releasing' ? lease.release(false) : undefined;
    const messages = f.messages.length;
    f.source.confirmRetirement();
    if (released !== undefined) await released;
    expect(lease.isCurrent()).toBe(false);
    await lease.release(true);
    expect(f.messages).toHaveLength(messages);
  }
  expect(f.source.hasUnreleasedMeshes).toBe(false);
});

it('escalates committed release to eviction on dispose while retaining one completion fence', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap();
  const released = lease.release(false);
  const disposed = f.source.dispose();
  expect(
    f.messages.slice(1).map((message) => message.kind === 'mesh-release' && message.evict),
  ).toEqual([false, true]);
  f.respond('mesh-released');
  await Promise.all([released, disposed]);
});

it('settles missing release ACK as failure without leaving preparation pending', async () => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  const failed = expect(pending).rejects.toMatchObject({ code: 'dynamic-geometry-gpu-not-ready' });
  await vi.advanceTimersByTimeAsync(60_000);
  await failed;
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects preparation when cancellation cannot prove its physical release', async () => {
  const f = sourceFixture();
  const controller = new AbortController();
  const pending = f.source.prepare(f.input, { signal: controller.signal });
  const failed = expect(pending).rejects.toMatchObject({
    code: 'dynamic-geometry-gpu-failed',
    detail: { actual: { code: 'mesh-residency-gpu-failed', actual: 'native fence rejected' } },
  });
  controller.abort();
  f.source.receive({
    kind: 'mesh-released',
    requestId: 1,
    identity,
    result: {
      ok: false,
      error: {
        code: 'mesh-residency-gpu-failed',
        expected: 'release succeeds',
        hint: 'rebuild paired owner',
        actual: 'native fence rejected',
      },
    },
  });
  await failed;
});

it('preserves a content conflict as invalid preparation after confirmed cleanup', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  const failure = new RenderPublicationError({ reason: 'shape', subject: 'conflicting mesh' });
  f.source.receive({
    kind: 'mesh-ready',
    requestId: 1,
    identity,
    result: { ok: false, error: failure },
  });
  f.respond('mesh-released');
  expect(await pending).toMatchObject({
    ok: false,
    error: {
      code: 'dynamic-geometry-invalid',
      detail: { actual: { code: failure.code, detail: failure.detail } },
    },
  });
});

it('bounds source standalone preparation requests before allocating a 33rd transport owner', async () => {
  const f = sourceFixture();
  const pending = Array.from({ length: 32 }, () =>
    f.source.prepare(f.input).catch((cause) => cause),
  );
  expect(await f.source.prepare(f.input)).toMatchObject({
    ok: false,
    error: { code: 'dynamic-geometry-budget-exceeded', detail: { used: 32, limit: 32 } },
  });
  expect(f.messages).toHaveLength(32);
  f.source.clear('test ended');
  await Promise.all(pending);
});

it('preserves receiver refusal details and escalates unknown throws without a ready response', async () => {
  const f = sourceFixture();
  const conflict = new RenderPublicationError({
    reason: 'shape',
    subject: 'mesh identity mismatch',
  });
  const prepare = vi
    .fn()
    .mockResolvedValueOnce(err(conflict))
    .mockRejectedValueOnce(new Error('uncertain physical ownership'));
  const post = vi.fn();
  const receiver = new RenderMeshResidency(
    { preparePublishedMeshResidency: prepare } as unknown as Renderer,
    identity,
    post,
  );
  const input = { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 };
  await receiver.receive({ kind: 'mesh-prepare', requestId: 1, input });
  expect(prepare).toHaveBeenCalledWith(input, 'received', {
    signal: expect.any(AbortSignal),
    onRetired: expect.any(Function),
  });
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'mesh-ready',
      result: {
        ok: false,
        error: {
          code: conflict.code,
          expected: conflict.expected,
          hint: conflict.hint,
          detail: conflict.detail,
        },
      },
    }),
  );
  post.mockClear();
  await expect(receiver.receive({ kind: 'mesh-prepare', requestId: 2, input })).rejects.toThrow(
    'uncertain physical ownership',
  );
  expect(post).not.toHaveBeenCalled();
  await receiver.dispose();
});

it.each([
  undefined,
  41,
])('rejects candidate pipeline facts bound to a different entity: %s', async (entity) => {
  const f = sourceFixture();
  const prepare = vi.fn();
  const post = vi.fn();
  const receiver = new RenderMeshResidency(
    { preparePublishedMeshResidency: prepare } as unknown as Renderer,
    identity,
    post,
  );
  // Malformed wire data must fail before creating a physical preparation lease.
  const input = {
    ...identity,
    meshHandle: f.meshHandle,
    mesh: f.mesh,
    pipelinePreparation: { entity: 42 },
  } as PublishedMeshPreparation;
  await receiver.receive({
    kind: 'mesh-prepare',
    requestId: 1,
    input,
    ...(entity === undefined ? {} : { entity }),
  });
  expect(prepare).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'mesh-ready',
      result: expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'dynamic-geometry-invalid' }),
      }),
    }),
  );
  await receiver.dispose();
});

it('aborts an unfinished receiver preparation before waiting for its physical release', async () => {
  const f = sourceFixture();
  const aborted = deferred<void>();
  const releaseFence = deferred<void>();
  const prepare = vi.fn(async (_input, _ownership, options: { signal: AbortSignal }) => {
    await new Promise<void>((resolve) =>
      options.signal.addEventListener(
        'abort',
        () => {
          aborted.resolve();
          resolve();
        },
        { once: true },
      ),
    );
    await releaseFence.promise;
    return err(
      new MeshResidencyError(
        'mesh-residency-gpu-not-ready',
        'preparation remains current',
        'discard cancelled preparation',
      ),
    );
  });
  const post = vi.fn();
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: prepare,
      currentDeviceGeneration: () => 7,
    } as unknown as Renderer,
    identity,
    post,
  );
  const preparing = receiver.receive({
    kind: 'mesh-prepare',
    requestId: 1,
    entity: 42,
    input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: f.input.assetRevision },
  });
  const releasing = receiver.receive({ kind: 'mesh-release', requestId: 1, identity, evict: true });
  await aborted.promise;
  expect(post).not.toHaveBeenCalled();
  releaseFence.resolve();
  await Promise.all([preparing, releasing]);
  expect(post.mock.calls.filter(([message]) => message.kind === 'mesh-released')).toEqual([
    [{ kind: 'mesh-released', requestId: 1, identity, result: { ok: true, deviceGeneration: 7 } }],
  ]);
  await receiver.dispose();
});

it('bounds receiver preparations independently from source admission', async () => {
  const f = sourceFixture();
  const upload = deferred<ReturnType<typeof ok<PreparedPublishedMeshResidency>>>();
  const prepare = vi.fn(() => upload.promise);
  const post = vi.fn();
  const receiver = new RenderMeshResidency(
    { preparePublishedMeshResidency: prepare } as unknown as Renderer,
    identity,
    post,
  );
  const input = { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 };
  const pending = Array.from({ length: 32 }, (_, index) =>
    receiver.receive({ kind: 'mesh-prepare', requestId: index + 1, input }),
  );
  await receiver.receive({ kind: 'mesh-prepare', requestId: 33, input });
  expect(prepare).toHaveBeenCalledTimes(32);
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({
      requestId: 33,
      result: {
        ok: false,
        error: expect.objectContaining({ code: 'dynamic-geometry-budget-exceeded' }),
      },
    }),
  );
  upload.resolve(
    ok({
      deviceGeneration: 7,
      release: () => undefined,
    } as unknown as PreparedPublishedMeshResidency),
  );
  await Promise.all(pending);
  await receiver.receive({ kind: 'mesh-prepare', requestId: 34, input });
  expect(prepare).toHaveBeenCalledTimes(32);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({
      requestId: 34,
      result: {
        ok: false,
        error: expect.objectContaining({ code: 'dynamic-geometry-budget-exceeded' }),
      },
    }),
  );
  await receiver.dispose();
});

it.each([
  'ready',
  'preparing',
] as const)('keeps a receiver credit until the release fence completes for a %s mesh', async (stage) => {
  const f = sourceFixture();
  const first = deferred<ReturnType<typeof ok<PreparedPublishedMeshResidency>>>();
  const upload = deferred<ReturnType<typeof ok<PreparedPublishedMeshResidency>>>();
  const fence = deferred<void>();
  const prepare = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(() => upload.promise);
  const post = vi.fn();
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: prepare,
      inspect: () => ({ frame: { deviceGeneration: 7 } }),
    } as unknown as Renderer,
    identity,
    post,
  );
  const input = { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 };
  const firstLease = ok({
    deviceGeneration: 7,
    release: () => fence.promise,
  } as unknown as PreparedPublishedMeshResidency);
  const preparing = receiver.receive({ kind: 'mesh-prepare', requestId: 1, entity: 1, input });
  if (stage === 'ready') {
    first.resolve(firstLease);
    await preparing;
  }
  const released = receiver.receive({ kind: 'mesh-release', requestId: 1, identity, evict: true });
  if (stage === 'preparing') {
    first.resolve(firstLease);
    await Promise.resolve();
  }
  const pending = Array.from({ length: 31 }, (_, index) =>
    receiver.receive({ kind: 'mesh-prepare', requestId: index + 2, entity: index + 2, input }),
  );
  await receiver.receive({ kind: 'mesh-prepare', requestId: 33, entity: 33, input });
  expect(prepare).toHaveBeenCalledTimes(32);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({
      requestId: 33,
      result: {
        ok: false,
        error: expect.objectContaining({
          code: 'dynamic-geometry-budget-exceeded',
          detail: expect.objectContaining({ used: 32 }),
        }),
      },
    }),
  );
  fence.resolve();
  await Promise.all([preparing, released]);
  const replacement = receiver.receive({ kind: 'mesh-prepare', requestId: 34, entity: 34, input });
  expect(prepare).toHaveBeenCalledTimes(33);
  upload.resolve(
    ok({
      deviceGeneration: 7,
      release: () => undefined,
    } as unknown as PreparedPublishedMeshResidency),
  );
  await Promise.all([...pending, replacement]);
  await receiver.dispose();
});

it.each([
  'source',
  'receiver',
] as const)('does not scan ready retained meshes for a new %s preparation credit', async (endpoint) => {
  const f = sourceFixture();
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: async () =>
        ok({ deviceGeneration: 7, release: () => undefined }),
    } as unknown as Renderer,
    identity,
    () => {},
  );
  const prepare = async (requestId: number) => {
    if (endpoint === 'receiver') {
      await receiver.receive({
        kind: 'mesh-prepare',
        requestId,
        entity: requestId,
        input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 },
      });
    } else {
      const pending = f.source.prepare({ ...f.input, entity: requestId });
      f.source.receive({
        kind: 'mesh-ready',
        requestId,
        identity,
        result: { ok: true, deviceGeneration: 7 },
      });
      (await pending).unwrap();
    }
  };
  for (let requestId = 1; requestId <= 512; requestId++) await prepare(requestId);

  // Count visited owners rather than elapsed time, so runner load cannot
  // hide the quadratic startup cost of retaining already-ready meshes.
  let visited = 0;
  const values = Map.prototype.values;
  const spy = vi.spyOn(Map.prototype, 'values').mockImplementation(function* (
    this: Map<unknown, unknown>,
  ) {
    for (const value of values.call(this)) {
      visited++;
      yield value;
    }
    return undefined;
  });
  try {
    await prepare(513);
  } finally {
    spy.mockRestore();
    f.source.clear('test complete');
    await receiver.dispose();
  }
  expect(visited).toBeLessThanOrEqual(32);
});

it('fails preparation immediately before a Render session exists', async () => {
  const f = sourceFixture();
  f.session(undefined);
  expect(await f.source.prepare(f.input)).toMatchObject({
    ok: false,
    error: { code: 'dynamic-geometry-gpu-not-ready' },
  });
  expect(f.messages).toEqual([]);
});

it.each([true, false])('drains preparation cancelled before ready with evict=%s', async (evict) => {
  const f = sourceFixture();
  const upload = deferred<ReturnType<typeof ok<PreparedPublishedMeshResidency>>>();
  const fence = deferred<void>();
  const release = vi.fn(() => fence.promise);
  const post = vi.fn();
  const renderer = {
    preparePublishedMeshResidency: () => upload.promise,
    inspect: () => ({ frame: { deviceGeneration: 7 } }),
  } as unknown as Renderer;
  const receiver = new RenderMeshResidency(renderer, identity, post);
  const preparation = receiver.receive({
    kind: 'mesh-prepare',
    requestId: 1,
    entity: 42,
    input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 },
  });
  const released = receiver.receive({ kind: 'mesh-release', requestId: 1, identity, evict });
  upload.resolve(ok({ deviceGeneration: 7, release } as unknown as PreparedPublishedMeshResidency));
  await vi.waitFor(() => expect(release).toHaveBeenCalledWith(evict));
  expect(post).not.toHaveBeenCalled();
  const disposed = receiver.dispose();
  if (!evict) expect(release).toHaveBeenLastCalledWith(true);
  fence.resolve();
  await Promise.all([preparation, released, disposed]);
  expect(post).toHaveBeenCalledExactlyOnceWith({
    kind: 'mesh-released',
    requestId: 1,
    identity,
    result: { ok: true, deviceGeneration: 7 },
  });
});

it.each([
  'ready',
  'release',
  'abort',
  'replace',
  'clear',
] as const)('uses the shared in-flight credits while a batch member waits for %s', async (action) => {
  const f = sourceFixture(),
    controller = new AbortController();
  const pending = Array.from({ length: 32 }, () =>
    f.source.prepare(f.input).catch((cause) => cause),
  );
  const respond = (kind: MeshResidencyResponse['kind'], requestId: number) =>
    f.source.receive({
      kind,
      requestId,
      identity,
      result: { ok: true, deviceGeneration: 7 },
    });
  let released: Promise<void> | undefined;
  if (action === 'release') {
    respond('mesh-ready', 1);
    const lease = (await pending[0]).unwrap();
    released = lease.release(true);
  }
  const waiting = f.source.prepare(f.input, { signal: controller.signal, waitForCapacity: true });
  const outcome = waiting.then(
    (value) => value,
    (cause) => cause,
  );
  expect(f.messages.filter((m) => m.kind === 'mesh-prepare')).toHaveLength(32);
  if (action === 'abort') controller.abort();
  if (action === 'replace') f.session({ ...identity, epoch: 2, generation: 7 });
  if (action === 'clear') f.source.clear('paired owner retired');
  else {
    respond(action === 'release' ? 'mesh-released' : 'mesh-ready', 1);
    if (action === 'replace') respond('mesh-released', 1);
  }
  if (action === 'ready' || action === 'release') {
    await vi.waitFor(() =>
      expect(f.messages.filter((m) => m.kind === 'mesh-prepare')).toHaveLength(33),
    );
    respond('mesh-ready', 33);
    expect((await outcome).ok).toBe(true);
  } else {
    expect(await outcome).toMatchObject(
      action === 'clear' ? { code: 'dynamic-geometry-gpu-not-ready' } : { ok: false },
    );
    expect(f.messages.filter((m) => m.kind === 'mesh-prepare')).toHaveLength(32);
  }
  await released;
  f.source.clear('test complete');
  await Promise.all(pending);
});

it.each([
  false,
  true,
])('orders a failed release with a batched ready or queued abort=%s', async (abort) => {
  const f = sourceFixture();
  const pending = Array.from({ length: 32 }, () => f.source.prepare(f.input).catch(() => {}));
  f.respond('mesh-ready');
  const first = await pending[0];
  if (!first?.ok) throw new Error('expected a prepared lease');
  const fence = first.value.release(true);
  if (fence === undefined) throw Error('expected a release fence');
  const released = fence.catch((cause) => cause);
  const controller = new AbortController();
  const waiting = f.source.prepare(f.input, { signal: controller.signal, waitForCapacity: true });
  const outcome = waiting.catch((cause) => cause);
  if (!abort) f.respond('mesh-ready', 7, 2);
  f.respond('mesh-released', 8);
  if (abort) queueMicrotask(() => controller.abort());
  await new Promise<void>((done) => setTimeout(done, 0));
  f.source.clear('test complete');
  expect(f.messages.some((message) => message.requestId === 33)).toBe(false);
  if (abort) expect(await outcome).toMatchObject({ ok: false });
  else expect(await outcome).toBe(await released);
  await Promise.all(pending);
});

it('keeps each waiter on the fences it saw before or after preparation was cancelled', async () => {
  const f = sourceFixture();
  const control = new AbortController();
  const pending = Array.from({ length: 32 }, (_, i) =>
    f.source.prepare(f.input, i === 0 ? { signal: control.signal } : undefined).catch(() => {}),
  );
  const early = f.source.prepare(f.input, { waitForCapacity: true }).catch((cause) => cause);
  control.abort();
  const late = f.source.prepare(f.input, { waitForCapacity: true }).catch((cause) => cause);
  f.respond('mesh-ready', 7, 2);
  f.respond('mesh-released', 8);
  await new Promise<void>((done) => setTimeout(done, 0));
  try {
    expect(f.messages.at(-1)?.requestId).toBe(33);
    f.respond('mesh-ready', 7, 33);
    expect(await late).toMatchObject({ code: 'dynamic-geometry-gpu-not-ready' });
    expect((await early).ok).toBe(true);
  } finally {
    f.source.clear('test complete');
    await Promise.all(pending);
  }
});

it('detaches cancelled capacity waits before any pending request finishes', async () => {
  const f = sourceFixture();
  const pending = Array.from({ length: 32 }, () => f.source.prepare(f.input).catch(() => {}));
  try {
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const waiting = f.source.prepare(f.input, { signal: controller.signal, waitForCapacity: true });
    controller.abort();
    expect((await waiting).ok).toBe(false);
    const cancelled = removed.mock.calls.length;
    f.respond('mesh-ready');
    await pending[0];
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removed.mock.calls).toHaveLength(cancelled);
  } finally {
    f.source.clear('test complete');
    await Promise.all(pending);
  }
});

it('refuses a batch member when every credit is a held standalone lease', async () => {
  const f = sourceFixture(),
    input = { world: f.world, meshHandle: f.meshHandle, mesh: f.mesh, assetRevision: 1 };
  const pending = Array.from({ length: 32 }, () => f.source.prepare(input));
  for (let requestId = 1; requestId <= 32; requestId++)
    f.source.receive({
      kind: 'mesh-ready',
      requestId,
      identity,
      result: { ok: true, deviceGeneration: 7 },
    });
  await Promise.all(pending);
  expect(await f.source.prepare(f.input, { waitForCapacity: true })).toMatchObject({
    ok: false,
    error: { code: 'dynamic-geometry-budget-exceeded', detail: { used: 32, limit: 32 } },
  });
  expect(f.messages).toHaveLength(32);
  f.source.clear('test complete');
});

function candidateFor(
  f: ReturnType<typeof sourceFixture>,
  entity = f.input.entity,
): DynamicGeometryCandidate {
  return {
    candidateId: `candidate-${entity}`,
    generation: 7,
    owner: f.source,
    world: f.world,
    entity,
    gpuReady: true,
    meshBytes: f.mesh.vertices.byteLength,
    revision: 1,
    topologyRevision: 1,
    meshHandle: f.meshHandle,
    fixedStep: 1,
    state: 'accepted',
  };
}

it('does not scan unrelated consumed entities for each candidate in a completed frame', async () => {
  const f = sourceFixture();
  const candidates: DynamicGeometryCandidate[] = [];
  const bindings = new Float64Array(512 * 2);
  for (let index = 0; index < 512; index++) {
    const candidate = candidateFor(f, index);
    const prepared = f.source.prepare({ ...f.input, entity: index });
    f.source.receive({
      kind: 'mesh-ready',
      requestId: index + 1,
      identity,
      result: { ok: true, deviceGeneration: 7 },
    });
    (await prepared).unwrap();
    candidates.push(candidate);
    bindings[index * 2] = index + 1;
  }
  f.source.complete({ frameId: 1, deviceGeneration: 7, sourceFixedStep: 1, bindings });
  // Count actual lookups, not elapsed time: host load must not make the
  // cross-entity quadratic regression nondeterministic.
  let lookups = 0;
  const get = Map.prototype.get;
  const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(function (
    this: Map<unknown, unknown>,
    key,
  ) {
    lookups++;
    return get.call(this, key);
  });
  let lanes: unknown[];
  try {
    lanes = candidates.map((candidate) => f.source.recordStageLane(candidate));
  } finally {
    spy.mockRestore();
    f.source.clear('test complete');
  }
  expect(lanes).toEqual(candidates.map(() => 'cpu'));
  expect(lookups).toBeLessThanOrEqual(candidates.length * 8);
});

it('keeps exact entity and mesh evidence across duplicate leases and release fences', async () => {
  const f = sourceFixture();
  const leases = [];
  for (let requestId = 1; requestId <= 2; requestId++) {
    const prepared = f.source.prepare(f.input);
    f.source.receive({
      kind: 'mesh-ready',
      requestId,
      identity,
      result: { ok: true, deviceGeneration: 7 },
    });
    leases.push((await prepared).unwrap());
  }
  const [firstLease, secondLease] = leases;
  if (firstLease === undefined || secondLease === undefined) throw new Error('missing mesh lease');
  const candidate = candidateFor(f);
  const proof = {
    frameId: 1,
    deviceGeneration: 7,
    sourceFixedStep: 1,
    bindings: new Float64Array([1, 0, 2, 1]),
  };
  f.source.complete(proof);
  expect(f.source.recordStageLane(candidate)).toBe('cpu');
  f.source.complete({ ...proof, bindings: new Float64Array([2, 1, 1, 0]) });
  expect(f.source.recordStageLane(candidate)).toBe('gpu');
  f.source.complete({
    ...proof,
    bindings: new Float64Array([1, 0, 2, 1, 1, 2]),
  });
  expect(f.source.recordStageLane(candidate)).toBe('mixed');
  f.source.complete({ ...proof, bindings: new Float64Array([1, 99]) });
  expect(f.source.recordStageLane(candidate)).toBeUndefined();
  f.source.complete({ ...proof, bindings: new Float64Array([1]) });
  expect(f.source.publishedFixedStep(f.world)).toBeUndefined();
  expect(f.source.recordStageLane(candidate)).toBeUndefined();
  f.source.complete(proof);
  expect(f.source.recordStageLane({ ...candidate, world: new World() })).toBeUndefined();
  expect(f.source.recordStageLane({ ...candidate, entity: 43 })).toBeUndefined();
  const otherMesh = f.assets.create(createBoxGeometry(2, 1, 1).unwrap()).unwrap();
  expect(f.source.recordStageLane({ ...candidate, meshHandle: otherMesh })).toBeUndefined();
  const first = firstLease.release(true);
  expect(f.source.recordStageLane(candidate)).toBe('gpu');
  f.respond('mesh-released');
  await first;
  f.source.complete(proof);
  expect(f.source.recordStageLane(candidate)).toBe('gpu');
  f.source.complete({ ...proof, deviceGeneration: 8 });
  expect(f.source.publishedFixedStep(f.world)).toBeUndefined();
  expect(f.source.recordStageLane(candidate)).toBeUndefined();
  f.source.complete(proof);
  expect(f.source.recordStageLane(candidate)).toBe('gpu');
  f.source.complete({ ...proof, bindings: new Float64Array() });
  expect(f.source.recordStageLane(candidate)).toBeUndefined();
  f.source.complete(proof);
  const second = secondLease.release(true);
  expect(f.source.recordStageLane(candidate)).toBeUndefined();
  f.source.receive({
    kind: 'mesh-released',
    requestId: 2,
    identity,
    result: { ok: true, deviceGeneration: 7 },
  });
  await second;
  f.source.clear('test complete');
});

it('seals transferable mesh evidence without truncating safe-integer request identities', async () => {
  const f = sourceFixture();
  let lane: 'cpu' | 'gpu' = 'cpu';
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: async () =>
        ok({
          deviceGeneration: 7,
          isCurrent: () => true,
          release: () => undefined,
          recordStageLane: () => ok(lane),
          consumeRecordStage: () => lane,
        }),
    } as unknown as Renderer,
    identity,
    () => {},
  );
  await receiver.receive({
    kind: 'mesh-prepare',
    requestId: Number.MAX_SAFE_INTEGER,
    entity: 42,
    input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 },
  });
  const frame = { frameId: 1, deviceGeneration: 7 } as FrameReceipt;
  const first = receiver.consumed(frame, 1);
  lane = 'gpu';
  const second = receiver.consumed({ ...frame, frameId: 2 }, 2);
  expect(Array.from(first.bindings)).toEqual([Number.MAX_SAFE_INTEGER, 0]);
  expect(Array.from(second.bindings)).toEqual([Number.MAX_SAFE_INTEGER, 1]);
  expect(first.bindings.buffer).not.toBe(second.bindings.buffer);
  const transferred = structuredClone(first, { transfer: [first.bindings.buffer] });
  expect(first.bindings.byteLength).toBe(0);
  expect(Array.from(transferred.bindings)).toEqual([Number.MAX_SAFE_INTEGER, 0]);
  expect(Array.from(receiver.consumed({ ...frame, frameId: 3 }, 3).bindings)).toEqual([
    Number.MAX_SAFE_INTEGER,
    1,
  ]);
  await receiver.dispose();
});

it('reads mesh release generation after its fence without constructing diagnostics', async () => {
  const f = sourceFixture();
  const fence = deferred<void>();
  let generation = 7;
  const inspect = vi.fn(() => {
    throw new Error('full diagnostics are unavailable');
  });
  const post = vi.fn();
  const receiver = new RenderMeshResidency(
    {
      currentDeviceGeneration: () => generation,
      inspect,
      preparePublishedMeshResidency: async () =>
        ok({ deviceGeneration: 7, release: () => fence.promise }),
    } as unknown as Renderer,
    identity,
    post,
  );
  await receiver.receive({
    kind: 'mesh-prepare',
    requestId: 1,
    input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 },
  });
  post.mockClear();
  const releasing = receiver.receive({ kind: 'mesh-release', requestId: 1, identity, evict: true });
  await Promise.resolve();
  expect(post).not.toHaveBeenCalled();
  generation = 8;
  fence.resolve();
  await releasing;
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'mesh-released',
      result: { ok: true, deviceGeneration: 8 },
    }),
  );
  expect(inspect).not.toHaveBeenCalled();
  await receiver.receive({ kind: 'mesh-release', requestId: 1, identity, evict: true });
  expect(inspect).not.toHaveBeenCalled();
  await receiver.dispose();
});

it('skips stale physical evidence without retiring its owner and rechecks recovery and replacement', async () => {
  const f = sourceFixture();
  let current = true;
  const release = vi.fn(() => undefined);
  const recordStageLane = vi.fn(() => {
    if (!current) throw new Error('stale physical evidence must not be requested');
    return ok('cpu' as const);
  });
  const receiver = new RenderMeshResidency(
    {
      currentDeviceGeneration: () => 7,
      preparePublishedMeshResidency: async () =>
        ok({
          deviceGeneration: 7,
          isCurrent: () => current,
          release,
          recordStageLane,
          consumeRecordStage: () => (current ? recordStageLane().value : undefined),
        }),
    } as unknown as Renderer,
    identity,
    () => {},
  );
  const prepare = (requestId: number) =>
    receiver.receive({
      kind: 'mesh-prepare',
      requestId,
      entity: 42,
      input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 },
    });
  const frame = { frameId: 1, deviceGeneration: 7 } as FrameReceipt;
  await prepare(1);
  expect(Array.from(receiver.consumed(frame, 1).bindings)).toEqual([1, 0]);
  recordStageLane.mockClear();
  current = false;
  for (let index = 0; index < 10; index++)
    expect(receiver.consumed({ ...frame, frameId: index + 2 }, index + 2).bindings).toHaveLength(0);
  expect(recordStageLane).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
  current = true;
  expect(Array.from(receiver.consumed({ ...frame, frameId: 12 }, 12).bindings)).toEqual([1, 0]);
  await receiver.receive({ kind: 'mesh-release', requestId: 1, identity, evict: true });
  await prepare(2);
  expect(Array.from(receiver.consumed({ ...frame, frameId: 13 }, 13).bindings)).toEqual([2, 0]);
  await receiver.dispose();
  expect(release).toHaveBeenCalledTimes(2);
});

it('retains current-frame rejection and unexpected physical failures after currentness preflight', async () => {
  const f = sourceFixture();
  let failure = false;
  const recordStageLane = vi.fn((frame: FrameReceipt) =>
    frame.frameId === 2
      ? ok('gpu' as const)
      : err(new RenderPublicationError({ reason: 'revision', subject: 'exact submitted frame' })),
  );
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: async () =>
        ok({
          deviceGeneration: 7,
          isCurrent: () => {
            if (failure) throw Error('physical owner failed');
            return true;
          },
          release: () => undefined,
          recordStageLane,
          consumeRecordStage: (frame: FrameReceipt) => {
            if (failure) throw Error('physical owner failed');
            const lane = recordStageLane(frame);
            return lane.ok ? lane.value : undefined;
          },
        }),
    } as unknown as Renderer,
    identity,
    () => {},
  );
  await receiver.receive({
    kind: 'mesh-prepare',
    requestId: 1,
    entity: 42,
    input: { ...identity, meshHandle: f.meshHandle, mesh: f.mesh, revision: 1 },
  });
  expect(
    receiver.consumed({ frameId: 1, deviceGeneration: 7 } as FrameReceipt, 1).bindings,
  ).toHaveLength(0);
  expect(
    Array.from(receiver.consumed({ frameId: 2, deviceGeneration: 7 } as FrameReceipt, 2).bindings),
  ).toEqual([1, 1]);
  expect(recordStageLane).toHaveBeenCalledTimes(2);
  failure = true;
  expect(() => receiver.consumed({ frameId: 3, deviceGeneration: 7 } as FrameReceipt, 3)).toThrow(
    'physical owner failed',
  );
  expect(recordStageLane).toHaveBeenCalledTimes(2);
  await receiver.dispose();
});

it('keeps unconfirmed preparation owned across both deadlines and ignores stale release messages', async () => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  const outcome = pending.catch((cause: unknown) => cause);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(f.messages).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.messages[1]?.kind).toBe('mesh-release');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(vi.getTimerCount()).toBe(0);
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  expect(await outcome).toMatchObject({
    code: 'dynamic-geometry-gpu-not-ready',
    expected: 'mesh release ACK for request 1 (started pending)',
    detail: { actual: 'mesh release fence timed out', generation: 7, revision: 1 },
  });
  expect(f.source.requiresRetirementAcknowledgement).toBe(true);
  f.respond('mesh-ready');
  f.respond('mesh-released', 8);
  f.respond('mesh-released', 7, 2);
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  expect(f.source.holdsPrepared(f.meshHandle, 1)).toBe(false);
  f.respond('mesh-released');
  expect(f.source.hasUnreleasedMeshes).toBe(false);
  expect(f.source.requiresRetirementAcknowledgement).toBe(false);
  f.assets.dispose();
});

it.each([
  true,
  false,
])('tracks a slow physical release until its matching ACK (recoverable %s)', async (recoverable) => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const barrier = deferred<void>();
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: async () =>
        ok({
          deviceGeneration: 7,
          release: () => barrier.promise,
        }),
      currentDeviceGeneration: () => 7,
    } as unknown as Renderer,
    identity,
    (message) => f.source.receive(message),
  );
  const pending = f.source.prepare(f.input, { recoverable });
  const prepare = f.messages[0];
  if (prepare?.kind !== 'mesh-prepare') throw Error('missing preparation');
  await receiver.receive(prepare);
  const lease = (await pending).unwrap();
  const released = lease.release(false);
  if (released === undefined) throw Error('expected a physical release fence');
  const outcome = released.catch((cause: unknown) => cause);
  const release = f.messages[1];
  if (release?.kind !== 'mesh-release') throw Error('missing release');
  const retiring = receiver.receive(release);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(f.source.holdsPrepared(f.meshHandle, 1)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  expect(await outcome).toMatchObject({
    code: 'dynamic-geometry-gpu-not-ready',
    expected: 'mesh release ACK for request 1 (started ready)',
    detail: { actual: 'mesh release fence timed out', generation: 7, revision: 1 },
  });
  expect(f.source.requiresRetirementAcknowledgement).toBe(!recoverable);
  expect(f.source.holdsPrepared(f.meshHandle, 1)).toBe(false);
  barrier.resolve();
  await retiring;
  expect(f.source.hasUnreleasedMeshes).toBe(false);
  expect(lease.isCurrent()).toBe(false);
  await receiver.dispose();
  f.assets.dispose();
});

it('keeps a failed release fenced until a confirmed shutdown', async () => {
  const f = sourceFixture();
  const pending = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const lease = (await pending).unwrap();
  const released = lease.release(false);
  f.respond('mesh-released', 8);
  await expect(released).rejects.toMatchObject({ code: 'dynamic-geometry-gpu-not-ready' });
  expect(f.source.requiresRetirementAcknowledgement).toBe(true);
  expect(f.source.holdsPrepared(f.meshHandle, 1)).toBe(false);
  f.source.confirmRetirement();
  expect(f.source.hasUnreleasedMeshes).toBe(false);
  await lease.release(true);
  f.assets.dispose();
});

it('keeps ownership if posting a release fails and settles the caller immediately', async () => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const source = new SourceMeshResidency(f.world, () => ({
    ...identity,
    generation: 7,
    post: (message) => {
      if (message.kind === 'mesh-release') throw Error('port closed');
    },
  }));
  const pending = source.prepare(f.input);
  source.receive({
    kind: 'mesh-ready',
    identity,
    requestId: 1,
    result: { ok: true, deviceGeneration: 7 },
  });
  const lease = (await pending).unwrap();
  await expect(lease.release(false)).rejects.toMatchObject({
    code: 'dynamic-geometry-gpu-not-ready',
  });
  expect(vi.getTimerCount()).toBe(0);
  expect(source.hasUnreleasedMeshes).toBe(true);
  expect(source.requiresRetirementAcknowledgement).toBe(true);
  expect(source.holdsPrepared(f.meshHandle, 1)).toBe(false);
  source.confirmRetirement();
  expect(source.hasUnreleasedMeshes).toBe(false);
  f.assets.dispose();
});

it('does not reuse unconfirmed release credits until a matching ACK arrives', async () => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const pending = Array.from({ length: 32 }, () => f.source.prepare(f.input));
  const settled = Promise.allSettled(pending);
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await settled).every((outcome) => outcome.status === 'rejected')).toBe(true);
  const overflow = f.source.prepare(f.input);
  expect(f.messages).toHaveLength(64);
  expect(await overflow).toMatchObject({
    ok: false,
    error: { code: 'dynamic-geometry-budget-exceeded', detail: { used: 32, limit: 32 } },
  });
  f.respond('mesh-released');
  const admitted = f.source.prepare(f.input);
  expect(f.messages[64]).toMatchObject({ kind: 'mesh-prepare', requestId: 33 });
  f.respond('mesh-ready', 7, 33);
  expect((await admitted).ok).toBe(true);
  f.source.confirmRetirement();
  expect(f.source.hasUnreleasedMeshes).toBe(false);
  f.assets.dispose();
});

it.each([
  false,
  true,
])('recovers a missing mesh release ACK without another physical release (evict %s)', async (evict) => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const release = vi.fn();
  let withheld: MeshResidencyResponse | undefined;
  const receiver = new RenderMeshResidency(
    {
      preparePublishedMeshResidency: async () => ok({ deviceGeneration: 7, release }),
      currentDeviceGeneration: () => 7,
    } as unknown as Renderer,
    identity,
    (message) => {
      if (message.kind === 'mesh-released' && !withheld) withheld = message;
      else f.source.receive(message);
    },
  );
  const prepared = f.source.prepare(f.input);
  const prepare = f.messages[0];
  if (prepare?.kind !== 'mesh-prepare') throw Error('missing preparation');
  await receiver.receive(prepare);
  const lease = (await prepared).unwrap();
  const fence = lease.release(evict);
  const first = f.messages[1];
  if (first?.kind !== 'mesh-release') throw Error('missing release');
  await receiver.receive(first);
  expect(release).toHaveBeenCalledWith(evict);
  expect(withheld?.kind).toBe('mesh-released');
  await vi.advanceTimersByTimeAsync(14_999);
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  expect(f.messages).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  const retry = f.messages[2];
  expect(retry).toEqual(first);
  if (retry?.kind !== 'mesh-release') throw Error('missing retry');
  // A retry is a request for confirmation, never proof of retirement.
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  await receiver.receive(retry);
  await fence;
  expect(f.source.hasUnreleasedMeshes).toBe(false);
  expect(release).toHaveBeenCalledOnce();
  if (withheld) f.source.receive(withheld);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.messages).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
  await receiver.dispose();
  f.assets.dispose();
});

it('does not replay a release into a replacement device or extend its deadline', async () => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const prepared = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const lease = (await prepared).unwrap();
  const fence = lease.release(false);
  if (!fence) throw Error('missing fence');
  const outcome = fence.catch((reason: unknown) => reason);
  f.session({ ...identity, generation: 8 });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(f.messages).toHaveLength(2);
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(await outcome).toMatchObject({
    detail: { actual: 'mesh release fence timed out', generation: 7 },
  });
  expect(f.messages).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
  f.source.confirmRetirement();
  f.assets.dispose();
});

it('retries the escalated eviction only once and keeps a silent receiver fenced', async () => {
  vi.useFakeTimers();
  const f = sourceFixture();
  const prepared = f.source.prepare(f.input);
  f.respond('mesh-ready');
  const lease = (await prepared).unwrap();
  const fence = lease.release(false);
  if (!fence) throw Error('missing fence');
  expect(lease.release(true)).toBe(fence);
  const outcome = fence.catch((reason: unknown) => reason);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.messages[3]).toEqual(f.messages[2]);
  expect(f.messages[3]).toMatchObject({ kind: 'mesh-release', evict: true, requestId: 1 });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await outcome).toMatchObject({ detail: { actual: 'mesh release fence timed out' } });
  expect(f.messages).toHaveLength(4);
  expect(f.source.hasUnreleasedMeshes).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  f.respond('mesh-released');
  expect(f.source.hasUnreleasedMeshes).toBe(false);
  f.assets.dispose();
});
