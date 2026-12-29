import type { EngineWorkspaceRuntime, EngineWorkspacePreview, EngineWorkspacePlay, EngineWorkspaceProjectHandle, EngineWorkspaceCameraResult, PackDraftRequest, PackDraftReply } from '@forgeax/engine/app/workspace';
import type { ToolApi, ToolCallerIdentity } from '@forgeax/engine-tool-runtime';
import type { WorkspaceAsset, WorkspaceInspection, WorkspaceOpenRequest, WorkspaceSceneSelection, WorkspaceState, WorkspaceSummary, WorkspacePages, WorkspacePackReveal, WorkspacePreview, WorkspaceRequest, WorkspaceResourceOpen, WorkspaceTab } from './contract.ts';
import type { HostCallerIdentity, HostTransportServer } from '@forgeax/engine-devkit/host/transport';
import { workspaceDiagnosticRecord } from './command-error.ts';
import { randomUUID } from 'node:crypto';
import { runWorkspaceToolApi } from './tool-runtime.ts';
import { createPresentationRelay, isPresentationOperation } from './presentation.ts';
import {
  VIEW_DISPLAY_TAB_ID, VIEW_WORKSPACE_TAB_ID, VIEW_WORKSPACE_API_VERSION,
  VIEW_FILE_GET_SERVICE, VIEW_HTML_FILES_SERVICE, VIEW_PACK_SOURCES_SERVICE, VIEW_PACK_REVEAL_TOPIC, VIEW_PACK_REVEAL_SINGLE_TOPIC, VIEW_PACK_REVEAL_ACK_SERVICE, VIEW_WORKSPACE_SERVICES, VIEW_WORKSPACE_STATE_TOPIC, VIEW_WORKSPACE_OPERATIONS, VIEW_WORKSPACE_CORE_OPERATION_EFFECTS,
  assertWorkspaceRequest, cloneWorkspaceValue, requireWorkspaceString,
  serializeWorkspaceState, serializeWorkspaceAsset, serializeWorkspaceInspection,
  serializeWorkspaceOpenRequest, workspaceCapabilities, workspaceError,
  workspaceUiFingerprint,
} from './contract.ts';
import { createWorkspaceId } from './id.ts';
import { createRequestSharing } from './request-sharing.ts';
import {
  sceneTargetIds,
  isSceneWorkspaceAsset,
  isTypePreviewAsset,
  logResourceOpen,
  selectSceneWorkspacePreview,
  summarizeResourceAsset,
} from './resource-open.ts';
import { readWorkspaceFilePreview, listWorkspaceHtmlFiles } from './file-preview.ts';
import {
  isWorkspaceTargetRecoveryCode,
  resolveWorkspaceFailure,
  resolveWorkspaceReopenRoot,
} from './workspace-recovery.ts';

export type WorkspaceAuthorization = (input: { clientId: string; operation: string; request: Pick<WorkspaceRequest, 'operation' | 'args' | 'clientId'> & Partial<WorkspaceRequest>; caller?: ToolCallerIdentity; signal?: AbortSignal }) => boolean | Promise<boolean>;
export type WorkspaceCallContext = { signal?: AbortSignal; caller?: ToolCallerIdentity; clientId?: string; token?: string; requestId?: string };
export type PackSourceListing = { sources: readonly { sourcePath: string; revision?: string; packageId?: string; outputs: readonly { guid: string; kind: string; sourceKey?: string }[]; diagnostic?: { code: string; hint: string } }[]; hasMore: boolean };
export type BrokerOptions = { engine?: EngineWorkspaceRuntime; engineForCaller?: (caller?: ToolCallerIdentity, targetId?: string) => EngineWorkspaceRuntime | undefined; projectDocumentOwner?: () => string | undefined; toolApi?: ToolApi; display?: (caller?: ToolCallerIdentity) => { state?: string; occupancy?: Pick<WorkspaceTab, 'run' | 'target' | 'targetId'> | null } | undefined; accessToken?: string; authorize?: WorkspaceAuthorization; packSources?: (projectRoot: string, assetRoots: readonly string[]) => Promise<PackSourceListing> };
type Args = Record<string, unknown>;
type WorkspaceDomainResult = Partial<EngineWorkspaceCameraResult> & { assets?: WorkspaceAsset[]; inspection?: WorkspaceInspection; preview?: WorkspacePreview; asset?: WorkspaceAsset; target?: WorkspacePreview['target']; entityId?: string | null };

const ENGINE_SOURCE = 'engine-workspace';
const UI_OPERATIONS = Object.freeze<Record<string, (workspace: ViewWorkspaceBroker, args: Args, context: WorkspaceCallContext) => unknown>>({
  'summary.get': (workspace) => workspace.summary(),
  'pages.list': (workspace) => workspace.pages(),
  'pack.reveal': (workspace, args, context) => workspace.revealPack({
    projectId: requireWorkspaceString(args.projectId, 'projectId'),
    sourcePath: requireWorkspaceString(args.sourcePath, 'sourcePath'),
    ...(args.revision === undefined ? {} : { revision: requireWorkspaceString(args.revision, 'revision') }),
    ...(args.packageId === undefined ? {} : { packageId: requireWorkspaceString(args.packageId, 'packageId') }),
    ...(context.caller?.kind === 'frontend'
      ? { connectionId: workspace.resolvePageConnection(context.caller, args.connectionId) }
      : args.connectionId === undefined ? {} : { connectionId: requireWorkspaceString(args.connectionId, 'connectionId') }),
  }, context.signal),
  'target.select': (workspace, args) => workspace.selectTarget(args),
  'tabs.get': (workspace) => workspace.snapshot(),
  'tabs.select': (workspace, args) => workspace.selectTab(args),
  'scene.select': (workspace, args, context) => workspace.selectSceneEntity(args, context),
  'scene.pick': (workspace, args, context) => workspace.pickSceneEntity(args, context),
  'scene.clear': (workspace, args, context) => workspace.clearSceneSelection(args, context),
});
const PAGE_OPERATIONS = new Set([
  'tabs.get', 'tabs.select', 'target.select', 'scene.select', 'scene.pick', 'scene.clear',
  'asset.open', 'preview.close', 'play.start', 'play.ready', 'play.stop',
]);

/** View bindings and display snapshots. Engine owns all project and target resources. */
export class ViewWorkspaceBroker {
  private presentationTransfer: Promise<unknown> = Promise.resolve();
  private readonly resourceFlights = createRequestSharing();
  private resourceLifetime = new AbortController();
  private resourceBrowserGeneration = -1;
  private resourceCatalogEpoch = -1;
  private readonly resourceRequests = new Map<string, AbortController>();
  private readonly closingPreviews = new Set<string>();
  declare readonly engine: EngineWorkspaceRuntime | undefined;
  declare readonly engineForCaller: BrokerOptions['engineForCaller'];
  declare readonly projectDocumentOwner: BrokerOptions['projectDocumentOwner'];
  declare readonly caller: ToolCallerIdentity | undefined;
  declare readonly toolApi: ToolApi | undefined;
  declare readonly display: NonNullable<BrokerOptions['display']>;
  declare readonly accessToken: string;
  declare readonly authorize: WorkspaceAuthorization | undefined;
  declare readonly packSources: BrokerOptions['packSources'];
  declare selectedTabId: string;
  declare targetBinding: 'scene' | 'play';
  declare sceneTargetId: string | undefined;
  declare previewTargetId: string | undefined;
  declare playOwner: EngineWorkspacePlay | undefined;
  declare projectOwner: EngineWorkspaceProjectHandle | undefined;
  declare previewOwner: EngineWorkspacePreview | EngineWorkspacePlay | undefined;
  declare revision: number;
  declare listeners: Set<(state: WorkspaceState) => void>;
  declare assets: WorkspaceAsset[] | null;
  declare inspection: WorkspaceInspection | null;
  declare openRequest: WorkspaceOpenRequest | null;
  declare openRequestSequence: number;
  declare resourceOpens: Map<string, WorkspaceResourceOpen>;
  declare sceneSelection: WorkspaceSceneSelection | null;
  declare selectionAbort: AbortController | undefined;
  declare previewProjection: (WorkspacePreview & Pick<EngineWorkspacePreview, 'presentation'>) | null;
  declare workspaceTargetLost: boolean;
  declare catalogEpoch: number;
  declare thumbnailEpoch: number;
  declare disposing: boolean;
  declare publishFingerprint: string;
  declare readonly pageSessions: Map<string, { broker: ViewWorkspaceBroker; unsubscribe: () => void; unsubscribeProjectStatus: () => void }>;
  declare projectDocumentOwnerId: string | undefined;
  declare transport?: HostTransportServer;
  declare presentation?: ReturnType<typeof createPresentationRelay>;
  declare readonly pendingReveals: Map<string, { connectionId: string; projectId: string; sourcePath: string; revision: string; singleOutputGuid?: string; fallbackTried?: boolean; settle: (value: unknown) => void }>;
  constructor({ engine, engineForCaller, projectDocumentOwner, toolApi, display = () => undefined, accessToken = randomUUID(), authorize, packSources }: BrokerOptions = {}, caller?: ToolCallerIdentity) {
    this.engine = engine;
    this.engineForCaller = engineForCaller;
    this.projectDocumentOwner = projectDocumentOwner;
    this.caller = caller;
    this.toolApi = toolApi;
    this.display = display;
    this.accessToken = accessToken;
    this.authorize = authorize;
    this.packSources = packSources;
    this.selectedTabId = VIEW_WORKSPACE_TAB_ID;
    this.targetBinding = 'scene';
    this.sceneTargetId = undefined;
    this.playOwner = undefined;
    this.revision = 0;
    this.listeners = new Set<(state: WorkspaceState) => void>();
    this.assets = null;
    this.inspection = null;
    this.openRequest = null;
    this.openRequestSequence = 0;
    this.resourceOpens = new Map();
    this.sceneSelection = null;
    this.selectionAbort?.abort();
    this.previewProjection = null;
    this.projectOwner = undefined;
    this.previewOwner = undefined;
    this.workspaceTargetLost = false;
    this.catalogEpoch = -1;
    this.thumbnailEpoch = -1;
    this.disposing = false;
    this.publishFingerprint = '';
    this.pageSessions = new Map();
    this.projectDocumentOwnerId = undefined;
    this.pendingReveals = new Map();
  }

