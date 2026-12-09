import { ok, type Result, type XrError, xrErr } from './errors.js';

/** ASCII `"FXR1"` (`0x31525846`) little-endian magic for runtime -> JS XR frame packets. */
export const FXR1_MAGIC = 0x31525846;
export const FXR1_VERSION = 1;

/** ASCII `"FXS1"` (`0x31535846`) little-endian magic for JS -> runtime XR submit packets. */
export const FXS1_MAGIC = 0x31535846;
export const FXS1_VERSION = 1;

export const XR_HAND_JOINT_COUNT = 26;
export const FXR1_HEADER_AND_BODY_BYTES = 348;
export const FXR1_HAND_JOINT_STRIDE_BYTES = 32; // pos[3] + quat[4] + radius (8 * f32)
export const FXR1_TOTAL_BYTES =
  FXR1_HEADER_AND_BODY_BYTES + 2 * XR_HAND_JOINT_COUNT * FXR1_HAND_JOINT_STRIDE_BYTES; // 2012 bytes

export const FXR1_FLAG_SHOULD_RENDER = 1 << 0;
export const FXR1_FLAG_VIEWS_VALID = 1 << 1;
export const FXR1_FLAG_LEFT_HAND_TRACKED = 1 << 2;
export const FXR1_FLAG_RIGHT_HAND_TRACKED = 1 << 3;
export const FXR1_FLAG_REF_SPACE_RESET = 1 << 4;

export const FXR1_CONTROLLER_ACTIVE = 1 << 0;
export const FXR1_CONTROLLER_GRIP_VALID = 1 << 1;
export const FXR1_CONTROLLER_AIM_VALID = 1 << 2;

export const FXS1_FLAG_SUBMIT_DEPTH = 1 << 0;
export const FXS1_FLAG_ALPHA_BLEND = 1 << 1;
export const FXS1_HEADER_BYTES = 24;
export const FXS1_UI_LAYER_STRIDE_BYTES = 48;

export type XrSessionState =
  | 'idle'
  | 'ready'
  | 'synchronized'
  | 'visible'
  | 'focused'
  | 'stopping'
  | 'loss-pending'
  | 'exiting';

const SESSION_STATES: readonly XrSessionState[] = [
  'idle',
  'ready',
  'synchronized',
  'visible',
  'focused',
  'stopping',
  'loss-pending',
  'exiting',
];

export function xrSessionStateToU32(state: XrSessionState): number {
  const idx = SESSION_STATES.indexOf(state);
  return idx >= 0 ? idx : 0;
}

export function xrSessionStateFromU32(code: number): XrSessionState {
  return SESSION_STATES[code] ?? 'idle';
}

export interface XrPoseMutable {
  readonly pos: Float32Array; // length 3: [x, y, z] in meters
  readonly quat: Float32Array; // length 4: [x, y, z, w]
}

export interface XrEyeViewMutable {
  readonly pose: XrPoseMutable;
  tanLeft: number;
  tanRight: number;
  tanUp: number;
  tanDown: number;
}

export interface XrControllerStateMutable {
  flags: number;
  readonly grip: XrPoseMutable;
  readonly aim: XrPoseMutable;
  trigger: number;
  squeeze: number;
  thumbstickX: number;
  thumbstickY: number;
  buttonsPressed: number;
  buttonsTouched: number;
  readonly linearVelocity: Float32Array; // length 3
}

/**
 * Reusable zero-allocation decoded view of one `FXR1` binary XR frame packet.
 * Pre-allocate once per session and pass into `decodeFxr1Frame(bytes, out)` every frame.
 */
export interface Fxr1FrameState {
  frameToken: bigint;
  predictedDisplayTimeNs: bigint;
  predictedDisplayPeriodNs: bigint;
  sessionState: XrSessionState;
  flags: number;
  shouldRender: boolean;
  viewsValid: boolean;
  leftHandTracked: boolean;
  rightHandTracked: boolean;
  referenceSpaceReset: boolean;
  viewCount: number;
  readonly head: XrPoseMutable;
  readonly views: readonly [XrEyeViewMutable, XrEyeViewMutable];
  readonly controllers: readonly [XrControllerStateMutable, XrControllerStateMutable];
  /** Packed 26 * 8 floats per hand: [px, py, pz, qx, qy, qz, qw, radius]. */
  readonly leftHandJoints: Float32Array;
  readonly rightHandJoints: Float32Array;
}

