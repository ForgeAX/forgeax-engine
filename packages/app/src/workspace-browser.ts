import type { EntityHandle } from '@forgeax/engine-ecs';
import type { RuntimePackContent } from '@forgeax/engine-import';
import {
  attachBrowserInputBackend,
  type CanvasInputBoundary,
  createCanvasInputBoundary,
} from '@forgeax/engine-input';
import { decodePackData } from '@forgeax/engine-pack/runtime';
import { type Context, type Fiber, joinPluginFiber, type Plugin } from '@forgeax/engine-plugin';
import {
  defaultViewportOutputInspection,
  isViewportOutputMode,
  MeshRenderer,
  type ViewportOutputMode,
} from '@forgeax/engine-render';
import type { AssetHandle } from '@forgeax/engine-types';
import {
  type BrowserFrameCompleted,
  FORGEAX_FRAME_COMPLETED_EVENT,
  subscribeBrowserFrameSubmitted,
} from './browser-frame-signal';
import { syncCanvasDrawingBuffer } from './canvas-sizing';
import type { App } from './types';
import {
  createEngineWorkspaceAppPreview,
  createEngineWorkspaceAppTarget,
  ENGINE_WORKSPACE_COMMAND_TOPIC,
  type EngineWorkspaceAppTargetOptions,
  type EngineWorkspaceAsset,
  type EngineWorkspaceCameraInput,
  EngineWorkspaceError,
  type EngineWorkspacePreview,
  type EngineWorkspacePreviewDisplayOptions,
  type EngineWorkspaceProject,
  type EngineWorkspaceResourcePreviewOwner,
  type EngineWorkspaceTarget,
  engineWorkspaceResultService,
  inspectEngineWorkspaceAsset,
  projectEngineWorkspaceAssets,
  requireWorkspaceCapability,
  workspaceHintText,
} from './workspace';
import type { WorkspaceAssetFieldWrite } from './workspace-asset-authoring';
import { parseRuntimeAssetGuid } from './workspace-asset-references';
import { bindWorkspaceCameraEvents } from './workspace-camera-events';
import type { EngineWorkspaceAssistanceIntent } from './workspace-editor-assistance';
import type { MaterialPreviewBackdrop, MaterialPreviewMesh } from './workspace-material-preview';
import {
  disposeWorkspacePluginFiber,
  type EngineWorkspaceRuntimePackRequest,
  executeWorkspaceRuntimePack,
  releaseWorkspacePlugins,
} from './workspace-runtime-pack';
import type {
  OpenWorkspaceScenePreview,
  ScenePreviewLightingUpdate,
} from './workspace-scene-preview';
import {
  type EngineWorkspacePickGranularity,
  engineWorkspaceTargetToolsPlugin,
  workspacePickRequest,
} from './workspace-target-tools';

const RUNTIME_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;
const RUNTIME_SNAPSHOT_MAX_ASSETS = 64;
const RUNTIME_PREVIEW_TEXTURE_MAX_DIM = 512;
const RUNTIME_PREVIEW_TEXTURE_MIN_DIM = 128;
const RUNTIME_PREVIEW_TEXTURE_BYTES_BUDGET = 6 * 1024 * 1024;

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_ENCODE_CODES = Uint8Array.from(BASE64_ALPHABET, (ch) => ch.charCodeAt(0));
const BASE64_DECODE_TABLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) table[BASE64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();
const ASCII_DECODER = new TextDecoder('ascii');

const UNCOMPRESSED_U8_CHANNELS: Readonly<Record<string, number>> = {
  r8unorm: 1,
  rg8unorm: 2,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
};

interface RuntimeAssetSnapshotEntry {
  readonly handle: number;
  readonly kind: string;
  readonly payload: unknown;
}

interface RuntimeAssetSnapshot {
  readonly rootHandle: number;
  readonly entries: readonly RuntimeAssetSnapshotEntry[];
}

function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  const out = new Uint8Array(Math.ceil(len / 3) * 4);
  const codes = BASE64_ENCODE_CODES;
  let src = 0;
  let dst = 0;
  const fullEnd = len - (len % 3);
  while (src < fullEnd) {
    const n =
      ((bytes[src] as number) << 16) |
      ((bytes[src + 1] as number) << 8) |
      (bytes[src + 2] as number);
    out[dst] = codes[(n >>> 18) & 63] as number;
    out[dst + 1] = codes[(n >>> 12) & 63] as number;
    out[dst + 2] = codes[(n >>> 6) & 63] as number;
    out[dst + 3] = codes[n & 63] as number;
    src += 3;
    dst += 4;
  }
  const rem = len - fullEnd;
  if (rem === 1) {
    const n = (bytes[src] as number) << 16;
    out[dst] = codes[(n >>> 18) & 63] as number;
    out[dst + 1] = codes[(n >>> 12) & 63] as number;
    out[dst + 2] = 61;
    out[dst + 3] = 61;
  } else if (rem === 2) {
    const n = ((bytes[src] as number) << 16) | ((bytes[src + 1] as number) << 8);
    out[dst] = codes[(n >>> 18) & 63] as number;
    out[dst + 1] = codes[(n >>> 12) & 63] as number;
    out[dst + 2] = codes[(n >>> 6) & 63] as number;
    out[dst + 3] = 61;
  }
  return ASCII_DECODER.decode(out);
}

function base64ToBytes(encoded: string): Uint8Array {
  const len = encoded.length;
  if (len === 0) return new Uint8Array(0);
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const out = new Uint8Array(((len * 3) >>> 2) - padding);
  const table = BASE64_DECODE_TABLE;
  let dst = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = table[encoded.charCodeAt(i)] ?? 0;
    const c1 = table[encoded.charCodeAt(i + 1)] ?? 0;
    const c2 = i + 2 < len ? (table[encoded.charCodeAt(i + 2)] ?? 0) : 0;
    const c3 = i + 3 < len ? (table[encoded.charCodeAt(i + 3)] ?? 0) : 0;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (dst < out.length) out[dst++] = (n >>> 16) & 255;
    if (dst < out.length) out[dst++] = (n >>> 8) & 255;
    if (dst < out.length) out[dst++] = n & 255;
  }
  return out;
}

interface DownsampleableTexture2D {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Uint8Array;
}

function readDownsampleableTexture2D(raw: Record<string, unknown>): DownsampleableTexture2D | null {
  if (raw.kind !== 'texture' || raw.encoding !== undefined) return null;
  if (!(raw.data instanceof Uint8Array)) return null;
  const format = typeof raw.format === 'string' ? raw.format : '';
  const channels = UNCOMPRESSED_U8_CHANNELS[format];
  if (channels === undefined) return null;
  const shape = raw.shape as
    | {
        readonly viewDimension?: unknown;
        readonly extent?: { readonly width?: unknown; readonly height?: unknown };
      }
    | undefined;
  if (shape?.viewDimension !== '2d') return null;
  const width = shape.extent?.width;
  const height = shape.extent?.height;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  if (raw.data.byteLength < width * height * channels) return null;
  return { width, height, channels, data: raw.data };
}

function scaledPreviewExtent(
  width: number,
  height: number,
  maxDim: number,
): { readonly width: number; readonly height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxDim) return { width, height };
  const scale = maxDim / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function boxDownsampleU8(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  channels: number,
): Uint8Array {
  const dst = new Uint8Array(dstW * dstH * channels);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const rowStride = srcW * channels;
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.min(srcH - 1, Math.floor(y * scaleY));
    const sy1 = Math.min(srcH - 1, Math.floor((y + 0.5) * scaleY));
    const row0 = sy0 * rowStride;
    const row1 = sy1 * rowStride;
    const dstRow = y * dstW * channels;
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.min(srcW - 1, Math.floor(x * scaleX)) * channels;
      const sx1 = Math.min(srcW - 1, Math.floor((x + 0.5) * scaleX)) * channels;
      const i00 = row0 + sx0;
      const i10 = row0 + sx1;
      const i01 = row1 + sx0;
      const i11 = row1 + sx1;
      const outIdx = dstRow + x * channels;
      for (let c = 0; c < channels; c++) {
        dst[outIdx + c] =
          ((src[i00 + c] as number) +
            (src[i10 + c] as number) +
            (src[i01 + c] as number) +
            (src[i11 + c] as number) +
            2) >>>
          2;
      }
    }
  }
  return dst;
}

function choosePreviewTextureMaxDim(
  rawEntries: readonly { readonly kind: string; readonly raw: Record<string, unknown> }[],
): number {
  let maxDim = RUNTIME_PREVIEW_TEXTURE_MAX_DIM;
  while (maxDim > RUNTIME_PREVIEW_TEXTURE_MIN_DIM) {
    let estimatedBytes = 0;
    for (const entry of rawEntries) {
      if (entry.kind !== 'texture') continue;
      const tex = readDownsampleableTexture2D(entry.raw);
      if (tex === null) continue;
      const extent = scaledPreviewExtent(tex.width, tex.height, maxDim);
      estimatedBytes += extent.width * extent.height * tex.channels;
    }
    if (estimatedBytes <= RUNTIME_PREVIEW_TEXTURE_BYTES_BUDGET) return maxDim;
    maxDim = Math.max(RUNTIME_PREVIEW_TEXTURE_MIN_DIM, maxDim >>> 1);
  }
  return maxDim;
}

