// Automatic ECS -> EditorAssistanceKernelFeature synchronization for `KernelRenderHost`.
// Extracts `editorAssistance(world)` via the canonical `extractEditorAssistance` /
// `projectEditorAssistance` contract, uploads projected clip-space helper geometry to
// `EditorAssistanceKernelFeature`, and issues detached `SubmittedEditorAssistanceFrame`
// hit metadata for `pickSubmittedEditorAssistance(...)`.

import type { World } from '@forgeax/engine-ecs';
import type {
  EditorAssistanceKernelFeatureHandle,
  EditorAssistanceKernelFeatureOptions,
  KernelError,
  KernelStandardCameraInput,
  Result,
} from '@forgeax/engine-render-kernel';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import {
  freezeSubmittedEditorAssistanceFrame,
  type SubmittedEditorAssistanceFrame,
} from '../features/editor-assistance/picking';
import { projectEditorAssistance } from '../features/editor-assistance/projection';
import {
  type EditorAssistanceSourceFrame,
  extractEditorAssistance,
} from '../features/editor-assistance/source';
import { readEditorAssistance } from '../features/editor-assistance/state';
import type { RenderFeaturePlanView } from '../features/plan';

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  snapshot?(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
  read?<T>(
    handle: AssetHandle | number,
  ): { readonly ok: true; readonly value: T } | { readonly ok: false } | T | undefined;
  get?<T>(
    handle: AssetHandle | number,
  ): { readonly ok: true; readonly value: T } | { readonly ok: false } | T | undefined;
}

function getWorldRegistry(world: World): AssetRegistryLike | undefined {
  const candidate = (world as { readonly assets?: unknown }).assets;
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  const reg = candidate as Partial<AssetRegistryLike>;
  return typeof reg.snapshot === 'function' ||
    typeof reg.read === 'function' ||
    typeof reg.get === 'function'
    ? (reg as AssetRegistryLike)
    : undefined;
}

function unwrapMeshCandidate(candidate: unknown): MeshAsset | undefined {
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
    return undefined;
  }
  if ('ok' in candidate) {
    const res = candidate as { readonly ok: boolean; readonly value?: unknown };
    return res.ok ? unwrapMeshCandidate(res.value) : undefined;
  }
  return (candidate as { readonly kind?: unknown }).kind === 'mesh'
    ? (candidate as MeshAsset)
    : undefined;
}

function readMeshAsset(
  registry: AssetRegistryLike | undefined,
  handle: number,
): MeshAsset | undefined {
  if (registry === undefined || handle <= 0) return undefined;
  if (typeof registry.snapshot === 'function') {
    const snap = registry.snapshot(handle as unknown as AssetHandle);
    if (snap.ok) {
      try {
        const mesh = unwrapMeshCandidate(snap.value.read<MeshAsset>(handle));
        if (mesh !== undefined) return mesh;
      } finally {
        snap.value.dispose();
      }
    }
  }
  if (typeof registry.read === 'function') {
    const mesh = unwrapMeshCandidate(registry.read<MeshAsset>(handle as unknown as AssetHandle));
    if (mesh !== undefined) return mesh;
  }
  if (typeof registry.get === 'function') {
    return unwrapMeshCandidate(registry.get<MeshAsset>(handle as unknown as AssetHandle));
  }
  return undefined;
}

export interface EditorAssistanceHostAdapter {
  enableEditorAssistance(
    options?: EditorAssistanceKernelFeatureOptions,
  ): Result<EditorAssistanceKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
}

/**
 * Synchronizes `editorAssistance(world)` overlays onto `KernelRenderHost` and tracks the
 * latest submitted `SubmittedEditorAssistanceFrame` for detached picking.
 */
export class EcsEditorAssistanceSync {
  private handle: EditorAssistanceKernelFeatureHandle | undefined;
  private enabled = false;
  private lastSubmitted: SubmittedEditorAssistanceFrame | undefined;
  private lastActive = false;
  private publishedSource: EditorAssistanceSourceFrame | undefined;
  private publishedAssetResolver:
    | ((handle: number, revision?: number) => MeshAsset | undefined)
    | undefined;

