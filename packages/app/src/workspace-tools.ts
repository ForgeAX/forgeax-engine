import type { PackDraftRequest } from '@forgeax/engine-pack/contract';
import type { PackProgramSource } from '@forgeax/engine-pack/runtime';
import {
  defaultViewportOutputInspection,
  isViewportOutputMode,
  VIEWPORT_OUTPUT_MODES,
} from '@forgeax/engine-render';
import {
  defineTool,
  type JsonValue,
  type ToolContribution,
  type ToolExecutionContext,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { createRandomUuid } from '@forgeax/engine-types/internal/random-uuid';
import {
  type EngineWorkspaceCameraInput,
  EngineWorkspaceError,
  type EngineWorkspacePlay,
  type EngineWorkspacePreview,
  type EngineWorkspacePreviewDisplayOptions,
  type EngineWorkspaceProjectExpectation,
  type EngineWorkspaceProjectStatus,
  type EngineWorkspaceRuntime,
  type EngineWorkspaceTarget,
  requireWorkspaceCapability,
  workspaceFailureSnapshot,
  workspaceHintText,
} from './workspace';
import { parseRuntimeAssetGuid } from './workspace-asset-references';
import type { EngineWorkspaceAssistanceIntent } from './workspace-editor-assistance';
import type { MaterialPreviewBackdrop, MaterialPreviewMesh } from './workspace-material-preview';
import type { EngineWorkspaceRuntimePackRequest } from './workspace-runtime-pack';
import type { ScenePreviewLightingUpdate } from './workspace-scene-preview';
import {
  type EngineWorkspacePickGranularity,
  workspacePickRequest,
} from './workspace-target-tools';

export const ENGINE_WORKSPACE_TOOL_SOURCE = 'engine-workspace';
export const ENGINE_WORKSPACE_STATE_TOPIC = 'engine.workspace.state';

const quietOperations = new Set([
  'workspace.get',
  'assets.list',
  'assets.search',
  'asset.inspect',
  'asset.source.draft',
  'scene.tree.get',
  'entity.inspect',
  'target.pick',
  'viewport.output.get',
  'camera.get',
  'preview.display.get',
  'preview.lighting.get',
  'preview.material.get',
  'preview.capture',
  'runtime-pack.inspect',
  'runtime-pack.snapshot',
  'runtime-pack.plugin-inspect',
  'runtime-pack.prepare',
]);

type Args = Record<string, unknown>;
type Handler = (args: Args, context: ToolExecutionContext) => unknown | Promise<unknown>;
interface HandlerDef {
  readonly summary: string;
  readonly run: Handler;
  readonly required?: readonly string[];
  readonly properties?: Record<string, unknown>;
}

const RGB_SCHEMA = {
  type: 'array',
  minItems: 3,
  maxItems: 3,
  items: { type: 'number', minimum: 0 },
} as const;
const LIGHTING_SCHEMA = {
  type: 'object',
  required: [],
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean' },
    reset: { type: 'boolean' },
    environment: { type: ['string', 'null'], minLength: 1 },
    intensity: { type: 'number', minimum: 0 },
    color: RGB_SCHEMA,
    rotation: { ...RGB_SCHEMA, items: { type: 'number' } },
    keyIntensity: { type: 'number', minimum: 0 },
    keyColor: RGB_SCHEMA,
    keyAzimuth: { type: 'number' },
    keyElevation: { type: 'number', minimum: -90, maximum: 90 },
  },
} as const;
const OVERLAYS_SCHEMA = {
  type: 'object',
  description:
    'Overlay geometry by key (for example from model.overlay); null removes a key. Up to 16 keys and 200000 vertices each.',
  additionalProperties: {
    oneOf: [
      { type: 'null' },
      {
        type: 'object',
        required: ['topology', 'positions'],
        properties: {
          topology: { enum: ['triangle-list', 'line-list'] },
          positions: { type: 'array', items: { type: 'number' } },
          colors: { type: 'array', items: { type: 'number' } },
        },
      },
    ],
  },
} as const;
const BASE_PROPERTIES = {
  root: { type: 'string', minLength: 1 },
  expectedProject: {
    description:
      'Expected current project owner session and generation, or {kind:"empty"} for first admission.',
    oneOf: [
      {
        type: 'object',
        required: ['kind'],
        properties: { kind: { const: 'empty' } },
        additionalProperties: false,
      },
      {
        type: 'object',
        required: ['kind', 'sessionId', 'generation'],
        properties: {
          kind: { const: 'session' },
          sessionId: { type: 'string', minLength: 1 },
          generation: { type: 'integer', minimum: 1 },
          recovery: { type: 'string', enum: ['lost'] },
        },
        additionalProperties: false,
      },
    ],
  },
  projectId: { type: 'string', minLength: 1 },
  targetId: { type: 'string', minLength: 1 },
  worldId: { type: 'string', minLength: 1 },
  targetGeneration: { type: 'integer', minimum: 1 },
  guid: { type: 'string', minLength: 1 },
  entityId: { type: 'string', minLength: 1 },
  mode: { type: 'string', enum: ['player', 'observer'] },
  x: { type: 'number' },
  y: { type: 'number' },
  offset: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', minimum: 1, maximum: 1000 },
  revision: { type: 'integer', minimum: 0 },
  width: { type: 'integer', minimum: 1 },
  height: { type: 'integer', minimum: 1 },
} as const;