function prepareRuntimeAssetForPreview(
  kind: string,
  raw: Record<string, unknown>,
  maxTextureDim: number,
): Record<string, unknown> {
  if (kind !== 'texture') return raw;
  const tex = readDownsampleableTexture2D(raw);
  if (tex === null) return raw;
  const next = scaledPreviewExtent(tex.width, tex.height, maxTextureDim);
  if (next.width === tex.width && next.height === tex.height) return raw;
  const downsampled = boxDownsampleU8(
    tex.data,
    tex.width,
    tex.height,
    next.width,
    next.height,
    tex.channels,
  );
  const mips = raw.mips as { readonly kind?: unknown } | undefined;
  return {
    ...raw,
    shape: {
      viewDimension: '2d',
      extent: { width: next.width, height: next.height },
    },
    ...(mips?.kind === 'packed' ? { mips: { kind: 'generate' } } : {}),
    data: downsampled,
  };
}

function decodeRuntimeSnapshotPayload(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeRuntimeSnapshotPayload);
  const obj = value as Record<string, unknown>;
  if (typeof obj.__fxTypedArray === 'string' && typeof obj.base64 === 'string') {
    const bytes = base64ToBytes(obj.base64);
    const ctor = (globalThis as Record<string, unknown>)[obj.__fxTypedArray];
    if (typeof ctor === 'function' && ctor !== Uint8Array) {
      return new (ctor as new (buffer: ArrayBuffer, offset: number, length: number) => unknown)(
        bytes.buffer as ArrayBuffer,
        bytes.byteOffset,
        bytes.byteLength / ((ctor as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1),
      );
    }
    return bytes;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = decodeRuntimeSnapshotPayload(v);
  return out;
}

function remapMaterialBindingValue(v: unknown, handleMap: ReadonlyMap<number, number>): unknown {
  if (typeof v === 'number') return handleMap.get(v) ?? v;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  const binding = v as Record<string, unknown>;
  const hasTex = typeof binding.texture === 'number' && handleMap.has(binding.texture);
  const hasSmp = typeof binding.sampler === 'number' && handleMap.has(binding.sampler);
  if (!hasTex && !hasSmp) return v;
  return {
    ...binding,
    ...(hasTex ? { texture: handleMap.get(binding.texture as number) } : {}),
    ...(hasSmp ? { sampler: handleMap.get(binding.sampler as number) } : {}),
  };
}

function remapMaterialPayloadHandles(
  raw: Record<string, unknown>,
  out: Record<string, unknown>,
  handleMap: ReadonlyMap<number, number>,
): void {
  if (typeof raw.parent === 'number' && handleMap.has(raw.parent)) {
    out.parent = handleMap.get(raw.parent);
  }
  if (typeof raw.subsurfaceProfile === 'number' && handleMap.has(raw.subsurfaceProfile)) {
    out.subsurfaceProfile = handleMap.get(raw.subsurfaceProfile);
  }
  if (!raw.values || typeof raw.values !== 'object' || Array.isArray(raw.values)) return;
  const remappedValues: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw.values as Record<string, unknown>)) {
    remappedValues[k] = remapMaterialBindingValue(v, handleMap);
  }
  out.values = remappedValues;
}

function remapRuntimeAssetPayload(
  kind: string,
  payload: unknown,
  handleMap: ReadonlyMap<number, number>,
): unknown {
  if (handleMap.size === 0 || payload === null || typeof payload !== 'object') return payload;
  const raw = payload as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  if (kind === 'mesh' && Array.isArray(raw.materialSlots)) {
    out.materialSlots = (raw.materialSlots as readonly unknown[]).map((slot) => {
      if (slot === null || typeof slot !== 'object') return slot;
      const slotRecord = slot as Record<string, unknown>;
      return typeof slotRecord.defaultMaterial === 'number' &&
        handleMap.has(slotRecord.defaultMaterial)
        ? { ...slotRecord, defaultMaterial: handleMap.get(slotRecord.defaultMaterial) }
        : slotRecord;
    });
  } else if (kind === 'material') {
    remapMaterialPayloadHandles(raw, out, handleMap);
  }
  return out;
}

function isRuntimeAssetSnapshot(value: unknown): value is RuntimeAssetSnapshot {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.rootHandle === 'number' &&
    Array.isArray(candidate.entries) &&
    candidate.entries.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as Record<string, unknown>).handle === 'number' &&
        typeof (entry as Record<string, unknown>).kind === 'string',
    )
  );
}

/**
 * Adopt every transitive dependency (textures, samplers, parent materials, subsurface profiles)
 * into the preview World's AssetRegistry and rewrite the root entry's handles before handing a
 * single-entry snapshot to the resource preview owner.
 */
function adoptRuntimeSnapshotDependencies(
  assets: NonNullable<App['assets']>,
  rawSnapshot: unknown,
): { readonly snapshot: unknown; readonly release: () => void } {
  if (!isRuntimeAssetSnapshot(rawSnapshot) || rawSnapshot.entries.length <= 1) {
    return { snapshot: rawSnapshot, release: () => {} };
  }
  const adoptedHandles: AssetHandle[] = [];
  const handleMap = new Map<number, number>();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (let i = adoptedHandles.length - 1; i >= 0; i--) {
      const handle = adoptedHandles[i];
      if (handle !== undefined) assets.release(handle);
    }
    adoptedHandles.length = 0;
  };
  try {
    let rootEntry: RuntimeAssetSnapshotEntry | undefined;
    for (const entry of rawSnapshot.entries) {
      if (entry.handle === rawSnapshot.rootHandle) {
        rootEntry = entry;
        continue;
      }
      const decoded = decodeRuntimeSnapshotPayload(entry.payload);
      const remapped = remapRuntimeAssetPayload(entry.kind, decoded, handleMap);
      const created = assets.create(remapped as Parameters<typeof assets.create>[0]);
      if (!created.ok) throw created.error;
      adoptedHandles.push(created.value);
      handleMap.set(entry.handle, Number(created.value));
    }
    if (rootEntry === undefined) {
      release();
      return { snapshot: rawSnapshot, release: () => {} };
    }
    const remappedRoot: RuntimeAssetSnapshotEntry = {
      ...rootEntry,
      payload: remapRuntimeAssetPayload(rootEntry.kind, rootEntry.payload, handleMap),
    };
    return {
      snapshot: {
        rootHandle: rawSnapshot.rootHandle,
        entries: [remappedRoot],
      } satisfies RuntimeAssetSnapshot,
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

function serializeRuntimePayload(
  value: unknown,
  budget: { bytes: number },
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return typeof value === 'bigint' ? Number(value) : value;
  }
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    budget.bytes += view.byteLength;
    if (budget.bytes > RUNTIME_SNAPSHOT_MAX_BYTES) {
      throw new Error('Runtime asset snapshot exceeds 64 MiB transport budget');
    }
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    return {
      __fxTypedArray: view.constructor.name,
      base64: bytesToBase64(bytes),
    };
  }
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((entry) => serializeRuntimePayload(entry, budget, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'function' || entry === undefined) continue;
    out[key] = serializeRuntimePayload(entry, budget, seen);
  }
  return out;
}

function collectMaterialParamKindSets(raw: Record<string, unknown>): {
  readonly textures: ReadonlySet<string>;
  readonly samplers: ReadonlySet<string>;
} {
  const textures = new Set<string>();
  const samplers = new Set<string>();
  if (!Array.isArray(raw.parameters)) return { textures, samplers };
  for (const p of raw.parameters as readonly Record<string, unknown>[]) {
    if (typeof p?.name !== 'string' || typeof p?.type !== 'string') continue;
    if (p.type.startsWith('texture')) textures.add(p.name);
    else if (p.type === 'sampler') samplers.add(p.name);
  }
  return { textures, samplers };
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function visitMaterialValueEntry(
  assets: NonNullable<App['assets']>,
  key: string,
  val: unknown,
  textures: ReadonlySet<string>,
  samplers: ReadonlySet<string>,
  visit: (handle: number, expectedKind?: string) => void,
): void {
  const visitTexture = (candidate: number): void => {
    for (const texKind of ['texture', 'equirect', 'gpu-texture'] as const) {
      if (assets.validate(candidate as AssetHandle, texKind).ok) {
        visit(candidate, texKind);
        break;
      }
    }
  };
  if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const binding = val as Record<string, unknown>;
    if (isPositiveInt(binding.texture)) visitTexture(binding.texture);
    if (
      isPositiveInt(binding.sampler) &&
      assets.validate(binding.sampler as AssetHandle, 'sampler').ok
    ) {
      visit(binding.sampler, 'sampler');
    }
    return;
  }
  if (!isPositiveInt(val)) return;
  if (textures.has(key) || /(?:Map|Texture|Tex|Cube|Volume)$/i.test(key)) {
    visitTexture(val);
  } else if (
    (samplers.has(key) || /Sampler$/i.test(key)) &&
    assets.validate(val as AssetHandle, 'sampler').ok
  ) {
    visit(val, 'sampler');
  }
}