  get project() { return this.engine?.project?.project ?? null; }
  get projectStatus() { return this.engine?.projectStatus; }
  get projectTarget() {
    const status = this.projectStatus;
    if (status?.phase !== 'running') return null;
    const target = status.target;
    if (target.generation !== undefined) return target;
    const matching = this.previews().find((preview) => preview.target.targetId === target.targetId)
      ?? (this.engine?.preview?.target.targetId === target.targetId ? this.engine.preview : undefined);
    return matching?.target.generation !== undefined
      ? { ...target, generation: matching.target.generation }
      : target;
  }
  get preview() { this.syncBindings(); return this.previewProjection; }

  previews() { return this.engine?.previews ?? (this.engine?.preview ? [this.engine.preview] : []); }
  classifiedPreviews() {
    return this.previews().map((preview) => ({
      target: preview.target,
      asset: this.hydrateAsset(preview.asset),
    }));
  }
  scenePreview() {
    const live = this.previews();
    const selected = selectSceneWorkspacePreview(this.classifiedPreviews(), this.sceneTargetId);
    if (!selected) return undefined;
    return live.find((preview) => String(preview.target.targetId) === String(selected.target.targetId));
  }
  boundTarget() {
    if (this.targetBinding === 'play') {
      const play = this.engine?.play;
      return play?.phase === 'running' ? play : undefined;
    }
    return this.previews().find(preview => preview.target.targetId === this.previewTargetId) ?? this.scenePreview();
  }
  hydrateAsset(asset: WorkspaceAsset | null | undefined) {
    if (!asset?.guid) return asset ?? null;
    if (asset.kind) return asset;
    const catalog = Array.isArray(this.assets)
      ? this.assets.find((entry) => entry.guid === asset.guid)
      : undefined;
    if (!catalog?.kind) return asset;
    return { ...asset, kind: catalog.kind, name: asset.name ?? catalog.name };
  }
  selectTarget({ targetId }: Args = {}) {
    if (targetId === this.engine?.play?.target.targetId) this.targetBinding = 'play';
    else {
      const preview = this.previews().find((entry) => entry.target.targetId === targetId);
      if (!preview) throw workspaceError('view-workspace-target-mismatch', 'An existing preview or Play target', 'Refresh tabs.get.');
      this.targetBinding = 'scene';
      this.previewTargetId = targetId as string;
      if (isSceneWorkspaceAsset(this.hydrateAsset(preview.asset))) this.sceneTargetId = String(targetId);
    }
    this.changed();
    return this.snapshot();
  }
  syncBindings() {
    const status = this.projectStatus;
    const browserGeneration = status && status.phase !== 'preparing' ? status.browserGeneration ?? 0 : 0;
    const sameProject = this.projectOwner === this.engine?.project;
    const replaced = !sameProject || this.resourceBrowserGeneration !== browserGeneration;
    if (replaced || this.resourceCatalogEpoch !== this.catalogEpoch) {
      if (replaced && this.resourceBrowserGeneration !== -1) {
        if (!sameProject) {
          this.resourceOpens.clear();
          this.openRequest = null;
        } else {
          // Hot-reload of the same project retires preview targets but keeps open
          // resource tab identity metadata so tab titles do not collapse to generic labels.
          for (const [kind, entry] of this.resourceOpens) {
            if (entry.preview || entry.pending) {
              this.resourceOpens.set(kind, {
                asset: entry.asset,
                ...(entry.detailsOnly ? { detailsOnly: true } : {}),
                ...(entry.requestId ? { requestId: entry.requestId } : {}),
                ...(entry.sequence !== undefined ? { sequence: entry.sequence } : {}),
              });
            }
          }
          if (this.openRequest?.preview) {
            const { preview: _retiredPreview, target: _retiredTarget, ...retained } = this.openRequest;
            this.openRequest = retained;
          }
        }
      }
      if (sameProject && status?.phase === 'running' && this.resourceBrowserGeneration !== -1 && this.resourceBrowserGeneration !== browserGeneration) {
        this.workspaceTargetLost = false;
      }
      this.resourceLifetime.abort();
      this.resourceLifetime = new AbortController();
      this.resourceFlights.fence();
      this.resourceRequests.clear();
      this.resourceBrowserGeneration = browserGeneration;
      this.resourceCatalogEpoch = this.catalogEpoch;
    }
    if (this.playOwner !== this.engine?.play) {
      this.playOwner = this.engine?.play;
      this.targetBinding = this.playOwner ? 'play' : 'scene';
      if (!this.playOwner) this.previewTargetId = this.scenePreview()?.target.targetId;
    }
    if (this.projectOwner !== this.engine?.project) {
      this.projectOwner = this.engine?.project;
      this.assets = null;
      this.inspection = null;
      this.openRequest = null;
      this.openRequestSequence = 0;
      this.resourceOpens = new Map();
      this.sceneTargetId = undefined;
      this.sceneSelection = null;
    this.selectionAbort?.abort();
    }
    if (this.previewOwner !== this.boundTarget()) {
      this.previewOwner = this.boundTarget();
      this.sceneSelection = null;
    this.selectionAbort?.abort();
      this.previewProjection = this.previewOwner ? {
        target: this.previewOwner.target, asset: this.previewOwner.asset,
        presentation: this.previewOwner.presentation,
        assetBinding: this.previewOwner.assetBinding,
      } : null;
    }
  }

  summary(): WorkspaceSummary {
    const project = this.project;
    const previews = this.previews();
    const projectTarget = this.projectTarget;
    const active = [
      ...(projectTarget ? [{ target: projectTarget, role: 'project' as const }] : []),
      ...(this.engine?.play ? [{ target: this.engine.play.target, role: 'play' as const }] : []),
    ];
    const targets = [...active, ...previews.slice(0, Math.max(0, 16 - active.length))
      .map(preview => ({ target: preview.target, role: 'preview' as const }))];
    return {
      revision: this.revision,
      project: project ? { id: project.id, root: project.root, name: project.name } : null,
      projectPhase: this.projectStatus?.phase ?? null,
      browserGeneration: this.projectStatus && this.projectStatus.phase !== 'preparing'
        ? this.projectStatus.browserGeneration ?? null : null,
      targets: targets.map(({ target, role }) => ({
        targetId: target.targetId, ...(target.generation === undefined ? {} : { generation: target.generation }), role,
      })),
      hasMoreTargets: active.length + previews.length > 16,
    };
  }

  pages(): WorkspacePages {
    const entries = this.pageConnections();
    return { pages: entries.slice(0, 16).map(([connectionId, page]) => ({ connectionId, ...page.broker.summary() })),
      hasMorePages: entries.length > 16 };
  }

  pageConnections() {
    return [...this.pageSessions.entries()].filter(([connectionId, page]) => page.broker.caller?.connectionId === connectionId);
  }

  private snapshotPlay(): WorkspaceState['play'] {
    const play = this.engine?.play;
    if (!play) return null;
    return {
      target: play.target,
      phase: play.phase,
      ...(play.failure === undefined ? {} : { failure: cloneWorkspaceValue(play.failure) }),
    };
  }

