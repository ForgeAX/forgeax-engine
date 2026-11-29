import { validateChannelMask } from '../components/lighting-channels';
import type { CameraSnapshot } from '../render-contract';
import { cameraAdmitsLayers } from '../render-layers';
import { slotContent } from '../scene/mesh-draw';
import type { PersistentGpuDrivenState } from '../scene/render-scene';
import { SceneSlotFrame } from '../scene/scene-slots';

const layerSuppressions = new WeakMap<
  object,
  Map<
    number,
    {
      scene: object;
      extent: number;
      layers: Uint32Array | undefined;
      combined: WeakMap<Uint32Array, Uint32Array>;
    }
  >
>();
type GpuSceneAddressView = Partial<
  Pick<
    PersistentGpuDrivenState['scene'],
    'rowCapacity' | 'rowAddressExtent' | 'primitiveIndexForSlot'
  >
>;

function buildLayerSuppressionMask(
  slots: PersistentGpuDrivenState['slots'],
  gpuScene: GpuSceneAddressView,
  extent: number,
  camera: CameraSnapshot,
): Uint32Array | undefined {
  const lookup =
    typeof gpuScene.primitiveIndexForSlot === 'function'
      ? gpuScene.primitiveIndexForSlot
      : undefined;
  let layers: Uint32Array | undefined;
  for (const row of slots) {
    if (cameraAdmitsLayers(camera, slotContent(row))) continue;
    const index = lookup !== undefined ? lookup.call(gpuScene, row.slot) : row.slot;
    if (index === undefined) continue;
    const word = index >>> 5;
    layers ??= new Uint32Array(Math.max(1, Math.ceil(extent / 32)));
    if (word < layers.length) layers[word] = (layers[word] ?? 0) | (1 << (index & 31));
  }
  return layers;
}

function mergeSuppressionMasks(
  base: Uint32Array,
  layers: Uint32Array,
  cache: WeakMap<Uint32Array, Uint32Array>,
): Uint32Array {
  let combined = cache.get(base);
  if (combined !== undefined) return combined;
  combined = new Uint32Array(Math.max(base.length, layers.length));
  combined.set(base);
  for (let i = 0; i < layers.length; i++) combined[i] = (combined[i] ?? 0) | (layers[i] as number);
  cache.set(base, combined);
  return combined;
}

/** Captured scene content retains camera membership across object and camera motion. */
export function mainLayerSuppression(
  scene: PersistentGpuDrivenState,
  camera: CameraSnapshot,
  base: Uint32Array | undefined,
): Uint32Array | undefined {
  const mask = camera.cullMask ?? 0xffffffff;
  const invalid = validateChannelMask(mask, 'cullMask');
  if (invalid) throw invalid;
  const slots = scene.slots;
  const frame = slots instanceof SceneSlotFrame ? slots : undefined;
  if (frame?.allDefaultRenderLayers && (mask & 1) !== 0) return base;
  const gpuScene = scene.scene as GpuSceneAddressView;
  const extent = gpuScene.rowAddressExtent ?? gpuScene.rowCapacity ?? 0;
  const content = frame?.contentEpoch ?? slots;
  let masks = layerSuppressions.get(content);
  if (!masks) {
    masks = new Map();
    layerSuppressions.set(content, masks);
  }
  let found = masks.get(mask);
  if (!found || found.scene !== scene.scene || found.extent !== extent) {
    const layers = buildLayerSuppressionMask(slots, gpuScene, extent, camera);
    found = { scene: scene.scene, extent, layers, combined: new WeakMap() };
    if (masks.size >= 16) {
      const oldest = masks.keys().next().value;
      if (oldest !== undefined) masks.delete(oldest);
    }
    masks.set(mask, found);
  }
  if (!found.layers) return base;
  if (!base) return found.layers;
  return mergeSuppressionMasks(base, found.layers, found.combined);
}