function visitMaterialRuntimeDependencies(
  assets: NonNullable<App['assets']>,
  raw: Record<string, unknown>,
  visit: (handle: number, expectedKind?: string) => void,
): void {
  if (typeof raw.parent === 'number' && raw.parent > 0) visit(raw.parent, 'material');
  if (typeof raw.subsurfaceProfile === 'number' && raw.subsurfaceProfile > 0) {
    visit(raw.subsurfaceProfile, 'subsurface-profile');
  }
  if (!raw.values || typeof raw.values !== 'object' || Array.isArray(raw.values)) return;
  const { textures, samplers } = collectMaterialParamKindSets(raw);
  for (const [key, val] of Object.entries(raw.values as Record<string, unknown>)) {
    visitMaterialValueEntry(assets, key, val, textures, samplers, visit);
  }
}

function exportRuntimeAssetSnapshot(
  assets: NonNullable<App['assets']>,
  guid: string,
): {
  readonly rootHandle: number;
  readonly entries: readonly {
    readonly handle: number;
    readonly kind: string;
    readonly payload: unknown;
  }[];
} {
  const parsed = parseRuntimeAssetGuid(guid);
  if (!parsed) throw new EngineWorkspaceError('asset-not-found', 'A valid runtime asset GUID');
  const rawEntries: {
    readonly handle: number;
    readonly kind: string;
    readonly raw: Record<string, unknown>;
  }[] = [];
  const visited = new Set<number>();
  const visit = (handle: number, expectedKind?: string): void => {
    if (visited.has(handle) || visited.size >= RUNTIME_SNAPSHOT_MAX_ASSETS) return;
    if (!assets.validate(handle as AssetHandle, expectedKind).ok) return;
    visited.add(handle);
    const readResult = assets.read(handle as AssetHandle);
    if (!readResult.ok) return;
    const raw = readResult.value as Record<string, unknown>;
    const kind = typeof raw.kind === 'string' ? raw.kind : (expectedKind ?? 'mesh');
    // Visit transitive runtime dependencies before emitting this asset so adoption order is topological.
    if (kind === 'mesh' && Array.isArray(raw.materialSlots)) {
      for (const slot of raw.materialSlots as readonly Record<string, unknown>[]) {
        if (typeof slot?.defaultMaterial === 'number') visit(slot.defaultMaterial, 'material');
      }
    } else if (kind === 'material') {
      visitMaterialRuntimeDependencies(assets, raw, visit);
    }
    rawEntries.push({ handle, kind, raw });
  };
  visit(parsed.handle, parsed.kind);
  if (!rawEntries.some((entry) => entry.handle === parsed.handle)) {
    throw new EngineWorkspaceError('asset-not-found', 'The live runtime asset in this World');
  }
  const maxTextureDim = choosePreviewTextureMaxDim(rawEntries);
  const budget = { bytes: 0 };
  const entries = rawEntries.map(({ handle, kind, raw }) => ({
    handle,
    kind,
    payload: serializeRuntimePayload(
      prepareRuntimeAssetForPreview(kind, raw, maxTextureDim),
      budget,
    ),
  }));
  return { rootHandle: parsed.handle, entries };
}

export interface EngineWorkspaceBrowserOptions {
  readonly input?: CanvasInputBoundary;
  /** Registered game reads from this native Play generation. */
  readonly gameReads?: () => Iterable<import('./game-context').GameReadDef>;
  readonly app: App;
  readonly surface?: HTMLElement;
  readonly initialAsset?: EngineWorkspaceAsset;
  readonly initialRuntimeSnapshot?: unknown;
  readonly createPreviewApp?: (input: {
    context: Context;
    canvas: HTMLCanvasElement;
    asset: EngineWorkspaceAsset;
    targetId: string;
  }) => Promise<App>;
  readonly canvas: HTMLCanvasElement;
  readonly project: EngineWorkspaceProject;
  readonly target: EngineWorkspaceTarget;
  readonly transport: {
    request(service: string, payload: unknown): Promise<unknown>;
    subscribe(topic: string, listener: (value: unknown) => void): () => void;
    onDisconnect?(listener: () => void): () => void;
  };
  readonly openResourcePreview?: (
    input: Parameters<
      NonNullable<Parameters<typeof createEngineWorkspaceAppPreview>[0]['openResourcePreview']>
    >[0] & { canvas: HTMLCanvasElement; runtimeSnapshot?: unknown },
  ) => Promise<EngineWorkspaceResourcePreviewOwner>;
  readonly openScenePreview?: OpenWorkspaceScenePreview;
  readonly subscribeAssetReload?: (targetApp: App, listener: (guid: string) => void) => () => void;
}

type CommandInput = EngineWorkspaceCameraInput & {
  readonly intent?: EngineWorkspaceAssistanceIntent;
  readonly frameId?: number;
  readonly deviceGeneration?: number;
  readonly viewIdentity?: string;
  readonly preparation?: number;
  readonly fields?: readonly WorkspaceAssetFieldWrite[];
  readonly runtimeSnapshot?: unknown;
  readonly fieldWrite?: WorkspaceAssetFieldWrite;
  readonly content?: RuntimePackContent;
  readonly guid?: string;
  readonly worldId?: string;
  readonly request?: EngineWorkspaceRuntimePackRequest;
  readonly mode?: 'player' | 'observer' | ViewportOutputMode;
  readonly x?: number;
  readonly y?: number;
  readonly granularity?: EngineWorkspacePickGranularity;
  readonly previewOwner?: string;
  readonly options?: unknown;
  readonly previewTargetId?: string;
  readonly asset?: EngineWorkspaceAsset;
  readonly width?: number;
  readonly height?: number;
  readonly entityId?: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly revision?: number;
  readonly display?: EngineWorkspacePreviewDisplayOptions;
  readonly lighting?: ScenePreviewLightingUpdate;
  readonly uvChannel?: number;
  readonly mesh?: MaterialPreviewMesh;
  readonly backdrop?: MaterialPreviewBackdrop;
  readonly yaw?: number;
  readonly pitch?: number;
  readonly frameLimit?: number;
  readonly eventLimit?: number;
  readonly runId?: string;
};
type ExecuteInput = CommandInput & { readonly signal: AbortSignal };
interface Command {
  readonly kind: 'command' | 'cancel';
  readonly id: string;
  readonly sessionId: string;
  readonly operation: string;
  readonly input: CommandInput;
}

const ISOLATED_CHILD_SERVICES = [
  'world',
  'renderer',
  'assets',
  'levels',
  'pluginPrograms',
  'runtimePacks',
  'input',
  'renderFeatureHost',
  'audio',
  'physics',
  'engineWorkspaceTargetTools',
  'engineWorkspacePresentation',
] as const;

const READ_ONLY_OPERATIONS = new Set([
  'describe',
  'exportRuntimeAsset',
  'scene.tree.get',
  'entity.inspect',
  'preview.texture.get',
  'preview.material.get',
  'camera.get',
  'preview.display.get',
  'preview.lighting.get',
  'target.pick',
  'viewport.output.get',
  'diagnostics.status',
  'diagnostics.profile.capture',
  'diagnostics.rhi.capture',
]);

const DEFAULT_PROFILE_FRAME_LIMIT = 60;
const DEFAULT_PROFILE_EVENT_LIMIT = 4_096;
const PROFILE_CAPTURE_TIMEOUT_MS = 90_000;
const RHI_SNAPSHOT_TIMEOUT_MS = 120_000;

interface WorkspaceProfilerSessionLike {
  readonly captureId: string;
  finish(): unknown;
}

interface WorkspaceProfilerLike {
  startCapture(limits: {
    readonly frameLimit: number;
    readonly eventLimit: number;
    readonly detail?: 'owner' | 'passes' | 'nested';
  }): {
    readonly ok: boolean;
    readonly value?: WorkspaceProfilerSessionLike;
    readonly error?: {
      readonly code: string;
      readonly expected: string;
      readonly hint: string;
      readonly detail?: Readonly<Record<string, unknown>>;
    };
  };
  activeCaptureId(): string | undefined;
  activeSession(): WorkspaceProfilerSessionLike | undefined;
  latestCapture(): unknown;
}

function clampCaptureLimit(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function resolveWorkspaceProfiler(ctx: Context, app: App): WorkspaceProfilerLike | undefined {
  return (
    (ctx.get('profiler', false) as WorkspaceProfilerLike | undefined) ??
    (app.pluginContext?.get?.('profiler', false) as WorkspaceProfilerLike | undefined)
  );
}

function resolveRhiTapeEndpoint(canvas: HTMLCanvasElement): string {
  const baseHref = canvas.ownerDocument?.defaultView?.location?.href ?? globalThis.location?.href;
  return baseHref === undefined
    ? '/__forgeax-debug/tape'
    : new URL('__forgeax-debug/tape', baseHref).href;
}

function createDiagnosticsRunId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  return `view-play-rhi-${randomUuid ?? `${Date.now()}-${Math.floor(Math.random() * 1e6)}`}`;
}

