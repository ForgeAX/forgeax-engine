import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { defineResource, type EntityHandle, type World } from '@forgeax/engine-ecs';
import {
  type EditorAssistanceAction as KernelAction,
  type CapturedEditorAssistancePrimitive as KernelCapturedPrimitive,
  KernelEditorAssistanceState,
  type EditorAssistanceHit as KernelHit,
  type EditorAssistanceInput as KernelInput,
  type EditorAssistanceOptions as KernelOptions,
  type EditorAssistancePick as KernelPick,
  type EditorAssistancePrimitive as KernelPrimitive,
  type SubmittedEditorAssistanceFrame as KernelSubmittedFrame,
} from '@forgeax/engine-render-kernel';
import type { MeshAsset } from '@forgeax/engine-types';

export {
  EDITOR_ASSISTANCE_LIMITS,
  type EditorAssistanceColor,
  type EditorAssistanceDepth,
  EditorAssistanceError,
  type EditorAssistanceErrorCode,
  type EditorAssistanceMeshVersion,
  type EditorAssistancePickRequest,
  type EditorAssistanceVector,
  freezeSubmittedEditorAssistanceFrame,
  pickSubmittedEditorAssistance,
} from '@forgeax/engine-render-kernel';

export type EditorAssistanceAction = KernelAction<EntityHandle>;
export type EditorAssistancePrimitive = KernelPrimitive<EntityHandle>;
export type CapturedEditorAssistancePrimitive = KernelCapturedPrimitive<EntityHandle>;
export type EditorAssistanceOptions = KernelOptions<EntityHandle>;
export type EditorAssistanceInput = KernelInput<EntityHandle>;
export type EditorAssistanceHit = KernelHit<EntityHandle>;
export type SubmittedEditorAssistanceFrame = KernelSubmittedFrame<EntityHandle>;
export type EditorAssistancePick = KernelPick<EntityHandle>;

const INPUT = defineResource<EditorAssistanceState>('EditorAssistanceInput');

export class EditorAssistanceState extends KernelEditorAssistanceState<EntityHandle> {
  constructor(world: World) {
    super({
      isAlive: (entity) => world.componentsOf(entity).ok,
      retainMesh(mesh) {
        const records = world.assets === undefined ? undefined : runtimeAssets(world.assets);
        const pinned = records?.pin<MeshAsset>(mesh);
        if (!pinned?.ok || pinned.value.value.kind !== 'mesh') {
          if (pinned?.ok) pinned.value.dispose();
          return undefined;
        }
        const retained = records?.retain(mesh, 'mesh');
        if (!retained?.ok || records === undefined) {
          pinned.value.dispose();
          return undefined;
        }
        const version = pinned.value;
        let active = true;
        return {
          handle: Number(version.handle),
          revision: version.revision,
          value: version.value,
          dispose() {
            if (!active) return;
            active = false;
            version.dispose();
            records.release(mesh).unwrap();
          },
        };
      },
    });
  }
}

export function readEditorAssistance(world: World): EditorAssistanceState | undefined {
  return world.hasResource(INPUT) ? world.getResource(INPUT) : undefined;
}

export function editorAssistance(world: World): EditorAssistanceState {
  const current = readEditorAssistance(world);
  if (current !== undefined) return current;
  const state = new EditorAssistanceState(world);
  world.insertResource(INPUT, state);
  return state;
}

export function readEditorAssistanceSource(world: World): EditorAssistanceInput | undefined {
  const s = readEditorAssistance(world);
  if (!s) return undefined;
  const sym = Symbol.for('forgeax.render.EditorAssistanceSourceInput');
  return (s as unknown as { [k: symbol]: () => EditorAssistanceInput | undefined })[sym]?.();
}
