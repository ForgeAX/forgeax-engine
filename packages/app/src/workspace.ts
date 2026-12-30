import { defineSystem } from '@forgeax/engine-ecs';

export type {
  PackDraftField,
  PackDraftReply,
  PackDraftRequest,
  PackDraftSnapshot,
} from '@forgeax/engine-pack/contract';

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, Time, Update, type World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import type {
  PackDraftRequest,
  PackDraftSnapshot,
  PackDraftUpdate,
} from '@forgeax/engine-pack/contract';
import { isScriptablePackAssetKind } from '@forgeax/engine-pack/contract';
import type { PackProgramSource } from '@forgeax/engine-pack/runtime';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  SkyboxBackground,
  Skylight,
} from '@forgeax/engine-render';
import { Transform, worldDespawnScene, worldSceneEntityAddressOf } from '@forgeax/engine-scene';
import type { ToolCallerIdentity } from '@forgeax/engine-tool-runtime';
import {
  type Asset,
  type AssetHandle,
  type CatalogEntry,
  type MaterialDomain,
  type MeshAsset,
  materialGuidText,
  type SceneAsset,
} from '@forgeax/engine-types';
import type { TextureViewControl } from './texture-view.js';
import type { App } from './types';

function ensureFallbackCamera(world: World, aspect = 1): ReturnType<World['spawn']> | undefined {
  for (const span of world
    .query({ with: [Camera] })
    .unwrap()
    .spans()
    .unwrap()) {
    if (span.length > 0) return undefined;
  }
  return world.spawn(
    { component: Transform, data: { pos: [0, 0.6, 5] } },
    {
      component: Camera,
      data: {
        ...perspective({ fov: Math.PI / 3, aspect, far: 1000 }),
        clearColor: new Float32Array([0, 0, 0, 1]),
      },
    },
  );
}

import {
  createWorkspaceAssetAuthoring,
  type WorkspaceAssetFieldWrite,
} from './workspace-asset-authoring';
import {
  type EngineWorkspaceAssetFacts,
  resolveMaterialDomainFromPayload,
  workspaceAssetFacts,
  workspaceAssetKind,
} from './workspace-asset-facts';
import {
  isInspectableRuntimeAssetKind,
  isRuntimeAssetGuid,
  parseRuntimeAssetGuid,
} from './workspace-asset-references';
import { inspectWorkspaceCloudMaterial } from './workspace-cloud-material';
import {
  notifyWorkspacePreviewViewportOutput,
  refreshWorkspacePreviewDisplay,
  syncWorkspacePreviewBaseMaterials,
} from './workspace-preview-display';

export { isInspectableRuntimeAssetKind };

import type { EngineWorkspaceRuntimePackRequest } from './workspace-runtime-pack';
import type {
  OpenWorkspaceScenePreview,
  ScenePreviewLightingControl,
} from './workspace-scene-preview';
import type { EngineWorkspaceTargetTools } from './workspace-target-tools';

export const ENGINE_WORKSPACE_API_VERSION = 'forgeax.engine.workspace/2';
/** Keep a structured error hint readable: String() would reduce objects to "[object Object]". */
export function workspaceHintText(value: unknown, fallback?: unknown): string {
  if (typeof value === 'string') return value;
  if (value !== undefined && value !== null) {
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  return fallback !== undefined
    ? typeof fallback === 'string'
      ? fallback
      : String(fallback)
    : String(value);
}
/** Host transport topic used to dispatch commands into the browser realm. */
export const ENGINE_WORKSPACE_COMMAND_TOPIC = 'engine.workspace.command';
/** Host transport service used by the browser realm to return command results. */
export function engineWorkspaceResultService(targetId: string): string {
  return `engine.workspace.result:${targetId}`;
}
/** Built-in Engine type-preview owners available to the DevKit workspace. */
export const ENGINE_WORKSPACE_PREVIEWABLE_KINDS = [
  'scene',
  'material',
  'mesh',
  'texture',
  'texture-generator',
  'gpu-texture',
  'equirect',
  'vfx',
] as const;

export class EngineWorkspaceError extends Error {
  constructor(
    readonly code: string,
    readonly expected: string,
    readonly hint: string = expected,
    readonly detail: Readonly<Record<string, unknown>> = {},
    override readonly cause?: unknown,
  ) {
    super(expected, cause !== undefined ? { cause } : undefined);
    this.name = 'EngineWorkspaceError';
  }
}

/** Fail at the operation that requires an optional workspace provider. */
export function requireWorkspaceCapability<T>(
  value: T,
  expected: string,
  hint?: string,
): asserts value {
  if (!value)
    throw new EngineWorkspaceError('engine-workspace-capability-unavailable', expected, hint);
}

export interface EngineWorkspaceProject {
  readonly id: string;
  readonly root: string;
  /** Authored source directories, when this workspace has a filesystem project. */
  readonly assetRoots?: readonly string[];
  /** Mounted read-only `forge.json#assetLibraries` package specifiers. */
  readonly assetLibraries?: readonly string[];
  readonly name?: string;
  readonly revision?: string;
}

export interface EngineWorkspaceAsset {
  readonly guid: string;
  readonly kind: string;
  readonly name?: string;
  readonly sourceKey?: string;
  readonly packageId?: string;
  readonly lifecycle?: CatalogEntry['lifecycle'];
  readonly path?: string;
  readonly label?: string;
  readonly revision?: string;
  readonly previewable?: boolean;
}

/**
 * A presentation target identifies a live Engine surface.
 * `surface` is deliberately opaque: a browser host may expose
 * the real canvas/page through `attach`, while a native host may expose its
 * own headed surface. The Engine still owns the App/World/Renderer.
 */
export interface EngineWorkspaceTarget {
  readonly targetId: string;
  readonly sessionId: string;
  readonly worldId: string;
  /** Runtime-assigned preview generation; targetId may survive asset replacement. */
  readonly generation?: number;
  /** Whether the target is a visible/attached browser surface. */
  readonly headed: boolean;
  readonly width: number;
  readonly height: number;
  readonly frameId?: number;
  readonly url?: string;
  readonly surface?: unknown;
}

export interface EngineWorkspacePresentation {
  /**
   * Declare who places the exact surface. An Engine-owned surface stays in
   * its original document position; the consumer only controls visibility
   * and invokes the adapter lifecycle.
   */
  readonly surfacePlacement?: 'owner' | 'shell';
  /** Borrow the live target in this canvas document; replacement closes that lease. */
  readonly resolveTarget?: (targetId: string) => EngineWorkspacePreview | undefined;
  /**
   * Optionally return the exact host-owned surface for a target. A returned
   * element is adopted by the presentation host; it must not be a cloned
   * renderer or a screenshot mirror. `undefined` delegates surface creation
   * to the consumer.
   */
  readonly createSurface?: (input: {
    readonly target: EngineWorkspaceTarget;
    readonly tabId?: string;
    readonly document?: unknown;
  }) => unknown;
  /** Attach the exact target surface to a host-owned element. */
  readonly attach?: (input: {
    readonly target: EngineWorkspaceTarget;
    readonly element: unknown;
    readonly tabId?: string;
  }) => void | (() => void) | Promise<void | (() => void)>;
  readonly detach?: (input: {
    readonly target: EngineWorkspaceTarget;
    readonly element: unknown;
    readonly tabId?: string;
  }) => void | Promise<void>;
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    /** Access to the exact Engine-owned surface for frontend plugin composition. */
    engineWorkspacePresentation?: EngineWorkspacePresentation;
  }
}

export interface EngineWorkspaceCameraResult {
  readonly camera: unknown;
  readonly version?: number;
  readonly committed?: boolean;
  readonly interaction?: {
    readonly interactionId: string;
    readonly clientId: string;
    readonly baseVersion: number;
  } | null;
}

export interface EngineWorkspaceCameraInput {
  readonly targetId: string;
  readonly interactionId?: string;
  readonly operationId?: string;
  readonly expectedVersion?: number;
  readonly baseVersion?: number;
  readonly camera?: unknown;
  readonly input?: unknown;
  readonly clientId?: string;
  /** Authenticated transport identity supplied by the backend, never by client arguments. */
  readonly connectionId?: string;
  readonly signal?: AbortSignal;
}

/** Facts captured by the consumer when it binds a payload, not a live Catalog query. */
export interface EngineWorkspaceAssetBinding {
  readonly publication?: CatalogEntry['publication'];
  readonly meta?: EngineWorkspaceAssetFacts;
}

/**
 * Caller-provided overlay geometry in JSON transport form: a vertex-colored
 * triangle list or a line list in the subject's local space (for example the
 * output of the `model.overlay` tool).
 */
export interface EngineWorkspacePreviewOverlay {
  readonly topology: 'triangle-list' | 'line-list';
  readonly positions: readonly number[];
  /** Linear RGBA per vertex; omitted means white. */
  readonly colors?: readonly number[];
}

export interface EngineWorkspacePreviewDisplayOptions {
  readonly mode?: 'material' | 'wireframe';
  readonly collision?: boolean;
  readonly bounds?: boolean;
  /** Add or replace overlays by key; `null` removes one. Keys absent from the record are kept. */
  readonly overlays?: Readonly<Record<string, EngineWorkspacePreviewOverlay | null>>;
}

export interface EngineWorkspacePreviewDisplay {
  readonly mode: 'material' | 'wireframe';
  readonly collision: boolean;
  readonly bounds: boolean;
  /** Keys of the caller-provided overlays currently shown. */
  readonly overlays: readonly string[];
  readonly uv?: {
    readonly channels: readonly number[];
    readonly layout?: {
      readonly channel: number;
      readonly lod: 0;
      readonly coordinates: readonly number[];
      readonly triangleIndices: readonly number[];
      readonly assetBinding: EngineWorkspaceAssetBinding;
    };
  };
  readonly capabilities: {
    readonly wireframe: boolean;
    readonly collision: boolean;
    readonly bounds: boolean;
  };
}