function createPose(): XrPoseMutable {
  const quat = new Float32Array(4);
  quat[3] = 1;
  return { pos: new Float32Array(3), quat };
}

function createEyeView(): XrEyeViewMutable {
  return {
    pose: createPose(),
    tanLeft: -1,
    tanRight: 1,
    tanUp: 1,
    tanDown: -1,
  };
}

function createControllerState(): XrControllerStateMutable {
  return {
    flags: 0,
    grip: createPose(),
    aim: createPose(),
    trigger: 0,
    squeeze: 0,
    thumbstickX: 0,
    thumbstickY: 0,
    buttonsPressed: 0,
    buttonsTouched: 0,
    linearVelocity: new Float32Array(3),
  };
}

export function createFxr1FrameState(): Fxr1FrameState {
  return {
    frameToken: 0n,
    predictedDisplayTimeNs: 0n,
    predictedDisplayPeriodNs: 11_111_111n,
    sessionState: 'idle',
    flags: 0,
    shouldRender: false,
    viewsValid: false,
    leftHandTracked: false,
    rightHandTracked: false,
    referenceSpaceReset: false,
    viewCount: 2,
    head: createPose(),
    views: [createEyeView(), createEyeView()],
    controllers: [createControllerState(), createControllerState()],
    leftHandJoints: new Float32Array(XR_HAND_JOINT_COUNT * 8),
    rightHandJoints: new Float32Array(XR_HAND_JOINT_COUNT * 8),
  };
}

function writePose(dv: DataView, offset: number, pose: XrPoseMutable): number {
  dv.setFloat32(offset, pose.pos[0] ?? 0, true);
  dv.setFloat32(offset + 4, pose.pos[1] ?? 0, true);
  dv.setFloat32(offset + 8, pose.pos[2] ?? 0, true);
  dv.setFloat32(offset + 12, pose.quat[0] ?? 0, true);
  dv.setFloat32(offset + 16, pose.quat[1] ?? 0, true);
  dv.setFloat32(offset + 20, pose.quat[2] ?? 0, true);
  dv.setFloat32(offset + 24, pose.quat[3] ?? 1, true);
  return offset + 28;
}

function readPose(dv: DataView, offset: number, out: XrPoseMutable): number {
  out.pos[0] = dv.getFloat32(offset, true);
  out.pos[1] = dv.getFloat32(offset + 4, true);
  out.pos[2] = dv.getFloat32(offset + 8, true);
  out.quat[0] = dv.getFloat32(offset + 12, true);
  out.quat[1] = dv.getFloat32(offset + 16, true);
  out.quat[2] = dv.getFloat32(offset + 20, true);
  out.quat[3] = dv.getFloat32(offset + 24, true);
  return offset + 28;
}

