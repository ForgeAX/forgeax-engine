/**
 * Cross-tier inversion hooks allowing kernel packages (`app`, `assets-runtime`,
 * `render`, `runtime`, `input`) to stay free of static imports from optional
 * domain addons and diagnostics packages.
 *
 * Consumers must keep module import side-effect-free: register hooks inside
 * plugin activation or explicit domain installers, never at module top level.
 */

const DOMAIN_HOOKS_KEY = Symbol.for('forgeax.engine.domainHooks.v1');

export interface AssetDomainHandler {
  readonly validate?: (asset: unknown) => {
    readonly ok: boolean;
    readonly error?: { readonly expected: string; readonly hint: string };
  };
  readonly captureEdit?: (current: unknown, patch: Readonly<Record<string, unknown>>) => unknown;
  readonly prepareOutputs?: (
    input: unknown,
    records: unknown,
    resolve: (guid: string) => number | undefined,
    builder?: unknown,
  ) => unknown;
  readonly prepareRuntime?: (
    root: unknown,
    records: unknown,
    resolve: (guid: string) => number | undefined,
  ) => unknown;
  readonly prepareHeightRange?: (
    current: unknown,
    range: unknown,
    records: unknown,
    handle: number,
    limits: unknown,
  ) => unknown;
  readonly getRuntimeBuilder?: (decoder: unknown) => unknown;
  readonly validatePublicationClosure?: (
    prepared: ReadonlyMap<string, unknown>,
    dependencies?: ReadonlyMap<string, { readonly asset?: unknown }>,
  ) => void;
  readonly buildHeightfield?: (asset: unknown) => {
    readonly rows: number;
    readonly columns: number;
    readonly heights: Float32Array;
    readonly scale: readonly [number, number, number];
    readonly origin: readonly [number, number, number];
  };
}

export interface KernelTerrainSyncLike {
  readonly gpuTerrainActive?: boolean;
  hasPendingEncodedTextures(): boolean;
  prepareFrame?(): void;
  resetVelocityHistory?(): void;
  collectVelocityDraws?(
    getMeshRec: (k: string | number) => unknown,
    scopeKey: (k: string | number) => string | number,
    out: unknown[],
  ): void;
  sync(
    world: unknown,
    upserts: unknown[],
    removed: number[],
    cameraPosition?: readonly [number, number, number],
    preViewTranslation?: readonly [number, number, number],
    elapsedSeconds?: number,
  ): void;
  notifyFrameSubmitted(): void;
  clear(): void;
}

export interface KernelTerrainReceiptOwnerLike {
  register(
    receipt: unknown,
    views: readonly { readonly view: string; readonly sections: readonly unknown[] }[],
  ): void;
  clear(): void;
}

export interface KernelTerrainHostBridge {
  readonly componentName: string;
  readonly component: unknown;
  hasTerrainEntities(world: unknown): boolean;
  createSync(
    rawSource: unknown,
    adapter: unknown,
    supportsScene4Bgl: boolean,
  ): KernelTerrainSyncLike;
  collectSubmittedSectionsWithLod(
    world: unknown,
    camPos: readonly [number, number, number],
    gpuTerrainActive?: boolean,
  ): readonly unknown[];
  createReceiptOwner(isCurrent: (receipt: unknown) => boolean): KernelTerrainReceiptOwnerLike;
  querySubmittedTerrainHeight(receipt: unknown, request: unknown): Promise<unknown>;
}

export interface PhysicsDomainHooks {
  readonly colliderName: string;
  readonly rigidBodyName: string;
  readonly components: readonly unknown[];
  readonly staticColliderShapes: ReadonlySet<unknown>;
  readonly physicsSimulationSystem?: unknown;
  readonly physicsSyncSystem?: unknown;
  readonly staticBodyTypeValue: unknown;
  readonly defaultColliderShapeValue: unknown;
  readonly trimeshColliderShapeValue: unknown;
  readonly validateSolverIterations: (value?: number) => number;
  readonly insertStartupOptions: (world: unknown, options: unknown) => void;
  readonly getPhysicsWorld: (world: unknown) => unknown;
  readonly disposeOwnedPhysics: (world: unknown) => void;
  readonly beginStaticPhysicsGroup: (
    physics: unknown,
    world: unknown,
    members: readonly { readonly entity: unknown; readonly participates: boolean }[],
    guard: () => unknown,
    capacity: number,
  ) => unknown;
  readonly validateWorldPhysicsForDraw: (
    world: unknown,
    pending: readonly { readonly physicsEntity?: unknown }[] | undefined,
  ) => boolean;
  readonly readPhysicsPublication: (
    world: unknown,
    entity?: number,
  ) => { readonly revision: number; readonly fixedStep: number } | undefined;
  readonly colliderBox?: (
    collider: Record<string, unknown>,
    resolve: (guid: string) => unknown,
  ) => ArrayLike<number> | undefined;
  readonly isStaticBody?: (
    components: Record<string, Record<string, unknown> | undefined>,
  ) => boolean;
}