export interface EngineWorkspacePreviewFailure {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface EngineWorkspacePreview {
  readonly failure?: EngineWorkspacePreviewFailure | undefined;
  readonly lighting?: ScenePreviewLightingControl;
  readonly material?: import('./workspace-material-preview').MaterialPreviewControl;
  readonly writeAssetField?: (input: WorkspaceAssetFieldWrite) => Promise<void>;
  readonly prepareAssetContent?: (
    content: import('@forgeax/engine-import').RuntimePackContent,
    signal?: AbortSignal,
  ) => Promise<number>;
  readonly commitAssetContent?: (
    preparation: number,
    fields: readonly WorkspaceAssetFieldWrite[],
  ) => Promise<void>;
  readonly texture?: TextureViewControl;
  readonly display?: {
    get(options?: {
      readonly signal?: AbortSignal;
      readonly uvChannel?: number;
    }): EngineWorkspacePreviewDisplay | Promise<EngineWorkspacePreviewDisplay>;
    set(
      input: EngineWorkspacePreviewDisplayOptions,
      options?: { readonly signal?: AbortSignal },
    ): EngineWorkspacePreviewDisplay | Promise<EngineWorkspacePreviewDisplay>;
  };
  readonly resize?: (input: {
    readonly targetId: string;
    readonly width: number;
    readonly height: number;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceTarget>;
  /** Optional runtime control, supplied by the target tools plugin. */
  readonly setControl?: (
    input: EngineWorkspaceCameraInput & { mode: 'player' | 'observer' },
  ) => unknown | Promise<unknown>;
  readonly tools?: EngineWorkspaceTargetTools;
  /**
   * Public operations are on this outer object. `handle` is an opaque
   * owner-owned resource and is never the operation surface consumed by a
   * client. This keeps App/World internals out of the consumer contract.
   */
  readonly target: EngineWorkspaceTarget;
  readonly asset?: EngineWorkspaceAsset;
  readonly assetBinding?: EngineWorkspaceAssetBinding | undefined;
  readonly refreshContent?: () => void;
  readonly scene?: SceneAsset | undefined;
  readonly presentation?: EngineWorkspacePresentation;
  readonly handle?: unknown;
  readonly getCamera: (input: {
    readonly targetId: string;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceCameraResult | unknown> | EngineWorkspaceCameraResult | unknown;
  readonly beginCameraInteraction?: (
    input: EngineWorkspaceCameraInput,
  ) => Promise<unknown> | unknown;
  readonly updateCameraDraft?: (input: EngineWorkspaceCameraInput) => Promise<unknown> | unknown;
  readonly commitCamera?: (input: EngineWorkspaceCameraInput) => Promise<unknown> | unknown;
  readonly abortCameraInteraction?: (
    input: EngineWorkspaceCameraInput & { readonly reason?: string },
  ) => Promise<unknown> | unknown;
  /** Roll back an unfinished transaction without a consumer-side ownership ledger. */
  readonly revokeConnection?: (input: {
    readonly targetId: string;
    readonly connectionId: string;
  }) => Promise<unknown> | unknown;
  readonly capture?: (input: {
    readonly targetId: string;
    readonly signal?: AbortSignal;
    readonly width?: number;
    readonly height?: number;
  }) => Promise<unknown> | unknown;
  readonly close?: (input?: { readonly targetId?: string }) => Promise<void> | void;
}

export interface EngineWorkspaceProfileCaptureResult {
  readonly captureId: string;
  readonly capture: unknown;
}

export interface EngineWorkspaceRhiCaptureResult {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly runId: string;
  readonly frameId?: number;
}

export interface EngineWorkspacePlay extends Omit<EngineWorkspacePreview, 'target' | 'failure'> {
  /** A published page has a surface identity before its real World authenticates. */
  readonly target: Omit<EngineWorkspaceTarget, 'worldId'> & { readonly worldId?: string };
  readonly phase: 'starting' | 'running' | 'failed';
  /** Accepted browser handshakes; absent providers have not reported one yet. */
  readonly browserGeneration?: number | undefined;
  readonly rhiCapture?: boolean | undefined;
  readonly failure?: unknown;
  readonly ready: (signal?: AbortSignal) => Promise<void>;
  readonly captureProfile?: (input?: {
    readonly frameLimit?: number;
    readonly eventLimit?: number;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceProfileCaptureResult>;
  readonly captureRhi?: (input?: {
    readonly runId?: string;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceRhiCaptureResult>;
}

/**
 * Engine-owned resources used by a non-Scene workspace preview.  The owner
 * creates the resource-specific entities in the same App/World as the
 * workspace target and returns its lifecycle and captured asset binding. Camera,
 * capture, target identity and interaction semantics remain in the common
 * workspace preview below.
 */
export interface EngineWorkspaceResourcePreviewOwner {
  readonly lighting?: ScenePreviewLightingControl;
  readonly initialCameraPivot?: readonly [number, number, number];
  readonly refreshContent?: () => void;
  readonly material?: EngineWorkspacePreview['material'];
  readonly texture?: TextureViewControl;
  readonly assetBinding?: EngineWorkspaceAssetBinding;
  readonly display?: EngineWorkspacePreview['display'];
  readonly close?: () => Promise<void> | void;
}

async function findBuiltinDefaultMaterialGuid(assets: AssetRegistry): Promise<string | undefined> {
  if (typeof assets.enumerateCatalog !== 'function') return undefined;
  const catalog = await assets.enumerateCatalog();
  if (!catalog.ok) return undefined;
  for (const entry of catalog.value) {
    if (entry.kind === 'material' && entry.sourceKey === 'material/default') {
      return entry.guid;
    }
  }
  return undefined;
}

/**
 * Acquire slot assets concurrently. Settle all loads before returning or
 * releasing their grants, so late completion cannot outlive failed preparation.
 */
export async function loadEngineWorkspaceMaterialSlots(
  assets: AssetRegistry,
  slots: MeshAsset['materialSlots'],
): Promise<readonly (AssetHandle<'material'> | 0)[]> {
  const loaded = await Promise.allSettled(
    slots.map(async (slot) => {
      if (slot.defaultMaterial === undefined) return 0 as const;
      if (typeof slot.defaultMaterial === 'number') {
        assets.retain(slot.defaultMaterial, 'material').unwrap();
        return slot.defaultMaterial;
      }
      return (await assets.load(materialGuidText(slot.defaultMaterial), 'material')).unwrap();
    }),
  );
  const handles: (AssetHandle<'material'> | 0)[] = [];
  const failed = loaded.find((result) => result.status === 'rejected');
  for (const result of loaded) {
    if (result.status !== 'fulfilled') continue;
    if (failed && result.value !== 0) assets.release(result.value);
    handles.push(result.value);
  }
  if (failed) throw failed.reason;
  return handles;
}

export interface EngineWorkspaceProjectPreparation {
  readonly generation: number;
  readonly stage:
    | 'project'
    | 'vite'
    | 'shader'
    | 'inventory'
    | 'produce'
    | 'publish'
    | 'ready'
    | 'failed'
    | 'cancelled';
  readonly operation?:
    | 'project-config'
    | 'source-inventory'
    | 'plugin-programs'
    | 'project-cookers'
    | 'host-files'
    | 'vite-server'
    | 'shader-inputs'
    | 'scene-connection';
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly activeCount: number;
  readonly active: readonly {
    readonly source: string;
    readonly phase: 'cache' | 'cook' | 'persist' | 'import' | 'shader';
    readonly startedAt: number;
    readonly progress?: { readonly completed: number; readonly total: number };
  }[];
  readonly recent: readonly { readonly source: string; readonly cacheHit: boolean }[];
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly hint?: string;
    readonly filePath?: string;
    readonly line?: number;
    readonly column?: number;
    readonly diagnosticMessage?: string;
  };
}

type WorkspaceProjectState<Target, Failure> = {
  readonly preparation?: EngineWorkspaceProjectPreparation;
  readonly sessionId: string;
  readonly generation: number;
} & (
  | { readonly phase: 'preparing' }
  | {
      readonly phase: 'starting';
      readonly document: EngineWorkspaceProjectDocument;
      readonly target?: Target;
      readonly browserGeneration: number;
    }
  | {
      readonly phase: 'running';
      readonly document: EngineWorkspaceProjectDocument;
      readonly target: Target;
      readonly browserGeneration: number;
    }
  | {
      readonly phase: 'failed';
      readonly document?: EngineWorkspaceProjectDocument;
      readonly target?: Target;
      readonly failure: Failure;
      readonly browserGeneration?: number;
    }
);

export type EngineWorkspaceProjectLifecycle = WorkspaceProjectState<EngineWorkspaceTarget, unknown>;

export interface EngineWorkspaceProjectDocument {
  readonly sessionId: string;
  readonly targetId: string;
  /** Host-published document address; it carries no claim that a World is ready. */
  readonly url: string;
  readonly browserGeneration: number;
}

export type EngineWorkspaceProjectTargetIdentity = Omit<EngineWorkspaceTarget, 'surface'>;
export interface EngineWorkspaceProjectFailure {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
  readonly detailOmitted?: {
    readonly reason: 'not-a-record' | 'non-json-value';
    readonly summary: string;
  };
}
/** Closed, serializable projection of an owner lifecycle snapshot. */
export type EngineWorkspaceProjectStatus = WorkspaceProjectState<
  EngineWorkspaceProjectTargetIdentity,
  EngineWorkspaceProjectFailure
>;

export interface EngineWorkspaceProjectHandle {
  readonly project: EngineWorkspaceProject;
  /** One coherent owner snapshot; target operations narrow this before use. */
  readonly status: EngineWorkspaceProjectLifecycle;
  /** Exact disposer for updates from this project session owner. */
  readonly subscribeStatus: (listener: () => void) => () => void;
  readonly handle?: unknown;
}
/** Project/session identity passed to a domain operation; lifecycle stays with the owner. */
export type EngineWorkspaceProjectReference = Pick<
  EngineWorkspaceProjectHandle,
  'project' | 'handle'
>;
export type EngineWorkspaceProjectExpectation =
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'session';
      readonly sessionId: string;
      readonly generation: number;
      readonly recovery?: 'lost';
    };

/**
 * The Engine Host's concrete project boundary. A host creates one App,
 * AssetRegistry and headed target per session, then gives that session to the
 * public workspace provider below. Consumers never construct these values.
 */
export type EngineWorkspaceProjectSession = EngineWorkspaceProjectHandle & {
  readonly authorPack?: EngineWorkspaceProvider['authorPack'];
  readonly inspectAsset?: (input: {
    readonly guid: string;
    readonly signal?: AbortSignal;
  }) => Promise<unknown>;
  readonly runtimePack?: (
    input: Omit<EngineWorkspaceRuntimePackInput, 'project' | 'handle'>,
  ) => Promise<unknown>;
  readonly startPlay?: (input: {
    readonly width?: number;
    readonly height?: number;
    readonly rhiCapture?: boolean;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspacePlay>;
  readonly rebuildAssetSource?: (input: {
    readonly guid?: string;
    readonly sourcePath?: string;
    readonly mode: 'rebuild' | 'cold-cook';
    readonly requestId?: string;
    readonly expectedRevision?: string;
    readonly signal?: AbortSignal;
  }) => Promise<unknown>;
  /**
   * Local sessions expose the concrete App and AssetRegistry. A browser-realm
   * session may omit them and implement the operation methods below; App/World
   * objects must never cross the transport as serialized handles.
   */
  readonly app?: App;
  readonly assets?: AssetRegistry;
  readonly presentation?: EngineWorkspacePresentation;
  readonly capture?: EngineWorkspacePreview['capture'];
  readonly applyInput?: (
    input: EngineWorkspaceCameraInput & { readonly world: World; readonly app: App },
  ) => Promise<unknown> | unknown;
  readonly listAssets?: (input: {
    readonly signal?: AbortSignal;
  }) => Promise<readonly EngineWorkspaceAsset[]> | readonly EngineWorkspaceAsset[];
  /**
   * Optional Engine-owned dispatch for asset kinds other than SceneAsset. The
   * project host remains the owner of the existing type-preview capability;
   * the workspace provider only supplies the common target/session contract.
   */
  readonly openPreview?: (input: {
    readonly project: EngineWorkspaceProject;
    readonly asset: EngineWorkspaceAsset;
    readonly target: EngineWorkspaceTarget;
    readonly width: number;
    readonly height: number;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspacePreview> | EngineWorkspacePreview;
  readonly close?: () => Promise<void> | void;
};

export interface EngineWorkspaceProjectSessionFactory {
  readonly openProjectSession: (input: {
    readonly root: string;
    readonly generation: number;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceProjectSession> | EngineWorkspaceProjectSession;
}

export interface EngineWorkspaceAssetInput {
  readonly project: EngineWorkspaceProject;
  readonly handle?: unknown;
  readonly guid: string;
  readonly signal?: AbortSignal;
}

export interface EngineWorkspaceRuntimePackInput extends EngineWorkspaceProjectReference {
  readonly targetId: string;
  readonly worldId: string;
  readonly request: EngineWorkspaceRuntimePackRequest;
  /** Attached by Host/ToolApi, never copied from the caller payload. */
  readonly connectionId?: string;
  readonly signal?: AbortSignal;
}

export interface EngineWorkspaceProvider {
  readonly authorPack?: (
    input: EngineWorkspaceProjectReference & {
      readonly request: PackDraftRequest;
      readonly previewTargetId?: string;
      readonly signal?: AbortSignal;
    },
  ) => Promise<PackDraftSnapshot | PackDraftUpdate | { readonly closed: string }>;
  readonly runtimePack?: (input: EngineWorkspaceRuntimePackInput) => Promise<unknown>;
  readonly prepareRuntimePackProgram?: (
    input: EngineWorkspaceProjectReference & {
      readonly source: PackProgramSource;
      readonly signal?: AbortSignal;
    },
  ) => unknown | Promise<unknown>;
  readonly startPlay?: (
    input: EngineWorkspaceProjectReference & {
      readonly width?: number;
      readonly height?: number;
      readonly rhiCapture?: boolean;
      readonly signal?: AbortSignal;
    },
  ) => Promise<EngineWorkspacePlay>;
  readonly inspectAsset?: (input: EngineWorkspaceAssetInput) => unknown | Promise<unknown>;
  readonly rebuildAssetSource?: (
    input: EngineWorkspaceProjectReference & {
      readonly guid?: string;
      readonly sourcePath?: string;
      readonly mode: 'rebuild' | 'cold-cook';
      readonly requestId?: string;
      readonly expectedRevision?: string;
      readonly signal?: AbortSignal;
    },
  ) => unknown | Promise<unknown>;
  readonly openProject: (input: {
    readonly root: string;
    readonly generation: number;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceProjectHandle> | EngineWorkspaceProjectHandle;
  readonly closeProject: (input: {
    readonly project: EngineWorkspaceProject;
    readonly handle?: unknown;
  }) => Promise<void> | void;
  readonly listAssets: (input: {
    readonly project: EngineWorkspaceProject;
    readonly handle?: unknown;
    readonly signal?: AbortSignal;
  }) => Promise<readonly EngineWorkspaceAsset[]> | readonly EngineWorkspaceAsset[];
  readonly openPreview: (input: {
    readonly project: EngineWorkspaceProject;
    readonly projectHandle?: unknown;
    readonly asset: EngineWorkspaceAsset;
    readonly width: number;
    readonly height: number;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspacePreview> | EngineWorkspacePreview;
  /** Optional provider-owned cleanup for sessions that are still opening. */
  readonly dispose?: () => Promise<void> | void;
}

/**
 * Adapt a concrete Engine Host project-session constructor to the common
 * workspace provider. The constructor is deliberately explicit: it is the
 * only boundary that knows how a project becomes a long-lived headed App
 * target. Every query and preview operation after that point is Engine-owned.
 */
function wsErr(
  code: string,
  expected: string,
  hint?: string,
  detail?: Readonly<Record<string, unknown>>,
): EngineWorkspaceError {
  return new EngineWorkspaceError(code, expected, hint, detail);
}

async function runCleanupSteps(steps: readonly (() => Promise<void> | void)[]): Promise<void> {
  let failure: unknown;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}

export function createEngineWorkspaceProvider(
  factory: EngineWorkspaceProjectSessionFactory,
): EngineWorkspaceProvider {
  if (!factory || typeof factory.openProjectSession !== 'function')
    throw new TypeError('Engine workspace provider requires openProjectSession');
  const sessionFor = (handle: unknown): EngineWorkspaceProjectSession => {
    if (
      handle === null ||
      typeof handle !== 'object' ||
      !('project' in handle) ||
      (typeof (handle as { readonly openPreview?: unknown }).openPreview !== 'function' &&
        typeof (handle as { readonly listAssets?: unknown }).listAssets !== 'function' &&
        !('app' in handle && 'assets' in handle))
    )
      throw new TypeError('Engine workspace project handle is not a project session');
    return handle as EngineWorkspaceProjectSession;
  };
  const matchedSession = (handle: unknown, projectId: string): EngineWorkspaceProjectSession => {
    const session = sessionFor(handle);
    if (session.project.id !== projectId)
      throw wsErr('engine-workspace-project-mismatch', 'The current project session');
    return session;
  };
  return {
    async inspectAsset(input) {
      const session = matchedSession(input.handle, input.project.id);
      input.signal?.throwIfAborted();
      if (session.inspectAsset) return session.inspectAsset(input);
      requireWorkspaceCapability(session.assets, 'Asset inspection in the project session');
      return inspectEngineWorkspaceAsset(session.assets, input.guid, input.signal);
    },
    async authorPack(input) {
      const session = sessionFor(input.handle);
      if (session.project.id !== input.project.id || !session.authorPack)
        throw wsErr(
          'engine-workspace-capability-unavailable',
          'Pack authoring for this project session',
        );
      return session.authorPack(input);
    },
    async runtimePack(input) {
      const session = matchedSession(input.handle, input.project.id);
      requireWorkspaceCapability(session.runtimePack, 'A runtime Pack project session');
      return session.runtimePack(input);
    },
    async startPlay(input) {
      const session = sessionFor(input.handle);
      requireWorkspaceCapability(session.startPlay, 'An Engine Play provider');
      return session.startPlay({
        ...(input.width === undefined ? {} : { width: input.width }),
        ...(input.height === undefined ? {} : { height: input.height }),
        ...(input.rhiCapture === true ? { rhiCapture: true } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    async rebuildAssetSource(input) {
      const session = matchedSession(input.handle, input.project.id);
      requireWorkspaceCapability(
        session.rebuildAssetSource,
        'Asset source rebuild in the project session',
      );
      return session.rebuildAssetSource({
        ...(input.guid === undefined ? {} : { guid: input.guid }),
        ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }),
        mode: input.mode,
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    async openProject(input) {
      const session = await factory.openProjectSession(input);
      if (!session || typeof session !== 'object')
        throw new TypeError('Engine workspace session factory must return a session');
      const admittedStatus = session.status;
      try {
        assertProjectLifecycle(admittedStatus);
        if (
          admittedStatus.generation !== input.generation ||
          typeof session.subscribeStatus !== 'function'
        )
          throw wsErr(
            'engine-workspace-project-invalid',
            'A project session with the requested generation and owner notifications',
          );
        if (
          typeof session.project.id !== 'string' ||
          !session.project.id ||
          typeof session.project.root !== 'string' ||
          !session.project.root
        )
          throw wsErr('engine-workspace-project-invalid', 'Validated project facts');
      } catch (error) {
        try {
          await Promise.resolve(session.close?.());
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            'Project session admission and cleanup failed',
          );
        }
        throw error;
      }
      const readStatus = (): EngineWorkspaceProjectLifecycle => {
        const current = session.status;
        assertProjectLifecycle(current);
        if (
          current.sessionId !== admittedStatus.sessionId ||
          current.generation !== admittedStatus.generation
        )
          throw wsErr(
            'engine-workspace-project-status-invalid',
            'The admitted project session identity to remain stable',
            'Retire the project session whose lifecycle owner changed identity.',
          );
        return current;
      };
      return {
        project: session.project,
        get status() {
          return readStatus();
        },
        handle: session,
        subscribeStatus: (listener) =>
          session.subscribeStatus(() => {
            readStatus();
            listener();
          }),
      };
    },
    async closeProject(input) {
      await Promise.resolve(sessionFor(input.handle).close?.());
    },
    async listAssets(input) {
      const session = sessionFor(input.handle);
      if (session.listAssets !== undefined)
        return session.listAssets(input.signal === undefined ? {} : { signal: input.signal });
      if (session.assets === undefined)
        throw new TypeError('Engine workspace session must expose listAssets or an AssetRegistry');
      return projectEngineWorkspaceAssets(session.assets.catalogSnapshot()?.entries ?? []);
    },
    async openPreview(input) {
      const session = sessionFor(input.projectHandle);
      if (session.project.id !== input.project.id)
        throw new Error('Engine workspace project session identity mismatch');
      const status = session.status;
      const admittedTarget = status.phase === 'running' ? status.target : undefined;
      if (admittedTarget === undefined)
        throw wsErr(
          'engine-workspace-capability-unavailable',
          'A prepared Engine target',
          'Wait for the project session to publish its target or inspect its preparation failure.',
          {
            phase: status.phase,
            projectId: session.project.id,
            ...(status.phase === 'failed' ? { failure: status.failure } : {}),
          },
        );
      const target = { ...admittedTarget, width: input.width, height: input.height };
      if (typeof session.openPreview === 'function')
        return session.openPreview({
          project: input.project,
          asset: input.asset,
          target,
          width: input.width,
          height: input.height,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      if (session.app === undefined || session.assets === undefined)
        throw new TypeError(
          'Engine workspace session must expose openPreview or a local App and AssetRegistry',
        );
      if (input.asset.kind !== 'scene')
        throw new Error(
          `Engine workspace preview does not support asset kind ${input.asset.kind}; provide the Engine type-preview capability on the project session`,
        );
      return createEngineWorkspaceAppPreview({
        app: session.app,
        assets: session.assets,
        asset: input.asset,
        project: input.project,
        target,
        ...(session.presentation === undefined ? {} : { presentation: session.presentation }),
        ...(session.capture === undefined ? {} : { capture: session.capture }),
        ...(session.applyInput === undefined ? {} : { applyInput: session.applyInput }),
      });
    },
  };
}

/** Optional Host assembly capability: resolve an admitted caller to its Engine session.
 * Each returned runtime retains the ordinary single-project lifetime contract.
 */
declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspaceForCaller?: (
      caller?: ToolCallerIdentity,
      targetId?: string,
    ) => EngineWorkspaceRuntime | undefined;
  }
}

export interface EngineWorkspaceRuntime {
  readonly authorPack?: EngineWorkspaceProvider['authorPack'];
  readonly runtimePack?: EngineWorkspaceProvider['runtimePack'];
  readonly prepareRuntimePackProgram?: EngineWorkspaceProvider['prepareRuntimePackProgram'];
  readonly apiVersion: typeof ENGINE_WORKSPACE_API_VERSION;
  /** Current Engine owners; resource handles remain process-local. */
  readonly project: EngineWorkspaceProjectHandle | undefined;
  /** Surface-free wire projection of the current lifecycle, owned by Engine. */
  readonly projectStatus: EngineWorkspaceProjectStatus | undefined;
  /** Exact disposer for the current project session's owner notifications. */
  readonly subscribeProjectStatus: (listener: () => void) => () => void;
  /** Most recently opened preview, derived from the owned collection. */
  readonly preview: EngineWorkspacePreview | undefined;
  readonly previews: readonly EngineWorkspacePreview[];
  readonly play?: EngineWorkspacePlay | undefined;
  readonly startPlay?: EngineWorkspaceProvider['startPlay'];
  readonly stopPlay?: (play: EngineWorkspacePlay) => Promise<void>;
  readonly inspectAsset?: EngineWorkspaceProvider['inspectAsset'];
  readonly rebuildAssetSource?: EngineWorkspaceProvider['rebuildAssetSource'];
  readonly openProject: (input: {
    readonly root: string;
    readonly expectedProject?: EngineWorkspaceProjectExpectation;
    readonly signal?: AbortSignal;
  }) => Promise<EngineWorkspaceProjectHandle>;
  readonly closeProject: EngineWorkspaceProvider['closeProject'];
  readonly listAssets: EngineWorkspaceProvider['listAssets'];
  readonly openPreview: EngineWorkspaceProvider['openPreview'];
  readonly closePreview: (preview: EngineWorkspacePreview) => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface RuntimeState {
  project?: EngineWorkspaceProjectHandle | undefined;
  previews: Map<string, EngineWorkspacePreview>;
  play?: EngineWorkspacePlay | undefined;
  generation: number;
  admissionGeneration: number;
  nextProjectGeneration: number;
  disposed: boolean;
  projectStatusDisposer?: (() => void) | undefined;
}

function abortError(signal: AbortSignal | undefined): never | void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw Object.assign(new Error('engine workspace operation was cancelled'), {
    name: 'AbortError',
    cause: reason,
  });
}

function assertTarget(target: EngineWorkspaceTarget): void {
  if (
    typeof target.targetId !== 'string' ||
    target.targetId.length === 0 ||
    typeof target.sessionId !== 'string' ||
    target.sessionId.length === 0 ||
    typeof target.worldId !== 'string' ||
    target.worldId.length === 0 ||
    typeof target.headed !== 'boolean' ||
    !Number.isSafeInteger(target.width) ||
    target.width < 1 ||
    !Number.isSafeInteger(target.height) ||
    target.height < 1
  )
    throw new TypeError(
      'Engine workspace preview must return a stable target with session, World, extent, and headed identities',
    );
}

function assertLifecycleDocument(
  status: Exclude<EngineWorkspaceProjectLifecycle, { readonly phase: 'preparing' }>,
): void {
  const doc = status.document;
  if (status.phase === 'failed' && doc === undefined) return;
  if (!doc?.targetId.trim() || !doc.url.trim())
    throw new TypeError(`Engine workspace ${status.phase} lifecycle requires a valid presentation`);
  const identityMismatch =
    doc.sessionId !== status.sessionId ||
    (status.phase !== 'failed' && doc.browserGeneration !== status.browserGeneration) ||
    (status.target !== undefined &&
      status.phase !== 'failed' &&
      doc.targetId !== status.target.targetId);
  if (identityMismatch)
    throw new TypeError(`${status.phase} project document identity must match its lifecycle owner`);
}

function assertProjectLifecycle(status: EngineWorkspaceProjectLifecycle): void {
  if (
    typeof status.sessionId !== 'string' ||
    !status.sessionId ||
    !Number.isSafeInteger(status.generation) ||
    status.generation < 1
  )
    throw new TypeError('Engine workspace lifecycle must identify its session and generation');
  if (status.phase === 'preparing') return;
  if (status.phase !== 'starting' && status.phase !== 'running' && status.phase !== 'failed')
    throw new TypeError('Engine workspace lifecycle phase is unsupported');
  const minGen = status.phase === 'running' ? 1 : 0;
  if (
    (status.phase !== 'failed' || status.browserGeneration !== undefined) &&
    (!Number.isSafeInteger(status.browserGeneration) || (status.browserGeneration ?? -1) < minGen)
  )
    throw new TypeError(
      `Engine workspace ${status.phase} lifecycle has an invalid browser generation`,
    );
  if (status.target !== undefined) assertTarget(status.target);
  assertLifecycleDocument(status);
  if (status.phase === 'failed' && status.failure === undefined)
    throw new TypeError('Failed Engine workspace lifecycle must retain its owner failure');
  if (status.target !== undefined && status.target.sessionId !== status.sessionId)
    throw new TypeError('Engine workspace lifecycle target must belong to its session');
}

function normalizePreview(preview: EngineWorkspacePreview): EngineWorkspacePreview {
  if (preview === null || typeof preview !== 'object')
    throw new TypeError('Engine workspace preview must be an object');
  assertTarget(preview.target);
  if (typeof preview.getCamera !== 'function')
    throw new TypeError('Engine workspace preview must expose the Engine observation camera');
  return preview;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function finiteInputNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

interface WorkspaceCameraInputController {
  readonly pivot: readonly number[] | undefined;
  readonly setPivot: (value: unknown) => void;
  readonly apply: NonNullable<EngineWorkspaceProjectSession['applyInput']>;
  readonly reset: () => void;
  readonly dispose: () => void;
}

function finiteVector3(value: unknown): [number, number, number] | undefined {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function') ||
    !('length' in value) ||
    typeof value.length !== 'number' ||
    value.length < 3
  )
    return undefined;
  const sequence = value as ArrayLike<unknown>;
  const vector = [Number(sequence[0]), Number(sequence[1]), Number(sequence[2])] as [
    number,
    number,
    number,
  ];
  return vector.every(Number.isFinite) ? vector : undefined;
}

function rotateWorkspaceVector(
  quaternion: ArrayLike<number>,
  vector: readonly [number, number, number],
): [number, number, number] {
  const qx = Number(quaternion[0]);
  const qy = Number(quaternion[1]);
  const qz = Number(quaternion[2]);
  const qw = Number(quaternion[3]);
  const [vx, vy, vz] = vector;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

/**
 * Default Engine-owned input path for a headed workspace preview. The consumer
 * transports input samples only; this controller applies pointer-look and
 * motion in the Engine realm. World Update integrates the requested velocity;
 * input adapters own key bindings, sensitivity, speed curves and pitch limits.
 */
function readQuaternion(value: unknown): ArrayLike<number> | undefined {
  if (Array.isArray(value)) return value.length >= 4 ? value : undefined;
  if (ArrayBuffer.isView(value) && 'length' in value && typeof value.length === 'number')
    return value.length >= 4 ? (value as unknown as ArrayLike<number>) : undefined;
  return undefined;
}

function createDefaultWorkspaceCameraInputController(
  observation: NonNullable<App['observation']>,
  isActive: () => boolean,
  world: World,
  systemName: string,
): WorkspaceCameraInputController {
  let velocity: [number, number, number] = [0, 0, 0];
  let pivot: [number, number, number] | undefined;
  const readPose = () => {
    const state = record(observation.camera.get());
    const transform = record(state?.transform);
    const entity = state?.entity;
    const position = finiteVector3(transform?.pos);
    if (!Number.isSafeInteger(entity) || !position) return undefined;
    return { state, transform, entity, position, quat: readQuaternion(transform?.quat) };
  };
  const apply: NonNullable<EngineWorkspaceProjectSession['applyInput']> = ({ input }) => {
    const sample = record(input);
    if (sample === undefined) return;
    if (sample.type === 'move') {
      velocity = finiteVector3(sample.velocity) ?? [0, 0, 0];
      return;
    }
    if (!['look', 'orbit', 'pan', 'dolly'].includes(String(sample.type)))
      throw new TypeError('Workspace camera input requires a semantic motion');
    const pose = readPose();
    if (!pose?.quat) return;
    const { state, transform, entity, position, quat: quaternionValues } = pose;
    const dx = finiteInputNumber(sample.x);
    const dy = finiteInputNumber(sample.y);
    const forward = rotateWorkspaceVector(quaternionValues, [0, 0, -1]);
    const origin =
      pivot ??
      position.map(
        (v, i) => v + (forward[i] ?? 0) * Math.max(0.01, finiteInputNumber(sample.distance)),
      );
    const distance = Math.max(0.01, Math.hypot(...position.map((v, i) => v - (origin[i] ?? 0))));
    if (sample.type === 'pan') {
      const right = rotateWorkspaceVector(quaternionValues, [1, 0, 0]);
      const up = rotateWorkspaceVector(quaternionValues, [0, 1, 0]);
      const shift = (vec: readonly number[]) =>
        vec.map((v, i) => v + (dx * (right[i] ?? 0) + dy * (up[i] ?? 0)) * distance);
      pivot = shift(origin) as [number, number, number];
      observation.camera.set({ entity, transform: { ...transform, pos: shift(position) } });
      return;
    }
    if (sample.type === 'dolly') {
      const delta = finiteInputNumber(sample.amount);
      const lens = record(state?.lens);
      if (lens?.projection === 'orthographic') {
        const scale = Math.exp(delta);
        observation.camera.set({
          entity,
          lens: {
            left: Number(lens.left) * scale,
            right: Number(lens.right) * scale,
            top: Number(lens.top) * scale,
            bottom: Number(lens.bottom) * scale,
          },
        });
      } else {
        observation.camera.set({
          entity,
          transform: {
            ...transform,
            pos: position.map((v, i) => v - (forward[i] ?? 0) * delta * distance),
          },
        });
      }
      return;
    }
    const yaw = finiteInputNumber(sample.yaw);
    const pitch = finiteInputNumber(sample.pitch);
    let orientation = quat.rotateAxis(
      quat.create(),
      quaternionValues as ReturnType<typeof quat.create>,
      [0, 1, 0],
      yaw,
    );
    quat.rotateAxis(orientation, orientation, [1, 0, 0], pitch);
    if (typeof sample.pitchLimit === 'number' && Number.isFinite(sample.pitchLimit)) {
      const limit = Math.max(0, Math.min(Math.PI / 2, sample.pitchLimit));
      orientation = quat.fromEuler(
        quat.create(),
        Math.max(-limit, Math.min(limit, Math.asin(Math.max(-1, Math.min(1, forward[1]))) + pitch)),
        Math.atan2(-forward[0], -forward[2]) + yaw,
        0,
        'YXZ',
      );
    }
    observation.camera.set({
      entity,
      transform: {
        ...transform,
        quat: Array.from(orientation),
        ...(sample.type === 'orbit'
          ? {
              pos: origin.map(
                (v, i) => v - (rotateWorkspaceVector(orientation, [0, 0, -1])[i] ?? 0) * distance,
              ),
            }
          : {}),
      },
    });
  };
  const tick = (): void => {
    const deltaSeconds = Math.min(0.05, world.getResource(Time).delta);
    if (!isActive() || velocity.every((value) => value === 0) || deltaSeconds === 0) return;
    const pose = readPose();
    if (!pose) return;
    const forward: [number, number, number] = pose.quat
      ? rotateWorkspaceVector(pose.quat, [0, 0, -1])
      : [0, 0, -1];
    const right: [number, number, number] = pose.quat
      ? rotateWorkspaceVector(pose.quat, [1, 0, 0])
      : [1, 0, 0];
    const direction = right.map(
      (v, i) => v * velocity[0] + (i === 1 ? velocity[1] : 0) - (forward[i] ?? 0) * velocity[2],
    );
    observation.camera.set({
      entity: pose.entity,
      transform: {
        ...pose.transform,
        pos: pose.position.map((v, i) => v + (direction[i] ?? 0) * deltaSeconds),
      },
    });
  };
  const systemToken1 = defineSystem({ name: systemName, queries: [], fn: tick });
  world.addSystem(Update, systemToken1).unwrap();
  return {
    apply,
    get pivot() {
      return pivot;
    },
    setPivot(value) {
      pivot = finiteVector3(value);
    },
    reset() {
      velocity = [0, 0, 0];
    },
    dispose() {
      world.removeSystem(Update, systemToken1);
      velocity = [0, 0, 0];
    },
  };
}

/**
 * Build the Engine-owned project/asset/preview lifecycle used by external
 * host clients. The provider is a dependency boundary for the actual
 * project host (for example DevKit's long-lived headed project session); all
 * stateful replacement, generation fencing and resource cleanup live here.
 */
export function createEngineWorkspaceRuntime(
  provider: EngineWorkspaceProvider,
): EngineWorkspaceRuntime {
  if (!provider || typeof provider.openProject !== 'function')
    throw new TypeError('Engine workspace provider requires openProject');
  if (typeof provider.closeProject !== 'function' || typeof provider.listAssets !== 'function')
    throw new TypeError('Engine workspace provider requires closeProject and listAssets');
  if (typeof provider.openPreview !== 'function')
    throw new TypeError('Engine workspace provider requires openPreview');
  const state: RuntimeState = {
    previews: new Map(),
    generation: 0,
    admissionGeneration: 0,
    nextProjectGeneration: 0,
    disposed: false,
  };
  const projectStatusListeners = new Set<() => void>();
  const notifyProjectStatus = () => {
    for (const listener of projectStatusListeners) {
      try {
        listener();
      } catch {
        /* observers cannot own or fail the project session */
      }
    }
  };
  let previewGeneration = 0;
  let mutation = Promise.resolve();
  let disposal: Promise<void> | undefined;
  let retirementFailure:
    | { project: EngineWorkspaceProjectHandle | undefined; cause: unknown }
    | undefined;

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = mutation.then(operation, operation);
    mutation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const closePreview = async (preview: EngineWorkspacePreview): Promise<void> => {
    if (state.previews.get(preview.target.targetId) !== preview) return;
    await preview.close?.({ targetId: preview.target.targetId });
    if (state.previews.get(preview.target.targetId) === preview)
      state.previews.delete(preview.target.targetId);
  };
  const closePreviews = async (): Promise<void> => {
    const results = await Promise.allSettled(
      [...state.previews.values()].map((preview) => closePreview(preview)),
    );
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Workspace preview cleanup failed');
  };
  const closeUnadoptedPreview = async (preview: EngineWorkspacePreview): Promise<void> => {
    const current = state.previews.get(preview.target.targetId);
    if (current === preview) await closePreview(preview);
    else if (!current) await preview.close?.({ targetId: preview.target.targetId });
  };

  const stopPlay = async (play: EngineWorkspacePlay): Promise<void> => {
    if (state.play !== play) return;
    // Its published URL may already be loading modules before the first ready
    // handshake. Keep that server and presentation alive until the browser can
    // acknowledge cleanup. A readiness failure must not become a successful stop.
    const parentRetired =
      state.project?.status.phase === 'starting' && state.project.status.browserGeneration > 0;
    if (play.phase === 'starting' && (play.browserGeneration ?? 0) === 0 && !parentRetired)
      await play.ready();
    await play.close?.({ targetId: play.target.targetId });
    if (state.play === play) state.play = undefined;
  };

  const lostWithoutCleanup = (project: EngineWorkspaceProjectHandle | undefined) => {
    const status = project?.status;
    const failure = status?.phase === 'failed' ? record(status.failure) : undefined;
    return (
      failure?.code === 'engine-workspace-page-lost' &&
      record(failure.detail)?.cleanup === 'unconfirmed'
    );
  };
  const assertRetirementAvailable = (): void => {
    if (lostWithoutCleanup(state.project)) retirementFailure = undefined;
    if (retirementFailure && retirementFailure.project === state.project)
      throw retirementFailure.cause;
  };
  const retireProjectResources = async (): Promise<void> => {
    assertRetirementAvailable();
    const project = state.project;
    if (lostWithoutCleanup(project)) return;
    try {
      if (state.play) await stopPlay(state.play);
      await closePreviews();
      if (project) await provider.closeProject(project);
    } catch (cause) {
      // A failed retirement belongs to this admitted owner. A retry cannot
      // allocate replacement resources or substitute a generic failure.
      retirementFailure = { project, cause };
      throw cause;
    }
  };

  // Both Pack operations capture a project and only return results to that same session.
  const withProject =
    <Input extends EngineWorkspaceProjectReference & { readonly signal?: AbortSignal }>(
      operation: (input: Input) => unknown,
      expected: string,
    ) =>
    async (input: Input) => {
      const project = state.project;
      if (
        state.disposed ||
        !project ||
        project.project.id !== input.project.id ||
        project.handle !== input.handle
      )
        throw new EngineWorkspaceError(
          'engine-workspace-project-stale',
          'The current project handle',
        );
      abortError(input.signal);
      const result = await operation(input);
      abortError(input.signal);
      if (state.project !== project || state.disposed)
        throw new EngineWorkspaceError('engine-workspace-project-stale', expected);
      return result;
    };
  const retireAndClearProject = async () => {
    await retireProjectResources();
    if (state.project !== undefined) {
      state.projectStatusDisposer?.();
      state.projectStatusDisposer = undefined;
      state.project = undefined;
      notifyProjectStatus();
    }
  };
  const startPlay = provider.startPlay?.bind(provider);
  const runtime: EngineWorkspaceRuntime = {
    apiVersion: ENGINE_WORKSPACE_API_VERSION,
    ...(provider.runtimePack && {
      runtimePack: withProject(
        (input: EngineWorkspaceRuntimePackInput) => provider.runtimePack?.(input),
        'The same project after the operation',
      ),
    }),
    ...(provider.prepareRuntimePackProgram && {
      prepareRuntimePackProgram: withProject(
        (input: Parameters<NonNullable<EngineWorkspaceProvider['prepareRuntimePackProgram']>>[0]) =>
          provider.prepareRuntimePackProgram?.(input),
        'The same project after program preparation',
      ),
    }),
    ...(provider.inspectAsset === undefined
      ? {}
      : { inspectAsset: provider.inspectAsset.bind(provider) }),
    ...(provider.authorPack === undefined
      ? {}
      : { authorPack: provider.authorPack.bind(provider) }),
    ...(provider.rebuildAssetSource === undefined
      ? {}
      : { rebuildAssetSource: provider.rebuildAssetSource.bind(provider) }),
    get project() {
      return state.project;
    },
    get projectStatus() {
      return snapshotEngineWorkspaceProjectStatus(state.project?.status);
    },
    subscribeProjectStatus(listener) {
      projectStatusListeners.add(listener);
      return () => projectStatusListeners.delete(listener);
    },
    get preview() {
      return [...state.previews.values()].at(-1);
    },
    get previews() {
      return [...state.previews.values()];
    },
    get play() {
      return state.play;
    },
    stopPlay: (play) => enqueue(() => stopPlay(play)),
    ...(startPlay
      ? {
          startPlay: (
            input: EngineWorkspaceProjectReference & {
              readonly width?: number;
              readonly height?: number;
              readonly rhiCapture?: boolean;
              readonly signal?: AbortSignal;
            },
          ) =>
            enqueue(async () => {
              abortError(input.signal);
              if (state.disposed || !state.project || input.handle !== state.project.handle)
                throw new EngineWorkspaceError(
                  'engine-workspace-project-stale',
                  'The current project session',
                );
              if (state.play)
                throw new EngineWorkspaceError(
                  'engine-workspace-target-busy',
                  'Stop the current Play before starting another',
                );
              const opened = await startPlay(input);
              try {
                abortError(input.signal);
                if (state.disposed) throw new Error('engine workspace is disposed');
                const play: EngineWorkspacePlay = {
                  ...opened,
                  get phase() {
                    return opened.phase;
                  },
                  get browserGeneration() {
                    return opened.browserGeneration;
                  },
                  get failure() {
                    return opened.failure;
                  },
                  get target() {
                    return { ...opened.target, generation: 1 };
                  },
                };
                state.play = play;
                return play;
              } catch (error) {
                await opened.close?.();
                throw error;
              }
            }),
        }
      : {}),
    async openProject(input) {
      abortError(input.signal);
      if (state.disposed) throw new Error('engine workspace is disposed');
      const admission = ++state.admissionGeneration;
      const generation = ++state.nextProjectGeneration;
      return enqueue(async () => {
        abortError(input.signal);
        if (admission !== state.admissionGeneration)
          throw new Error('engine workspace project open was superseded before admission');
        const assertExpectedProject = () => {
          const expected = input.expectedProject;
          if (expected?.kind === 'empty') {
            if (state.project !== undefined)
              throw new EngineWorkspaceError(
                'engine-workspace-target-mismatch',
                'The workspace to remain empty until project admission',
                'Another page changed the project. Refresh state and choose explicitly.',
              );
          } else if (expected?.kind === 'session') {
            const current = state.project;
            if (
              current?.status.sessionId !== expected.sessionId ||
              current.status.generation !== expected.generation
            )
              throw new EngineWorkspaceError(
                'engine-workspace-target-mismatch',
                'The expected project session owner and generation to remain current',
                'Another page changed the project. Refresh state and choose explicitly.',
              );
            if (
              expected.recovery === 'lost' &&
              (current.status.phase !== 'failed' ||
                record(current.status.failure)?.code !== 'engine-workspace-page-lost')
            )
              throw new EngineWorkspaceError(
                'engine-workspace-target-busy',
                'Recovery requires the identified project session to be lost',
                'The current target is not known to be lost.',
              );
          } else if (expected !== undefined)
            throw new TypeError('Invalid project owner expectation');
        };
        assertExpectedProject();
        assertRetirementAvailable();
        let opened: EngineWorkspaceProjectHandle | undefined;
        const discardOpened = async (cause: unknown, message: string): Promise<never> => {
          if (opened !== undefined) {
            try {
              await Promise.resolve(provider.closeProject(opened));
            } catch (cleanup) {
              throw new AggregateError([cause, cleanup], message);
            }
          }
          throw cause;
        };
        try {
          opened = await provider.openProject({
            root: input.root,
            generation,
            ...(input.signal ? { signal: input.signal } : {}),
          });
          abortError(input.signal);
        } catch (error) {
          // A provider may have already allocated an App/World/renderer before
          // its promise resolves. Never strand that handle when cancellation
          // wins the generation race.
          if (
            opened !== undefined &&
            (input.signal?.aborted || admission !== state.admissionGeneration || state.disposed)
          )
            await discardOpened(error, 'Stale project admission cleanup failed');
          throw error;
        }
        try {
          assertProjectLifecycle(opened.status);
          if (opened.status.generation !== generation)
            throw new TypeError(
              'Engine workspace admission must expose the requested session generation',
            );
        } catch (error) {
          await discardOpened(error, 'Invalid project admission cleanup failed');
        }
        if (admission !== state.admissionGeneration || state.disposed)
          await discardOpened(
            new Error('engine workspace project open became stale'),
            'Stale project admission cleanup failed',
          );
        try {
          await retireProjectResources();
        } catch (cause) {
          await discardOpened(cause, 'Workspace replacement cleanup failed');
        }
        state.projectStatusDisposer?.();
        state.project = opened;
        state.generation = generation;
        const admittedSessionId = opened.status.sessionId;
        const admittedGeneration = opened.status.generation;
        state.projectStatusDisposer = opened.subscribeStatus(() => {
          if (state.project !== opened) return;
          const current = opened.status;
          assertProjectLifecycle(current);
          if (current.sessionId !== admittedSessionId || current.generation !== admittedGeneration)
            throw new TypeError(
              'Project status notification changed its admitted session identity',
            );
          notifyProjectStatus();
        });
        notifyProjectStatus();
        return opened;
      });
    },
    async closeProject(input) {
      if (state.project !== undefined && input.project.id !== state.project.project.id)
        throw new Error('engine workspace close targets a different project');
      if (input.handle !== undefined && state.project?.handle !== input.handle)
        throw new EngineWorkspaceError(
          'engine-workspace-project-stale',
          'the active project handle',
          'Discard the stale project handle and refresh the workspace identity.',
        );
      ++state.generation;
      ++state.admissionGeneration;
      await enqueue(retireAndClearProject);
    },
    async listAssets(input) {
      if (state.disposed) throw new Error('engine workspace is disposed');
      const project = state.project?.project ?? input.project;
      if (state.project !== undefined && state.project.project.id !== input.project.id)
        throw new Error('engine workspace asset request targets a different project');
      const result = await provider.listAssets({
        ...input,
        project,
        handle: state.project?.handle ?? input.handle,
      });
      return [...result];
    },
    async openPreview(input) {
      abortError(input.signal);
      if (state.disposed) throw new Error('engine workspace is disposed');
      if (state.project !== undefined && state.project.project.id !== input.project.id)
        throw new Error('engine workspace preview targets a different project');
      const epoch = state.generation;
      return enqueue(async () => {
        abortError(input.signal);
        if (epoch !== state.generation || state.disposed)
          throw new Error('engine workspace preview open became stale');
        const opened = normalizePreview(
          await provider.openPreview({
            ...input,
            projectHandle: state.project?.handle ?? input.projectHandle,
          }),
        );
        const generation = ++previewGeneration;
        const preview = {
          ...opened,
          get assetBinding() {
            return opened.assetBinding;
          },
          get target() {
            return { ...opened.target, generation };
          },
        };
        if (input.signal?.aborted || epoch !== state.generation || state.disposed) {
          const stale = input.signal?.aborted
            ? input.signal.reason instanceof Error
              ? input.signal.reason
              : new Error('engine workspace preview open was cancelled')
            : new Error('engine workspace preview open became stale');
          try {
            await closeUnadoptedPreview(preview);
          } catch (cleanup) {
            throw new AggregateError([stale, cleanup], 'Stale workspace preview cleanup failed');
          }
          throw stale;
        }
        const replaced = state.previews.get(preview.target.targetId);
        if (replaced) await closePreview(replaced);
        state.previews.set(preview.target.targetId, preview);
        return preview;
      });
    },
    closePreview,
    dispose() {
      if (disposal) return disposal;
      state.disposed = true;
      ++state.generation;
      disposal = (async () => {
        const failures: unknown[] = [];
        try {
          await enqueue(retireAndClearProject);
        } catch (cause) {
          failures.push(cause);
        }
        try {
          await provider.dispose?.();
        } catch (cause) {
          if (!failures.includes(cause)) failures.push(cause);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'Workspace cleanup failed');
      })();
      return disposal;
    },
  };
  return runtime;
}

/**
 * Create a preview backed by a real App/World/AssetRegistry.  This helper is
 * intentionally small: project-specific target presentation and capture are
 * supplied by the headed host, while SceneAsset loading, instantiation and
 * observation camera ownership remain Engine code.
 */
export interface EngineWorkspaceAppTargetOptions {
  readonly resize?: (
    input: Parameters<NonNullable<EngineWorkspacePreview['resize']>>[0],
  ) => Promise<void> | void;
  readonly app: App;
  readonly tools?: EngineWorkspaceTargetTools;
  readonly target: EngineWorkspaceTarget;
  readonly presentation?: EngineWorkspacePresentation;
  readonly capture?: EngineWorkspacePreview['capture'];
  readonly close?: EngineWorkspacePreview['close'];
  readonly applyInput?: (
    input: EngineWorkspaceCameraInput & { readonly world: World; readonly app: App },
  ) => Promise<unknown> | unknown;
}

function resourcePreviewControls(
  owner: EngineWorkspaceResourcePreviewOwner | undefined,
): Pick<EngineWorkspacePreview, 'texture' | 'material' | 'display' | 'lighting'> {
  return {
    ...(owner?.lighting === undefined ? {} : { lighting: owner.lighting }),
    ...(owner?.texture === undefined ? {} : { texture: owner.texture }),
    ...(owner?.material === undefined ? {} : { material: owner.material }),
    ...(owner?.display === undefined ? {} : { display: owner.display }),
  };
}

async function loadWorkspaceScenePreview(
  assets: AssetRegistry,
  world: World,
  guid: EngineWorkspaceAsset['guid'],
  aspect: number,
) {
  (await assets.reconcileCatalog()).unwrap();
  let loaded = await assets.load(guid, 'scene');
  // A producer can finish publishing while the first load is awaiting bytes.
  // Nothing has been instantiated, so retry that superseded read once.
  if (!loaded.ok && loaded.error.code === 'asset-superseded')
    loaded = await assets.load(guid, 'scene');
  if (!loaded.ok) throw loaded.error;
  const handle = loaded.value;
  let scene: SceneAsset;
  let root: EntityHandle;
  let assetBinding: EngineWorkspaceAssetBinding;
  try {
    // load() deliberately retains runtime edits. An explicit reopen adopts a
    // newer saved publication before instantiating that retained identity.
    const adopted = assets.source(handle).unwrap()?.publication;
    const published = assets.catalogEntry(guid)?.publication;
    if (adopted && published && adopted.digest !== published.digest)
      (await assets.reload(handle, { conflict: 'overwrite' })).unwrap();
    assetBinding = captureEngineWorkspaceAssetBinding(assets, handle);
    scene = assets.read(handle).unwrap();
    root = assets.instantiate(handle, world).unwrap();
  } finally {
    // SceneInstance owns its hold after successful instantiation.
    assets.release(handle);
  }
  // A SceneAsset is also a valid standalone preview when it has no authored
  // Camera. Reuse the host fallback-camera owner so the observation API and
  // renderer share the same neutral projection; the temporary entity is
  // released with this preview.
  const fallback = ensureFallbackCamera(world, aspect);
  if (fallback?.ok === false) {
    worldDespawnScene(world, root).unwrap();
    throw fallback.error;
  }
  return { scene, root, assetBinding, camera: fallback?.value };
}

function cloneMaterialDoubleSided(
  asset: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const passes = Array.isArray(asset.passes)
    ? (asset.passes as readonly Record<string, unknown>[])
    : undefined;
  if (!passes || passes.length === 0) return { ...asset };
  const pass0 = passes[0] ?? {};
  const renderState =
    pass0.renderState && typeof pass0.renderState === 'object'
      ? (pass0.renderState as Record<string, unknown>)
      : {};
  return {
    ...asset,
    passes: [{ ...pass0, renderState: { ...renderState, cullMode: 'none' } }, ...passes.slice(1)],
  };
}

/**
 * Upgrade runtime and thin/flat mesh previews when their source material identity is unavailable
 * or the default level camera leaves flat horizontal geometry edge-on invisible.
 */
function firstEntityFromQuery(
  world: World,
  components: NonNullable<Parameters<World['query']>[0]['with']>,
): EntityHandle | undefined {
  const query = world.query({ with: components });
  if (!query.ok) return undefined;
  for (const span of query.value.spans().unwrap()) {
    if (span.length > 0) return span.entities[0] as EntityHandle;
  }
  return undefined;
}

function readValidMeshAabb(
  aabb: MeshAsset['aabb'],
): readonly [number, number, number, number, number, number] | undefined {
  if (
    aabb === undefined ||
    (!Array.isArray(aabb) && !ArrayBuffer.isView(aabb)) ||
    aabb.length < 6
  ) {
    return undefined;
  }
  const vals = Array.from(aabb).slice(0, 6);
  if (!vals.every((v) => typeof v === 'number' && Number.isFinite(v))) return undefined;
  return vals as unknown as readonly [number, number, number, number, number, number];
}

async function createFallbackPreviewMaterial(
  assets: AssetRegistry,
  isThinFlat: boolean,
): Promise<AssetHandle | undefined> {
  const defaultGuid = await findBuiltinDefaultMaterialGuid(assets);
  if (defaultGuid !== undefined) {
    const loaded = await assets.load(defaultGuid, 'material');
    if (loaded.ok) {
      if (isThinFlat) {
        const readDefault = assets.read(loaded.value);
        if (readDefault.ok) {
          const doubleSided = assets.create(
            cloneMaterialDoubleSided(
              readDefault.value as unknown as Record<string, unknown>,
            ) as unknown as Asset,
          );
          if (doubleSided.ok) {
            assets.release(loaded.value);
            return doubleSided.value;
          }
        }
      }
      return loaded.value;
    }
  }
  const baseFallback = Materials.standard({
    baseColor: [0.75, 0.75, 0.75, 1],
    roughness: 0.55,
    metallic: 0.0,
  }) as unknown as Record<string, unknown>;
  const created = assets.create(
    (isThinFlat ? cloneMaterialDoubleSided(baseFallback) : baseFallback) as unknown as Asset,
  );
  return created.ok ? created.value : undefined;
}

function restoreStudioSkyboxFromSkylight(world: World, spawnedEntities: EntityHandle[]): void {
  if (firstEntityFromQuery(world, [SkyboxBackground]) !== undefined) return;
  const skylightEntity = firstEntityFromQuery(world, [Skylight]);
  if (skylightEntity === undefined) return;
  const sl = world.get(skylightEntity, Skylight);
  if (!sl.ok || typeof sl.value.equirect !== 'number' || sl.value.equirect <= 0) return;
  const spawned = world.spawn({
    component: SkyboxBackground,
    data: { equirect: sl.value.equirect },
  });
  if (spawned.ok) spawnedEntities.push(spawned.value);
}

function makeThinRuntimeMeshDoubleSided(
  world: World,
  assets: AssetRegistry,
  meshEntity: EntityHandle,
  currentMaterials: readonly unknown[],
  ownedHandles: AssetHandle[],
): void {
  const firstHandle = currentMaterials[0] as AssetHandle;
  const readMat = assets.read(firstHandle);
  if (!readMat.ok) return;
  const rawMat = readMat.value as unknown as {
    passes?: readonly { renderState?: { cullMode?: string } }[];
  };
  if (rawMat.passes?.[0]?.renderState?.cullMode === 'none') return;
  const cloned = assets.create(
    cloneMaterialDoubleSided(rawMat as unknown as Record<string, unknown>) as unknown as Asset,
  );
  if (!cloned.ok) return;
  ownedHandles.push(cloned.value);
  world
    .set(meshEntity, MeshRenderer, {
      materials: currentMaterials.map(() => cloned.value as AssetHandle<'material'>),
    })
    .unwrap();
}

function isDarkNeutralPreviewClearColor(
  hasNoMaterial: boolean,
  clearColor: ArrayLike<number> | undefined,
): boolean {
  return (
    hasNoMaterial &&
    clearColor !== undefined &&
    Math.abs((clearColor[0] ?? 0) - 0.02) < 1e-3 &&
    Math.abs((clearColor[1] ?? 0) - 0.02) < 1e-3 &&
    Math.abs((clearColor[2] ?? 0) - 0.02) < 1e-3
  );
}

function ensureStudioThreePointLights(world: World, spawnedEntities: EntityHandle[]): void {
  const query = world.query({ with: [DirectionalLight] });
  if (!query.ok) return;
  let count = 0;
  for (const span of query.value.spans().unwrap()) count += span.length;
  if (count !== 1) return;
  const fill = world.spawn({
    component: DirectionalLight,
    data: { direction: [0.6, -0.25, 0.75], intensity: 0.45, color: [1, 1, 1] },
  });
  if (fill.ok) spawnedEntities.push(fill.value);
  const rim = world.spawn({
    component: DirectionalLight,
    data: { direction: [0.35, -0.4, -0.85], intensity: 0.55, color: [1, 1, 1] },
  });
  if (rim.ok) spawnedEntities.push(rim.value);
}

function frameElevatedMeshPreviewCamera(
  world: World,
  meshPos: ArrayLike<number>,
  validAabb: readonly [number, number, number, number, number, number] | undefined,
  extents: readonly [number, number, number],
  hasNoMaterial: boolean,
  elevated: boolean,
): readonly [number, number, number] | undefined {
  const camEntity = firstEntityFromQuery(world, [Camera, Transform]);
  if (camEntity === undefined) return undefined;
  const cam = world.get(camEntity, Camera);
  const camTransform = world.get(camEntity, Transform);
  if (!cam.ok || !camTransform.ok) return undefined;
  const localCenter: [number, number, number] = validAabb
    ? [
        (validAabb[0] + validAabb[3]) / 2,
        (validAabb[1] + validAabb[4]) / 2,
        (validAabb[2] + validAabb[5]) / 2,
      ]
    : [0, 0, 0];
  const worldCenter: [number, number, number] = [
    (meshPos[0] ?? 0) + localCenter[0],
    (meshPos[1] ?? 0) + localCenter[1],
    (meshPos[2] ?? 0) + localCenter[2],
  ];
  const radius = Math.max(1e-3, 0.5 * Math.hypot(extents[0], extents[1], extents[2]));
  const fov = cam.value.fov > 0 ? cam.value.fov : Math.PI / 4;
  const aspect = cam.value.aspect > 0 ? cam.value.aspect : 1;
  const halfAngle = Math.min(fov / 2, Math.atan(Math.tan(fov / 2) * aspect));
  const distance = (radius / Math.max(Math.sin(halfAngle), 0.1)) * 1.15;
  const pitchRad = elevated ? (22.5 * Math.PI) / 180 : 0;
  const cosPitch = Math.cos(pitchRad);
  const framedPos: [number, number, number] = [
    worldCenter[0],
    worldCenter[1] + distance * Math.sin(pitchRad),
    worldCenter[2] + distance * cosPitch,
  ];
  const orientation = quat.fromLookAt(quat.create(), framedPos, worldCenter, [0, 1, 0]);
  world.set(camEntity, Transform, { pos: framedPos, quat: orientation }).unwrap();
  const useStudioClear = isDarkNeutralPreviewClearColor(hasNoMaterial, cam.value.clearColor);
  world
    .set(camEntity, Camera, {
      near: Math.min(cam.value.near, Math.max(0.01, distance * 0.01)),
      far: Math.max(cam.value.far, distance + radius * 3),
      ...(useStudioClear ? { clearColor: new Float32Array([0.12, 0.12, 0.12, 1]) } : {}),
    })
    .unwrap();
  return worldCenter;
}

async function applyRuntimeMeshPreviewMaterial(input: {
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly meshEntity: EntityHandle;
  readonly currentMaterials: readonly unknown[];
  readonly hasNoMaterial: boolean;
  readonly isThinFlat: boolean;
  readonly restoreStudioSkybox: boolean;
  readonly ownedHandles: AssetHandle[];
  readonly spawnedEntities: EntityHandle[];
}): Promise<void> {
  const {
    world,
    assets,
    meshEntity,
    currentMaterials,
    hasNoMaterial,
    isThinFlat,
    restoreStudioSkybox,
    ownedHandles,
    spawnedEntities,
  } = input;
  if (hasNoMaterial) {
    const fallbackHandle = await createFallbackPreviewMaterial(assets, isThinFlat);
    if (fallbackHandle !== undefined) {
      ownedHandles.push(fallbackHandle);
      const slotCount = Math.max(1, currentMaterials.length);
      world
        .set(meshEntity, MeshRenderer, {
          materials: Array.from(
            { length: slotCount },
            () => fallbackHandle as AssetHandle<'material'>,
          ),
        })
        .unwrap();
    }
    if (restoreStudioSkybox) {
      restoreStudioSkyboxFromSkylight(world, spawnedEntities);
    } else {
      const skylightEntity = firstEntityFromQuery(world, [Skylight]);
      if (skylightEntity !== undefined) {
        world.set(skylightEntity, Skylight, {
          equirect: 0 as AssetHandle<'equirect'>,
          color: [1, 1, 1],
          intensity: 0.35,
        });
      }
    }
    return;
  }
  if (isThinFlat) {
    makeThinRuntimeMeshDoubleSided(world, assets, meshEntity, currentMaterials, ownedHandles);
  }
}

async function enhanceMeshPreviewPresentation(input: {
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly asset: EngineWorkspaceAsset;
}): Promise<{
  readonly pivot?: readonly [number, number, number];
  readonly close: () => void;
}> {
  const { world, assets, asset } = input;
  const ownedHandles: AssetHandle[] = [];
  const spawnedEntities: EntityHandle[] = [];
  const close = () => {
    for (const entity of spawnedEntities) world.despawn(entity);
    spawnedEntities.length = 0;
    for (let i = ownedHandles.length - 1; i >= 0; i--) {
      const handle = ownedHandles[i];
      if (handle !== undefined) assets.release(handle);
    }
    ownedHandles.length = 0;
  };
  const meshEntity = firstEntityFromQuery(world, [MeshFilter, MeshRenderer, Transform]);
  if (meshEntity === undefined) return { close };
  const meshFilter = world.get(meshEntity, MeshFilter);
  const meshRenderer = world.get(meshEntity, MeshRenderer);
  const meshTransform = world.get(meshEntity, Transform);
  if (!meshFilter.ok || !meshRenderer.ok || !meshTransform.ok) return { close };
  const meshRead = assets.read(meshFilter.value.assetHandle as AssetHandle);
  if (!meshRead.ok || (meshRead.value as { kind?: unknown }).kind !== 'mesh') return { close };
  const validAabb = readValidMeshAabb((meshRead.value as MeshAsset).aabb);
  const extX = validAabb ? Math.abs(validAabb[3] - validAabb[0]) : 0;
  const extY = validAabb ? Math.abs(validAabb[4] - validAabb[1]) : 0;
  const extZ = validAabb ? Math.abs(validAabb[5] - validAabb[2]) : 0;
  const horizMax = Math.max(extX, extZ);
  const isThinFlat = horizMax > 1e-6 && extY < 0.05 * horizMax;
  const isRuntime = isRuntimeAssetGuid(asset.guid);
  const currentMaterials = Array.from(meshRenderer.value.materials ?? []);
  const hasNoMaterial =
    currentMaterials.length === 0 || currentMaterials.every((h) => Number(h) === 0);

  if (hasNoMaterial || isThinFlat) {
    await applyRuntimeMeshPreviewMaterial({
      world,
      assets,
      meshEntity,
      currentMaterials,
      hasNoMaterial,
      isThinFlat,
      restoreStudioSkybox: isRuntime || isThinFlat,
      ownedHandles,
      spawnedEntities,
    });
  }
  ensureStudioThreePointLights(world, spawnedEntities);
  const pivot = frameElevatedMeshPreviewCamera(
    world,
    meshTransform.value.pos,
    validAabb,
    [extX, extY, extZ],
    hasNoMaterial,
    isRuntime || isThinFlat,
  );
  return pivot === undefined ? { close } : { pivot, close };
}

export async function createEngineWorkspaceAppPreview(
  input: EngineWorkspaceAppTargetOptions & {
    readonly assets: AssetRegistry;
    readonly asset: EngineWorkspaceAsset;
    readonly project?: EngineWorkspaceProject;
    readonly openScenePreview?: OpenWorkspaceScenePreview;
    readonly openResourcePreview?: (input: {
      readonly app: App;
      readonly assets: AssetRegistry;
      readonly asset: EngineWorkspaceAsset;
      readonly project?: EngineWorkspaceProject;
      readonly target: EngineWorkspaceTarget;
    }) => Promise<EngineWorkspaceResourcePreviewOwner> | EngineWorkspaceResourcePreviewOwner;
  },
): Promise<EngineWorkspacePreview> {
  assertTarget(input.target);
  if (!input.app.observation)
    throw new Error('Engine App observation is required for a workspace preview');
  let loadedScene: SceneAsset | undefined;
  let sceneRoot: EntityHandle | undefined;
  let fallbackCamera: EntityHandle | undefined;
  let resourceOwner: EngineWorkspaceResourcePreviewOwner | undefined;
  let assetBinding: EngineWorkspaceAssetBinding | undefined;
  if (input.asset.kind === 'scene') {
    const scene = await loadWorkspaceScenePreview(
      input.assets,
      input.app.world,
      input.asset.guid,
      input.target.width / Math.max(1, input.target.height),
    );
    loadedScene = scene.scene;
    sceneRoot = scene.root;
    fallbackCamera = scene.camera;
    assetBinding = scene.assetBinding;
    if (input.openScenePreview) {
      try {
        resourceOwner = input.openScenePreview({
          app: input.app,
          assets: input.assets,
          asset: input.asset,
          ...(fallbackCamera === undefined ? {} : { fallbackCamera }),
          sceneRoot: () => {
            if (sceneRoot === undefined) throw new Error('Scene preview has retired');
            return sceneRoot;
          },
        });
      } catch (error) {
        worldDespawnScene(input.app.world, sceneRoot).unwrap();
        if (fallbackCamera !== undefined) input.app.world.despawn(fallbackCamera).unwrap();
        throw error;
      }
    }
  } else {
    if (input.openResourcePreview === undefined)
      throw new Error(
        `Engine App workspace preview does not support asset kind ${input.asset.kind}; provide the Engine type-preview capability on the project session`,
      );
    resourceOwner = await input.openResourcePreview({
      app: input.app,
      assets: input.assets,
      asset: input.asset,
      ...(input.project === undefined ? {} : { project: input.project }),
      target: input.target,
    });
    if (resourceOwner === null || typeof resourceOwner !== 'object')
      throw new TypeError('Engine workspace type-preview owner must return a resource owner');
    assetBinding = resourceOwner.assetBinding;
    if (input.asset.kind === 'mesh') {
      const enhanced = await enhanceMeshPreviewPresentation({
        world: input.app.world,
        assets: input.assets,
        asset: input.asset,
      });
      syncWorkspacePreviewBaseMaterials(resourceOwner.display);
      const baseOwner = resourceOwner;
      resourceOwner = {
        ...baseOwner,
        ...(enhanced.pivot === undefined ? {} : { initialCameraPivot: enhanced.pivot }),
        refreshContent() {
          const refreshed = refreshWorkspacePreviewDisplay(baseOwner.display);
          if (refreshed !== undefined) assetBinding = refreshed;
          baseOwner.refreshContent?.();
        },
        async close() {
          try {
            enhanced.close();
          } finally {
            await baseOwner.close?.();
          }
        },
      };
    }
  }
  const authoring = createWorkspaceAssetAuthoring({
    assets: input.assets,
    world: input.app.world,
    ...(sceneRoot === undefined
      ? {}
      : {
          scene: {
            guid: input.asset.guid,
            sourceKey:
              input.asset.sourceKey ?? input.assets.catalogEntry(input.asset.guid)?.sourceKey ?? '',
            get root() {
              if (sceneRoot === undefined) throw new Error('Author scene preview has retired');
              return sceneRoot;
            },
            get asset() {
              return loadedScene;
            },
          },
        }),
  });
  const target = createEngineWorkspaceAppTarget({
    ...input,
    ...(resourceOwner?.initialCameraPivot === undefined
      ? {}
      : { initialCameraPivot: resourceOwner.initialCameraPivot }),
    onViewportOutputChange: (mode) =>
      notifyWorkspacePreviewViewportOutput(resourceOwner?.display, mode),
    async close(value) {
      authoring.close();
      await runCleanupSteps([
        () => {
          if (sceneRoot !== undefined) {
            worldDespawnScene(input.app.world, sceneRoot).unwrap();
            sceneRoot = undefined;
          }
        },
        () => {
          if (fallbackCamera !== undefined) {
            input.app.world.despawn(fallbackCamera).unwrap();
            fallbackCamera = undefined;
          }
        },
        async () => {
          await resourceOwner?.close?.();
          resourceOwner = undefined;
        },
        async () => {
          await input.close?.(value);
        },
      ]);
    },
  });
  const targetTools = target.tools;
  return {
    ...target,
    writeAssetField: authoring.write,
    ...(targetTools === undefined
      ? {}
      : {
          tools: {
            ...targetTools,
            async inspect(request) {
              const result = await targetTools.inspect(request);
              const ref =
                sceneRoot === undefined
                  ? undefined
                  : worldSceneEntityAddressOf(input.app.world, sceneRoot, result.entity);
              const address =
                ref && (typeof ref.address === 'string' ? [ref.address] : ref.address);
              const mount = address?.[0];
              const fieldPaths =
                mount === undefined || !address || address.length < 2
                  ? undefined
                  : loadedScene?.entities[mount]?.instance?.overrides?.flatMap((override, index) =>
                      JSON.stringify(override.target) !== JSON.stringify(address.slice(1))
                        ? []
                        : Object.entries(override.components).flatMap(([component, fields]) =>
                            Object.keys(fields ?? {}).map((field) => ({
                              component,
                              field,
                              path: [
                                'entities',
                                mount,
                                'instance',
                                'overrides',
                                String(index),
                                'components',
                                component,
                                field,
                              ],
                            })),
                          ),
                    );
              return ref && input.asset.path
                ? {
                    ...result,
                    source: {
                      guid: input.asset.guid,
                      sourcePath: input.asset.path,
                      sourceKey: ref.sceneSourceKey,
                      address: ref.address,
                      ...(fieldPaths?.length ? { fieldPaths } : {}),
                    },
                  }
                : result;
            },
          },
        }),
    prepareAssetContent: authoring.prepare,
    async commitAssetContent(preparation, fields) {
      if (!isScriptablePackAssetKind(input.asset.kind))
        throw new TypeError('Unsupported author asset kind');
      let nextRoot: EntityHandle | undefined;
      let nextScene: SceneAsset | undefined;
      let nextBinding: EngineWorkspaceAssetBinding | undefined;
      authoring.commit(preparation, fields, (handles) => {
        const handle = handles.get(input.asset.guid.toLowerCase());
        if (handle === undefined)
          throw new Error('Generated Pack no longer contains this preview output');
        nextBinding = captureEngineWorkspaceAssetBinding(input.assets, handle);
        if (input.asset.kind === 'scene') {
          nextScene = input.assets.read(handle as AssetHandle<'scene'>).unwrap();
          // Existing scene spawning owns validation and failed-spawn cleanup.
          // Reject the candidate before publishing any sibling asset replacement.
          nextRoot = input.assets
            .instantiate(handle as AssetHandle<'scene'>, input.app.world)
            .unwrap();
        }
      });
      if (nextRoot !== undefined) {
        if (sceneRoot !== undefined) worldDespawnScene(input.app.world, sceneRoot).unwrap();
        sceneRoot = nextRoot;
        loadedScene = nextScene;
        if (fallbackCamera !== undefined) {
          querySpans: for (const querySpan of input.app.world
            .query({ with: [Camera] })
            .unwrap()
            .spans()
            .unwrap()) {
            const queryEntities = querySpan.entities;
            for (let queryIndex = 0; queryIndex < querySpan.length; queryIndex++) {
              const queriedEntity = queryEntities[queryIndex] as EntityHandle;

              if (queriedEntity === fallbackCamera) continue;
              input.app.world.despawn(fallbackCamera).unwrap();
              fallbackCamera = undefined;
              break querySpans;
            }
          }
        }
        fallbackCamera ??= ensureFallbackCamera(
          input.app.world,
          input.target.width / Math.max(1, input.target.height),
        )?.unwrap();
      }
      assetBinding = nextBinding;
      resourceOwner?.refreshContent?.();
    },
    get target() {
      return target.target;
    },
    asset: input.asset,
    ...resourcePreviewControls(resourceOwner),
    get assetBinding() {
      return assetBinding;
    },
    refreshContent() {
      resourceOwner?.refreshContent?.();
    },
    get scene() {
      return loadedScene;
    },
    handle: {
      app: input.app,
      world: input.app.world,
      get sceneRoot() {
        return sceneRoot;
      },
    },
  };
}

/** Camera transactions and tool access for an existing App; never instantiates a second scene. */
export function createEngineWorkspaceAppTarget(
  input: EngineWorkspaceAppTargetOptions & {
    readonly initialCameraPivot?: readonly [number, number, number];
    readonly onViewportOutputChange?: (mode: string) => void;
  },
): EngineWorkspacePreview {
  assertTarget(input.target);
  if (!input.app.observation)
    throw new Error('Engine App observation is required for a workspace target');
  let version = 0;
  let currentTarget = input.target;
  let active:
    | {
        readonly interactionId: string;
        readonly clientId: string;
        readonly connectionId?: string;
        readonly baseVersion: number;
        readonly camera: unknown;
      }
    | undefined;
  const committedOperations = new Map<
    string,
    { readonly fingerprint: string; readonly result: unknown }
  >();
  const observation = input.app.observation;
  let closed = false;
  const defaultInput =
    input.applyInput === undefined
      ? createDefaultWorkspaceCameraInputController(
          observation,
          () => !closed && active !== undefined,
          input.app.world,
          `workspace-camera:${input.target.targetId}`,
        )
      : undefined;
  if (input.initialCameraPivot !== undefined) defaultInput?.setPivot(input.initialCameraPivot);
  let cleanupPromise: Promise<void> | undefined;
  const assertOpen = (): void => {
    if (closed)
      throw wsErr('engine-workspace-preview-required', 'Engine workspace preview is closed');
  };
  const assertIdle = (message: string): void => {
    if (active !== undefined) throw wsErr('engine-workspace-target-busy', message);
  };
  const guardMethod = <T extends object, K extends keyof T>(target: T, key: K): NonNullable<T[K]> =>
    ((...args: unknown[]) => {
      assertOpen();
      return (target[key] as (...a: unknown[]) => unknown)(...args);
    }) as NonNullable<T[K]>;
  const assertTargetInput = (value: { readonly targetId?: unknown }): void => {
    assertOpen();
    if (value.targetId !== input.target.targetId)
      throw new Error(
        `Engine workspace target mismatch: expected ${input.target.targetId}, received ${String(value.targetId)}`,
      );
  };
  const clientId = (value: EngineWorkspaceCameraInput): string => {
    if (typeof value.clientId !== 'string' || value.clientId.trim() === '')
      throw new TypeError('Engine workspace camera interaction requires clientId');
    return value.clientId;
  };
  const ownsInteraction = (value: EngineWorkspaceCameraInput): boolean =>
    active?.connectionId === undefined
      ? value.connectionId === undefined && active?.clientId === value.clientId
      : active.connectionId === value.connectionId;
  const requireOwnedInteraction = (value: EngineWorkspaceCameraInput) => {
    const interaction = active;
    if (interaction === undefined || interaction.interactionId !== value.interactionId)
      throw wsErr(
        'engine-workspace-camera-interaction-missing',
        'Engine workspace camera interaction is missing',
      );
    if (!ownsInteraction(value))
      throw wsErr(
        'engine-workspace-unauthorized',
        'Engine workspace camera interaction owner mismatch',
      );
    return interaction;
  };
  const cameraState = (): unknown => ({
    ...record(observation.camera.get()),
    ...(defaultInput ? { pivot: defaultInput.pivot ?? null } : {}),
  });
  const setCamera = (value: unknown): void => {
    observation.camera.set(value);
    const patch = record(value);
    if (patch && 'pivot' in patch) defaultInput?.setPivot(patch.pivot);
  };
  const camera = (): EngineWorkspaceCameraResult => {
    assertOpen();
    return {
      camera: cameraState(),
      version,
      committed: active === undefined,
      interaction: active
        ? {
            interactionId: active.interactionId,
            clientId: active.clientId,
            baseVersion: active.baseVersion,
          }
        : null,
    };
  };
  const close = async (value: { readonly targetId?: string } = {}): Promise<void> => {
    if (value.targetId !== undefined && value.targetId !== input.target.targetId)
      throw new Error(
        `Engine workspace target mismatch: expected ${input.target.targetId}, received ${value.targetId}`,
      );
    if (cleanupPromise !== undefined) return cleanupPromise;
    closed = true;
    active = undefined;
    cleanupPromise = runCleanupSteps([
      () => defaultInput?.dispose(),
      () => observation.release?.(),
      async () => {
        await Promise.resolve(input.close?.({ targetId: input.target.targetId }));
      },
    ]).catch((error) => {
      cleanupPromise = undefined;
      throw error;
    });
    return cleanupPromise;
  };
  const { resize, tools } = input;
  const control = tools?.control;
  const preview: EngineWorkspacePreview = {
    get target() {
      return currentTarget;
    },
    ...(resize
      ? {
          async resize(value: Parameters<NonNullable<EngineWorkspacePreview['resize']>>[0]) {
            assertTargetInput(value);
            value.signal?.throwIfAborted();
            if (
              ![value.width, value.height].every((size) => Number.isSafeInteger(size) && size > 0)
            )
              throw new TypeError('Workspace resize requires positive integer output pixels');
            assertIdle('Finish the camera interaction before resizing');
            await resize(value);
            assertOpen();
            currentTarget = { ...currentTarget, width: value.width, height: value.height };
            return currentTarget;
          },
        }
      : {}),
    ...(control
      ? {
          setControl(value: EngineWorkspaceCameraInput & { mode: 'player' | 'observer' }) {
            assertTargetInput(value);
            assertIdle('Finish the camera interaction before changing control');
            defaultInput?.reset();
            const result = control.set(value);
            version += 1;
            return result;
          },
        }
      : {}),
    ...(tools === undefined
      ? {}
      : {
          tools: {
            ...(tools.assistance ? { assistance: guardMethod(tools, 'assistance') } : {}),
            ...(tools.pick ? { pick: guardMethod(tools, 'pick') } : {}),
            ...(tools.highlight ? { highlight: guardMethod(tools, 'highlight') } : {}),
            ...(tools.viewportOutput
              ? {
                  viewportOutput: {
                    get: guardMethod(tools.viewportOutput, 'get'),
                    set(
                      value: Parameters<
                        NonNullable<EngineWorkspaceTargetTools['viewportOutput']>['set']
                      >[0],
                    ) {
                      assertOpen();
                      const result = tools.viewportOutput?.set(value);
                      if (result === undefined) {
                        throw new EngineWorkspaceError(
                          'engine-workspace-capability-unavailable',
                          'Viewport output visualization tools',
                        );
                      }
                      if (result instanceof Promise) {
                        return result.then((inspection) => {
                          input.onViewportOutputChange?.(inspection.effectiveMode);
                          return inspection;
                        });
                      }
                      input.onViewportOutputChange?.(result.effectiveMode);
                      return result;
                    },
                  },
                }
              : {}),
            tree: guardMethod(tools, 'tree'),
            inspect: guardMethod(tools, 'inspect'),
            async focus(value) {
              assertOpen();
              assertIdle('The camera interaction must finish before focus');
              const result = await tools.focus(value);
              assertOpen();
              defaultInput?.setPivot(record(result)?.pivot);
              version += 1;
              return result;
            },
          },
        }),
    ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
    handle: { app: input.app, world: input.app.world },
    ...(input.capture === undefined
      ? {}
      : {
          capture: async (value: {
            readonly targetId: string;
            readonly signal?: AbortSignal;
            readonly width?: number;
            readonly height?: number;
          }) => {
            assertTargetInput(value);
            assertIdle('Engine workspace preview capture is busy');
            return input.capture?.(value);
          },
        }),
    close,
    getCamera(value) {
      assertTargetInput(value);
      return camera();
    },
    async beginCameraInteraction(value) {
      assertTargetInput(value);
      abortError(value.signal);
      if (tools?.control?.mode() === 'player')
        throw wsErr(
          'engine-workspace-control-required',
          'Eject before controlling the game camera',
        );
      const id = clientId(value);
      assertIdle('Engine workspace camera interaction is busy');
      if (value.baseVersion !== undefined && value.baseVersion !== version)
        throw wsErr('engine-workspace-camera-conflict', 'Engine workspace camera version conflict');
      const interactionId = value.interactionId;
      if (typeof interactionId !== 'string' || interactionId.trim() === '')
        throw new TypeError('Engine workspace camera interaction requires interactionId');
      active = {
        interactionId,
        baseVersion: version,
        camera: cameraState(),
        clientId: id,
        ...(value.connectionId === undefined ? {} : { connectionId: value.connectionId }),
      };
      return { ...camera(), interactionId };
    },
    async updateCameraDraft(value) {
      assertTargetInput(value);
      abortError(value.signal);
      clientId(value);
      requireOwnedInteraction(value);
      if (value.camera !== undefined) setCamera(value.camera);
      else if (value.input !== undefined) {
        const applyInput = input.applyInput ?? defaultInput?.apply;
        if (applyInput === undefined)
          throw new Error('Engine workspace preview does not provide camera input');
        await applyInput({ ...value, world: input.app.world, app: input.app });
      }
      return camera();
    },
    async commitCamera(value) {
      assertTargetInput(value);
      abortError(value.signal);
      const id = clientId(value);
      if (typeof value.operationId !== 'string' || value.operationId.trim() === '')
        throw new TypeError('Engine workspace camera commit requires operationId');
      const expectedVersion = value.expectedVersion;
      if (
        typeof expectedVersion !== 'number' ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0
      )
        throw new TypeError('Engine workspace camera commit requires expectedVersion');
      const operationKey = JSON.stringify([
        value.connectionId ?? null,
        id,
        input.target.targetId,
        value.operationId,
      ]);
      const fingerprint = JSON.stringify({
        targetId: input.target.targetId,
        interactionId: value.interactionId,
        expectedVersion,
        camera: value.camera,
      });
      const previous = committedOperations.get(operationKey);
      if (previous !== undefined) {
        if (previous.fingerprint !== fingerprint)
          throw wsErr(
            'engine-workspace-operation-conflict',
            'Engine workspace camera operation payload conflict',
          );
        return structuredClone(previous.result);
      }
      requireOwnedInteraction(value);
      if (expectedVersion !== version)
        throw wsErr('engine-workspace-camera-conflict', 'Engine workspace camera version conflict');
      if (value.camera !== undefined) setCamera(value.camera);
      version += 1;
      defaultInput?.reset();
      active = undefined;
      const result = { ...camera(), operationId: value.operationId, committed: true };
      committedOperations.set(operationKey, { fingerprint, result: structuredClone(result) });
      return result;
    },
    async abortCameraInteraction(value) {
      assertTargetInput(value);
      clientId(value);
      const interaction = active;
      if (interaction === undefined || interaction.interactionId !== value.interactionId)
        return camera();
      requireOwnedInteraction(value);
      setCamera(interaction.camera);
      defaultInput?.reset();
      active = undefined;
      return camera();
    },
    async revokeConnection(value) {
      assertTargetInput(value);
      const interaction = active;
      if (interaction?.connectionId === value.connectionId)
        await preview.abortCameraInteraction?.({
          targetId: input.target.targetId,
          interactionId: interaction.interactionId,
          clientId: interaction.clientId,
          connectionId: value.connectionId,
          reason: 'client-disconnected',
        });
      tools?.revokeConnection?.(value.connectionId);
      tools?.control?.revoke(value.connectionId);
      return camera();
    },
  };
  return preview;
}

async function inspectRuntimeWorkspaceAsset(
  assets: AssetRegistry,
  guid: string,
  runtimeRef: NonNullable<ReturnType<typeof parseRuntimeAssetGuid>>,
  signal?: AbortSignal,
): Promise<unknown> {
  const handle = runtimeRef.handle as AssetHandle;
  if (!assets.validate(handle, runtimeRef.kind).ok)
    throw new EngineWorkspaceError(
      'asset-not-found',
      'The runtime asset handle in the active World',
    );
  const payload = assets.read(handle).unwrap() as {
    readonly name?: unknown;
    readonly kind?: string;
  };
  const kind = payload?.kind ?? runtimeRef.kind;
  const loadedParents: AssetHandle<'material'>[] = [];
  try {
    const materialDomain =
      kind === 'material'
        ? await inspectWorkspaceMaterialDomain(
            assets,
            handle as AssetHandle<'material'>,
            loadedParents,
            signal,
          )
        : undefined;
    const name =
      typeof payload?.name === 'string' && payload.name.trim() !== ''
        ? payload.name
        : `Runtime ${kind} #${runtimeRef.handle}`;
    return {
      guid,
      asset: { guid, kind, name, previewable: true },
      readOnly: true,
      runtimeHandle: runtimeRef.handle,
      ...captureEngineWorkspaceAssetBinding(
        assets,
        handle,
        materialDomain === undefined ? undefined : { materialDomain },
      ),
    };
  } finally {
    for (let i = loadedParents.length - 1; i >= 0; i -= 1) {
      const parentHandle = loadedParents[i];
      if (parentHandle !== undefined) assets.release(parentHandle);
    }
  }
}

type InspectableWorkspaceLoadableKind =
  | 'mesh'
  | 'material'
  | 'texture'
  | 'equirect'
  | 'texture-generator'
  | 'gpu-texture';

const INSPECTABLE_WORKSPACE_LOADABLE_KINDS: ReadonlySet<string> =
  new Set<InspectableWorkspaceLoadableKind>([
    'mesh',
    'material',
    'texture',
    'equirect',
    'texture-generator',
    'gpu-texture',
  ]);

function isInspectableWorkspaceLoadableKind(
  kind: string,
): kind is InspectableWorkspaceLoadableKind {
  return INSPECTABLE_WORKSPACE_LOADABLE_KINDS.has(kind);
}

/** Bounded inspection facts from the current Registry payload, without transporting buffers. */
export async function inspectEngineWorkspaceAsset(
  assets: AssetRegistry,
  guid: string,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const runtimeRef = parseRuntimeAssetGuid(guid);
  if (runtimeRef) return inspectRuntimeWorkspaceAsset(assets, guid, runtimeRef, signal);
  const entries =
    assets.catalogSnapshot() === undefined ? undefined : (await assets.enumerateCatalog()).unwrap();
  signal?.throwIfAborted();
  const entry = entries?.find((entry) => String(entry.guid) === guid);
  if (entries && !entry)
    throw new EngineWorkspaceError('asset-not-found', 'The GUID in the current project catalog');
  const identity =
    entry === undefined ? undefined : workspaceCatalogInspectionIdentity(guid, entry);
  // Neutral catalog kinds remain inspectable even without a runtime loader.
  const kind = entry?.kind ?? 'mesh';
  if (kind === 'cloud-material' || kind === 'cloud-material-instance')
    return { ...identity, ...(await inspectWorkspaceCloudMaterial(assets, guid, kind, signal)) };
  if (!isInspectableWorkspaceLoadableKind(kind)) return identity;
  const handle = (await assets.load(guid, kind, signal === undefined ? {} : { signal })).unwrap();
  const loadedParents: AssetHandle<'material'>[] = [];
  try {
    signal?.throwIfAborted();
    const materialDomain =
      kind === 'material'
        ? await inspectWorkspaceMaterialDomain(
            assets,
            handle as AssetHandle<'material'>,
            loadedParents,
            signal,
          )
        : undefined;
    return {
      ...(identity ?? { guid, asset: { guid, kind } }),
      ...captureEngineWorkspaceAssetBinding(
        assets,
        handle,
        materialDomain === undefined ? undefined : { materialDomain },
      ),
    };
  } finally {
    for (let i = loadedParents.length - 1; i >= 0; i -= 1) {
      const parentHandle = loadedParents[i];
      if (parentHandle !== undefined) {
        assets.release(parentHandle);
      }
    }
    assets.release(handle);
  }
}

function workspaceCatalogInspectionIdentity(guid: string, entry: CatalogEntry) {
  const publication = entry.publication;
  return {
    guid,
    asset: projectEngineWorkspaceAssets([entry])[0],
    source: {
      path: entry.sourcePath,
      ...(publication === undefined ? {} : { publication: structuredClone(publication) }),
    },
    ...(publication === undefined ? {} : { publication: structuredClone(publication) }),
  };
}

async function inspectWorkspaceMaterialDomain(
  assets: AssetRegistry,
  handle: AssetHandle<'material'>,
  loadedParents: AssetHandle<'material'>[],
  signal?: AbortSignal,
): Promise<MaterialDomain | undefined> {
  let current: unknown = assets.read(handle).unwrap();
  for (let depth = 0; depth < 16 && current && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, unknown>;
    if (typeof record.domain === 'string') return record.domain as MaterialDomain;
    if (record.lightFunction !== undefined) return 'light-function';
    const cooked = record.cooked as { resolved?: { domain?: unknown } } | undefined;
    if (typeof cooked?.resolved?.domain === 'string')
      return cooked.resolved.domain as MaterialDomain;
    const parent = record.parent;
    if (parent === undefined) return 'surface';
    if (typeof parent === 'number') {
      const next = assets.read(parent as AssetHandle<'material'>);
      if (!next.ok) return undefined;
      current = next.value;
    } else if (typeof parent === 'string') {
      const next = await assets.load(parent, 'material', signal === undefined ? {} : { signal });
      if (!next.ok) return undefined;
      loadedParents.push(next.value);
      current = assets.read(next.value).unwrap();
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** Runtime content and its adopted provenance come from the same asset owner. */
export function captureEngineWorkspaceAssetBinding(
  assets: AssetRegistry,
  handle: AssetHandle,
  options?: { readonly materialDomain?: MaterialDomain },
): EngineWorkspaceAssetBinding {
  const payload = assets.read(handle as AssetHandle<Asset['kind']>).unwrap();
  const source = assets.source(handle).unwrap();
  const materialDomain =
    options?.materialDomain ??
    (payload.kind === 'material'
      ? resolveMaterialDomainFromPayload(payload, (parent) => {
          if (typeof parent === 'number') {
            const read = assets.read(parent as AssetHandle<'material'>);
            return read.ok ? read.value : undefined;
          }
          return undefined;
        })
      : undefined);
  const meta = workspaceAssetFacts(
    payload,
    materialDomain === undefined ? undefined : { materialDomain },
  );
  return {
    ...(source?.publication === undefined
      ? {}
      : { publication: structuredClone(source.publication) }),
    ...(meta === undefined ? {} : { meta }),
  };
}

/** Convert Engine catalog entries into the consumer-neutral asset projection. */
export function projectEngineWorkspaceAssets(
  entries: readonly CatalogEntry[],
): EngineWorkspaceAsset[] {
  return entries.map((entry) => {
    const kind = workspaceAssetKind(String(entry.kind));
    return {
      guid: String(entry.guid),
      kind,
      ...(entry.name === undefined ? {} : { name: String(entry.name) }),
      ...(entry.sourceKey === undefined ? {} : { sourceKey: String(entry.sourceKey) }),
      ...(entry.packageId === undefined ? {} : { packageId: String(entry.packageId) }),
      ...(entry.lifecycle === undefined ? {} : { lifecycle: entry.lifecycle }),
      path: String(entry.sourcePath),
      previewable: (ENGINE_WORKSPACE_PREVIEWABLE_KINDS as readonly string[]).includes(kind),
    };
  });
}

function copyFailureFields(
  record: Record<string, unknown>,
  seen: Set<object>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['name', 'message', 'code', 'expected', 'hint'] as const) {
    if (typeof record[key] === 'string') out[key] = record[key];
  }
  for (const key of ['detail', 'cause', 'rootCause'] as const) {
    const cloned =
      record[key] === undefined ? undefined : serializeFailureValue(record[key], seen, depth + 1);
    if (cloned !== undefined) out[key] = cloned;
  }
  for (const [key, entry] of Object.entries(record)) {
    if (key in out || entry === undefined) continue;
    const cloned = serializeFailureValue(entry, seen, depth + 1);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function serializeFailureValue(value: unknown, seen: Set<object>, depth: number): unknown {
  if (depth > 8) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => serializeFailureValue(item, seen, depth + 1));
  }
  const proto = Object.getPrototypeOf(value);
  if (!(value instanceof Error) && proto !== Object.prototype && proto !== null) return undefined;
  return copyFailureFields(value as Record<string, unknown>, seen, depth);
}

function workspaceFailureDetail(
  value: unknown,
): Pick<EngineWorkspaceProjectFailure, 'detail' | 'detailOmitted'> | Record<string, never> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return {
      detailOmitted: {
        reason: 'not-a-record',
        summary: 'The original failure detail remains available from its owning project session.',
      },
    };
  const serialized = serializeFailureValue(value, new Set(), 0);
  if (serialized === null || typeof serialized !== 'object' || Array.isArray(serialized)) {
    return {
      detailOmitted: {
        reason: 'non-json-value',
        summary:
          'The original failure detail could not be serialized and remains available from its owning project session.',
      },
    };
  }
  return { detail: serialized as Record<string, unknown> };
}

export function workspaceFailureSnapshot(value: unknown): EngineWorkspaceProjectFailure {
  if (value && typeof value === 'object') {
    const details = value as Record<string, unknown>;
    const fallback = value instanceof Error ? value.message : undefined;
    const rawCause = details.cause ?? details.rootCause;
    const cause =
      rawCause === undefined ? undefined : serializeFailureValue(rawCause, new Set(), 0);
    return {
      code: typeof details.code === 'string' ? details.code : 'engine-workspace-project-failed',
      expected:
        typeof details.expected === 'string'
          ? details.expected
          : (fallback ?? 'Project startup to succeed'),
      hint: typeof details.hint === 'string' ? details.hint : (fallback ?? String(value)),
      ...(cause === undefined ? {} : { cause }),
      ...workspaceFailureDetail(details.detail),
    };
  }
  return {
    code: 'engine-workspace-project-failed',
    expected: 'Project startup to succeed',
    hint: String(value),
  };
}

export function snapshotEngineWorkspaceProjectStatus(
  lifecycle: EngineWorkspaceProjectLifecycle | undefined,
): EngineWorkspaceProjectStatus | undefined {
  if (lifecycle === undefined) return undefined;
  const prep = lifecycle.preparation;
  const base = {
    ...(prep === undefined
      ? {}
      : {
          preparation: {
            generation: prep.generation,
            stage: prep.stage,
            ...(prep.operation === undefined ? {} : { operation: prep.operation }),
            startedAt: prep.startedAt,
            updatedAt: prep.updatedAt,
            activeCount: prep.activeCount,
            active: prep.active.map(({ source, phase, startedAt, progress }) => ({
              source,
              phase,
              startedAt,
              ...(progress === undefined ? {} : { progress: { ...progress } }),
            })),
            recent: prep.recent.map(({ source, cacheHit }) => ({ source, cacheHit })),
            ...(prep.error === undefined ? {} : { error: { ...prep.error } }),
          },
        }),
    sessionId: lifecycle.sessionId,
    generation: lifecycle.generation,
  };
  const targetIdentity = ({ surface: _surface, ...identity }: EngineWorkspaceTarget) => identity;
  switch (lifecycle.phase) {
    case 'preparing':
      return { phase: 'preparing', ...base };
    case 'starting':
      return {
        phase: 'starting',
        ...base,
        document: { ...lifecycle.document },
        ...(lifecycle.target === undefined ? {} : { target: targetIdentity(lifecycle.target) }),
        browserGeneration: lifecycle.browserGeneration,
      };
    case 'running':
      return {
        phase: 'running',
        ...base,
        document: { ...lifecycle.document },
        target: targetIdentity(lifecycle.target),
        browserGeneration: lifecycle.browserGeneration,
      };
    case 'failed':
      return {
        phase: 'failed',
        ...base,
        ...(lifecycle.document === undefined ? {} : { document: { ...lifecycle.document } }),
        ...(lifecycle.target === undefined ? {} : { target: targetIdentity(lifecycle.target) }),
        failure: workspaceFailureSnapshot(lifecycle.failure),
        ...(lifecycle.browserGeneration === undefined
          ? {}
          : { browserGeneration: lifecycle.browserGeneration }),
      };
  }
}
