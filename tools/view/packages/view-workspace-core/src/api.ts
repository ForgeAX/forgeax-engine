import type { JsonValue, ToolApi } from '@forgeax/engine-tool-runtime';
import type { WorkspaceOperation } from './tool-runtime.ts';

export const VIEW_WORKSPACE_CORE_OPERATION_DESCRIPTIONS = Object.freeze([
  { id: 'project.present', path: ['project', 'present'], summary: 'Present the shared project in this View document after the previous renderer acknowledges retirement.' },
  { id: 'presentation.document.release', path: ['presentation', 'document', 'release'], summary: 'Retire this View document’s project frame before presentation transfers.' },
  { id: 'presentation.get', path: ['presentation', 'get'], summary: 'Read the selected View document\'s actual pages, active page, panels and appearance.' },
  { id: 'presentation.page.open', path: ['presentation', 'page', 'open'], summary: 'Open a registered View page type and return committed presentation state.' },
  { id: 'presentation.page.select', path: ['presentation', 'page', 'select'], summary: 'Activate one actual View page by its returned page ID.' },
  { id: 'presentation.page.close', path: ['presentation', 'page', 'close'], summary: 'Close one closable View page by its returned page ID.' },
  { id: 'presentation.panel.reveal', path: ['presentation', 'panel', 'reveal'], summary: 'Reveal a registered View panel through its native owner.' },
  { id: 'summary.get', path: ['summary', 'get'], summary: 'Read bounded project, phase and target identities.' },
  { id: 'pages.list', path: ['pages', 'list'], summary: 'Read bounded identities and target summaries for connected View pages.' },
  { id: 'pack.reveal', path: ['pack', 'reveal'], summary: 'Reveal a Pack in one connected View page and wait for a visible receipt. Omit revision to match the current source revision.' },
  { id: 'tabs.get', path: ['tabs', 'get'], summary: 'Read View bindings and Engine target identities.' },
  { id: 'tabs.select', path: ['tabs', 'select'], summary: 'Select a View workspace or display tab binding.' },
]);

const CONNECTION_PROP = {
  connectionId: {
    type: 'string',
    minLength: 1,
    description: 'Target View page connectionId from pages.list when multiple View tabs are open.',
  },
} as const;

const TARGET_PROPS = {
  projectId: { type: 'string', minLength: 1 },
  targetId: { type: 'string', minLength: 1 },
  targetGeneration: {
    type: 'integer',
    minimum: 1,
    description: 'Target generation returned by tabs.get (preview.target.generation, play.target.generation, or projectTarget.generation).',
  },
  tabId: { type: 'string', enum: ['forgeax-user-workspace'] },
  ...CONNECTION_PROP,
} as const;

const EMPTY_OBJECT_SCHEMA: JsonValue = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const CONNECTION_ONLY_SCHEMA: JsonValue = {
  type: 'object',
  properties: { ...CONNECTION_PROP },
  additionalProperties: false,
};

type OperationMeta = {
  readonly title?: string;
  readonly summary: string;
  readonly inputSchema: JsonValue;
  readonly outputSchema?: JsonValue;
  readonly errors?: readonly string[];
};

