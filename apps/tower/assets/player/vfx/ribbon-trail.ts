import type { AssetGuid, MeshAsset, VertexAttributeMap } from '@forgeax/engine/types';
import { KIT_MATERIAL_SLOTS, type Vec3 } from '../contracts/package-guids.ts';

/** Default ring-buffer sample capacity (10 active frames @ 60 Hz). */
export const RIBBON_DEFAULT_CAPACITY = 10;

/**
 * Canonical ForgeAX interleaved vertex stride in floats:
 * position(3) + normal(3) + uv(2) + color(4) = 12 floats (48 bytes).
 */
export const RIBBON_VERTEX_STRIDE_FLOATS = 12;

/** Default cold silver-white core tint in linear RGB for ordinary greatsword swings. */
export const RIBBON_SILVER_CORE_LINEAR: Vec3 = Object.freeze([0.84, 0.9, 0.98] as const);

/** Default cold silver-steel trailing edge tint in linear RGB. */
export const RIBBON_SILVER_EDGE_LINEAR: Vec3 = Object.freeze([0.62, 0.74, 0.92] as const);

/** Warm amber-gold edge accent in linear RGB for full-charged heavy attacks (R2). */
export const RIBBON_CHARGED_EDGE_LINEAR: Vec3 = Object.freeze([1.35, 0.84, 0.24] as const);

export interface RibbonTrailOptions {
  /** Number of blade samples retained in the ring buffer. Default: `10`. */
  readonly capacity?: number;
  /** Lifetime in seconds for each sample before fading completely out. Default: `0.18`. */
  readonly sampleLifetimeSec?: number;
  /** Peak opacity of the ribbon core in `[0, 1]`. Default: `0.86`. */
  readonly baseOpacity?: number;
  /** Minimum blade displacement (meters) required before duplicating stationary samples. Default: `0.002`. */
  readonly minMoveEpsilonM?: number;
}

export interface RibbonMeshSnapshot {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
  readonly aabb: Float32Array;
  readonly activeSampleCount: number;
  readonly activeVertexCount: number;
  readonly activeIndexCount: number;
  readonly visible: boolean;
  readonly chargeFactor: number;
}

const EMPTY_ATTR_BUFFER = new ArrayBuffer(0);
const EMPTY_FLOAT32 = new Float32Array(EMPTY_ATTR_BUFFER);

function clamp01(x: number): number {
  return x <= 0 ? 0 : x >= 1 ? 1 : x;
}

function createInterleavedRibbonAttributes(): VertexAttributeMap {
  return {
    position: EMPTY_FLOAT32,
    normal: EMPTY_FLOAT32,
    uv: EMPTY_FLOAT32,
    color: EMPTY_FLOAT32,
  };
}

/**
 * Fixed-capacity zero-allocation greatsword slash ribbon trail.
 *
 * Samples `(bladeBase, bladeTip)` into a fixed 10-frame ring buffer during active
 * attack windows and builds preallocated canonical ForgeAX interleaved vertex
 * (`position`, `normal`, `uv`, `color`) and `Uint16Array` index buffers with
 * zero per-frame heap allocations.
 */
export class GreatswordRibbonTrail {
  readonly capacity: number;
  readonly maxVertices: number;
  readonly maxIndices: number;
  readonly sampleLifetimeSec: number;
  readonly baseOpacity: number;
  readonly minMoveEpsilonSq: number;

  /** Preallocated canonical interleaved vertex buffer (`capacity * 2 * 12` floats). */
  readonly vertices: Float32Array;
  /** Preallocated indexed quad-strip triangle indices (`(capacity - 1) * 6` uint16). */
  readonly indices: Uint16Array;
  /** Preallocated local/world bounding box `[minX, minY, minZ, maxX, maxY, maxZ]`. */
  readonly aabb: Float32Array;

  // Structure-of-Arrays ring buffer (zero per-sample object allocations).
  private readonly baseX: Float32Array;
  private readonly baseY: Float32Array;
  private readonly baseZ: Float32Array;
  private readonly tipX: Float32Array;
  private readonly tipY: Float32Array;
  private readonly tipZ: Float32Array;
  private readonly ageSec: Float32Array;
  private readonly chargeWeight: Float32Array;

  /** Index of the oldest live sample in the ring buffer. */
  private oldestIdx = 0;
  /** Number of live samples currently stored in `[0, capacity]`. */
  private count = 0;
  private active = false;
  private currentCharge = 0;
  private activeVertexCount = 0;
  private activeIndexCount = 0;
  private maxLiveCharge = 0;
  private dirty = false;

