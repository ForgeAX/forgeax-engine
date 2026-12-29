// Zero-Node C-ABI adapter bridging `globalThis.__forgeaxNative` (Layer 2 V8 Host)
// to the full RenderKernel / UiDocument / Canvas2D / Codec / Video runtime facade.
// Automatically batches high-frequency Canvas2D (FXC2) and UiDocument (FXU1) writes
// into reusable binary command buffers and flushes lazily before readbacks or paints.

import type { ForgeaxNativeCAbiHost } from './abi.generated.js';
import { FORGEAX_NATIVE_ABI_HASH, FORGEAX_NATIVE_ABI_VERSION } from './abi-meta.generated.js';
import { Canvas2DBatchEncoder } from './canvas2d-batch.js';
import { decodeWindowEventBatch } from './event-batch.js';
import { UiMutationBatchEncoder } from './ui-batch.js';

export const FORGEAX_NATIVE_HANDLE = Symbol.for('forgeax.native.handle');

const EMPTY_BYTES = new Uint8Array(0);
const textDecoder = new TextDecoder();
/** Window events that never mutate drawable dimensions, DPI scale, visibility, focus, or safe-area facts. */
const BENIGN_WINDOW_FACT_EVENTS = new Set<string>([
  'redraw',
  'key-down',
  'key-up',
  'pointer-move',
  'pointer-down',
  'pointer-up',
  'pointer-wheel',
  'pointer-pinch',
  'pointer-leave',
  'pointer-relative',
  'ime-preedit',
  'ime-commit',
  'ime-cancel',
]);

function viewAsBytes(view: ArrayBufferView | Uint8Array | null | undefined): Uint8Array {
  if (!view) return EMPTY_BYTES;
  if (view instanceof Uint8Array) return view;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function requireFn<K extends keyof ForgeaxNativeCAbiHost>(
  host: ForgeaxNativeCAbiHost,
  key: K,
): NonNullable<ForgeaxNativeCAbiHost[K]> {
  const fn = host[key];
  if (typeof fn !== 'function') {
    throw new Error(`ForgeAX C-ABI host missing required capability: ${String(key)}`);
  }
  return fn as NonNullable<ForgeaxNativeCAbiHost[K]>;
}

function encodeBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.byteLength; i += chunk) {
      const slice = bytes.subarray(i, Math.min(i + chunk, bytes.byteLength));
      bin += String.fromCharCode(...slice);
    }
    return btoa(bin);
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.byteLength ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < bytes.byteLength ? (bytes[i + 2] ?? 0) : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(n >>> 18) & 63];
    out += alphabet[(n >>> 12) & 63];
    out += i + 1 < bytes.byteLength ? alphabet[(n >>> 6) & 63] : '=';
    out += i + 2 < bytes.byteLength ? alphabet[n & 63] : '=';
  }
  return out;
}

function extractHandle(obj: unknown, label: string): bigint {
  if (typeof obj === 'bigint') return obj;
  if (obj && typeof obj === 'object') {
    const tagged = (obj as Record<PropertyKey, unknown>)[FORGEAX_NATIVE_HANDLE];
    if (typeof tagged === 'bigint') return tagged;
    const raw = (obj as { rawNativeHandle?: unknown }).rawNativeHandle;
    if (raw && typeof raw === 'object') {
      const inner = (raw as Record<PropertyKey, unknown>)[FORGEAX_NATIVE_HANDLE];
      if (typeof inner === 'bigint') return inner;
    }
  }
  throw new TypeError(`Expected ${label} backed by a Layer 1 generational u64 handle`);
}

function toBigUint64Array(values: readonly (string | number | bigint)[]): BigUint64Array {
  const out = new BigUint64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    out[i] = BigInt(values[i] ?? 0);
  }
  return out;
}

export interface ForgeaxNativeCAbiHostWithAsync extends ForgeaxNativeCAbiHost {
  codecTranscodeKtx2Async?(bytes: Uint8Array, targetFormat: string): Promise<Uint8Array>;
  codecUnpackNativeKtx2Async?(bytes: Uint8Array): Promise<Uint8Array>;
  codecZstdDecompressAsync?(bytes: Uint8Array): Promise<Uint8Array>;
  codecDecodeMeshoptAsync?(
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): Promise<Uint8Array>;
  codecDecodeImageRgbaAsync?(bytes: Uint8Array): Promise<Uint8Array>;
  codecDecodeDracoAsync?(bytes: Uint8Array, configJson?: string): Promise<Uint8Array>;
}

export interface CabiKtx2Output {
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly isSrgb: boolean;
  readonly hasAlpha: boolean;
  readonly levels: readonly {
    readonly level: number;
    readonly width: number;
    readonly height: number;
    readonly byteOffset: number;
    readonly byteLength: number;
  }[];
  readonly data: Uint8Array;
}

export interface CabiDracoAttribute {
  readonly name: string;
  readonly itemSize: number;
  readonly arrayType: string;
  readonly normalized: boolean;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface CabiDracoIndex {
  readonly count: number;
  readonly arrayType: string;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface CabiDracoOutput {
  readonly numPoints: number;
  readonly index: CabiDracoIndex | null;
  readonly attributes: readonly CabiDracoAttribute[];
  readonly data: Uint8Array;
}

/**
 * Lightweight Game Native Extension Registry SPI (Layer 1/2).
 * Engine core holds zero game logic; games register native modules statically (iOS/Android)
 * or load them dynamically (Desktop `.dylib`/`.so`/`.dll`, Android `.so`) and pass binary
 * TypedArray/ArrayBuffer payloads with zero-copy output lifetime ownership.
 */
export interface NativeExtensionRegistry {
  loadLibrary(path: string): string;
  list(): string[];
  has(name: string): boolean;
  invoke(name: string, method: string, payload?: ArrayBufferView | Uint8Array): Uint8Array;
  unregister(name: string): boolean;
}

function decodeFramedKtx2(raw: Uint8Array, label: string): CabiKtx2Output {
  if (raw.byteLength < 4) {
    throw new Error(`Invalid ${label} payload (${raw.byteLength} bytes)`);
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const metaLen = dv.getUint32(0, true);
  const metaEnd = 4 + metaLen;
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, metaEnd))) as Omit<
    CabiKtx2Output,
    'data'
  >;
  return {
    format: meta.format,
    width: meta.width,
    height: meta.height,
    isSrgb: meta.isSrgb,
    hasAlpha: meta.hasAlpha,
    levels: meta.levels,
    data: raw.subarray(metaEnd),
  };
}

function decodeFramedDraco(raw: Uint8Array): CabiDracoOutput {
  if (raw.byteLength < 4) {
    throw new Error(`Invalid codecDecodeDraco payload (${raw.byteLength} bytes)`);
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const metaLen = dv.getUint32(0, true);
  const metaEnd = 4 + metaLen;
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, metaEnd))) as Omit<
    CabiDracoOutput,
    'data'
  >;
  return {
    numPoints: meta.numPoints,
    index: meta.index ?? null,
    attributes: meta.attributes,
    data: raw.subarray(metaEnd),
  };
}

export function getGlobalForgeaxNative(): ForgeaxNativeCAbiHostWithAsync | undefined {
  const candidate = (globalThis as Record<string, unknown>).__forgeaxNative as
    | ForgeaxNativeCAbiHostWithAsync
    | undefined;
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.runtimeVersion === 'function' &&
    typeof candidate.abiHash === 'bigint'
  ) {
    return candidate;
  }
  return undefined;
}

export function hasGlobalForgeaxNative(): boolean {
  return getGlobalForgeaxNative() !== undefined;
}

export function createNativeExtensionRegistry(
  hostOverride?: ForgeaxNativeCAbiHost,
): NativeExtensionRegistry | undefined {
  const host = hostOverride ?? getGlobalForgeaxNative();
  if (!host || typeof host.extInvoke !== 'function') return undefined;
  return {
    loadLibrary: (path: string) => requireFn(host, 'extLoadLibrary')(path),
    list: () => JSON.parse(requireFn(host, 'extListJson')()) as string[],
    has: (name: string) => requireFn(host, 'extHas')(name),
    invoke: (name: string, method: string, payload?: ArrayBufferView | Uint8Array) =>
      requireFn(host, 'extInvoke')(name, method, viewAsBytes(payload)),
    unregister: (name: string) => requireFn(host, 'extUnregister')(name),
  };
}

export interface CabiNativeAddonModule {
  readonly abiVersion: number;
  readonly abiHash: bigint;
  nativeKernelVersion(): string;
  readonly NativeRenderKernelHandle: new (
    maxInFlight?: number,
    windowOptionsJson?: string | null,
  ) => CabiRenderKernelHandle;
  readonly NativeCanvas2D: new (width: number, height: number) => CabiCanvas2DHandle;
  readonly NativeUiDocument: {
    new (
      html: string,
      width: number,
      height: number,
      scale: number,
      font: Uint8Array,
    ): CabiUiDocumentHandle;
    with_resources(
      html: string,
      width: number,
      height: number,
      scale: number,
      font: Uint8Array,
      fontFamily?: string | null,
      baseUrl?: string | null,
    ): CabiUiDocumentHandle;
  };
  readonly NativeVideoDecoder: new (file: string, loop: boolean) => CabiVideoDecoderHandle;
  decodeImageRgba(bytes: Uint8Array): {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  };
  decodeImageRgbaAsync(bytes: Uint8Array): Promise<{
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  }>;
  transcodeKtx2NativeAsync(bytes: Uint8Array, targetFormat: string): Promise<CabiKtx2Output>;
  unpackNativeKtx2Async(bytes: Uint8Array): Promise<CabiKtx2Output>;
  decompressZstdNativeSync(bytes: Uint8Array): Uint8Array;
  decompressZstdNativeAsync(bytes: Uint8Array): Promise<Uint8Array>;
  decodeMeshoptNativeSync(
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): Uint8Array;
  decodeMeshoptNativeAsync(
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter?: string,
  ): Promise<Uint8Array>;
  decodeDracoNativeAsync(bytes: Uint8Array, configJson?: string): Promise<CabiDracoOutput>;
  extLoadLibraryNative(path: string): string;
  extListJsonNative(): string;
  extHasNative(name: string): boolean;
  extInvokeNative(name: string, method: string, payload: Uint8Array): Uint8Array;
  extUnregisterNative(name: string): boolean;
  rhiReplayOpen(tapeBytes: Uint8Array): number;
  rhiReplayInfoJson(session: number): string;
  rhiReplayReadResources(session: number, requestJson: string): Uint8Array;
  rhiReplayTimeFrame(session: number, optionsJson?: string): Uint8Array;
  rhiReplayClose(session: number): void;
  physicsCreateWorld(dim: number, configJson?: string): bigint;
  physicsDisposeWorld(world: bigint | number): void;
  physicsExecBatchFxp1(world: bigint | number, cmdBytes: Uint8Array): Uint8Array;
  physicsQueryFxp1(world: bigint | number, queryBytes: Uint8Array): Uint8Array;
  physicsSnapshot(world: bigint | number): Uint8Array;
  physicsRestore(world: bigint | number, bytes: Uint8Array): boolean;
  physicsCapabilitiesJson(world: bigint | number): string;
}