const RUNTIME_PACK_OPS = {
  inspect: {
    summary:
      'Inspect admitted definitions, available Engine import identities and generation state.',
  },
  admit: {
    summary:
      'Admit new Pack content atomically without running its generator or installing plugins.',
    field: 'content',
  },
  generate: {
    summary:
      'Generate one Pack instance in the current project App, including before the first preview.',
    field: 'instance',
  },
  snapshot: {
    summary: 'Export original Pack content and fixed recovery closure as durable JSON.',
  },
  restore: {
    summary: 'Restore saved Pack content and instances; plugin installation remains explicit.',
    field: 'snapshot',
  },
  withdraw: {
    summary:
      'Withdraw the identified runtime Pack publication; existing held resources retain their owner.',
    field: 'packageId',
  },
  'plugin-inspect': {
    summary: 'Inspect native plugin installations owned by this connection in the project World.',
  },
  'plugin-install': {
    summary: 'Start one PluginAsset as a native Fiber owned by this connection.',
    field: 'guid',
  },
  'plugin-dispose': {
    summary:
      'Dispose only this connection native plugin installation and report cleanup completion.',
    field: 'uid',
  },
} as const;

function reqString(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`workspace requires ${name}`);
  return value;
}

function posInt(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new TypeError(message);
  return value;
}

function validateExpectedProject(expectedProject: unknown): void {
  if (expectedProject === undefined) return;
  if (
    expectedProject === null ||
    typeof expectedProject !== 'object' ||
    Array.isArray(expectedProject)
  )
    throw new TypeError(
      'expectedProject must identify an empty workspace or project session owner',
    );
  const expected = expectedProject as Record<string, unknown>;
  if (expected.kind === 'empty') {
    if (Object.keys(expected).length !== 1)
      throw new TypeError('empty expectedProject has no identity fields');
    return;
  }
  if (expected.kind !== 'session')
    throw new TypeError('expectedProject kind must be empty or session');
  if (
    typeof expected.sessionId !== 'string' ||
    !expected.sessionId.trim() ||
    !Number.isSafeInteger(expected.generation) ||
    (expected.generation as number) < 1 ||
    (expected.recovery !== undefined && expected.recovery !== 'lost')
  )
    throw new TypeError('session expectedProject requires its owner identity and generation');
}

function defaultRequiredFields(operation: string): readonly string[] {
  if (operation === 'project.open') return ['root'];
  if (operation === 'workspace.get') return [];
  if (operation === 'target.pick') return ['targetId', 'targetGeneration', 'x', 'y'];
  if (
    operation === 'play.ready' ||
    operation === 'play.stop' ||
    operation === 'scene.tree.get' ||
    /^(?:camera|preview|entity|target|viewport)\./.test(operation)
  )
    return ['targetId', 'targetGeneration'];
  return ['projectId'];
}

function formatWorkspaceToolError(error: unknown): unknown {
  if (
    error instanceof EngineWorkspaceError ||
    (error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      'expected' in error &&
      'hint' in error)
  ) {
    const structured = error as {
      code: unknown;
      expected: unknown;
      hint: unknown;
      detail?: unknown;
    };
    return {
      ok: false,
      error: {
        code: String(structured.code),
        expected: String(structured.expected),
        hint: workspaceHintText(structured.hint),
        detail: 'detail' in structured ? JSON.parse(JSON.stringify(structured.detail)) : {},
      },
    };
  }
  if (error instanceof TypeError)
    return {
      ok: false,
      error: {
        code: 'engine-workspace-invalid-args',
        expected: error.message,
        hint: 'Use the operation schema and explicit project/target identities.',
      },
    };
  throw error;
}

/** A serializable projection of existing owners, never a second state store. */
export function snapshotEngineWorkspace(
  runtime: EngineWorkspaceRuntime,
  catalogEpoch = 0,
  preview = runtime.preview,
) {
  const opened = runtime.project;
  const target = ({
    surface: _surface,
    ...identity
  }: EngineWorkspaceTarget | EngineWorkspacePlay['target']) => identity;
  const snapshotPreview = (owner: EngineWorkspacePreview) => ({
    target: target(owner.target),
    asset: owner.asset ? structuredClone(owner.asset) : null,
    assetBinding: owner.assetBinding,
    ...(owner.failure === undefined ? {} : { failure: structuredClone(owner.failure) }),
  });
  const projectStatus: EngineWorkspaceProjectStatus | undefined = runtime.projectStatus;
  const omitGen =
    projectStatus === undefined ||
    projectStatus.phase === 'preparing' ||
    (projectStatus.phase === 'failed' && projectStatus.browserGeneration === undefined);
  return {
    apiVersion: runtime.apiVersion,
    catalogEpoch,
    project: opened ? structuredClone(opened.project) : null,
    ...(projectStatus === undefined ? {} : { projectPhase: projectStatus.phase, projectStatus }),
    projectTarget: projectStatus?.phase === 'running' ? projectStatus.target : null,
    ...(omitGen ? {} : { browserGeneration: projectStatus.browserGeneration }),
    play: runtime.play
      ? {
          target: target(runtime.play.target),
          phase: runtime.play.phase,
          rhiCapture: runtime.play.rhiCapture === true,
          ...(runtime.play.failure === undefined
            ? {}
            : { failure: workspaceFailureSnapshot(runtime.play.failure) }),
        }
      : null,
    previews: runtime.previews.map(snapshotPreview),
    preview: preview ? snapshotPreview(preview) : null,
  };
}

