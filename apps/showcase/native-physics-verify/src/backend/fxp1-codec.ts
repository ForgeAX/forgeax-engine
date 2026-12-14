import type { Fxp1WorldConfig, PhysicsCapabilitiesProbe } from '../types.ts';

export const FXP1_CMD_MAGIC = 0x31505846; // "FXP1"
export const FXP1_RESP_MAGIC = 0x52505846; // "FXPR"
export const FXP1_QUERY_MAGIC = 0x51505846; // "FXPQ"
export const FXP1_QUERY_RESP_MAGIC = 0x52515846; // "FXQR"
export const FXP1_VERSION = 1;

export const Fxp1CmdFlags = {
  emitCounters: 1 << 0,
  emitSoftVertices: 1 << 1,
  emitActiveVelocities: 1 << 2,
  emitContactEvents: 1 << 3,
  emitSleepTransitions: 1 << 4,
} as const;

export const Fxp1Opcode = {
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
} as const;

export const Fxp1QueryOpcode = {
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
} as const;

export const Fxp1SectionBit = {
  poses: 1 << 0,
  velocities: 1 << 1,
  sleepTransitions: 1 << 2,
  events: 1 << 3,
  softVertices: 1 << 4,
  counters: 1 << 5,
  manifolds: 1 << 6,
} as const;

export interface Fxp1StepCounters {
  readonly stepTotalMs: number;
  readonly broadPhaseMs: number;
  readonly narrowPhaseMs: number;
  readonly islandMs: number;
  readonly solverMs: number;
  readonly ccdMs: number;
  readonly userSyncMs: number;
  readonly usedParallelFlag: boolean;
}

export interface Fxp1DecodedExecResponse {
  readonly errorCode: number;
  readonly errorJson?: string;
  readonly activePoseCount: number;
  readonly eventCount: number;
  readonly softBodyBlockCount: number;
  readonly sleepTransitionCount: number;
  readonly sectionMask: number;
  readonly awakeDynamicBodyCount: number;
  readonly posesF32: Float32Array;
  readonly poseEntityKeys: Uint32Array;
  readonly counters?: Fxp1StepCounters;
}

function align4(byteLength: number): number {
  return (byteLength + 3) & ~3;
}

export class Fxp1CommandEncoder {
  private buf = new Uint8Array(4096);
  private dv = new DataView(this.buf.buffer);
  private offset = 16;
  private cmdCount = 0;

  reset(): void {
    this.offset = 16;
    this.cmdCount = 0;
  }

  private ensure(extraBytes: number): void {
    const needed = this.offset + extraBytes;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.offset));
    this.buf = next;
    this.dv = new DataView(this.buf.buffer);
  }

  pushRecord(opcode: number, payload: Uint8Array, recordFlags = 0): void {
    const padded = align4(payload.byteLength);
    this.ensure(8 + padded);
    this.dv.setUint16(this.offset, opcode, true);
    this.dv.setUint16(this.offset + 2, recordFlags, true);
    this.dv.setUint32(this.offset + 4, payload.byteLength, true);
    this.buf.set(payload, this.offset + 8);
    for (let i = payload.byteLength; i < padded; i++) {
      this.buf[this.offset + 8 + i] = 0;
    }
    this.offset += 8 + padded;
    this.cmdCount += 1;
  }

  pushStep(dtSeconds: number): void {
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setFloat32(0, dtSeconds, true);
    this.pushRecord(Fxp1Opcode.STEP, payload, 0);
  }

  finish(flags: number): Uint8Array {
    this.dv.setUint32(0, FXP1_CMD_MAGIC, true);
    this.dv.setUint16(4, FXP1_VERSION, true);
    this.dv.setUint16(6, flags, true);
    this.dv.setUint32(8, this.cmdCount, true);
    this.dv.setUint32(12, 0, true);
    return this.buf.slice(0, this.offset);
  }
}

export class Fxp1QueryEncoder {
  private buf = new Uint8Array(2048);
  private dv = new DataView(this.buf.buffer);
  private offset = 16;
  private queryCount = 0;

  reset(): void {
    this.offset = 16;
    this.queryCount = 0;
  }