  // Preallocated mutable snapshot returned by `getMeshSnapshot()`.
  private readonly snapshot: {
    vertices: Float32Array;
    indices: Uint16Array;
    aabb: Float32Array;
    activeSampleCount: number;
    activeVertexCount: number;
    activeIndexCount: number;
    visible: boolean;
    chargeFactor: number;
  };

  constructor(options: RibbonTrailOptions = {}) {
    const requestedCap = options.capacity ?? RIBBON_DEFAULT_CAPACITY;
    this.capacity = Math.max(2, Math.min(64, Math.floor(requestedCap)));
    this.maxVertices = this.capacity * 2;
    this.maxIndices = (this.capacity - 1) * 6;
    this.sampleLifetimeSec =
      typeof options.sampleLifetimeSec === 'number' &&
      Number.isFinite(options.sampleLifetimeSec) &&
      options.sampleLifetimeSec > 0.01
        ? options.sampleLifetimeSec
        : 0.18;
    this.baseOpacity = clamp01(options.baseOpacity ?? 0.86);
    const eps = Math.max(0, options.minMoveEpsilonM ?? 0.002);
    this.minMoveEpsilonSq = eps * eps;

    this.vertices = new Float32Array(this.maxVertices * RIBBON_VERTEX_STRIDE_FLOATS);
    this.indices = new Uint16Array(this.maxIndices);
    this.aabb = new Float32Array(6);

    // Pre-populate static quad-strip triangle indices once.
    // Segment i connects sample i (verts 2i, 2i+1) to sample i+1 (verts 2i+2, 2i+3).
    for (let seg = 0; seg < this.capacity - 1; seg += 1) {
      const v0 = seg * 2;
      const v1 = v0 + 1;
      const v2 = v0 + 2;
      const v3 = v0 + 3;
      const idxBase = seg * 6;
      this.indices[idxBase] = v0;
      this.indices[idxBase + 1] = v1;
      this.indices[idxBase + 2] = v3;
      this.indices[idxBase + 3] = v0;
      this.indices[idxBase + 4] = v3;
      this.indices[idxBase + 5] = v2;
    }

    this.baseX = new Float32Array(this.capacity);
    this.baseY = new Float32Array(this.capacity);
    this.baseZ = new Float32Array(this.capacity);
    this.tipX = new Float32Array(this.capacity);
    this.tipY = new Float32Array(this.capacity);
    this.tipZ = new Float32Array(this.capacity);
    this.ageSec = new Float32Array(this.capacity);
    this.chargeWeight = new Float32Array(this.capacity);

    this.snapshot = {
      vertices: this.vertices,
      indices: this.indices,
      aabb: this.aabb,
      activeSampleCount: 0,
      activeVertexCount: 0,
      activeIndexCount: 0,
      visible: false,
      chargeFactor: 0,
    };

    this.zeroVertices();
  }

  /**
   * Starts a new active attack trail window.
   * Clears stale disconnected samples so distinct swings never bridge across space.
   */
  beginSlash(charged = false): void {
    this.clear();
    this.active = true;
    this.currentCharge = charged ? 1 : 0;
  }

  /** Marks the active window closed while allowing existing tail samples to fade naturally. */
  endSlash(): void {
    this.active = false;
  }

  /** Returns true while an attack active window is recording blade samples. */
  isActive(): boolean {
    return this.active;
  }

  /** Appends a `(bladeBase, bladeTip)` world-space sample into the ring buffer. */
  pushSample(bladeBase: Vec3, bladeTip: Vec3, charged?: boolean): void {
    this.pushSampleXYZ(
      bladeBase[0],
      bladeBase[1],
      bladeBase[2],
      bladeTip[0],
      bladeTip[1],
      bladeTip[2],
      charged,
    );
  }

  /** Allocation-free numeric overload for sampling `(bladeBase, bladeTip)`. */
  pushSampleXYZ(
    bx: number,
    by: number,
    bz: number,
    tx: number,
    ty: number,
    tz: number,
    charged?: boolean,
  ): void {
    if (
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz) ||
      !Number.isFinite(tx) ||
      !Number.isFinite(ty) ||
      !Number.isFinite(tz)
    ) {
      return;
    }

    const charge = charged === undefined ? this.currentCharge : charged ? 1 : 0;
    this.currentCharge = charge;
    this.active = true;

