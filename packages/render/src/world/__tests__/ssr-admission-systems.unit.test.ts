import type { EntityHandle } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import { registeredSystem } from '../../__tests__/registered-system.fixture';
import { MaterialResource } from '../../material-resource';
import type { RenderSystemInternals } from '../../record/render-context';
import type { RenderableSnapshot } from '../../render-system-extract';
import { defaultMaterialSnapshot } from '../../render-system-extract';
import { MaterialDispatch, MaterialFrame } from '../../scene/material-dispatch';
import { describeSsrFallback, type SsrDependenciesInspection } from '../../ssr/admission';

import {
  type PassPlanInput,
  registerPassPlanSystems,
  viewPassPlanQueue,
} from '../pass-plan-systems';
import { RENDER_PHASE_SORT_SYSTEM } from '../queue-systems';
import { beginRenderFrame, createRenderWorld, RenderQueue } from '../render-world';
import {
  consumeViewSsrAdmission,
  RENDER_SSR_ADMISSION_SYSTEM,
  reflectionFallbackDemandOf,
  registerSsrAdmissionSystem,
  viewSsrAdmissionOf,
} from '../ssr-admission-systems';
import { ViewStandardLighting } from '../standard-lighting-systems';

const noSubsurface = {} as PassPlanInput['subsurface'];

const camera = { near: 0.1, far: 100, projection: 'perspective' } as PassPlanInput['ssr']['camera'];
const dependencies = {
  requested: false,
  admission: { status: 'unavailable' },
} as unknown as SsrDependenciesInspection;
const caps = { compute: true, storageTexture: true, rgba16floatRenderable: true } as const;

function input(ssr: Partial<PassPlanInput['ssr']> = {}, rest: Partial<PassPlanInput> = {}) {
  return {
    requested: 'sorted',
    rgba16floatRenderable: false,
    renderables: [],
    dispatch: [],
    phaseSorted: false,
    materials: new MaterialFrame(undefined),
    sceneTransmission: { activeCount: 0, needsRoughMips: false },
    preparation: undefined,
    renderPath: 'forward',
    gpuOcclusion: undefined,
    clearOnly: false,
    ssr: { camera, dependencies, probeFallbackDemand: false, capabilities: caps, ...ssr },
    subsurface: noSubsurface,
    ...rest,
  } satisfies PassPlanInput;
}

function setup(lighting: 'forward' | 'deferred' | 'none' = 'forward') {
  const world = createRenderWorld();
  registerPassPlanSystems(world);
  registerSsrAdmissionSystem(world);
  beginRenderFrame(world, 1);
  const view = world.spawn().unwrap();
  if (lighting !== 'none') {
    const outcome = {
      kind: 'prepared',
      lighting: { ok: true, value: { standard: { prepared: { renderPath: lighting } } } },
      fence: {},
    };
    const state = world.allocUniqueRef('ViewStandardLighting', { frame: 1, outcome });
    world.addComponent(view, { component: ViewStandardLighting, data: { state } }).unwrap();
  }
  const internals = { renderWorld: world, viewEntity: view } as unknown as RenderSystemInternals;
  return { world, view, internals };
}

const reflecting = {
  ...camera,
  screenSpaceReflection: { maxDistance: 40, thickness: 0.35, maxRoughness: 0.45 },
} as PassPlanInput['ssr']['camera'];
const terrainShader = 'sha256:1310ed70c9576ad00396f4f0bbe54ce66745af51fb2fa94fa61f37c9562c4822';

/** One renderable per material, with the accepted material frame that carries them. */
function sceneOf(...materials: Partial<ReturnType<typeof defaultMaterialSnapshot>>[]) {
  let frame = new MaterialDispatch().materials();
  const renderables = materials.map((value, index) => {
    const material = new MaterialResource({ ...defaultMaterialSnapshot(index + 1), ...value });
    frame = frame.with(material);
    return {
      entityKey: 40 + index,
      material,
      materials: [material],
    } as unknown as RenderableSnapshot;
  });
  return { renderables, materials: frame };
}

const stage = (world: ReturnType<typeof createRenderWorld>, view: EntityHandle, p: PassPlanInput) =>
  viewPassPlanQueue(world, view).stage(p);

