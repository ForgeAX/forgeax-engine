import type {
  XrCapabilities,
  XrHandSide,
  XrHapticsIntent,
  XrReferenceSpace,
  XrTransport,
} from './components.js';
import { ok, type Result, type XrError, xrErr } from './errors.js';
import {
  createFxr1FrameState,
  encodeFxr1Frame,
  FXR1_CONTROLLER_ACTIVE,
  FXR1_CONTROLLER_AIM_VALID,
  FXR1_CONTROLLER_GRIP_VALID,
  type Fxr1FrameState,
  type Fxs1SubmitDesc,
} from './fxr1.js';

export interface MockXrHapticsRecord {
  readonly hand: XrHandSide;
  readonly intent: XrHapticsIntent;
}

export interface MockXrTransportOptions {
  readonly capabilities?: Partial<XrCapabilities>;
  readonly displayRefreshRateHz?: number;
  readonly referenceSpace?: XrReferenceSpace;
}

const DEFAULT_MOCK_CAPABILITIES: XrCapabilities = Object.freeze({
  multiview: true,
  foveation: false,
  handTracking: true,
  depthLayer: true,
  passthrough: false,
  bodyTracking: false,
  maxLayerCount: 16,
  supportedReferenceSpaces: Object.freeze(['local', 'local-floor'] as const),
});

/**
 * Tier 1 deterministic desktop/CI OpenXR transport. Replays scripted 6DoF poses
 * into `FXR1` packets, enforces `frameToken` fencing on submit, and validates
 * capability/layer limits through the closed `XrErrorCode` union.
 */
export class MockXrTransport implements XrTransport {
  readonly capabilities: XrCapabilities;
  readonly displayRefreshRateHz: number;
  private currentReferenceSpace: XrReferenceSpace;
  private currentPassthroughEnabled = false;
  private nextToken = 1n;
  private expectedSubmitToken: bigint | null = null;
  readonly nextFrame: Fxr1FrameState = createFxr1FrameState();
  readonly submittedFrames: Fxs1SubmitDesc[] = [];
  readonly hapticsLog: MockXrHapticsRecord[] = [];

  constructor(options: MockXrTransportOptions = {}) {
    this.capabilities = Object.freeze({
      ...DEFAULT_MOCK_CAPABILITIES,
      ...options.capabilities,
    });
    this.displayRefreshRateHz = options.displayRefreshRateHz ?? 90;
    this.currentReferenceSpace = options.referenceSpace ?? 'local-floor';

    // Default neutral standing HMD pose (y = 1.6m) and symmetric 64mm IPD eyes.
    this.nextFrame.sessionState = 'focused';
    this.nextFrame.shouldRender = true;
    this.nextFrame.viewsValid = true;
    this.nextFrame.head.pos.set([0, 1.6, 0]);
    this.nextFrame.views[0].pose.pos.set([-0.032, 1.6, 0]);
    this.nextFrame.views[1].pose.pos.set([0.032, 1.6, 0]);
    this.nextFrame.views[0].tanLeft = -0.92;
    this.nextFrame.views[0].tanRight = 0.78;
    this.nextFrame.views[0].tanUp = 0.85;
    this.nextFrame.views[0].tanDown = -0.85;
    this.nextFrame.views[1].tanLeft = -0.78;
    this.nextFrame.views[1].tanRight = 0.92;
    this.nextFrame.views[1].tanUp = 0.85;
    this.nextFrame.views[1].tanDown = -0.85;

    this.nextFrame.controllers[0].flags =
      FXR1_CONTROLLER_ACTIVE | FXR1_CONTROLLER_GRIP_VALID | FXR1_CONTROLLER_AIM_VALID;
    this.nextFrame.controllers[0].grip.pos.set([-0.25, 1.2, -0.35]);
    this.nextFrame.controllers[0].aim.pos.set([-0.25, 1.2, -0.4]);
    this.nextFrame.controllers[1].flags =
      FXR1_CONTROLLER_ACTIVE | FXR1_CONTROLLER_GRIP_VALID | FXR1_CONTROLLER_AIM_VALID;
    this.nextFrame.controllers[1].grip.pos.set([0.25, 1.2, -0.35]);
    this.nextFrame.controllers[1].aim.pos.set([0.25, 1.2, -0.4]);
  }