  setPublishedSource(
    source: EditorAssistanceSourceFrame | undefined,
    resolveAsset?: (handle: number, revision?: number) => MeshAsset | undefined,
  ): void {
    this.publishedSource = source;
    this.publishedAssetResolver = resolveAsset;
  }

  sync(
    world: World,
    host: EditorAssistanceHostAdapter,
    input: {
      readonly width: number;
      readonly height: number;
      readonly camera: KernelStandardCameraInput;
      readonly frameId: number;
      readonly deviceGeneration?: number | undefined;
      readonly viewIdentity?: string | undefined;
    },
  ): void {
    const state = readEditorAssistance(world);
    const localEnabled = state?.options.enabled === true;
    if (!localEnabled && this.publishedSource === undefined) {
      this.disableOverlay(host);
      this.lastSubmitted = undefined;
      return;
    }

    const source = localEnabled
      ? extractEditorAssistance({
          world,
          views: [{ identity: input.viewIdentity ?? 'main', render: true }],
        } as never)
      : this.publishedSource;
    if (source === undefined) {
      this.disableOverlay(host);
      this.lastSubmitted = undefined;
      return;
    }

    const registry = getWorldRegistry(world);
    const viewIdentity = input.viewIdentity ?? 'main';
    const planView: RenderFeaturePlanView = {
      identity: viewIdentity,
      render: true,
      frame: { width: input.width, height: input.height },
      selectedView: {
        viewProjection: input.camera.viewProj,
      },
    } as unknown as RenderFeaturePlanView;

    const usePublished = !localEnabled && this.publishedSource !== undefined;
    const publishedResolver = this.publishedAssetResolver;
    const geometry = projectEditorAssistance(source, planView, {
      resolveAsset: ((handle: number, revision?: number) => {
        const mesh =
          (usePublished ? publishedResolver?.(Number(handle), revision) : undefined) ??
          readMeshAsset(registry, Number(handle));
        return mesh === undefined ? { ok: false } : { ok: true, value: mesh };
      }) as never,
    });

    if (geometry === undefined) {
      this.disableOverlay(host);
      this.lastSubmitted = undefined;
      return;
    }

    const hasGeometry = geometry.occluded.length > 0 || geometry.always.length > 0;
    if (hasGeometry && this.handle === undefined) {
      const created = host.enableEditorAssistance({ enabled: true });
      if (created.ok) {
        this.handle = created.value;
        this.enabled = true;
      }
    }

    if (this.handle !== undefined) {
      if (hasGeometry) {
        this.handle.setGeometry(geometry.occluded, geometry.always);
      } else {
        this.handle.clear();
      }
      if (this.enabled !== hasGeometry) {
        host.setFeatureEnabled(this.handle.featureName, hasGeometry);
        this.enabled = hasGeometry;
      }
    }

    this.lastActive = hasGeometry;
    this.lastSubmitted = freezeSubmittedEditorAssistanceFrame({
      frameId: input.frameId,
      deviceGeneration: input.deviceGeneration ?? 1,
      sourceIdentity: source.sourceIdentity,
      sourceMutationEpoch: source.sourceMutationEpoch,
      revision: source.revision,
      views: [
        {
          identity: geometry.identity,
          width: geometry.width,
          height: geometry.height,
          hits: geometry.hits,
        },
      ],
    });
  }

  getLastSubmitted(): SubmittedEditorAssistanceFrame | undefined {
    return this.lastSubmitted;
  }

  isActive(): boolean {
    return this.lastActive;
  }

  private disableOverlay(host: EditorAssistanceHostAdapter): void {
    this.lastActive = false;
    if (this.handle === undefined) return;
    this.handle.clear();
    if (this.enabled) {
      host.setFeatureEnabled(this.handle.featureName, false);
      this.enabled = false;
    }
  }

  reset(): void {
    this.handle = undefined;
    this.enabled = false;
    this.lastActive = false;
    this.lastSubmitted = undefined;
    this.publishedSource = undefined;
    this.publishedAssetResolver = undefined;
  }
}