const VIEW_OPERATION_META: Readonly<Record<string, OperationMeta>> = Object.freeze({
  'project.present': {
    title: 'Present project',
    summary: 'Present the shared project in this View document after the previous renderer acknowledges retirement.',
    inputSchema: CONNECTION_ONLY_SCHEMA,
    outputSchema: { type: 'object' },
  },
  'presentation.document.release': {
    title: 'Release presentation document',
    summary: 'Retire this View document’s project frame before presentation transfers.',
    inputSchema: CONNECTION_ONLY_SCHEMA,
    outputSchema: { type: 'object' },
  },
  'presentation.get': {
    title: 'Get View presentation',
    summary: 'Read the selected View document\'s actual pages, active page, panels and appearance.',
    inputSchema: CONNECTION_ONLY_SCHEMA,
    outputSchema: { type: 'object' },
    errors: ['view-page-unavailable', 'view-page-ambiguous', 'view-page-gone', 'view-presentation-unavailable'],
  },
  'presentation.page.open': {
    title: 'Open View page',
    summary: 'Open a registered View page type and return committed presentation state.',
    inputSchema: {
      type: 'object',
      required: ['typeId'],
      properties: {
        typeId: { type: 'string', minLength: 1, description: 'Registered page type ID from presentation.get pageTypes.' },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-page-unavailable', 'view-page-ambiguous', 'view-presentation-unavailable'],
  },
  'presentation.page.select': {
    title: 'Select View page',
    summary: 'Activate one actual View page by its returned page ID.',
    inputSchema: {
      type: 'object',
      required: ['pageId'],
      properties: {
        pageId: { type: 'string', minLength: 1, description: 'Page ID from presentation.get pages.' },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-page-unavailable', 'view-page-ambiguous', 'view-presentation-unavailable'],
  },
  'presentation.page.close': {
    title: 'Close View page',
    summary: 'Close one closable View page by its returned page ID.',
    inputSchema: {
      type: 'object',
      required: ['pageId'],
      properties: {
        pageId: { type: 'string', minLength: 1, description: 'Closable page ID from presentation.get pages.' },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-page-unavailable', 'view-page-ambiguous', 'view-presentation-unavailable'],
  },
  'presentation.panel.reveal': {
    title: 'Reveal View panel',
    summary: 'Reveal a registered View panel through its native owner.',
    inputSchema: {
      type: 'object',
      required: ['panelId'],
      properties: {
        panelId: { type: 'string', minLength: 1, description: 'Panel ID from presentation.get panels (e.g. content-browser, inspector, scene-tree).' },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-page-unavailable', 'view-page-ambiguous', 'view-presentation-unavailable'],
  },
  'summary.get': {
    title: 'Get workspace summary',
    summary: 'Read bounded project, phase and target identities.',
    inputSchema: EMPTY_OBJECT_SCHEMA,
    outputSchema: { type: 'object' },
  },
  'pages.list': {
    title: 'List connected View pages',
    summary: 'Read bounded identities and target summaries for connected View pages.',
    inputSchema: EMPTY_OBJECT_SCHEMA,
    outputSchema: { type: 'object' },
  },
  'pack.reveal': {
    title: 'Reveal Pack in Content Browser',
    summary: 'Reveal a Pack in one connected View page and wait for a visible receipt. Omit revision to match the current source revision.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'sourcePath'],
      properties: {
        projectId: { type: 'string', minLength: 1 },
        sourcePath: { type: 'string', minLength: 1, description: 'Project-relative Pack source path, e.g. assets/water/water.pack.ts.' },
        revision: {
          type: 'string',
          minLength: 1,
          description: 'Optional source revision (sha256 file digest or asset.inspect sourceRevision). Omit to match the current file on disk.',
        },
        packageId: { type: 'string', minLength: 1 },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        code: { type: 'string' },
        requestId: { type: 'string' },
        connectionId: { type: 'string' },
        projectId: { type: 'string' },
        sourcePath: { type: 'string' },
        revision: { type: 'string' },
        reason: { type: 'string' },
      },
    },
    errors: ['view-page-unavailable', 'view-page-ambiguous', 'view-pack-stale', 'view-reveal-not-shown', 'view-reveal-timeout'],
  },
  'tabs.get': {
    title: 'Get workspace state and targets',
    summary: 'Read View workspace bindings, open project status, tabs, previews, Play target, and selection.',
    inputSchema: CONNECTION_ONLY_SCHEMA,
    outputSchema: { type: 'object' },
  },
  'tabs.select': {
    title: 'Select workspace tab',
    summary: 'Select the View Scene workspace or Runtime observation tab binding.',
    inputSchema: {
      type: 'object',
      required: ['tabId'],
      properties: {
        tabId: { type: 'string', enum: ['forgeax-user-workspace', 'forgeax-cli-display'] },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'target.select': {
    title: 'Select active viewport target',
    summary: 'Switch the active viewport binding between Scene preview and Play target.',
    inputSchema: {
      type: 'object',
      required: ['targetId'],
      properties: {
        targetId: { type: 'string', minLength: 1 },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'scene.select': {
    title: 'Select scene entity',
    summary: 'Select and highlight one or more scene entities on the bound target.',
    inputSchema: {
      type: 'object',
      required: ['targetId', 'targetGeneration', 'entityId'],
      properties: {
        ...TARGET_PROPS,
        entityId: { type: 'string', minLength: 1, description: 'Entity ID returned by scene.tree.get or scene.pick.' },
        entityIds: { type: 'array', items: { type: 'string', minLength: 1 } },
        label: { type: 'string' },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-workspace-selection-stale', 'view-workspace-selection-invalid'],
  },
  'scene.pick': {
    title: 'Pick scene entity at viewport pixel',
    summary: 'Pick a scene entity at physical output pixels (x, y) using triangle granularity by default and update View selection (clears selection on sky/miss).',
    inputSchema: {
      type: 'object',
      required: ['targetId', 'targetGeneration', 'x', 'y'],
      properties: {
        ...TARGET_PROPS,
        x: { type: 'number', description: 'Output canvas pixel X coordinate (origin top-left).' },
        y: { type: 'number', description: 'Output canvas pixel Y coordinate (origin top-left).' },
        granularity: {
          type: 'string',
          enum: ['triangle', 'visible-entity'],
          description: 'Exact picking granularity (defaults to triangle). Direct target.pick defaults to bounds.',
        },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-workspace-selection-stale', 'view-workspace-selection-invalid'],
  },
  'scene.clear': {
    title: 'Clear scene selection',
    summary: 'Clear the current scene selection and entity highlight on the bound target.',
    inputSchema: {
      type: 'object',
      required: ['targetId', 'targetGeneration'],
      properties: { ...TARGET_PROPS },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    errors: ['view-workspace-selection-stale'],
  },
  'project.open': {
    title: 'Open project',
    summary: 'Open a ForgeAX project root in the shared View workspace.',
    inputSchema: {
      type: 'object',
      required: ['root'],
      properties: {
        root: { type: 'string', minLength: 1 },
        tabId: { type: 'string', enum: ['forgeax-user-workspace'] },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'project.close': {
    title: 'Close project',
    summary: 'Close the currently open project in the shared View workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1 },
        tabId: { type: 'string', enum: ['forgeax-user-workspace'] },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'project.reopen': {
    title: 'Reopen project',
    summary: 'Reopen the current or specified project root to recover a lost workspace target.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', minLength: 1 },
        tabId: { type: 'string', enum: ['forgeax-user-workspace'] },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'asset.open': {
    title: 'Open asset preview',
    summary: 'Open a Scene, Mesh, Material, Texture, Equirect, VFX, or read-only details asset in View by GUID.',
    inputSchema: {
      type: 'object',
      required: ['projectId', 'guid'],
      properties: {
        ...TARGET_PROPS,
        guid: { type: 'string', minLength: 1 },
        detailsOnly: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'history.list': {
    title: 'List operation history',
    summary: 'List recent Engine and View CLI operation receipts for the open project. Pass cursor or before with nextCursor to paginate older entries.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        before: { type: 'string', minLength: 1, description: 'Operation ID cursor (from previous nextCursor) to fetch older entries.' },
        cursor: { type: 'string', minLength: 1, description: 'Alias for before; pass the previous response nextCursor.' },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        items: { type: 'array', items: { type: 'object' } },
        nextCursor: { type: 'string' },
      },
    },
  },
  'history.get': {
    title: 'Get operation history entry',
    summary: 'Read full receipt details and artifacts for one recorded operation ID in the open project.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1 },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
  'history.artifact.read': {
    title: 'Read operation history artifact',
    summary: 'Read a persisted PNG or JSON artifact recorded under an operation history entry.',
    inputSchema: {
      type: 'object',
      required: ['id', 'artifact'],
      properties: {
        id: { type: 'string', minLength: 1 },
        artifact: { type: 'string', minLength: 1 },
        ...CONNECTION_PROP,
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
  },
});

function withWorkspaceContextFields(schema: JsonValue | undefined, operation: string): JsonValue {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object' };
  const record = schema as Record<string, JsonValue>;
  const rawProps = record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)
    ? { ...(record.properties as Record<string, JsonValue>) }
    : {};
  if (operation.startsWith('history.')) {
    delete rawProps.root;
  }
  if (!Object.hasOwn(rawProps, 'connectionId') && !operation.startsWith('run.') && !operation.startsWith('project.')) {
    rawProps.connectionId = CONNECTION_PROP.connectionId;
  }
  const { required: _origRequired, ...restRecord } = record;
  const required = Array.isArray(record.required)
    ? record.required.filter(field =>
      !(operation.startsWith('history.') && field === 'root')
      && field !== 'targetGeneration'
      && !((operation === 'play.ready' || operation === 'play.stop') && field === 'targetId'))
    : undefined;
  return {
    ...restRecord,
    type: typeof record.type === 'string' ? record.type : 'object',
    properties: rawProps,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

const ENGINE_FALLBACK_META: Readonly<Record<string, OperationMeta>> = Object.freeze({
  'project.list': { title: 'List projects', summary: 'List registered ForgeAX projects.', inputSchema: EMPTY_OBJECT_SCHEMA },
  'project.open': { title: 'Open project', summary: 'Open a ForgeAX project root in the workspace.', inputSchema: { type: 'object', required: ['root'], properties: { root: { type: 'string', minLength: 1 } } } },
  'project.close': { title: 'Close project', summary: 'Close the active ForgeAX project.', inputSchema: { type: 'object', properties: { projectId: { type: 'string', minLength: 1 } } } },
  'assets.list': { title: 'List assets', summary: 'List authored and cataloged assets in the open project.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'assets.thumbnails': { title: 'Read asset thumbnails', summary: 'Read or enqueue 128x128 PNG thumbnails for asset GUIDs.', inputSchema: { type: 'object', required: ['guids'], properties: { projectId: { type: 'string', minLength: 1 }, guids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 32 }, ...CONNECTION_PROP } } },
  'asset.inspect': { title: 'Inspect asset', summary: 'Inspect metadata, source publication, and facts for an asset or runtime handle GUID.', inputSchema: { type: 'object', required: ['guid'], properties: { guid: { type: 'string', minLength: 1 }, ...TARGET_PROPS } } },
  'asset.open': { title: 'Open asset preview', summary: 'Open an asset in the Scene or dedicated resource preview surface.', inputSchema: { type: 'object', required: ['guid'], properties: { guid: { type: 'string', minLength: 1 }, detailsOnly: { type: 'boolean' }, ...TARGET_PROPS } } },
  'asset.source.rebuild': { title: 'Rebuild asset source', summary: 'Rebuild a Pack source file in place and return updated inspection.', inputSchema: { type: 'object', properties: { guid: { type: 'string', minLength: 1 }, sourcePath: { type: 'string', minLength: 1 }, expectedRevision: { type: 'string' }, ...TARGET_PROPS } } },
  'asset.source.cold-cook': { title: 'Cold-cook asset source', summary: 'Cold-cook a Pack source file in place bypassing cache and return updated inspection.', inputSchema: { type: 'object', properties: { guid: { type: 'string', minLength: 1 }, sourcePath: { type: 'string', minLength: 1 }, expectedRevision: { type: 'string' }, ...TARGET_PROPS } } },
  'scene.tree.get': { title: 'Get scene tree', summary: 'Read the entity hierarchy of the active Scene or Play target.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'entity.inspect': { title: 'Inspect entity', summary: 'Read components, transforms, and asset references of an entity.', inputSchema: { type: 'object', required: ['entityId'], properties: { entityId: { type: 'string', minLength: 1 }, ...TARGET_PROPS } } },
  'entity.focus': { title: 'Focus entity', summary: 'Frame the active camera on an entity world AABB.', inputSchema: { type: 'object', required: ['entityId'], properties: { entityId: { type: 'string', minLength: 1 }, ...TARGET_PROPS } } },
  'entity.highlight': { title: 'Highlight entity', summary: 'Set or clear the entity selection highlight on a target.', inputSchema: { type: 'object', properties: { entityId: { type: 'string', minLength: 1 }, ...TARGET_PROPS } } },
  'play.start': { title: 'Start Play mode', summary: 'Start interactive Play execution for the open project.', inputSchema: { type: 'object', properties: { projectId: { type: 'string', minLength: 1 }, width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 }, ...CONNECTION_PROP } } },
  'play.ready': { title: 'Wait for Play ready', summary: 'Wait until the active Play target is ready and rendering.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'play.stop': { title: 'Stop Play mode', summary: 'Stop active Play execution and return to Scene editing.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'target.control': { title: 'Switch target control', summary: 'Switch Play control between game input (possess) and observer camera (eject).', inputSchema: { type: 'object', required: ['mode'], properties: { mode: { type: 'string', enum: ['game', 'preview', 'eject', 'possess'] }, ...TARGET_PROPS } } },
  'target.pick': { title: 'Pick entity (bounds)', summary: 'Pick an entity at backing pixel coordinates using fast bounds raycast (use scene.pick for triangle-level selection).', inputSchema: { type: 'object', required: ['x', 'y'], properties: { x: { type: 'number' }, y: { type: 'number' }, ...TARGET_PROPS } } },
  'preview.capture': { title: 'Capture preview PNG', summary: 'Capture a PNG frame from the addressed Scene, Play, or resource preview target.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'preview.resize': { title: 'Resize preview target', summary: 'Resize a preview surface to exact pixel dimensions.', inputSchema: { type: 'object', required: ['width', 'height'], properties: { width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 }, ...TARGET_PROPS } } },
  'preview.close': { title: 'Close preview target', summary: 'Close a resource preview target.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'camera.get': { title: 'Get camera state', summary: 'Read current camera pose and projection of a target.', inputSchema: { type: 'object', properties: { ...TARGET_PROPS } } },
  'camera.set': { title: 'Set camera pose', summary: 'Set camera position, target, or projection on a target.', inputSchema: { type: 'object', properties: { position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, fov: { type: 'number' }, ...TARGET_PROPS } } },
});

/** Resolve real summaries and JSON schemas from View metadata or installed Engine descriptors. */
export function resolveWorkspaceOperation(operation: string, toolApi?: ToolApi): WorkspaceOperation {
  const id = `view.workspace.${operation}`;
  const path = id.split('.');
  const owned = VIEW_OPERATION_META[operation];
  if (owned) {
    return {
      id,
      operation,
      path,
      title: owned.title ?? id,
      summary: owned.summary,
      inputSchema: owned.inputSchema,
      ...(owned.outputSchema === undefined ? {} : { outputSchema: owned.outputSchema }),
      ...(owned.errors === undefined ? {} : { errors: owned.errors }),
    };
  }
  const engineId = `engine.${operation}`;
  const engineRecord = toolApi?.describe(engineId, 'engine-workspace').find(record => record.callable)
    ?? toolApi?.describe(engineId, 'engine-workspace')[0];
  if (engineRecord) {
    const { descriptor } = engineRecord;
    return {
      id,
      operation,
      path,
      title: descriptor.title || id,
      summary: descriptor.summary || `Delegate ${operation} to the Engine workspace owner.`,
      inputSchema: withWorkspaceContextFields(descriptor.inputSchema, operation),
      outputSchema: descriptor.outputSchema ?? { type: 'object' },
      ...(descriptor.errors ? { errors: descriptor.errors } : {}),
    };
  }
  const fallback = ENGINE_FALLBACK_META[operation];
  if (fallback) {
    return {
      id,
      operation,
      path,
      title: fallback.title ?? id,
      summary: fallback.summary,
      inputSchema: fallback.inputSchema,
      outputSchema: fallback.outputSchema ?? { type: 'object' },
    };
  }
  return {
    id,
    operation,
    path,
    title: id,
    summary: `Workspace operation ${operation}.`,
    inputSchema: { type: 'object', properties: { ...TARGET_PROPS } },
    outputSchema: { type: 'object' },
  };
}
