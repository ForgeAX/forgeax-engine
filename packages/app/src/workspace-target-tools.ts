import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Disabled, type EntityHandle, type World } from '@forgeax/engine-ecs';
import type { CanvasInputBoundary } from '@forgeax/engine-input';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import type {
  RenderInspection,
  ViewportOutputInspection,
  ViewportOutputMode,
} from '@forgeax/engine-render';
import {
  defaultViewportOutputInspection,
  editorAssistance,
  isViewportOutputMode,
  readEditorAssistance,
} from '@forgeax/engine-render';
import {
  displayToScenePixel,
  pickDisplay,
  pickTriangleDisplay,
  type SubmittedDisplayMapping,
} from '@forgeax/engine-runtime/picking';
import { type AssetHandle, unpackGen, unpackSlot } from '@forgeax/engine-types';
import { readBrowserFrameSubmitted } from './browser-frame-signal';
import type { GameProjectionValue, GameReadDef } from './game-context';
import { projectComponentIntrospection } from './internal/component-introspection';
import type { AppObservation } from './observation';
import { observationEntityName, observationEntityParent } from './observation-entity';
import type { App } from './types';
import { EngineWorkspaceError, requireWorkspaceCapability } from './workspace';
import { inspectWorkspaceAssetReferences } from './workspace-asset-references';
import {
  createWorkspaceEditorAssistance,
  type EngineWorkspaceAssistanceRequest,
} from './workspace-editor-assistance';

export type { ViewportOutputInspection, ViewportOutputMode };

function projectValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return String(value);
  if (depth >= 4) return { unavailable: 'depth-limit' };
  if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
    const array = value as ArrayLike<unknown>;
    const items = Array.from({ length: Math.min(array.length, 128) }, (_, i) =>
      projectValue(array[i], depth + 1),
    );
    return array.length > 128 ? { items, truncated: true, length: array.length } : items;
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value);
    const fields = Object.fromEntries(
      entries.slice(0, 128).map(([key, entry]) => [key, projectValue(entry, depth + 1)]),
    );
    return entries.length > 128 ? { fields, truncated: true, length: entries.length } : fields;
  }
  return { unavailable: 'opaque-value' };
}

export interface EngineWorkspaceEntityAssetProvenance {
  readonly component: string;
  readonly field: string;
  readonly origin: 'component' | 'mesh-default' | 'engine-default';
  readonly guid: string;
  readonly kind?: string;
  readonly slotName?: string;
  readonly sourcePath?: string;
  readonly sourceRevision?: string;
  readonly digest?: string;
  readonly outputSetDigest?: string;
  readonly generation?: number;
}

export interface EngineWorkspacePickEntityIdentity {
  readonly handle: EntityHandle;
  readonly index: number;
  readonly generation: number;
  readonly name: string | null;
}

export interface EngineWorkspacePickCoordinates {
  readonly display: { readonly x: number; readonly y: number };
  readonly scene: { readonly x: number; readonly y: number };
  readonly normalized: { readonly u: number; readonly v: number };
  readonly customDisplayMapping: boolean;
}

export interface EngineWorkspacePickCamera {
  readonly projection: 'perspective' | 'orthographic';
  readonly far: number;
  readonly viewMatrix: readonly number[];
  readonly projectionMatrix: readonly number[];
}

export interface EngineWorkspacePickResult {
  readonly targetId: string;
  readonly worldId: string;
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly viewIdentity: string;
  readonly entityId: string | null;
  readonly entity: EngineWorkspacePickEntityIdentity | null;
  readonly granularity: EngineWorkspacePickGranularity;
  readonly objectIdentityAvailable: true;
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly canvasWidth: number;
    readonly canvasHeight: number;
  };
  readonly coordinates: EngineWorkspacePickCoordinates;
  readonly camera?: EngineWorkspacePickCamera;
  readonly configurationRevision?: number;
  readonly publicationRevision?: number;
  readonly helper?: string;
  readonly assetProvenance?: readonly EngineWorkspaceEntityAssetProvenance[];
}

export interface ParsedWorkspaceEntityId {
  readonly targetId: string;
  readonly worldId: string;
  readonly handle: EntityHandle;
  readonly index: number;
  readonly generation: number;
}

