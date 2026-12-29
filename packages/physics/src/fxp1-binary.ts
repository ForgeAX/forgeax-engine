// Zero-allocation FXP1 / FXPR / FXPQ / FXQR binary wire encoders & decoders.
// Little-endian, 4-byte aligned records matching fxp1-native-physics-contract.md.

import { PhysicsError } from '@forgeax/engine-types';
import { readF32Le, readU16Le, readU32Le } from './fxp1/little-endian.js';
import type { Fxp1StepCounters } from './fxp1-host.js';

export const FXP1_MAGIC = 0x31505846; // "FXP1" LE
export const FXP1_VERSION = 1;
export const FXPR_MAGIC = 0x52505846; // "FXPR" LE
export const FXPR_VERSION = 1;
export const FXPQ_MAGIC = 0x51505846; // "FXPQ" LE
export const FXPQ_VERSION = 1;
export const FXQR_MAGIC = 0x52515846; // "FXQR" LE
export const FXQR_VERSION = 1;
export const FXTS_MAGIC = 0x53545846; // "FXTS" LE (TS + Rust combined snapshot container)

export const FXP1_HEADER_BYTES = 16;
export const FXPR_HEADER_BYTES = 32;
export const FXPQ_HEADER_BYTES = 16;
export const FXQR_HEADER_BYTES = 16;

export const FXP1_FLAG = {
  EMIT_COUNTERS: 1 << 0,
  EMIT_SOFT_VERTICES: 1 << 1,
  EMIT_ACTIVE_VELOCITIES: 1 << 2,
  EMIT_CONTACT_EVENTS: 1 << 3,
  EMIT_SLEEP_TRANSITIONS: 1 << 4,
  EMIT_MANIFOLDS: 1 << 5,
  EMIT_ALL_POSES: 1 << 6,
  EMIT_SOFT_VELOCITIES: 1 << 7,
} as const;

export const FXPR_EVENT_KIND = {
  COLLISION_STARTED: 1,
  COLLISION_STOPPED: 2,
  SENSOR_ENTERED: 3,
  SENSOR_EXITED: 4,
  CONTACT_FORCE: 5,
  SOFT_BODY_TEAR: 6,
} as const;

export const FXP1_OP = {
  SET_WORLD_CONFIG: 1,
  UPSERT_RIGID_BODY: 2,
  REMOVE_RIGID_BODY: 3,
  SET_BODY_POSE_VEL_BATCH: 4,
  APPLY_FORCES_IMPULSES_BATCH: 5,
  UPSERT_SHARED_GEOMETRY: 6,
  UPDATE_VOXEL_REGION_DELTA: 7,
  RELEASE_SHARED_GEOMETRY: 8,
  UPSERT_COLLIDER: 9,
  REMOVE_COLLIDER: 10,
  UPSERT_JOINT: 11,
  UPDATE_JOINT_DRIVE: 12,
  REMOVE_JOINT: 13,
  UPSERT_DEFORMABLE: 14,
  UPDATE_DEFORMABLE_PARAMS: 15,
  REMOVE_DEFORMABLE: 16,
  UPSERT_KCC: 17,
  REMOVE_KCC: 18,
  STEP: 19,
  SET_HOOK_OVERRIDES: 20,
} as const;

export const FXPQ_OP = {
  RAYCAST: 1,
  RAYCAST_ALL: 2,
  CAST_SHAPE: 3,
  OVERLAP_SHAPE: 4,
  CLOSEST_POINT: 5,
  POINT_PROJECTION: 6,
  SWEEP_SPHERE_ALL: 7,
  CONTACT_NEIGHBORS_BATCH: 8,
  CURRENT_CONTACTS: 9,
  KCC_MOVE_AND_SLIDE: 10,
  DEBUG_LINES: 11,
  READ_BODY_STATE: 12,
  STATIC_PARTICIPATION: 13,
  BODY_CONTACT_PAIRS: 14,
  CONTACT_PAIR_MANIFOLDS: 15,
  INTERSECTION_PAIR: 16,
  READ_BODY_EXTENDED: 17,
  SOFT_BODY_OP: 18,
  SHAPE_QUERY: 19,
} as const;

