// Wave M2B-4 unit tests:
//   1. ANTIALIAS_MSAA / ANTIALIAS_MSAA_FXAA -> camera.sampleCount === 4 auto-wiring
//   2. LightShafts ECS component -> standard-light-shafts feature auto-wiring
//   3. resolveDirectionalShadowTargets 2 m grid-snapped camera tracking for offscreen casters
//   4. EcsEditorAssistanceSync projection + detached SubmittedEditorAssistanceFrame picking

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  kernelMat4Perspective,
  type LightShaftsRuntimeParams,
  type OitCompositeState,
  ok,
  resolveOitWeightFormat,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  Camera,
  perspective,
} from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { LightShafts } from '../../components/light-shafts';
import { pickSubmittedEditorAssistance } from '../../features/editor-assistance/picking';
import { editorAssistance } from '../../features/editor-assistance/state';
import {
  EcsEditorAssistanceSync,
  type EditorAssistanceHostAdapter,
} from '../ecs-editor-assistance-sync';
import {
  EcsSubsystemsSync,
  resolveDirectionalShadowTargets,
  type SubsystemsFrameContext,
  type SubsystemsHostAdapter,
} from '../ecs-subsystems-sync';
import { MaterialUseIndex } from '../material-use-index';

function dummyFeature(name: string): KernelRenderFeature<KernelStandardPipelineFrame> {
  return { name, stage: 'after-transparent', install: () => ok(undefined) };
}

function makeMockAssets(): KernelAssetApi & KernelOwnedAssetApi {
  let nextTex = 1;
  return {
    createTexture: () => ok(nextTex++ as TextureId),
    destroyTexture: () => ok(undefined),
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;
}

function makeFrameCtx(
  camPos: readonly [number, number, number] = [0, 0, 5],
): SubsystemsFrameContext {
  const proj = kernelMat4Perspective(Math.PI / 3, 2, 0.1, 100, new Float32Array(16));
  const view = new Float32Array([
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    -camPos[0],
    -camPos[1],
    -camPos[2],
    1,
  ]);
  const viewProj = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) {
        s += Number(proj[k * 4 + row]) * Number(view[col * 4 + k]);
      }
      viewProj[col * 4 + row] = s;
    }
  }
  return {
    width: 128,
    height: 64,
    camera: {
      viewProj,
      view,
      proj,
      position: camPos,
      clearColor: [0, 0, 0, 1],
    },
    lights: [],
    envBinding: {},
    // These scenes render no material-driven feature.
    materialUse: new MaterialUseIndex(),
  };
}