/** Parse `${targetId}:${worldId}:${u32Handle}` without discarding entity generation. */
export function parseWorkspaceEntityId(
  entityId: string,
  expectedTargetId?: string,
  expectedWorldId?: string,
): ParsedWorkspaceEntityId | undefined {
  if (typeof entityId !== 'string') return undefined;
  const lastColon = entityId.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === entityId.length - 1) return undefined;
  const rawHandle = entityId.slice(lastColon + 1);
  const handleNum = Number(rawHandle);
  if (
    !Number.isSafeInteger(handleNum) ||
    handleNum < 0 ||
    handleNum > 0xffffffff ||
    String(handleNum) !== rawHandle
  )
    return undefined;
  const prefix = entityId.slice(0, lastColon);
  let targetId: string;
  let worldId: string;
  if (expectedTargetId !== undefined && expectedWorldId !== undefined) {
    if (prefix !== `${expectedTargetId}:${expectedWorldId}`) return undefined;
    targetId = expectedTargetId;
    worldId = expectedWorldId;
  } else {
    const worldColon = prefix.lastIndexOf(':');
    if (worldColon <= 0 || worldColon === prefix.length - 1) return undefined;
    targetId = prefix.slice(0, worldColon);
    worldId = prefix.slice(worldColon + 1);
  }
  const handle = handleNum as EntityHandle;
  return {
    targetId,
    worldId,
    handle,
    index: unpackSlot(handle),
    generation: unpackGen(handle),
  };
}

function findLiveGenerationAtSlot(world: World, slot: number): number | undefined {
  for (const query of [world.query({}).unwrap(), world.query({ with: [Disabled] }).unwrap()]) {
    for (const row of query) {
      const candidate = row.entity as EntityHandle;
      if (unpackSlot(candidate) === slot) return unpackGen(candidate);
    }
  }
  return undefined;
}

function collectEntityAssetProvenance(
  world: World,
  assets: AssetRegistry | undefined,
  entity: EntityHandle,
): EngineWorkspaceEntityAssetProvenance[] {
  if (assets === undefined) return [];
  const inspected = inspectWorkspaceAssetReferences(world, assets, entity);
  const provenance: EngineWorkspaceEntityAssetProvenance[] = [];
  for (const ref of inspected.references) {
    if (ref.status !== 'resolved' || ref.guid === undefined) continue;
    let publication:
      | {
          readonly sourcePath?: string;
          readonly sourceRevision?: string;
          readonly digest?: string;
          readonly outputSetDigest?: string;
          readonly generation?: number;
        }
      | undefined;
    if (ref.handle !== undefined) {
      const source = assets.source(ref.handle as AssetHandle);
      if (source.ok && source.value?.publication !== undefined) {
        publication = source.value.publication;
      }
    }
    provenance.push({
      component: ref.component,
      field: ref.field,
      origin: ref.origin,
      guid: ref.guid,
      ...(ref.kind === undefined ? {} : { kind: ref.kind }),
      ...(ref.slotName === undefined ? {} : { slotName: ref.slotName }),
      ...(publication?.sourcePath === undefined ? {} : { sourcePath: publication.sourcePath }),
      ...(publication?.sourceRevision === undefined
        ? {}
        : { sourceRevision: publication.sourceRevision }),
      ...(publication?.digest === undefined ? {} : { digest: publication.digest }),
      ...(publication?.outputSetDigest === undefined
        ? {}
        : { outputSetDigest: publication.outputSetDigest }),
      ...(publication?.generation === undefined ? {} : { generation: publication.generation }),
    });
  }
  return provenance;
}