export interface AudioHostHooks {
  readonly createHostAudioConsumer: (engine?: unknown, budget?: unknown) => unknown;
  readonly createAudioIntentBackend: (options: unknown) => unknown;
}

export interface RhiDebugHostHooks {
  readonly attachGpuDeviceRecorder: (
    device: GPUDevice,
    options?: { readonly surface?: GPUCanvasContext },
  ) => Promise<unknown>;
  readonly createKernelJournalRecorder: (read: unknown) => unknown;
  readonly createRhiDebugError: (code: string, detail: Record<string, unknown>) => unknown;
  readonly uploadTape: (artifact: unknown, options?: unknown) => Promise<unknown>;
  readonly tapeArtifact: (bytes: Uint8Array) => unknown;
  readonly buildTapeIndex?: (tape: unknown) => unknown;
  readonly decodeTape?: (bytes: Uint8Array) => unknown;
  readonly decodeToRgba8?: (
    bytes: Uint8Array,
    format: string,
    width: number,
    height: number,
  ) => Uint8ClampedArray | Uint8Array | undefined;
  readonly openReplay?: (tape: unknown, backend: unknown) => Promise<unknown>;
  readonly requestReplayBackend?: (tape: unknown, gpu: GPU) => Promise<unknown>;
}

export interface GamepadControllerDbApi {
  parseControllerDb(txt: string): unknown;
  extractGuidFromGamepadId(id: string): string | undefined;
  selectBestMappingEntry(
    db: unknown,
    guid: string,
    platform: string | undefined,
  ): { readonly tokens: Readonly<Record<string, unknown>> } | undefined;
  platformFromUserAgent(ua: string): string | undefined;
}

export interface GamepadControllerDbLoader {
  loadApi(): Promise<GamepadControllerDbApi>;
  loadText(): Promise<string>;
}

interface DomainHookStore {
  readonly assetDomains: Map<string, AssetDomainHandler>;
  readonly pendingPhysicsStartup: WeakMap<object, unknown>;
  terrainHostBridge?: KernelTerrainHostBridge;
  physicsDomainHooks?: PhysicsDomainHooks;
  audioHostHooks?: AudioHostHooks;
  rhiDebugHostHooks?: RhiDebugHostHooks;
  gamepadControllerDbLoader?: GamepadControllerDbLoader;
}

function readHookStore(): DomainHookStore | undefined {
  return (globalThis as unknown as Record<PropertyKey, DomainHookStore | undefined>)[
    DOMAIN_HOOKS_KEY
  ];
}

function hookStore(): DomainHookStore {
  const host = globalThis as unknown as Record<PropertyKey, unknown>;
  let store = host[DOMAIN_HOOKS_KEY] as DomainHookStore | undefined;
  if (store === undefined) {
    store = { assetDomains: new Map(), pendingPhysicsStartup: new WeakMap() };
    host[DOMAIN_HOOKS_KEY] = store;
  }
  return store;
}

export function registerAssetDomainHandler(kind: string, handler: AssetDomainHandler): void {
  hookStore().assetDomains.set(kind, handler);
}

export function getAssetDomainHandler(kind: string): AssetDomainHandler | undefined {
  return readHookStore()?.assetDomains.get(kind);
}

export function listAssetDomainHandlers(): ReadonlyMap<string, AssetDomainHandler> {
  return hookStore().assetDomains;
}

export function registerKernelTerrainHostBridge(bridge: KernelTerrainHostBridge): void {
  hookStore().terrainHostBridge = bridge;
}

export function getKernelTerrainHostBridge(): KernelTerrainHostBridge | undefined {
  return readHookStore()?.terrainHostBridge;
}

export function registerPhysicsDomainHooks(hooks: PhysicsDomainHooks): void {
  hookStore().physicsDomainHooks = hooks;
}

export function getPhysicsDomainHooks(): PhysicsDomainHooks | undefined {
  return readHookStore()?.physicsDomainHooks;
}

export function registerAudioHostHooks(hooks: AudioHostHooks): void {
  hookStore().audioHostHooks = hooks;
}

export function getAudioHostHooks(): AudioHostHooks | undefined {
  return readHookStore()?.audioHostHooks;
}

export function registerRhiDebugHostHooks(hooks: RhiDebugHostHooks): void {
  hookStore().rhiDebugHostHooks = hooks;
}

export function getRhiDebugHostHooks(): RhiDebugHostHooks | undefined {
  return readHookStore()?.rhiDebugHostHooks;
}

export function registerGamepadControllerDbLoader(loader: GamepadControllerDbLoader): void {
  hookStore().gamepadControllerDbLoader = loader;
}

export function getGamepadControllerDbLoader(): GamepadControllerDbLoader | undefined {
  return readHookStore()?.gamepadControllerDbLoader;
}

export function setPendingPhysicsStartupOptions(world: object, options: unknown): void {
  hookStore().pendingPhysicsStartup.set(world, options);
}

export function getPendingPhysicsStartupOptions(world: object): unknown {
  return readHookStore()?.pendingPhysicsStartup.get(world);
}