export const FXPR_SECTION = {
  POSES: 1 << 0,
  VELOCITIES: 1 << 1,
  SLEEP_TRANSITIONS: 1 << 2,
  EVENTS: 1 << 3,
  SOFT_VERTICES: 1 << 4,
  COUNTERS: 1 << 5,
  MANIFOLDS: 1 << 6,
  SOFT_VELOCITIES: 1 << 7,
} as const;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function align4(n: number): number {
  return (n + 3) & ~3;
}

export function encodeUtf8(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/**
 * Reusable zero-allocation binary encoder for both FXP1 command streams and FXPQ query streams.
 * Both share an identical 16-byte header + 8-byte (u16 op, u16 flags, u32 payloadByteLen) 4B-aligned record framing.
 */
export class Fxp1StreamEncoder {
  private readonly magic: number;
  private readonly version: number;
  private buf: ArrayBuffer;
  private u8: Uint8Array;
  private view: DataView;
  private pos = FXP1_HEADER_BYTES;
  private count = 0;
  private streamFlags = 0;

  constructor(magic = FXP1_MAGIC, version = FXP1_VERSION, initialCapacity = 8192) {
    this.magic = magic >>> 0;
    this.version = version & 0xffff;
    const cap = Math.max(align4(initialCapacity), 256);
    this.buf = new ArrayBuffer(cap);
    this.u8 = new Uint8Array(this.buf);
    this.view = new DataView(this.buf);
    this.reset(0);
  }

  get recordCount(): number {
    return this.count;
  }

  get byteLength(): number {
    return this.pos;
  }

  get currentOffset(): number {
    return this.pos;
  }

  reset(flags = 0): void {
    this.pos = FXP1_HEADER_BYTES;
    this.count = 0;
    this.streamFlags = flags & 0xffff;
  }

  addStreamFlags(flags: number): void {
    this.streamFlags = (this.streamFlags | flags) & 0xffff;
  }

  ensure(extraBytes: number): void {
    const needed = this.pos + extraBytes;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap);
    const nextU8 = new Uint8Array(nextBuf);
    nextU8.set(this.u8.subarray(0, this.pos));
    this.buf = nextBuf;
    this.u8 = nextU8;
    this.view = new DataView(nextBuf);
  }

  beginRecord(opcode: number, recordFlags = 0): number {
    this.ensure(8);
    const hdrOffset = this.pos;
    this.view.setUint16(hdrOffset, opcode & 0xffff, true);
    this.view.setUint16(hdrOffset + 2, recordFlags & 0xffff, true);
    this.view.setUint32(hdrOffset + 4, 0, true);
    this.pos = hdrOffset + 8;
    this.count += 1;
    return hdrOffset;
  }

  endRecord(hdrOffset: number): void {
    const payloadStart = hdrOffset + 8;
    const payloadByteLen = this.pos - payloadStart;
    this.view.setUint32(hdrOffset + 4, payloadByteLen >>> 0, true);
    const paddedEnd = align4(this.pos);
    const padBytes = paddedEnd - this.pos;
    if (padBytes > 0) {
      this.ensure(padBytes);
      for (let i = 0; i < padBytes; i++) this.u8[this.pos + i] = 0;
      this.pos = paddedEnd;
    }
  }

  patchU32(offset: number, value: number): void {
    this.view.setUint32(offset, value >>> 0, true);
  }

  putU8(v: number): void {
    this.ensure(1);
    this.u8[this.pos] = v & 0xff;
    this.pos += 1;
  }

  putI8(v: number): void {
    this.ensure(1);
    this.view.setInt8(this.pos, v | 0);
    this.pos += 1;
  }

  putU16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  putU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  putI32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  putF32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  putF64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  putF32x2(x: number, y: number): void {
    this.ensure(8);
    this.view.setFloat32(this.pos, x, true);
    this.view.setFloat32(this.pos + 4, y, true);
    this.pos += 8;
  }

  putF32x3(x: number, y: number, z: number): void {
    this.ensure(12);
    this.view.setFloat32(this.pos, x, true);
    this.view.setFloat32(this.pos + 4, y, true);
    this.view.setFloat32(this.pos + 8, z, true);
    this.pos += 12;
  }

  putF32x4(x: number, y: number, z: number, w: number): void {
    this.ensure(16);
    this.view.setFloat32(this.pos, x, true);
    this.view.setFloat32(this.pos + 4, y, true);
    this.view.setFloat32(this.pos + 8, z, true);
    this.view.setFloat32(this.pos + 12, w, true);
    this.pos += 16;
  }

  putRawBytes(bytes: Uint8Array): void {
    const len = bytes.byteLength;
    if (len === 0) return;
    this.ensure(len);
    this.u8.set(bytes, this.pos);
    this.pos += len;
  }

  putRawUtf8(str: string): void {
    const maxBytes = str.length * 3;
    if (maxBytes === 0) return;
    this.ensure(maxBytes);
    const written = textEncoder.encodeInto(str, this.u8.subarray(this.pos)).written;
    this.pos += written;
  }

  putRawF32Elements(arr: ArrayLike<number>, count = arr.length): void {
    if (count <= 0) return;
    this.ensure(count * 4);
    if (arr instanceof Float32Array && count <= arr.length) {
      this.u8.set(new Uint8Array(arr.buffer, arr.byteOffset, count * 4), this.pos);
      this.pos += count * 4;
      return;
    }
    for (let i = 0; i < count; i++) {
      this.view.setFloat32(this.pos, arr[i] as number, true);
      this.pos += 4;
    }
  }

  putRawU32Elements(arr: ArrayLike<number>, count = arr.length): void {
    if (count <= 0) return;
    this.ensure(count * 4);
    if (arr instanceof Uint32Array && count <= arr.length) {
      this.u8.set(new Uint8Array(arr.buffer, arr.byteOffset, count * 4), this.pos);
      this.pos += count * 4;
      return;
    }
    for (let i = 0; i < count; i++) {
      this.view.setUint32(this.pos, (arr[i] as number) >>> 0, true);
      this.pos += 4;
    }
  }

  putRawI32Elements(arr: ArrayLike<number>, count = arr.length): void {
    if (count <= 0) return;
    this.ensure(count * 4);
    if (arr instanceof Int32Array && count <= arr.length) {
      this.u8.set(new Uint8Array(arr.buffer, arr.byteOffset, count * 4), this.pos);
      this.pos += count * 4;
      return;
    }
    for (let i = 0; i < count; i++) {
      this.view.setInt32(this.pos, (arr[i] as number) | 0, true);
      this.pos += 4;
    }
  }

  finish(): Uint8Array {
    this.view.setUint32(0, this.magic, true);
    this.view.setUint16(4, this.version, true);
    this.view.setUint16(6, this.streamFlags, true);
    this.view.setUint32(8, this.count >>> 0, true);
    this.view.setUint32(12, 0, true);
    return this.u8.subarray(0, this.pos);
  }
}