export interface CabiRenderKernelHandle {
  readonly [FORGEAX_NATIVE_HANDLE]: bigint;
  createOffscreen(): CabiRenderKernelHandle;
  importOffscreenTexture(source: CabiRenderKernelHandle, texture: number): number;
  pollWindowEvents(): unknown[];
  resizeWindow(width: number, height: number): void;
  windowSize(): number[];
  windowFacts(): Record<string, unknown>;
  setWindowFullscreen(enabled: boolean): boolean;
  setFullscreen(fullscreen: boolean): boolean;
  requestRedraw(): void;
  setPointerLock(locked: boolean): boolean;
  setImeArea(area?: number[] | null): number;
  createMesh(descJson: string, vertexBytes: Uint8Array, indexBytes?: Uint8Array): number;
  setMeshExternalVertexBuffer(id: number, bufferId: number): void;
  updateMeshVertices(id: number, vertexBytes: Uint8Array): void;
  updateMeshIndices(id: number, indexBytes: Uint8Array, byteOffset?: number): void;
  updateMeshSubmeshes(id: number, submeshesJson: string): void;
  destroyMesh(id: number): void;
  createTexture(descJson: string, initialBytes?: Uint8Array): number;
  destroyTexture(id: number): void;
  createDynamicTexture(width: number, height: number, formatCode: number): number;
  uploadDynamicTexture(
    id: number,
    revision: number,
    width: number,
    height: number,
    bytes: Uint8Array,
    asyncUpload?: boolean,
  ): boolean;
  destroyDynamicTexture(id: number): void;
  createBuffer(descJson: string, initialBytes?: Uint8Array): number;
  writeBuffer(id: number, offset: number, bytes: Uint8Array): void;
  destroyBuffer(id: number): void;
  createSampler(descJson: string): number;
  destroySampler(id: number): void;
  registerShaderProgram(descJson: string): number;
  destroyShaderProgram(id: number): void;
  createMaterial(descJson: string, initialParamBytes: Uint8Array): number;
  updateMaterialParams(id: number, paramBytes: Uint8Array): void;
  destroyMaterial(id: number): void;
  setSkinJoints(slotOffset: number, jointMatrices: Float32Array): void;
  supportsScene4Bgl(): boolean;
  supportsSplitVertexStreams?(): boolean;
  commitSceneDelta(bytes: Uint8Array): number;
  beginFrame(frameId: number, width: number, height: number): void;
  cull(
    viewProj: Float32Array,
    cameraPos: Float32Array,
    layerMask: number,
    flags: number,
    lodBias: number,
  ): unknown;
  submitFrameSync(inputCmds: Uint32Array, uniformBytes: Uint8Array): unknown;
  enqueueFrame(
    frameId: number,
    width: number,
    height: number,
    cullsBytes: Uint8Array,
    inputCmds: Uint32Array,
    uniformBytes: Uint8Array,
    deltaBytes?: Uint8Array,
  ): void;
  finishFrame(wait: boolean): unknown;
  submitPipelinedFrameAsync(
    frameId: number,
    width: number,
    height: number,
    deltaBytes: Uint8Array | null,
    cullsPayload: Uint8Array | string,
    inputCmds: Uint32Array,
    uniformBytes: Uint8Array,
  ): number;
  readbackPoolTexture(slotId: number): { width: number; height: number; pixels: Uint8Array };
  readbackBuffer(bufId: number, offset: number, size: number): Uint8Array;
  beginReadBuffer?(bufId: number, size: number): number;
  pollReadBuffer?(ticketId: number): Uint8Array;
  readbackTicket(ticketId: number): {
    width: number;
    height: number;
    format: string;
    pixels: Uint8Array;
  };
  flush(): void;
  trimPoolTextures(): number;
  recoverDevice(): number;
  armRhiCapture(optionsJson?: string): number;
  takeRhiCapture(captureId: number): Uint8Array;
  stats(): Record<string, unknown>;
  setPassLabels(labels: readonly string[]): void;
  enablePassTiming(maxPasses?: number, maxFrames?: number): boolean;
  takePassTimingJson(): string;
  dispose(): void;
}

export interface CabiCanvas2DHandle {
  readonly [FORGEAX_NATIVE_HANDLE]: bigint;
  readonly width: number;
  readonly height: number;
  flush(): number;
  revision(): number;
  resize(width: number, height: number): void;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  resetTransform(): void;
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(sx: number, sy: number): void;
  setGlobalAlpha(alpha: number): void;
  setGlobalCompositeOperation(op: string): void;
  setFillColor(css: string): void;
  setStrokeColor(css: string): void;
  setFillLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setStrokeLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setFillRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setStrokeRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setLineWidth(w: number): void;
  setLineCap(cap: string): void;
  setLineJoin(join: string): void;
  setMiterLimit(limit: number): void;
  setLineDash(dashes: number[]): void;
  setLineDashOffset(offset: number): void;
  setFont(font: string): void;
  setTextAlign(align: string): void;
  setTextBaseline(baseline: string): void;
  beginPath(): void;
  pushPath(): void;
  popPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  roundRect(x: number, y: number, w: number, h: number, r: number): void;
  arc(cx: number, cy: number, radius: number, start: number, end: number, ccw: boolean): void;
  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rotation: number,
    start: number,
    end: number,
    ccw: boolean,
  ): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fill(evenOdd?: boolean): void;
  stroke(): void;
  clip(evenOdd?: boolean): void;
  drawImageCanvas(
    src: CabiCanvas2DHandle,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  drawImageRgba(
    rgba: Uint8Array,
    imgW: number,
    imgH: number,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  measureText(text: string): number;
  fillText(text: string, x: number, y: number, maxWidth?: number | null): void;
  strokeText(text: string, x: number, y: number, maxWidth?: number | null): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): Uint8Array;
  encodePngDataUrl(): string;
  putImageData(rgba: Uint8Array, w: number, h: number, dx: number, dy: number): void;
  uploadToKernel(kernel: unknown, texId: number, revision: number, lastUploadedRev: number): number;
  dispose(): void;
}

export interface CabiUiDocumentHandle {
  readonly [FORGEAX_NATIVE_HANDLE]: bigint;
  flushMutations(): number;
  free(): void;
  add_font(font: Uint8Array, familyName?: string | null): void;
  sync_canvas_node(id: bigint, canvas: CabiCanvas2DHandle): boolean;
  set_canvas_layer_promoted(id: bigint, promoted: boolean): void;
  element_layer_rect(id: bigint): Float64Array;
  batch_geometry?(ids: BigUint64Array): Float64Array;
  layout_version(): number;
  needs_clock_tick(): boolean;
  next_animation_wake_ms(): number;
  resize_box_metrics(id: bigint): Float64Array;
  set_canvas_texture(id: bigint, texture: number, width: number, height: number): void;
  resource_requests(): Uint32Array;
  resource_url(id: number): string;
  resource_response(id: number, bytes: Uint8Array): void;
  resource_failed(id: number, message: string): void;
  resource_errors(): string[];
  root(): bigint;
  document_element(): bigint;
  node_type(id: bigint): number;
  clone_node(id: bigint, deep: boolean): bigint;
  template_content(id: bigint): bigint;
  tag_name(id: bigint): string;
  namespace_uri(id: bigint): string | null;
  parent(id: bigint): bigint;
  children(id: bigint): BigUint64Array;
  query(scope: bigint, selector: string): BigUint64Array;
  matches(id: bigint, selector: string): boolean;
  create_element(tag: string): bigint;
  create_element_ns(namespace: string | null, tag: string): bigint;
  create_text(text: string): bigint;
  create_fragment(): bigint;
  attach_shadow(id: bigint): bigint;
  shadow_root(id: bigint): bigint;
  shadow_host(id: bigint): bigint;
  attribute(id: bigint, attr: string): string | null;
  attribute_names(id: bigint): string[];
  set_attribute(id: bigint, attr: string, value: string | null): void;
  show_modal(id: bigint): boolean;
  active_modal(): bigint;
  insert(parent: bigint, child: bigint, before: bigint): void;
  remove(id: bigint): void;
  text_content(id: bigint): string;
  set_text_content(id: bigint, text: string): void;
  inner_html(id: bigint): string;
  set_inner_html(id: bigint, html: string): void;
  style_value(id: bigint, property: string): string;
  set_style(id: bigint, property: string, value: string, priority?: string): void;
  computed_style(id: bigint, property: string): string;
  rect(id: bigint): Float64Array;
  set_viewport(width: number, height: number, scale: number): void;
  set_safe_area_insets(top: number, right: number, bottom: number, left: number): void;
  set_reduced_motion(reduce: boolean): void;
  set_time(timeMs: number): void;
  show_validation_message(id: bigint, message: string): void;
  can_focus(id: bigint): boolean;
  sequential_focus_target(reverse: boolean): bigint;
  focus(id: bigint, byPointer: boolean): void;
  select_input_text(id: bigint): boolean;
  keyboard_focus(): void;
  set_hover(id: bigint): void;
  set_hover_at(id: bigint, x: number, y: number): void;
  set_active(id: bigint): void;
  scroll_metrics(id: bigint): Float64Array;
  scroll_to(id: bigint, x: number, y: number): void;
  scroll_into_view(id: bigint, block: string, inline: string): BigUint64Array;
  scroll_by_user(id: bigint, x: number, y: number): BigUint64Array;
  scrollbar_pointer(phase: string, x: number, y: number): BigUint64Array | null;
  touch_pan_axes(id: bigint): number;
  focused(): bigint;
  hit(x: number, y: number): bigint;
  input_value(id: bigint): string;
  select_options(id: bigint): BigUint64Array;
  select_index(id: bigint): number;
  set_select_index(id: bigint, index: number): void;
  option_selected(id: bigint): boolean;
  set_option_selected(id: bigint, selected: boolean): void;
  select_key(id: bigint, key: string): boolean;
  select_pointer(id: bigint, x: number, y: number, commit: boolean): boolean;
  select_close(id: bigint): void;
  input_checked(id: bigint): boolean;
  set_input_checked(id: bigint, checked: boolean): void;
  radio_group(id: bigint): BigUint64Array;
  set_input_value(id: bigint, value: string): void;
  form_owner(id: bigint): bigint;
  reset_form(id: bigint): void;
  range_pointer(id: bigint, x: number, y: number): void;
  range_key(id: bigint, key: string): void;
  number_stepper_hit(id: bigint, x: number, y: number): number;
  number_step(id: bigint, count: number): void;
  input_step(id: bigint, count: number): void;
  input_text(id: bigint): string;
  set_input_text(id: bigint, value: string): boolean;
  input_selection(id: bigint): Uint32Array;
  set_input_selection(id: bigint, anchor: number, caret: number): void;
  input_bad_input(id: bigint): boolean;
  has_detached_candidates(): boolean;
  collect_detached(retained: BigUint64Array): number;
  applyMutations(mutationBytes: Uint8Array): number;
  paint(): Uint8Array;
  paint_into_kernel(kernel: unknown, texId: number, revision: number, backdrop?: boolean): boolean;
  paint_backend(): string;
  is_compositor_active?(): boolean;
  set_compositor_enabled?(enabled: boolean): void;
  paint_profile(): Float64Array;
  reset_gpu_image_cache(): void;
}

