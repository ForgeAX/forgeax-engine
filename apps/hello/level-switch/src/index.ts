import { configureRuntimeAssetCatalog, createRuntimeAssetImportTransport, runtimeBinding } from '@forgeax/apps-shared/asset-runtime-config';
import { createApp } from '@forgeax/engine-app/browser';
import { defineResource } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { Camera, DirectionalLight, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { levelGuid } from './level-guids';

type Selection = 'main-menu' | 'tutorial' | 'street-a';
const SelectionResource = defineResource<{ active: Selection }>('LevelSwitchSelection');

export async function bootstrap(canvas: HTMLCanvasElement): Promise<void> {
  const app = (await createApp(canvas, {}, {
    ...forgeaxBundlerAdapter(), importTransport: createRuntimeAssetImportTransport(runtimeBinding),
  })).unwrap();
  const { world, assets, levels } = app;
  if (!assets) throw new Error('level-switch needs the App asset owner');
  configureRuntimeAssetCatalog(assets, runtimeBinding);
  const scenes = {
    tutorial: levels.create({ scene: levelGuid('tutorial') }).unwrap(),
    'street-a': levels.create({ scene: levelGuid('street-a') }).unwrap(),
  };
  const selection = { active: 'main-menu' } as { active: Selection };
  world.insertResource(SelectionResource, selection);
  world.spawn(
    { component: Transform, data: { pos: [0, 2, 5] } },
    { component: Camera, data: { fov: Math.PI / 3, aspect: canvas.width / canvas.height, near: 0.1, far: 100 } },
  ).unwrap();
  world.spawn({ component: DirectionalLight, data: {
    castShadow: true, direction: [-0.3, -1, -0.5], color: [1, 0.95, 0.9], intensity: 1,
  } }).unwrap();
  // The player belongs to the game and remains live through every Level change.
  world.spawn(
    { component: Transform, data: { pos: [0, 1.2, 1.5], scale: [0.8, 0.8, 0.8] } },
    { component: MeshFilter, data: { assetHandle: assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() } },
    { component: MeshRenderer, data: { materials: [assets.create(Materials.unlit([0.9, 0.2, 0.2, 1])).unwrap()] } },
  ).unwrap();
  const hud = document.createElement('div');
  hud.id = 'level-switch-hud';
  hud.style.cssText = 'position:absolute;top:16px;left:16px;color:white;background:#000a;padding:8px 16px;pointer-events:none';
  canvas.parentElement?.appendChild(hud);
  hud.textContent = 'Level: main-menu';

  async function select(next: Selection) {
    const previous = selection.active;
    if (previous === next) return;
    if (next !== 'main-menu') {
      (await scenes[next].request('prepared').unwrap().done).unwrap();
    }
    if (next !== 'main-menu' && previous !== 'main-menu') {
      (await levels.exchangeVisual({ show: [scenes[next]], hide: [scenes[previous]] }).unwrap()).unwrap();
    } else if (next !== 'main-menu') {
      (await scenes[next].request('active').unwrap().done).unwrap();
    } else if (previous !== 'main-menu') {
      (await scenes[previous].request('prepared').unwrap().done).unwrap();
    }
    selection.active = next;
    hud.textContent = `Level: ${next}`;
  }
  const keys: Readonly<Record<string, Selection>> = { '1': 'tutorial', '2': 'street-a', '3': 'main-menu' };
  let switches = Promise.resolve();
  window.addEventListener('keydown', ({ key }) => {
    const next = keys[key];
    if (next) switches = switches.then(() => select(next)).catch((error) => { console.error(error); });
  });
  app.start().unwrap();
}