const EMPTY_FXPR_BUF = new ArrayBuffer(0);
const EMPTY_FXPR_VIEW = new DataView(EMPTY_FXPR_BUF);
const EMPTY_FXPR_U32 = new Uint32Array(EMPTY_FXPR_BUF);
const EMPTY_FXPR_F32 = new Float32Array(EMPTY_FXPR_BUF);
const EMPTY_FXPR_BYTES = new Uint8Array(EMPTY_FXPR_BUF);
const FXPR_SMALL_SCRATCH_CAP = 256;

export class FxprResponseReader {
  private alignedScratch = new ArrayBuffer(FXPR_SMALL_SCRATCH_CAP);
  private alignedU8 = new Uint8Array(this.alignedScratch);
  private alignedU32 = new Uint32Array(this.alignedScratch);
  private alignedF32 = new Float32Array(this.alignedScratch);
  private packetByteLength = 0;
  view: DataView = EMPTY_FXPR_VIEW;
  u32: Uint32Array = EMPTY_FXPR_U32;
  f32: Float32Array = EMPTY_FXPR_F32;
  bytes: Uint8Array = EMPTY_FXPR_BYTES;
  hasU32View = false;
  hasF32View = false;

  activePoseCount = 0;
  eventCount = 0;
  softBodyBlockCount = 0;
  sleepTransitionCount = 0;
  sectionMask = 0;
  awakeDynamicBodyCount = 0;