async function waitForProfileCaptureComplete(
  profiler: WorkspaceProfilerLike,
  captureId: string,
  session: WorkspaceProfilerSessionLike,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  timeoutMs = PROFILE_CAPTURE_TIMEOUT_MS,
): Promise<void> {
  if (profiler.activeCaptureId() !== captureId) return;
  const finishIfStillActive = () => {
    if (profiler.activeSession() === session) {
      try {
        session.finish();
      } catch {}
    }
  };
  await new Promise<void>((resolveWait, rejectWait) => {
    let settled = false;
    let removeSubmitted: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (poll !== undefined) clearInterval(poll);
      removeSubmitted?.();
      signal.removeEventListener('abort', onAbort);
    };
    const settleOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveWait();
    };
    const settleErr = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      finishIfStillActive();
      rejectWait(error);
    };
    const checkDone = () => {
      if (profiler.activeCaptureId() !== captureId) settleOk();
    };
    const onAbort = () =>
      settleErr(signal.reason ?? new DOMException('Profile capture cancelled', 'AbortError'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    if (typeof canvas.addEventListener === 'function') {
      removeSubmitted = subscribeBrowserFrameSubmitted(canvas, checkDone);
    }
    poll = setInterval(checkDone, 50);
    timer = setTimeout(
      () =>
        settleErr(
          new EngineWorkspaceError(
            'profile-capture-timeout',
            'The live profiler to finish within its bounded window',
            'Retry with a smaller frame limit or verify that Play frames are advancing.',
            { captureId, timeoutMs },
          ),
        ),
      timeoutMs,
    );
    checkDone();
  });
}

async function captureWorkspaceProfile(
  profiler: WorkspaceProfilerLike | undefined,
  input: ExecuteInput,
  canvas: HTMLCanvasElement,
): Promise<{ readonly captureId: string; readonly capture: unknown }> {
  if (profiler === undefined) {
    throw new EngineWorkspaceError(
      'profile-capture-unavailable',
      'An active profiler capability in the Play session',
      'Restart Play or ensure the development profiler is enabled.',
    );
  }
  const frameLimit = clampCaptureLimit(input.frameLimit, 1, 120, DEFAULT_PROFILE_FRAME_LIMIT);
  const eventLimit = clampCaptureLimit(input.eventLimit, 64, 20_000, DEFAULT_PROFILE_EVENT_LIMIT);
  const started = profiler.startCapture({ frameLimit, eventLimit, detail: 'nested' });
  if (!started.ok || started.value === undefined) {
    const err = started.error;
    const code =
      err?.code === 'capture-already-active'
        ? 'capture-busy'
        : (err?.code ?? 'profile-capture-unavailable');
    throw new EngineWorkspaceError(
      code,
      err?.expected ?? 'The profiler capture to start',
      err?.hint ?? 'Wait for the active capture to complete and retry.',
      err?.detail ?? {},
    );
  }
  const session = started.value;
  await waitForProfileCaptureComplete(profiler, session.captureId, session, canvas, input.signal);
  const capture = profiler.latestCapture();
  if (capture === null || capture === undefined || typeof capture !== 'object') {
    throw new EngineWorkspaceError(
      'profile-capture-unavailable',
      'A completed ProfileCapture artifact',
      'The live profiler finished without returning a capture payload.',
      { captureId: session.captureId },
    );
  }
  return { captureId: session.captureId, capture };
}

async function captureWorkspaceRhi(
  app: App,
  input: ExecuteInput,
  canvas: HTMLCanvasElement,
  fallbackFrameId: number,
): Promise<{
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly runId: string;
  readonly frameId: number;
}> {
  const rhiCapture = app.rhiCapture;
  if (rhiCapture === undefined) {
    throw new EngineWorkspaceError(
      'capture-unavailable',
      'An RHI-capture-armed View Play session',
      'Restart Play with RHI Capture enabled to capture a live GPU frame.',
    );
  }
  const captured = await rhiCapture.captureFrame({
    snapshotTimeoutMs: RHI_SNAPSHOT_TIMEOUT_MS,
    signal: input.signal,
  });
  if (!captured.ok) throw workspaceCommandFailure(captured.error);
  const runId =
    typeof input.runId === 'string' && /^[A-Za-z0-9_-]+$/.test(input.runId)
      ? input.runId
      : createDiagnosticsRunId();
  const endpoint = resolveRhiTapeEndpoint(canvas);
  const uploaded = await rhiCapture.upload(captured.value, {
    runId,
    endpoint,
    signal: input.signal,
  });
  if (!uploaded.ok) throw workspaceCommandFailure(uploaded.error);
  const ref = uploaded.value;
  if (typeof ref.path !== 'string' || typeof ref.digest !== 'string') {
    throw new EngineWorkspaceError(
      'capture-artifact-invalid',
      'A persisted .rhitape artifact reference from the upload endpoint',
      'The tape upload endpoint did not return a local path and digest.',
      { endpoint, runId },
    );
  }
  const submitted = captured.value.submittedFrame;
  const frameId =
    submitted.status === 'complete' || submitted.status === 'remote-complete'
      ? submitted.receipt.frameId
      : fallbackFrameId;
  return {
    path: ref.path,
    digest: ref.digest,
    bytes: typeof ref.bytes === 'number' ? ref.bytes : captured.value.byteLength,
    runId,
    frameId,
  };
}

function copyErrorCauseFields(
  value: object,
  record: Record<string, unknown>,
  depth: number,
  seen: Set<object>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (value instanceof Error || typeof record.name === 'string') {
    if (typeof record.name === 'string') out.name = record.name;
    if (typeof record.message === 'string') out.message = record.message;
    if (typeof record.stack === 'string') out.stack = record.stack;
  }
  for (const key of ['code', 'expected', 'hint', 'message', 'reason']) {
    if (typeof record[key] === 'string' && !(key in out)) out[key] = record[key];
  }
  if (record.detail !== null && typeof record.detail === 'object') {
    out.detail = serializeErrorCause(record.detail, depth + 1, seen);
  }
  const nestedCause = record.cause ?? record.rootCause;
  if (nestedCause !== undefined) {
    out.cause = serializeErrorCause(nestedCause, depth + 1, seen);
  }
  return out;
}