  private ensure(extraBytes: number): void {
    const needed = this.offset + extraBytes;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.offset));
    this.buf = next;
    this.dv = new DataView(this.buf.buffer);
  }

  pushQuery(queryOpcode: number, payload: Uint8Array, queryFlags = 0): void {
    const padded = align4(payload.byteLength);
    this.ensure(8 + padded);
    this.dv.setUint16(this.offset, queryOpcode, true);
    this.dv.setUint16(this.offset + 2, queryFlags, true);
    this.dv.setUint32(this.offset + 4, payload.byteLength, true);
    this.buf.set(payload, this.offset + 8);
    for (let i = payload.byteLength; i < padded; i++) {
      this.buf[this.offset + 8 + i] = 0;
    }
    this.offset += 8 + padded;
    this.queryCount += 1;
  }

  pushRaycast3D(
    origin: readonly [number, number, number],
    dir: readonly [number, number, number],
    maxDist: number,
    filterMask = 0xffffffff,
  ): void {
    const payload = new Uint8Array(32);
    const dv = new DataView(payload.buffer);
    dv.setFloat32(0, origin[0], true);
    dv.setFloat32(4, origin[1], true);
    dv.setFloat32(8, origin[2], true);
    dv.setFloat32(12, dir[0], true);
    dv.setFloat32(16, dir[1], true);
    dv.setFloat32(20, dir[2], true);
    dv.setFloat32(24, maxDist, true);
    dv.setUint32(28, filterMask >>> 0, true);
    this.pushQuery(Fxp1QueryOpcode.RAYCAST, payload);
  }

  finish(flags = 0): Uint8Array {
    this.dv.setUint32(0, FXP1_QUERY_MAGIC, true);
    this.dv.setUint16(4, FXP1_VERSION, true);
    this.dv.setUint16(6, flags, true);
    this.dv.setUint32(8, this.queryCount, true);
    this.dv.setUint32(12, 0, true);
    return this.buf.slice(0, this.offset);
  }
}