  snapshot(): WorkspaceState {
    this.syncBindings();
    const display = this.display?.();
    const status = this.projectStatus;
    const ownerConnectionId = this.projectDocumentOwner?.();
    const mayPresentProjectDocument = ownerConnectionId === undefined || this.caller?.connectionId === ownerConnectionId;
    return serializeWorkspaceState({
      revision: this.revision, selectedTabId: this.selectedTabId,
      tabs: [
        { tabId: VIEW_DISPLAY_TAB_ID, kind: 'display', selected: this.selectedTabId === VIEW_DISPLAY_TAB_ID,
          state: display?.state, run: display?.occupancy?.run, target: display?.occupancy?.target,
          targetId: display?.occupancy?.targetId },
        { tabId: VIEW_WORKSPACE_TAB_ID, kind: 'workspace', selected: this.selectedTabId === VIEW_WORKSPACE_TAB_ID,
          state: this.previewProjection ? 'previewing' : this.project ? 'project-open' : 'empty',
          ...(this.previewProjection?.target ?? this.projectTarget ? { target: this.previewProjection?.target ?? this.projectTarget } : {}) },
      ],
      project: this.project, projectTarget: this.projectTarget,
      projectDocumentPresentation: mayPresentProjectDocument ? 'presenter' : 'observer',
      projectStatus: status ?? null,
      projectDocument: status && status.phase !== 'preparing' ? status.document ?? null : null,
      ...(status === undefined ? {} : { projectPhase: status.phase }),
      ...(status === undefined || status.phase === 'preparing' ||
        status.phase === 'failed' && status.browserGeneration === undefined
        ? {} : { browserGeneration: status.browserGeneration }),
      assets: this.assets,
      ...(this.catalogEpoch < 0 ? {} : { catalogEpoch: this.catalogEpoch }),
      ...(this.thumbnailEpoch < 0 ? {} : { thumbnailEpoch: this.thumbnailEpoch }),
      preview: this.previewProjection && { ...this.previewProjection, target: this.boundTarget()!.target, asset: this.hydrateAsset(this.previewProjection.asset), assetBinding: this.boundTarget()!.assetBinding },
      scenePreview: this.scenePreview() ? { target: this.scenePreview()!.target, asset: this.hydrateAsset(this.scenePreview()!.asset), assetBinding: this.scenePreview()!.assetBinding } : null,
      previews: this.previews().map(preview => ({ target: preview.target, asset: this.hydrateAsset(preview.asset), assetBinding: preview.assetBinding })),
      play: this.snapshotPlay(),
      targetBinding: this.targetBinding,
      inspection: this.inspection,
      openRequest: this.openRequest,
      resourceOpens: Object.fromEntries(this.resourceOpens),
      sceneSelection: this.sceneSelection,
      workspaceTargetLost: this.workspaceTargetLost,
    });
  }