    // Avoid collapsing the ring buffer with identical hitstop samples: refresh the
    // newest sample's age/charge instead of pushing a degenerate zero-length segment.
    if (this.count > 0 && this.minMoveEpsilonSq > 0) {
      const newestSlot = (this.oldestIdx + this.count - 1) % this.capacity;
      const dbx = bx - this.baseX[newestSlot]!;
      const dby = by - this.baseY[newestSlot]!;
      const dbz = bz - this.baseZ[newestSlot]!;
      const dtx = tx - this.tipX[newestSlot]!;
      const dty = ty - this.tipY[newestSlot]!;
      const dtz = tz - this.tipZ[newestSlot]!;
      const moveSq = dbx * dbx + dby * dby + dbz * dbz + dtx * dtx + dty * dty + dtz * dtz;
      if (moveSq < this.minMoveEpsilonSq) {
        this.ageSec[newestSlot] = 0;
        if (charge > this.chargeWeight[newestSlot]!) {
          this.chargeWeight[newestSlot] = charge;
        }
        this.dirty = true;
        return;
      }
    }

    let writeSlot: number;
    if (this.count < this.capacity) {
      writeSlot = (this.oldestIdx + this.count) % this.capacity;
      this.count += 1;
    } else {
      writeSlot = this.oldestIdx;
      this.oldestIdx = (this.oldestIdx + 1) % this.capacity;
    }