function observationEntity(world: World, entityId: string, targetId: string): EntityHandle {
  const prefix = `${targetId}:${world.identity}:`;
  if (typeof entityId !== 'string' || !entityId.startsWith(prefix))
    throw new EngineWorkspaceError(
      'engine-workspace-reference-world-mismatch',
      'The entity reference belongs to another World',
      'Refresh the target entity reference.',
    );
  const raw = entityId.slice(prefix.length);
  const entity = Number(raw);
  if (!Number.isSafeInteger(entity) || entity < 0 || String(entity) !== raw)
    throw new EngineWorkspaceError(
      'engine-workspace-reference-invalid',
      'The entity reference is invalid',
      'Use a reference returned by the Engine target tools.',
    );
  if (!world.componentsOf(entity as EntityHandle).ok) {
    const slot = unpackSlot(entity as EntityHandle);
    const requestedGeneration = unpackGen(entity as EntityHandle);
    const liveGeneration = findLiveGenerationAtSlot(world, slot);
    throw new EngineWorkspaceError(
      'engine-workspace-reference-stale',
      'The entity reference is stale',
      liveGeneration !== undefined
        ? 'The original entity was destroyed and its slot was reused by a newer generation; refresh the entity reference instead of reusing the slot index.'
        : 'Refresh the entity tree before inspecting again.',
      {
        reason: liveGeneration !== undefined ? 'reused-slot-generation-mismatch' : 'destroyed',
        entityIndex: slot,
        requestedGeneration,
        ...(liveGeneration === undefined ? {} : { liveGeneration }),
      },
    );
  }
  return entity as EntityHandle;
}

function createObservationInspection(
  world: World,
  targetId: string,
  registry?: () => AssetRegistry | undefined,
) {
  const reference = (entity: EntityHandle) => `${targetId}:${world.identity}:${entity}`;
  const identity = (entity: EntityHandle) => ({
    entity,
    entityId: reference(entity),
    entityIndex: unpackSlot(entity),
    entityGeneration: unpackGen(entity),
    name: observationEntityName(world, entity) ?? null,
  });
  return {
    tree({
      offset = 0,
      limit = 500,
      revision,
    }: {
      offset?: number;
      limit?: number;
      revision?: number;
    } = {}) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 1000
      )
        throw new EngineWorkspaceError(
          'engine-workspace-page-invalid',
          'Offset must be nonnegative and limit between 1 and 1000',
        );
      const currentRevision = world.getStructureEpoch();
      if ((offset > 0 || revision !== undefined) && revision !== currentRevision)
        throw new EngineWorkspaceError(
          'engine-workspace-tree-changed',
          'The entity tree changed between pages',
          'Restart from the first page and carry its revision.',
        );
      const nodes: (ReturnType<typeof identity> & {
        parentId: string | null;
        componentNames: string[];
      })[] = [];
      let index = 0;
      let nextOffset: number | null = null;
      pages: for (const query of [
        world.query({}).unwrap(),
        world.query({ with: [Disabled] }).unwrap(),
      ]) {
        for (const row of query) {
          if (index++ < offset) continue;
          if (nodes.length === limit) {
            nextOffset = offset + limit;
            break pages;
          }
          const entity = row.entity as EntityHandle;
          const parent = observationEntityParent(world, entity);
          nodes.push({
            ...identity(entity),
            componentNames: world
              .componentsOf(entity)
              .unwrap()
              .map((c) => c.name),
            parentId: parent === undefined ? null : reference(parent),
          });
        }
      }
      return {
        targetId,
        worldId: world.identity,
        revision: currentRevision,
        sampledAt: Date.now(),
        nodes,
        nextOffset,
      };
    },
    inspect({ entityId }: { entityId: string }) {
      const entity = observationEntity(world, entityId, targetId);
      const components = world.componentsOf(entity).unwrap();
      const assets = registry?.();
      const assetProvenance = collectEntityAssetProvenance(world, assets, entity);
      return {
        ...identity(entity),
        targetId,
        worldId: world.identity,
        sampledAt: Date.now(),
        ...(assets
          ? { assetReferences: inspectWorkspaceAssetReferences(world, assets, entity) }
          : {}),
        ...(assetProvenance.length > 0 ? { assetProvenance } : {}),
        components: components.flatMap((component) => {
          const value = world.get(entity, component).unwrap();
          return projectComponentIntrospection(new Map([[component.name, component]])).map(
            (descriptor) => ({ ...descriptor, values: projectValue(value), writable: false }),
          );
        }),
      };
    },
  };
}

type Inspection = ReturnType<typeof createObservationInspection>;
type WorkspaceGameObservation = {
  readonly id: string;
  readonly targetId: string;
  readonly worldId: string;
  readonly value: GameProjectionValue;
};