describe('render-ssr-admission system', () => {
  it('registers once in RenderQueue after render-phase-sort', () => {
    const { world } = setup();
    registerSsrAdmissionSystem(world);
    const queue = world.scheduleData().find((schedule) => schedule.name === 'RenderQueue');
    const system = queue?.systems.find((s) => s.name === RENDER_SSR_ADMISSION_SYSTEM);
    expect(queue?.systems.filter((s) => s.name === RENDER_SSR_ADMISSION_SYSTEM)).toHaveLength(1);
    expect(system?.after).toEqual([RENDER_PHASE_SORT_SYSTEM]);
    expect(system?.queries[0]?.read).toEqual(['ViewPassPlans']);
    expect(system?.queries[0]?.optional).toEqual([
      'ViewPhases',
      'ViewStandardLighting',
      'ViewSsrAdmission',
    ]);
  });

  it('writes a frame-stamped admission the recording and its readers consume', () => {
    const { world, view, internals } = setup();
    stage(world, view, input());
    expect(world.run(RenderQueue).ok).toBe(true);
    const outcome = viewSsrAdmissionOf(world, view);
    expect(outcome).toMatchObject({
      kind: 'resolved',
      admission: { status: 'not-requested', lane: 'forward' },
      reflectionFallbackCandidate: false,
      reflectionFallbackDemand: false,
    });
    expect(consumeViewSsrAdmission(internals, camera)).toBe(outcome);
    expect(reflectionFallbackDemandOf(internals)).toBe(false);
    // Another frame's admission is never read.
    beginRenderFrame(world, 2);
    expect(viewSsrAdmissionOf(world, view)).toBeUndefined();
    expect(reflectionFallbackDemandOf(internals)).toBe(false);
  });

  it('stores an unavailable code when the view prepared no Standard lighting', () => {
    const { world, view, internals } = setup('none');
    stage(world, view, input());
    expect(world.run(RenderQueue).ok).toBe(true);
    expect(viewSsrAdmissionOf(world, view)).toEqual({
      kind: 'unavailable',
      code: 'standard-lighting-unavailable',
    });
    expect(() => consumeViewSsrAdmission(internals, camera)).toThrow(
      'standard-lighting-unavailable',
    );
  });

  it('stores a rejected scene input as data instead of throwing in the system', () => {
    const { world, view, internals } = setup();
    // The accepted material frame lacks the renderable's material.
    const source = { material: {}, materials: [] } as unknown as RenderableSnapshot;
    stage(world, view, input({ probeFallbackDemand: true }, { renderables: [source] }));
    expect(world.run(RenderQueue).ok).toBe(true);
    const outcome = viewSsrAdmissionOf(world, view);
    expect(outcome).toMatchObject({ kind: 'failed', code: 'scene-input-rejected' });
    expect(() => consumeViewSsrAdmission(internals, camera)).toThrow('accepted material frame');
    expect(reflectionFallbackDemandOf(internals)).toBe(false);
  });

  it('admits Forward reflections with Terrain and a single-layer medium in the view', () => {
    const { world, view, internals } = setup();
    stage(
      world,
      view,
      input(
        { camera: reflecting, sampledTextureLimit: 64 },
        sceneOf(
          { surfaceModel: 'standard' },
          { materialShaderId: terrainShader },
          { surfaceModel: 'single-layer-medium' },
        ),
      ),
    );
    expect(world.run(RenderQueue).ok).toBe(true);
    expect(viewSsrAdmissionOf(world, view)).toMatchObject({
      kind: 'resolved',
      admission: { status: 'admitted', lane: 'forward' },
      // The inline trace reads the opaque depth pyramid in each receiver: no fallback MRT.
      forwardInline: true,
      reflectionFallbackDemand: false,
    });
    expect(reflectionFallbackDemandOf(internals)).toBe(false);
  });

  it('keeps Terrain out of the Forward fallback MRT when the reflections are not admitted', () => {
    const { world, view } = setup();
    // An orthographic camera is refused; a probe still asks for the fallback lane.
    stage(
      world,
      view,
      input(
        {
          camera: { ...reflecting, projection: 'orthographic' } as PassPlanInput['ssr']['camera'],
          probeFallbackDemand: true,
          sampledTextureLimit: 64,
        },
        sceneOf({ surfaceModel: 'standard' }, { materialShaderId: terrainShader }),
      ),
    );
    expect(world.run(RenderQueue).ok).toBe(true);
    expect(viewSsrAdmissionOf(world, view)).toMatchObject({
      kind: 'resolved',
      admission: { status: 'fallback-only' },
      forwardInline: false,
      reflectionFallbackCandidate: true,
      reflectionFallbackDemand: false,
    });
  });

  it('names the renderable that withholds the separate Forward trace', () => {
    const { world, view } = setup();
    const admitted = {
      requested: true,
      admission: { status: 'admitted' },
      reflectionFallback: {},
    } as unknown as SsrDependenciesInspection;
    // No compute: the trace is a separate pass that every Forward writer must feed,
    // which only the canonical Standard program does.
    stage(
      world,
      view,
      input(
        {
          camera: reflecting,
          dependencies: admitted,
          capabilities: { ...caps, compute: false },
          sampledTextureLimit: 64,
        },
        sceneOf(
          { surfaceModel: 'standard', materialShaderId: 'forgeax::default-standard-pbr' },
          { materialShaderId: terrainShader },
        ),
      ),
    );
    expect(world.run(RenderQueue).ok).toBe(true);
    const outcome = viewSsrAdmissionOf(world, view);
    expect(outcome).toMatchObject({
      kind: 'resolved',
      admission: {
        status: 'fallback-only',
        failure: {
          code: 'ssr-unavailable',
          detail: {
            reason: 'scene-input-unavailable',
            actual: {
              sceneInputs: false,
              withheld: 'writer-without-reflection-outputs',
              renderableIndex: 1,
              entityKey: 41,
              materialShader: terrainShader,
            },
          },
        },
      },
      forwardInline: false,
      reflectionFallbackDemand: false,
    });
    const admission = outcome?.kind === 'resolved' ? outcome.admission : undefined;
    expect(admission === undefined ? undefined : describeSsrFallback(admission)).toContain(
      `Withheld by renderable 1 (entity 41), material ${terrainShader}: writer-without-reflection-outputs.`,
    );
  });

  it('leaves the recorded view without admission once the system is removed', () => {
    const { world, view, internals } = setup();
    expect(
      world.removeSystem(RenderQueue, registeredSystem(world, RenderQueue, 'render-ssr-admission'))
        .ok,
    ).toBe(true);
    stage(world, view, input());
    expect(world.run(RenderQueue).ok).toBe(true);
    expect(viewSsrAdmissionOf(world, view)).toBeUndefined();
    expect(() => consumeViewSsrAdmission(internals, camera)).toThrow(RENDER_SSR_ADMISSION_SYSTEM);
  });

  it('admits a direct recorder outside a Render World view as not requesting SSR', () => {
    const internals = {} as unknown as RenderSystemInternals;
    expect(consumeViewSsrAdmission(internals, camera)).toMatchObject({
      kind: 'resolved',
      admission: { status: 'not-requested', lane: 'forward', viewRange: 99.9 },
      reflectionFallbackCandidate: false,
      reflectionFallbackDemand: false,
    });
  });
});