    this.baseX[writeSlot] = bx;
    this.baseY[writeSlot] = by;
    this.baseZ[writeSlot] = bz;
    this.tipX[writeSlot] = tx;
    this.tipY[writeSlot] = ty;
    this.tipZ[writeSlot] = tz;
    this.ageSec[writeSlot] = 0;
    this.chargeWeight[writeSlot] = charge;
    this.dirty = true;
  }

  /**
   * Advances trail fade ages by `dtSec`, expires stale tail samples, and rebuilds
   * the preallocated interleaved geometry buffer in place (zero allocations).
   */
  step(dtSec: number): number {
    const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.1) : 0;
    if (this.count === 0) {
      if (this.dirty || this.activeIndexCount !== 0) {
        this.rebuildGeometry();
      }
      return 0;
    }

    if (dt > 0) {
      // Decay slightly faster once the active attack window closes so the slash
      // snaps off cleanly like classic greatsword arcs.
      const ageRate = this.active ? 1.0 : 1.35;
      const deltaAge = dt * ageRate;
      for (let i = 0; i < this.count; i += 1) {
        const slot = (this.oldestIdx + i) % this.capacity;
        this.ageSec[slot] = this.ageSec[slot]! + deltaAge;
      }
      this.dirty = true;

      // Expire oldest samples past lifetime.
      while (this.count > 0) {
        const age = this.ageSec[this.oldestIdx]!;
        if (age < this.sampleLifetimeSec) break;
        this.oldestIdx = (this.oldestIdx + 1) % this.capacity;
        this.count -= 1;
      }
    }

    if (this.dirty) {
      return this.rebuildGeometry();
    }
    return this.activeIndexCount;
  }

  /**
   * Rebuilds the preallocated interleaved vertex buffer and AABB from current ring
   * samples without allocating. Returns the number of active triangle indices.
   */
  rebuildGeometry(): number {
    this.dirty = false;
    const sampleCount = this.count;

    if (sampleCount < 2) {
      this.activeVertexCount = 0;
      this.activeIndexCount = 0;
      this.maxLiveCharge = 0;
      this.zeroVertices();
      this.aabb[0] = 0;
      this.aabb[1] = 0;
      this.aabb[2] = 0;
      this.aabb[3] = 0;
      this.aabb[4] = 0;
      this.aabb[5] = 0;
      this.syncSnapshot();
      return 0;
    }

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    let peakCharge = 0;

    const invSpan = 1 / (sampleCount - 1);
    const invLifetime = 1 / this.sampleLifetimeSec;

    // Emit vertices ordered newest (u = 0, leading blade edge) -> oldest (u = 1, trailing tail).
    for (let i = 0; i < sampleCount; i += 1) {
      const ringOffset = sampleCount - 1 - i;
      const slot = (this.oldestIdx + ringOffset) % this.capacity;

      const bx = this.baseX[slot]!;
      const by = this.baseY[slot]!;
      const bz = this.baseZ[slot]!;
      const tx = this.tipX[slot]!;
      const ty = this.tipY[slot]!;
      const tz = this.tipZ[slot]!;

      if (bx < minX) minX = bx;
      if (by < minY) minY = by;
      if (bz < minZ) minZ = bz;
      if (bx > maxX) maxX = bx;
      if (by > maxY) maxY = by;
      if (bz > maxZ) maxZ = bz;
      if (tx < minX) minX = tx;
      if (ty < minY) minY = ty;
      if (tz < minZ) minZ = tz;
      if (tx > maxX) maxX = tx;
      if (ty > maxY) maxY = ty;
      if (tz > maxZ) maxZ = tz;

      // Compute ribbon normal from (bladeAxis x swingTangent).
      const prevRing = ringOffset > 0 ? ringOffset - 1 : ringOffset;
      const nextRing = ringOffset < sampleCount - 1 ? ringOffset + 1 : ringOffset;
      const prevSlot = (this.oldestIdx + prevRing) % this.capacity;
      const nextSlot = (this.oldestIdx + nextRing) % this.capacity;

      const tanX = this.tipX[nextSlot]! - this.tipX[prevSlot]!;
      const tanY = this.tipY[nextSlot]! - this.tipY[prevSlot]!;
      const tanZ = this.tipZ[nextSlot]! - this.tipZ[prevSlot]!;

      const bladeX = tx - bx;
      const bladeY = ty - by;
      const bladeZ = tz - bz;

      let nx = bladeY * tanZ - bladeZ * tanY;
      let ny = bladeZ * tanX - bladeX * tanZ;
      let nz = bladeX * tanY - bladeY * tanX;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1e-5) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
      } else {
        nx = 0;
        ny = 1;
        nz = 0;
      }

      const u = i * invSpan;
      const lifeFade = clamp01(1 - this.ageSec[slot]! * invLifetime);
      const tailFade = (1 - u) * (1 - u);
      const charge = clamp01(this.chargeWeight[slot]!);
      if (charge > peakCharge) peakCharge = charge;

      // Base vertex (v = 0): softer silver inner body, lower alpha near crossguard.
      const baseAlpha = this.baseOpacity * lifeFade * tailFade * 0.42;
      const baseR =
        RIBBON_SILVER_EDGE_LINEAR[0] * (1 - charge * 0.25) +
        RIBBON_CHARGED_EDGE_LINEAR[0] * (charge * 0.25);
      const baseG =
        RIBBON_SILVER_EDGE_LINEAR[1] * (1 - charge * 0.25) +
        RIBBON_CHARGED_EDGE_LINEAR[1] * (charge * 0.25);
      const baseB =
        RIBBON_SILVER_EDGE_LINEAR[2] * (1 - charge * 0.25) +
        RIBBON_CHARGED_EDGE_LINEAR[2] * (charge * 0.25);

      const vBase = i * 2 * RIBBON_VERTEX_STRIDE_FLOATS;
      this.vertices[vBase] = bx;
      this.vertices[vBase + 1] = by;
      this.vertices[vBase + 2] = bz;
      this.vertices[vBase + 3] = nx;
      this.vertices[vBase + 4] = ny;
      this.vertices[vBase + 5] = nz;
      this.vertices[vBase + 6] = u;
      this.vertices[vBase + 7] = 0;
      this.vertices[vBase + 8] = baseR;
      this.vertices[vBase + 9] = baseG;
      this.vertices[vBase + 10] = baseB;
      this.vertices[vBase + 11] = baseAlpha;

      // Tip vertex (v = 1): crisp bright silver-white razor arc, warm amber-gold accent on charged R2.
      const tipAlpha = this.baseOpacity * lifeFade * (0.2 + 0.8 * tailFade);
      const tipR =
        RIBBON_SILVER_CORE_LINEAR[0] * (1 - charge) + RIBBON_CHARGED_EDGE_LINEAR[0] * charge;
      const tipG =
        RIBBON_SILVER_CORE_LINEAR[1] * (1 - charge) + RIBBON_CHARGED_EDGE_LINEAR[1] * charge;
      const tipB =
        RIBBON_SILVER_CORE_LINEAR[2] * (1 - charge) + RIBBON_CHARGED_EDGE_LINEAR[2] * charge;

      const vTip = vBase + RIBBON_VERTEX_STRIDE_FLOATS;
      this.vertices[vTip] = tx;
      this.vertices[vTip + 1] = ty;
      this.vertices[vTip + 2] = tz;
      this.vertices[vTip + 3] = nx;
      this.vertices[vTip + 4] = ny;
      this.vertices[vTip + 5] = nz;
      this.vertices[vTip + 6] = u;
      this.vertices[vTip + 7] = 1;
      this.vertices[vTip + 8] = tipR;
      this.vertices[vTip + 9] = tipG;
      this.vertices[vTip + 10] = tipB;
      this.vertices[vTip + 11] = tipAlpha;
    }

    // Collapse trailing unused vertices to the oldest base point with zero alpha so the
    // full fixed-capacity buffer always holds finite valid geometry.
    const lastBaseOffset = (sampleCount - 1) * 2 * RIBBON_VERTEX_STRIDE_FLOATS;
    const tailX = this.vertices[lastBaseOffset]!;
    const tailY = this.vertices[lastBaseOffset + 1]!;
    const tailZ = this.vertices[lastBaseOffset + 2]!;
    for (let v = sampleCount * 2; v < this.maxVertices; v += 1) {
      const o = v * RIBBON_VERTEX_STRIDE_FLOATS;
      this.vertices[o] = tailX;
      this.vertices[o + 1] = tailY;
      this.vertices[o + 2] = tailZ;
      this.vertices[o + 3] = 0;
      this.vertices[o + 4] = 1;
      this.vertices[o + 5] = 0;
      this.vertices[o + 6] = 1;
      this.vertices[o + 7] = 0;
      this.vertices[o + 8] = 0;
      this.vertices[o + 9] = 0;
      this.vertices[o + 10] = 0;
      this.vertices[o + 11] = 0;
    }

    this.activeVertexCount = sampleCount * 2;
    this.activeIndexCount = (sampleCount - 1) * 6;
    this.maxLiveCharge = peakCharge;

    this.aabb[0] = minX;
    this.aabb[1] = minY;
    this.aabb[2] = minZ;
    this.aabb[3] = maxX;
    this.aabb[4] = maxY;
    this.aabb[5] = maxZ;

    this.syncSnapshot();
    return this.activeIndexCount;
  }

  /** Clears all recorded samples and resets vertices to hidden degenerate state. */
  clear(): void {
    this.oldestIdx = 0;
    this.count = 0;
    this.active = false;
    this.currentCharge = 0;
    this.activeVertexCount = 0;
    this.activeIndexCount = 0;
    this.maxLiveCharge = 0;
    this.dirty = false;
    this.zeroVertices();
    this.aabb.fill(0);
    this.syncSnapshot();
  }

  /** Current number of live blade samples in the ring buffer. */
  getSampleCount(): number {
    return this.count;
  }

  /** True when at least one triangle segment is ready to render. */
  isVisible(): boolean {
    return this.activeIndexCount > 0;
  }

  /** Highest charged-R2 weight (`[0, 1]`) present across live ribbon samples. */
  getChargeFactor(): number {
    return this.maxLiveCharge;
  }

  /** Returns a reusable zero-allocation snapshot of the preallocated buffers. */
  getMeshSnapshot(): RibbonMeshSnapshot {
    return this.snapshot;
  }

  /**
   * Constructs a canonical ForgeAX interleaved `MeshAsset` sharing this trail's
   * preallocated `vertices`, `indices`, and `aabb` buffers.
   */
  createMeshAsset(defaultMaterial?: AssetGuid): MeshAsset {
    return {
      kind: 'mesh',
      attributeStorage: 'interleaved',
      vertices: this.vertices,
      indices: this.indices,
      attributes: createInterleavedRibbonAttributes(),
      aabb: this.aabb,
      submeshes: [
        {
          indexOffset: 0,
          indexCount: Math.max(3, this.activeIndexCount),
          vertexCount: this.maxVertices,
          topology: 'triangle-list',
          materialSlot: 0,
        },
      ],
      materialSlots: [
        {
          slotName: KIT_MATERIAL_SLOTS.slashRibbon,
          ...(defaultMaterial === undefined ? {} : { defaultMaterial }),
        },
      ],
    };
  }

  private zeroVertices(): void {
    for (let v = 0; v < this.maxVertices; v += 1) {
      const o = v * RIBBON_VERTEX_STRIDE_FLOATS;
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
    this.snapshot.activeSampleCount = this.count;
    this.snapshot.activeVertexCount = this.activeVertexCount;
    this.snapshot.activeIndexCount = this.activeIndexCount;
    this.snapshot.visible = this.activeIndexCount > 0;
    this.snapshot.chargeFactor = this.maxLiveCharge;
  }
}