function requirePickDisplayFrame(canvas: HTMLCanvasElement, worldIdentity: string) {
  const frame = readBrowserFrameSubmitted(canvas);
  const reason = !frame
    ? 'missing-frame'
    : frame.worldIdentity !== worldIdentity
      ? 'world-mismatch'
      : !frame.displayMapping?.camera
        ? 'missing-mapping'
        : frame.displayMapping.width !== canvas.width ||
            frame.displayMapping.height !== canvas.height
          ? 'extent-mismatch'
          : undefined;
  if (reason || !frame?.displayMapping?.camera)
    throw new EngineWorkspaceError(
      'engine-workspace-frame-unavailable',
      'A current submitted display frame from this World',
      'Wait for the current surface to submit a frame before picking.',
      {
        reason,
        worldIdentity: worldIdentity,
        frameWorldIdentity: frame?.worldIdentity,
        frameId: frame?.frameId,
        deviceGeneration: frame?.deviceGeneration,
        frameExtent:
          frame?.displayMapping === undefined
            ? undefined
            : {
                width: frame.displayMapping.width,
                height: frame.displayMapping.height,
              },
        canvasExtent: { width: canvas.width, height: canvas.height },
      },
    );
  return frame;
}

const MAX_GAME_OBSERVATION_BYTES = 128 * 1024;

function inspectGameReads(
  definitions: Iterable<GameReadDef>,
  { entity, targetId, worldId }: ReturnType<Inspection['inspect']>,
): WorkspaceGameObservation[] {
  const observations: WorkspaceGameObservation[] = [];
  let remainingBytes = MAX_GAME_OBSERVATION_BYTES;
  const encoder = new TextEncoder();
  for (const { id, workspace } of definitions) {
    try {
      if (workspace?.entity() !== entity) continue;
      const value = workspace.read();
      if (value === undefined) continue;
      // A detached copy preserves the observation across game ticks and transport.
      const json = JSON.stringify({ id, targetId, worldId, value }, (_key, item) => {
        if (typeof item === 'number' && !Number.isFinite(item))
          throw new TypeError('Game observations require finite numbers');
        if (
          typeof item === 'object' &&
          item !== null &&
          !Array.isArray(item) &&
          Object.getPrototypeOf(item) !== Object.prototype &&
          Object.getPrototypeOf(item) !== null
        )
          throw new TypeError('Game observations require plain JSON objects');
        return item;
      });
      if (json.length > remainingBytes) continue;
      const bytes = encoder.encode(json).byteLength;
      if (bytes > remainingBytes) continue;
      observations.push(JSON.parse(json));
      remainingBytes -= bytes;
    } catch {
      // A game-owned read must not prevent inspection of Engine-owned facts.
    }
  }
  return observations;
}

export type EngineWorkspaceEntityInspection = ReturnType<Inspection['inspect']> & {
  readonly source?: EngineWorkspaceEntitySource;
  readonly gameObservations?: readonly WorkspaceGameObservation[];
  readonly rendererObservation?: {
    readonly targetId: string;
    readonly worldId: string;
    readonly frame: RenderInspection['frame'];
    readonly cloudLayer?: RenderInspection['cloudLayer'];
  };
};
export type EngineWorkspacePickGranularity = 'bounds' | 'triangle' | 'visible-entity';
export interface EngineWorkspaceEntitySource {
  readonly guid: string;
  readonly sourcePath: string;
  readonly sourceKey: string;
  readonly address: import('@forgeax/engine-types').SceneEntityAddress;
  /** Existing nested overrides that author this entity's fields in the root source. */
  readonly fieldPaths?: readonly {
    readonly component: string;
    readonly field: string;
    readonly path: readonly string[];
  }[];
}
/** The same capability can be local or carried across a Host transport. */
export interface EngineWorkspaceTargetTools {
  /** Retire only the derived presentation held by this connection. */
  revokeConnection?(connectionId: string): void;
  tree(
    input?: Parameters<Inspection['tree']>[0],
  ): ReturnType<Inspection['tree']> | Promise<ReturnType<Inspection['tree']>>;
  inspect(
    input: Parameters<Inspection['inspect']>[0] & { readonly signal?: AbortSignal },
  ): EngineWorkspaceEntityInspection | Promise<EngineWorkspaceEntityInspection>;
  focus(input: { entityId: string }): unknown | Promise<unknown>;
  pick?: (input: {
    x: number;
    y: number;
    granularity?: EngineWorkspacePickGranularity;
    frameId?: number;
    deviceGeneration?: number;
    viewIdentity?: string;
    signal?: AbortSignal;
  }) => unknown | Promise<unknown>;
  assistance?: (input: EngineWorkspaceAssistanceRequest) => unknown | Promise<unknown>;
  highlight?: (input: { entityId?: string }) => unknown | Promise<unknown>;
  viewportOutput?: {
    get(): ViewportOutputInspection | Promise<ViewportOutputInspection>;
    set(input: {
      mode: ViewportOutputMode;
    }): ViewportOutputInspection | Promise<ViewportOutputInspection>;
  };
  control?: {
    mode(): 'player' | 'observer';
    set(input: { mode: 'player' | 'observer'; connectionId?: string }): unknown;
    revoke(connectionId: string): void;
  };
}