/** CLI and browser adapters register these same Engine handlers. No UI identifiers are accepted. */
export function createEngineWorkspaceTools(
  runtime: EngineWorkspaceRuntime,
  changed: () => void = () => {},
): readonly ToolContribution[] {
  const afterRetirement = (previous: EngineWorkspaceRuntime['project']) => {
    const failure =
      previous?.status.phase === 'failed'
        ? (previous.status.failure as { detail?: Readonly<Record<string, unknown>> })
        : undefined;
    return {
      ...snapshotEngineWorkspace(runtime),
      ...(previous !== runtime.project && failure?.detail?.cleanup === 'unconfirmed'
        ? { retiredTarget: failure.detail }
        : {}),
    };
  };
  const project = (args: Args) => {
    const current = runtime.project;
    if (!current || current.project.id !== reqString(args, 'projectId'))
      throw new EngineWorkspaceError(
        'engine-workspace-project-mismatch',
        'engine workspace project identity mismatch',
      );
    return current;
  };
  const preview = (args: Args) => {
    const play = runtime.play;
    const current =
      runtime.previews.find((owner) => owner.target.targetId === args.targetId) ??
      (play?.target.targetId === args.targetId ? play : undefined);
    if (!current || current.target.targetId !== reqString(args, 'targetId'))
      throw new EngineWorkspaceError(
        'engine-workspace-target-mismatch',
        'engine workspace target identity mismatch',
      );
    if (args.targetGeneration !== current.target.generation)
      throw new EngineWorkspaceError(
        'engine-workspace-target-stale',
        'the current preview generation',
        'Refresh engine.workspace.get and submit targetGeneration from preview.target.generation.',
      );
    return current;
  };
  const completeTargetOperation = async <T>(
    owner: EngineWorkspacePreview | EngineWorkspacePlay,
    args: Args,
    operation: T | Promise<T>,
    expected = 'The same target',
    signal?: AbortSignal,
  ): Promise<T> => {
    const result = await operation;
    signal?.throwIfAborted();
    if (owner !== preview(args))
      throw new EngineWorkspaceError('engine-workspace-target-stale', expected);
    return result;
  };
  const assertTargetAlive = (
    owner: EngineWorkspacePreview | EngineWorkspacePlay,
    expected: string,
    hint?: string,
  ) => {
    if (!runtime.previews.includes(owner as EngineWorkspacePreview) && runtime.play !== owner)
      throw new EngineWorkspaceError('engine-workspace-target-stale', expected, hint);
  };
  const requirePlay = (args: Args) => {
    const owner = preview(args);
    if (owner !== runtime.play)
      throw new EngineWorkspaceError('engine-workspace-target-mismatch', 'The current Play target');
    return runtime.play;
  };
  const cap = <T>(
    args: Args,
    select: (owner: EngineWorkspacePreview | EngineWorkspacePlay) => T | undefined,
    expected: string,
  ): T => {
    const value = select(preview(args));
    requireWorkspaceCapability(value, expected);
    return value;
  };
  const listAssets = async (opened: ReturnType<typeof project>, signal: AbortSignal) => {
    const assets = await runtime.listAssets({ ...opened, signal });
    if (runtime.project !== opened) throw new Error('engine workspace assets became stale');
    return assets;
  };
  const cameraInput = (args: Args, context: ToolExecutionContext): EngineWorkspaceCameraInput => ({
    targetId: reqString(args, 'targetId'),
    clientId: context.caller?.sourceId ?? reqString(args, 'clientId'),
    ...(context.caller === undefined ? {} : { connectionId: context.caller.connectionId }),
    signal: context.signal,
    ...(typeof args.interactionId === 'string' ? { interactionId: args.interactionId } : {}),
    ...(typeof args.operationId === 'string' ? { operationId: args.operationId } : {}),
    ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
    ...(typeof args.baseVersion === 'number' ? { baseVersion: args.baseVersion } : {}),
    ...(args.camera === undefined ? {} : { camera: args.camera }),
    ...(args.input === undefined ? {} : { input: args.input }),
  });

  const handlers: Record<string, HandlerDef> = {
    'workspace.get': {
      summary: 'Read the Engine project and preview identities.',
      run: () => snapshotEngineWorkspace(runtime),
    },
    'project.open': {
      summary: 'Open an Engine project and return its target URL before browser readiness.',
      async run(args, context) {
        const previous = runtime.project;
        validateExpectedProject(args.expectedProject);
        await runtime.openProject({
          root: reqString(args, 'root'),
          signal: context.signal,
          ...(args.expectedProject === undefined
            ? {}
            : { expectedProject: args.expectedProject as EngineWorkspaceProjectExpectation }),
        });
        return afterRetirement(previous);
      },
    },
    'project.close': {
      summary: 'Close the identified Engine workspace project and its preview.',
      async run(args) {
        const previous = project(args);
        await runtime.closeProject(previous);
        return afterRetirement(previous);
      },
    },
    'assets.list': {
      summary: 'Read assets from the Engine project catalog.',
      async run(args, context) {
        const opened = project(args);
        return { project: opened.project, assets: await listAssets(opened, context.signal) };
      },
    },
    'assets.search': {
      summary: 'Search the Engine project catalog with a bounded page of asset identities.',
      async run(args, context) {
        const opened = project(args);
        const offset = (args.offset ?? 0) as number;
        const limit = (args.limit ?? 20) as number;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000)
          throw new TypeError('workspace requires offset from 0 to 100000');
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
          throw new TypeError('workspace requires limit from 1 to 50');
        if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 128))
          throw new TypeError('workspace requires query of at most 128 characters');
        if (args.kind !== undefined && (typeof args.kind !== 'string' || args.kind.length > 64))
          throw new TypeError('workspace requires kind of at most 64 characters');
        const query =
          typeof args.query === 'string' ? args.query.trim().toLocaleLowerCase('en-US') : '';
        const matches = (await listAssets(opened, context.signal))
          .filter(
            (asset) =>
              (args.kind === undefined || asset.kind === args.kind) &&
              (!query ||
                [asset.guid, asset.kind, asset.name, asset.sourceKey, asset.path].some((v) =>
                  v?.toLocaleLowerCase('en-US').includes(query),
                )),
          )
          .sort((a, b) => a.guid.localeCompare(b.guid));
        const page = matches.slice(offset, offset + limit);
        const hasMore = offset + page.length < matches.length;
        return {
          project: opened.project,
          assets: page.map((a) => ({
            guid: a.guid,
            kind: a.kind,
            ...(a.packageId === undefined ? {} : { packageId: a.packageId }),
            ...(a.sourceKey === undefined ? {} : { sourceKey: a.sourceKey }),
            publicationState: a.lifecycle ?? 'unknown',
          })),
          hasMore,
          nextOffset: hasMore ? offset + page.length : null,
        };
      },
    },
    'asset.open': {
      summary: 'Open an independent Engine asset preview.',
      async run(args, context) {
        const opened = project(args);
        const guid = reqString(args, 'guid');
        const runtimeRef = parseRuntimeAssetGuid(guid);
        const asset =
          (await listAssets(opened, context.signal)).find((value) => value.guid === guid) ??
          (runtimeRef
            ? {
                guid,
                kind: runtimeRef.kind,
                name: `Runtime ${runtimeRef.kind} #${runtimeRef.handle}`,
                previewable: true,
              }
            : undefined);
        if (!asset)
          throw new EngineWorkspaceError(
            'engine-workspace-asset-not-found',
            'engine workspace asset not found',
          );
        if (asset.previewable === false)
          throw new EngineWorkspaceError(
            'engine-workspace-capability-unavailable',
            `A preview owner for asset kind ${asset.kind}`,
            'Inspect this asset through engine.asset.inspect; it has no preview owner.',
          );
        const openedPreview = await runtime.openPreview({
          project: opened.project,
          projectHandle: opened.handle,
          asset,
          width: posInt(args.width ?? 1280, 'workspace requires positive width'),
          height: posInt(args.height ?? 720, 'workspace requires positive height'),
          signal: context.signal,
        });
        return snapshotEngineWorkspace(runtime, 0, openedPreview);
      },
    },
    'play.start': {
      summary:
        'Start an isolated game from the current project, returning its Engine URL before readiness.',
      properties: {
        rhiCapture: { type: 'boolean' },
      },
      async run(args, context) {
        requireWorkspaceCapability(runtime.startPlay, 'An Engine Play provider');
        const width =
          args.width === undefined
            ? undefined
            : posInt(args.width, 'workspace requires positive width');
        const height =
          args.height === undefined
            ? undefined
            : posInt(args.height, 'workspace requires positive height');
        await runtime.startPlay({
          ...project(args),
          ...(width === undefined ? {} : { width }),
          ...(height === undefined ? {} : { height }),
          ...(args.rhiCapture === true ? { rhiCapture: true } : {}),
          signal: context.signal,
        });
        return snapshotEngineWorkspace(runtime);
      },
    },
    'play.ready': {
      summary: 'Wait for the actual Play World after presenting its Engine URL.',
      async run(args, context) {
        const play = requirePlay(args);
        await play.ready(context.signal);
        if (runtime.play !== play)
          throw new EngineWorkspaceError('engine-workspace-target-stale', 'The same Play target');
        return snapshotEngineWorkspace(runtime);
      },
    },
    'play.stop': {
      summary:
        'Stop only the identified Editor Play, preserving the edit target and independent runs.',
      async run(args) {
        await runtime.stopPlay?.(requirePlay(args));
        return snapshotEngineWorkspace(runtime);
      },
    },
    'target.pick': {
      summary:
        'Pick at output pixels (x, y) by bounds (default), CPU triangles (matches View scene.pick), or a GPU sample of the next eligible view frame.',
      properties: {
        granularity: {
          type: 'string',
          enum: ['bounds', 'triangle', 'visible-entity'],
          description: 'Defaults to bounds; pass triangle to match View scene.pick exact mesh hit.',
        },
        frameId: { type: 'integer', minimum: 0 },
        deviceGeneration: { type: 'integer', minimum: 0 },
        viewIdentity: { type: 'string' },
      },
      async run(args, context) {
        const owner = preview(args);
        requireWorkspaceCapability(owner.tools?.pick, 'Display picking tools');
        if (typeof args.x !== 'number' || typeof args.y !== 'number')
          throw new TypeError('Picking requires output pixels');
        const input = workspacePickRequest(
          {
            x: args.x,
            y: args.y,
            ...(typeof args.frameId === 'number' ? { frameId: args.frameId } : {}),
            ...(typeof args.deviceGeneration === 'number'
              ? { deviceGeneration: args.deviceGeneration }
              : {}),
            ...(typeof args.viewIdentity === 'string' ? { viewIdentity: args.viewIdentity } : {}),
            ...(args.granularity === undefined
              ? {}
              : { granularity: args.granularity as EngineWorkspacePickGranularity }),
          },
          context.signal,
        );
        return completeTargetOperation(owner, args, owner.tools.pick(input));
      },
    },
    'target.assistance': {
      summary: 'Read or control editor assistance through the exact target owner.',
      properties: { intent: { type: 'object' } },
      async run(args, context) {
        const owner = preview(args);
        requireWorkspaceCapability(owner.tools?.assistance, 'Editor assistance tools');
        if (args.intent === null || typeof args.intent !== 'object')
          throw new TypeError('An editor assistance intent');
        return completeTargetOperation(
          owner,
          args,
          owner.tools.assistance({
            intent: args.intent as EngineWorkspaceAssistanceIntent,
            ...(context.caller === undefined ? {} : { connectionId: context.caller.connectionId }),
          }),
          'The same target owner after the presentation request',
          context.signal,
        );
      },
    },
    'target.control': {
      summary: 'Hand input and camera control between the game and its observation tools.',
      async run(args, context) {
        const setControl = cap(args, (o) => o.setControl, 'Target control tools');
        if (args.mode !== 'player' && args.mode !== 'observer')
          throw new TypeError('Control requires player or observer mode');
        return setControl({ ...cameraInput(args, context), mode: args.mode });
      },
    },
    'viewport.output.get': {
      summary: 'Read the active viewport output visualization mode and caveats on the target.',
      async run(args) {
        const owner = preview(args);
        const vp = owner.tools?.viewportOutput;
        if (!vp) return defaultViewportOutputInspection();
        return completeTargetOperation(owner, args, vp.get());
      },
    },
    'viewport.output.set': {
      summary: 'Switch the viewport output visualization mode (lit or GBuffer diagnostic view).',
      required: ['targetId', 'targetGeneration', 'mode'],
      properties: { mode: { type: 'string', enum: [...VIEWPORT_OUTPUT_MODES] } },
      async run(args) {
        const owner = preview(args);
        const vp = owner.tools?.viewportOutput;
        requireWorkspaceCapability(vp, 'Viewport output visualization tools');
        if (!isViewportOutputMode(args.mode))
          throw new TypeError(`Unsupported viewport output mode: ${String(args.mode)}`);
        return completeTargetOperation(owner, args, vp.set({ mode: args.mode }));
      },
    },
    'entity.highlight': {
      summary: 'Set or clear the target tools highlight without changing entity materials.',
      run: (args) =>
        preview(args).tools?.highlight?.(
          typeof args.entityId === 'string' ? { entityId: args.entityId } : {},
        ) ?? { available: false },
    },
    'preview.close': {
      summary: 'Close only the identified Engine preview.',
      async run(args) {
        const owner = preview(args);
        if (owner === runtime.play)
          throw new EngineWorkspaceError(
            'engine-workspace-operation-unavailable',
            'Use play.stop for the game target',
          );
        const closing = runtime.closePreview(owner as EngineWorkspacePreview);
        changed();
        await closing;
        return snapshotEngineWorkspace(runtime);
      },
    },
    'preview.lighting.get': {
      summary: 'Read lighting for the identified interactive scene preview.',
      run: (args, ctx) =>
        cap(args, (o) => o.lighting, 'An interactive scene preview lighting owner').get(ctx.signal),
    },
    'preview.lighting.set': {
      summary: 'Update the temporary lighting of the identified interactive scene preview.',
      properties: { lighting: LIGHTING_SCHEMA },
      run: (args, ctx) =>
        cap(args, (o) => o.lighting, 'An interactive scene preview lighting owner').set(
          (args.lighting ?? {}) as ScenePreviewLightingUpdate,
          ctx.signal,
        ),
    },
    'preview.material.get': {
      summary: 'Read the exact material preview mesh, rotation and center.',
      run: (args) => cap(args, (o) => o.material, 'A material preview target').get(),
    },
    'preview.material.set': {
      summary:
        'Select the primitive or studio backdrop on the exact material preview without changing the material or camera.',
      properties: {
        mesh: {
          type: 'string',
          enum: ['sphere', 'cylinder', 'plane', 'cube', 'shaderball'],
        },
        backdrop: {
          type: 'string',
          enum: ['grey', 'dark', 'checker'],
        },
      },
      run: (args) => {
        const update = {
          ...(args.mesh === undefined ? {} : { mesh: args.mesh as MaterialPreviewMesh }),
          ...(args.backdrop === undefined
            ? {}
            : { backdrop: args.backdrop as MaterialPreviewBackdrop }),
        };
        return cap(args, (o) => o.material, 'A material preview target').set(
          args.backdrop === undefined && args.mesh !== undefined
            ? (args.mesh as MaterialPreviewMesh)
            : update,
        );
      },
    },
    'preview.material.rotate': {
      summary: 'Rotate only the exact material preview object by yaw and pitch in radians.',
      properties: { yaw: { type: 'number' }, pitch: { type: 'number' } },
      run: (args) =>
        cap(args, (o) => o.material, 'A material preview target').rotate({
          yaw: args.yaw as number,
          pitch: args.pitch as number,
        }),
    },
    'preview.material.reset': {
      summary:
        'Restore the exact material preview object orientation, retaining its mesh and camera.',
      run: (args) => cap(args, (o) => o.material, 'A material preview target').reset(),
    },
    'preview.texture.get': {
      summary: 'Read the bound texture dimensions, mip levels and display settings.',
      run: (args) => cap(args, (o) => o.texture, 'A texture preview target').get(),
    },
    'preview.texture.set': {
      summary:
        'Set texture channels, mip, slice, projection and display settings on the exact target.',
      run: (args) => cap(args, (o) => o.texture, 'A texture preview target').set(args.options),
    },
    'preview.resize': {
      summary: 'Resize the identified workspace output in pixels without replacing its World.',
      async run(args, context) {
        const owner = preview(args);
        requireWorkspaceCapability(owner.resize, 'A resizable workspace target');
        const width = posInt(
          args.width,
          'Workspace resize requires positive integer output pixels',
        );
        const height = posInt(
          args.height,
          'Workspace resize requires positive integer output pixels',
        );
        await owner.resize({
          targetId: owner.target.targetId,
          width,
          height,
          signal: context.signal,
        });
        return { target: owner.target };
      },
    },
    'preview.display.get': {
      summary: 'Read the identified resource preview display capabilities and current settings.',
      properties: { uvChannel: { type: 'integer', minimum: 0, maximum: 7 } },
      async run(args, context) {
        const owner = preview(args);
        requireWorkspaceCapability(owner.display, 'A resource preview display plugin');
        if (
          args.uvChannel !== undefined &&
          (typeof args.uvChannel !== 'number' ||
            !Number.isInteger(args.uvChannel) ||
            args.uvChannel < 0 ||
            args.uvChannel > 7)
        )
          throw new TypeError('uvChannel must be an integer from 0 to 7');
        const result = owner.display.get({
          signal: context.signal,
          ...(typeof args.uvChannel === 'number' ? { uvChannel: args.uvChannel } : {}),
        });
        return completeTargetOperation(owner, args, result, 'The same preview target');
      },
    },
    'preview.display.set': {
      summary: 'Change display geometry only on the identified resource preview.',
      properties: {
        mode: { enum: ['material', 'wireframe'] },
        collision: { type: 'boolean' },
        bounds: { type: 'boolean' },
        overlays: OVERLAYS_SCHEMA,
      },
      async run(args, context) {
        const owner = preview(args);
        requireWorkspaceCapability(owner.display, 'A resource preview display plugin');
        if (args.mode !== undefined && args.mode !== 'material' && args.mode !== 'wireframe')
          throw new TypeError('Display mode must be material or wireframe');
        for (const key of ['collision', 'bounds'])
          if (args[key] !== undefined && typeof args[key] !== 'boolean')
            throw new TypeError(`${key} must be boolean`);
        const result = owner.display.set(
          {
            ...(args.mode === 'material' || args.mode === 'wireframe' ? { mode: args.mode } : {}),
            ...(typeof args.collision === 'boolean' ? { collision: args.collision } : {}),
            ...(typeof args.bounds === 'boolean' ? { bounds: args.bounds } : {}),
            ...(args.overlays !== null && typeof args.overlays === 'object'
              ? {
                  overlays: args.overlays as NonNullable<
                    EngineWorkspacePreviewDisplayOptions['overlays']
                  >,
                }
              : {}),
          },
          { signal: context.signal },
        );
        return completeTargetOperation(owner, args, result, 'The same preview target');
      },
    },
    'preview.capture': {
      summary: 'Capture the actual Engine preview surface.',
      run(args, context) {
        const owner = preview(args);
        if (!owner.capture) throw new Error('engine workspace capture capability unavailable');
        return owner.capture({
          targetId: owner.target.targetId,
          signal: context.signal,
          ...(typeof args.width === 'number' ? { width: args.width } : {}),
          ...(typeof args.height === 'number' ? { height: args.height } : {}),
        });
      },
    },
    'camera.get': {
      summary: 'Read the authoritative Engine camera and version.',
      run: (args, ctx) => {
        const owner = preview(args);
        return owner.getCamera({ targetId: owner.target.targetId, signal: ctx.signal });
      },
    },
  };

  for (const [operation, method] of [
    ['camera.begin', 'beginCameraInteraction'],
    ['camera.update', 'updateCameraDraft'],
    ['camera.commit', 'commitCamera'],
    ['camera.abort', 'abortCameraInteraction'],
  ] as const)
    handlers[operation] = {
      summary: `${operation} on the identified Engine preview.`,
      async run(args, context) {
        const owner = preview(args);
        const invoke = owner[method];
        if (!invoke) throw new Error(`engine workspace ${operation} capability unavailable`);
        const input = cameraInput(
          operation === 'camera.begin' && args.interactionId === undefined
            ? { ...args, interactionId: createRandomUuid() }
            : args,
          context,
        );
        const revoke = () => {
          if (input.connectionId !== undefined)
            void Promise.resolve(
              owner.revokeConnection?.({
                targetId: owner.target.targetId,
                connectionId: input.connectionId,
              }),
            ).catch(() => {});
        };
        context.signal.addEventListener('abort', revoke, { once: true });
        try {
          context.signal.throwIfAborted();
          const result = await invoke(input);
          assertTargetAlive(
            owner,
            'the same preview owner after the operation',
            'Refresh engine.workspace.get before issuing another operation.',
          );
          if (context.signal.aborted) {
            revoke();
            context.signal.throwIfAborted();
          }
          return result;
        } finally {
          context.signal.removeEventListener('abort', revoke);
        }
      },
    };

  for (const [operation, method] of [
    ['scene.tree.get', 'tree'],
    ['entity.inspect', 'inspect'],
    ['entity.focus', 'focus'],
  ] as const)
    handlers[operation] = {
      summary: `${operation} on the actual Engine World through its optional tools plugin.`,
      async run(args, context) {
        const owner = preview(args);
        requireWorkspaceCapability(
          owner.tools,
          'The target tools plugin is unavailable',
          'Enable the optional Engine target tools plugin in the execution realm.',
        );
        context.signal.throwIfAborted();
        const result =
          method === 'tree'
            ? await owner.tools.tree({
                ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
                ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
                ...(typeof args.revision === 'number' ? { revision: args.revision } : {}),
              })
            : method === 'inspect'
              ? await owner.tools.inspect({
                  entityId: reqString(args, 'entityId'),
                  signal: context.signal,
                })
              : await owner.tools.focus({ entityId: reqString(args, 'entityId') });
        context.signal.throwIfAborted();
        assertTargetAlive(owner, 'The same target owner after the query');
        return result;
      },
    };

  if (runtime.inspectAsset)
    handlers['asset.inspect'] = {
      summary: 'Inspect an Engine asset using the project authority.',
      async run(args, context) {
        const opened = project(args);
        const inspection = await runtime.inspectAsset?.({
          ...opened,
          guid: reqString(args, 'guid'),
          signal: context.signal,
        });
        if (runtime.project !== opened) throw new Error('engine workspace inspection became stale');
        return { project: opened.project, inspection };
      },
    };

  const authorPack = runtime.authorPack;
  if (authorPack)
    handlers['asset.source.draft'] = {
      summary:
        'Edit a memory Pack draft, explicitly generate its preview, or atomically save its source.',
      required: ['projectId', 'request'],
      properties: {
        request: { type: 'object', additionalProperties: true },
        previewTargetId: { type: 'string' },
      },
      async run(args, context) {
        const opened = project(args);
        if (args.request === null || typeof args.request !== 'object')
          throw new TypeError('A Pack draft request is required');
        const result = await authorPack({
          ...opened,
          request: args.request as PackDraftRequest,
          ...(typeof args.previewTargetId === 'string'
            ? { previewTargetId: args.previewTargetId }
            : {}),
          signal: context.signal,
        });
        if (runtime.project !== opened)
          throw new EngineWorkspaceError(
            'engine-workspace-project-stale',
            'The same project after authoring',
          );
        return result;
      },
    };

  if (runtime.rebuildAssetSource) {
    for (const mode of ['rebuild', 'cold-cook'] as const)
      handlers[`asset.source.${mode}`] = {
        summary: `${mode === 'rebuild' ? 'Rebuild' : 'Cold-cook'} a Pack source file in place through the Engine asset source owner.`,
        required: ['projectId'],
        properties: {
          guid: {
            type: 'string',
            minLength: 1,
            description: 'Asset GUID produced by the Pack source to rebuild.',
          },
          sourcePath: {
            type: 'string',
            minLength: 1,
            description:
              'Project-relative Pack source path to rebuild (e.g. assets/clouds/cumulus.pack.ts).',
          },
          requestId: { type: 'string', minLength: 1 },
          expectedRevision: {
            type: 'string',
            minLength: 1,
            description: 'Optional expected sha256 file revision for optimistic CAS check.',
          },
        },
        async run(args, context) {
          const opened = project(args);
          const guid =
            typeof args.guid === 'string' && args.guid.trim() ? args.guid.trim() : undefined;
          const sourcePath =
            typeof args.sourcePath === 'string' && args.sourcePath.trim()
              ? args.sourcePath.trim()
              : undefined;
          if (!guid && !sourcePath) {
            throw new TypeError('Asset source rebuild requires guid or sourcePath');
          }
          const requestId =
            typeof args.requestId === 'string' && args.requestId.trim()
              ? args.requestId.trim()
              : undefined;
          const expectedRevision =
            typeof args.expectedRevision === 'string' && args.expectedRevision.trim()
              ? args.expectedRevision.trim()
              : undefined;
          const result = await runtime.rebuildAssetSource?.({
            ...opened,
            ...(guid === undefined ? {} : { guid }),
            ...(sourcePath === undefined ? {} : { sourcePath }),
            ...(requestId === undefined ? {} : { requestId }),
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            mode,
            signal: context.signal,
          });
          if (runtime.project !== opened)
            throw new Error('engine workspace source operation became stale');
          return result;
        },
      };
  }

  if (runtime.runtimePack) {
    for (const [name, definition] of Object.entries(RUNTIME_PACK_OPS)) {
      const field = 'field' in definition ? definition.field : undefined;
      handlers[`runtime-pack.${name}`] = {
        summary: definition.summary,
        required: ['projectId', 'targetId', 'worldId', ...(field ? [field] : [])],
        ...(field
          ? {
              properties: {
                [field]:
                  field === 'uid'
                    ? { type: 'integer', minimum: 0 }
                    : field === 'guid' || field === 'packageId'
                      ? { type: 'string', minLength: 1 }
                      : { type: 'object' },
              },
            }
          : {}),
        async run(args, context) {
          const opened = project(args);
          const target = opened.status.phase === 'running' ? opened.status.target : undefined;
          if (
            !target ||
            target.targetId !== reqString(args, 'targetId') ||
            target.worldId !== reqString(args, 'worldId')
          )
            throw new EngineWorkspaceError(
              'engine-workspace-target-stale',
              'The current project App and World',
              'Refresh engine.workspace.get.',
            );
          return runtime.runtimePack?.({
            ...opened,
            targetId: target.targetId,
            worldId: target.worldId,
            request: {
              operation: name,
              ...(field ? { [field]: args[field] } : {}),
            } as EngineWorkspaceRuntimePackRequest,
            signal: context.signal,
            ...(context.caller ? { connectionId: context.caller.connectionId } : {}),
          });
        },
      };
    }
  }

  if (runtime.prepareRuntimePackProgram)
    handlers['runtime-pack.prepare'] = {
      summary:
        'Prepare JS modules or transpile TS through the Node producer, preserving original TS for saving. Does not execute or admit code.',
      required: ['projectId', 'source'],
      properties: {
        source: {
          type: 'object',
          required: ['entry', 'export', 'modules'],
          properties: {
            entry: { type: 'string' },
            export: { type: 'string' },
            modules: { type: 'object', additionalProperties: { type: 'string' } },
            imports: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
      },
      run: (args, context) =>
        runtime.prepareRuntimePackProgram?.({
          ...project(args),
          source: args.source as PackProgramSource,
          signal: context.signal,
        }),
    };

  return Object.entries(handlers).map(([operation, handler]) => {
    const schema = {
      type: 'object',
      required: handler.required ?? defaultRequiredFields(operation),
      properties: { ...BASE_PROPERTIES, ...handler.properties },
    } as const;
    return defineTool<unknown, unknown>(
      {
        id: `engine.${operation}`,
        path: ['engine', ...operation.split('.')],
        title: operation,
        summary: handler.summary,
        realm: 'host',
        argsSchema: toolJsonSchema(schema),
        resultSchema: toolJsonSchema({}),
        inputSchema: schema as JsonValue,
        outputSchema: {},
        evidence: [],
      },
      async (value, context) => {
        try {
          const result = await handler.run(value as Args, context);
          return result === undefined ? null : JSON.parse(JSON.stringify(result));
        } catch (error) {
          return formatWorkspaceToolError(error);
        } finally {
          if (!quietOperations.has(operation)) changed();
        }
      },
    );
  });
}
