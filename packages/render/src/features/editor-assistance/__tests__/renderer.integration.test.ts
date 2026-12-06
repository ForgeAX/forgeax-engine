import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { type EditorAssistanceKernelFeatureHandle, ok } from '@forgeax/engine-render-kernel';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { Camera, MeshFilter, MeshRenderer } from '../../../components';
import { Outline } from '../../../components/outline';
import {
  EcsEditorAssistanceSync,
  type EditorAssistanceHostAdapter,
} from '../../../kernel/ecs-editor-assistance-sync';
import { extractWorldViewToKernel } from '../../../kernel/ecs-extract';
import { editorAssistance } from '../state';

it('keeps author outlines intact, admits editor overlays and retires them when disabled', () => {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  registerPropagateTransforms(world);
  try {
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const cube = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: {} },
      )
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        { component: Camera, data: { fov: 1, aspect: 1, near: 0.1, far: 100 } },
        { component: Outline, data: { entities: [cube], width: 2, visibleColor: [0, 0, 1] } },
      )
      .unwrap();

    const author = world.get(camera, Outline).unwrap();
    const assistance = editorAssistance(world);
    const sync = new EcsEditorAssistanceSync();
    let enableCalls = 0;
    let overlayEnabled = false;
    let uploadedAlwaysFloats = 0;
    const handle: EditorAssistanceKernelFeatureHandle = {
      feature: {
        name: 'kernel.editor-assistance',
        stage: 'after-transparent',
        install: () => ok(undefined),
      },
      featureName: 'kernel.editor-assistance',
      setGeometry(_occluded, always) {
        uploadedAlwaysFloats = always.length;
      },
      clear() {
        uploadedAlwaysFloats = 0;
      },
      dispose() {},
    };
    const host: EditorAssistanceHostAdapter = {
      enableEditorAssistance() {
        enableCalls++;
        overlayEnabled = true;
        return ok(handle);
      },
      setFeatureEnabled(_name, enabled) {
        overlayEnabled = enabled;
        return true;
      },
    };

    assistance.configure({ enabled: true, camera }).unwrap();
    assistance.select([cube]).unwrap();
    assistance
      .contribute({}, [
        {
          kind: 'line',
          start: [-1, 0, 0],
          end: [1, 0, 0],
          color: [1, 0, 0, 1],
          depth: 'always',
          action: { kind: 'entity', entity: cube },
        },
      ])
      .unwrap();
    world.update(1 / 60).unwrap();

    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    sync.sync(world, host, {
      width: 64,
      height: 64,
      camera: view.camera,
      frameId: 1,
    });

    const submitted = sync.getLastSubmitted();
    expect(enableCalls).toBe(1);
    expect(overlayEnabled).toBe(true);
    expect(uploadedAlwaysFloats).toBeGreaterThan(0);
    expect(submitted).toMatchObject({
      frameId: 1,
      deviceGeneration: 1,
      sourceIdentity: world.identity,
    });
    expect(submitted?.views[0]?.hits.length).toBeGreaterThan(0);
    expect(world.get(camera, Outline).unwrap()).toEqual(author);
    expect([...world.query({ with: [Transform] }).unwrap()]).toHaveLength(2);

    assistance.clear();
    sync.sync(world, host, {
      width: 64,
      height: 64,
      camera: view.camera,
      frameId: 2,
    });

    expect(overlayEnabled).toBe(false);
    expect(uploadedAlwaysFloats).toBe(0);
    expect(sync.getLastSubmitted()).toBeUndefined();
    expect(world.get(camera, Outline).unwrap()).toEqual(author);
  } finally {
    assets.dispose();
  }
});
