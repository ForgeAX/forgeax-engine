import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle } from '@forgeax/engine-ecs';
import type { App } from './types';
import type { EngineWorkspaceAsset, EngineWorkspaceResourcePreviewOwner } from './workspace';

export type ScenePreviewLightingVector = readonly [number, number, number];

export interface ScenePreviewLightingSettings {
  /** A built-in environment, a project EquirectAsset GUID, or solid-color light. */
  readonly environment: string | null;
  readonly intensity: number;
  readonly color: ScenePreviewLightingVector;
  /** Pitch, yaw and roll in degrees, applied as a YXZ Euler rotation. */
  readonly rotation: ScenePreviewLightingVector;
  readonly groundColor: ScenePreviewLightingVector;
  readonly ambientIrradiance: ScenePreviewLightingVector;
  readonly keyIntensity: number;
  readonly keyColor: ScenePreviewLightingVector;
  /** Bearing of the directional light in degrees, measured from +Z toward +X. */
  readonly keyAzimuth: number;
  /** Height of the directional light in degrees above the XZ plane. */
  readonly keyElevation: number;
}

export interface ScenePreviewLightingState {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly builtInEnvironmentGuid: string | null;
  readonly settings: ScenePreviewLightingSettings;
  readonly error?: string;
}

export type ScenePreviewLightingUpdate = Partial<ScenePreviewLightingSettings> & {
  readonly enabled?: boolean;
  readonly reset?: boolean;
};

export interface ScenePreviewLightingControl {
  get(signal?: AbortSignal): ScenePreviewLightingState | Promise<ScenePreviewLightingState>;
  set(
    update: ScenePreviewLightingUpdate,
    signal?: AbortSignal,
  ): ScenePreviewLightingState | Promise<ScenePreviewLightingState>;
}

export type OpenWorkspaceScenePreview = (input: {
  readonly app: App;
  readonly assets: AssetRegistry;
  readonly asset: EngineWorkspaceAsset;
  readonly fallbackCamera?: EntityHandle;
  readonly sceneRoot: () => EntityHandle;
}) => EngineWorkspaceResourcePreviewOwner | undefined;