export interface CabiVideoDecoderHandle {
  readonly [FORGEAX_NATIVE_HANDLE]: bigint;
  poll(timeMs: number): {
    readonly timeMs: number;
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
  } | null;
  pollIntoTexture?(
    timeMs: number,
    kernel: unknown,
    texId: number,
    revision: number,
  ): {
    readonly timeMs: number;
    readonly width: number;
    readonly height: number;
    readonly texId: number;
  } | null;
  close(): void;
}

/**
 * Adapts a Layer 2 C-ABI host (`globalThis.__forgeaxNative`) into the full
 * ForgeAX native addon facade with automatic FXC2 (Canvas2D) and FXU1 (UiDocument)
 * binary command batching and zero `node:*` dependencies.
 */
export function createCabiNativeAddon(
  hostOverride?: ForgeaxNativeCAbiHostWithAsync,
): CabiNativeAddonModule {
  const resolvedHost = (hostOverride ?? getGlobalForgeaxNative()) as
    | ForgeaxNativeCAbiHostWithAsync
    | undefined;
  if (!resolvedHost) {
    throw new Error(
      'Layer 2 C-ABI bindings (`globalThis.__forgeaxNative`) are not installed in this realm',
    );
  }
  const host: ForgeaxNativeCAbiHostWithAsync = resolvedHost;
  if (host.abiVersion !== FORGEAX_NATIVE_ABI_VERSION || host.abiHash !== FORGEAX_NATIVE_ABI_HASH) {
    throw new Error(
      `Layer 1/2 ABI mismatch: host=(v${host.abiVersion}, 0x${host.abiHash.toString(16)}) expected=(v${FORGEAX_NATIVE_ABI_VERSION}, 0x${FORGEAX_NATIVE_ABI_HASH.toString(16)})`,
    );
  }

  class CabiKernel implements CabiRenderKernelHandle {
    readonly [FORGEAX_NATIVE_HANDLE]: bigint;
    private disposed = false;

    constructor(maxInFlight = 2, windowOptionsJson?: string | null, existingHandle?: bigint) {
      if (existingHandle !== undefined) {
        this[FORGEAX_NATIVE_HANDLE] = existingHandle;
      } else {
        this[FORGEAX_NATIVE_HANDLE] = requireFn(host, 'kernelCreate')(
          maxInFlight,
          windowOptionsJson ?? '',
        );
      }
    }

    createOffscreen(): CabiRenderKernelHandle {
      const h = requireFn(host, 'kernelCreateOffscreen')(this[FORGEAX_NATIVE_HANDLE]);
      return new CabiKernel(2, null, h);
    }

    importOffscreenTexture(source: CabiRenderKernelHandle, texture: number): number {
      return requireFn(host, 'kernelImportOffscreenTexture')(
        this[FORGEAX_NATIVE_HANDLE],
        extractHandle(source, 'offscreen kernel'),
        texture,
      );
    }

    private cachedWindowFacts: Record<string, unknown> | null = null;
    private cachedWindowSize: [number, number] | null = null;

    private invalidateWindowFactsCache(): void {
      this.cachedWindowFacts = null;
      this.cachedWindowSize = null;
    }

    pollWindowEvents(): unknown[] {
      const events = decodeWindowEventBatch(
        requireFn(host, 'kernelPollWindowEvents')(this[FORGEAX_NATIVE_HANDLE]),
      );
      if (this.cachedWindowFacts !== null && events.length > 0) {
        for (let i = 0; i < events.length; i++) {
          const ev = events[i];
          if (ev !== undefined && !BENIGN_WINDOW_FACT_EVENTS.has(ev.kind)) {
            this.invalidateWindowFactsCache();
            break;
          }
        }
      }
      return events;
    }

    resizeWindow(width: number, height: number): void {
      this.invalidateWindowFactsCache();
      requireFn(host, 'kernelResizeWindow')(this[FORGEAX_NATIVE_HANDLE], width, height);
    }

    windowSize(): number[] {
      if (this.cachedWindowSize !== null) {
        return this.cachedWindowSize;
      }
      const facts = this.windowFacts();
      const w = Number(facts.width ?? facts.physicalWidth ?? 0);
      const h = Number(facts.height ?? facts.physicalHeight ?? 0);
      const size: [number, number] = [w, h];
      if (this.cachedWindowFacts !== null && w > 0 && h > 0) {
        this.cachedWindowSize = size;
      }
      return size;
    }

    windowFacts(): Record<string, unknown> {
      if (this.cachedWindowFacts !== null) {
        return this.cachedWindowFacts;
      }
      const raw = requireFn(host, 'kernelWindowFactsJson')(this[FORGEAX_NATIVE_HANDLE]);
      const facts = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const w = Number(facts.width ?? facts.physicalWidth ?? 0);
      const h = Number(facts.height ?? facts.physicalHeight ?? 0);
      if (w > 0 && h > 0 && facts.visible !== false) {
        this.cachedWindowFacts = facts;
      }
      return facts;
    }

    setWindowFullscreen(enabled: boolean): boolean {
      this.invalidateWindowFactsCache();
      return requireFn(host, 'kernelSetWindowFullscreen')(this[FORGEAX_NATIVE_HANDLE], enabled);
    }

    setFullscreen(fullscreen: boolean): boolean {
      return this.setWindowFullscreen(fullscreen);
    }

    requestRedraw(): void {
      requireFn(host, 'kernelRequestRedraw')(this[FORGEAX_NATIVE_HANDLE]);
    }

    setPointerLock(locked: boolean): boolean {
      return requireFn(host, 'kernelSetPointerLock')(this[FORGEAX_NATIVE_HANDLE], locked);
    }

    setImeArea(area?: number[] | null): number {
      if (!area || area.length < 4) {
        return requireFn(host, 'kernelSetImeArea')(this[FORGEAX_NATIVE_HANDLE], false, 0, 0, 0, 0);
      }
      return requireFn(host, 'kernelSetImeArea')(
        this[FORGEAX_NATIVE_HANDLE],
        true,
        area[0] ?? 0,
        area[1] ?? 0,
        area[2] ?? 0,
        area[3] ?? 0,
      );
    }

    createMesh(descJson: string, vertexBytes: Uint8Array, indexBytes?: Uint8Array): number {
      return requireFn(host, 'kernelCreateMesh')(
        this[FORGEAX_NATIVE_HANDLE],
        descJson,
        viewAsBytes(vertexBytes),
        viewAsBytes(indexBytes),
      );
    }

    setMeshExternalVertexBuffer(id: number, bufferId: number): void {
      requireFn(host, 'kernelSetMeshExternalVertexBuffer')(
        this[FORGEAX_NATIVE_HANDLE],
        id,
        bufferId,
      );
    }

    updateMeshVertices(id: number, vertexBytes: Uint8Array): void {
      requireFn(host, 'kernelUpdateMeshVertices')(
        this[FORGEAX_NATIVE_HANDLE],
        id,
        viewAsBytes(vertexBytes),
      );
    }

    updateMeshIndices(id: number, indexBytes: Uint8Array, byteOffset = 0): void {
      requireFn(host, 'kernelUpdateMeshIndices')(
        this[FORGEAX_NATIVE_HANDLE],
        id,
        viewAsBytes(indexBytes),
        byteOffset,
      );
    }

    updateMeshSubmeshes(id: number, submeshesJson: string): void {
      requireFn(host, 'kernelUpdateMeshSubmeshes')(this[FORGEAX_NATIVE_HANDLE], id, submeshesJson);
    }

    destroyMesh(id: number): void {
      requireFn(host, 'kernelDestroyMesh')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    createTexture(descJson: string, initialBytes?: Uint8Array): number {
      return requireFn(host, 'kernelCreateTexture')(
        this[FORGEAX_NATIVE_HANDLE],
        descJson,
        viewAsBytes(initialBytes),
      );
    }

    destroyTexture(id: number): void {
      requireFn(host, 'kernelDestroyTexture')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    createDynamicTexture(width: number, height: number, formatCode: number): number {
      return requireFn(host, 'kernelCreateDynamicTexture')(
        this[FORGEAX_NATIVE_HANDLE],
        width,
        height,
        formatCode,
      );
    }

    uploadDynamicTexture(
      id: number,
      revision: number,
      width: number,
      height: number,
      bytes: Uint8Array,
      asyncUpload = false,
    ): boolean {
      return requireFn(host, 'kernelUploadDynamicTexture')(
        this[FORGEAX_NATIVE_HANDLE],
        id,
        revision,
        width,
        height,
        viewAsBytes(bytes),
        asyncUpload,
      );
    }

    destroyDynamicTexture(id: number): void {
      requireFn(host, 'kernelDestroyDynamicTexture')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    createBuffer(descJson: string, initialBytes?: Uint8Array): number {
      return requireFn(host, 'kernelCreateBuffer')(
        this[FORGEAX_NATIVE_HANDLE],
        descJson,
        viewAsBytes(initialBytes),
      );
    }

    writeBuffer(id: number, offset: number, bytes: Uint8Array): void {
      requireFn(host, 'kernelWriteBuffer')(
        this[FORGEAX_NATIVE_HANDLE],
        id,
        offset,
        viewAsBytes(bytes),
      );
    }

    destroyBuffer(id: number): void {
      requireFn(host, 'kernelDestroyBuffer')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    createSampler(descJson: string): number {
      return requireFn(host, 'kernelCreateSampler')(this[FORGEAX_NATIVE_HANDLE], descJson);
    }

    destroySampler(id: number): void {
      requireFn(host, 'kernelDestroySampler')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    registerShaderProgram(descJson: string): number {
      return requireFn(host, 'kernelRegisterShaderProgram')(this[FORGEAX_NATIVE_HANDLE], descJson);
    }

    destroyShaderProgram(id: number): void {
      requireFn(host, 'kernelDestroyShaderProgram')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    createMaterial(descJson: string, initialParamBytes: Uint8Array): number {
      return requireFn(host, 'kernelCreateMaterial')(
        this[FORGEAX_NATIVE_HANDLE],
        descJson,
        viewAsBytes(initialParamBytes),
      );
    }

    updateMaterialParams(id: number, paramBytes: Uint8Array): void {
      requireFn(host, 'kernelUpdateMaterialParams')(
        this[FORGEAX_NATIVE_HANDLE],
        id,
        viewAsBytes(paramBytes),
      );
    }

    destroyMaterial(id: number): void {
      requireFn(host, 'kernelDestroyMaterial')(this[FORGEAX_NATIVE_HANDLE], id);
    }

    setSkinJoints(slotOffset: number, jointMatrices: Float32Array): void {
      requireFn(host, 'kernelSetSkinJoints')(
        this[FORGEAX_NATIVE_HANDLE],
        slotOffset,
        viewAsBytes(jointMatrices),
      );
    }

    supportsScene4Bgl(): boolean {
      return requireFn(host, 'kernelSupportsScene4bgl')(this[FORGEAX_NATIVE_HANDLE]);
    }

    supportsSplitVertexStreams(): boolean {
      return true;
    }

    commitSceneDelta(bytes: Uint8Array): number {
      return requireFn(host, 'kernelCommitSceneDelta')(
        this[FORGEAX_NATIVE_HANDLE],
        viewAsBytes(bytes),
      );
    }

    beginFrame(frameId: number, width: number, height: number): void {
      requireFn(host, 'kernelBeginFrame')(
        this[FORGEAX_NATIVE_HANDLE],
        BigInt(Math.max(0, Math.trunc(frameId))),
        width,
        height,
      );
    }

    cull(
      viewProj: Float32Array,
      cameraPos: Float32Array,
      layerMask: number,
      flags: number,
      lodBias: number,
    ): unknown {
      const raw = requireFn(host, 'kernelCullJson')(
        this[FORGEAX_NATIVE_HANDLE],
        viewAsBytes(viewProj),
        cameraPos[0] ?? 0,
        cameraPos[1] ?? 0,
        cameraPos[2] ?? 0,
        layerMask,
        flags,
        lodBias,
      );
      return JSON.parse(raw);
    }

    submitFrameSync(inputCmds: Uint32Array, uniformBytes: Uint8Array): unknown {
      const raw = requireFn(host, 'kernelSubmitFrameSyncJson')(
        this[FORGEAX_NATIVE_HANDLE],
        viewAsBytes(inputCmds),
        viewAsBytes(uniformBytes),
      );
      return JSON.parse(raw);
    }

    readonly supportsQueuedSceneDelta = true;

    enqueueFrame(
      frameId: number,
      width: number,
      height: number,
      cullsBytes: Uint8Array,
      inputCmds: Uint32Array,
      uniformBytes: Uint8Array,
      deltaBytes?: Uint8Array,
    ): void {
      requireFn(host, 'kernelEnqueueFrame')(
        this[FORGEAX_NATIVE_HANDLE],
        BigInt(frameId),
        width,
        height,
        viewAsBytes(cullsBytes),
        viewAsBytes(inputCmds),
        viewAsBytes(uniformBytes),
        viewAsBytes(deltaBytes),
      );
    }

    finishFrame(wait: boolean): unknown {
      const raw = requireFn(host, 'kernelFinishFrameJson')(this[FORGEAX_NATIVE_HANDLE], wait);
      return raw === '' ? undefined : JSON.parse(raw);
    }

    submitPipelinedFrameAsync(
      frameId: number,
      width: number,
      height: number,
      deltaBytes: Uint8Array | null,
      cullsPayload: Uint8Array | string,
      inputCmds: Uint32Array,
      uniformBytes: Uint8Array,
    ): number {
      let cullsBytes: Uint8Array;
      if (typeof cullsPayload === 'string') {
        const parsed =
          cullsPayload.length === 0 || cullsPayload === '[]'
            ? []
            : (JSON.parse(cullsPayload) as Array<{
                viewProj: ArrayLike<number>;
                cameraPos: ArrayLike<number>;
                layerMask?: number;
                flags?: number;
                lodBias?: number;
              }>);
        const buf = new ArrayBuffer(parsed.length * 88);
        const f32 = new Float32Array(buf);
        const u32 = new Uint32Array(buf);
        for (let i = 0; i < parsed.length; i++) {
          const c = parsed[i];
          if (!c) continue;
          const base = i * 22;
          for (let j = 0; j < 16; j++) f32[base + j] = c.viewProj[j] ?? 0;
          f32[base + 16] = c.cameraPos[0] ?? 0;
          f32[base + 17] = c.cameraPos[1] ?? 0;
          f32[base + 18] = c.cameraPos[2] ?? 0;
          u32[base + 19] = (c.layerMask ?? 0xffff_ffff) >>> 0;
          u32[base + 20] = (c.flags ?? 0) >>> 0;
          f32[base + 21] = c.lodBias ?? 0;
        }
        cullsBytes = new Uint8Array(buf);
      } else {
        cullsBytes = viewAsBytes(cullsPayload);
      }
      return Number(
        requireFn(host, 'kernelSubmitPipelinedFrameAsync')(
          this[FORGEAX_NATIVE_HANDLE],
          BigInt(Math.max(0, Math.trunc(frameId))),
          width,
          height,
          viewAsBytes(deltaBytes),
          cullsBytes,
          viewAsBytes(inputCmds),
          viewAsBytes(uniformBytes),
        ),
      );
    }

    readbackPoolTexture(slotId: number): { width: number; height: number; pixels: Uint8Array } {
      const raw = requireFn(host, 'kernelReadbackPoolTexture')(this[FORGEAX_NATIVE_HANDLE], slotId);
      if (raw.byteLength < 8) {
        throw new Error(`Invalid readbackPoolTexture payload (${raw.byteLength} bytes)`);
      }
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const width = dv.getUint32(0, true);
      const height = dv.getUint32(4, true);
      return { width, height, pixels: raw.slice(8) };
    }

    readbackBuffer(bufId: number, offset: number, size: number): Uint8Array {
      return requireFn(host, 'kernelReadbackBuffer')(
        this[FORGEAX_NATIVE_HANDLE],
        bufId,
        offset,
        size,
      );
    }

    beginReadBuffer(bufId: number, size: number): number {
      return requireFn(host, 'kernelBeginReadBuffer')(this[FORGEAX_NATIVE_HANDLE], bufId, size);
    }

    pollReadBuffer(ticketId: number): Uint8Array {
      return requireFn(host, 'kernelPollReadBuffer')(this[FORGEAX_NATIVE_HANDLE], ticketId);
    }

    readbackTicket(ticketId: number): {
      width: number;
      height: number;
      format: string;
      pixels: Uint8Array;
    } {
      const raw = requireFn(host, 'kernelReadbackTicket')(this[FORGEAX_NATIVE_HANDLE], ticketId);
      if (raw.byteLength < 12) {
        throw new Error(`Invalid readbackTicket payload (${raw.byteLength} bytes)`);
      }
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const width = dv.getUint32(0, true);
      const height = dv.getUint32(4, true);
      const fmtLen = dv.getUint32(8, true);
      const fmtEnd = 12 + fmtLen;
      const format = textDecoder.decode(raw.subarray(12, fmtEnd));
      return { width, height, format, pixels: raw.slice(fmtEnd) };
    }

    flush(): void {
      requireFn(host, 'kernelFlush')(this[FORGEAX_NATIVE_HANDLE]);
    }

    trimPoolTextures(): number {
      return Number(requireFn(host, 'kernelTrimPoolTextures')(this[FORGEAX_NATIVE_HANDLE]));
    }

    recoverDevice(): number {
      return Number(requireFn(host, 'kernelRecoverDevice')(this[FORGEAX_NATIVE_HANDLE]));
    }

    armRhiCapture(optionsJson = '{}'): number {
      return Number(
        requireFn(host, 'kernelArmRhiCapture')(this[FORGEAX_NATIVE_HANDLE], optionsJson),
      );
    }

    takeRhiCapture(captureId: number): Uint8Array {
      return requireFn(host, 'kernelTakeRhiCapture')(
        this[FORGEAX_NATIVE_HANDLE],
        BigInt(Math.max(0, Math.trunc(captureId))),
      );
    }

    stats(): Record<string, unknown> {
      const raw = requireFn(host, 'kernelStatsJson')(this[FORGEAX_NATIVE_HANDLE]);
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    }

    setPassLabels(labels: readonly string[]): void {
      host.kernelSetPassLabels?.(this[FORGEAX_NATIVE_HANDLE], JSON.stringify(labels));
    }

    enablePassTiming(maxPasses = 256, maxFrames = 4): boolean {
      if (typeof host.kernelEnablePassTiming !== 'function') return false;
      return Boolean(
        host.kernelEnablePassTiming(this[FORGEAX_NATIVE_HANDLE], maxPasses, maxFrames),
      );
    }

    takePassTimingJson(): string {
      if (typeof host.kernelTakePassTimingJson !== 'function') return '';
      return host.kernelTakePassTimingJson(this[FORGEAX_NATIVE_HANDLE]) ?? '';
    }

    dispose(): void {
      if (this.disposed) return;
      this.disposed = true;
      this.invalidateWindowFactsCache();
      requireFn(host, 'kernelDispose')(this[FORGEAX_NATIVE_HANDLE]);
    }
  }

  const canvas2dFinalizer =
    typeof FinalizationRegistry !== 'undefined'
      ? new FinalizationRegistry<bigint>((handle) => {
          try {
            host.canvas2dDispose(handle);
          } catch {
            // Best-effort cleanup during GC or host teardown.
          }
        })
      : undefined;

  class CabiCanvas2D implements CabiCanvas2DHandle {
    readonly [FORGEAX_NATIVE_HANDLE]: bigint;
    private canvasWidth: number;
    private canvasHeight: number;
    private lastRevision = 0;
    private localMutationEpoch = 1;
    private lastUploadedEpoch = -1;
    private lastUploadedKernelHandle = 0n;
    private lastUploadedTexId = -1;
    private lastUploadedRevOut = -1;
    private disposed = false;
    private readonly batch = new Canvas2DBatchEncoder(4096);

    constructor(width: number, height: number) {
      this.canvasWidth = Math.max(1, width | 0);
      this.canvasHeight = Math.max(1, height | 0);
      this[FORGEAX_NATIVE_HANDLE] = host.canvas2dCreate(this.canvasWidth, this.canvasHeight);
      canvas2dFinalizer?.register(this, this[FORGEAX_NATIVE_HANDLE], this);
    }

    get width(): number {
      return this.canvasWidth;
    }

    get height(): number {
      return this.canvasHeight;
    }

    flush(): number {
      if (this.disposed || this.batch.pendingOps === 0) return this.lastRevision;
      const bytes = this.batch.finish();
      const rev = host.canvas2dFlushCommands(this[FORGEAX_NATIVE_HANDLE], bytes);
      this.batch.reset();
      this.lastRevision = Number(rev);
      this.localMutationEpoch++;
      return this.lastRevision;
    }

    revision(): number {
      return this.flush();
    }

    resize(width: number, height: number): void {
      if (this.disposed) return;
      const prevArea = this.canvasWidth * this.canvasHeight;
      const nextW = Math.max(1, width | 0);
      const nextH = Math.max(1, height | 0);
      const shrinking = width <= 0 || height <= 0 || nextW * nextH < prevArea;
      this.canvasWidth = nextW;
      this.canvasHeight = nextH;
      // HTML5 Canvas2D resize resets the backing bitmap and drawing state, so any
      // queued pre-resize operations are superseded and can be discarded.
      this.batch.reset();
      this.batch.resize(this.canvasWidth, this.canvasHeight);
      if (shrinking) {
        // Flush immediately on shrink/zero-size release (e.g. `canvas.width = 0`) so
        // Rust releases the old multi-megabyte Pixmap without waiting for another draw.
        this.flush();
      }
    }

    save(): void {
      this.batch.save();
    }
    restore(): void {
      this.batch.restore();
    }
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
      this.batch.setTransform(a, b, c, d, e, f);
    }
    resetTransform(): void {
      this.batch.resetTransform();
    }
    transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
      this.batch.transform(a, b, c, d, e, f);
    }
    translate(x: number, y: number): void {
      this.batch.translate(x, y);
    }
    rotate(angle: number): void {
      this.batch.rotate(angle);
    }
    scale(sx: number, sy: number): void {
      this.batch.scale(sx, sy);
    }
    setGlobalAlpha(alpha: number): void {
      this.batch.setGlobalAlpha(alpha);
    }
    setGlobalCompositeOperation(op: string): void {
      this.batch.setGlobalCompositeOperation(op);
    }
    setFillColor(css: string): void {
      this.batch.setFillColor(css);
    }
    setStrokeColor(css: string): void {
      this.batch.setStrokeColor(css);
    }
    setFillLinearGradient(
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      offsets: number[],
      colors: string[],
    ): void {
      this.batch.setFillLinearGradient(x0, y0, x1, y1, offsets, colors);
    }
    setStrokeLinearGradient(
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      offsets: number[],
      colors: string[],
    ): void {
      this.batch.setStrokeLinearGradient(x0, y0, x1, y1, offsets, colors);
    }
    setFillRadialGradient(
      x0: number,
      y0: number,
      r0: number,
      x1: number,
      y1: number,
      r1: number,
      offsets: number[],
      colors: string[],
    ): void {
      this.batch.setFillRadialGradient(x0, y0, r0, x1, y1, r1, offsets, colors);
    }
    setStrokeRadialGradient(
      x0: number,
      y0: number,
      r0: number,
      x1: number,
      y1: number,
      r1: number,
      offsets: number[],
      colors: string[],
    ): void {
      this.batch.setStrokeRadialGradient(x0, y0, r0, x1, y1, r1, offsets, colors);
    }
    setLineWidth(w: number): void {
      this.batch.setLineWidth(w);
    }
    setLineCap(cap: string): void {
      this.batch.setLineCap(cap);
    }
    setLineJoin(join: string): void {
      this.batch.setLineJoin(join);
    }
    setMiterLimit(limit: number): void {
      this.batch.setMiterLimit(limit);
    }
    setLineDash(dashes: number[]): void {
      this.batch.setLineDash(dashes);
    }
    setLineDashOffset(offset: number): void {
      this.batch.setLineDashOffset(offset);
    }
    setFont(font: string): void {
      this.batch.setFont(font);
    }
    setTextAlign(align: string): void {
      this.batch.setTextAlign(align);
    }
    setTextBaseline(baseline: string): void {
      this.batch.setTextBaseline(baseline);
    }
    beginPath(): void {
      this.batch.beginPath();
    }
    pushPath(): void {
      this.batch.pushPath();
    }
    popPath(): void {
      this.batch.popPath();
    }
    closePath(): void {
      this.batch.closePath();
    }
    moveTo(x: number, y: number): void {
      this.batch.moveTo(x, y);
    }
    lineTo(x: number, y: number): void {
      this.batch.lineTo(x, y);
    }
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
      this.batch.quadraticCurveTo(cpx, cpy, x, y);
    }
    bezierCurveTo(
      cp1x: number,
      cp1y: number,
      cp2x: number,
      cp2y: number,
      x: number,
      y: number,
    ): void {
      this.batch.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
    }
    rect(x: number, y: number, w: number, h: number): void {
      this.batch.rect(x, y, w, h);
    }
    roundRect(x: number, y: number, w: number, h: number, r: number): void {
      this.batch.roundRect(x, y, w, h, r);
    }
    arc(cx: number, cy: number, radius: number, start: number, end: number, ccw: boolean): void {
      this.batch.arc(cx, cy, radius, start, end, ccw);
    }
    ellipse(
      cx: number,
      cy: number,
      rx: number,
      ry: number,
      rotation: number,
      start: number,
      end: number,
      ccw: boolean,
    ): void {
      this.batch.ellipse(cx, cy, rx, ry, rotation, start, end, ccw);
    }
    arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
      this.batch.arcTo(x1, y1, x2, y2, radius);
    }
    clearRect(x: number, y: number, w: number, h: number): void {
      this.batch.clearRect(x, y, w, h);
    }
    fillRect(x: number, y: number, w: number, h: number): void {
      this.batch.fillRect(x, y, w, h);
    }
    strokeRect(x: number, y: number, w: number, h: number): void {
      this.batch.strokeRect(x, y, w, h);
    }
    fill(evenOdd = false): void {
      this.batch.fill(evenOdd);
    }
    stroke(): void {
      this.batch.stroke();
    }
    clip(evenOdd = false): void {
      this.batch.clip(evenOdd);
    }
    drawImageCanvas(
      src: CabiCanvas2DHandle,
      sx: number,
      sy: number,
      sw: number,
      sh: number,
      dx: number,
      dy: number,
      dw: number,
      dh: number,
    ): void {
      const srcHandle = extractHandle(src, 'source Canvas2D');
      if (srcHandle === this[FORGEAX_NATIVE_HANDLE]) {
        // HTML5 Canvas2D allows self-blitting (e.g. atlas gutter padding).
        // Snapshot the current pixels first to avoid double-locking the same native canvas.
        this.flush();
        const iw = Math.max(1, Math.trunc(this.width));
        const ih = Math.max(1, Math.trunc(this.height));
        const snapshot = this.getImageData(0, 0, iw, ih);
        this.drawImageRgba(snapshot, iw, ih, sx, sy, sw, sh, dx, dy, dw, dh);
        return;
      }
      // Ensure source canvas has flushed pending draws before blitting, then flush
      // this destination batch immediately so the blit executes while `src` is still
      // alive and retains its current pixels (preventing stale-handle errors if `src`
      // is subsequently disposed/GC'd or mutated before the next readback).
      if (typeof src.flush === 'function') src.flush();
      this.batch.drawImageCanvas(srcHandle, sx, sy, sw, sh, dx, dy, dw, dh);
      this.flush();
    }
    drawImageRgba(
      rgba: Uint8Array,
      imgW: number,
      imgH: number,
      sx: number,
      sy: number,
      sw: number,
      sh: number,
      dx: number,
      dy: number,
      dw: number,
      dh: number,
    ): void {
      this.batch.drawImageRgba(viewAsBytes(rgba), imgW, imgH, sx, sy, sw, sh, dx, dy, dw, dh);
    }
    measureText(text: string): number {
      this.flush();
      return host.canvas2dMeasureText(this[FORGEAX_NATIVE_HANDLE], text);
    }
    fillText(text: string, x: number, y: number, maxWidth?: number | null): void {
      this.batch.fillText(text, x, y, maxWidth ?? undefined);
    }
    strokeText(text: string, x: number, y: number, maxWidth?: number | null): void {
      this.batch.strokeText(text, x, y, maxWidth ?? undefined);
    }
    getImageData(sx: number, sy: number, sw: number, sh: number): Uint8Array {
      this.flush();
      return host.canvas2dGetImageData(this[FORGEAX_NATIVE_HANDLE], sx, sy, sw, sh);
    }
    encodePngDataUrl(): string {
      this.flush();
      return host.canvas2dEncodePngDataUrl(this[FORGEAX_NATIVE_HANDLE]);
    }
    putImageData(rgba: Uint8Array, w: number, h: number, dx: number, dy: number): void {
      this.flush();
      host.canvas2dPutImageData(this[FORGEAX_NATIVE_HANDLE], viewAsBytes(rgba), w, h, dx, dy);
      this.localMutationEpoch++;
    }
    uploadToKernel(
      kernel: unknown,
      texId: number,
      revision: number,
      lastUploadedRev: number,
    ): number {
      this.flush();
      const kernelHandle = extractHandle(kernel, 'render kernel');
      if (
        this.lastUploadedEpoch === this.localMutationEpoch &&
        this.lastUploadedKernelHandle === kernelHandle &&
        this.lastUploadedTexId === texId &&
        this.lastUploadedRevOut === lastUploadedRev
      ) {
        return lastUploadedRev;
      }
      const nextRev = Number(
        requireFn(host, 'canvas2dUploadToKernel')(
          this[FORGEAX_NATIVE_HANDLE],
          kernelHandle,
          texId,
          revision,
          BigInt(Math.max(0, Math.trunc(lastUploadedRev))),
        ),
      );
      this.lastUploadedEpoch = this.localMutationEpoch;
      this.lastUploadedKernelHandle = kernelHandle;
      this.lastUploadedTexId = texId;
      this.lastUploadedRevOut = nextRev;
      return nextRev;
    }
    dispose(): void {
      if (this.disposed) return;
      this.disposed = true;
      canvas2dFinalizer?.unregister(this);
      this.batch.reset();
      host.canvas2dDispose(this[FORGEAX_NATIVE_HANDLE]);
    }
  }

  class CabiUiDocument implements CabiUiDocumentHandle {
    readonly [FORGEAX_NATIVE_HANDLE]: bigint;
    private readonly mutations = new UiMutationBatchEncoder(4096);
    private disposed = false;

    static with_resources(
      html: string,
      width: number,
      height: number,
      scale: number,
      font: Uint8Array,
      fontFamily?: string | null,
      baseUrl?: string | null,
    ): CabiUiDocumentHandle {
      return new CabiUiDocument(html, width, height, scale, font, fontFamily ?? '', baseUrl ?? '');
    }

    constructor(
      html: string,
      width: number,
      height: number,
      scale: number,
      font: Uint8Array,
      fontFamily = '',
      baseUrl = '',
    ) {
      this[FORGEAX_NATIVE_HANDLE] = requireFn(host, 'uiCreate')(
        html,
        width,
        height,
        scale,
        viewAsBytes(font),
        fontFamily,
        baseUrl,
      );
    }

    private readonly singleIdScratch = new BigUint64Array(1);
    private cachedPaintBackend: string | undefined;

    private decodeFloat64Bytes(raw: Uint8Array): Float64Array {
      if (raw.byteOffset % 8 === 0) {
        return new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength / 8);
      }
      const aligned = raw.slice();
      return new Float64Array(aligned.buffer, 0, aligned.byteLength / 8);
    }

    private decodeBigUint64Bytes(raw: Uint8Array): BigUint64Array {
      if (raw.byteOffset % 8 === 0) {
        return new BigUint64Array(raw.buffer, raw.byteOffset, raw.byteLength / 8);
      }
      const aligned = raw.slice();
      return new BigUint64Array(aligned.buffer, 0, aligned.byteLength / 8);
    }

    flushMutations(): number {
      if (this.mutations.pendingOps === 0) return 0;
      const bytes = this.mutations.finish();
      try {
        return requireFn(host, 'uiApplyMutations')(this[FORGEAX_NATIVE_HANDLE], bytes);
      } finally {
        this.mutations.reset();
      }
    }

    private queryJson<T>(op: string, args?: Record<string, unknown>): T {
      this.flushMutations();
      const raw = requireFn(host, 'uiQueryJson')(
        this[FORGEAX_NATIVE_HANDLE],
        op,
        args ? JSON.stringify(args) : '{}',
      );
      return JSON.parse(raw) as T;
    }

    free(): void {
      if (this.disposed) return;
      this.disposed = true;
      this.mutations.reset();
      requireFn(host, 'uiDispose')(this[FORGEAX_NATIVE_HANDLE]);
    }

    add_font(font: Uint8Array, familyName?: string | null): void {
      this.flushMutations();
      requireFn(host, 'uiAddFont')(
        this[FORGEAX_NATIVE_HANDLE],
        viewAsBytes(font),
        familyName ?? '',
      );
    }

    sync_canvas_node(id: bigint, canvas: CabiCanvas2DHandle): boolean {
      if (typeof canvas.flush === 'function') canvas.flush();
      this.mutations.syncCanvasNode(id, extractHandle(canvas, 'Canvas2D'));
      return true;
    }

    set_canvas_layer_promoted(id: bigint, promoted: boolean): void {
      this.mutations.setCanvasLayerPromoted(id, promoted);
    }

    element_layer_rect(id: bigint): Float64Array {
      if (typeof host.uiBatchGeometry === 'function') {
        this.flushMutations();
        this.singleIdScratch[0] = id;
        const raw = host.uiBatchGeometry(
          this[FORGEAX_NATIVE_HANDLE],
          new Uint8Array(this.singleIdScratch.buffer),
        );
        return this.decodeFloat64Bytes(raw).subarray(7, 14);
      }
      return new Float64Array(
        this.queryJson<number[]>('element_layer_rect', { id: id.toString() }),
      );
    }

    batch_geometry(ids: BigUint64Array): Float64Array {
      if (ids.length === 0) return new Float64Array(0);
      this.flushMutations();
      if (typeof host.uiBatchGeometry === 'function') {
        const raw = host.uiBatchGeometry(
          this[FORGEAX_NATIVE_HANDLE],
          new Uint8Array(ids.buffer, ids.byteOffset, ids.byteLength),
        );
        return this.decodeFloat64Bytes(raw);
      }
      const out = new Float64Array(ids.length * 14);
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i] ?? 0n;
        const r = this.resize_box_metrics(id);
        const l = this.element_layer_rect(id);
        out.set(r.subarray(0, 7), i * 14);
        out.set(l.subarray(0, 7), i * 14 + 7);
      }
      return out;
    }

    layout_version(): number {
      if (typeof host.uiLayoutVersion === 'function') {
        this.flushMutations();
        return host.uiLayoutVersion(this[FORGEAX_NATIVE_HANDLE]);
      }
      return this.queryJson<number>('layout_version');
    }

    needs_clock_tick(): boolean {
      if (typeof host.uiNeedsClockTick === 'function') {
        this.flushMutations();
        return host.uiNeedsClockTick(this[FORGEAX_NATIVE_HANDLE]);
      }
      return true;
    }

    next_animation_wake_ms(): number {
      if (typeof host.uiNextAnimationWakeMs === 'function') {
        this.flushMutations();
        return host.uiNextAnimationWakeMs(this[FORGEAX_NATIVE_HANDLE]);
      }
      return Number.NEGATIVE_INFINITY;
    }

    resize_box_metrics(id: bigint): Float64Array {
      if (typeof host.uiBatchGeometry === 'function') {
        this.flushMutations();
        this.singleIdScratch[0] = id;
        const raw = host.uiBatchGeometry(
          this[FORGEAX_NATIVE_HANDLE],
          new Uint8Array(this.singleIdScratch.buffer),
        );
        return this.decodeFloat64Bytes(raw).subarray(0, 7);
      }
      return new Float64Array(
        this.queryJson<number[]>('resize_box_metrics', { id: id.toString() }),
      );
    }

    set_canvas_texture(id: bigint, texture: number, width: number, height: number): void {
      this.mutations.setCanvasTexture(id, texture, width, height);
    }

    resource_requests(): Uint32Array {
      this.flushMutations();
      const raw = requireFn(host, 'uiQueryJson')(
        this[FORGEAX_NATIVE_HANDLE],
        'resource_requests',
        '{}',
      );
      if (raw === '[]') return new Uint32Array(0);
      return new Uint32Array(JSON.parse(raw) as number[]);
    }

    resource_url(id: number): string {
      return this.queryJson<string>('resource_url', { id });
    }

    resource_response(id: number, bytes: Uint8Array): void {
      this.flushMutations();
      if (typeof host.uiResourceResponse === 'function') {
        host.uiResourceResponse(this[FORGEAX_NATIVE_HANDLE], id, viewAsBytes(bytes));
        return;
      }
      this.queryJson<null>('resource_response', {
        id,
        bytesBase64: encodeBase64(viewAsBytes(bytes)),
      });
    }

    resource_failed(id: number, message: string): void {
      this.queryJson<null>('resource_failed', { id, message });
    }

    resource_errors(): string[] {
      this.flushMutations();
      const raw = requireFn(host, 'uiQueryJson')(
        this[FORGEAX_NATIVE_HANDLE],
        'resource_errors',
        '{}',
      );
      if (raw === '[]') return [];
      return JSON.parse(raw) as string[];
    }

    root(): bigint {
      return BigInt(this.queryJson<string>('root'));
    }

    document_element(): bigint {
      return BigInt(this.queryJson<string>('document_element'));
    }

    node_type(id: bigint): number {
      return this.queryJson<number>('node_type', { id: id.toString() });
    }

    clone_node(id: bigint, deep: boolean): bigint {
      return BigInt(this.queryJson<string>('clone_node', { id: id.toString(), deep }));
    }

    template_content(id: bigint): bigint {
      return BigInt(this.queryJson<string>('template_content', { id: id.toString() }));
    }

    tag_name(id: bigint): string {
      return this.queryJson<string>('tag_name', { id: id.toString() });
    }

    namespace_uri(id: bigint): string | null {
      return this.queryJson<string | null>('namespace_uri', { id: id.toString() });
    }

    parent(id: bigint): bigint {
      return BigInt(this.queryJson<string>('parent', { id: id.toString() }));
    }

    children(id: bigint): BigUint64Array {
      return toBigUint64Array(this.queryJson<string[]>('children', { id: id.toString() }));
    }

    query(scope: bigint, selector: string): BigUint64Array {
      if (typeof host.uiQuerySelectorAll === 'function') {
        this.flushMutations();
        return this.decodeBigUint64Bytes(
          host.uiQuerySelectorAll(this[FORGEAX_NATIVE_HANDLE], scope, selector),
        );
      }
      return toBigUint64Array(
        this.queryJson<string[]>('query', { scope: scope.toString(), selector }),
      );
    }

    matches(id: bigint, selector: string): boolean {
      if (typeof host.uiMatchesSelector === 'function') {
        this.flushMutations();
        return host.uiMatchesSelector(this[FORGEAX_NATIVE_HANDLE], id, selector);
      }
      return this.queryJson<boolean>('matches', { id: id.toString(), selector });
    }

    create_element(tag: string): bigint {
      return BigInt(this.queryJson<string>('create_element', { tag }));
    }

    create_element_ns(namespace: string | null, tag: string): bigint {
      return BigInt(this.queryJson<string>('create_element_ns', { namespace, tag }));
    }

    create_text(text: string): bigint {
      return BigInt(this.queryJson<string>('create_text', { text }));
    }

    create_fragment(): bigint {
      return BigInt(this.queryJson<string>('create_fragment'));
    }

    attach_shadow(id: bigint): bigint {
      return BigInt(this.queryJson<string>('attach_shadow', { id: id.toString() }));
    }

    shadow_root(id: bigint): bigint {
      return BigInt(this.queryJson<string>('shadow_root', { id: id.toString() }));
    }

    shadow_host(id: bigint): bigint {
      return BigInt(this.queryJson<string>('shadow_host', { id: id.toString() }));
    }

    attribute(id: bigint, attr: string): string | null {
      return this.queryJson<string | null>('attribute', { id: id.toString(), attr });
    }

    attribute_names(id: bigint): string[] {
      return this.queryJson<string[]>('attribute_names', { id: id.toString() });
    }

    set_attribute(id: bigint, attr: string, value?: string | null): void {
      this.mutations.setAttribute(id, attr, value ?? null);
    }

    insert(parent: bigint, child: bigint, before: bigint): void {
      this.mutations.insert(parent, child, before);
    }

    remove(id: bigint): void {
      this.mutations.remove(id);
    }

    text_content(id: bigint): string {
      return this.queryJson<string>('text_content', { id: id.toString() });
    }

    set_text_content(id: bigint, text: string): void {
      this.mutations.setTextContent(id, text);
    }

    inner_html(id: bigint): string {
      return this.queryJson<string>('inner_html', { id: id.toString() });
    }

    set_inner_html(id: bigint, html: string): void {
      this.mutations.setInnerHtml(id, html);
    }

    style_value(id: bigint, property: string): string {
      return this.queryJson<string>('style_value', { id: id.toString(), property });
    }

    set_style(id: bigint, property: string, value: string, priority = ''): void {
      this.mutations.setStyle(id, property, value, priority);
    }

    computed_style(id: bigint, property: string): string {
      return this.queryJson<string>('computed_style', { id: id.toString(), property });
    }

    rect(id: bigint): Float64Array {
      if (typeof host.uiRect === 'function') {
        this.flushMutations();
        return this.decodeFloat64Bytes(host.uiRect(this[FORGEAX_NATIVE_HANDLE], id));
      }
      return new Float64Array(this.queryJson<number[]>('rect', { id: id.toString() }));
    }

    set_viewport(width: number, height: number, scale: number): void {
      this.mutations.setViewport(width, height, scale);
    }

    set_safe_area_insets(top: number, right: number, bottom: number, left: number): void {
      this.mutations.setSafeAreaInsets(top, right, bottom, left);
    }

    set_reduced_motion(reduce: boolean): void {
      this.mutations.setReducedMotion(reduce);
    }

    set_time(timeMs: number): void {
      this.mutations.setTime(timeMs);
    }

    show_validation_message(id: bigint, message: string): void {
      this.queryJson<null>('show_validation_message', { id: id.toString(), message });
    }

    show_modal(id: bigint): boolean {
      return this.queryJson<boolean>('show_modal', { id: id.toString() });
    }

    active_modal(): bigint {
      if (typeof host.uiActiveModal === 'function') {
        this.flushMutations();
        return host.uiActiveModal(this[FORGEAX_NATIVE_HANDLE]);
      }
      return BigInt(this.queryJson<string>('active_modal'));
    }

    can_focus(id: bigint): boolean {
      if (typeof host.uiCanFocus === 'function') {
        this.flushMutations();
        return host.uiCanFocus(this[FORGEAX_NATIVE_HANDLE], id);
      }
      return this.queryJson<boolean>('can_focus', { id: id.toString() });
    }

    sequential_focus_target(reverse: boolean): bigint {
      return BigInt(this.queryJson<string>('sequential_focus_target', { reverse }));
    }

    focus(id: bigint, byPointer: boolean): void {
      this.mutations.focus(id, byPointer);
    }

    select_input_text(id: bigint): boolean {
      return this.queryJson<boolean>('select_input_text', { id: id.toString() });
    }

    keyboard_focus(): void {
      this.queryJson<null>('keyboard_focus');
    }

    set_hover(id: bigint): void {
      this.mutations.setHover(id);
    }

    set_hover_at(id: bigint, x: number, y: number): void {
      this.mutations.setHoverAt(id, x, y);
    }

    set_active(id: bigint): void {
      this.mutations.setActive(id);
    }

    scroll_metrics(id: bigint): Float64Array {
      if (typeof host.uiScrollMetrics === 'function') {
        this.flushMutations();
        return this.decodeFloat64Bytes(host.uiScrollMetrics(this[FORGEAX_NATIVE_HANDLE], id));
      }
      return new Float64Array(this.queryJson<number[]>('scroll_metrics', { id: id.toString() }));
    }

    scroll_to(id: bigint, x: number, y: number): void {
      this.mutations.scrollTo(id, x, y);
    }

    scroll_into_view(id: bigint, block: string, inline: string): BigUint64Array {
      return toBigUint64Array(
        this.queryJson<string[]>('scroll_into_view', { id: id.toString(), block, inline }),
      );
    }

    scroll_by_user(id: bigint, x: number, y: number): BigUint64Array {
      return toBigUint64Array(
        this.queryJson<string[]>('scroll_by_user', { id: id.toString(), x, y }),
      );
    }

    scrollbar_pointer(phase: string, x: number, y: number): BigUint64Array | null {
      const res = this.queryJson<string[] | null>('scrollbar_pointer', { phase, x, y });
      return res === null ? null : toBigUint64Array(res);
    }

    touch_pan_axes(id: bigint): number {
      if (typeof host.uiTouchPanAxes === 'function') {
        this.flushMutations();
        return host.uiTouchPanAxes(this[FORGEAX_NATIVE_HANDLE], id);
      }
      return this.queryJson<number>('touch_pan_axes', { id: id.toString() });
    }

    focused(): bigint {
      if (typeof host.uiFocused === 'function') {
        this.flushMutations();
        return host.uiFocused(this[FORGEAX_NATIVE_HANDLE]);
      }
      return BigInt(this.queryJson<string>('focused'));
    }

    hit(x: number, y: number): bigint {
      if (typeof host.uiHit === 'function') {
        this.flushMutations();
        return host.uiHit(this[FORGEAX_NATIVE_HANDLE], x, y);
      }
      return BigInt(this.queryJson<string>('hit', { x, y }));
    }

    input_value(id: bigint): string {
      return this.queryJson<string>('input_value', { id: id.toString() });
    }

    select_options(id: bigint): BigUint64Array {
      return toBigUint64Array(this.queryJson<string[]>('select_options', { id: id.toString() }));
    }

    select_index(id: bigint): number {
      return this.queryJson<number>('select_index', { id: id.toString() });
    }

    set_select_index(id: bigint, index: number): void {
      this.mutations.setSelectIndex(id, index);
    }

    option_selected(id: bigint): boolean {
      return this.queryJson<boolean>('option_selected', { id: id.toString() });
    }

    set_option_selected(id: bigint, selected: boolean): void {
      this.mutations.setOptionSelected(id, selected);
    }

    select_key(id: bigint, key: string): boolean {
      return this.queryJson<boolean>('select_key', { id: id.toString(), key });
    }

    select_pointer(id: bigint, x: number, y: number, commit: boolean): boolean {
      return this.queryJson<boolean>('select_pointer', { id: id.toString(), x, y, commit });
    }

    select_close(id: bigint): void {
      this.queryJson<null>('select_close', { id: id.toString() });
    }

    input_checked(id: bigint): boolean {
      return this.queryJson<boolean>('input_checked', { id: id.toString() });
    }

    set_input_checked(id: bigint, checked: boolean): void {
      this.mutations.setInputChecked(id, checked);
    }

    radio_group(id: bigint): BigUint64Array {
      return toBigUint64Array(this.queryJson<string[]>('radio_group', { id: id.toString() }));
    }

    set_input_value(id: bigint, value: string): void {
      this.mutations.setInputValue(id, value);
    }

    form_owner(id: bigint): bigint {
      return BigInt(this.queryJson<string>('form_owner', { id: id.toString() }));
    }

    reset_form(id: bigint): void {
      this.queryJson<null>('reset_form', { id: id.toString() });
    }

    range_pointer(id: bigint, x: number, y: number): void {
      this.queryJson<null>('range_pointer', { id: id.toString(), x, y });
    }

    range_key(id: bigint, key: string): void {
      this.queryJson<null>('range_key', { id: id.toString(), key });
    }

    number_stepper_hit(id: bigint, x: number, y: number): number {
      return this.queryJson<number>('number_stepper_hit', { id: id.toString(), x, y });
    }

    number_step(id: bigint, count: number): void {
      this.queryJson<null>('number_step', { id: id.toString(), count });
    }

    input_step(id: bigint, count: number): void {
      this.queryJson<null>('input_step', { id: id.toString(), count });
    }

    input_text(id: bigint): string {
      return this.queryJson<string>('input_text', { id: id.toString() });
    }

    set_input_text(id: bigint, value: string): boolean {
      return this.queryJson<boolean>('set_input_text', { id: id.toString(), value });
    }

    input_selection(id: bigint): Uint32Array {
      return new Uint32Array(this.queryJson<number[]>('input_selection', { id: id.toString() }));
    }

    set_input_selection(id: bigint, anchor: number, caret: number): void {
      this.mutations.setInputSelection(id, anchor, caret);
    }

    input_bad_input(id: bigint): boolean {
      return this.queryJson<boolean>('input_bad_input', { id: id.toString() });
    }

    has_detached_candidates(): boolean {
      if (typeof host.uiHasDetachedCandidates === 'function') {
        this.flushMutations();
        return host.uiHasDetachedCandidates(this[FORGEAX_NATIVE_HANDLE]);
      }
      return this.queryJson<boolean>('has_detached_candidates');
    }

    collect_detached(retained: BigUint64Array): number {
      if (typeof host.uiCollectDetached === 'function') {
        this.flushMutations();
        return host.uiCollectDetached(
          this[FORGEAX_NATIVE_HANDLE],
          new Uint8Array(retained.buffer, retained.byteOffset, retained.byteLength),
        );
      }
      const ids: string[] = [];
      for (let i = 0; i < retained.length; i++) {
        ids.push((retained[i] ?? 0n).toString());
      }
      return this.queryJson<number>('collect_detached', { retained: ids });
    }

    applyMutations(mutationBytes: Uint8Array): number {
      this.flushMutations();
      return requireFn(host, 'uiApplyMutations')(
        this[FORGEAX_NATIVE_HANDLE],
        viewAsBytes(mutationBytes),
      );
    }

    paint(): Uint8Array {
      this.flushMutations();
      return requireFn(host, 'uiPaintRgba')(this[FORGEAX_NATIVE_HANDLE]);
    }

    paint_into_kernel(kernel: unknown, texId: number, revision: number, backdrop = false): boolean {
      this.flushMutations();
      return requireFn(host, 'uiPaintIntoKernel')(
        this[FORGEAX_NATIVE_HANDLE],
        extractHandle(kernel, 'render kernel'),
        texId,
        revision,
        backdrop,
      );
    }

    paint_backend(): string {
      if (this.cachedPaintBackend === undefined) {
        this.cachedPaintBackend = this.queryJson<string>('paint_backend');
      }
      return this.cachedPaintBackend;
    }

    is_compositor_active(): boolean {
      this.flushMutations();
      const raw = requireFn(host, 'uiQueryJson')(
        this[FORGEAX_NATIVE_HANDLE],
        'is_compositor_active',
        '{}',
      );
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      return Boolean(JSON.parse(raw));
    }

    set_compositor_enabled(enabled: boolean): void {
      this.queryJson('set_compositor_enabled', { enabled: Boolean(enabled) });
    }

    paint_profile(): Float64Array {
      const raw = requireFn(host, 'uiPaintProfileJson')(this[FORGEAX_NATIVE_HANDLE]);
      const p = JSON.parse(raw) as {
        resolveUs?: number;
        paintSceneUs?: number;
        uploadedImageBytes?: number;
        imageCount?: number;
        dirtyPaints?: number;
        paintAttempts?: number;
      };
      return new Float64Array([
        p.resolveUs ?? 0,
        p.paintSceneUs ?? 0,
        p.uploadedImageBytes ?? 0,
        p.imageCount ?? 0,
        p.dirtyPaints ?? 0,
        p.paintAttempts ?? Number.NaN,
      ]);
    }

    reset_gpu_image_cache(): void {
      this.flushMutations();
      requireFn(host, 'uiResetGpuImageCache')(this[FORGEAX_NATIVE_HANDLE]);
    }
  }

  class CabiVideoDecoder implements CabiVideoDecoderHandle {
    readonly [FORGEAX_NATIVE_HANDLE]: bigint;
    private closed = false;

    constructor(file: string, loop: boolean) {
      this[FORGEAX_NATIVE_HANDLE] = requireFn(host, 'videoOpen')(file, loop);
    }

    poll(timeMs: number): {
      readonly timeMs: number;
      readonly width: number;
      readonly height: number;
      readonly rgba: Uint8Array;
    } | null {
      const raw = requireFn(host, 'videoPoll')(this[FORGEAX_NATIVE_HANDLE], timeMs);
      if (raw.byteLength === 0) return null;
      if (raw.byteLength < 16) {
        throw new Error(`Invalid videoPoll payload (${raw.byteLength} bytes)`);
      }
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      return {
        timeMs: dv.getFloat64(0, true),
        width: dv.getUint32(8, true),
        height: dv.getUint32(12, true),
        rgba: raw.subarray(16),
      };
    }

    pollIntoTexture(
      timeMs: number,
      kernel: unknown,
      texId: number,
      revision: number,
    ): {
      readonly timeMs: number;
      readonly width: number;
      readonly height: number;
      readonly texId: number;
    } | null {
      const fn = host.videoPollIntoTexture;
      if (typeof fn !== 'function') return null;
      const raw = fn(
        this[FORGEAX_NATIVE_HANDLE],
        timeMs,
        extractHandle(kernel, 'render kernel'),
        texId >>> 0,
        revision >>> 0,
      );
      if (raw.byteLength === 0) return null;
      if (raw.byteLength < 20) {
        throw new Error(`Invalid videoPollIntoTexture payload (${raw.byteLength} bytes)`);
      }
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      return {
        timeMs: dv.getFloat64(0, true),
        width: dv.getUint32(8, true),
        height: dv.getUint32(12, true),
        texId: dv.getUint32(16, true),
      };
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      requireFn(host, 'videoClose')(this[FORGEAX_NATIVE_HANDLE]);
    }
  }

  return {
    abiVersion: host.abiVersion,
    abiHash: host.abiHash,
    nativeKernelVersion: () => host.runtimeVersion(),
    NativeRenderKernelHandle: CabiKernel,
    NativeCanvas2D: CabiCanvas2D,
    NativeUiDocument: CabiUiDocument,
    NativeVideoDecoder: CabiVideoDecoder,
    decodeImageRgba(bytes: Uint8Array) {
      const raw = host.codecDecodeImageRgba(viewAsBytes(bytes));
      if (raw.byteLength < 8) {
        throw new Error(`Invalid codecDecodeImageRgba payload (${raw.byteLength} bytes)`);
      }
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const width = dv.getUint32(0, true);
      const height = dv.getUint32(4, true);
      return { width, height, data: raw.subarray(8) };
    },
    async decodeImageRgbaAsync(bytes: Uint8Array) {
      const input = viewAsBytes(bytes);
      const raw =
        typeof host.codecDecodeImageRgbaAsync === 'function'
          ? await host.codecDecodeImageRgbaAsync(input)
          : host.codecDecodeImageRgba(input);
      if (raw.byteLength < 8) {
        throw new Error(`Invalid codecDecodeImageRgba payload (${raw.byteLength} bytes)`);
      }
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const width = dv.getUint32(0, true);
      const height = dv.getUint32(4, true);
      return { width, height, data: raw.subarray(8) };
    },
    async transcodeKtx2NativeAsync(bytes: Uint8Array, targetFormat: string) {
      const input = viewAsBytes(bytes);
      const raw =
        typeof host.codecTranscodeKtx2Async === 'function'
          ? await host.codecTranscodeKtx2Async(input, targetFormat)
          : host.codecTranscodeKtx2Sync(input, targetFormat);
      return decodeFramedKtx2(raw, 'codecTranscodeKtx2');
    },
    async unpackNativeKtx2Async(bytes: Uint8Array) {
      const input = viewAsBytes(bytes);
      const raw =
        typeof host.codecUnpackNativeKtx2Async === 'function'
          ? await host.codecUnpackNativeKtx2Async(input)
          : host.codecUnpackNativeKtx2Sync(input);
      return decodeFramedKtx2(raw, 'codecUnpackNativeKtx2');
    },
    decompressZstdNativeSync(bytes: Uint8Array) {
      return host.codecZstdDecompressSync(viewAsBytes(bytes));
    },
    async decompressZstdNativeAsync(bytes: Uint8Array) {
      const input = viewAsBytes(bytes);
      return typeof host.codecZstdDecompressAsync === 'function'
        ? host.codecZstdDecompressAsync(input)
        : host.codecZstdDecompressSync(input);
    },
    decodeMeshoptNativeSync(
      count: number,
      stride: number,
      source: Uint8Array,
      mode: string,
      filter = 'NONE',
    ) {
      return host.codecDecodeMeshoptSync(count, stride, viewAsBytes(source), mode, filter);
    },
    async decodeMeshoptNativeAsync(
      count: number,
      stride: number,
      source: Uint8Array,
      mode: string,
      filter = 'NONE',
    ) {
      const input = viewAsBytes(source);
      return typeof host.codecDecodeMeshoptAsync === 'function'
        ? host.codecDecodeMeshoptAsync(count, stride, input, mode, filter)
        : host.codecDecodeMeshoptSync(count, stride, input, mode, filter);
    },
    async decodeDracoNativeAsync(bytes: Uint8Array, configJson = '{}') {
      const input = viewAsBytes(bytes);
      const raw =
        typeof host.codecDecodeDracoAsync === 'function'
          ? await host.codecDecodeDracoAsync(input, configJson)
          : host.codecDecodeDracoSync(input, configJson);
      return decodeFramedDraco(raw);
    },
    extLoadLibraryNative(path: string) {
      return requireFn(host, 'extLoadLibrary')(path);
    },
    extListJsonNative() {
      return requireFn(host, 'extListJson')();
    },
    extHasNative(name: string) {
      return requireFn(host, 'extHas')(name);
    },
    extInvokeNative(name: string, method: string, payload: Uint8Array) {
      return requireFn(host, 'extInvoke')(name, method, viewAsBytes(payload));
    },
    extUnregisterNative(name: string) {
      return requireFn(host, 'extUnregister')(name);
    },
    rhiReplayOpen(tapeBytes: Uint8Array) {
      return Number(requireFn(host, 'rhiReplayOpen')(viewAsBytes(tapeBytes)));
    },
    rhiReplayInfoJson(session: number) {
      return requireFn(host, 'rhiReplayInfoJson')(BigInt(session));
    },
    rhiReplayReadResources(session: number, requestJson: string) {
      return requireFn(host, 'rhiReplayReadResources')(BigInt(session), requestJson);
    },
    rhiReplayTimeFrame(session: number, optionsJson = '{}') {
      return requireFn(host, 'rhiReplayTimeFrame')(BigInt(session), optionsJson);
    },
    rhiReplayClose(session: number) {
      requireFn(host, 'rhiReplayClose')(BigInt(session));
    },
    physicsCreateWorld(dim: number, configJson = '{}') {
      return requireFn(host, 'physicsCreateWorld')(dim >>> 0, configJson);
    },
    physicsDisposeWorld(world: bigint | number) {
      requireFn(host, 'physicsDisposeWorld')(typeof world === 'bigint' ? world : BigInt(world));
    },
    physicsExecBatchFxp1(world: bigint | number, cmdBytes: Uint8Array) {
      return requireFn(host, 'physicsExecBatchFxp1')(
        typeof world === 'bigint' ? world : BigInt(world),
        viewAsBytes(cmdBytes),
      );
    },
    physicsQueryFxp1(world: bigint | number, queryBytes: Uint8Array) {
      return requireFn(host, 'physicsQueryFxp1')(
        typeof world === 'bigint' ? world : BigInt(world),
        viewAsBytes(queryBytes),
      );
    },
    physicsSnapshot(world: bigint | number) {
      return requireFn(host, 'physicsSnapshot')(typeof world === 'bigint' ? world : BigInt(world));
    },
    physicsRestore(world: bigint | number, bytes: Uint8Array) {
      return requireFn(host, 'physicsRestore')(
        typeof world === 'bigint' ? world : BigInt(world),
        viewAsBytes(bytes),
      );
    },
    physicsCapabilitiesJson(world: bigint | number) {
      return requireFn(
        host,
        'physicsCapabilitiesJson',
      )(typeof world === 'bigint' ? world : BigInt(world));
    },
  };
}
