/// <reference types="@webgpu/types" />
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
/// <reference types="@webgpu/types" />
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { KernelRenderGraphBuilder } from '@forgeax/engine-render-kernel';
import { cookParticleCodeProgram } from '@forgeax/engine-vfx-compiler';
import { expect, it } from 'vitest';
import { equalByteMaps } from '../../../../../scripts/test/byte-equality.mjs';
import { rhi } from '../../../../../scripts/test/webgpu-test-harness';
import {
  cloneRenderFeaturePlanSignatureSnapshot,
  renderFeaturePlanSignatureSnapshotEquals,
  validateRenderFeaturePlan,
} from '../../../../render/src/features/plan';
import { runtimeEffectFixture } from '../../__tests__/runtime-effect-fixture';
import type { VfxGpuEffectAsset, VfxGpuTickIntent } from '../../index.js';
import { particleEffectContribution } from '../../index.js';
import { gpuParticleRenderFeature } from '../feature/gpu-particle-feature';
import type { PublishedIntent } from '../feature/gpu-particle-publication';
import { createObservedVfxKernelHost } from './kernel-dawn-test-helper';
import {
  type KernelVfxBindingsHandle,
  type KernelVfxPreparedPass,
  projectVfxWorkToKernelGraph,
  toVfxKernelSubmissionPasses,
} from './kernel-graph-projection';
import { singleViewContext } from './vfx-frame-fixture';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing cooked compute chain fixture value');
  return value;
}

const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