  posesWordOffset = 0;
  velocitiesWordOffset = 0;
  sleepTransitionsWordOffset = 0;
  eventsWordOffset = 0;
  softVerticesByteOffset = 0;
  countersWordOffset = 0;
  manifoldsByteOffset = 0;

  /** @internal Clear packet view/buffer references so prior large responses cannot remain retained. */
  _clearPacket(): void {
    this.view = EMPTY_FXPR_VIEW;
    this.u32 = EMPTY_FXPR_U32;
    this.f32 = EMPTY_FXPR_F32;
    this.bytes = EMPTY_FXPR_BYTES;
    this.packetByteLength = 0;
    this.hasU32View = false;
    this.hasF32View = false;
    this.activePoseCount = 0;
    this.eventCount = 0;
    this.softBodyBlockCount = 0;
    this.sleepTransitionCount = 0;
    this.sectionMask = 0;
    this.awakeDynamicBodyCount = 0;
    this.posesWordOffset = 0;
    this.velocitiesWordOffset = 0;
    this.sleepTransitionsWordOffset = 0;
    this.eventsWordOffset = 0;
    this.softVerticesByteOffset = 0;
    this.countersWordOffset = 0;
    this.manifoldsByteOffset = 0;
  }

  private validateHeader(raw: Uint8Array): void {
    if (raw.byteLength < FXPR_HEADER_BYTES) {
      this._clearPacket();
      throw PhysicsError.fromDetail(
        'valid 32-byte FXPR response header from physics_exec_batch_fxp1',
        { code: 'wasm-load-failed', reason: `FXPR truncated (${raw.byteLength} bytes)` },
      );
    }
    const magic = readU32Le(raw, 0);
    if (magic !== FXPR_MAGIC) {
      this._clearPacket();
      throw PhysicsError.fromDetail('FXPR response magic 0x52505846', {
        code: 'wasm-load-failed',
        reason: `Unexpected FXPR magic 0x${magic.toString(16)}`,
      });
    }
    const errorCode = readU16Le(raw, 6);
    if (errorCode === 0) return;
    const jsonText = textDecoder.decode(raw.subarray(FXPR_HEADER_BYTES));
    let parsed: { code?: string; message?: string; detail?: unknown } = {};
    try {
      parsed = JSON.parse(jsonText) as typeof parsed;
    } catch {
      parsed = { message: jsonText };
    }
    this._clearPacket();
    throw PhysicsError.fromDetail(parsed.message ?? `Native physics FXP1 error (${errorCode})`, {
      code: 'invalid-body-config',
      field: typeof parsed.detail === 'string' ? parsed.detail : 'fxp1',
      value: parsed.code ?? errorCode,
    });
  }

  private rejectPacket(reason: string): never {
    this._clearPacket();
    throw new RangeError(reason);
  }