  changed(force = false) {
    const current = this.snapshot();
    const fingerprint = workspaceUiFingerprint(current);
    if (!force && fingerprint === this.publishFingerprint) return;
    const state = { ...current, revision: ++this.revision };
    this.publishFingerprint = fingerprint;
    for (const listener of this.listeners) { try { listener(state); } catch { /* UI observers do not own operations. */ } }
    if (force) {
      for (const session of this.pageSessions.values()) session.broker.changed(true);
    }
  }
  subscribe(listener: (state: WorkspaceState) => void) {
    this.listeners.add(listener);
    const state = this.snapshot();
    this.publishFingerprint ||= workspaceUiFingerprint(state);
    listener(state);
    return () => this.listeners.delete(listener);
  }
  capabilities() {
    const descriptions = this.toolApi?.list().filter(record => record.callable && (record.owner.sourceId === ENGINE_SOURCE || record.descriptor.id.startsWith('view.display.')))
      .map(record => ({ id: record.descriptor.id.replace(/^(engine|view)\./, ''), path: record.descriptor.path, title: record.descriptor.title, summary: record.descriptor.summary, inputSchema: record.descriptor.inputSchema, outputSchema: record.descriptor.outputSchema })) ?? [];
    const operations = [...Object.keys(UI_OPERATIONS), ...(this.presentation ? Object.keys(VIEW_WORKSPACE_CORE_OPERATION_EFFECTS).filter(isPresentationOperation) : []), ...descriptions.map(item => item.id)]
      .filter(id => VIEW_WORKSPACE_OPERATIONS.includes(id));
    return { ...workspaceCapabilities({ ready: !!this.engine && !this.disposing, headed: this.projectTarget?.headed === true, operations }), descriptions };
  }
  async authorizeRequest(request: WorkspaceRequest, caller?: ToolCallerIdentity) {
    if (this.disposing) throw workspaceError('view-workspace-stopping', 'View bindings to remain available', 'Reconnect to the backend.');
    if (request.token !== this.accessToken || (this.authorize && !await this.authorize({ clientId: request.clientId, operation: request.operation, request, caller }))) {
      throw workspaceError('view-workspace-unauthorized', 'an authorized workspace connection', 'Connect with the issued token.', { clientId: request.clientId });
    }
  }
  async call(rawRequest: unknown, { signal, caller }: WorkspaceCallContext = {}): Promise<unknown> {
    const request = assertWorkspaceRequest(rawRequest);
    if (request.operation === 'project.present' && this.transport) {
      await this.authorizeRequest(request, caller);
      const connectionId = this.resolvePageConnection(caller, request.args.connectionId);
      const transfer = this.presentationTransfer.catch(() => {}).then(async () => {
        const previous = this.projectDocumentOwnerId;
        if (previous !== connectionId && previous && this.pageSessions.has(previous)) {
          if (!this.presentation) throw workspaceError('view-presentation-unavailable', 'a live presentation provider', 'Reconnect View.');
          try { await this.presentation.call('presentation.document.release', { connectionId: previous }, undefined, signal); }
          catch (error) { if (this.pageSessions.has(previous)) throw error; }
        }
        if (signal?.aborted) throw signal.reason;
        const page = this.pageSessions.get(connectionId);
        if (!page || page.broker.caller?.sourceId !== 'view-frontend')
          throw workspaceError('view-page-gone', 'a live top-level View document', 'Reconnect View.');
        this.projectDocumentOwnerId = connectionId;
        for (const candidate of new Set([...this.pageSessions.values()].map(item => item.broker))) candidate.changed();
        return page.broker.snapshot();
      });
      this.presentationTransfer = transfer;
      return transfer;
    }
    if (isPresentationOperation(request.operation)) {
      await this.authorizeRequest(request, caller);
      if (!this.presentation) throw workspaceError('view-presentation-unavailable', 'an installed presentation transport', 'Connect the View frontend.');
      const state = await this.presentation.call(request.operation, request.args, caller, signal);
      const page = this.pageSessions.get(state.connectionId);
      if (!page) throw workspaceError('view-page-gone', 'the selected View document to remain connected', 'Read pages.list before retrying.');
      return { ...state, workspace: page.broker.summary() };
    }
    if (request.operation === 'pages.list' || request.operation === 'pack.reveal') {
      await this.authorizeRequest(request, caller);
      return UI_OPERATIONS[request.operation](this, request.args, { signal, caller, clientId: request.clientId });
    }
    if(request.operation.startsWith('history.')&&this.transport){
      await this.authorizeRequest(request,caller);
      const id=this.resolvePageConnection(caller,request.args.connectionId);
      const page=this.pageSessions.get(id)!;
      const {connectionId:_connection,...args}=request.args;
      return page.broker.call({...request,args},{signal,caller});
    }
    const page = caller?.connectionId && this.pageSessions.get(caller.connectionId);
    if (page) {
      if (caller?.connectionId !== page.broker.caller?.connectionId && this.engineForCaller?.(caller) !== page.broker.engine)
        throw workspaceError('view-page-gone', 'the embedded document to retain its admitted Engine runtime', 'Reconnect the current project document.');
      return page.broker.call(rawRequest, { signal, caller });
    }
    await this.authorizeRequest(request, caller);
    if (PAGE_OPERATIONS.has(request.operation) && this.pageSessions.size > 0) {
      const { connectionId, ...restArgs } = request.args;
      if (connectionId !== undefined) {
        const id = this.resolvePageConnection(caller, connectionId);
        return this.pageSessions.get(id)!.broker.call({ ...request, args: restArgs }, { signal, caller });
      }
      const pages = this.pageConnections();
      if (pages.length !== 1) throw workspaceError('view-page-ambiguous',
        'one View page for this page operation', 'Select the exact View page before retrying.');
      return pages[0]![1].broker.call(request, { signal, caller });
    }
    const ui = UI_OPERATIONS[request.operation];
    if (ui) return ui(this, request.args, { signal, caller, clientId: request.clientId });
    if (request.operation === 'project.reopen') {
      return this.reopenProject(request.args, {
        signal,
        caller,
        clientId: request.clientId,
        token: request.token,
        requestId: request.requestId,
      });
    }
    return this.invoke(request.operation, request.args, { signal, caller, clientId: request.clientId, token: request.token, requestId: request.requestId });
  }
  async invoke(operation: string, args: Args = {}, context: WorkspaceCallContext = {}): Promise<unknown> {
    const knownAsset = operation === 'asset.open' ? this.assets?.find(entry => entry.guid === args.guid) : undefined;
    if (operation === 'asset.open' && args.detailsOnly !== true && (!knownAsset || isTypePreviewAsset(knownAsset))) {
      this.syncBindings();
      if (!this.assets && this.project && this.toolApi?.describe('engine.assets.list', ENGINE_SOURCE).some(item => item.callable)) await this.invokeDomain('assets.list', { projectId: args.projectId }, context);
      const asset = this.assets?.find(entry => entry.guid === args.guid) ?? knownAsset;
      if (asset && isTypePreviewAsset(asset) && asset.previewable !== false) return this.openResourceAsset(asset, args, context);
    }
    if (operation !== 'preview.close') return this.invokeDomain(operation, args, context);
    const id = String(args.targetId);
    this.closingPreviews.add(id);
    try { return await this.invokeDomain(operation, args, context); }
    finally { this.closingPreviews.delete(id); }
  }
  private openResourceAsset(asset: WorkspaceAsset, args: Args, context: WorkspaceCallContext) {
    const project = this.engine?.project;
    const projectTarget = this.projectTarget ?? undefined;
    if (!project || args.projectId !== project.project.id || this.workspaceTargetLost || project.status.phase !== 'running')
      return Promise.reject(workspaceError('view-workspace-project-stale', 'The current project', 'Refresh tabs.get.'));
    const activePlayTarget = this.engine?.play?.target;
    const addressedFromPlay =
      args.targetId !== undefined &&
      activePlayTarget?.targetId !== undefined &&
      args.targetId === activePlayTarget.targetId;
    if (args.targetId !== undefined && args.targetId !== projectTarget?.targetId && !addressedFromPlay)
      return Promise.reject(workspaceError('view-workspace-target-mismatch', 'The current project target', 'Refresh tabs.get.'));
    const effectiveArgs: Args = addressedFromPlay
      ? {
          ...args,
          ...(projectTarget?.targetId === undefined ? {} : { targetId: projectTarget.targetId }),
          ...(projectTarget?.generation === undefined ? {} : { targetGeneration: projectTarget.generation }),
        }
      : args;
    if (addressedFromPlay && projectTarget?.targetId === undefined) {
      delete effectiveArgs.targetId;
      delete effectiveArgs.targetGeneration;
    }
    const addressed = this.scenePreview()?.target ?? projectTarget;
    const suppliedTarget = [addressed, projectTarget].find(target => target && target.targetId === (effectiveArgs.targetId ?? projectTarget?.targetId)
      && (effectiveArgs.targetGeneration === undefined || target.generation === effectiveArgs.targetGeneration));
    if (effectiveArgs.targetGeneration !== undefined && !suppliedTarget)
      return Promise.reject(workspaceError('view-workspace-target-mismatch', 'The current project target generation', 'Refresh tabs.get.'));
    const lifetime = this.resourceLifetime.signal;
    const key = JSON.stringify([project.project.id, projectTarget?.targetId, this.resourceBrowserGeneration, asset.guid, this.catalogEpoch]);
    return this.resourceFlights.read(key, async sharedSignal => {
      const request = new AbortController();
      this.resourceRequests.get(asset.kind)?.abort();
      this.resourceRequests.set(asset.kind, request);
      const signal = AbortSignal.any([sharedSignal, lifetime, request.signal]);
      const requestId = context.requestId ?? createWorkspaceId('open');
      const current = () => !signal.aborted && !this.disposing && this.engine?.project === project;
      const started = performance.now();
      const trace = (stage: string, extra: Args = {}) => logResourceOpen('timing', { requestId, stage, at: Date.now(), elapsedMs: Math.round(performance.now() - started), ...extra });
      const publish = (phase: 'opening' | 'failed', failure?: WorkspaceOpenRequest['failure']) => {
        this.openRequest = { requestId, sequence: ++this.openRequestSequence, asset, phase, ...(failure ? { failure } : {}) };
        this.resourceOpens.set(asset.kind, { ...(this.resourceOpens.get(asset.kind) ?? { asset }), pending: this.openRequest });
        this.changed();
      };
      try {
        signal.throwIfAborted();
        const retained = this.resourceOpens.get(asset.kind);
        let existing = retained?.preview
          ? [...this.previews()].reverse().find(preview => retained.preview!.target.targetId === preview.target.targetId && retained.preview!.target.generation === preview.target.generation && retained.asset.guid === asset.guid && retained.catalogEpoch === this.catalogEpoch && preview.asset?.guid === asset.guid && !this.closingPreviews.has(preview.target.targetId)
            && (!projectTarget || preview.target.sessionId === projectTarget.sessionId))
          : undefined;
        if (existing?.assetBinding?.publication && this.toolApi?.describe('engine.asset.inspect', ENGINE_SOURCE).some(record => record.callable)) {
          const inspected = await this.invokeDomain('asset.inspect', { projectId: project.project.id, guid: asset.guid,
            ...(effectiveArgs.targetId === undefined ? {} : { targetId: effectiveArgs.targetId }),
            ...(effectiveArgs.targetGeneration === undefined ? {} : { targetGeneration: effectiveArgs.targetGeneration }),
          }, { ...context, signal }) as WorkspaceDomainResult;
          signal.throwIfAborted();
          if (!current()) throw new DOMException('Resource open became stale', 'AbortError');
          const publication = inspected.inspection?.source?.publication ?? inspected.inspection?.publication;
          const bound = existing.assetBinding?.publication;
          if (publication && (!bound || (['schemaVersion', 'sourcePath', 'sourceRevision', 'generation', 'digest', 'outputSetDigest'] as const)
            .some(key => publication[key] !== bound[key]))) existing = undefined;
        }
        if (existing) {
          this.recordOpenRequest({ requestId, result: { preview: { target: existing.target, asset, assetBinding: existing.assetBinding } }, guid: asset.guid });
          this.changed();
          trace('reused', { targetId: existing.target.targetId });
          return this.snapshot();
        }
        publish('opening');
        trace('opening');
        trace('engine-operation-start');
        const result = await this.invokeDomain('asset.open', effectiveArgs, { ...context, requestId, signal }, false) as WorkspaceDomainResult;
        trace('engine-operation-end');
        signal.throwIfAborted();
        if (!current()) throw new DOMException('Resource open became stale', 'AbortError');
        const preview = result.preview;
        if (!preview) throw workspaceError('view-preview-target-unavailable', 'The admitted resource target', 'Refresh tabs.get.');
        this.recordOpenRequest({ requestId, result: { preview: { target: preview.target, asset, assetBinding: preview.assetBinding } }, guid: asset.guid });
        this.changed();
        trace('target-admitted', { targetId: preview.target.targetId });
        return this.snapshot();
      } catch (error) {
        if (current()) {
          const failure = resolveWorkspaceFailure(error);
          publish('failed', { code: failure.code ?? 'view-resource-open-failed', expected: failure.expected ?? 'The asset preview to open', hint: failure.hint ?? (error instanceof Error ? error.message : String(error)) });
          trace('failed');
        } else if (this.engine?.project === project) {
          if (this.openRequest?.requestId === requestId) this.openRequest = null;
          const entry = this.resourceOpens.get(asset.kind);
          if (entry?.pending?.requestId === requestId) {
            if (entry.preview) { const { pending: _pending, ...accepted } = entry; this.resourceOpens.set(asset.kind, accepted); }
            else this.resourceOpens.delete(asset.kind);
          }
          this.changed();
        }
        throw error;
      } finally {
        if (this.resourceRequests.get(asset.kind) === request) this.resourceRequests.delete(asset.kind);
      }
    }, context.signal);
  }
  private async invokeDomain(operation: string, args: Args = {}, { signal, caller, clientId = 'view-owner', token, requestId }: WorkspaceCallContext = {}, publishOpen = true): Promise<unknown> {
    const requestedAsset = operation === 'asset.open' ? this.assets?.find(asset => asset.guid === args.guid) : undefined;
    if (operation === 'asset.open' && (args.detailsOnly === true || requestedAsset?.previewable === false
      || (requestedAsset && !isSceneWorkspaceAsset(requestedAsset) && !isTypePreviewAsset(requestedAsset)))) {
      const result = await this.invoke('asset.inspect', args, { signal, caller, clientId, token, requestId });
      this.recordOpenRequest({ requestId, result: result as WorkspaceDomainResult, guid: args.guid, detailsOnly: true });
      this.changed();
      return this.snapshot();
    }
    caller ??= this.caller;
    const { tabId, ...input } = args;
    if (tabId !== undefined) this.assertWorkspaceTab(tabId);
    const presentation = operation.startsWith('display.');
    const history = operation.startsWith('history.');
    if (history) {
      if (!this.project) throw workspaceError('view-history-project-required', 'an open project', 'Open the project whose Engine operation history you want to read.');
      input.root = this.project.root;
      if (operation === 'history.list' && input.before === undefined && typeof input.cursor === 'string') {
        input.before = input.cursor;
      }
      delete input.cursor;
      delete input.targetId;
      delete input.targetGeneration;
    }
    const catalogue = ['project.list', 'project.register', 'project.browse'].includes(operation);
    const id = `${presentation ? 'view' : 'engine'}.${operation}`;
    const sourceId = presentation ? 'view-backend' : ENGINE_SOURCE;
    if ((operation === 'play.ready' || operation === 'play.stop') && this.engine?.play?.target) {
      if (input.targetId === undefined) input.targetId = this.engine.play.target.targetId;
      if (input.targetGeneration === undefined && input.targetId === this.engine.play.target.targetId && this.engine.play.target.generation !== undefined) {
        input.targetGeneration = this.engine.play.target.generation;
      }
    } else if (operation === 'play.stop' && input.targetId === undefined && !this.engine?.play?.target) {
      return this.snapshot();
    } else if (this.caller && !catalogue && !presentation && !history && !operation.startsWith('run.') && !operation.startsWith('play.') && input.targetId === undefined && this.projectTarget) {
      input.targetId = this.projectTarget.targetId;
    }
    if (!catalogue && !presentation && !history && !operation.startsWith('run.')
      && typeof input.targetId === 'string' && input.targetGeneration === undefined) {
      const liveTarget = [...this.previews(), this.engine?.play]
        .find(entry => entry?.target.targetId === input.targetId && entry?.target.generation !== undefined)?.target;
      if (liveTarget?.generation !== undefined) input.targetGeneration = liveTarget.generation;
    }
    const owner = this.toolApi?.describe(id, sourceId).find(record => record.callable)?.owner;
    if (!owner) throw workspaceError('view-workspace-operation-unavailable', `Engine operation ${operation} to be installed`, 'Enable the Engine capability; UI plugins do not provide domain APIs.', { operation });
    const draftRequest = operation === 'asset.source.draft' ? input.request as PackDraftRequest | undefined : undefined;
    if (operation !== 'asset.source.draft') this.syncBindings();
    if (operation === 'asset.source.draft' && draftRequest?.action === 'generate' &&
      this.sceneSelection?.targetId === input.previewTargetId) {
      this.selectionAbort?.abort();
      this.sceneSelection = null;
      this.changed();
    }
    const play = this.engine?.play;
    if (operation === 'play.stop' && this.targetBinding === 'play' && play &&
      input.targetId === play.target.targetId && input.targetGeneration === play.target.generation) {
      // Revoke Game panel observations before Engine closes their command channel.
      // Keep the presented Play owner and its iframe until the cleanup ACK arrives.
      this.targetBinding = 'scene';
      this.previewTargetId = this.scenePreview()?.target.targetId;
      this.changed();
    }
    const requestedPreview = [...this.previews(), this.engine?.play].find(preview => preview?.target.targetId === input.targetId);
    const terminal = await this.toolApi!.run<WorkspaceDomainResult>(
      id,
      presentation || history ? input : { ...input, clientId },
      { sourceId, providerId: owner.providerId, generation: owner.generation, caller, signal },
    ).terminal;
    if (terminal.outcome === 'failed') {
      const resolved = resolveWorkspaceFailure(terminal.failure);
      const addressesWorkspace = !operation.startsWith('play.') && (input.targetId === undefined ||
        [this.projectTarget, this.scenePreview()?.target].some(target => target &&
          target.targetId === input.targetId &&
          (input.targetGeneration === undefined || target.generation === input.targetGeneration)));
      if (isWorkspaceTargetRecoveryCode(resolved.code) && addressesWorkspace) {
        this.workspaceTargetLost = true;
      }
      // Engine can revoke a target before its asynchronous close completes and
      // publishes state. Reconcile the actual binding before returning a late
      // query failure, so observers can revoke their obsolete requests.
      this.changed();
      throw workspaceError(resolved.code, resolved.expected, resolved.hint, resolved.detail);
    }
    signal?.throwIfAborted();
    const result = terminal.result;
    if (catalogue) return cloneWorkspaceValue(result);
    // Draft deltas have their own event stream; dragging must not copy the Catalog or workspace.
    if (operation === 'asset.source.draft') {
      const reply = result as unknown as PackDraftReply;
      if (draftRequest?.action === 'generate' && 'preview' in reply && reply.preview === 'ready' && !reply.error) {
        this.changed();
      }
      return cloneWorkspaceValue(result);
    }
    if (Array.isArray(result?.assets)) {
      const runtimeEntries = (this.assets ?? []).filter(asset => asset.guid.startsWith('runtime:'));
      const catalogAssets = result.assets.map(asset => serializeWorkspaceAsset({ ...asset, ...(asset.ddc || !asset.cookReceiptUrl ? {} : { ddc: { receiptUrl: asset.cookReceiptUrl } }) }));
      const known = new Set(catalogAssets.map(asset => asset.guid));
      this.assets = [...catalogAssets, ...runtimeEntries.filter(asset => !known.has(asset.guid))];
    }
    let mergedRuntimeAssets = false;
    if (operation === 'entity.inspect' && result && typeof result === 'object' && 'assetReferences' in result) {
      const refs = (result as { assetReferences?: { references?: readonly { status?: string; guid?: string; kind?: string; handle?: number }[] } }).assetReferences?.references;
      if (Array.isArray(refs) && refs.length > 0) {
        const current = this.assets ? [...this.assets] : [];
        const known = new Set(current.map(asset => asset.guid));
        for (const ref of refs) {
          if (ref.status !== 'resolved' || typeof ref.guid !== 'string' || !ref.guid.startsWith('runtime:') || known.has(ref.guid)) continue;
          const kind = typeof ref.kind === 'string' && ref.kind ? ref.kind : 'mesh';
          const label = ref.handle !== undefined ? `Runtime ${kind} #${ref.handle}` : `Runtime ${kind}`;
          current.push(serializeWorkspaceAsset({ guid: ref.guid, kind, name: label, previewable: true }));
          known.add(ref.guid);
          mergedRuntimeAssets = true;
        }
        if (mergedRuntimeAssets) this.assets = current;
      }
    }
    if (result?.inspection) this.inspection = serializeWorkspaceInspection(result.inspection);
    if (operation === 'preview.close') {
      for (const [kind, entry] of this.resourceOpens) if (entry.preview?.target.targetId === input.targetId) this.resourceOpens.delete(kind);
      if (this.openRequest?.preview?.target.targetId === input.targetId) this.openRequest = null;
    }
    if (operation === 'asset.open') this.bindOpenedAsset(result, input.guid);
    if (operation === 'preview.close' && input.targetId != null && String(input.targetId) === this.sceneTargetId) {
      this.sceneTargetId = undefined;
    }
    this.syncBindings();
    if (operation === 'asset.open' && publishOpen) this.recordOpenRequest({ requestId, result, guid: input.guid });
    if ((operation.startsWith('camera.') || operation === 'target.control') && this.previewProjection && this.boundTarget() === requestedPreview) {
      this.previewProjection.camera = result?.camera;
      this.previewProjection.cameraVersion = result?.version;
      this.previewProjection.interaction = result?.interaction ?? null;
    }
    if (operation === 'viewport.output.set') {
      this.changed(true);
    } else if (mergedRuntimeAssets || (!history && !operation.startsWith('preview.lighting.') && !['scene.tree.get', 'entity.inspect', 'workspace.get', 'preview.capture', 'preview.texture.get', 'preview.material.get', 'preview.display.get', 'viewport.output.get', 'assets.thumbnails'].includes(operation))) {
      this.changed();
    }
    if (operation === 'asset.open' && !publishOpen) return cloneWorkspaceValue(result);
    if (['project.open', 'project.close', 'project.reopen', 'asset.open', 'preview.close', 'camera.abort', 'play.start', 'play.ready', 'play.stop'].includes(operation)) {
      if (operation === 'project.open' || operation === 'project.reopen') this.workspaceTargetLost = false;
      if (operation === 'play.stop' && this.projectStatus?.phase === 'running' && this.projectTarget) this.workspaceTargetLost = false;
      return this.snapshot();
    }
    if (operation.startsWith('camera.')) return { ...cloneWorkspaceValue(result), apiVersion: VIEW_WORKSPACE_API_VERSION, target: requestedPreview?.target };
    if (operation === 'assets.list') return { ...cloneWorkspaceValue(result), assets: this.assets };
    return cloneWorkspaceValue(result);
  }
  assertWorkspaceTab(tabId: unknown) {
    requireWorkspaceString(tabId, 'tabId');
    if (tabId !== VIEW_WORKSPACE_TAB_ID) throw workspaceError('view-workspace-tab-read-only', 'the Scene binding', 'Address AI execution through the Engine run API.', { tabId });
  }
  selectTab({ tabId }: Args = {}) {
    if (![VIEW_DISPLAY_TAB_ID, VIEW_WORKSPACE_TAB_ID].includes(tabId as string)) throw workspaceError('view-workspace-tab-not-found', 'an existing tab', 'Refresh tabs.get.', { tabId });
    this.selectedTabId = tabId as string; this.changed(); return this.snapshot();
  }
  async selectSceneEntity(args: Args = {}, context?: WorkspaceCallContext) {
    const entityId = requireWorkspaceString(args.entityId, 'entityId');
    if (args.entityIds !== undefined && !Array.isArray(args.entityIds)) throw workspaceError('view-workspace-selection-invalid', 'An entity ID array', 'Pass scene entity references.');
    const entityIds = args.entityIds === undefined ? undefined : [...new Set((args.entityIds as unknown[]).map(id => requireWorkspaceString(id, 'entityIds')))];
    if (entityIds && !entityIds.includes(entityId)) throw workspaceError('view-workspace-selection-invalid', 'A primary entity in the selection', 'Include the primary entity ID.');
    return this.changeSceneSelection(args, context, () => ({ entityId, label: args.label, ...(entityIds && entityIds.length > 1 ? { entityIds } : {}) }));
  }
  pickSceneEntity(args: Args = {}, context?: WorkspaceCallContext) {
    const granularity = args.granularity ?? 'triangle';
    if (granularity !== 'triangle' && granularity !== 'visible-entity')
      throw workspaceError('view-workspace-selection-invalid', 'A supported scene picking granularity', 'Use triangle or visible-entity.');
    return this.changeSceneSelection(args, context, async requestContext => {
      const result = await this.invoke('target.pick', { ...args, granularity }, requestContext) as {
        entityId?: string | null;
        granularity?: string;
      };
      if (result?.granularity !== granularity) throw workspaceError(
        'view-workspace-operation-unavailable',
        granularity === 'triangle' ? 'the Engine triangle-picking capability' : 'the Engine GPU picking capability',
        'Pair this View build with an Engine target that supports the requested granularity.',
        { operation: 'target.pick', granularity: result?.granularity },
      );
      if (result?.entityId === null) return null;
      const entityId = requireWorkspaceString(result?.entityId, 'pick.entityId');
      return { entityId };
    });
  }
  clearSceneSelection(args: Args = {}, context?: WorkspaceCallContext) {
    return this.changeSceneSelection(args, context, () => null);
  }
  async changeSceneSelection({ tabId, targetId, targetGeneration }: Args = {}, context: WorkspaceCallContext | undefined, resolveSelection: (context: WorkspaceCallContext) => { entityId: string; label?: unknown; entityIds?: readonly string[] } | null | Promise<{ entityId: string; label?: unknown; entityIds?: readonly string[] } | null>) {
    if (tabId !== undefined) this.assertWorkspaceTab(tabId);
    this.syncBindings();
    const requested = this.boundTarget();
    const effectiveGeneration = targetGeneration === undefined && requested && requested.target.targetId === targetId
      ? requested.target.generation : targetGeneration;
    if (!requested || requested.target.targetId !== targetId || requested.target.generation !== effectiveGeneration) throw workspaceError('view-workspace-selection-stale', 'The bound target and generation', 'Select the target before changing its selection.');
    targetGeneration = effectiveGeneration;
    this.selectionAbort?.abort();
    const controller = new AbortController();
    this.selectionAbort = controller;
    const signal = context?.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
    const requestContext = { ...context, signal };
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (this.boundTarget() !== requested) throw workspaceError('view-workspace-selection-stale', 'The same selected target', 'Refresh the hierarchy.');
    };
    try {
    const selection = await resolveSelection(requestContext);
    assertCurrent();
    const { entityId, label } = selection ?? {};
    if (selection) {
      const result = await this.invoke('entity.inspect', { entityId, targetId, targetGeneration }, requestContext) as { entityId?: string };
      assertCurrent();
      if (result?.entityId !== entityId) throw workspaceError(
        'view-workspace-selection-stale', 'The inspected entity on the same target', 'Refresh the hierarchy before selecting.');
    }
    await this.invoke('entity.highlight', { ...(selection ? { entityId } : {}), targetId, targetGeneration }, requestContext);
    assertCurrent();
    this.sceneSelection = selection ? { primary: { entityId: entityId!, ...(label === undefined ? {} : { label: String(label) }) }, ...(selection.entityIds ? { entityIds: selection.entityIds } : {}), targetId: requested.target.targetId, targetGeneration: requested.target.generation } : null;
    this.changed();
    return this.snapshot();
    } catch (error) {
      if (controller.signal.aborted && this.selectionAbort !== controller && this.boundTarget() === requested)
        throw workspaceError('view-workspace-selection-superseded', 'the latest selection request', 'A newer selection replaced this request.');
      throw error;
    }
  }
  async openProject(args: Args, context?: WorkspaceCallContext) { await this.invoke('project.open', args, context); return this.snapshot(); }
  async reopenProject(args: Args = {}, context?: WorkspaceCallContext) {
    const root = resolveWorkspaceReopenRoot(this.snapshot(), args.root);
    const { tabId, ...rest } = args;
    return this.openProject({ ...rest, root, ...(tabId === undefined ? {} : { tabId }) }, context);
  }
  closeProject(args: Args, context?: WorkspaceCallContext) { return this.invoke('project.close', args, context); }
  listAssets(args: Args, context?: WorkspaceCallContext) { return this.invoke('assets.list', args, context); }
  inspectAsset(args: Args, context?: WorkspaceCallContext) { return this.invoke('asset.inspect', args, context); }
  rebuildAssetSource(args: Args, { mode = 'rebuild', ...context }: WorkspaceCallContext & { mode?: 'rebuild' | 'cold-cook' } = {}) { return this.invoke(`asset.source.${mode}`, args, context); }
  bindOpenedAsset(result: WorkspaceDomainResult, guid: unknown) {
    const kind = this.hydrateAsset(result?.preview?.asset)?.kind
      ?? this.hydrateAsset(result?.asset)?.kind
      ?? this.assets?.find((entry) => entry?.guid === guid)?.kind;
    if (kind === 'scene') {
      this.targetBinding = 'scene';
      const targetId = result?.preview?.target?.targetId
        ?? result?.target?.targetId;
      if (targetId != null) {
        this.sceneTargetId = String(targetId);
        this.previewTargetId = this.sceneTargetId;
      }
      return;
    }
    // Opening a standalone resource preview (mesh/material/texture/etc.) must not
    // silently detach or hide an active Play session on the Scene page.
    if (this.targetBinding === 'play' && this.engine?.play) return;
    const sceneId = this.scenePreview()?.target?.targetId;
    if (sceneId !== undefined) this.previewTargetId = sceneId;
  }
  recordOpenRequest({ requestId, result, guid, detailsOnly = false }: { requestId?: string; result: WorkspaceDomainResult; guid?: unknown; detailsOnly?: boolean }) {
    const requested = typeof guid === 'string' && guid.trim() !== '' ? guid : undefined;
    const scene = this.scenePreview();
    const sceneIds = sceneTargetIds(
      this.classifiedPreviews(),
      scene ? { target: scene.target, asset: this.hydrateAsset(scene.asset) } : undefined,
    );
    const preview = [result?.preview].find((entry) =>
      entry?.target &&
      !sceneIds.has(String(entry.target.targetId)) &&
      (!entry.asset || requested === undefined || entry.asset.guid === requested),
    );
    const catalogAsset = requested && Array.isArray(this.assets)
      ? this.assets.find((entry) => entry?.guid === requested && entry?.kind)
      : undefined;
    const asset = [
      this.hydrateAsset(result?.preview?.asset),
      this.hydrateAsset(result?.asset),
      this.hydrateAsset(result?.inspection?.asset),
      this.hydrateAsset(preview?.asset),
      catalogAsset,
    ].find((candidate) =>
      candidate?.guid &&
      candidate?.kind &&
      (requested === undefined || candidate.guid === requested),
    );
    if (!asset?.guid || !asset?.kind) {
      logResourceOpen('open-request-skipped', {
        reason: 'asset-kind-unavailable',
        requested: requested ?? null,
        resultPreview: summarizeResourceAsset(result?.preview?.asset),
        resultAsset: summarizeResourceAsset(result?.asset),
        extraPreview: summarizeResourceAsset(preview?.asset),
        catalog: summarizeResourceAsset(catalogAsset),
        sceneTargetId: this.sceneTargetId ?? null,
      }, { level: 'warn' });
      return;
    }
    this.openRequestSequence += 1;
    const inspection =
      result?.inspection?.guid === asset.guid
        ? result.inspection
        : (this.inspection?.guid === asset.guid ? this.inspection : undefined);
    const previewMatches = preview?.target && (!preview.asset || preview.asset.guid === asset.guid);
    const recordedPreview = previewMatches ? { asset, target: preview.target, assetBinding: preview.assetBinding } : undefined;
    this.openRequest = serializeWorkspaceOpenRequest({
      requestId: typeof requestId === 'string' && requestId.trim() !== ''
        ? requestId
        : createWorkspaceId('open'),
      sequence: this.openRequestSequence,
      asset,
      phase: 'ready',
      preview: detailsOnly ? undefined : recordedPreview,
      ...(detailsOnly ? { detailsOnly: true } : {}),
      ...(inspection === undefined ? {} : { inspection }),
    });
    this.resourceOpens.set(asset.kind, {
      requestId: this.openRequest.requestId,
      catalogEpoch: this.catalogEpoch,
      asset,
      preview: detailsOnly ? undefined : recordedPreview,
      sequence: this.openRequestSequence,
      ...(detailsOnly ? { detailsOnly: true } : {}),
    });
    logResourceOpen('open-request-recorded', {
      requestId: this.openRequest.requestId,
      sequence: this.openRequest.sequence,
      asset: summarizeResourceAsset(this.openRequest.asset),
      hasPreview: Boolean(this.openRequest.preview?.target),
      previewTargetId: this.openRequest.preview?.target?.targetId ?? null,
    });
  }
  openAsset(args: Args, context?: WorkspaceCallContext) { return this.invoke('asset.open', args, context); }
  closePreview(args: Args, context?: WorkspaceCallContext) { return this.invoke('preview.close', args, context); }
  capture(args: Args, context?: WorkspaceCallContext) { return this.invoke('preview.capture', args, context); }
  resizePreview(args: Args, context?: WorkspaceCallContext) { return this.invoke('preview.resize', args, context); }
  getCamera(args: Args, context?: WorkspaceCallContext) { return this.invoke('camera.get', args, context); }
  beginCamera(args: Args, context?: WorkspaceCallContext) { return this.invoke('camera.begin', { ...args, interactionId: args.interactionId ?? randomUUID() }, context); }
  updateCamera(args: Args, context?: WorkspaceCallContext) { return this.invoke('camera.update', args, context); }
  commitCamera(args: Args, context?: WorkspaceCallContext) { return this.invoke('camera.commit', args, context); }
  abortCamera(args: Args, context?: WorkspaceCallContext) { return this.invoke('camera.abort', args, context); }
  getSceneTree(args: Args, context?: WorkspaceCallContext) { return this.invoke('scene.tree.get', args, context); }
  async revokeConnection(connectionId: unknown) {
    if (typeof connectionId !== 'string') return;
    if (!this.pageSessions.has(connectionId) && ![...this.pendingReveals.values()].some(pending => pending.connectionId === connectionId)) return;
    for (const [requestId, pending] of this.pendingReveals) {
      if (pending.connectionId !== connectionId) continue;
      this.pendingReveals.delete(requestId);
      pending.settle({ ok: false, code: 'view-page-gone', requestId });
    }
    const page = this.pageSessions.get(connectionId);
    const relinquishesDocument = this.projectDocumentOwnerId === connectionId;
    if (page) {
      this.pageSessions.delete(connectionId);
      page.unsubscribe();
      page.unsubscribeProjectStatus();
      if (![...this.pageSessions.values()].some(other => other.broker === page.broker))
        await page.broker.dispose();
    }
    if (relinquishesDocument && this.projectDocumentOwnerId === connectionId) {
      this.projectDocumentOwnerId = this.pageConnections().find(([, candidate]) =>
        candidate.broker.caller?.sourceId === 'view-frontend')?.[0];
      for (const broker of new Set([...this.pageSessions.values()].map(candidate => candidate.broker)))
        broker.changed();
    }
    for (const preview of [this.engine?.preview, this.engine?.play]) {
    if (!preview) continue;
    // The target may already be gone together with its browser page; revoking
    // its input connection is best-effort cleanup, not a failure.
    try {
      const result = await preview.revokeConnection?.({ targetId: preview.target.targetId, connectionId }) as EngineWorkspaceCameraResult | undefined;
      this.syncBindings();
      if (this.previewOwner === preview && this.previewProjection && result) {
        this.previewProjection.interaction = result.interaction ?? null;
        this.previewProjection.cameraVersion = result.version;
      }
    } catch {
      // A lost target owns its own teardown.
    }
    }
    this.changed();
  }
  /** One accepted View frontend owns one presentation projection and event stream. */
  attachPageSession(caller: HostCallerIdentity, transport: HostTransportServer) {
    const engine = this.engineForCaller ? this.engineForCaller(caller) : this.engine;
    const projectStatus = engine?.project?.status;
    const projectTargetId = projectStatus?.phase === 'starting' || projectStatus?.phase === 'running' || projectStatus?.phase === 'failed'
      ? projectStatus.document?.targetId ?? projectStatus.target?.targetId
      : undefined;
    const projectCaller = projectStatus && projectTargetId && caller.sourceId === `forgeax-workspace:${projectStatus.sessionId}:${projectTargetId}`;
    if (caller.kind !== 'frontend' || (caller.sourceId !== 'view-frontend' && !projectCaller) || this.pageSessions.has(caller.connectionId)) return;
    if (caller.sourceId === 'view-frontend' && this.projectDocumentOwnerId === undefined)
      this.projectDocumentOwnerId = caller.connectionId;
    // An embedded canvas is the admitted target of its retained entry Shell,
    // not a second View page. Engine's resolver supplies the exact shared owner.
    const shell = this.engineForCaller && projectCaller
      ? this.pageConnections().find(([connectionId, page]) => connectionId === this.projectDocumentOwnerId && page.broker.caller?.sourceId === 'view-frontend'
        && page.broker.engine === engine)?.[1]
      : undefined;
    const broker = shell?.broker ?? new ViewWorkspaceBroker({
      engine, projectDocumentOwner: () => this.projectDocumentOwnerId,
      toolApi: this.toolApi, display: () => this.display(caller),
      accessToken: this.accessToken, authorize: this.authorize, packSources: this.packSources,
    }, caller);
    broker.syncBindings();
    if (engine === this.engine) broker.assets = this.assets;
    broker.catalogEpoch = this.catalogEpoch;
    broker.thumbnailEpoch = this.thumbnailEpoch;
    const unsubscribe = broker.subscribe(state => transport.publish(VIEW_WORKSPACE_STATE_TOPIC, state, { connectionId: caller.connectionId }));
    const unsubscribeProjectStatus = engine?.subscribeProjectStatus(() => broker.changed()) ?? (() => {});
    this.pageSessions.set(caller.connectionId, { broker, unsubscribe, unsubscribeProjectStatus });
  }
  publishPageSessions() {
    for (const broker of this.pageBrokers()) {
      broker.syncBindings();
      if (broker.engine === this.engine && this.assets !== null) broker.assets = this.assets;
      broker.changed();
    }
  }
  private pageBrokers() {
    return new Set(Array.from(this.pageSessions.values(), ({ broker }) => broker));
  }
  async revealPack(input: WorkspacePackReveal, signal?: AbortSignal) {
    const transport = this.transport;
    if (!transport) return { ok: false, code: 'view-page-unavailable' };
    if (signal?.aborted) return { ok: false, code: 'view-reveal-cancelled' };
    const candidates = this.pageConnections().map(([connectionId]) => connectionId);
    if (!input.connectionId && candidates.length !== 1)
      return { ok: false, code: candidates.length ? 'view-page-ambiguous' : 'view-page-unavailable', candidates };
    const connectionId = input.connectionId ?? candidates[0];
    const page = this.pageSessions.get(connectionId);
    if (!page) return { ok: false, code: 'view-page-gone' };
    const project = page.broker.project;
    if (!project || project.id !== input.projectId) return { ok: false, code: 'view-project-stale' };
    if (!this.packSources) return { ok: false, code: 'view-pack-sources-unavailable' };
    const source = (await this.packSources(project.root, project.assetRoots ?? [])).sources.find(row => row.sourcePath === input.sourcePath);
    if (signal?.aborted) return { ok: false, code: 'view-reveal-cancelled' };
    if (!source || (input.packageId && source.packageId !== input.packageId))
      return { ok: false, code: 'view-pack-stale' };
    let revisionMatches = input.revision === undefined || source.revision === input.revision;
    if (!revisionMatches && input.revision !== undefined) {
      const matchingAssets = (page.broker.assets ?? []).filter(asset =>
        (asset.sourcePath ?? asset.path) === input.sourcePath);
      if (matchingAssets.some(asset => asset.revision === input.revision || asset.publicationId === input.revision)) {
        revisionMatches = true;
      } else {
        const probeGuid = source.outputs[0]?.guid ?? matchingAssets[0]?.guid;
        if (probeGuid && this.toolApi?.describe('engine.asset.inspect', ENGINE_SOURCE).some(record => record.callable)) {
          try {
            const inspected = await page.broker.inspectAsset({ projectId: project.id, guid: probeGuid }, { signal }) as WorkspaceDomainResult;
            const pub = inspected?.inspection?.source?.publication ?? inspected?.inspection?.publication;
            if (pub?.sourceRevision === input.revision || pub?.outputSetDigest === input.revision || inspected?.inspection?.revision === input.revision) {
              revisionMatches = true;
            }
          } catch { /* Fall through to stale check. */ }
        }
      }
    }
    if (signal?.aborted) return { ok: false, code: 'view-reveal-cancelled' };
    if (!revisionMatches || !source.revision)
      return { ok: false, code: 'view-pack-stale' };
    const resolvedRevision = source.revision;
    // Ensure the Scene page is active before Content Browser checks activePage === 'scene'.
    if (this.presentation) {
      try {
        const probeTimeout = AbortSignal.timeout(200);
        const probeSignal = signal ? AbortSignal.any([signal, probeTimeout]) : probeTimeout;
        const current = await this.presentation.call('presentation.get', { connectionId }, undefined, probeSignal);
        const active = current.pages.find(entry => entry.id === current.activePageId);
        if (active?.typeId !== 'scene') {
          const scenePage = current.pages.find(entry => entry.typeId === 'scene');
          if (scenePage) {
            await this.presentation.call('presentation.page.select', { connectionId, pageId: scenePage.id }, undefined, signal);
          }
        }
      } catch { /* Presentation may be absent in headless unit tests. */ }
      if (signal?.aborted) return { ok: false, code: 'view-reveal-cancelled' };
    }
    const matchingAssets = (page.broker.assets ?? []).filter(asset =>
      (asset.sourcePath ?? asset.path) === input.sourcePath);
    const singleOutputGuid = source.outputs.length === 1
      ? source.outputs[0]?.guid
      : source.outputs.length === 0 && matchingAssets.length === 1
        ? matchingAssets[0]?.guid
        : undefined;
    const requestId = randomUUID();
    const intent = { requestId, connectionId, projectId: input.projectId,
      sourcePath: input.sourcePath, revision: resolvedRevision,
      ...(source.packageId ? { packageId: source.packageId } : {}) };
    return new Promise<unknown>(resolve => {
      const retire = (code: string) => {
        this.pendingReveals.delete(requestId);
        transport.publish(VIEW_PACK_REVEAL_TOPIC, { ...intent, cancelled: true }, { connectionId });
        settle({ ok: false, code, requestId });
      };
      const cancel = () => {
        retire('view-reveal-cancelled');
      };
      const settle = (value: unknown) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
        resolve(value);
      };
      const timeout = setTimeout(() => {
        retire('view-reveal-timeout');
      }, 12000);
      timeout.unref?.();
      this.pendingReveals.set(requestId, { connectionId, projectId: input.projectId, sourcePath: input.sourcePath,
        revision: resolvedRevision, ...(singleOutputGuid ? { singleOutputGuid } : {}), settle });
      signal?.addEventListener('abort', cancel, { once: true });
      transport.publish(VIEW_PACK_REVEAL_TOPIC, intent, { connectionId });
    });
  }
  resolvePageConnection(caller:ToolCallerIdentity|undefined,requested:unknown) {
      const own = caller && this.pageSessions.get(caller.connectionId)?.broker.caller?.connectionId;
      if (caller?.kind === 'frontend') {
        if (!own || !this.pageSessions.has(own) || (requested !== undefined && requested !== own)) throw workspaceError('view-presentation-page-denied', 'the frontend\'s own accepted View document', 'Use this document\'s connection identity.');
        return own;
      }
      if (requested !== undefined) {
        const id = requireWorkspaceString(requested, 'connectionId');
        if (!this.pageSessions.has(id)) throw workspaceError('view-page-gone', 'a connected View document', 'Read pages.list.');
        return id;
      }
      const pages = this.pageConnections();
      if (pages.length !== 1) throw workspaceError(pages.length ? 'view-page-ambiguous' : 'view-page-unavailable', 'one connected View document', 'Read pages.list and pass its connectionId.');
      return pages[0]![0];
  }
  registerTransport(transport: HostTransportServer, { routeThroughTools = false } = {}) {
    this.transport = transport;
    const presentation = createPresentationRelay(transport, (caller, requested) => this.resolvePageConnection(caller,requested));
    this.presentation = presentation;
    const capabilities = transport.register(VIEW_WORKSPACE_SERVICES.capabilities, () => this.capabilities());
    const call = transport.register<WorkspaceRequest, unknown>(VIEW_WORKSPACE_SERVICES.call, async ({ payload, signal, caller }) => {
        try {
          // The top-level View URL connects as view-frontend. Once a project
          // opens, its full View shell lives on the exact Engine target page.
          // That caller may connect before the project handle is published,
          // so admit it on its first workspace request as well as connect.
          this.attachPageSession(caller, transport);
          return routeThroughTools && !payload.operation.startsWith('display.')
            ? await runWorkspaceToolApi(this.toolApi!, {
                operation: `view.workspace.${payload.operation}`, args: payload.args,
                clientId: payload.clientId, token: payload.token, requestId: payload.requestId,
                caller, signal, sourceId: 'view-workspace',
              })
            : await this.call(payload, { signal, caller });
        }
      catch (error) {
        const failure = workspaceDiagnosticRecord(error);
        if (typeof failure.code !== 'string' || !failure.code.startsWith('view-')) throw error;
        throw Object.assign(new Error(String(failure.message)), { name: 'HostAssemblyError', code: 'host-transport-failure',
          expected: failure.expected, hint: failure.hint, detail: { ...workspaceDiagnosticRecord(failure.detail), remoteCode: failure.code } });
      }
    });
    const fileGet = transport.register<{ path?: unknown }, unknown>(VIEW_FILE_GET_SERVICE, async ({ payload, caller }) => {
      try { return await readWorkspaceFilePreview(this.pageSessions.get(caller.connectionId)?.broker ?? this, payload); }
      catch (error) {
        const failure = workspaceDiagnosticRecord(error);
        if (typeof failure.code !== 'string' || !failure.code.startsWith('view-')) throw error;
        throw Object.assign(new Error(String(failure.message)), { name: 'HostAssemblyError', code: 'host-transport-failure',
          expected: failure.expected, hint: failure.hint, detail: { ...workspaceDiagnosticRecord(failure.detail), remoteCode: failure.code } });
      }
    });
    const htmlFiles = transport.register<{}, unknown>(VIEW_HTML_FILES_SERVICE, async ({ caller }) => listWorkspaceHtmlFiles(this.pageSessions.get(caller.connectionId)?.broker ?? this));
    const packSources = transport.register<{ projectId?: unknown }, unknown>(VIEW_PACK_SOURCES_SERVICE, async ({ payload, caller }) => {
      const project = (this.pageSessions.get(caller.connectionId)?.broker ?? this).project;
      if (!project || payload?.projectId !== project.id) throw workspaceError('view-project-stale', 'the currently open project', 'Refresh the workspace before listing Pack sources.');
      if (!this.packSources) throw workspaceError('view-pack-sources-unavailable', 'an installed Pack source provider', 'Update the View Host Pack.');
      return this.packSources(project.root, project.assetRoots ?? []);
    });
    const revealAck = transport.register<{ requestId?: unknown; shown?: unknown; projectId?: unknown; sourcePath?: unknown; revision?: unknown; reason?: unknown }, unknown>(VIEW_PACK_REVEAL_ACK_SERVICE, async ({ payload, caller }) => {
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
      const pending = this.pendingReveals.get(requestId);
      if (!pending || pending.connectionId !== caller.connectionId) return { ok: false, code: 'view-reveal-stale' };
      if (pending.projectId !== payload.projectId || pending.sourcePath !== payload.sourcePath || pending.revision !== payload.revision)
        return { ok: false, code: 'view-reveal-identity-mismatch' };
      const page = this.pageSessions.get(caller.connectionId);
      const project = page?.broker.project;
      const source = project && this.packSources
        ? (await this.packSources(project.root, project.assetRoots ?? [])).sources.find(row => row.sourcePath === pending.sourcePath) : undefined;
      // A visible old card cannot confirm a changed source, project or retired page.
      if (this.pendingReveals.get(requestId) !== pending) return { ok: false, code: 'view-reveal-stale' };
      if (!project || project.id !== pending.projectId || source?.revision !== pending.revision) {
        this.pendingReveals.delete(requestId);
        pending.settle({ ok: false, code: 'view-reveal-stale', requestId });
        return { ok: false, code: 'view-reveal-stale' };
      }
      if (payload.shown !== true && payload.reason === 'pack-card-not-visible' && pending.singleOutputGuid && !pending.fallbackTried) {
        pending.fallbackTried = true;
        transport.publish(VIEW_PACK_REVEAL_SINGLE_TOPIC, {
          requestId,
          connectionId: caller.connectionId,
          projectId: pending.projectId,
          sourcePath: pending.sourcePath,
          revision: pending.revision,
          guid: pending.singleOutputGuid,
        }, { connectionId: caller.connectionId });
        return { ok: true };
      }
      this.pendingReveals.delete(requestId);
      pending.settle({ ok: payload.shown === true, code: payload.shown === true ? 'shown' : 'view-reveal-not-shown',
        requestId, connectionId: caller.connectionId, projectId: payload.projectId,
        sourcePath: payload.sourcePath, revision: payload.revision,
        ...(typeof payload.reason === 'string' ? { reason: payload.reason.slice(0, 160) } : {}) });
      return { ok: true };
    });
    const subscription = this.subscribe(state => transport.publish(VIEW_WORKSPACE_STATE_TOPIC, state, {
      excludeConnectionIds: [...this.pageSessions.keys()],
    }));
    const removeConnect = transport.onClientConnect(caller => this.attachPageSession(caller, transport));
    const removeDisconnect = transport.onClientDisconnect(caller => { void this.revokeConnection(caller.connectionId); });
    const observer = transport.connect();
    const engineSubscription = observer.subscribe<{ catalogEpoch?: number; thumbnailEpoch?: number }>('engine.workspace.state', (snapshot) => {
      const epoch = snapshot && typeof snapshot.catalogEpoch === 'number' ? snapshot.catalogEpoch : undefined;
      const thumbnailEpoch = snapshot && typeof snapshot.thumbnailEpoch === 'number' ? snapshot.thumbnailEpoch : undefined;
      const brokers = [this, ...this.pageBrokers()];
      if (thumbnailEpoch !== undefined && thumbnailEpoch > this.thumbnailEpoch) {
        this.thumbnailEpoch = thumbnailEpoch;
        for (const broker of brokers) broker.thumbnailEpoch = thumbnailEpoch;
      }
      if (epoch === undefined || epoch <= this.catalogEpoch) {
        this.changed();
        this.publishPageSessions();
        return;
      }
      this.catalogEpoch = epoch;
      for (const broker of brokers) {
        broker.catalogEpoch = epoch;
        const project = broker.project;
        if (!project || broker.engine?.project?.status.phase !== 'running') continue;
        const lost = broker.workspaceTargetLost;
        void broker.invoke('assets.list', { projectId: project.id }).catch(() => {
          broker.workspaceTargetLost = lost;
        }).finally(() => broker.changed());
      }
      this.publishPageSessions();
    });
    return () => { presentation.dispose(); if (this.presentation === presentation) this.presentation = undefined; if (this.transport === transport) this.transport = undefined; capabilities(); call(); fileGet(); htmlFiles(); packSources(); revealAck(); subscription(); removeConnect(); removeDisconnect(); engineSubscription(); observer.close(); };
  }
  async dispose() {
    this.resourceLifetime.abort();
    this.selectionAbort?.abort(); this.disposing = true; this.listeners.clear();
    this.presentation?.dispose(); this.presentation = undefined;
    for (const [requestId, pending] of this.pendingReveals) {
      this.pendingReveals.delete(requestId);
      pending.settle({ ok: false, code: 'view-page-gone', requestId });
    }
    for (const [connectionId, page] of this.pageSessions) {
      this.pageSessions.delete(connectionId);
      page.unsubscribe();
      page.unsubscribeProjectStatus();
      await page.broker.dispose();
    }
  }
}