it('coalesces real cooked event/trail ticks on KernelRenderGraph with identical GPU bytes, commands and submission receipts', async () => {
  const cooked = (
    await cookParticleCodeProgram(
      {
        schemaVersion: 3,
        emitters: ['left', 'right'].map((id) => ({
          id,
          capacity: 8,
          backend: { required: 'gpu' },
          space: 'world',
          bounds: { kind: 'sphere', center: [1000, 0, 0], radius: 1 },
          simulationWhenCulled: 'continue',
          schedule: { rate: 0 },
          program: { module: 'chain.wgsl' },
          renderers: [{ kind: 'trail', material: 'material', capacity: 8, historyLength: 4 }],
          channels: [{ id: 'hit', capacity: 2, overflow: 'drop-newest' }],
          events: [{ id: 'hit', channel: 'hit', subEmitter: id, fanOut: 1, recursionDepth: 1 }],
        })),
      },
      {
        'chain.wgsl': {
          entry: `#import forgeax_vfx::prelude::{VfxParticle,VfxSpawnContext,VfxUpdateContext}
struct VfxCustom { heat: f32, }
fn vfx_spawn(ctx: VfxSpawnContext, p: ptr<function,VfxParticle>, c: ptr<function,VfxCustom>) {
  (*p).lifetime = 4.0;
}
fn vfx_update(ctx: VfxUpdateContext, p: ptr<function,VfxParticle>, c: ptr<function,VfxCustom>) {
  (*p).position.x += ctx.delta;
  (*c).heat += ctx.delta;
}`,
        },
      },
    )
  ).unwrap();
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const native = device.nativeDevice().unwrap();
  const errors: string[] = [];
  native.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  native.pushErrorScope('validation');
  const feature = gpuParticleRenderFeature({ camera: { read: () => undefined } });
  const featureIdentity = feature.identity;
  const host = await createObservedVfxKernelHost(device);
  const assets = new AssetRegistry();
  assets.installDecoder(particleEffectContribution.kind, particleEffectContribution.decoder);
  const world = new World({ assets });
  const player = world.spawn().unwrap();
  const effect = {
    kind: 'particle-effect',
    schemaVersion: 3,
    guid: 'cooked-compute-chain',
    programFingerprint: cooked.fingerprint,
    emitters: cooked.program.emitters.map(({ id, capacity }) => ({ id, capacity })),
    program: { ...cooked.program, fingerprint: cooked.fingerprint },
  } satisfies VfxGpuEffectAsset;
  const effectHandle = assets.create(runtimeEffectFixture(world, effect)).unwrap();
  const fixed = runtimeAssets(assets).pin<VfxGpuEffectAsset>(effectHandle).unwrap();
  const reference = (emitter: VfxGpuTickIntent['emitter']) => ({
    effect: effectHandle,
    revision: fixed.revision,
    id: emitter.id,
  });
  const camera = {
    position: new Float32Array(3),
    right: new Float32Array([1, 0, 0]),
    up: new Float32Array([0, 1, 0]),
    viewProjection: identity(),
  };
  const accepted = new Map<string, PublishedIntent>();
  let frameNumber = 0;
  let tick = 0;
  let sequence = 0;
  const makeFrame = (ticks: number) => {
    const intents: PublishedIntent[] = [];
    for (let slot = 0; slot < ticks; slot++) {
      const currentTick = tick + slot;
      for (const emitter of cooked.program.emitters) {
        const payload = new Uint8Array();
        const channelInputs: VfxGpuTickIntent['channelInputs'] =
          currentTick === 1
            ? [
                {
                  channel: 'hit',
                  payload: { position: [3, 0, 0], strength: 1 },
                  sequence: currentTick,
                },
              ]
            : [];
        intents.push({
          sequence: ++sequence,
          player,
          emitter: reference(emitter),
          programFingerprint: fixed.value.program.fingerprint,
          reset: currentTick === 0,
          delta: (currentTick + 1) / 100,
          initialDelta: 0.01,
          worldElapsed: 0,
          // Delta (k + 1) / 100 at phase k: the cycle has run sum(1..k+1) / 100 s.
          elapsed: ((currentTick + 1) * (currentTick + 2)) / 200,
          phaseTick: currentTick,
          tick: currentTick,
          seed: 7,
          playCycle: 0,
          spawnCount: currentTick === 0 ? 2 : 0,
          firstParticleId: 100 + currentTick * 8,
          instanceGeneration: 0,
          instancePatchCount: 0,
          parameterBlock: payload,
          canonicalPayload: payload,
          replayInput: {
            seed: 7,
            tick: currentTick,
            generation: 0,
            sequence,
            fingerprint: cooked.fingerprint,
            payload,
            values: {},
            channelInputs,
            droppedCount: 0,
          },
          channelInputs,
          eventCounters: {
            queued: channelInputs.length,
            produced: 0,
            consumed: 0,
            dropped: 0,
            overflow: 0,
            fanOut: 0,
            recursionDepth: 0,
            lastSequence: currentTick,
          },
        });
      }
    }
    const frame: Parameters<typeof feature.plan>[0] = {
      frameNumber: ++frameNumber,
      source: {
        worldId: 0,
        runtimeId: 0,
        renderGeneration: 0,
        emitterState: new Map(
          cooked.program.emitters.map((emitter) => [
            `${Number(player)}:${emitter.id}`,
            { enabled: true, localToWorld: identity(), player, emitter: reference(emitter) },
          ]),
        ),
        materials: new Map(),
        meshes: new Map(),
        camera,
        views: [{ identity: 'main', camera }],
        intents,
        retained: [...accepted.values()].map((intent) => ({
          player,
          emitter: intent.emitter,
          intentSequence: intent.sequence,
          intent,
          localToWorld: identity(),
          visible: false,
        })),
      },
    };
    return frame;
  };

  const prepare = (frame: Parameters<typeof feature.plan>[0]) => {
    const session = host.owner.beginFeature(featureIdentity, 0);
    const plan = feature
      .plan(
        frame,
        singleViewContext({
          resolveAsset: (handle, revision) => {
            return runtimeAssets(world.assets).resolveAsset(handle, revision);
          },
          targets: [],
          caps: device.caps,
          generation: 0,
          frame: { frameNumber: frame.frameNumber },
          sceneData: {} as never,
        }),
      )
      .unwrap();
    const work = required(plan.work.find((work) => work.scope === 'frame'));
    // Out-of-frustum display still runs the actual simulation and trail history.
    expect(
      plan.work
        .filter((work) => work.scope !== 'frame')
        .flatMap((work) => work.passes)
        .every((pass) => pass.enabled === false),
    ).toBe(true);
    validateRenderFeaturePlan(featureIdentity, work, []).unwrap();
    const preparedWork = session.prepareWork(work).unwrap();
    return { work, ...preparedWork, session };
  };
  type Prepared = ReturnType<typeof prepare>;

  // Keep the control graph's declared binding slots when later ticks become
  // empty. An absent slot would otherwise fall back to its captured first frame.
  const controlBindings = new Map<string, readonly KernelVfxBindingsHandle[]>();
  const separatePasses = (prepared: Prepared): KernelVfxPreparedPass[] =>
    prepared.passes.flatMap((pass): KernelVfxPreparedPass[] => {
      if (pass.kind !== 'compute') return [pass];
      let groups = controlBindings.get(pass.name);
      if (groups === undefined) {
        groups = [...new Set(pass.dispatches.map((dispatch) => dispatch.bindings))];
        controlBindings.set(pass.name, groups);
      }
      return groups.map((group, index) => {
        const dispatches = pass.dispatches.filter((dispatch) => dispatch.bindings === group);
        return {
          ...pass,
          name: `${pass.name}.binding-${index}`,
          enabled: pass.enabled && dispatches.length > 0,
          dispatches,
        };
      });
    });

  type KernelExecFrame = { readonly passes: readonly KernelVfxPreparedPass[] };
  const compile = (prepared: Prepared, coalesce: boolean) => {
    const builder = new KernelRenderGraphBuilder<KernelExecFrame>();
    const initialPasses = coalesce ? prepared.passes : separatePasses(prepared);
    projectVfxWorkToKernelGraph(builder, initialPasses, {
      coalesce,
      resolvePasses: (frame) => frame.passes,
    }).unwrap();
    return builder.compile({ surfaceSize: { width: 1, height: 1 } }).unwrap();
  };

  const run = async (graph: ReturnType<typeof compile>, prepared: Prepared, failAt?: string) => {
    const failingPass = prepared.passes.find((pass) => pass.name === failAt);
    const failingBindings =
      failingPass?.kind === 'compute' ? failingPass.dispatches[0]?.bindings : undefined;
    const passes = graph === baseline ? separatePasses(prepared) : prepared.passes;
    const exec = host.run(
      graph,
      { passes },
      failingBindings === undefined
        ? undefined
        : {
            failOnBindGroup: (_bg, entries) => host.matchesBindings(entries, failingBindings),
            failMessage: 'Injected cooked tick binding failure',
          },
    );
    if (!exec.result.ok) return { ...exec, bytes: undefined };
    return { ...exec, bytes: await host.readBuffers(prepared.buffers) };
  };

  let baseline: ReturnType<typeof compile> | undefined;
  let chain: ReturnType<typeof compile> | undefined;
  try {
    let signature: ReturnType<typeof cloneRenderFeaturePlanSignatureSnapshot> | undefined;
    let originalBuffers: Prepared['buffers'] | undefined;
    for (const ticks of [4, 1, 0, 3]) {
      const frame = makeFrame(ticks);
      let prepared = prepare(frame);
      if (signature === undefined) {
        signature = cloneRenderFeaturePlanSignatureSnapshot(prepared.work);
        originalBuffers = prepared.buffers;
        baseline = compile(prepared, false);
        chain = compile(prepared, true);
        expect(baseline.inspect().passes.filter((pass) => pass.kind === 'compute')).toHaveLength(
          16,
        );
        expect(separatePasses(prepared).filter((pass) => pass.kind === 'compute')).toHaveLength(16);
        // Shared reset copies precede one native compute pass for both emitters.
        const chainPasses = chain.inspect().passes;
        const chainComputes = chainPasses.filter((pass) => pass.kind === 'compute');
        expect(chainComputes).toHaveLength(1);
        expect(chainPasses.at(-1)?.kind).toBe('compute');
      } else {
        expect(renderFeaturePlanSignatureSnapshotEquals(prepared.work, signature)).toBe(true);
        for (const [name, buffer] of prepared.buffers)
          expect(host.resolveRhiBuffer(buffer.id)).toBe(
            host.resolveRhiBuffer(required(originalBuffers?.get(name)).id),
          );
      }
      const initial = await host.readBuffers(prepared.buffers);
      if (ticks === 3) {
        const failed = await run(required(chain), prepared, required(prepared.passes[2]).name);
        expect(failed.result.ok).toBe(false);
        expect(equalByteMaps(await host.readBuffers(prepared.buffers), initial)).toBe(true);
        feature.onFrameAborted?.(frame);
        prepared.session.abortFrame();
        prepared = prepare(frame);
      }
      const left = await run(required(baseline), prepared);
      host.restoreBuffers(prepared.buffers, initial);
      const right = await run(required(chain), prepared);
      expect(left.result.ok).toBe(true);
      expect(right.result.ok).toBe(true);
      expect(equalByteMaps(right.bytes, left.bytes)).toBe(true);
      expect(right.trace).toEqual(left.trace);
      expect(left.begins).toBe(ticks * 4);
      expect(right.begins).toBe(ticks === 0 ? 0 : 1);
      if (ticks === 4) {
        for (const [name, bytes] of required(right.bytes)) {
          const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
          if (name.endsWith('.renderer-0.history')) {
            expect(words[8 * 4 * 4]).toBe(4);
            const values = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
            expect([values[0], values[4], values[8], values[12]]).toEqual([
              expect.closeTo(0.01, 6),
              expect.closeTo(0.03, 6),
              expect.closeTo(0.06, 6),
              expect.closeTo(0.1, 6),
            ]);
          }
          if (name.endsWith('.counters')) {
            expect(words[0]).toBe(3); // Two scheduled births and one actual event birth.
            expect(words[2]).toBeGreaterThan(0);
          }
        }
        // Falsify a tempting collapse that reuses the final tick's uniform/bindings.
        host.restoreBuffers(prepared.buffers, initial);
        const terminalGroups = new Map<KernelVfxBindingsHandle, KernelVfxBindingsHandle>();
        for (const pass of prepared.passes) {
          const groups = controlBindings.get(pass.name);
          if (groups === undefined) continue;
          for (const [index, group] of groups.entries())
            terminalGroups.set(group, required(groups.at(index % 2 === 0 ? -2 : -1)));
        }
        const broken: Prepared = {
          ...prepared,
          passes: prepared.passes.map((pass) =>
            pass.kind !== 'compute'
              ? pass
              : {
                  ...pass,
                  dispatches: pass.dispatches.map((dispatch) => ({
                    ...dispatch,
                    bindings: required(terminalGroups.get(dispatch.bindings)),
                  })),
                },
          ),
        };
        expect(equalByteMaps((await run(required(chain), broken)).bytes, right.bytes)).toBe(false);
        host.restoreBuffers(prepared.buffers, required(right.bytes));
      }
      feature.onFrameSubmitted?.(frame, {
        works: [
          {
            scope: 'frame',
            passes: toVfxKernelSubmissionPasses(prepared.passes) as never,
          },
        ],
      });
      expect(feature.inspect().dispatches).toBe(
        right.trace.filter((command) => command[0] === 'dispatchWorkgroups').length,
      );
      prepared.session.commitFrame();
      for (const intent of required(frame.source).intents) {
        if ('payload' in intent) throw new Error('Expected an inline tick in this fixture');
        accepted.set(intent.emitter.id, intent);
      }
      tick += ticks;
    }
    expect(await native.popErrorScope()).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    host.dispose();
    fixed.dispose();
    assets.release(effectHandle).unwrap();
  }
});
