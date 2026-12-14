import type { AssetGuid, MeshAsset, VertexAttributeMap } from '@forgeax/engine/types';
import type { PlayerVfxEvent, PlayerVfxEventKind } from '../contracts/combat-contract.ts';
import { KIT_MATERIAL_SLOTS, mulberry32, type Vec3 } from '../contracts/package-guids.ts';

/** Default fixed particle pool capacity. */
export const SPARK_POOL_DEFAULT_MAX_PARTICLES = 96;

/**
 * Canonical ForgeAX interleaved vertex stride in floats:
 * position(3) + normal(3) + uv(2) + color(4) = 12 floats (48 bytes).
 *
 * In `spark-particle.wgsl`, `normal` carries packed per-particle shading parameters:
 * - `normal.x` = procedural shape code (0 = spark streak, 1 = shockwave ring, 2 = hit droplet, 3 = charge glint)
 * - `normal.y` = normalized age in `[0, 1]`
 * - `normal.z` = HDR emissive intensity multiplier
 */
export const SPARK_VERTEX_STRIDE_FLOATS = 12;

export const PARTICLE_SHAPE = Object.freeze({
  SPARK: 0,
  RING: 1,
  HIT: 2,
  GLINT: 3,
} as const);

export type ParticleShapeId = (typeof PARTICLE_SHAPE)[keyof typeof PARTICLE_SHAPE];

export interface SparkPoolOptions {
  /** Fixed maximum concurrent particle capacity. Default: `96`. */
  readonly maxParticles?: number;
  /** Deterministic PRNG seed passed to `mulberry32`. Default: `0x534f554c`. */
  readonly seed?: number;
  /** Optional floor height (meters) for metallic spark bounce damping. Default: `0.0`. */
  readonly floorY?: number;
}

export interface SparkMeshSnapshot {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
  readonly aabb: Float32Array;
  readonly activeParticleCount: number;
  readonly activeVertexCount: number;
  readonly activeIndexCount: number;
  readonly visible: boolean;
}

const DEFAULT_SEED = 0x534f554c;
const TAU = Math.PI * 2;
const EMPTY_ATTR_BUFFER = new ArrayBuffer(0);
const EMPTY_FLOAT32 = new Float32Array(EMPTY_ATTR_BUFFER);

function clamp(x: number, min: number, max: number): number {
  return x < min ? min : x > max ? max : x;
}

function createInterleavedSparkAttributes(): VertexAttributeMap {
  return {
    position: EMPTY_FLOAT32,
    normal: EMPTY_FLOAT32,
    uv: EMPTY_FLOAT32,
    color: EMPTY_FLOAT32,
  };
}

/**
 * Fixed-capacity, zero-allocation deterministic combat VFX particle pool.
 *
 * Supports all four `PlayerVfxEventKind` bursts via `mulberry32`:
 * - `guard_sparks`: 14-18 warm orange metallic ballistic sparks with gravity & ~0.35s fade
 * - `guard_break_ring`: expanding white-silver shockwave burst + radial pressure shards
 * - `hit_sparks`: dark crimson impact droplet/ember burst
 * - `charge_flash`: subtle golden hilt glint flare for full-charged R2 readiness
 */
export class CombatSparkPool {
  readonly maxParticles: number;
  readonly maxVertices: number;
  readonly maxIndices: number;
  readonly floorY: number;

  /** Preallocated canonical interleaved vertex buffer (`maxParticles * 4 * 12` floats). */
  readonly vertices: Float32Array;
  /** Preallocated quad triangle indices (`maxParticles * 6` uint16). */
  readonly indices: Uint16Array;
  /** Preallocated world-space bounding box `[minX, minY, minZ, maxX, maxY, maxZ]`. */
  readonly aabb: Float32Array;

  private readonly rand: () => number;

  /** Scratch frames and double-precision bounds reused by emission and rendering. */
  private readonly impactFrame = {
    dirX: 0, dirY: 1, dirZ: 0,
    t1x: 1, t1y: 0, t1z: 0,
    t2x: 0, t2y: 0, t2z: 1,
  };
  private readonly cameraFrame = {
    rX: 1, rY: 0, rZ: 0,
    uX: 0, uY: 1, uZ: 0,
    fX: 0, fY: 0, fZ: -1,
  };
  private readonly sweptBounds = new Float64Array(6);

