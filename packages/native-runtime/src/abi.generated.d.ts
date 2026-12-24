// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0x31bb05006a874002

export interface ForgeaxNativeCAbiHost {
  readonly abiVersion: number;
  readonly abiHash: bigint;
  readonly runtimeVersion: () => string;
  readonly runtimeFeaturesJson: () => string;
  readonly runtimeConfigure?: (configJson: string) => void;
  readonly kernelCreate?: (maxInFlight: number, windowOptionsJson: string) => bigint;
  readonly kernelCreateOffscreen?: (kernel: bigint) => bigint;
  readonly kernelImportOffscreenTexture?: (
    kernel: bigint,
    source: bigint,
    texture: number,
  ) => number;
  readonly kernelDispose?: (kernel: bigint) => void;
  readonly kernelPollWindowEvents?: (kernel: bigint) => Uint8Array;
  readonly kernelResizeWindow?: (kernel: bigint, width: number, height: number) => void;
  readonly kernelWindowFactsJson?: (kernel: bigint) => string;
  readonly kernelSetWindowFullscreen?: (kernel: bigint, enabled: boolean) => boolean;
  readonly kernelRequestRedraw?: (kernel: bigint) => void;
  readonly kernelSetPointerLock?: (kernel: bigint, locked: boolean) => boolean;
  readonly kernelSetImeArea?: (
    kernel: bigint,
    hasArea: boolean,
    x: number,
    y: number,
    w: number,
    h: number,
  ) => number;
  readonly kernelCreateMesh?: (
    kernel: bigint,
    descJson: string,
    vertexBytes: Uint8Array,
    indexBytes: Uint8Array,
  ) => number;
  readonly kernelSetMeshExternalVertexBuffer?: (
    kernel: bigint,
    id: number,
    bufferId: number,
  ) => void;
  readonly kernelUpdateMeshVertices?: (kernel: bigint, id: number, bytes: Uint8Array) => void;
  readonly kernelUpdateMeshIndices?: (
    kernel: bigint,
    id: number,
    bytes: Uint8Array,
    byteOffset: number,
  ) => void;
  readonly kernelUpdateMeshSubmeshes?: (kernel: bigint, id: number, submeshesJson: string) => void;
  readonly kernelDestroyMesh?: (kernel: bigint, id: number) => void;
  readonly kernelCreateTexture?: (
    kernel: bigint,
    descJson: string,
    initialBytes: Uint8Array,
  ) => number;
  readonly kernelDestroyTexture?: (kernel: bigint, id: number) => void;
  readonly kernelCreateDynamicTexture?: (
    kernel: bigint,
    width: number,
    height: number,
    formatCode: number,
  ) => number;
  readonly kernelUploadDynamicTexture?: (
    kernel: bigint,
    id: number,
    revision: number,
    width: number,
    height: number,
    bytes: Uint8Array,
    asyncUpload: boolean,
  ) => boolean;
  readonly kernelDestroyDynamicTexture?: (kernel: bigint, id: number) => void;
  readonly kernelCreateBuffer?: (
    kernel: bigint,
    descJson: string,
    initialBytes: Uint8Array,
  ) => number;
  readonly kernelWriteBuffer?: (
    kernel: bigint,
    id: number,
    offset: number,
    bytes: Uint8Array,
  ) => void;
  readonly kernelDestroyBuffer?: (kernel: bigint, id: number) => void;
  readonly kernelCreateSampler?: (kernel: bigint, descJson: string) => number;
  readonly kernelDestroySampler?: (kernel: bigint, id: number) => void;
  readonly kernelRegisterShaderProgram?: (kernel: bigint, descJson: string) => number;
  readonly kernelDestroyShaderProgram?: (kernel: bigint, id: number) => void;
  readonly kernelCreateMaterial?: (
    kernel: bigint,
    descJson: string,
    paramBytes: Uint8Array,
  ) => number;
  readonly kernelUpdateMaterialParams?: (
    kernel: bigint,
    id: number,
    paramBytes: Uint8Array,
  ) => void;
  readonly kernelDestroyMaterial?: (kernel: bigint, id: number) => void;
  readonly kernelSetSkinJoints?: (
    kernel: bigint,
    slotOffset: number,
    jointBytes: Uint8Array,
  ) => void;
  readonly kernelSupportsScene4bgl?: (kernel: bigint) => boolean;
  readonly kernelCommitSceneDelta?: (kernel: bigint, bytes: Uint8Array) => number;
  readonly kernelBeginFrame?: (
    kernel: bigint,
    frameId: bigint,
    width: number,
    height: number,
  ) => void;
  readonly kernelCullJson?: (
    kernel: bigint,
    viewProjBytes: Uint8Array,
    camX: number,
    camY: number,
    camZ: number,
    layerMask: number,
    flags: number,
    lodBias: number,
  ) => string;
  readonly kernelSubmitFrameSyncJson?: (
    kernel: bigint,
    cmdBytes: Uint8Array,
    uniformBytes: Uint8Array,
  ) => string;
  readonly kernelEnqueueFrame?: (
    kernel: bigint,
    frameId: bigint,
    width: number,
    height: number,
    cullsBytes: Uint8Array,
    cmdBytes: Uint8Array,
    uniformBytes: Uint8Array,
    deltaBytes: Uint8Array,
  ) => void;
  readonly kernelFinishFrameJson?: (kernel: bigint, wait: boolean) => string;
  readonly kernelSubmitPipelinedFrameAsync?: (
    kernel: bigint,
    frameId: bigint,
    width: number,
    height: number,
    deltaBytes: Uint8Array,
    cullsBytes: Uint8Array,
    cmdBytes: Uint8Array,
    uniformBytes: Uint8Array,
  ) => bigint;
  readonly kernelReadbackPoolTexture?: (kernel: bigint, slotId: number) => Uint8Array;
  readonly kernelReadbackBuffer?: (
    kernel: bigint,
    bufId: number,
    offset: number,
    size: number,
  ) => Uint8Array;
  readonly kernelBeginReadBuffer?: (kernel: bigint, bufId: number, size: number) => number;
  readonly kernelPollReadBuffer?: (kernel: bigint, ticketId: number) => Uint8Array;
  readonly kernelReadbackTicket?: (kernel: bigint, ticketId: number) => Uint8Array;
  readonly kernelFlush?: (kernel: bigint) => void;
  readonly kernelTrimPoolTextures?: (kernel: bigint) => bigint;
  readonly kernelRecoverDevice?: (kernel: bigint) => bigint;
  readonly kernelStatsJson?: (kernel: bigint) => string;
  readonly kernelSetPassLabels?: (kernel: bigint, labelsJson: string) => void;
  readonly kernelEnablePassTiming?: (
    kernel: bigint,
    maxPasses: number,
    maxFrames: number,
  ) => boolean;
  readonly kernelTakePassTimingJson?: (kernel: bigint) => string;
  readonly kernelArmRhiCapture?: (kernel: bigint, optionsJson: string) => bigint;
  readonly kernelTakeRhiCapture?: (kernel: bigint, captureId: bigint) => Uint8Array;
  readonly rhiReplayOpen?: (tapeBytes: Uint8Array) => bigint;
  readonly rhiReplayInfoJson?: (session: bigint) => string;
  readonly rhiReplayReadResources?: (session: bigint, requestJson: string) => Uint8Array;
  readonly rhiReplayTimeFrame?: (session: bigint, optionsJson: string) => Uint8Array;
  readonly rhiReplayClose?: (session: bigint) => void;
  readonly canvas2dCreate: (width: number, height: number) => bigint;
  readonly canvas2dDispose: (canvas: bigint) => void;
  readonly canvas2dFlushCommands: (canvas: bigint, cmdBytes: Uint8Array) => bigint;
  readonly canvas2dMeasureText: (canvas: bigint, text: string) => number;
  readonly canvas2dGetImageData: (
    canvas: bigint,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
  ) => Uint8Array;
  readonly canvas2dPutImageData: (
    canvas: bigint,
    rgba: Uint8Array,
    w: number,
    h: number,
    dx: number,
    dy: number,
  ) => void;
  readonly canvas2dEncodePngDataUrl: (canvas: bigint) => string;
  readonly canvas2dUploadToKernel?: (
    canvas: bigint,
    kernel: bigint,
    texId: number,
    revision: number,
    lastUploadedRev: bigint,
  ) => bigint;
  readonly uiCreate?: (
    html: string,
    width: number,
    height: number,
    scale: number,
    fontBytes: Uint8Array,
    fontFamily: string,
    baseUrl: string,
  ) => bigint;
  readonly uiDispose?: (doc: bigint) => void;
  readonly uiAddFont?: (doc: bigint, fontBytes: Uint8Array, familyName: string) => void;
  readonly uiResourceResponse?: (doc: bigint, id: number, bytes: Uint8Array) => void;
  readonly uiBatchGeometry?: (doc: bigint, nodeIdsBytes: Uint8Array) => Uint8Array;
  readonly uiLayoutVersion?: (doc: bigint) => number;
  readonly uiRect?: (doc: bigint, id: bigint) => Uint8Array;
  readonly uiScrollMetrics?: (doc: bigint, id: bigint) => Uint8Array;
  readonly uiHit?: (doc: bigint, x: number, y: number) => bigint;
  readonly uiFocused?: (doc: bigint) => bigint;
  readonly uiActiveModal?: (doc: bigint) => bigint;
  readonly uiCanFocus?: (doc: bigint, id: bigint) => boolean;
  readonly uiTouchPanAxes?: (doc: bigint, id: bigint) => number;
  readonly uiHasDetachedCandidates?: (doc: bigint) => boolean;
  readonly uiCollectDetached?: (doc: bigint, retainedIdsBytes: Uint8Array) => number;
  readonly uiQuerySelectorAll?: (doc: bigint, scope: bigint, selector: string) => Uint8Array;
  readonly uiMatchesSelector?: (doc: bigint, id: bigint, selector: string) => boolean;
  readonly uiNeedsClockTick?: (doc: bigint) => boolean;
  readonly uiNextAnimationWakeMs?: (doc: bigint) => number;
  readonly uiApplyMutations?: (doc: bigint, mutationBytes: Uint8Array) => number;
  readonly uiQueryJson?: (doc: bigint, op: string, argsJson: string) => string;
  readonly uiPaintRgba?: (doc: bigint) => Uint8Array;
  readonly uiPaintIntoKernel?: (
    doc: bigint,
    kernel: bigint,
    texId: number,
    revision: number,
    backdrop: boolean,
  ) => boolean;
  readonly uiPaintProfileJson?: (doc: bigint) => string;
  readonly uiResetGpuImageCache?: (doc: bigint) => void;
  readonly codecDecodeImageRgba: (bytes: Uint8Array) => Uint8Array;
  readonly codecTranscodeKtx2Sync: (bytes: Uint8Array, targetFormat: string) => Uint8Array;
  readonly codecUnpackNativeKtx2Sync: (bytes: Uint8Array) => Uint8Array;
  readonly codecZstdDecompressSync: (bytes: Uint8Array) => Uint8Array;
  readonly codecDecodeMeshoptSync: (
    count: number,
    stride: number,
    source: Uint8Array,
    mode: string,
    filter: string,
  ) => Uint8Array;
  readonly codecDecodeDracoSync: (bytes: Uint8Array, configJson: string) => Uint8Array;
  readonly videoOpen?: (path: string, looping: boolean) => bigint;
  readonly videoPoll?: (video: bigint, timeMs: number) => Uint8Array;
  readonly videoPollIntoTexture?: (
    video: bigint,
    timeMs: number,
    kernel: bigint,
    texId: number,
    revision: number,
  ) => Uint8Array;
  readonly videoClose?: (video: bigint) => void;
  readonly ioMountAssetRoot?: (path: string) => void;
  readonly ioMountDataRoot?: (path: string) => void;
  readonly ioReadAsset: (relPath: string) => Uint8Array;
  readonly ioAssetExists: (relPath: string) => boolean;
  readonly ioReadData: (relPath: string) => Uint8Array;
  readonly ioWriteDataAtomic: (relPath: string, bytes: Uint8Array) => void;
  readonly ioDeleteData: (relPath: string) => boolean;
  readonly ioListDataJson: (relDir: string) => string;
  readonly ioGzipCompress: (bytes: Uint8Array) => Uint8Array;
  readonly ioGzipDecompress: (bytes: Uint8Array) => Uint8Array;
  readonly extLoadLibrary?: (path: string) => string;
  readonly extListJson: () => string;
  readonly extHas: (name: string) => boolean;
  readonly extInvoke: (name: string, method: string, payload: Uint8Array) => Uint8Array;
  readonly extUnregister?: (name: string) => boolean;
  readonly xrProbeCapabilitiesJson?: () => string;
  readonly xrSessionCreate?: (configJson: string) => bigint;
  readonly xrSessionDispose?: (session: bigint) => void;
  readonly xrWaitAndPollFrameFxr1?: (session: bigint) => Uint8Array;
  readonly xrSubmitFrameFxs1?: (session: bigint, submitBytes: Uint8Array) => number;
  readonly xrSetReferenceSpace?: (session: bigint, spaceKind: number) => number;
  readonly xrSetPassthrough?: (session: bigint, enabled: boolean) => number;
  readonly xrTriggerHaptics?: (
    session: bigint,
    hand: number,
    amplitude: number,
    durationNs: bigint,
    frequencyHz: number,
  ) => number;
  readonly xrUiLayerCreate?: (session: bigint, width: number, height: number) => bigint;
  readonly xrUiLayerDestroy?: (session: bigint, layer: bigint) => void;
  readonly physicsCreateWorld: (dim: number, configJson: string) => bigint;
  readonly physicsDisposeWorld: (world: bigint) => void;
  readonly physicsExecBatchFxp1: (world: bigint, cmdBytes: Uint8Array) => Uint8Array;
  readonly physicsQueryFxp1: (world: bigint, queryBytes: Uint8Array) => Uint8Array;
  readonly physicsSnapshot: (world: bigint) => Uint8Array;
  readonly physicsRestore: (world: bigint, bytes: Uint8Array) => boolean;
  readonly physicsCapabilitiesJson: (world: bigint) => string;
  readonly nagaCallJson: (requestJson: string) => string;
}