  get referenceSpace(): XrReferenceSpace {
    return this.currentReferenceSpace;
  }

  get passthroughEnabled(): boolean {
    return this.currentPassthroughEnabled;
  }

  pollFrame(outBytes: Uint8Array): Result<number, XrError> {
    if (
      this.nextFrame.sessionState !== 'synchronized' &&
      this.nextFrame.sessionState !== 'visible' &&
      this.nextFrame.sessionState !== 'focused'
    ) {
      return xrErr(
        'xr-session-not-running',
        'synchronized, visible, or focused session state',
        'wait for OpenXR session state transition before polling frames',
        { state: this.nextFrame.sessionState },
      );
    }
    const token = this.nextToken++;
    this.expectedSubmitToken = token;
    const periodNs = BigInt(Math.round(1_000_000_000 / this.displayRefreshRateHz));
    this.nextFrame.frameToken = token;
    this.nextFrame.predictedDisplayPeriodNs = periodNs;
    this.nextFrame.predictedDisplayTimeNs = token * periodNs;
    return encodeFxr1Frame(this.nextFrame, outBytes);
  }

  submitFrame(desc: Fxs1SubmitDesc): Result<void, XrError> {
    if (this.expectedSubmitToken === null || desc.frameToken !== this.expectedSubmitToken) {
      return xrErr(
        'xr-frame-token-mismatch',
        `frameToken=${String(this.expectedSubmitToken ?? 0n)}`,
        'submit the exact frameToken produced by xrWaitFrame / pollFrame to prevent ATW pose desync',
        {
          expected: Number(this.expectedSubmitToken ?? 0n),
          got: Number(desc.frameToken),
        },
      );
    }
    // 1 projection layer + uiLayers must fit within maxLayerCount
    const totalLayers = 1 + desc.uiLayers.length;
    if (totalLayers > this.capabilities.maxLayerCount) {
      return xrErr(
        'xr-ui-layer-limit-exceeded',
        `total layers <= ${this.capabilities.maxLayerCount}`,
        'downgrade overflow XrUiPanel entities to world-mesh mode',
        { requested: totalLayers, max: this.capabilities.maxLayerCount },
      );
    }
    if (desc.submitDepth && !this.capabilities.depthLayer) {
      return xrErr(
        'xr-feature-not-enabled',
        'capabilities.depthLayer === true',
        'gate XR_KHR_composition_layer_depth submission on session.capabilities.depthLayer',
      );
    }
    this.expectedSubmitToken = null;
    this.submittedFrames.push(desc);
    return ok(undefined);
  }

  setReferenceSpace(space: XrReferenceSpace): Result<void, XrError> {
    if (!this.capabilities.supportedReferenceSpaces.includes(space)) {
      return xrErr(
        'xr-reference-space-unsupported',
        `one of [${this.capabilities.supportedReferenceSpaces.join(', ')}]`,
        'fall back to local reference space when stage/local-floor is unsupported',
        { requested: space },
      );
    }
    this.currentReferenceSpace = space;
    this.nextFrame.referenceSpaceReset = true;
    return ok(undefined);
  }

  setPassthrough(enabled: boolean): Result<void, XrError> {
    if (enabled && !this.capabilities.passthrough) {
      return xrErr(
        'xr-feature-not-enabled',
        'capabilities.passthrough === true',
        'check session.capabilities.passthrough before enabling MR passthrough',
      );
    }
    this.currentPassthroughEnabled = enabled;
    return ok(undefined);
  }

  triggerHaptics(hand: XrHandSide, intent: XrHapticsIntent): Result<void, XrError> {
    this.hapticsLog.push({ hand, intent });
    return ok(undefined);
  }
}