  // Structure-of-Arrays particle state (zero per-particle heap objects).
  private readonly alive: Uint8Array;
  private readonly shape: Uint8Array;
  private readonly posX: Float32Array;
  private readonly posY: Float32Array;
  private readonly posZ: Float32Array;
  private readonly velX: Float32Array;
  private readonly velY: Float32Array;
  private readonly velZ: Float32Array;
  private readonly gravity: Float32Array;
  private readonly drag: Float32Array;
  private readonly age: Float32Array;
  private readonly lifetime: Float32Array;
  private readonly sizeStart: Float32Array;
  private readonly sizeEnd: Float32Array;
  private readonly stretch: Float32Array;
  private readonly colorR: Float32Array;
  private readonly colorG: Float32Array;
  private readonly colorB: Float32Array;
  private readonly colorA: Float32Array;
  private readonly emissive: Float32Array;
  private readonly rollRad: Float32Array;

  private activeCount = 0;
  private activeVertexCount = 0;
  private activeIndexCount = 0;
  private allocCursor = 0;
  private dirty = false;

  private readonly snapshot: {
    vertices: Float32Array;
    indices: Uint16Array;
    aabb: Float32Array;
    activeParticleCount: number;
    activeVertexCount: number;
    activeIndexCount: number;
    visible: boolean;
  };

  constructor(options: SparkPoolOptions = {}) {
    const requestedMax = options.maxParticles ?? SPARK_POOL_DEFAULT_MAX_PARTICLES;
    this.maxParticles = Math.max(8, Math.min(256, Math.floor(requestedMax)));
    this.maxVertices = this.maxParticles * 4;
    this.maxIndices = this.maxParticles * 6;
    this.floorY = typeof options.floorY === 'number' && Number.isFinite(options.floorY)
      ? options.floorY
      : 0;
    this.rand = mulberry32(options.seed ?? DEFAULT_SEED);

    this.vertices = new Float32Array(this.maxVertices * SPARK_VERTEX_STRIDE_FLOATS);
    this.indices = new Uint16Array(this.maxIndices);
    this.aabb = new Float32Array(6);

    for (let p = 0; p < this.maxParticles; p += 1) {
      const v0 = p * 4;
      const i0 = p * 6;
      this.indices[i0] = v0;
      this.indices[i0 + 1] = v0 + 1;
      this.indices[i0 + 2] = v0 + 2;
      this.indices[i0 + 3] = v0;
      this.indices[i0 + 4] = v0 + 2;
      this.indices[i0 + 5] = v0 + 3;
    }

    this.alive = new Uint8Array(this.maxParticles);
    this.shape = new Uint8Array(this.maxParticles);
    this.posX = new Float32Array(this.maxParticles);
    this.posY = new Float32Array(this.maxParticles);
    this.posZ = new Float32Array(this.maxParticles);
    this.velX = new Float32Array(this.maxParticles);
    this.velY = new Float32Array(this.maxParticles);
    this.velZ = new Float32Array(this.maxParticles);
    this.gravity = new Float32Array(this.maxParticles);
    this.drag = new Float32Array(this.maxParticles);
    this.age = new Float32Array(this.maxParticles);
    this.lifetime = new Float32Array(this.maxParticles);
    this.sizeStart = new Float32Array(this.maxParticles);
    this.sizeEnd = new Float32Array(this.maxParticles);
    this.stretch = new Float32Array(this.maxParticles);
    this.colorR = new Float32Array(this.maxParticles);
    this.colorG = new Float32Array(this.maxParticles);
    this.colorB = new Float32Array(this.maxParticles);
    this.colorA = new Float32Array(this.maxParticles);
    this.emissive = new Float32Array(this.maxParticles);
    this.rollRad = new Float32Array(this.maxParticles);

    this.snapshot = {
      vertices: this.vertices,
      indices: this.indices,
      aabb: this.aabb,
      activeParticleCount: 0,
      activeVertexCount: 0,
      activeIndexCount: 0,
      visible: false,
    };

    this.zeroVertices();
  }

  /** Emits a deterministic combat VFX burst for a `PlayerVfxEvent`. */
  emit(event: PlayerVfxEvent): number {
    return this.emitBurst(
      event.kind,
      event.worldPos[0],
      event.worldPos[1],
      event.worldPos[2],
      event.normal[0],
      event.normal[1],
      event.normal[2],
      event.intensity,
    );
  }

  /** Allocation-free numeric overload for emitting combat VFX bursts. */
  emitBurst(
    kind: PlayerVfxEventKind,
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    intensity = 1,
  ): number {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return 0;
    }