/** Encodes an `Fxr1FrameState` into a pre-allocated byte buffer (`length >= FXR1_TOTAL_BYTES`). */
export function encodeFxr1Frame(
  state: Fxr1FrameState,
  out: Uint8Array,
): Result<number, XrError<'xr-abi-version-mismatch'>> {
  if (out.byteLength < FXR1_TOTAL_BYTES) {
    return xrErr(
      'xr-abi-version-mismatch',
      `output buffer >= ${FXR1_TOTAL_BYTES} bytes`,
      'pre-allocate a reusable Uint8Array(FXR1_TOTAL_BYTES)',
      { actualBytes: out.byteLength, expectedBytes: FXR1_TOTAL_BYTES },
    );
  }
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let flags = 0;
  if (state.shouldRender) flags |= FXR1_FLAG_SHOULD_RENDER;
  if (state.viewsValid) flags |= FXR1_FLAG_VIEWS_VALID;
  if (state.leftHandTracked) flags |= FXR1_FLAG_LEFT_HAND_TRACKED;
  if (state.rightHandTracked) flags |= FXR1_FLAG_RIGHT_HAND_TRACKED;
  if (state.referenceSpaceReset) flags |= FXR1_FLAG_REF_SPACE_RESET;

  dv.setUint32(0, FXR1_MAGIC, true);
  dv.setUint16(4, FXR1_VERSION, true);
  dv.setUint16(6, flags, true);
  dv.setBigUint64(8, state.frameToken, true);
  dv.setBigInt64(16, state.predictedDisplayTimeNs, true);
  dv.setBigInt64(24, state.predictedDisplayPeriodNs, true);
  dv.setUint32(32, xrSessionStateToU32(state.sessionState), true);
  dv.setUint32(36, state.viewCount, true);

  let off = writePose(dv, 40, state.head); // -> 68
  for (const v of state.views) {
    off = writePose(dv, off, v.pose);
    dv.setFloat32(off, v.tanLeft, true);
    dv.setFloat32(off + 4, v.tanRight, true);
    dv.setFloat32(off + 8, v.tanUp, true);
    dv.setFloat32(off + 12, v.tanDown, true);
    off += 16;
  }
  // off == 156
  for (const c of state.controllers) {
    dv.setUint32(off, c.flags, true);
    off += 4;
    off = writePose(dv, off, c.grip);
    off = writePose(dv, off, c.aim);
    dv.setFloat32(off, c.trigger, true);
    dv.setFloat32(off + 4, c.squeeze, true);
    dv.setFloat32(off + 8, c.thumbstickX, true);
    dv.setFloat32(off + 12, c.thumbstickY, true);
    dv.setUint32(off + 16, c.buttonsPressed, true);
    dv.setUint32(off + 20, c.buttonsTouched, true);
    dv.setFloat32(off + 24, c.linearVelocity[0] ?? 0, true);
    dv.setFloat32(off + 28, c.linearVelocity[1] ?? 0, true);
    dv.setFloat32(off + 32, c.linearVelocity[2] ?? 0, true);
    off += 36;
  }
  // off == 348
  const joints: readonly Float32Array[] = [state.leftHandJoints, state.rightHandJoints];
  for (const hand of joints) {
    for (let j = 0; j < XR_HAND_JOINT_COUNT * 8; j++) {
      dv.setFloat32(off, hand[j] ?? 0, true);
      off += 4;
    }
  }
  return ok(off);
}