describe('Wave M2B-4 unit parity (MSAA, LightShafts, ShadowTarget, EditorAssistance)', () => {
  it('auto-wires ANTIALIAS_MSAA sampleCount=4 and LightShafts from ECS', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const mockAssets = makeMockAssets();
    const sync = new EcsSubsystemsSync();
    let lsParams: LightShaftsRuntimeParams | undefined;
    const toggles: Array<{ name: string; enabled: boolean }> = [];

    const host: SubsystemsHostAdapter = {
      outputFormat: 'rgba8unorm',
      enableWaterAdvanced: () =>
        ok({ feature: dummyFeature('w'), featureName: 'w', setParams() {}, dispose() {} }),
      enableCloudLayer: () => {
        throw new Error('the cloud layer is not part of this test');
      },
      resolveCloudTexture: () => undefined,
      surfaceCloudShadow: true,
      enableSubsurfaceScatter: () =>
        ok({ feature: dummyFeature('s'), featureName: 's', setParams() {}, dispose() {} }),
      enableOit: (options) => {
        const hdrFormat = options?.hdrFormat ?? 'rgba16float';
        const r16floatRenderable = options?.r16floatRenderable ?? true;
        let oitState: OitCompositeState = {
          enabled: options?.enabled ?? false,
          eligibleCount: 0,
          r16floatRenderable,
          hdrFormat,
        };
        return ok({
          feature: dummyFeature('o'),
          featureName: 'o',
          compositeShader: 1 as ShaderProgramId,
          weightFormat: resolveOitWeightFormat(r16floatRenderable),
          hdrFormat,
          setState(next) {
            oitState = { ...next };
          },
          getState() {
            return Object.freeze({ ...oitState });
          },
          clear() {
            oitState = { ...oitState, enabled: false, eligibleCount: 0 };
          },
          dispose() {},
        });
      },
      enableStereoComposite: () =>
        ok({ feature: dummyFeature('st'), featureName: 'st', setParams() {}, dispose() {} }),
      enableLightShafts: () =>
        ok({
          feature: dummyFeature('standard-light-shafts'),
          featureName: 'standard-light-shafts',
          setParams(p) {
            lsParams = p;
          },
          dispose() {},
        }),
      setFeatureEnabled(name, enabled) {
        toggles.push({ name, enabled });
        return true;
      },
      renderLeftEyeCapture: () => ok({ frameId: 1 }),
    };

    world
      .spawn({
        component: DirectionalLight,
        data: { direction: new Float32Array([0.35, -0.3, 0.89]), intensity: 3 },
      })
      .unwrap();
    const camEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 2, near: 0.1, far: 100 }),
            antialias: ANTIALIAS_MSAA,
          },
        },
        { component: LightShafts, data: { intensity: 2.5, falloffRadius: 0.65, samples: 20 } },
      )
      .unwrap();

    const camOut = sync.sync(world, mockAssets, host, makeFrameCtx([0, 0, 0]));
    expect(camOut.sampleCount).toBe(4);
    expect(sync.getStatus().msaaSampleCount).toBe(4);
    expect(sync.getStatus().lightShaftsActive).toBe(true);
    expect(lsParams?.active).toBe(true);
    expect(lsParams?.intensity).toBe(2.5);
    expect(lsParams?.falloffRadius).toBeCloseTo(0.65, 4);
    expect(lsParams?.samples).toBe(20);
    // Outgoing [0.35, -0.3, 0.89] -> towardSun has negative X, positive Y, negative Z.
    expect((lsParams?.towardSun?.[0] ?? 0) < 0).toBe(true);
    expect((lsParams?.towardSun?.[1] ?? 0) > 0).toBe(true);
    expect((lsParams?.towardSun?.[2] ?? 0) < 0).toBe(true);

    // Switch to MSAA+FXAA -> still sampleCount 4; then NONE -> sampleCount 1.
    world.set(camEntity, Camera, { antialias: ANTIALIAS_MSAA_FXAA }).unwrap();
    expect(sync.sync(world, mockAssets, host, makeFrameCtx([0, 0, 0])).sampleCount).toBe(4);

    world.set(camEntity, Camera, { antialias: ANTIALIAS_NONE }).unwrap();
    world.set(camEntity, LightShafts, { intensity: 0 }).unwrap();
    const camOff = sync.sync(world, mockAssets, host, makeFrameCtx([0, 0, 0]));
    expect(camOff.sampleCount).toBeUndefined();
    expect(sync.getStatus().msaaSampleCount).toBe(1);
    expect(sync.getStatus().lightShaftsActive).toBe(false);
    expect(toggles).toContainEqual({ name: 'standard-light-shafts', enabled: false });
  });

  it('snaps directional shadowTarget to 2m grid around camera without overriding explicit targets', () => {
    const lights: readonly KernelStandardLightInput[] = [
      {
        id: 1,
        kind: 'directional',
        direction: [0, -1, 1],
        color: [1, 1, 1],
        intensity: 4,
        castShadow: true,
      },
      {
        id: 2,
        kind: 'directional',
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 1,
        castShadow: true,
        shadowTarget: [10, 0, 10],
      },
      {
        id: 3,
        kind: 'directional',
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 1,
        castShadow: false,
      },
    ];
    const resolved = resolveDirectionalShadowTargets(lights, [41.3, 1.2, 39.8]);
    expect(resolved[0]?.shadowTarget).toEqual([42, 2, 40]);
    expect(resolved[1]?.shadowTarget).toEqual([10, 0, 10]);
    expect(resolved[2]?.shadowTarget).toBeUndefined();
  });

  it('projects EditorAssistance primitives and answers pickSubmittedEditorAssistance', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const targetEntity = world.spawn({ component: Transform, data: {} }).unwrap();
    const ea = editorAssistance(world);
    ea.configure({ enabled: true }).unwrap();
    ea.contribute({ id: 'test-gizmo' }, [
      {
        kind: 'line',
        start: [-0.5, 0, 0],
        end: [0.5, 0, 0],
        color: [1, 0.2, 0.1, 1],
        depth: 'always',
        action: { kind: 'gizmo', entity: targetEntity, handle: 'axis-x' },
      },
      {
        kind: 'line',
        start: [0, -0.5, 0],
        end: [0, 0.5, 0],
        color: [0.1, 1, 0.2, 1],
        depth: 'occluded',
        action: { kind: 'entity', entity: targetEntity },
      },
    ]).unwrap();

    let occLen = 0;
    let alwLen = 0;
    const eaSync = new EcsEditorAssistanceSync();
    const host: EditorAssistanceHostAdapter = {
      enableEditorAssistance: () =>
        ok({
          feature: dummyFeature('kernel.editor-assistance'),
          featureName: 'kernel.editor-assistance',
          setGeometry(occ, alw) {
            occLen = occ.length;
            alwLen = alw.length;
          },
          clear() {
            occLen = 0;
            alwLen = 0;
          },
          dispose() {},
        }),
      setFeatureEnabled: () => true,
    };

    const ctx = makeFrameCtx([0, 0, 3]);
    eaSync.sync(world, host, {
      width: ctx.width,
      height: ctx.height,
      camera: ctx.camera,
      frameId: 7,
    });

    expect(eaSync.isActive()).toBe(true);
    expect(occLen).toBeGreaterThan(0);
    expect(alwLen).toBeGreaterThan(0);

    const submitted = eaSync.getLastSubmitted();
    expect(submitted).toBeDefined();
    expect(submitted?.views[0]?.hits.length).toBeGreaterThan(0);

    // Center pixel (64, 32) hits the always-on-top horizontal gizmo line at (0, 0, 0).
    const hit = pickSubmittedEditorAssistance(submitted, {
      frameId: 7,
      deviceGeneration: 1,
      sourceIdentity: world.identity,
      sourceMutationEpoch: submitted?.sourceMutationEpoch ?? 0,
      viewIdentity: 'main',
      x: 64,
      y: 32,
    });
    expect(hit.status).toBe('hit');
    if (hit.status === 'hit') {
      expect(hit.action.kind).toBe('gizmo');
    }
  });
});