function serializeErrorCause(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (value === null || value === undefined || depth > 6) return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value;
  if (typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value))
    return value.slice(0, 16).map((v) => serializeErrorCause(v, depth + 1, seen));
  const record = value as Record<string, unknown>;
  const out = copyErrorCauseFields(value, record, depth, seen);
  if (Object.keys(out).length === 0) {
    for (const [k, v] of Object.entries(record)) {
      const next = serializeErrorCause(v, depth + 1, seen);
      if (next !== undefined) out[k] = next;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function workspaceCommandFailure(cause: unknown): EngineWorkspaceError {
  if (cause instanceof EngineWorkspaceError) return cause;
  if (cause !== null && typeof cause === 'object') {
    const value = cause as Record<string, unknown>;
    const code = typeof value.code === 'string' ? value.code : 'engine-workspace-browser-failure';
    const expected =
      typeof value.expected === 'string' ? value.expected : 'The workspace command to complete';
    const hint =
      typeof value.hint === 'string'
        ? value.hint
        : typeof value.message === 'string'
          ? value.message
          : `Inspect the structured ${code} failure details.`;
    const detail =
      value.detail !== null && typeof value.detail === 'object'
        ? (value.detail as Readonly<Record<string, unknown>>)
        : {};
    const nestedCause =
      value.cause ?? value.rootCause ?? (cause instanceof Error ? cause.cause : undefined);
    return new EngineWorkspaceError(code, expected, hint, detail, nestedCause);
  }
  return new EngineWorkspaceError(
    'engine-workspace-browser-failure',
    'The workspace command to complete',
    String(cause),
  );
}

function readPreviewRhiWindow(canvas: HTMLCanvasElement, targetId: string, worldIdentity: string) {
  const encoded = canvas.dataset?.forgeaxPreviewRhiWindow;
  if (encoded === undefined || encoded.length > 65_536) return undefined;
  try {
    const parsed = JSON.parse(encoded) as { targetId?: unknown; worldIdentity?: unknown } | null;
    return parsed?.targetId === targetId && parsed.worldIdentity === worldIdentity
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function pickSummaryError(error: { code: string; expected: string; hint: string } | undefined) {
  return error === undefined
    ? undefined
    : { code: error.code, expected: error.expected, hint: error.hint };
}

function captureTimeoutDetail(
  app: App,
  canvas: HTMLCanvasElement,
  targetId: string,
  state: {
    frameFloor: number;
    submittedFrame: number;
    readyCompletedFrame: number;
    presented: boolean;
    errors: readonly unknown[];
  },
) {
  const ins = app.renderer.inspect();
  const rhiCapture = readPreviewRhiWindow(canvas, targetId, app.world.identity);
  return {
    ...(rhiCapture === undefined ? {} : { rhiCapture }),
    targetId,
    worldIdentity: app.world.identity,
    ...state,
    extent: { width: canvas.width, height: canvas.height },
    renderer: {
      state: ins.state,
      surface: ins.surface,
      frame: ins.frame,
      environment: ins.environment,
      recovery: ins.recovery,
      iblBinding: ins.iblBinding,
      featureGraph: ins.featureGraph,
      meshMaterialBindings: ins.meshMaterialBindings?.map(
        ({ worldIdentity, entityKey, bindings, diagnostics, residency }) => ({
          worldIdentity,
          entityKey,
          bindings,
          diagnostics: diagnostics.map(({ code, slotIndex, handle }) => ({
            code,
            slotIndex,
            handle,
          })),
          residency: residency.map(({ readiness, samplers, textures, preparationFailure }) => ({
            readiness,
            samplers,
            textures,
            preparationFailure: pickSummaryError(preparationFailure),
          })),
        }),
      ),
      featureDiagnostics: ins.featureDiagnostics?.map(({ identity, status, latestError }) => ({
        identity,
        status,
        latestError: pickSummaryError(latestError),
      })),
    },
    execution: app.execution.report(),
    errors: state.errors.slice(),
  };
}

function requireEntityId(input: ExecuteInput): string {
  if (typeof input.entityId !== 'string') throw new TypeError('An entity reference is required');
  return input.entityId;
}

/** Owns browser command handling and tools; borrows the existing App and Host. */
const workspaceBrowserCommandsPlugin: Plugin.Object<EngineWorkspaceBrowserOptions> = {
  name: 'forgeax:workspace-browser-commands',
  inject: ['world', 'engineWorkspaceTargetTools'],
  provide: ['engineWorkspacePresentation'],
  async apply(ctx, options) {
    const { app, canvas, target, project, transport, openResourcePreview } = options;
    if (app.world !== ctx.world) throw new Error('Workspace tools require the actual App World');
    const targetTools = ctx.engineWorkspaceTargetTools;
    if (!targetTools) throw new Error('Workspace target tools are unavailable');

    const children = new Map<
      string,
      { dispose: () => Promise<void>; surface: HTMLElement; context: Context }
    >();
    let preview: EngineWorkspacePreview | undefined;
    let disposed = false;
    let workspaceClosed = false;
    let previewOwner: string | undefined;
    let started = false;
    let presented = true;
    let failure: EngineWorkspaceError | undefined;
    let queue = Promise.resolve();
    let unsubscribe = () => {};
    let removeCameraEvents: (() => Promise<void>) | undefined;
    const pending = new Map<string, { controller: AbortController; completion: Promise<void> }>();
    const errors: unknown[] = [];
    let submittedFrame = 0;
    let readyCompleted: BrowserFrameCompleted | undefined;
    let frameFloor = 0;

    if (options.surface)
      ctx.provide('engineWorkspacePresentation', {
        resolveTarget: (targetId) => {
          if (disposed || workspaceClosed) return undefined;
          if (targetId === target.targetId) return preview;
          return children
            .get(targetId)
            ?.context.get('engineWorkspacePresentation', false)
            ?.resolveTarget?.(targetId);
        },
        createSurface: (input) =>
          input?.target?.targetId && input.target.targetId !== target.targetId
            ? children.get(input.target.targetId)?.surface
            : options.surface,
      });
    if (!options.input && app.input?.setInputAllowed)
      ctx.effect(() => {
        app.input?.setInputAllowed?.(false);
        return () => app.input?.setInputAllowed?.(true);
      });
    const onDisconnect = transport.onDisconnect?.bind(transport);
    if (onDisconnect)
      ctx.effect(() =>
        onDisconnect(() => {
          workspaceClosed = true;
          for (const { controller } of pending.values()) controller.abort();
          void releaseWorkspacePlugins(ctx).catch((cause) => {
            failure = workspaceCommandFailure(cause);
          });
        }),
      );
    if (typeof canvas.addEventListener === 'function')
      ctx.effect(() => {
        const removeSubmitted = subscribeBrowserFrameSubmitted(canvas, (frame) => {
          submittedFrame = frame.frameId;
        });
        const completed = (event: Event) => {
          const frame = (event as CustomEvent<BrowserFrameCompleted>).detail;
          if (frame.presentation === 'ready' && frame.frameId > (readyCompleted?.frameId ?? 0))
            readyCompleted = frame;
        };
        canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, completed);
        return () => {
          removeSubmitted();
          canvas.removeEventListener(FORGEAX_FRAME_COMPLETED_EVENT, completed);
        };
      });
    if (!options.input && typeof IntersectionObserver === 'function')
      ctx.effect(() => {
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry || disposed) return;
          presented = entry.isIntersecting;
          if (!started || !preview || failure) return;
          (presented ? app.resume() : app.pause()).unwrap();
        });
        observer.observe(canvas);
        return () => observer.disconnect();
      });

    const assertAvailable = () => {
      if (disposed || workspaceClosed)
        throw new EngineWorkspaceError(
          'engine-workspace-session-closed',
          'The workspace plugin must remain active',
        );
      if (failure) throw failure;
    };
    const closePreview = async () => {
      if (started) app.pause().unwrap();
      const old = preview;
      await old?.close?.({ targetId: target.targetId });
      if (preview === old) {
        preview = undefined;
        previewOwner = undefined;
      }
    };
    const send = async (payload: unknown) => {
      if (!disposed)
        await transport
          .request(engineWorkspaceResultService(target.targetId), payload)
          .catch(() => {});
    };
    function isFatalPreviewRenderError(error: { readonly code: string }): boolean {
      const code = error.code;
      return (
        code === 'render-backend-error' ||
        code === 'device-operation-failed' ||
        code === 'graph-build-failed' ||
        code === 'material-program-not-cooked' ||
        code === 'material-specialization-not-cooked' ||
        code.startsWith('shader-')
      );
    }

    function matchesCustomShaderToken(
      candidate: string,
      failingToken: string,
      failingHash: string | undefined,
    ): boolean {
      const lower = candidate.toLowerCase();
      const token = lower.replace(/[^a-z0-9]/g, '');
      if (failingHash !== undefined && lower.includes(failingHash)) return true;
      return token.includes(failingToken) || (token.length >= 6 && failingToken.includes(token));
    }

    function materialHasCustomToken(
      assets: NonNullable<App['assets']>,
      startHandle: number,
      failingToken: string,
      failingHash: string | undefined,
    ): boolean {
      let current: number | string | undefined = startHandle;
      for (let depth = 0; depth < 16 && typeof current === 'number'; depth++) {
        const read = assets.read(current as AssetHandle<'material'>);
        if (!read.ok || read.value.kind !== 'material') return false;
        const payload = read.value as {
          readonly passes?: readonly { readonly program?: { readonly module?: string } }[];
          readonly surface?: { readonly module?: string; readonly model?: string };
          readonly name?: string;
          readonly parent?: number | string;
        };
        const candidates = [
          payload.name,
          payload.surface?.module,
          payload.surface?.model,
          ...(payload.passes?.map((p) => p.program?.module) ?? []),
        ].filter((v): v is string => typeof v === 'string');
        if (candidates.some((text) => matchesCustomShaderToken(text, failingToken, failingHash)))
          return true;
        current = payload.parent;
      }
      return false;
    }

    function worldHasCustomShaderToken(
      assets: NonNullable<App['assets']>,
      failingToken: string,
      failingHash: string | undefined,
    ): boolean {
      const query = app.world.query({ with: [MeshRenderer] });
      const spans = query.ok ? query.value.spans() : undefined;
      if (!spans?.ok) return false;
      for (const span of spans.value) {
        for (let i = 0; i < span.length; i++) {
          const entity = span.entities[i];
          if (entity === undefined) continue;
          const renderer = app.world.get(entity as EntityHandle, MeshRenderer);
          if (!renderer.ok) continue;
          for (const matHandle of renderer.value.materials) {
            if (matHandle && materialHasCustomToken(assets, matHandle, failingToken, failingHash))
              return true;
          }
        }
      }
      return false;
    }

    function isForeignShaderDeviceError(error: {
      readonly code: string;
      readonly hint: string;
    }): boolean {
      const isShaderValidation =
        error.code === 'shader-compile-failed' ||
        (error.code === 'queue-submit-failed' &&
          /CreateShaderModule|Invalid ShaderModule|CreateRenderPipeline/i.test(error.hint));
      if (!isShaderValidation) return false;
      const customMatch = /standard\.custom\.([a-zA-Z0-9_.:-]+)/.exec(error.hint);
      if (!customMatch?.[1]) return false;
      const failingToken = customMatch[1].toLowerCase().replace(/[^a-z0-9]/g, '');
      const failingHash = /\|h:([0-9a-f]{6,})/i.exec(error.hint)?.[1]?.toLowerCase();
      const assetKind = options.initialAsset?.kind;
      if (
        assetKind === 'texture' ||
        assetKind === 'equirect' ||
        assetKind === 'gpu-texture' ||
        assetKind === 'texture-generator'
      )
        return true;
      const assets = app.assets;
      if (!assets || worldHasCustomShaderToken(assets, failingToken, failingHash)) return false;
      const sourceKey = options.initialAsset?.guid
        ? assets.catalogEntry?.(options.initialAsset.guid)?.sourceKey
        : undefined;
      return !(
        typeof sourceKey === 'string' &&
        matchesCustomShaderToken(sourceKey, failingToken, failingHash)
      );
    }

    const removeErrors = app.onError((error) => {
      if (isForeignShaderDeviceError(error)) return;
      if (errors.length === 32) errors.shift();
      errors.push({
        code: error.code,
        hint: error.hint,
        ...('detail' in error ? { detail: error.detail } : {}),
      });
      const fatalPreviewRender =
        isFatalPreviewRenderError(error) &&
        (options.initialAsset !== undefined ||
          (preview !== undefined && readyCompleted === undefined));
      if (failure || disposed || (app.world.execution.health !== 'poisoned' && !fatalPreviewRender))
        return;
      const hint = workspaceHintText(error.hint, error.expected);
      failure = new EngineWorkspaceError(
        error.code,
        error.expected,
        hint,
        'detail' in error ? { ...error.detail } : {},
      );
      app.pause();
      void send({
        kind: 'failed',
        id: target.sessionId,
        sessionId: target.sessionId,
        targetId: target.targetId,
        error: {
          code: error.code,
          expected: error.expected,
          hint,
          ...('detail' in error ? { detail: error.detail } : {}),
        },
      });
    });

    ctx.effect(() => async () => {
      disposed = true;
      unsubscribe();
      removeErrors();
      const requests = [...pending.values()];
      for (const { controller } of requests) controller.abort();
      try {
        await Promise.all(requests.map(({ completion }) => completion));
        await removeCameraEvents?.();
        for (const child of children.values()) await child.dispose();
        children.clear();
        await closePreview();
      } finally {
        if (!options.initialAsset)
          canvas.ownerDocument.documentElement.removeAttribute('data-forgeax-workspace-ready');
      }
    });

    const active = (input: CommandInput): EngineWorkspacePreview => {
      assertAvailable();
      if (input?.targetId !== target.targetId || !preview || input.previewOwner !== previewOwner)
        throw new EngineWorkspaceError(
          'engine-workspace-target-stale',
          'The current browser target and preview owner',
        );
      return preview;
    };
    const requireCap = <T>(
      input: CommandInput,
      select: (owner: EngineWorkspacePreview) => T | undefined,
      expected: string,
    ): T => {
      const value = select(active(input));
      requireWorkspaceCapability(value, expected);
      return value;
    };
    const requireTools = (input: CommandInput) =>
      requireCap(input, (o) => o.tools, 'The target tools plugin must be active');
    const afterPresentationChange = async (completion: unknown) => {
      const result = await completion;
      frameFloor = submittedFrame;
      return result;
    };

    const captureTimeoutMs = () => (readyCompleted === undefined || !presented ? 30_000 : 10_000);

    const capture: NonNullable<EngineWorkspacePreview['capture']> = async (input) => {
      assertAvailable();
      const current = preview;
      if (!current)
        throw new EngineWorkspaceError('engine-workspace-preview-required', 'An open preview');
      const width = input.width ?? current.target.width;
      const height = input.height ?? current.target.height;
      if (width !== current.target.width || height !== current.target.height)
        throw new Error(
          'Engine workspace capture dimensions must match the active target dimensions',
        );
      const deadline = Date.now() + captureTimeoutMs();
      while (
        !readyCompleted ||
        readyCompleted.frameId <= frameFloor ||
        (readyCompleted.displayMapping !== undefined &&
          (readyCompleted.displayMapping.width !== canvas.width ||
            readyCompleted.displayMapping.height !== canvas.height))
      ) {
        assertAvailable();
        input.signal?.throwIfAborted();
        if (!options.input && !presented) {
          const step = app.stepFrame(0);
          if (
            !step.ok &&
            (step.error.code !== 'app-frame-step-invalid' || step.error.detail.reason !== 'credit')
          )
            throw step.error;
        }
        if (Date.now() >= deadline) {
          const detail = captureTimeoutDetail(app, canvas, target.targetId, {
            frameFloor,
            submittedFrame,
            readyCompletedFrame: readyCompleted?.frameId ?? 0,
            presented,
            errors,
          });
          throw new EngineWorkspaceError(
            'engine-workspace-browser-failure',
            'A new ready frame from the requested Engine preview',
            `Engine workspace did not complete a new ready frame before capture: ${JSON.stringify(detail)}`,
            detail,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      const frameId = readyCompleted.frameId;
      const png = canvas.toDataURL('image/png');
      if (!png.startsWith('data:image/png'))
        throw new Error('Engine workspace canvas returned an invalid PNG');
      frameFloor = frameId;
      const camera = readyCompleted.displayMapping?.camera;
      const viewportOutputMode = targetTools.viewportOutput
        ? (await targetTools.viewportOutput.get()).effectiveMode
        : undefined;
      return {
        targetId: target.targetId,
        worldId: readyCompleted.worldIdentity ?? app.world.identity,
        frameId,
        deviceGeneration: readyCompleted.deviceGeneration,
        width: canvas.width,
        height: canvas.height,
        png,
        objectIdentityAvailable: false as const,
        objectIdentityUnavailableReason: 'capture-image-has-no-hit-data' as const,
        ...(readyCompleted.configurationRevision === undefined
          ? {}
          : { configurationRevision: readyCompleted.configurationRevision }),
        ...(viewportOutputMode === undefined ? {} : { viewportOutputMode }),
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
        ...(errors.length ? { errors: errors.slice() } : {}),
      };
    };

    const resize: NonNullable<EngineWorkspaceAppTargetOptions['resize']> = ({ width, height }) => {
      if (options.input) {
        // Play fills its dedicated iframe via CSS 100%; avoid pinning pixel CSS sizes
        // that clip the canvas inside a wider iframe during host layout transitions.
        canvas.style.width = '100%';
        canvas.style.height = '100%';
      } else {
        const dpr = Math.max(1, canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1);
        canvas.style.width = `${width / dpr}px`;
        canvas.style.height = `${height / dpr}px`;
      }
      syncCanvasDrawingBuffer(canvas, { width, height });
      frameFloor = submittedFrame;
    };

    const openInlinePreview = async (
      input: ExecuteInput,
      childId: string,
      signal: AbortSignal,
    ): Promise<unknown> => {
      if (!options.createPreviewApp || !input.asset)
        throw new EngineWorkspaceError(
          'engine-workspace-capability-unavailable',
          'Independent inline preview assembly',
        );
      const asset = input.asset;
      if (children.has(childId)) throw new Error('Preview identity is already allocated');
      const surface = canvas.ownerDocument.createElement('div');
      const childCanvas = canvas.ownerDocument.createElement('canvas');
      const { url: _url, ...parentTarget } = target;
      const childTarget = {
        ...parentTarget,
        targetId: childId,
        width: input.width ?? target.width,
        height: input.height ?? target.height,
      };
      childCanvas.width = childTarget.width;
      childCanvas.height = childTarget.height;
      surface.append(childCanvas);

      let opened: unknown;
      let childApp: App | undefined;
      let childBrowser: Fiber | undefined;
      const create = options.createPreviewApp;
      const childPlugin: Plugin = {
        name: 'forgeax:workspace-inline-preview',
        async apply(childContext) {
          try {
            const parking = canvas.ownerDocument.createElement('div');
            parking.hidden = true;
            parking.append(surface);
            canvas.ownerDocument.body.append(parking);
            childContext.effect(() => () => {
              surface.remove();
              parking.remove();
            });
            childApp = await create({
              context: childContext,
              canvas: childCanvas,
              asset,
              targetId: childId,
            });
            childBrowser = await childContext.plugin(engineWorkspaceBrowserPlugin, {
              app: childApp,
              canvas: childCanvas,
              surface,
              target: { ...childTarget, worldId: childApp.world.identity },
              project,
              initialAsset: asset,
              ...(input.runtimeSnapshot === undefined
                ? {}
                : { initialRuntimeSnapshot: input.runtimeSnapshot }),
              ...(openResourcePreview ? { openResourcePreview } : {}),
              ...(options.subscribeAssetReload
                ? { subscribeAssetReload: options.subscribeAssetReload }
                : {}),
              transport: {
                async request(_service: string, payload: unknown) {
                  const value = payload as Record<string, unknown>;
                  if (value.kind === 'ready') {
                    opened = value.preview;
                    return {};
                  }
                  return transport.request(engineWorkspaceResultService(target.targetId), value);
                },
                subscribe(topic: string, listener: (value: unknown) => void) {
                  return transport.subscribe(topic, (value) => {
                    const command = value as Command;
                    if (
                      command?.kind === 'cancel' ||
                      (command?.input?.targetId === childId && command.operation !== 'closePreview')
                    )
                      listener(value);
                  });
                },
              },
            });
            await childBrowser.await();
          } catch (cause) {
            throw workspaceCommandFailure(cause);
          }
        },
      };
      const scope = ISOLATED_CHILD_SERVICES.reduce((s, name) => s.isolate(name), ctx);
      const dispose = await ctx.effect(async function* () {
        const fiber = scope.plugin(childPlugin);
        yield joinPluginFiber(fiber);
        yield async () => {
          await childBrowser?.dispose();
          await childApp?.dispose();
        };
        await fiber.await();
        signal.throwIfAborted();
        if (!opened) throw new Error('Inline preview did not publish its target');
      });
      if (!childBrowser) throw new Error('Inline preview did not publish its browser owner');
      children.set(childId, { dispose, surface, context: childBrowser.ctx });
      return opened;
    };

    const openTargetPreview = async (
      command: Command,
      input: ExecuteInput,
      signal: AbortSignal,
    ) => {
      if (options.input)
        throw new EngineWorkspaceError(
          'engine-workspace-operation-unavailable',
          'Asset previews belong to the editing target',
        );
      if (!app.assets || !input.asset)
        throw new TypeError('Workspace requires an asset and AssetRegistry');
      const width = input.width ?? target.width;
      const height = input.height ?? target.height;
      if (![width, height].every((v) => Number.isSafeInteger(v) && v > 0))
        throw new TypeError('Invalid target extent');
      await closePreview();
      signal.throwIfAborted();
      if (app.world.execution.health !== 'poisoned') failure = undefined;
      errors.length = 0;
      await resize({ targetId: target.targetId, width, height });
      const next = await createEngineWorkspaceAppPreview({
        app,
        assets: app.assets,
        asset: input.asset,
        project,
        target: { ...target, width, height },
        capture,
        resize,
        tools: targetTools,
        ...(options.openScenePreview ? { openScenePreview: options.openScenePreview } : {}),
        ...(openResourcePreview === undefined
          ? {}
          : {
              openResourcePreview: async (req) => {
                const targetAssets = app.assets;
                const adoptedDeps =
                  input.runtimeSnapshot === undefined || targetAssets === undefined
                    ? undefined
                    : adoptRuntimeSnapshotDependencies(targetAssets, input.runtimeSnapshot);
                try {
                  const owner = await openResourcePreview({
                    ...req,
                    canvas,
                    ...(adoptedDeps === undefined ? {} : { runtimeSnapshot: adoptedDeps.snapshot }),
                  });
                  if (adoptedDeps === undefined) return owner;
                  return {
                    ...owner,
                    async close() {
                      try {
                        await owner.close?.();
                      } finally {
                        adoptedDeps.release();
                      }
                    },
                  };
                } catch (error) {
                  adoptedDeps?.release();
                  throw error;
                }
              },
            }),
      });
      try {
        assertAvailable();
        signal.throwIfAborted();
        (started ? app.resume() : app.start()).unwrap();
        started = true;
        if (!presented) app.pause().unwrap();
        preview = next;
        previewOwner = command.id;
        frameFloor = submittedFrame;
        return {
          previewOwner,
          target: next.target,
          asset: next.asset,
          assetBinding: next.assetBinding,
          ...(next.lighting ? { lighting: true } : {}),
        };
      } catch (error) {
        await next.close?.();
        throw error;
      }
    };

    const requireTexture = (input: ExecuteInput) => {
      const texture = active(input).texture;
      if (!texture) throw new Error('Texture preview controls are unavailable');
      return texture;
    };
    const requireDisplay = (input: ExecuteInput) =>
      requireCap(input, (o) => o.display, 'A resource preview display plugin');
    const requireMaterial = (input: ExecuteInput) =>
      requireCap(input, (o) => o.material, 'A material preview target');
    const requireLighting = (input: ExecuteInput) =>
      requireCap(input, (o) => o.lighting, 'An interactive scene preview lighting owner');

    type OpHandler = (
      input: ExecuteInput,
      command: Command,
      onInstalled?: (fiber: Fiber) => void,
    ) => unknown;

    const operations: Record<string, OpHandler> = {
      describe: () => ({ project, target }),
      async listAssets() {
        if (!app.assets) throw new Error('Engine workspace requires AssetRegistry');
        return projectEngineWorkspaceAssets((await app.assets.enumerateCatalog()).unwrap());
      },
      inspectAsset: (input) => {
        if (!app.assets || !input.guid)
          throw new Error('Asset inspection requires an AssetRegistry and GUID');
        return inspectEngineWorkspaceAsset(app.assets, input.guid, input.signal);
      },
      exportRuntimeAsset: (input) => {
        if (!app.assets || !input.guid)
          throw new Error('Runtime asset export requires an AssetRegistry and GUID');
        return exportRuntimeAssetSnapshot(app.assets, input.guid);
      },
      async runtimePack(input, _cmd, onInstalled) {
        if (input.targetId !== target.targetId || input.worldId !== app.world.identity)
          throw new EngineWorkspaceError(
            'engine-workspace-target-stale',
            'The actual App World and target',
          );
        if (!input.request) throw new TypeError('A runtime Pack request is required');
        const result = await executeWorkspaceRuntimePack(
          ctx,
          app,
          input.request,
          input.signal,
          input.connectionId,
        );
        if (result.installed) onInstalled?.(result.installed);
        return result.value;
      },
      openPreview: (input, command) =>
        input.previewTargetId && input.previewTargetId !== target.targetId
          ? openInlinePreview(input, input.previewTargetId, input.signal)
          : openTargetPreview(command, input, input.signal),
      async closePreview(input) {
        const child = input.targetId ? children.get(input.targetId) : undefined;
        if (child && input.targetId) {
          await child.dispose();
          if (children.get(input.targetId) === child) children.delete(input.targetId);
          return { closed: true, targetId: input.targetId };
        }
        if (input.previewOwner !== previewOwner) return { closed: false, stale: true };
        await closePreview();
        return { closed: true, targetId: target.targetId };
      },
      async 'authoring.write'(input) {
        const owner = active(input);
        if (!owner.writeAssetField || !input.fieldWrite)
          throw new TypeError('This target has no asset authoring capability');
        await owner.writeAssetField(input.fieldWrite);
        return { applied: true };
      },
      async 'authoring.prepare'(input) {
        const owner = active(input);
        if (!owner.prepareAssetContent || !input.content)
          throw new TypeError('This target has no author generation capability');
        return owner.prepareAssetContent(
          decodePackData(input.content) as RuntimePackContent,
          input.signal,
        );
      },
      async 'authoring.commit'(input) {
        const owner = active(input);
        if (
          !owner.commitAssetContent ||
          typeof input.preparation !== 'number' ||
          !Array.isArray(input.fields)
        )
          throw new TypeError('This target has no prepared author content');
        await owner.commitAssetContent(
          input.preparation,
          input.fields as WorkspaceAssetFieldWrite[],
        );
        if (owner.assetBinding !== undefined) {
          void send({
            kind: 'preview-updated',
            sessionId: target.sessionId,
            targetId: owner.target.targetId,
            assetBinding: owner.assetBinding,
          });
        }
        return null;
      },
      'target.control': (input) => {
        if (input.mode !== 'player' && input.mode !== 'observer')
          throw new TypeError('Invalid control mode');
        return requireCap(
          input,
          (o) => o.setControl,
          'Game input control tools',
        )({
          ...input,
          mode: input.mode,
        });
      },
      async resize(input) {
        if (typeof input.width !== 'number' || typeof input.height !== 'number')
          throw new TypeError('Workspace resize requires output dimensions');
        return {
          target: await active(input).resize?.({
            ...input,
            width: input.width,
            height: input.height,
          }),
        };
      },
      capture: (input) => active(input).capture?.(input),
      'camera.get': (input) => active(input).getCamera(input),
      'camera.begin': (input) => active(input).beginCameraInteraction?.(input),
      'camera.update': (input) => afterPresentationChange(active(input).updateCameraDraft?.(input)),
      'camera.commit': (input) => afterPresentationChange(active(input).commitCamera?.(input)),
      'camera.abort': (input) =>
        afterPresentationChange(active(input).abortCameraInteraction?.(input)),
      'camera.revoke': (input) => {
        if (typeof input.connectionId !== 'string')
          throw new TypeError('A connection identity is required');
        return active(input).revokeConnection?.({
          targetId: input.targetId,
          connectionId: input.connectionId,
        });
      },
      'target.pick': (input) => {
        if (
          typeof input.x !== 'number' ||
          typeof input.y !== 'number' ||
          !Number.isFinite(input.x) ||
          !Number.isFinite(input.y)
        )
          throw new TypeError('Picking requires finite output pixels');
        const pick = requireTools(input).pick;
        requireWorkspaceCapability(pick, 'Display picking tools');
        return pick(workspacePickRequest({ ...input, x: input.x, y: input.y }, input.signal));
      },
      'target.assistance': (input) => {
        if (input.intent === undefined) throw new TypeError('An editor assistance intent');
        const assistance = requireTools(input).assistance;
        requireWorkspaceCapability(assistance, 'Editor assistance tools');
        return assistance({
          intent: input.intent,
          ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        });
      },
      'entity.highlight': (input) =>
        requireTools(input).highlight?.(input.entityId ? { entityId: input.entityId } : {}) ?? {
          available: false,
        },
      'scene.tree.get': (input) => requireTools(input).tree(input),
      'entity.inspect': (input) =>
        requireTools(input).inspect({ entityId: requireEntityId(input), signal: input.signal }),
      'entity.focus': (input) => requireTools(input).focus({ entityId: requireEntityId(input) }),
      'viewport.output.get': (input) => {
        const vp = requireTools(input).viewportOutput;
        return vp ? vp.get() : defaultViewportOutputInspection();
      },
      'viewport.output.set': (input) => {
        if (!isViewportOutputMode(input.mode))
          throw new TypeError(`Unsupported viewport output mode: ${String(input.mode)}`);
        const vp = requireTools(input).viewportOutput;
        requireWorkspaceCapability(vp, 'Viewport output visualization tools');
        const result = vp.set({ mode: input.mode });
        frameFloor = submittedFrame;
        return result;
      },
      'preview.lighting.get': (input) => requireLighting(input).get(input.signal),
      'preview.lighting.set': (input) =>
        afterPresentationChange(requireLighting(input).set(input.lighting ?? {}, input.signal)),
      'preview.texture.get': (input) => requireTexture(input).get(),
      'preview.texture.set': (input) =>
        afterPresentationChange(requireTexture(input).set(input.options)),
      'preview.display.get': (input) =>
        requireDisplay(input).get(
          input.uvChannel === undefined ? undefined : { uvChannel: input.uvChannel },
        ),
      'preview.display.set': (input) =>
        afterPresentationChange(requireDisplay(input).set(input.display ?? {})),
      'preview.material.get': (input) => requireMaterial(input).get(),
      'preview.material.set': (input) =>
        afterPresentationChange(
          requireMaterial(input).set(
            input.backdrop === undefined && input.mesh !== undefined
              ? input.mesh
              : {
                  ...(input.mesh === undefined ? {} : { mesh: input.mesh }),
                  ...(input.backdrop === undefined ? {} : { backdrop: input.backdrop }),
                },
          ),
        ),
      'preview.material.rotate': (input) =>
        afterPresentationChange(
          requireMaterial(input).rotate({ yaw: input.yaw as number, pitch: input.pitch as number }),
        ),
      'preview.material.reset': (input) => afterPresentationChange(requireMaterial(input).reset()),
      'diagnostics.status': () => ({
        profilerAvailable: resolveWorkspaceProfiler(ctx, app) !== undefined,
        rhiCaptureAvailable: app.rhiCapture !== undefined,
        frameId: submittedFrame,
      }),
      'diagnostics.profile.capture': (input) =>
        captureWorkspaceProfile(resolveWorkspaceProfiler(ctx, app), input, canvas),
      'diagnostics.rhi.capture': (input) => captureWorkspaceRhi(app, input, canvas, submittedFrame),
    };

    const execute = async (
      command: Command,
      signal: AbortSignal,
      onInstalled?: (fiber: Fiber) => void,
    ): Promise<unknown> => {
      if (command.operation === 'closeWorkspace') {
        workspaceClosed = true;
        if (failure?.detail.cleanup === 'failed' || failure?.detail.cleanup === 'timeout')
          throw failure;
        await releaseWorkspacePlugins(ctx);
        return { cleanup: 'completed' };
      }
      assertAvailable();
      signal.throwIfAborted();
      const handler = operations[command.operation];
      if (!handler)
        throw new EngineWorkspaceError(
          'engine-workspace-operation-unavailable',
          'An installed workspace operation',
        );
      return handler({ ...command.input, signal }, command, onInstalled);
    };

    if (options.input) {
      preview = createEngineWorkspaceAppTarget({
        app,
        target,
        tools: targetTools,
        capture,
        resize,
      });
      previewOwner = target.sessionId;
      removeCameraEvents = bindWorkspaceCameraEvents(canvas, options.input, preview);
    }

    unsubscribe = transport.subscribe(ENGINE_WORKSPACE_COMMAND_TOPIC, (value) => {
      if (!value || typeof value !== 'object') return;
      const command = value as Command;
      if (disposed || command.sessionId !== target.sessionId || typeof command.id !== 'string')
        return;
      if (command.kind === 'cancel') {
        pending.get(command.id)?.controller.abort();
        return;
      }
      if (command.kind !== 'command' || pending.has(command.id)) return;
      if (
        command.input?.targetId &&
        command.input.targetId !== target.targetId &&
        !(command.operation === 'closePreview' && children.has(command.input.targetId))
      )
        return;
      const controller = new AbortController();
      const run = async () => {
        let installed: Fiber | undefined;
        try {
          const result = await execute(command, controller.signal, (fiber) => {
            installed = fiber;
          });
          if (controller.signal.aborted && previewOwner === command.id) await closePreview();
          controller.signal.throwIfAborted();
          if (command.operation === 'entity.inspect') active(command.input);
          await send({
            kind: 'result',
            id: command.id,
            sessionId: target.sessionId,
            targetId: target.targetId,
            ok: true,
            value: result,
          });
          controller.signal.throwIfAborted();
        } catch (cause) {
          let reported = cause;
          if (installed) {
            try {
              await disposeWorkspacePluginFiber(installed);
            } catch (cleanup) {
              reported = cleanup;
            }
          }
          const error = workspaceCommandFailure(reported);
          if (error.detail.cleanup === 'failed' || error.detail.cleanup === 'timeout')
            failure = error;
          await send({
            kind: 'result',
            id: command.id,
            sessionId: target.sessionId,
            targetId: target.targetId,
            ok: false,
            error: {
              code: error.code,
              expected: error.expected,
              hint: error.hint,
              message: error.message,
              ...('detail' in error ? { detail: error.detail } : {}),
              ...(error.cause === undefined ? {} : { cause: serializeErrorCause(error.cause) }),
            },
          });
        } finally {
          pending.delete(command.id);
        }
      };
      const readOnly = READ_ONLY_OPERATIONS.has(command.operation);
      const completion = (readOnly ? Promise.resolve() : queue).then(run, run);
      pending.set(command.id, { controller, completion });
      if (!readOnly) queue = completion;
    });

    if (options.subscribeAssetReload) {
      const offReload = options.subscribeAssetReload(app, (reloadedGuid) => {
        if (disposed || workspaceClosed || !preview) return;
        const previewGuid = preview.asset?.guid?.toLowerCase();
        if (previewGuid && reloadedGuid.toLowerCase() !== previewGuid) return;
        preview.refreshContent?.();
        void send({
          kind: 'preview-updated',
          sessionId: target.sessionId,
          targetId: target.targetId,
          assetBinding: preview.assetBinding,
        });
      });
      ctx.effect(() => offReload);
    }

    let opened: unknown;
    if (options.initialAsset)
      try {
        opened = await execute(
          {
            kind: 'command',
            id: target.targetId,
            sessionId: target.sessionId,
            operation: 'openPreview',
            input: {
              targetId: target.targetId,
              asset: options.initialAsset,
              ...(options.initialRuntimeSnapshot === undefined
                ? {}
                : { runtimeSnapshot: options.initialRuntimeSnapshot }),
              width: target.width,
              height: target.height,
            },
          },
          new AbortController().signal,
        );
      } catch (cause) {
        throw workspaceCommandFailure(cause);
      }
    canvas.ownerDocument.documentElement.dataset.forgeaxWorkspaceReady = 'true';
    await send({
      kind: 'ready',
      id: target.sessionId,
      sessionId: target.sessionId,
      targetId: target.targetId,
      project,
      target,
      ...(opened ? { preview: opened } : {}),
    });
  },
};

/** Native child Fibers publish tools before activating their command consumer. */
export const engineWorkspaceBrowserPlugin: Plugin.Object<EngineWorkspaceBrowserOptions> = {
  name: 'forgeax:workspace-browser',
  inject: ['world'],
  async apply(ctx, options) {
    await ctx.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: options.target.targetId,
      ...(typeof options.canvas.addEventListener === 'function'
        ? { display: { canvas: options.canvas, app: options.app } }
        : {}),
      ...(options.input ? { input: options.input } : {}),
      ...(options.input && options.gameReads ? { gameReads: options.gameReads } : {}),
      ...(options.app.observation === undefined ? {} : { observation: options.app.observation }),
    });
    await ctx.plugin(workspaceBrowserCommandsPlugin, options);
  },
};

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    engineWorkspaceInput?: CanvasInputBoundary;
  }
}

/** Owns the one physical game input backend before App borrows its game view. */
export const engineWorkspaceInputPlugin: Plugin.Object<{ canvas: HTMLCanvasElement }> = {
  name: 'forgeax:workspace-input',
  provide: ['engineWorkspaceInput'],
  apply(ctx, { canvas }) {
    const remove = attachBrowserInputBackend(canvas);
    ctx.effect(() => remove);
    const boundary = createCanvasInputBoundary(remove.backend);
    boundary.grantGame();
    ctx.provide('engineWorkspaceInput', boundary);
  },
};
