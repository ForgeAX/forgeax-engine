import type {
  XrCapabilities,
  XrHandSide,
  XrHapticsIntent,
  XrReferenceSpace,
  XrTransport,
} from './components.js';
import { err, ok, type Result, type XrError, type XrErrorCode, xrErr } from './errors.js';
import {
  encodeFxs1Submit,
  FXR1_TOTAL_BYTES,
  FXS1_HEADER_BYTES,
  FXS1_UI_LAYER_STRIDE_BYTES,
  type Fxs1SubmitDesc,
} from './fxr1.js';

/**
 * Minimal duck-typed subset of `ForgeaxNativeCAbiHost` (`@forgeax/engine-native-runtime`)
 * required by `NativeXrTransport`. Keeping this structural avoids coupling `@forgeax/engine-xr`
 * directly to native host build artifacts.
 */
export interface ForgeaxNativeXrHost {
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
}

export interface NativeXrTransportOptions {
  /** Session backend mode: `'openxr'` (default) or Tier 1 `'simulated'`. */
  readonly mode?: 'openxr' | 'simulated';
  readonly referenceSpace?: XrReferenceSpace;
  readonly displayRefreshRateHz?: number;
}

const KNOWN_ERROR_CODES: readonly XrErrorCode[] = [
  'xr-runtime-unavailable',
  'xr-loader-init-failed',
  'xr-vulkan-interop-failed',
  'xr-session-lost',
  'xr-session-not-running',
  'xr-swapchain-acquire-failed',
  'xr-swapchain-format-unsupported',
  'xr-reference-space-unsupported',
  'xr-feature-not-enabled',
  'xr-frame-token-mismatch',
  'xr-ui-layer-limit-exceeded',
  'xr-abi-version-mismatch',
];

function mapNativeError(thrown: unknown, fallbackCode: XrErrorCode): XrError {
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  for (const code of KNOWN_ERROR_CODES) {
    if (message.includes(code)) {
      return {
        code,
        expected: 'valid native OpenXR C-ABI operation',
        hint: message,
      };
    }
  }
  return {
    code: fallbackCode,
    expected: 'valid native OpenXR C-ABI operation',
    hint: message,
  };
}

function referenceSpaceToU32(space: XrReferenceSpace): number {
  if (space === 'local') return 0;
  if (space === 'local-floor') return 1;
  return 2;
}