type PickRequest = Parameters<NonNullable<EngineWorkspaceTargetTools['pick']>>[0];

/** Only GPU picking needs the request signal for its pending frame sample. */
export function workspacePickRequest(
  { x, y, granularity, frameId, deviceGeneration, viewIdentity }: PickRequest,
  signal: AbortSignal,
): PickRequest {
  return {
    x,
    y,
    ...(granularity === undefined ? {} : { granularity }),
    ...(frameId === undefined ? {} : { frameId }),
    ...(deviceGeneration === undefined ? {} : { deviceGeneration }),
    ...(viewIdentity === undefined ? {} : { viewIdentity }),
    ...(granularity === 'visible-entity' ? { signal } : {}),
  };
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspaceTargetTools?: EngineWorkspaceTargetTools;
  }
}

/** Optional tools installed beside the real World, independent of its UI or carrier. */
export const engineWorkspaceTargetToolsPlugin: Plugin.Object<{
  targetId: string;
  observation?: AppObservation;
  input?: CanvasInputBoundary;
  display?: { canvas: HTMLCanvasElement; app: App };
  gameReads?: () => Iterable<GameReadDef>;
}> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.app.workspace.target-tools',
    displayName: 'Workspace Target Tools',
    realm: 'host',
    tier: 'domain',
    origin: 'engine',
    summary: 'Optional workspace entity inspection, picking, and editor assistance tools.',
  },
  {
    name: 'forgeax:workspace-target-tools',
    inject: ['world'],
    provide: ['engineWorkspaceTargetTools'],
    apply(ctx, options) {
      if (!options?.targetId?.trim()) throw new TypeError('Target tools require a target identity');
      const display = options.display;
      const boundary = options.input;
      const inspection = createObservationInspection(
        ctx.world,
        options.targetId,
        () => ctx.get('assets', false) || undefined,
      );
      const assistanceOwner = {};
      const editor =
        display === undefined
          ? undefined
          : createWorkspaceEditorAssistance(ctx.world, options.targetId, display.canvas);
      let available = true;
      let ownsObservation = false;
      let controlOwner: string | undefined;
      const release = () => {
        if (ownsObservation) options.observation?.release();
        ownsObservation = false;
        controlOwner = undefined;
        options.input?.grantGame();
      };
      ctx.effect(() => () => {
        available = false;
        editor?.dispose();
        release();
        readEditorAssistance(ctx.world)?.releaseSelection(assistanceOwner);
      });
      const assertAvailable = () => {
        requireWorkspaceCapability(
          available,
          'The target tools plugin is unavailable',
          'Enable the Engine target tools plugin on this target and refresh its capabilities.',
        );
      };
      ctx.provide('engineWorkspaceTargetTools', {
        ...(editor === undefined ? {} : { revokeConnection: editor.revoke }),
        ...(editor === undefined
          ? {}
          : {
              assistance: (request: EngineWorkspaceAssistanceRequest) => {
                assertAvailable();
                return editor.invoke(request);
              },
            }),
        ...(display
          ? {
              pick({
                x,
                y,
                granularity = 'bounds',
                signal,
                ...submitted
              }: {
                x: number;
                y: number;
                granularity?: EngineWorkspacePickGranularity;
                frameId?: number;
                deviceGeneration?: number;
                viewIdentity?: string;
                signal?: AbortSignal;
              }) {
                assertAvailable();
                if (
                  granularity !== 'bounds' &&
                  granularity !== 'triangle' &&
                  granularity !== 'visible-entity'
                )
                  throw new TypeError('Unsupported pick granularity');
                signal?.throwIfAborted();
                const canvas = display.canvas;
                const frame = requirePickDisplayFrame(canvas, ctx.world.identity);
                const helper = editor?.pick({ x, y, ...submitted });
                const buildPickResult = (params: {
                  readonly frameId: number;
                  readonly deviceGeneration: number;
                  readonly viewIdentity: string;
                  readonly mapping: SubmittedDisplayMapping;
                  readonly scenePoint: { readonly x: number; readonly y: number };
                  readonly entityHandle: EntityHandle | null;
                  readonly configurationRevision?: number | undefined;
                  readonly publicationRevision?: number | undefined;
                  readonly helperKind?: string | undefined;
                }): EngineWorkspacePickResult => {
                  const entityId =
                    params.entityHandle === null
                      ? null
                      : `${options.targetId}:${ctx.world.identity}:${params.entityHandle}`;
                  const entityInfo: EngineWorkspacePickEntityIdentity | null =
                    params.entityHandle === null
                      ? null
                      : {
                          handle: params.entityHandle,
                          index: unpackSlot(params.entityHandle),
                          generation: unpackGen(params.entityHandle),
                          name: observationEntityName(ctx.world, params.entityHandle) ?? null,
                        };
                  const assetProvenance =
                    params.entityHandle === null
                      ? []
                      : collectEntityAssetProvenance(
                          ctx.world,
                          ctx.get('assets', false) || undefined,
                          params.entityHandle,
                        );
                  const camera = params.mapping.camera;
                  return {
                    targetId: options.targetId,
                    worldId: ctx.world.identity,
                    frameId: params.frameId,
                    deviceGeneration: params.deviceGeneration,
                    viewIdentity: params.viewIdentity,
                    entityId,
                    entity: entityInfo,
                    granularity,
                    objectIdentityAvailable: true,
                    viewport: {
                      width: params.mapping.width,
                      height: params.mapping.height,
                      canvasWidth: canvas.width,
                      canvasHeight: canvas.height,
                    },
                    coordinates: {
                      display: { x, y },
                      scene: { x: params.scenePoint.x, y: params.scenePoint.y },
                      normalized: {
                        u: params.mapping.width > 0 ? x / params.mapping.width : 0,
                        v: params.mapping.height > 0 ? y / params.mapping.height : 0,
                      },
                      customDisplayMapping: params.mapping.mapDisplayToScene !== undefined,
                    },
                    ...(camera === undefined
                      ? {}
                      : {
                          camera: {
                            projection: camera.projection,
                            far: camera.far,
                            viewMatrix: Array.from(camera.viewMatrix),
                            projectionMatrix: Array.from(camera.projectionMatrix),
                          },
                        }),
                    ...(params.configurationRevision === undefined
                      ? {}
                      : { configurationRevision: params.configurationRevision }),
                    ...(params.publicationRevision === undefined
                      ? {}
                      : { publicationRevision: params.publicationRevision }),
                    ...(params.helperKind === undefined ? {} : { helper: params.helperKind }),
                    ...(assetProvenance.length > 0 ? { assetProvenance } : {}),
                  };
                };
                const resolveScenePoint = (
                  mapping: SubmittedDisplayMapping,
                  fallback?: { readonly x: number; readonly y: number },
                ) => {
                  if (fallback !== undefined) return fallback;
                  const point = { x, y };
                  displayToScenePixel(point, mapping, x, y);
                  return point;
                };
                if (helper?.action !== undefined) {
                  const helperMapping = helper.frame.displayMapping ?? frame.displayMapping;
                  if (helperMapping === undefined)
                    throw new EngineWorkspaceError(
                      'engine-workspace-frame-unavailable',
                      'A submitted display mapping',
                    );
                  return buildPickResult({
                    frameId: helper.frame.frameId,
                    deviceGeneration: helper.frame.deviceGeneration,
                    viewIdentity: helper.viewIdentity ?? submitted.viewIdentity ?? 'primary',
                    mapping: helperMapping,
                    scenePoint: helper.point,
                    entityHandle: helper.action.entity,
                    configurationRevision: helper.frame.configurationRevision,
                    helperKind: helper.action.kind,
                  });
                }
                const matched = helper?.frame ?? frame;
                const mapping = matched.displayMapping;
                if (mapping?.camera === undefined)
                  throw new EngineWorkspaceError(
                    'engine-workspace-frame-unavailable',
                    'A submitted camera mapping',
                  );
                const viewIdentity = helper?.viewIdentity ?? submitted.viewIdentity ?? 'primary';
                const scenePoint = resolveScenePoint(mapping, helper?.point);
                if (granularity === 'visible-entity') {
                  const unavailable = (reason: string) =>
                    new EngineWorkspaceError(
                      'engine-workspace-capability-unavailable',
                      'GPU picking for the submitted view',
                      'Wait for an eligible frame or explicitly request geometry picking.',
                      { reason },
                    );
                  const request = display.app.renderer.requestViewportHit?.(
                    {
                      x,
                      y,
                      width: canvas.width,
                      height: canvas.height,
                      afterFrameId: matched.frameId,
                      worldIdentity: ctx.world.identity,
                      deviceGeneration: matched.deviceGeneration,
                    },
                    signal,
                  );
                  if (request === undefined) throw unavailable('renderer');
                  return request.then((result) => {
                    assertAvailable();
                    signal?.throwIfAborted();
                    const current = readBrowserFrameSubmitted(canvas);
                    const currentMapping = current?.displayMapping;
                    if (
                      result.kind === 'stale' ||
                      current?.worldIdentity !== matched.worldIdentity ||
                      current?.deviceGeneration !== matched.deviceGeneration ||
                      current.configurationRevision !== matched.configurationRevision ||
                      canvas.width !== mapping.width ||
                      canvas.height !== mapping.height ||
                      currentMapping === undefined ||
                      currentMapping.width !== mapping.width ||
                      currentMapping.height !== mapping.height
                    )
                      throw new EngineWorkspaceError(
                        'engine-workspace-frame-unavailable',
                        'The same view, World and device throughout GPU picking',
                        'Wait for a current frame and pick again.',
                        { reason: result.kind === 'stale' ? result.reason : 'frame-identity' },
                      );
                    if (result.kind === 'unavailable') throw unavailable(result.reason);
                    const entityHandle =
                      result.entity === null ? null : (result.entity as EntityHandle);
                    if (entityHandle !== null)
                      observationEntity(
                        ctx.world,
                        `${options.targetId}:${ctx.world.identity}:${entityHandle}`,
                        options.targetId,
                      );
                    return buildPickResult({
                      frameId: result.frameId,
                      deviceGeneration: current.deviceGeneration,
                      viewIdentity,
                      mapping: currentMapping,
                      scenePoint: resolveScenePoint(currentMapping),
                      entityHandle,
                      configurationRevision: current.configurationRevision,
                      publicationRevision: result.publicationRevision,
                    });
                  });
                }
                let entityHandle: EntityHandle | null;
                if (granularity === 'triangle') {
                  const result = pickTriangleDisplay(
                    ctx.world,
                    x,
                    y,
                    mapping,
                    canvas.width,
                    canvas.height,
                  );
                  if (result.status === 'unavailable')
                    throw new EngineWorkspaceError(
                      'engine-workspace-capability-unavailable',
                      'CPU triangle geometry for the exact display ray',
                      'Wait for supported current mesh geometry or request bounds picking.',
                      { reason: result.reason, entities: result.entities },
                    );
                  entityHandle =
                    result.status === 'hit' ? (result.hit.entity as EntityHandle) : null;
                } else {
                  const result = pickDisplay(ctx.world, x, y, mapping, canvas.width, canvas.height);
                  entityHandle = result ? (result.entity as EntityHandle) : null;
                }
                return buildPickResult({
                  frameId: matched.frameId,
                  deviceGeneration: matched.deviceGeneration,
                  viewIdentity,
                  mapping,
                  scenePoint,
                  entityHandle,
                  configurationRevision: matched.configurationRevision,
                });
              },
              highlight(input: { entityId?: string }) {
                assertAvailable();
                if (input.entityId === undefined)
                  readEditorAssistance(ctx.world)?.releaseSelection(assistanceOwner);
                else {
                  const entity = observationEntity(ctx.world, input.entityId, options.targetId);
                  const assistance = editorAssistance(ctx.world);
                  assistance.configure({ enabled: true, camera: undefined }).unwrap();
                  assistance.select([entity], undefined, assistanceOwner).unwrap();
                }
                editor?.observe();
                return { entityId: input.entityId ?? null };
              },
              viewportOutput: {
                get(): ViewportOutputInspection {
                  assertAvailable();
                  return (
                    display.app.renderer.getViewportOutput?.() ??
                    defaultViewportOutputInspection(false)
                  );
                },
                set(input: { mode: ViewportOutputMode }): ViewportOutputInspection {
                  assertAvailable();
                  if (!isViewportOutputMode(input.mode))
                    throw new TypeError(`Unsupported viewport output mode: ${String(input.mode)}`);
                  const setter = display.app.renderer.setViewportOutput;
                  if (setter === undefined)
                    throw new EngineWorkspaceError(
                      'engine-workspace-capability-unavailable',
                      'Viewport output visualization tools',
                    );
                  const result = setter.call(display.app.renderer, input.mode);
                  if (!result.ok) throw result.error;
                  return result.value;
                },
              },
            }
          : {}),
        ...(boundary
          ? {
              control: {
                mode: () =>
                  boundary.owner() === 'game' ? ('player' as const) : ('observer' as const),
                set(input: { mode: 'player' | 'observer'; connectionId?: string }) {
                  assertAvailable();
                  if (ownsObservation && controlOwner !== input.connectionId)
                    throw new EngineWorkspaceError(
                      'engine-workspace-target-busy',
                      'The current observation control owner',
                    );
                  if (input.mode === 'player') release();
                  else {
                    requireWorkspaceCapability(options.observation, 'App observation');
                    options.observation.camera.set({});
                    ownsObservation = true;
                    controlOwner = input.connectionId;
                    boundary.revokeGame();
                  }
                  return { mode: input.mode, camera: options.observation?.camera.get() };
                },
                revoke(connectionId: string) {
                  if (controlOwner === connectionId) release();
                },
              },
            }
          : {}),
        tree(input) {
          assertAvailable();
          return inspection.tree(input);
        },
        focus(input) {
          assertAvailable();
          if (options.input?.owner() === 'game')
            throw new EngineWorkspaceError(
              'engine-workspace-control-required',
              'Eject before controlling the game camera',
            );
          const entity = observationEntity(ctx.world, input.entityId, options.targetId);
          requireWorkspaceCapability(
            options.observation,
            'Observation is unavailable on this target',
          );
          const result = options.observation.focus({ entity });
          ownsObservation = true;
          return result;
        },
        inspect(input) {
          assertAvailable();
          input.signal?.throwIfAborted();
          const entity = inspection.inspect(input);
          if (display?.app.world !== ctx.world) return entity;
          const gameObservations =
            options.gameReads === undefined ? [] : inspectGameReads(options.gameReads(), entity);
          input.signal?.throwIfAborted();
          assertAvailable();
          if (display.app.world !== ctx.world)
            throw new EngineWorkspaceError(
              'engine-workspace-target-stale',
              'The same App World after the inspection',
            );
          const observed = gameObservations.length ? { ...entity, gameObservations } : entity;
          if (!entity.components.some((component) => component.name === 'VolumetricCloudLayer'))
            return observed;
          const renderer = display.app.renderer.inspect({ fields: ['frame', 'cloudLayer'] });
          return {
            ...observed,
            rendererObservation: {
              targetId: options.targetId,
              worldId: ctx.world.identity,
              frame: renderer.frame,
              ...(renderer.cloudLayer === undefined ? {} : { cloudLayer: renderer.cloudLayer }),
            },
          };
        },
      });
    },
  },
);
