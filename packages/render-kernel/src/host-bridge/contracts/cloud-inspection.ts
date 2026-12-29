import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import type { KernelError } from '../../core-index.js';
import type { CloudParameterValue } from './cloud-contracts.js';

export type CloudCapabilities = Pick<
  RhiCaps,
  | 'compute'
  | 'rgba16floatRenderable'
  | 'rg16floatRenderable'
  | 'storageTexture'
  | 'rgba16floatStorageLoad'
  | 'rg16floatStorageLoad'
  | 'r16floatStorageLoad'
  | 'maxColorAttachments'
  | 'depthTextureLoad'
>;

export interface CloudNoiseAtlas {
  readonly guid: string | undefined;
  readonly revision: number;
  readonly size: readonly [number, number];
  readonly slices: number;
  readonly mip: 0;
}

export type CloudRasterReason =
  | 'disabled-compute'
  | 'no-compute'
  | 'no-rgba16float-storage-load'
  | 'no-rg16float-storage-load'
  | 'msaa'
  | 'direct-composite';

/** Last submitted work for this view. No record is published for an unsubmitted view. */
export interface CloudViewInspection {
  readonly viewId: string;
  /** Per-view submission count. Separate from a host's global frame receipt ID. */
  readonly frame: number;
  readonly owner: number;
  readonly path: 'compute' | 'raster';
  readonly rasterReason: CloudRasterReason | undefined;
  readonly mode: number | 'direct';
  readonly upsamplingMode: number | undefined;
  readonly sceneSize: readonly [number, number];
  readonly traceSize: readonly [number, number];
  readonly reconstructionSize: readonly [number, number] | undefined;
  readonly pixelOffset: readonly [number, number];
  readonly historyUsed: boolean;
  readonly historyResets: number;
  readonly resetReasons: readonly string[];
  readonly preExposure: number;
  readonly sampleCountMax: number;
  readonly shadowSampleCountMax: number;
  readonly blueNoise: number | undefined;
  readonly blueNoiseAtlas: CloudNoiseAtlas | undefined;
  readonly emptySpaceSkipping: boolean;
  readonly materialGuid: string | undefined;
  readonly instanceGuid: string | undefined;
  readonly instanceHandle: number | undefined;
  readonly instanceRevision: number | undefined;
  readonly programIdentity: string;
  readonly cookIdentity: string;
  readonly materialValues: Readonly<Record<string, CloudParameterValue>>;
  readonly textures: readonly {
    readonly guid: string;
    readonly revision: number;
    readonly id: number;
  }[];
  readonly layer: Readonly<Record<string, number | boolean | readonly number[]>>;
  readonly rendering: Readonly<Record<string, number | boolean>>;
}

/** Resource counts are logical graph/asset declarations, not physical GPU residency. */
export interface CloudLayerInspection {
  readonly active: boolean;
  readonly owner: number | undefined;
  readonly capabilities: CloudCapabilities;
  readonly lighting: CloudLightingInspection;
  readonly views: Readonly<Record<string, CloudViewInspection>>;
  readonly historyBytes: number;
  readonly stagedHistoryBytes: number;
  readonly programCount: number;
  readonly lastError: KernelError | undefined;
}

export interface CloudLightingInspection {
  readonly lights: readonly {
    readonly index: number;
    readonly direction: readonly [number, number, number];
    readonly ground: readonly [number, number, number];
    readonly outer: readonly [number, number, number];
    readonly shadowResolution: number;
  }[];
  readonly skyAOResolution: number;
  readonly localLightCount: number;
  readonly localLightGrid?: 'clustered' | 'flat' | undefined;
  readonly droppedLocalLights?: number | undefined;
  readonly droppedClusterEntries?: number | undefined;
  readonly captureFaces: readonly number[];
  readonly captureSize: number;
  readonly aerialDepth: number;
}