export function decodeFxp1ExecResponse(bytes: Uint8Array): Fxp1DecodedExecResponse {
  if (bytes.byteLength < 32) {
    throw new Error(`FXPR response too short: ${bytes.byteLength} bytes`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== FXP1_RESP_MAGIC) {
    throw new Error(`Unexpected FXPR magic: 0x${magic.toString(16)}`);
  }
  const version = dv.getUint16(4, true);
  if (version !== FXP1_VERSION) {
    throw new Error(`Unsupported FXPR version: ${version}`);
  }
  const errorCode = dv.getUint16(6, true);
  const activePoseCount = dv.getUint32(8, true);
  const eventCount = dv.getUint32(12, true);
  const softBodyBlockCount = dv.getUint32(16, true);
  const sleepTransitionCount = dv.getUint32(20, true);
  const sectionMask = dv.getUint32(24, true);
  const awakeDynamicBodyCount = dv.getUint32(28, true);

  if (errorCode !== 0) {
    const errorJson = new TextDecoder().decode(bytes.subarray(32));
    return {
      errorCode,
      errorJson,
      activePoseCount: 0,
      eventCount: 0,
      softBodyBlockCount: 0,
      sleepTransitionCount: 0,
      sectionMask,
      awakeDynamicBodyCount: 0,
      posesF32: new Float32Array(0),
      poseEntityKeys: new Uint32Array(0),
    };
  }

  let cursor = 32;
  const poseEntityKeys = new Uint32Array(activePoseCount);
  const posesF32 = new Float32Array(activePoseCount * 7);
  if ((sectionMask & Fxp1SectionBit.poses) !== 0) {
    for (let i = 0; i < activePoseCount; i++) {
      poseEntityKeys[i] = dv.getUint32(cursor, true);
      for (let c = 0; c < 7; c++) {
        posesF32[i * 7 + c] = dv.getFloat32(cursor + 4 + c * 4, true);
      }
      cursor += 32;
    }
  }
  if ((sectionMask & Fxp1SectionBit.velocities) !== 0) {
    cursor += activePoseCount * 24;
  }
  if ((sectionMask & Fxp1SectionBit.sleepTransitions) !== 0) {
    cursor += sleepTransitionCount * 8;
  }
  if ((sectionMask & Fxp1SectionBit.events) !== 0) {
    cursor += eventCount * 32;
  }
  if ((sectionMask & Fxp1SectionBit.softVertices) !== 0) {
    for (let b = 0; b < softBodyBlockCount; b++) {
      const vertexCount = dv.getUint32(cursor + 4, true);
      cursor += 8 + align4(vertexCount * 12);
    }
  }
  let counters: Fxp1StepCounters | undefined;
  if ((sectionMask & Fxp1SectionBit.counters) !== 0 && cursor + 32 <= bytes.byteLength) {
    counters = {
      stepTotalMs: dv.getFloat32(cursor, true),
      broadPhaseMs: dv.getFloat32(cursor + 4, true),
      narrowPhaseMs: dv.getFloat32(cursor + 8, true),
      islandMs: dv.getFloat32(cursor + 12, true),
      solverMs: dv.getFloat32(cursor + 16, true),
      ccdMs: dv.getFloat32(cursor + 20, true),
      userSyncMs: dv.getFloat32(cursor + 24, true),
      usedParallelFlag: dv.getFloat32(cursor + 28, true) >= 0.5,
    };
  }
  return {
    errorCode: 0,
    activePoseCount,
    eventCount,
    softBodyBlockCount,
    sleepTransitionCount,
    sectionMask,
    awakeDynamicBodyCount,
    posesF32,
    poseEntityKeys,
    ...(counters ? { counters } : {}),
  };
}

export function decodeFxp1QueryResponseHeader(bytes: Uint8Array): {
  readonly errorCode: number;
  readonly resultCount: number;
  readonly totalBytes: number;
} {
  if (bytes.byteLength < 16) {
    throw new Error(`FXQR response too short: ${bytes.byteLength} bytes`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== FXP1_QUERY_RESP_MAGIC) {
    throw new Error(`Unexpected FXQR magic: 0x${magic.toString(16)}`);
  }
  const version = dv.getUint16(4, true);
  if (version !== FXP1_VERSION) {
    throw new Error(`Unsupported FXQR version: ${version}`);
  }
  return {
    errorCode: dv.getUint16(6, true),
    resultCount: dv.getUint32(8, true),
    totalBytes: dv.getUint32(12, true),
  };
}

export interface NativePhysicsCAbiBinding {
  createWorld(dim: 2 | 3, config: Fxp1WorldConfig): bigint;
  disposeWorld(world: bigint): void;
  execBatchFxp1(world: bigint, cmdBytes: Uint8Array): Uint8Array;
  queryFxp1(world: bigint, queryBytes: Uint8Array): Uint8Array;
  snapshot(world: bigint): Uint8Array;
  restore(world: bigint, bytes: Uint8Array): boolean;
  capabilities(world: bigint): PhysicsCapabilitiesProbe;
}

type RawHostRecord = Record<string, unknown>;

function pickHostFn<T extends (...args: never[]) => unknown>(
  raw: RawHostRecord,
  camel: string,
  snake: string,
): T | undefined {
  const fn = raw[camel] ?? raw[snake];
  return typeof fn === 'function' ? (fn as T) : undefined;
}

export function resolveNativePhysicsCAbi(explicitHost?: unknown): NativePhysicsCAbiBinding | null {
  const candidate =
    explicitHost ?? (globalThis as { __forgeaxNative?: unknown }).__forgeaxNative ?? null;
  if (!candidate || typeof candidate !== 'object') return null;
  const raw = candidate as RawHostRecord;

  const createFn = pickHostFn<(dim: number, cfgJson: string) => bigint | number>(
    raw,
    'physicsCreateWorld',
    'physics_create_world',
  );
  const disposeFn = pickHostFn<(w: bigint) => void>(
    raw,
    'physicsDisposeWorld',
    'physics_dispose_world',
  );
  const execFn = pickHostFn<(w: bigint, bytes: Uint8Array) => Uint8Array>(
    raw,
    'physicsExecBatchFxp1',
    'physics_exec_batch_fxp1',
  );
  const queryFn = pickHostFn<(w: bigint, bytes: Uint8Array) => Uint8Array>(
    raw,
    'physicsQueryFxp1',
    'physics_query_fxp1',
  );
  const snapFn = pickHostFn<(w: bigint) => Uint8Array>(
    raw,
    'physicsSnapshot',
    'physics_snapshot',
  );
  const restoreFn = pickHostFn<(w: bigint, bytes: Uint8Array) => boolean>(
    raw,
    'physicsRestore',
    'physics_restore',
  );
  const capFn = pickHostFn<(w: bigint) => string>(
    raw,
    'physicsCapabilitiesJson',
    'physics_capabilities_json',
  );

  if (!createFn || !disposeFn || !execFn || !queryFn || !snapFn || !restoreFn || !capFn) {
    return null;
  }

  return {
    createWorld(dim, config) {
      return BigInt(createFn.call(raw, dim, JSON.stringify(config)));
    },
    disposeWorld(world) {
      disposeFn.call(raw, world);
    },
    execBatchFxp1(world, cmdBytes) {
      return execFn.call(raw, world, cmdBytes);
    },
    queryFxp1(world, queryBytes) {
      return queryFn.call(raw, world, queryBytes);
    },
    snapshot(world) {
      return snapFn.call(raw, world);
    },
    restore(world, bytes) {
      return Boolean(restoreFn.call(raw, world, bytes));
    },
    capabilities(world) {
      const parsed = JSON.parse(capFn.call(raw, world)) as Partial<PhysicsCapabilitiesProbe>;
      return {
        backend: 'native-rust',
        dim: parsed.dim === 2 ? 2 : 3,
        arch: parsed.arch ?? 'unknown',
        os: parsed.os ?? 'unknown',
        simdEnabled: Boolean(parsed.simdEnabled),
        simdIsa: parsed.simdIsa ?? 'scalar',
        simdWidth: parsed.simdWidth ?? 1,
        softSimdQuads: Boolean(parsed.softSimdQuads),
        avx2Supported: Boolean(parsed.avx2Supported),
        parallelCompiled: Boolean(parsed.parallelCompiled),
        parallelEnabled: Boolean(parsed.parallelEnabled),
        poolThreads: parsed.poolThreads ?? 1,
        parallelThreshold: parsed.parallelThreshold ?? 96,
        deterministic: Boolean(parsed.deterministic),
        lastStepUsedParallel: Boolean(parsed.lastStepUsedParallel),
        totalFfiExecCalls: parsed.totalFfiExecCalls ?? 0,
        totalFfiQueryCalls: parsed.totalFfiQueryCalls ?? 0,
        wasmArtifactsLoaded: 0,
        webAssemblyAvailable: typeof WebAssembly !== 'undefined',
      };
    },
  };
}