  private validateSectionMask(
    activePoseCount: number,
    eventCount: number,
    softBodyBlockCount: number,
    sleepTransitionCount: number,
    sectionMask: number,
  ): void {
    const hasPoses = (sectionMask & FXPR_SECTION.POSES) !== 0;
    const hasSoft = (sectionMask & FXPR_SECTION.SOFT_VERTICES) !== 0;
    if (activePoseCount > 0 && !hasPoses) {
      this.rejectPacket('FXPR activePoseCount requires FXPR_SECTION.POSES');
    }
    if ((sectionMask & FXPR_SECTION.VELOCITIES) !== 0 && !hasPoses) {
      this.rejectPacket('FXPR_SECTION.VELOCITIES requires FXPR_SECTION.POSES');
    }
    if (sleepTransitionCount > 0 && (sectionMask & FXPR_SECTION.SLEEP_TRANSITIONS) === 0) {
      this.rejectPacket('FXPR sleepTransitionCount requires FXPR_SECTION.SLEEP_TRANSITIONS');
    }
    if (eventCount > 0 && (sectionMask & FXPR_SECTION.EVENTS) === 0) {
      this.rejectPacket('FXPR eventCount requires FXPR_SECTION.EVENTS');
    }
    if (softBodyBlockCount > 0 && !hasSoft) {
      this.rejectPacket('FXPR softBodyBlockCount requires FXPR_SECTION.SOFT_VERTICES');
    }
    if ((sectionMask & FXPR_SECTION.SOFT_VELOCITIES) !== 0 && !hasSoft) {
      this.rejectPacket('FXPR_SECTION.SOFT_VELOCITIES requires FXPR_SECTION.SOFT_VERTICES');
    }
  }