function parseCapabilities(rawJson: string): Result<XrCapabilities, XrError> {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const spacesRaw = Array.isArray(parsed.supportedReferenceSpaces)
      ? parsed.supportedReferenceSpaces.filter(
          (s): s is XrReferenceSpace => s === 'local' || s === 'local-floor' || s === 'stage',
        )
      : (['local', 'local-floor'] as const);
    return ok(
      Object.freeze({
        multiview: Boolean(parsed.multiview),
        foveation: Boolean(parsed.foveation),
        handTracking: Boolean(parsed.handTracking),
        depthLayer: Boolean(parsed.depthLayer),
        passthrough: Boolean(parsed.passthrough),
        bodyTracking: Boolean(parsed.bodyTracking),
        maxLayerCount:
          typeof parsed.maxLayerCount === 'number' && parsed.maxLayerCount > 0
            ? Math.trunc(parsed.maxLayerCount)
            : 16,
        supportedReferenceSpaces: Object.freeze(spacesRaw),
      }),
    );
  } catch (thrown) {
    return xrErr(
      'xr-abi-version-mismatch',
      'valid native XR capabilities JSON',
      `Failed to parse native XR capabilities JSON: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
    );
  }
}

/**
 * Layer 1 C-ABI `XrTransport` backed by `@forgeax/engine-native-runtime`.
 * Reuses a pre-allocated `FXS1` staging buffer so steady-state frames perform
 * zero JS heap allocations on submission.
 */
export class NativeXrTransport implements XrTransport {
  readonly capabilities: XrCapabilities;
  readonly displayRefreshRateHz: number;
  private readonly host: Required<ForgeaxNativeXrHost>;
  private readonly sessionHandle: bigint;
  private currentReferenceSpace: XrReferenceSpace;
  private currentPassthroughEnabled = false;
  private disposed = false;
  private fxs1Scratch: Uint8Array;

  constructor(
    host: Required<ForgeaxNativeXrHost>,
    sessionHandle: bigint,
    capabilities: XrCapabilities,
    referenceSpace: XrReferenceSpace,
    displayRefreshRateHz: number,
  ) {
    this.host = host;
    this.sessionHandle = sessionHandle;
    this.capabilities = capabilities;
    this.currentReferenceSpace = referenceSpace;
    this.displayRefreshRateHz = displayRefreshRateHz;
    this.fxs1Scratch = new Uint8Array(
      FXS1_HEADER_BYTES + capabilities.maxLayerCount * FXS1_UI_LAYER_STRIDE_BYTES,
    );
  }

  get referenceSpace(): XrReferenceSpace {
    return this.currentReferenceSpace;
  }

  get passthroughEnabled(): boolean {
    return this.currentPassthroughEnabled;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  pollFrame(outBytes: Uint8Array): Result<number, XrError> {
    if (this.disposed) {
      return xrErr(
        'xr-session-lost',
        'active NativeXrTransport session',
        'Cannot poll frame on a disposed NativeXrTransport',
      );
    }
    if (outBytes.byteLength < FXR1_TOTAL_BYTES) {
      return xrErr(
        'xr-abi-version-mismatch',
        `FXR1 buffer >= ${FXR1_TOTAL_BYTES} bytes`,
        `FXR1 target buffer too small (${outBytes.byteLength} < ${FXR1_TOTAL_BYTES})`,
      );
    }
    try {
      const bytes = this.host.xrWaitAndPollFrameFxr1(this.sessionHandle);
      if (bytes.byteLength < FXR1_TOTAL_BYTES) {
        return xrErr(
          'xr-abi-version-mismatch',
          `FXR1 packet >= ${FXR1_TOTAL_BYTES} bytes`,
          `Native host returned truncated FXR1 packet (${bytes.byteLength} bytes)`,
        );
      }
      outBytes.set(bytes.subarray(0, FXR1_TOTAL_BYTES), 0);
      return ok(FXR1_TOTAL_BYTES);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-session-lost'));
    }
  }

  submitFrame(desc: Fxs1SubmitDesc): Result<void, XrError> {
    if (this.disposed) {
      return xrErr(
        'xr-session-lost',
        'active NativeXrTransport session',
        'Cannot submit frame on a disposed NativeXrTransport',
      );
    }
    const maxUiLayers = Math.max(0, this.capabilities.maxLayerCount - 1);
    if (desc.uiLayers.length > maxUiLayers) {
      return xrErr(
        'xr-ui-layer-limit-exceeded',
        `<= ${maxUiLayers} UI layers`,
        `Submitted ${desc.uiLayers.length} UI layers exceeding limit ${maxUiLayers}`,
      );
    }
    const needed = FXS1_HEADER_BYTES + desc.uiLayers.length * FXS1_UI_LAYER_STRIDE_BYTES;
    if (this.fxs1Scratch.byteLength < needed) {
      this.fxs1Scratch = new Uint8Array(needed);
    }
    const encoded = encodeFxs1Submit(desc, this.fxs1Scratch);
    if (!encoded.ok) {
      return encoded;
    }
    try {
      this.host.xrSubmitFrameFxs1(this.sessionHandle, this.fxs1Scratch.subarray(0, encoded.value));
      return ok(undefined);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-frame-token-mismatch'));
    }
  }

  setReferenceSpace(space: XrReferenceSpace): Result<void, XrError> {
    if (this.disposed) {
      return xrErr(
        'xr-session-lost',
        'active NativeXrTransport session',
        'Cannot change reference space on a disposed session',
      );
    }
    if (!this.capabilities.supportedReferenceSpaces.includes(space)) {
      return xrErr(
        'xr-reference-space-unsupported',
        'supported OpenXR reference space',
        `Reference space '${space}' is not supported`,
      );
    }
    try {
      this.host.xrSetReferenceSpace(this.sessionHandle, referenceSpaceToU32(space));
      this.currentReferenceSpace = space;
      return ok(undefined);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-reference-space-unsupported'));
    }
  }

  setPassthrough(enabled: boolean): Result<void, XrError> {
    if (this.disposed) {
      return xrErr(
        'xr-session-lost',
        'active NativeXrTransport session',
        'Cannot toggle passthrough on a disposed session',
      );
    }
    if (enabled && !this.capabilities.passthrough) {
      return xrErr(
        'xr-feature-not-enabled',
        'passthrough capability enabled',
        'Passthrough is unsupported by the active XR runtime',
      );
    }
    try {
      this.host.xrSetPassthrough(this.sessionHandle, enabled);
      this.currentPassthroughEnabled = enabled;
      return ok(undefined);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-feature-not-enabled'));
    }
  }

  triggerHaptics(hand: XrHandSide, intent: XrHapticsIntent): Result<void, XrError> {
    if (this.disposed) {
      return xrErr(
        'xr-session-lost',
        'active NativeXrTransport session',
        'Cannot trigger haptics on a disposed session',
      );
    }
    if (!Number.isFinite(intent.amplitude) || intent.amplitude < 0 || intent.amplitude > 1) {
      return xrErr(
        'xr-abi-version-mismatch',
        'haptic amplitude in [0, 1]',
        `Invalid haptic amplitude ${intent.amplitude}`,
      );
    }
    try {
      this.host.xrTriggerHaptics(
        this.sessionHandle,
        hand === 'left' ? 0 : 1,
        intent.amplitude,
        intent.durationNs,
        intent.frequencyHz,
      );
      return ok(undefined);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-session-lost'));
    }
  }

  createUiLayer(width: number, height: number): Result<bigint, XrError> {
    if (this.disposed) {
      return xrErr(
        'xr-session-lost',
        'active NativeXrTransport session',
        'Cannot create UI layer on a disposed session',
      );
    }
    try {
      const handle = this.host.xrUiLayerCreate(this.sessionHandle, width, height);
      return ok(handle);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-ui-layer-limit-exceeded'));
    }
  }

  destroyUiLayer(layerHandle: bigint): Result<void, XrError> {
    if (this.disposed) {
      return ok(undefined);
    }
    try {
      this.host.xrUiLayerDestroy(this.sessionHandle, layerHandle);
      return ok(undefined);
    } catch (thrown) {
      return err(mapNativeError(thrown, 'xr-session-lost'));
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    try {
      this.host.xrSessionDispose(this.sessionHandle);
    } catch {
      // Teardown is idempotent; ignore already-lost session handle errors.
    }
  }
}

/**
 * Probes capabilities and opens a Layer 1 native XR session (`'openxr'` or Tier 1
 * `'simulated'`) returning a ready `NativeXrTransport` or a structured `XrError`.
 */
export function createNativeXrTransport(
  host: ForgeaxNativeXrHost,
  options: NativeXrTransportOptions = {},
): Result<NativeXrTransport, XrError> {
  if (
    !host.xrProbeCapabilitiesJson ||
    !host.xrSessionCreate ||
    !host.xrSessionDispose ||
    !host.xrWaitAndPollFrameFxr1 ||
    !host.xrSubmitFrameFxs1 ||
    !host.xrSetReferenceSpace ||
    !host.xrSetPassthrough ||
    !host.xrTriggerHaptics ||
    !host.xrUiLayerCreate ||
    !host.xrUiLayerDestroy
  ) {
    return xrErr(
      'xr-runtime-unavailable',
      'ForgeAX OpenXR C-ABI functions on native host',
      'Native host does not expose the ForgeAX OpenXR C-ABI surface',
    );
  }

  const requiredHost = host as Required<ForgeaxNativeXrHost>;
  let capsJson: string;
  try {
    capsJson = requiredHost.xrProbeCapabilitiesJson();
  } catch (thrown) {
    return err(mapNativeError(thrown, 'xr-runtime-unavailable'));
  }
  const capsRes = parseCapabilities(capsJson);
  if (!capsRes.ok) {
    return capsRes;
  }

  const mode = options.mode ?? 'openxr';
  const refSpace = options.referenceSpace ?? 'local-floor';
  let sessionHandle: bigint;
  try {
    sessionHandle = requiredHost.xrSessionCreate(
      JSON.stringify({ mode, referenceSpace: refSpace }),
    );
  } catch (thrown) {
    return err(mapNativeError(thrown, 'xr-runtime-unavailable'));
  }

  const transport = new NativeXrTransport(
    requiredHost,
    sessionHandle,
    capsRes.value,
    refSpace,
    options.displayRefreshRateHz ?? 90,
  );
  if (refSpace !== 'local-floor' && capsRes.value.supportedReferenceSpaces.includes(refSpace)) {
    const refRes = transport.setReferenceSpace(refSpace);
    if (!refRes.ok) {
      transport.dispose();
      return refRes;
    }
  }
  return ok(transport);
}