    const safeIntensity = Number.isFinite(intensity) ? clamp(intensity, 0.2, 2.5) : 1.0;

    this.setImpactFrame(nx, ny, nz);
    const spawned = this.emitFramedBurst(kind, x, y, z, safeIntensity);
    this.dirty = true;
    return spawned;
  }

  private setImpactFrame(nx: number, ny: number, nz: number): void {
    // Normalize impact normal (fallback to +Y).
    let dirX = Number.isFinite(nx) ? nx : 0;
    let dirY = Number.isFinite(ny) ? ny : 1;
    let dirZ = Number.isFinite(nz) ? nz : 0;
    const dirLen = Math.hypot(dirX, dirY, dirZ);
    if (dirLen > 1e-5) {
      dirX /= dirLen;
      dirY /= dirLen;
      dirZ /= dirLen;
    } else {
      dirX = 0;
      dirY = 1;
      dirZ = 0;
    }

    // Build orthonormal tangent frame `(t1, t2)` around `(dirX, dirY, dirZ)`.
    const refX = Math.abs(dirY) > 0.9 ? 1 : 0;
    const refY = Math.abs(dirY) > 0.9 ? 0 : 1;
    const refZ = 0;
    let t1x = dirY * refZ - dirZ * refY;
    let t1y = dirZ * refX - dirX * refZ;
    let t1z = dirX * refY - dirY * refX;
    const t1Len = Math.hypot(t1x, t1y, t1z) || 1;
    t1x /= t1Len;
    t1y /= t1Len;
    t1z /= t1Len;

    const t2x = dirY * t1z - dirZ * t1y;
    const t2y = dirZ * t1x - dirX * t1z;
    const t2z = dirX * t1y - dirY * t1x;

    const frame = this.impactFrame;
    frame.dirX = dirX;
    frame.dirY = dirY;
    frame.dirZ = dirZ;
    frame.t1x = t1x;
    frame.t1y = t1y;
    frame.t1z = t1z;
    frame.t2x = t2x;
    frame.t2y = t2y;
    frame.t2z = t2z;
  }

  private emitFramedBurst(
    kind: PlayerVfxEventKind, x: number, y: number, z: number, safeIntensity: number,
  ): number {
    const { dirX, dirY, dirZ, t1x, t1y, t1z, t2x, t2y, t2z } = this.impactFrame;
    let spawned = 0;

    switch (kind) {
      case 'guard_sparks': {
        // 14-18 warm orange metallic ballistic sparks with gravity and ~0.35s fade.
        const count = 14 + Math.floor(this.rand() * 5);
        for (let i = 0; i < count; i += 1) {
          const angle = this.rand() * TAU;
          const spread = 0.35 + this.rand() * 0.95;
          const forward = 0.35 + this.rand() * 0.85;
          const speed = (3.4 + this.rand() * 4.6) * (0.85 + 0.25 * safeIntensity);

          let vx = dirX * forward + (t1x * Math.cos(angle) + t2x * Math.sin(angle)) * spread;
          let vy =
            dirY * forward + (t1y * Math.cos(angle) + t2y * Math.sin(angle)) * spread + 0.35;
          let vz = dirZ * forward + (t1z * Math.cos(angle) + t2z * Math.sin(angle)) * spread;
          const vLen = Math.hypot(vx, vy, vz) || 1;
          vx = (vx / vLen) * speed;
          vy = (vy / vLen) * speed;
          vz = (vz / vLen) * speed;

          const hotMix = this.rand();
          // Warm orange-gold steel sparks (linear RGB).
          const r = 1.0;
          const g = 0.42 + hotMix * 0.44;
          const b = 0.08 + hotMix * 0.26;
          const life = 0.28 + this.rand() * 0.14; // Centered at 0.35s

          this.spawnOne(
            PARTICLE_SHAPE.SPARK,
            x + (this.rand() - 0.5) * 0.06,
            y + (this.rand() - 0.5) * 0.06,
            z + (this.rand() - 0.5) * 0.06,
            vx,
            vy,
            vz,
            -14.5,
            2.4,
            life,
            0.045 + this.rand() * 0.035,
            0.012,
            3.2 + this.rand() * 1.8,
            r,
            g,
            b,
            0.95,
            2.4 * safeIntensity,
            0,
          );
          spawned += 1;
        }
        break;
      }

      case 'guard_break_ring':
        spawned += this.emitGuardBreak(x, y, z, safeIntensity);
        break;

      case 'hit_sparks': {
        // Dark crimson impact droplets and muted ember burst (10-14 particles).
        const count = 10 + Math.floor(this.rand() * 5);
        for (let i = 0; i < count; i += 1) {
          const angle = this.rand() * TAU;
          const spread = 0.45 + this.rand() * 0.9;
          const forward = 0.45 + this.rand() * 0.9;
          const speed = (1.8 + this.rand() * 3.4) * (0.85 + 0.25 * safeIntensity);

          let vx = dirX * forward + (t1x * Math.cos(angle) + t2x * Math.sin(angle)) * spread;
          let vy =
            dirY * forward + (t1y * Math.cos(angle) + t2y * Math.sin(angle)) * spread + 0.45;
          let vz = dirZ * forward + (t1z * Math.cos(angle) + t2z * Math.sin(angle)) * spread;
          const vLen = Math.hypot(vx, vy, vz) || 1;
          vx = (vx / vLen) * speed;
          vy = (vy / vLen) * speed;
          vz = (vz / vLen) * speed;

          const shade = this.rand();
          // Rich dark crimson (linear RGB, deep arterial tone with subtle bright core).
          const r = 0.24 + shade * 0.22;
          const g = 0.015 + shade * 0.025;
          const b = 0.018 + shade * 0.025;

          this.spawnOne(
            PARTICLE_SHAPE.HIT,
            x + (this.rand() - 0.5) * 0.08,
            y + (this.rand() - 0.5) * 0.08,
            z + (this.rand() - 0.5) * 0.08,
            vx,
            vy,
            vz,
            -9.8,
            2.8,
            0.24 + this.rand() * 0.18,
            0.075 + this.rand() * 0.055,
            0.14 + this.rand() * 0.06,
            1.25,
            r,
            g,
            b,
            0.9,
            0.95 * safeIntensity,
            this.rand() * TAU,
          );
          spawned += 1;
        }
        break;
      }

      case 'charge_flash': {
        // Primary subtle golden cross-star glint at the greatsword hilt/crossguard.
        this.spawnOne(
          PARTICLE_SHAPE.GLINT,
          x,
          y,
          z,
          0,
          0.12,
          0,
          0,
          4.0,
          0.26,
          0.12,
          0.42 * (0.9 + 0.15 * safeIntensity),
          1.0,
          1.0,
          0.74,
          0.22,
          0.95,
          2.6 * safeIntensity,
          this.rand() * 0.5,
        );
        spawned += 1;

        // 4 subtle rising golden hilt motes.
        for (let i = 0; i < 4; i += 1) {
          const angle = (i / 4) * TAU + this.rand() * 0.8;
          const speed = 0.55 + this.rand() * 0.75;
          const vx = Math.cos(angle) * speed;
          const vy = 0.45 + this.rand() * 0.75;
          const vz = Math.sin(angle) * speed;

          this.spawnOne(
            PARTICLE_SHAPE.SPARK,
            x + (this.rand() - 0.5) * 0.05,
            y + (this.rand() - 0.5) * 0.05,
            z + (this.rand() - 0.5) * 0.05,
            vx,
            vy,
            vz,
            -1.2,
            3.5,
            0.22 + this.rand() * 0.12,
            0.036,
            0.01,
            1.8,
            1.0,
            0.78,
            0.28,
            0.9,
            2.3 * safeIntensity,
            0,
          );
          spawned += 1;
        }
        break;
      }
    }

    return spawned;
  }

  private emitGuardBreak(x: number, y: number, z: number, safeIntensity: number): number {
    const { dirX, dirY, dirZ, t1x, t1y, t1z, t2x, t2y, t2z } = this.impactFrame;
    let spawned = 0;
    // Primary + secondary expanding white-silver shockwave ring billboards.
    const ringCount = 2;
    for (let rIdx = 0; rIdx < ringCount; rIdx += 1) {
      const isOuter = rIdx === 0;
      this.spawnOne(
        PARTICLE_SHAPE.RING,
        x + dirX * (isOuter ? 0.04 : 0.09),
        y + dirY * (isOuter ? 0.04 : 0.09),
        z + dirZ * (isOuter ? 0.04 : 0.09),
        dirX * (isOuter ? 0.35 : 0.7),
        dirY * (isOuter ? 0.35 : 0.7),
        dirZ * (isOuter ? 0.35 : 0.7),
        0.0,
        2.5,
        isOuter ? 0.34 : 0.26,
        isOuter ? 0.28 : 0.18,
        (isOuter ? 1.85 : 1.35) * (0.9 + 0.15 * safeIntensity),
        1.0,
        0.92,
        0.96,
        1.0,
        isOuter ? 0.88 : 0.72,
        1.75 * safeIntensity,
        this.rand() * TAU,
      );
      spawned += 1;
    }

    // Radial shattered steel sparks accompanying the guard-break shockwave.
    const shardCount = 10;
    for (let i = 0; i < shardCount; i += 1) {
      const angle = (i / shardCount) * TAU + (this.rand() - 0.5) * 0.35;
      const speed = (4.2 + this.rand() * 3.4) * (0.85 + 0.2 * safeIntensity);
      const vx = (t1x * Math.cos(angle) + t2x * Math.sin(angle)) * speed + dirX * 1.2;
      const vy = (t1y * Math.cos(angle) + t2y * Math.sin(angle)) * speed + dirY * 1.2 + 0.9;
      const vz = (t1z * Math.cos(angle) + t2z * Math.sin(angle)) * speed + dirZ * 1.2;

      this.spawnOne(
        PARTICLE_SHAPE.SPARK,
        x,
        y,
        z,
        vx,
        vy,
        vz,
        -12.0,
        3.2,
        0.3 + this.rand() * 0.12,
        0.055,
        0.014,
        3.6,
        0.95,
        0.88,
        0.76,
        0.92,
        2.2 * safeIntensity,
        0,
      );
      spawned += 1;
    }
    return spawned;
  }

  /**
   * Integrates active particles by `dtSec` and rebuilds camera-facing billboard quads
   * in place into `this.vertices` (zero heap allocations).
   */
  step(
    dtSec: number,
    cameraRight: Vec3 = [1, 0, 0],
    cameraUp: Vec3 = [0, 1, 0],
  ): number {
    const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.1) : 0;

    if (this.activeCount === 0 && !this.dirty) {
      return 0;
    }

    this.setBillboardBasis(cameraRight, cameraUp);
    const bounds = this.sweptBounds;
    bounds.fill(Number.POSITIVE_INFINITY, 0, 3);
    bounds.fill(Number.NEGATIVE_INFINITY, 3);
    let liveWritten = 0;
    for (let i = 0; i < this.maxParticles; i += 1) {
      if (this.alive[i] === 0) continue;

      const nextAge = this.age[i]! + dt;
      const life = this.lifetime[i]!;
      if (nextAge >= life) {
        this.alive[i] = 0;
        continue;
      }
      this.age[i] = nextAge;

      this.writeParticleQuad(i, dt, nextAge, life, liveWritten);
      liveWritten += 1;
    }

    // Collapse unused trailing quads to degenerate zero-alpha vertices.
    for (let v = liveWritten * 4; v < this.maxVertices; v += 1) {
      const o = v * SPARK_VERTEX_STRIDE_FLOATS;
      this.vertices[o] = 0;
      this.vertices[o + 1] = 0;
      this.vertices[o + 2] = 0;
      this.vertices[o + 3] = 0;
      this.vertices[o + 4] = 1;
      this.vertices[o + 5] = 0;
      this.vertices[o + 6] = 0;
      this.vertices[o + 7] = 0;
      this.vertices[o + 8] = 0;
      this.vertices[o + 9] = 0;
      this.vertices[o + 10] = 0;
      this.vertices[o + 11] = 0;
    }

    this.activeCount = liveWritten;
    this.activeVertexCount = liveWritten * 4;
    this.activeIndexCount = liveWritten * 6;
    this.dirty = false;

    if (liveWritten > 0) {
      this.aabb.set(bounds);
    } else {
      this.aabb.fill(0);
    }

    this.syncSnapshot();
    return liveWritten;
  }

  private setBillboardBasis(cameraRight: Vec3, cameraUp: Vec3): void {
    let rX = cameraRight[0];
    let rY = cameraRight[1];
    let rZ = cameraRight[2];
    const rLen = Math.hypot(rX, rY, rZ);
    if (rLen > 1e-5) {
      rX /= rLen;
      rY /= rLen;
      rZ /= rLen;
    } else {
      rX = 1;
      rY = 0;
      rZ = 0;
    }

    let uX = cameraUp[0];
    let uY = cameraUp[1];
    let uZ = cameraUp[2];
    const uLen = Math.hypot(uX, uY, uZ);
    if (uLen > 1e-5) {
      uX /= uLen;
      uY /= uLen;
      uZ /= uLen;
    } else {
      uX = 0;
      uY = 1;
      uZ = 0;
    }

    // Camera forward = cross(up, right) (right-handed).
    let fX = uY * rZ - uZ * rY;
    let fY = uZ * rX - uX * rZ;
    let fZ = uX * rY - uY * rX;
    const fLen = Math.hypot(fX, fY, fZ) || 1;
    fX /= fLen;
    fY /= fLen;
    fZ /= fLen;

    const frame = this.cameraFrame;
    frame.rX = rX;
    frame.rY = rY;
    frame.rZ = rZ;
    frame.uX = uX;
    frame.uY = uY;
    frame.uZ = uZ;
    frame.fX = fX;
    frame.fY = fY;
    frame.fZ = fZ;
  }

  private writeParticleQuad(i: number, dt: number, nextAge: number, life: number, liveWritten: number): void {
    const { rX, rY, rZ, uX, uY, uZ, fX, fY, fZ } = this.cameraFrame;
    // Integrate ballistic motion with exponential-approximation drag & floor bounce.
    let px = this.posX[i]!;
    let py = this.posY[i]!;
    let pz = this.posZ[i]!;
    let vx = this.velX[i]!;
    let vy = this.velY[i]!;
    let vz = this.velZ[i]!;

    if (dt > 0) {
      vy += this.gravity[i]! * dt;
      const damp = Math.max(0, 1 - this.drag[i]! * dt);
      vx *= damp;
      vy *= damp;
      vz *= damp;

      px += vx * dt;
      py += vy * dt;
      pz += vz * dt;

      // Metallic sparks bounce crisply off the ground plane instead of clipping through.
      if (this.shape[i] === PARTICLE_SHAPE.SPARK && py < this.floorY && vy < 0) {
        py = this.floorY + 0.005;
        vy = -vy * 0.34;
        vx *= 0.68;
        vz *= 0.68;
      }

      this.posX[i] = px;
      this.posY[i] = py;
      this.posZ[i] = pz;
      this.velX[i] = vx;
      this.velY[i] = vy;
      this.velZ[i] = vz;
    }

    const t = clamp(nextAge / life, 0, 1);
    const shapeId = this.shape[i]!;
    const size = this.sizeStart[i]! + (this.sizeEnd[i]! - this.sizeStart[i]!) * t;
    const halfSize = size * 0.5;

    // Compute billboard basis `(ax, ay, az)` (width) and `(bx, by, bz)` (height).
    let ax: number;
    let ay: number;
    let az: number;
    let bx: number;
    let by: number;
    let bz: number;

    if (shapeId === PARTICLE_SHAPE.SPARK) {
      // Project velocity onto camera plane so metallic sparks streak along their trajectory.
      const vDotF = vx * fX + vy * fY + vz * fZ;
      let sx = vx - fX * vDotF;
      let sy = vy - fY * vDotF;
      let sz = vz - fZ * vDotF;
      const sLen = Math.hypot(sx, sy, sz);
      if (sLen > 0.08) {
        sx /= sLen;
        sy /= sLen;
        sz /= sLen;
        // Perpendicular in screen plane = cross(camForward, streakDir).
        let pxAxis = fY * sz - fZ * sy;
        let pyAxis = fZ * sx - fX * sz;
        let pzAxis = fX * sy - fY * sx;
        const pLen = Math.hypot(pxAxis, pyAxis, pzAxis) || 1;
        pxAxis /= pLen;
        pyAxis /= pLen;
        pzAxis /= pLen;

        const lengthHalf = halfSize * Math.min(this.stretch[i]!, 1 + sLen * 0.55);
        ax = pxAxis * halfSize;
        ay = pyAxis * halfSize;
        az = pzAxis * halfSize;
        bx = sx * lengthHalf;
        by = sy * lengthHalf;
        bz = sz * lengthHalf;
      } else {
        ax = rX * halfSize;
        ay = rY * halfSize;
        az = rZ * halfSize;
        bx = uX * halfSize;
        by = uY * halfSize;
        bz = uZ * halfSize;
      }
    } else {
      const roll = this.rollRad[i]!;
      const c = Math.cos(roll);
      const s = Math.sin(roll);
      ax = (rX * c + uX * s) * halfSize;
      ay = (rY * c + uY * s) * halfSize;
      az = (rZ * c + uZ * s) * halfSize;
      bx = (-rX * s + uX * c) * halfSize;
      by = (-rY * s + uY * c) * halfSize;
      bz = (-rZ * s + uZ * c) * halfSize;
    }

    // Smooth fade curve per shape.
    const fadeIn = t < 0.08 ? t / 0.08 : 1;
    const fadeOut = 1 - t;
    const alpha = this.colorA[i]! * fadeIn * fadeOut * fadeOut;

    const cr = this.colorR[i]!;
    const cg = this.colorG[i]!;
    const cb = this.colorB[i]!;

    // Encode shapeId (0..3) in the 4 unit-sphere (nx, ny) sign quadrants and age t in nz = sin(ageAngle)
    // so the payload is 100% invariant under vertex/fragment normal normalization.
    const ageAngle = 0.1 + clamp(t, 0, 1) * 1.3;
    const xyMag = Math.cos(ageAngle) * Math.SQRT1_2;
    const encNx = (shapeId === PARTICLE_SHAPE.RING || shapeId === PARTICLE_SHAPE.GLINT ? 1 : -1) * xyMag;
    const encNy = (shapeId === PARTICLE_SHAPE.HIT || shapeId === PARTICLE_SHAPE.GLINT ? 1 : -1) * xyMag;
    const encNz = Math.sin(ageAngle);

    // Write 4 corners into preallocated interleaved buffer.
    const baseVertex = liveWritten * 4;
    this.writeParticleVertex(
      baseVertex,
      px - ax - bx,
      py - ay - by,
      pz - az - bz,
      encNx,
      encNy,
      encNz,
      0,
      0,
      cr,
      cg,
      cb,
      alpha,
    );
    this.writeParticleVertex(
      baseVertex + 1,
      px + ax - bx,
      py + ay - by,
      pz + az - bz,
      encNx,
      encNy,
      encNz,
      1,
      0,
      cr,
      cg,
      cb,
      alpha,
    );
    this.writeParticleVertex(
      baseVertex + 2,
      px + ax + bx,
      py + ay + by,
      pz + az + bz,
      encNx,
      encNy,
      encNz,
      1,
      1,
      cr,
      cg,
      cb,
      alpha,
    );
    this.writeParticleVertex(
      baseVertex + 3,
      px - ax + bx,
      py - ay + by,
      pz - az + bz,
      encNx,
      encNy,
      encNz,
      0,
      1,
      cr,
      cg,
      cb,
      alpha,
    );

    // Conservative AABB accumulation.
    const bounds = this.sweptBounds;
    const extX = Math.abs(ax) + Math.abs(bx);
    const extY = Math.abs(ay) + Math.abs(by);
    const extZ = Math.abs(az) + Math.abs(bz);
    if (px - extX < bounds[0]) bounds[0] = px - extX;
    if (py - extY < bounds[1]) bounds[1] = py - extY;
    if (pz - extZ < bounds[2]) bounds[2] = pz - extZ;
    if (px + extX > bounds[3]) bounds[3] = px + extX;
    if (py + extY > bounds[4]) bounds[4] = py + extY;
    if (pz + extZ > bounds[5]) bounds[5] = pz + extZ;
  }

  /** Clears all live particles and zeroes geometry buffers. */
  clear(): void {
    this.alive.fill(0);
    this.activeCount = 0;
    this.activeVertexCount = 0;
    this.activeIndexCount = 0;
    this.allocCursor = 0;
    this.dirty = false;
    this.zeroVertices();
    this.aabb.fill(0);
    this.syncSnapshot();
  }

  /** Number of currently alive particles. */
  getActiveCount(): number {
    return this.activeCount;
  }

  /** Fixed maximum particle capacity of this pool. */
  getCapacity(): number {
    return this.maxParticles;
  }

  /** True when at least one particle quad is alive and visible. */
  isVisible(): boolean {
    return this.activeCount > 0;
  }

  /** Returns a reusable zero-allocation snapshot of the preallocated buffers. */
  getMeshSnapshot(): SparkMeshSnapshot {
    return this.snapshot;
  }

  /**
   * Constructs a canonical ForgeAX interleaved `MeshAsset` sharing this pool's
   * preallocated `vertices`, `indices`, and `aabb` buffers.
   */
  createMeshAsset(defaultMaterial?: AssetGuid): MeshAsset {
    return {
      kind: 'mesh',
      attributeStorage: 'interleaved',
      vertices: this.vertices,
      indices: this.indices,
      attributes: createInterleavedSparkAttributes(),
      aabb: this.aabb,
      submeshes: [
        {
          indexOffset: 0,
          indexCount: Math.max(6, this.activeIndexCount),
          vertexCount: this.maxVertices,
          topology: 'triangle-list',
          materialSlot: 0,
        },
      ],
      materialSlots: [
        {
          slotName: KIT_MATERIAL_SLOTS.sparkParticle,
          ...(defaultMaterial === undefined ? {} : { defaultMaterial }),
        },
      ],
    };
  }

  private allocateSlot(): number {
    // 1. Scan for a dead slot from the rotating cursor.
    for (let step = 0; step < this.maxParticles; step += 1) {
      const idx = (this.allocCursor + step) % this.maxParticles;
      if (this.alive[idx] === 0) {
        this.allocCursor = (idx + 1) % this.maxParticles;
        return idx;
      }
    }

    // 2. Pool saturated: recycle the oldest normalized-age particle deterministically.
    let oldestSlot = 0;
    let oldestRatio = -1;
    for (let i = 0; i < this.maxParticles; i += 1) {
      const ratio = this.age[i]! / Math.max(1e-4, this.lifetime[i]!);
      if (ratio > oldestRatio) {
        oldestRatio = ratio;
        oldestSlot = i;
      }
    }
    this.allocCursor = (oldestSlot + 1) % this.maxParticles;
    return oldestSlot;
  }

  private spawnOne(
    shape: ParticleShapeId,
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    gravity: number,
    drag: number,
    lifetime: number,
    sizeStart: number,
    sizeEnd: number,
    stretch: number,
    r: number,
    g: number,
    b: number,
    a: number,
    emissive: number,
    rollRad: number,
  ): void {
    const slot = this.allocateSlot();
    const wasDead = this.alive[slot] === 0;
    this.alive[slot] = 1;
    this.shape[slot] = shape;
    this.posX[slot] = x;
    this.posY[slot] = y;
    this.posZ[slot] = z;
    this.velX[slot] = vx;
    this.velY[slot] = vy;
    this.velZ[slot] = vz;
    this.gravity[slot] = gravity;
    this.drag[slot] = drag;
    this.age[slot] = 0;
    this.lifetime[slot] = Math.max(0.05, lifetime);
    this.sizeStart[slot] = sizeStart;
    this.sizeEnd[slot] = sizeEnd;
    this.stretch[slot] = stretch;
    this.colorR[slot] = r;
    this.colorG[slot] = g;
    this.colorB[slot] = b;
    this.colorA[slot] = a;
    this.emissive[slot] = emissive;
    this.rollRad[slot] = rollRad;
    if (wasDead) {
      this.activeCount += 1;
    }
  }

  private writeParticleVertex(
    vertexIndex: number,
    x: number,
    y: number,
    z: number,
    shapeId: number,
    ageNorm: number,
    emissiveGain: number,
    u: number,
    v: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void {
    const o = vertexIndex * SPARK_VERTEX_STRIDE_FLOATS;
    this.vertices[o] = x;
    this.vertices[o + 1] = y;
    this.vertices[o + 2] = z;
    this.vertices[o + 3] = shapeId;
    this.vertices[o + 4] = ageNorm;
    this.vertices[o + 5] = emissiveGain;
    this.vertices[o + 6] = u;
    this.vertices[o + 7] = v;
    this.vertices[o + 8] = r;
    this.vertices[o + 9] = g;
    this.vertices[o + 10] = b;
    this.vertices[o + 11] = a;
  }

  private zeroVertices(): void {
    for (let v = 0; v < this.maxVertices; v += 1) {
      const o = v * SPARK_VERTEX_STRIDE_FLOATS;
      this.vertices[o] = 0;
      this.vertices[o + 1] = 0;
      this.vertices[o + 2] = 0;
      this.vertices[o + 3] = 0;
      this.vertices[o + 4] = 1;
      this.vertices[o + 5] = 0;
      this.vertices[o + 6] = 0;
      this.vertices[o + 7] = 0;
      this.vertices[o + 8] = 0;
      this.vertices[o + 9] = 0;
      this.vertices[o + 10] = 0;
      this.vertices[o + 11] = 0;
    }
  }

  private syncSnapshot(): void {
    this.snapshot.activeParticleCount = this.activeCount;
    this.snapshot.activeVertexCount = this.activeVertexCount;
    this.snapshot.activeIndexCount = this.activeIndexCount;
    this.snapshot.visible = this.activeCount > 0;
  }
}