  private measureSoftVerticesEnd(
    raw: Uint8Array,
    startBytes: number,
    softBodyBlockCount: number,
    hasSoftVel: boolean,
  ): number {
    const len = raw.byteLength;
    const perVertBytes = hasSoftVel ? 24 : 12;
    let cursorBytes = startBytes;
    for (let b = 0; b < softBodyBlockCount; b++) {
      if (len - cursorBytes < 8) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (SOFT_VERTICES header)');
      }
      const vCount = readU32Le(raw, cursorBytes + 4);
      cursorBytes += 8;
      const blockBytes = vCount * perVertBytes;
      if (blockBytes > len - cursorBytes) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (SOFT_VERTICES)');
      }
      cursorBytes += blockBytes;
    }
    return cursorBytes;
  }

  private validateAndComputeLayout(
    raw: Uint8Array,
    activePoseCount: number,
    eventCount: number,
    softBodyBlockCount: number,
    sleepTransitionCount: number,
    sectionMask: number,
    enforceCountersBounds: boolean,
  ): void {
    this.validateSectionMask(
      activePoseCount,
      eventCount,
      softBodyBlockCount,
      sleepTransitionCount,
      sectionMask,
    );
    const len = raw.byteLength;
    let cursorBytes = FXPR_HEADER_BYTES;
    const posesWordOffset = cursorBytes >>> 2;
    if ((sectionMask & FXPR_SECTION.POSES) !== 0) {
      const posesBytes = activePoseCount * 32;
      if (posesBytes > len - cursorBytes) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (POSES)');
      }
      cursorBytes += posesBytes;
    }
    const velocitiesWordOffset = cursorBytes >>> 2;
    if ((sectionMask & FXPR_SECTION.VELOCITIES) !== 0) {
      const velBytes = activePoseCount * 24;
      if (velBytes > len - cursorBytes) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (VELOCITIES)');
      }
      cursorBytes += velBytes;
    }
    const sleepTransitionsWordOffset = cursorBytes >>> 2;
    if ((sectionMask & FXPR_SECTION.SLEEP_TRANSITIONS) !== 0) {
      const sleepBytes = sleepTransitionCount * 8;
      if (sleepBytes > len - cursorBytes) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (SLEEP_TRANSITIONS)');
      }
      cursorBytes += sleepBytes;
    }
    const eventsWordOffset = cursorBytes >>> 2;
    if ((sectionMask & FXPR_SECTION.EVENTS) !== 0) {
      const eventBytes = eventCount * 32;
      if (eventBytes > len - cursorBytes) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (EVENTS)');
      }
      cursorBytes += eventBytes;
    }
    const softVerticesByteOffset = cursorBytes;
    if ((sectionMask & FXPR_SECTION.SOFT_VERTICES) !== 0) {
      cursorBytes = this.measureSoftVerticesEnd(
        raw,
        cursorBytes,
        softBodyBlockCount,
        (sectionMask & FXPR_SECTION.SOFT_VELOCITIES) !== 0,
      );
    }
    const countersWordOffset = cursorBytes >>> 2;
    if ((sectionMask & FXPR_SECTION.COUNTERS) !== 0) {
      if (enforceCountersBounds && len - cursorBytes < 32) {
        this.rejectPacket('Offset is outside the bounds of the FXPR buffer (COUNTERS)');
      }
      cursorBytes += 32;
    }

    this.activePoseCount = activePoseCount;
    this.eventCount = eventCount;
    this.softBodyBlockCount = softBodyBlockCount;
    this.sleepTransitionCount = sleepTransitionCount;
    this.sectionMask = sectionMask;
    this.posesWordOffset = posesWordOffset;
    this.velocitiesWordOffset = velocitiesWordOffset;
    this.sleepTransitionsWordOffset = sleepTransitionsWordOffset;
    this.eventsWordOffset = eventsWordOffset;
    this.softVerticesByteOffset = softVerticesByteOffset;
    this.countersWordOffset = countersWordOffset;
    this.manifoldsByteOffset = cursorBytes;
  }

  private readEmptyAck(raw: Uint8Array, allocateViews: boolean): void {
    this.packetByteLength = raw.byteLength;
    this.u32 = EMPTY_FXPR_U32;
    this.hasU32View = false;
    if ((this.sectionMask & FXPR_SECTION.COUNTERS) !== 0) {
      if (allocateViews) {
        this.view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        this.bytes = raw;
        this.f32 = EMPTY_FXPR_F32;
        this.hasF32View = false;
      } else if (raw.byteLength <= FXPR_SMALL_SCRATCH_CAP) {
        this.alignedU8.set(raw);
        this.view = EMPTY_FXPR_VIEW;
        this.bytes = this.alignedU8;
        this.f32 = this.alignedF32;
        this.hasF32View = true;
      } else {
        this.view = EMPTY_FXPR_VIEW;
        this.bytes = raw;
        this.f32 = EMPTY_FXPR_F32;
        this.hasF32View = false;
      }
    } else {
      this.view = EMPTY_FXPR_VIEW;
      this.f32 = EMPTY_FXPR_F32;
      this.bytes = allocateViews ? raw : EMPTY_FXPR_BYTES;
      this.hasF32View = false;
    }
  }

  private prepareAlignedViews(raw: Uint8Array): void {
    let backingBuf: ArrayBufferLike;
    let byteOffset: number;
    const wordAlignedLen = raw.byteLength & ~3;
    if ((raw.byteOffset & 3) === 0) {
      backingBuf = raw.buffer;
      byteOffset = raw.byteOffset;
      this.bytes = raw;
    } else {
      const needed = align4(raw.byteLength);
      if (this.alignedScratch.byteLength < needed) {
        let cap = this.alignedScratch.byteLength * 2;
        while (cap < needed) cap *= 2;
        this.alignedScratch = new ArrayBuffer(cap);
        this.alignedU8 = new Uint8Array(this.alignedScratch);
        this.alignedU32 = new Uint32Array(this.alignedScratch);
        this.alignedF32 = new Float32Array(this.alignedScratch);
      }
      this.alignedU8.set(raw);
      backingBuf = this.alignedScratch;
      byteOffset = 0;
      this.bytes = this.alignedU8.subarray(0, raw.byteLength);
    }
    this.packetByteLength = raw.byteLength;
    this.view = new DataView(backingBuf, byteOffset, raw.byteLength);
    const wordCount = wordAlignedLen >>> 2;
    this.u32 = new Uint32Array(backingBuf, byteOffset, wordCount);
    this.f32 = new Float32Array(backingBuf, byteOffset, wordCount);
    this.hasU32View = true;
    this.hasF32View = true;
  }

  read(raw: Uint8Array): void {
    this.validateHeader(raw);
    const activePoseCount = readU32Le(raw, 8);
    const eventCount = readU32Le(raw, 12);
    const softBodyBlockCount = readU32Le(raw, 16);
    const sleepTransitionCount = readU32Le(raw, 20);
    const sectionMask = readU32Le(raw, 24);
    const awakeDynamicBodyCount = readU32Le(raw, 28);

    // Avoid allocating DataView/Uint32Array/Float32Array wrappers on empty or counters-only acks.
    const needsTypedArrays =
      activePoseCount > 0 || eventCount > 0 || softBodyBlockCount > 0 || sleepTransitionCount > 0;
    this.validateAndComputeLayout(
      raw,
      activePoseCount,
      eventCount,
      softBodyBlockCount,
      sleepTransitionCount,
      sectionMask,
      needsTypedArrays,
    );
    this.awakeDynamicBodyCount = awakeDynamicBodyCount;
    if (!needsTypedArrays) {
      this.readEmptyAck(raw, true);
      return;
    }
    this.prepareAlignedViews(raw);
  }

  /** @internal Read FXPR avoiding DataView/Uint32Array allocations on the hot step path; reuses the reader's alignedScratch when <= 256 bytes, or creates only a single Float32Array view when aligned and larger. Validates section masks and bounds before mutating reader state or scratch, and clears stale fields on every path. */
  _readInternal(raw: Uint8Array, requireTypedViews = false): void {
    this.validateHeader(raw);
    const activePoseCount = readU32Le(raw, 8);
    const eventCount = readU32Le(raw, 12);
    const softBodyBlockCount = readU32Le(raw, 16);
    const sleepTransitionCount = readU32Le(raw, 20);
    const sectionMask = readU32Le(raw, 24);
    const awakeDynamicBodyCount = readU32Le(raw, 28);

    this.validateAndComputeLayout(
      raw,
      activePoseCount,
      eventCount,
      softBodyBlockCount,
      sleepTransitionCount,
      sectionMask,
      true,
    );
    this.awakeDynamicBodyCount = awakeDynamicBodyCount;

    const anyPayload =
      activePoseCount > 0 || eventCount > 0 || softBodyBlockCount > 0 || sleepTransitionCount > 0;
    if (!anyPayload) {
      this.readEmptyAck(raw, false);
      return;
    }
    const hasSoftVertices = (sectionMask & FXPR_SECTION.SOFT_VERTICES) !== 0;
    if (requireTypedViews || hasSoftVertices) {
      this.prepareAlignedViews(raw);
      return;
    }
    if (raw.byteLength <= FXPR_SMALL_SCRATCH_CAP) {
      this.alignedU8.set(raw);
      this.packetByteLength = raw.byteLength;
      this.view = EMPTY_FXPR_VIEW;
      this.bytes = this.alignedU8;
      this.u32 = this.alignedU32;
      this.f32 = this.alignedF32;
      this.hasU32View = true;
      this.hasF32View = true;
      return;
    }
    if ((raw.byteOffset & 3) === 0) {
      this.packetByteLength = raw.byteLength;
      this.view = EMPTY_FXPR_VIEW;
      this.u32 = EMPTY_FXPR_U32;
      this.bytes = raw;
      this.f32 = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >>> 2);
      this.hasU32View = false;
      this.hasF32View = true;
      return;
    }
    this.prepareAlignedViews(raw);
  }

  readCountersInto(out: Fxp1StepCounters): boolean {
    if ((this.sectionMask & FXPR_SECTION.COUNTERS) === 0) return false;
    const baseBytes = this.countersWordOffset << 2;
    if (baseBytes + 32 > this.packetByteLength) {
      throw new RangeError('Offset is outside the bounds of the FXPR buffer');
    }
    if (this.hasF32View && !this.hasU32View) {
      const f = this.f32;
      const w = this.countersWordOffset;
      out.stepTotalMs = f[w] as number;
      out.broadPhaseMs = f[w + 1] as number;
      out.narrowPhaseMs = f[w + 2] as number;
      out.islandMs = f[w + 3] as number;
      out.solverMs = f[w + 4] as number;
      out.ccdMs = f[w + 5] as number;
      out.userSyncMs = f[w + 6] as number;
      out.usedParallel = (f[w + 7] as number) >= 0.5;
      return true;
    }
    if (!this.hasF32View) {
      const b = this.bytes;
      out.stepTotalMs = readF32Le(b, baseBytes);
      out.broadPhaseMs = readF32Le(b, baseBytes + 4);
      out.narrowPhaseMs = readF32Le(b, baseBytes + 8);
      out.islandMs = readF32Le(b, baseBytes + 12);
      out.solverMs = readF32Le(b, baseBytes + 16);
      out.ccdMs = readF32Le(b, baseBytes + 20);
      out.userSyncMs = readF32Le(b, baseBytes + 24);
      out.usedParallel = readF32Le(b, baseBytes + 28) >= 0.5;
      return true;
    }
    const v = this.view;
    if (v === EMPTY_FXPR_VIEW) {
      const f = this.f32;
      const w = this.countersWordOffset;
      out.stepTotalMs = f[w] as number;
      out.broadPhaseMs = f[w + 1] as number;
      out.narrowPhaseMs = f[w + 2] as number;
      out.islandMs = f[w + 3] as number;
      out.solverMs = f[w + 4] as number;
      out.ccdMs = f[w + 5] as number;
      out.userSyncMs = f[w + 6] as number;
      out.usedParallel = (f[w + 7] as number) >= 0.5;
      return true;
    }
    out.stepTotalMs = v.getFloat32(baseBytes, true);
    out.broadPhaseMs = v.getFloat32(baseBytes + 4, true);
    out.narrowPhaseMs = v.getFloat32(baseBytes + 8, true);
    out.islandMs = v.getFloat32(baseBytes + 12, true);
    out.solverMs = v.getFloat32(baseBytes + 16, true);
    out.ccdMs = v.getFloat32(baseBytes + 20, true);
    out.userSyncMs = v.getFloat32(baseBytes + 24, true);
    out.usedParallel = v.getFloat32(baseBytes + 28, true) >= 0.5;
    return true;
  }
}