/** Decodes an `FXR1` binary packet into a pre-allocated `Fxr1FrameState` with zero heap allocation. */
export function decodeFxr1Frame(
  bytes: Uint8Array,
  out: Fxr1FrameState,
): Result<Fxr1FrameState, XrError<'xr-abi-version-mismatch'>> {
  if (bytes.byteLength < FXR1_HEADER_AND_BODY_BYTES) {
    return xrErr(
      'xr-abi-version-mismatch',
      `FXR1 packet >= ${FXR1_HEADER_AND_BODY_BYTES} bytes`,
      'verify native-runtime FXR1 encoder and FORGEAX_NATIVE_ABI_HASH match',
      { actualBytes: bytes.byteLength },
    );
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  const version = dv.getUint16(4, true);
  if (magic !== FXR1_MAGIC || version !== FXR1_VERSION) {
    return xrErr(
      'xr-abi-version-mismatch',
      `FXR1 magic=0x${FXR1_MAGIC.toString(16)} version=${FXR1_VERSION}`,
      'rebuild native-runtime and regenerate ABI bindings with pnpm --filter @forgeax/engine-native-runtime codegen',
      { actualMagic: magic, actualVersion: version },
    );
  }
  const flags = dv.getUint16(6, true);
  out.flags = flags;
  out.shouldRender = (flags & FXR1_FLAG_SHOULD_RENDER) !== 0;
  out.viewsValid = (flags & FXR1_FLAG_VIEWS_VALID) !== 0;
  out.leftHandTracked = (flags & FXR1_FLAG_LEFT_HAND_TRACKED) !== 0;
  out.rightHandTracked = (flags & FXR1_FLAG_RIGHT_HAND_TRACKED) !== 0;
  out.referenceSpaceReset = (flags & FXR1_FLAG_REF_SPACE_RESET) !== 0;
  out.frameToken = dv.getBigUint64(8, true);
  out.predictedDisplayTimeNs = dv.getBigInt64(16, true);
  out.predictedDisplayPeriodNs = dv.getBigInt64(24, true);
  out.sessionState = xrSessionStateFromU32(dv.getUint32(32, true));
  out.viewCount = dv.getUint32(36, true);

  let off = readPose(dv, 40, out.head);
  for (const v of out.views) {
    off = readPose(dv, off, v.pose);
    v.tanLeft = dv.getFloat32(off, true);
    v.tanRight = dv.getFloat32(off + 4, true);
    v.tanUp = dv.getFloat32(off + 8, true);
    v.tanDown = dv.getFloat32(off + 12, true);
    off += 16;
  }
  for (const c of out.controllers) {
    c.flags = dv.getUint32(off, true);
    off += 4;
    off = readPose(dv, off, c.grip);
    off = readPose(dv, off, c.aim);
    c.trigger = dv.getFloat32(off, true);
    c.squeeze = dv.getFloat32(off + 4, true);
    c.thumbstickX = dv.getFloat32(off + 8, true);
    c.thumbstickY = dv.getFloat32(off + 12, true);
    c.buttonsPressed = dv.getUint32(off + 16, true);
    c.buttonsTouched = dv.getUint32(off + 20, true);
    c.linearVelocity[0] = dv.getFloat32(off + 24, true);
    c.linearVelocity[1] = dv.getFloat32(off + 28, true);
    c.linearVelocity[2] = dv.getFloat32(off + 32, true);
    off += 36;
  }
  if (bytes.byteLength >= FXR1_TOTAL_BYTES) {
    const hands: readonly Float32Array[] = [out.leftHandJoints, out.rightHandJoints];
    for (const hand of hands) {
      for (let j = 0; j < XR_HAND_JOINT_COUNT * 8; j++) {
        hand[j] = dv.getFloat32(off, true);
        off += 4;
      }
    }
  }
  return ok(out);
}

export interface Fxs1UiQuadLayerDesc {
  readonly layerHandle: number;
  readonly pos: readonly [number, number, number];
  readonly quat: readonly [number, number, number, number];
  readonly widthMeters: number;
  readonly heightMeters: number;
  readonly opacity: number;
}

export interface Fxs1SubmitDesc {
  readonly frameToken: bigint;
  readonly submitDepth: boolean;
  readonly alphaBlend: boolean;
  readonly uiLayers: readonly Fxs1UiQuadLayerDesc[];
}

export function encodeFxs1Submit(
  desc: Fxs1SubmitDesc,
  out: Uint8Array,
): Result<number, XrError<'xr-abi-version-mismatch'>> {
  const required = FXS1_HEADER_BYTES + desc.uiLayers.length * FXS1_UI_LAYER_STRIDE_BYTES;
  if (out.byteLength < required) {
    return xrErr(
      'xr-abi-version-mismatch',
      `FXS1 output buffer >= ${required} bytes`,
      'grow the pre-allocated FXS1 submit scratch buffer for active XR UI layers',
      { actualBytes: out.byteLength, expectedBytes: required },
    );
  }
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let flags = 0;
  if (desc.submitDepth) flags |= FXS1_FLAG_SUBMIT_DEPTH;
  if (desc.alphaBlend) flags |= FXS1_FLAG_ALPHA_BLEND;
  dv.setUint32(0, FXS1_MAGIC, true);
  dv.setUint16(4, FXS1_VERSION, true);
  dv.setUint16(6, flags, true);
  dv.setBigUint64(8, desc.frameToken, true);
  dv.setUint32(16, desc.uiLayers.length, true);
  dv.setUint32(20, 0, true);

  let off = FXS1_HEADER_BYTES;
  for (const layer of desc.uiLayers) {
    dv.setUint32(off, layer.layerHandle, true);
    dv.setFloat32(off + 4, layer.pos[0], true);
    dv.setFloat32(off + 8, layer.pos[1], true);
    dv.setFloat32(off + 12, layer.pos[2], true);
    dv.setFloat32(off + 16, layer.quat[0], true);
    dv.setFloat32(off + 20, layer.quat[1], true);
    dv.setFloat32(off + 24, layer.quat[2], true);
    dv.setFloat32(off + 28, layer.quat[3], true);
    dv.setFloat32(off + 32, layer.widthMeters, true);
    dv.setFloat32(off + 36, layer.heightMeters, true);
    dv.setFloat32(off + 40, layer.opacity, true);
    dv.setUint32(off + 44, 0, true);
    off += FXS1_UI_LAYER_STRIDE_BYTES;
  }
  return ok(off);
}
