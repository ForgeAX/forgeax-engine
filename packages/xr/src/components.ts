import { defineComponent, defineResource, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
import type { Result, XrError } from './errors.js';
import type { Fxr1FrameState, Fxs1SubmitDesc, XrSessionState } from './fxr1.js';

export type XrReferenceSpace = 'local' | 'local-floor' | 'stage';
export type XrHandSide = 'left' | 'right';

export const XrHandValue = Object.freeze({ left: 0, right: 1 } as const);
export const XrPoseSpaceValue = Object.freeze({ grip: 0, aim: 1 } as const);
export const XrUiPanelModeValue = Object.freeze({
  'compositor-quad': 0,
  'world-mesh': 1,
} as const);

/** Capability snapshot discovered dynamically from the active OpenXR 1.1 runtime. */
export interface XrCapabilities {
  readonly multiview: boolean;
  readonly foveation: boolean;
  readonly handTracking: boolean;
  readonly depthLayer: boolean;
  readonly passthrough: boolean;
  readonly bodyTracking: boolean;
  readonly maxLayerCount: number;
  readonly supportedReferenceSpaces: readonly XrReferenceSpace[];
}

export interface XrHapticsIntent {
  readonly amplitude: number; // [0, 1]
  readonly durationNs: bigint;
  readonly frequencyHz: number; // 0 = runtime unspecified default
}

/** Backend transport implemented by `native-runtime` OpenXR and Tier 1 `MockXrTransport`. */
export interface XrTransport {
  readonly capabilities: XrCapabilities;
  readonly displayRefreshRateHz: number;
  readonly referenceSpace: XrReferenceSpace;
  readonly passthroughEnabled: boolean;
  pollFrame(outBytes: Uint8Array): Result<number, XrError>;
  submitFrame(desc: Fxs1SubmitDesc): Result<void, XrError>;
  setReferenceSpace(space: XrReferenceSpace): Result<void, XrError>;
  setPassthrough(enabled: boolean): Result<void, XrError>;
  triggerHaptics(hand: XrHandSide, intent: XrHapticsIntent): Result<void, XrError>;
}

/** Public session control resource inserted into the ECS `World`. */
export interface XrSessionResource {
  readonly state: XrSessionState;
  readonly capabilities: XrCapabilities;
  readonly referenceSpace: XrReferenceSpace;
  readonly displayRefreshRateHz: number;
  readonly passthroughEnabled: boolean;
  readonly historyInvalidatedThisFrame: boolean;
  setReferenceSpace(space: XrReferenceSpace): Result<void, XrError>;
  setPassthrough(enabled: boolean): Result<void, XrError>;
  triggerHaptics(hand: XrHandSide, intent: XrHapticsIntent): Result<void, XrError>;
}

export const XR_TRANSPORT_RESOURCE_KEY = defineResource<XrTransport>('XrTransport');
export const XR_SESSION_RESOURCE_KEY = defineResource<XrSessionResource>('XrSession');
export const XR_FRAME_RESOURCE_KEY = defineResource<Fxr1FrameState>('XrFrame');

/**
 * Tracking-space root entity in the World. Moving or rotating `XrOrigin` implements
 * teleportation and snap-turning cleanly while child `XrHead`/`XrController` entities
 * remain driven by raw tracking-space poses.
 */
export const XrOrigin = defineComponent('XrOrigin', {
  trackingScale: { type: 'f32', default: 1.0 },
});
export type XrOriginData = ShapeOf<SchemaOf<typeof XrOrigin>>;

/** Head-mounted display tracking anchor synced from `FXR1.head`. */
export const XrHead = defineComponent('XrHead', {
  active: { type: 'bool', default: true },
});
export type XrHeadData = ShapeOf<SchemaOf<typeof XrHead>>;

/** 6DoF spatial controller anchor synced from `FXR1.controllers[hand]`. */
export const XrController = defineComponent('XrController', {
  hand: { type: 'enum', default: XrHandValue.left, labels: XrHandValue },
  poseSpace: { type: 'enum', default: XrPoseSpaceValue.grip, labels: XrPoseSpaceValue },
});
export type XrControllerData = ShapeOf<SchemaOf<typeof XrController>>;

/** 26-joint articulated hand tracking marker synced from `FXR1.{left,right}HandJoints`. */
export const XrHand = defineComponent('XrHand', {
  hand: { type: 'enum', default: XrHandValue.left, labels: XrHandValue },
});
export type XrHandData = ShapeOf<SchemaOf<typeof XrHand>>;

/**
 * Spatial UI surface binding a headless `@forgeax/engine/ui-blitz` document to a
 * physical-meter world panel (submitted as an OpenXR `XrCompositionLayerQuad` or
 * world-space textured mesh).
 */
export const XrUiPanel = defineComponent('XrUiPanel', {
  widthMeters: { type: 'f32', default: 1.2 },
  heightMeters: { type: 'f32', default: 0.75 },
  pixelWidth: { type: 'u32', default: 1280 },
  pixelHeight: { type: 'u32', default: 800 },
  mode: {
    type: 'enum',
    default: XrUiPanelModeValue['compositor-quad'],
    labels: XrUiPanelModeValue,
  },
  interactive: { type: 'bool', default: true },
  visible: { type: 'bool', default: true },
  layerHandle: { type: 'u32', default: 0 },
});
export type XrUiPanelData = ShapeOf<SchemaOf<typeof XrUiPanel>>;