export class FxqrResponseReader {
  view!: DataView;
  bytes!: Uint8Array;
  resultCount = 0;
  totalBytes = 0;

  read(raw: Uint8Array): void {
    if (raw.byteLength < FXQR_HEADER_BYTES) {
      throw PhysicsError.fromDetail('valid 16-byte FXQR response header from physics_query_fxp1', {
        code: 'wasm-load-failed',
        reason: `FXQR truncated (${raw.byteLength} bytes)`,
      });
    }
    this.bytes = raw;
    this.view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const magic = this.view.getUint32(0, true);
    if (magic !== FXQR_MAGIC) {
      throw PhysicsError.fromDetail('FXQR response magic 0x52515846', {
        code: 'wasm-load-failed',
        reason: `Unexpected FXQR magic 0x${magic.toString(16)}`,
      });
    }
    const errorCode = this.view.getUint16(6, true);
    if (errorCode !== 0) {
      const jsonText = textDecoder.decode(raw.subarray(FXQR_HEADER_BYTES));
      throw PhysicsError.fromDetail(jsonText || `Native physics FXPQ error (${errorCode})`, {
        code: 'invalid-body-config',
        field: 'fxpq',
        value: errorCode,
      });
    }
    this.resultCount = this.view.getUint32(8, true);
    this.totalBytes = this.view.getUint32(12, true);
  }
}
