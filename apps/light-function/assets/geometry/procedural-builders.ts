import { createMeshBuilder } from '@forgeax/engine/geometry';
import type { AssetError, AssetGuid, MeshAsset, Result } from '@forgeax/engine/types';

export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

export interface BoxUVOptions {
  /** World meters per 1.0 UV tile (default 1.0 -> 1 UV unit = 1 meter). */
  readonly uvScale?: number;
  /** Offset added to U and V after scaling. */
  readonly uvOffset?: Vec2;
  /** Optional face skip flags to eliminate hidden coplanar faces and prevent z-fighting. */
  readonly skipFaces?: {
    readonly posX?: boolean;
    readonly negX?: boolean;
    readonly posY?: boolean;
    readonly negY?: boolean;
    readonly posZ?: boolean;
    readonly negZ?: boolean;
  };
}

/**
 * Pure CPU procedural geometry accumulator producing watertight, outward-wound
 * (CCW) triangle-list meshes with world-metric UVs and clean normals.
 *
 * Finalization delegates to `@forgeax/engine/geometry`'s `createMeshBuilder`,
 * which computes canonical per-vertex tangents (`computeTangentVec4`), packs
 * the interleaved vertex buffer, and derives the exact AABB.
 */
export class GeometryBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly indices: number[] = [];

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  addVertex(p: Vec3, n: Vec3, uv: Vec2): number {
    const idx = this.positions.length / 3;
    const nLen = Math.hypot(n[0], n[1], n[2]);
    const nx = nLen > 1e-8 ? n[0] / nLen : 0;
    const ny = nLen > 1e-8 ? n[1] / nLen : 1;
    const nz = nLen > 1e-8 ? n[2] / nLen : 0;
    this.positions.push(p[0], p[1], p[2]);
    this.normals.push(nx, ny, nz);
    this.uvs.push(uv[0], uv[1]);
    return idx;
  }

  /**
   * Push a triangle (a, b, c) with automatic CCW winding check against its
   * averaged vertex normal (or explicit reference normal). Guarantees zero
   * inside-out faces.
   */
  addTriangle(a: number, b: number, c: number, refNormal?: Vec3): void {
    const ax = this.positions[a * 3]!;
    const ay = this.positions[a * 3 + 1]!;
    const az = this.positions[a * 3 + 2]!;
    const bx = this.positions[b * 3]!;
    const by = this.positions[b * 3 + 1]!;
    const bz = this.positions[b * 3 + 2]!;
    const cx = this.positions[c * 3]!;
    const cy = this.positions[c * 3 + 1]!;
    const cz = this.positions[c * 3 + 2]!;

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;

    const fx = e1y * e2z - e1z * e2y;
    const fy = e1z * e2x - e1x * e2z;
    const fz = e1x * e2y - e1y * e2x;

    let rx: number;
    let ry: number;
    let rz: number;
    if (refNormal !== undefined) {
      rx = refNormal[0];
      ry = refNormal[1];
      rz = refNormal[2];
    } else {
      rx = this.normals[a * 3]! + this.normals[b * 3]! + this.normals[c * 3]!;
      ry = this.normals[a * 3 + 1]! + this.normals[b * 3 + 1]! + this.normals[c * 3 + 1]!;
      rz = this.normals[a * 3 + 2]! + this.normals[b * 3 + 2]! + this.normals[c * 3 + 2]!;
    }

    const dot = fx * rx + fy * ry + fz * rz;
    if (dot >= 0) {
      this.indices.push(a, b, c);
    } else {
      this.indices.push(a, c, b);
    }
  }

  /**
   * Push a flat-shaded triangle computing its exact face normal from (p0, p1, p2)
   * oriented along `outwardHint` (if provided).
   */
  addFlatTriangle(
    p0: Vec3,
    p1: Vec3,
    p2: Vec3,
    uv0: Vec2,
    uv1: Vec2,
    uv2: Vec2,
    outwardHint?: Vec3,
  ): void {
    const e1x = p1[0] - p0[0];
    const e1y = p1[1] - p0[1];
    const e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0];
    const e2y = p2[1] - p0[1];
    const e2z = p2[2] - p0[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-10) return;
    nx /= len;
    ny /= len;
    nz /= len;

    let flip = false;
    if (outwardHint !== undefined) {
      const d = nx * outwardHint[0] + ny * outwardHint[1] + nz * outwardHint[2];
      if (d < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
        flip = true;
      }
    }
    const n: Vec3 = [nx, ny, nz];
    const i0 = this.addVertex(p0, n, uv0);
    const i1 = this.addVertex(p1, n, uv1);
    const i2 = this.addVertex(p2, n, uv2);
    if (flip) {
      this.indices.push(i0, i2, i1);
    } else {
      this.indices.push(i0, i1, i2);
    }
  }

  /**
   * Push a flat-shaded quad `(p0, p1, p2, p3)` in perimeter order with outward
   * normal derived from `outwardNormal`.
   */
  addFlatQuad(
    p0: Vec3,
    p1: Vec3,
    p2: Vec3,
    p3: Vec3,
    outwardNormal: Vec3,
    uv0: Vec2,
    uv1: Vec2,
    uv2: Vec2,
    uv3: Vec2,
  ): void {
    const i0 = this.addVertex(p0, outwardNormal, uv0);
    const i1 = this.addVertex(p1, outwardNormal, uv1);
    const i2 = this.addVertex(p2, outwardNormal, uv2);
    const i3 = this.addVertex(p3, outwardNormal, uv3);
    this.addTriangle(i0, i1, i2, outwardNormal);
    this.addTriangle(i0, i2, i3, outwardNormal);
  }

  /**
   * Add an axis-aligned solid box spanning `[minX..maxX, minY..maxY, minZ..maxZ]`
   * with world-metric triplanar UVs so architectural surfaces tile seamlessly.
   */
  addBoxBounds(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    options: BoxUVOptions = {},
  ): void {
    if (maxX <= minX || maxY <= minY || maxZ <= minZ) return;
    const scale = options.uvScale ?? 1.0;
    const [uo, vo] = options.uvOffset ?? [0, 0];
    const skip = options.skipFaces ?? {};

    const u = (v: number) => v * scale + uo;
    const vTopDown = (v: number) => -v * scale + vo;

    // +Y top
    if (!skip.posY) {
      this.addFlatQuad(
        [minX, maxY, minZ],
        [minX, maxY, maxZ],
        [maxX, maxY, maxZ],
        [maxX, maxY, minZ],
        [0, 1, 0],
        [u(minX), u(minZ)],
        [u(minX), u(maxZ)],
        [u(maxX), u(maxZ)],
        [u(maxX), u(minZ)],
      );
    }
    // -Y bottom
    if (!skip.negY) {
      this.addFlatQuad(
        [minX, minY, maxZ],
        [minX, minY, minZ],
        [maxX, minY, minZ],
        [maxX, minY, maxZ],
        [0, -1, 0],
        [u(minX), u(maxZ)],
        [u(minX), u(minZ)],
        [u(maxX), u(minZ)],
        [u(maxX), u(maxZ)],
      );
    }
    // +Z front
    if (!skip.posZ) {
      this.addFlatQuad(
        [minX, minY, maxZ],
        [maxX, minY, maxZ],
        [maxX, maxY, maxZ],
        [minX, maxY, maxZ],
        [0, 0, 1],
        [u(minX), vTopDown(minY)],
        [u(maxX), vTopDown(minY)],
        [u(maxX), vTopDown(maxY)],
        [u(minX), vTopDown(maxY)],
      );
    }
    // -Z back
    if (!skip.negZ) {
      this.addFlatQuad(
        [maxX, minY, minZ],
        [minX, minY, minZ],
        [minX, maxY, minZ],
        [maxX, maxY, minZ],
        [0, 0, -1],
        [u(-maxX), vTopDown(minY)],
        [u(-minX), vTopDown(minY)],
        [u(-minX), vTopDown(maxY)],
        [u(-maxX), vTopDown(maxY)],
      );
    }
    // +X right
    if (!skip.posX) {
      this.addFlatQuad(
        [maxX, minY, maxZ],
        [maxX, minY, minZ],
        [maxX, maxY, minZ],
        [maxX, maxY, maxZ],
        [1, 0, 0],
        [u(-maxZ), vTopDown(minY)],
        [u(-minZ), vTopDown(minY)],
        [u(-minZ), vTopDown(maxY)],
        [u(-maxZ), vTopDown(maxY)],
      );
    }
    // -X left
    if (!skip.negX) {
      this.addFlatQuad(
        [minX, minY, minZ],
        [minX, minY, maxZ],
        [minX, maxY, maxZ],
        [minX, maxY, minZ],
        [-1, 0, 0],
        [u(minZ), vTopDown(minY)],
        [u(maxZ), vTopDown(minY)],
        [u(maxZ), vTopDown(maxY)],
        [u(minZ), vTopDown(maxY)],
      );
    }
  }

  /** Convenience centered box `(cx, cy, cz)` with `(sx, sy, sz)`. */
  addBoxCenter(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    options?: BoxUVOptions,
  ): void {
    this.addBoxBounds(
      cx - sx * 0.5,
      cy - sy * 0.5,
      cz - sz * 0.5,
      cx + sx * 0.5,
      cy + sy * 0.5,
      cz + sz * 0.5,
      options,
    );
  }

  /**
   * Add a box whose top perimeter edges are cleanly chamfered/beveled (great
   * for timber deck planks, stone plinths, coping caps, and museum pedestals).
   */
  addTopBeveledBox(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    bevel: number,
    options: BoxUVOptions = {},
  ): void {
    const b = Math.min(bevel, (maxX - minX) * 0.35, (maxZ - minZ) * 0.35, (maxY - minY) * 0.45);
    if (b <= 1e-5) {
      this.addBoxBounds(minX, minY, minZ, maxX, maxY, maxZ, options);
      return;
    }
    const scale = options.uvScale ?? 1.0;
    const [uo, vo] = options.uvOffset ?? [0, 0];
    const u = (x: number) => x * scale + uo;
    const v = (y: number) => -y * scale + vo;
    const midY = maxY - b;

    // Lower vertical walls + bottom
    this.addBoxBounds(minX, minY, minZ, maxX, midY, maxZ, {
      ...options,
      skipFaces: { ...(options.skipFaces ?? {}), posY: true },
    });

    const ix0 = minX + b;
    const ix1 = maxX - b;
    const iz0 = minZ + b;
    const iz1 = maxZ - b;

    // Inset top face
    if (!options.skipFaces?.posY) {
      this.addFlatQuad(
        [ix0, maxY, iz0],
        [ix0, maxY, iz1],
        [ix1, maxY, iz1],
        [ix1, maxY, iz0],
        [0, 1, 0],
        [u(ix0), u(iz0)],
        [u(ix0), u(iz1)],
        [u(ix1), u(iz1)],
        [u(ix1), u(iz0)],
      );
    }

    // 4 sloped bevel strips
    const s = Math.SQRT1_2;
    // +Z bevel
    this.addFlatQuad(
      [minX, midY, maxZ],
      [maxX, midY, maxZ],
      [ix1, maxY, iz1],
      [ix0, maxY, iz1],
      [0, s, s],
      [u(minX), v(midY)],
      [u(maxX), v(midY)],
      [u(ix1), v(maxY)],
      [u(ix0), v(maxY)],
    );
    // -Z bevel
    this.addFlatQuad(
      [maxX, midY, minZ],
      [minX, midY, minZ],
      [ix0, maxY, iz0],
      [ix1, maxY, iz0],
      [0, s, -s],
      [u(-maxX), v(midY)],
      [u(-minX), v(midY)],
      [u(-ix0), v(maxY)],
      [u(-ix1), v(maxY)],
    );
    // +X bevel
    this.addFlatQuad(
      [maxX, midY, maxZ],
      [maxX, midY, minZ],
      [ix1, maxY, iz0],
      [ix1, maxY, iz1],
      [s, s, 0],
      [u(-maxZ), v(midY)],
      [u(-minZ), v(midY)],
      [u(-iz0), v(maxY)],
      [u(-iz1), v(maxY)],
    );
    // -X bevel
    this.addFlatQuad(
      [minX, midY, minZ],
      [minX, midY, maxZ],
      [ix0, maxY, iz1],
      [ix0, maxY, iz0],
      [-s, s, 0],
      [u(minZ), v(midY)],
      [u(maxZ), v(midY)],
      [u(iz1), v(maxY)],
      [u(iz0), v(maxY)],
    );
  }

  /**
   * Add a vertical chamfered prism (4 corners cut by `chamfer`) spanning
   * `y ∈ [y0, y1]`, centered at `(cx, cz)`, with footprint `width × depth`.
   */
  addChamferedColumn(
    cx: number,
    cz: number,
    y0: number,
    y1: number,
    width: number,
    depth: number,
    chamfer: number,
    uvScale = 1.0,
    capTop = true,
    capBottom = true,
  ): void {
    const hw = width * 0.5;
    const hd = depth * 0.5;
    const c = Math.min(chamfer, hw * 0.48, hd * 0.48);
    // 8 vertices CCW when looking down from +Y (around Y axis: +X -> -Z -> -X -> +Z)
    const ring: Vec2[] = [
      [cx + hw - c, cz + hd],
      [cx + hw, cz + hd - c],
      [cx + hw, cz - hd + c],
      [cx + hw - c, cz - hd],
      [cx - hw + c, cz - hd],
      [cx - hw, cz - hd + c],
      [cx - hw, cz + hd - c],
      [cx - hw + c, cz + hd],
    ];
    this.addExtrudedPolygonXZ(ring, y0, y1, uvScale, capTop, capBottom);
  }

  /**
   * Extrude a convex CCW (looking from +Y) 2D polygon in XZ vertically from
   * `y0` to `y1`, emitting crisp flat-shaded vertical walls and optional caps.
   */
  addExtrudedPolygonXZ(
    ring: readonly Vec2[],
    y0: number,
    y1: number,
    uvScale = 1.0,
    capTop = true,
    capBottom = true,
  ): void {
    const n = ring.length;
    if (n < 3 || y1 <= y0) return;

    // Ensure CCW winding in XZ (signed area > 0 for +Y outward when viewed from +Y:
    // standard 2D area in (x, -z) is positive for CCW around +Y).
    let area2 = 0;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      area2 += a[0] * -b[1] - b[0] * -a[1];
    }
    const pts = area2 >= 0 ? ring : [...ring].reverse();

    let perim = 0;
    for (let i = 0; i < n; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % n]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const segLen = Math.hypot(dx, dz);
      if (segLen < 1e-8) continue;
      // Outward normal for CCW polygon in (x, -z): cross(edge, +Y) = (-dz, 0, dx)
      const nx = -dz / segLen;
      const nz = dx / segLen;
      this.addFlatQuad(
        [a[0], y0, a[1]],
        [b[0], y0, b[1]],
        [b[0], y1, b[1]],
        [a[0], y1, a[1]],
        [nx, 0, nz],
        [perim * uvScale, -y0 * uvScale],
        [(perim + segLen) * uvScale, -y0 * uvScale],
        [(perim + segLen) * uvScale, -y1 * uvScale],
        [perim * uvScale, -y1 * uvScale],
      );
      perim += segLen;
    }

    // Centroid for convex fan caps
    let cx = 0;
    let cz = 0;
    for (const p of pts) {
      cx += p[0];
      cz += p[1];
    }
    cx /= n;
    cz /= n;

    if (capTop) {
      const cIdx = this.addVertex([cx, y1, cz], [0, 1, 0], [cx * uvScale, cz * uvScale]);
      const ringIdx = pts.map((p) =>
        this.addVertex([p[0], y1, p[1]], [0, 1, 0], [p[0] * uvScale, p[1] * uvScale]),
      );
      for (let i = 0; i < n; i++) {
        this.addTriangle(cIdx, ringIdx[i]!, ringIdx[(i + 1) % n]!, [0, 1, 0]);
      }
    }
    if (capBottom) {
      const cIdx = this.addVertex([cx, y0, cz], [0, -1, 0], [cx * uvScale, cz * uvScale]);
      const ringIdx = pts.map((p) =>
        this.addVertex([p[0], y0, p[1]], [0, -1, 0], [p[0] * uvScale, p[1] * uvScale]),
      );
      for (let i = 0; i < n; i++) {
        this.addTriangle(cIdx, ringIdx[(i + 1) % n]!, ringIdx[i]!, [0, -1, 0]);
      }
    }
  }

  /**
   * Add a vertical cylinder or frustum along Y from `y0` to `y1`, centered at `(cx, cz)`.
   * Supports smooth or flat facets and optional caps.
   */
  addCylinderY(
    cx: number,
    cz: number,
    y0: number,
    y1: number,
    radiusBottom: number,
    radiusTop: number,
    radialSegments = 24,
    options: {
      readonly uvScale?: number;
      readonly flat?: boolean;
      readonly capTop?: boolean;
      readonly capBottom?: boolean;
    } = {},
  ): void {
    const height = y1 - y0;
    if (height <= 0 || (radiusBottom <= 0 && radiusTop <= 0)) return;
    const uvScale = options.uvScale ?? 1.0;
    const flat = options.flat ?? false;
    const capTop = (options.capTop ?? true) && radiusTop > 1e-6;
    const capBottom = (options.capBottom ?? true) && radiusBottom > 1e-6;
    const segs = Math.max(3, radialSegments | 0);
    const slope = (radiusBottom - radiusTop) / height;
    const avgCircum = Math.PI * (radiusBottom + radiusTop);

    if (flat) {
      for (let i = 0; i < segs; i++) {
        const t0 = (i / segs) * Math.PI * 2;
        const t1 = ((i + 1) / segs) * Math.PI * 2;
        const tm = (t0 + t1) * 0.5;
        const nLen = Math.hypot(Math.cos(tm), slope, Math.sin(tm)) || 1;
        const n: Vec3 = [Math.cos(tm) / nLen, slope / nLen, Math.sin(tm) / nLen];
        const p0: Vec3 = [cx + radiusBottom * Math.cos(t0), y0, cz + radiusBottom * Math.sin(t0)];
        const p1: Vec3 = [cx + radiusBottom * Math.cos(t1), y0, cz + radiusBottom * Math.sin(t1)];
        const p2: Vec3 = [cx + radiusTop * Math.cos(t1), y1, cz + radiusTop * Math.sin(t1)];
        const p3: Vec3 = [cx + radiusTop * Math.cos(t0), y1, cz + radiusTop * Math.sin(t0)];
        const u0 = (i / segs) * avgCircum * uvScale;
        const u1 = ((i + 1) / segs) * avgCircum * uvScale;
        this.addFlatQuad(
          p0,
          p1,
          p2,
          p3,
          n,
          [u0, -y0 * uvScale],
          [u1, -y0 * uvScale],
          [u1, -y1 * uvScale],
          [u0, -y1 * uvScale],
        );
      }
    } else {
      const start = this.vertexCount;
      for (let row = 0; row <= 1; row++) {
        const y = row === 0 ? y0 : y1;
        const r = row === 0 ? radiusBottom : radiusTop;
        for (let i = 0; i <= segs; i++) {
          const frac = i / segs;
          const theta = frac * Math.PI * 2;
          const c = Math.cos(theta);
          const s = Math.sin(theta);
          const nLen = Math.hypot(c, slope, s) || 1;
          this.addVertex(
            [cx + r * c, y, cz + r * s],
            [c / nLen, slope / nLen, s / nLen],
            [frac * avgCircum * uvScale, -y * uvScale],
          );
        }
      }
      const stride = segs + 1;
      for (let i = 0; i < segs; i++) {
        const a = start + i;
        const b = start + i + 1;
        const c = start + stride + i + 1;
        const d = start + stride + i;
        this.addTriangle(a, d, c);
        this.addTriangle(a, c, b);
      }
    }

    this.addCylinderYCap(capTop, cx, cz, y1, radiusTop, segs, uvScale, 1);
    this.addCylinderYCap(capBottom, cx, cz, y0, radiusBottom, segs, uvScale, -1);
  }

  private addCylinderYCap(
    enabled: boolean,
    cx: number,
    cz: number,
    y: number,
    radius: number,
    segs: number,
    uvScale: number,
    normalY: 1 | -1,
  ): void {
    if (!enabled) return;
    const normal: Vec3 = [0, normalY, 0];
    const center = this.addVertex([cx, y, cz], normal, [0.5, 0.5]);
    const ring: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      ring.push(
        this.addVertex(
          [cx + radius * c, y, cz + radius * s],
          normal,
          [0.5 + radius * c * uvScale, 0.5 + radius * s * uvScale],
        ),
      );
    }
    for (let i = 0; i < segs; i++) {
      const current = ring[i]!;
      const next = ring[i + 1]!;
      if (normalY === 1) {
        this.addTriangle(center, next, current, normal);
      } else {
        this.addTriangle(center, current, next, normal);
      }
    }
  }

  /**
   * Add a cylinder/frustum along the Z axis from `z0` to `z1`, centered at `(cx, cy)`.
   * Ideal for spotlights, lens housings, and directional pointer arrows.
   */
  addCylinderZ(
    cx: number,
    cy: number,
    z0: number,
    z1: number,
    radius0: number,
    radius1: number,
    radialSegments = 20,
    cap0 = true,
    cap1 = true,
  ): void {
    const length = z1 - z0;
    if (length <= 0 || (radius0 <= 0 && radius1 <= 0)) return;
    const segs = Math.max(3, radialSegments | 0);
    const slope = (radius0 - radius1) / length;
    const start = this.vertexCount;
    for (let row = 0; row <= 1; row++) {
      const z = row === 0 ? z0 : z1;
      const r = row === 0 ? radius0 : radius1;
      for (let i = 0; i <= segs; i++) {
        const frac = i / segs;
        const theta = frac * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const nLen = Math.hypot(c, s, slope) || 1;
        this.addVertex(
          [cx + r * c, cy + r * s, z],
          [c / nLen, s / nLen, slope / nLen],
          [frac, row],
        );
      }
    }
    const stride = segs + 1;
    for (let i = 0; i < segs; i++) {
      const a = start + i;
      const b = start + i + 1;
      const c = start + stride + i + 1;
      const d = start + stride + i;
      this.addTriangle(a, b, c);
      this.addTriangle(a, c, d);
    }

    if (cap0 && radius0 > 1e-6) {
      const cIdx = this.addVertex([cx, cy, z0], [0, 0, -1], [0.5, 0.5]);
      const ring: number[] = [];
      for (let i = 0; i <= segs; i++) {
        const theta = (i / segs) * Math.PI * 2;
        ring.push(
          this.addVertex(
            [cx + radius0 * Math.cos(theta), cy + radius0 * Math.sin(theta), z0],
            [0, 0, -1],
            [0.5 + 0.5 * Math.cos(theta), 0.5 + 0.5 * Math.sin(theta)],
          ),
        );
      }
      for (let i = 0; i < segs; i++) {
        this.addTriangle(cIdx, ring[i + 1]!, ring[i]!, [0, 0, -1]);
      }
    }
    if (cap1 && radius1 > 1e-6) {
      const cIdx = this.addVertex([cx, cy, z1], [0, 0, 1], [0.5, 0.5]);
      const ring: number[] = [];
      for (let i = 0; i <= segs; i++) {
        const theta = (i / segs) * Math.PI * 2;
        ring.push(
          this.addVertex(
            [cx + radius1 * Math.cos(theta), cy + radius1 * Math.sin(theta), z1],
            [0, 0, 1],
            [0.5 + 0.5 * Math.cos(theta), 0.5 + 0.5 * Math.sin(theta)],
          ),
        );
      }
      for (let i = 0; i < segs; i++) {
        this.addTriangle(cIdx, ring[i]!, ring[i + 1]!, [0, 0, 1]);
      }
    }
  }

  /**
   * Add a smooth UV sphere centered at `(cx, cy, cz)`.
   */
  addSphere(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    widthSegments = 36,
    heightSegments = 24,
  ): void {
    const ws = Math.max(6, widthSegments | 0);
    const hs = Math.max(4, heightSegments | 0);
    const start = this.vertexCount;
    for (let iy = 0; iy <= hs; iy++) {
      const v = iy / hs;
      const phi = v * Math.PI;
      const sinP = Math.sin(phi);
      const cosP = Math.cos(phi);
      for (let ix = 0; ix <= ws; ix++) {
        const u = ix / ws;
        const theta = u * Math.PI * 2;
        const nx = -Math.cos(theta) * sinP;
        const ny = cosP;
        const nz = Math.sin(theta) * sinP;
        this.addVertex([cx + radius * nx, cy + radius * ny, cz + radius * nz], [nx, ny, nz], [u, v]);
      }
    }
    const stride = ws + 1;
    for (let iy = 0; iy < hs; iy++) {
      for (let ix = 0; ix < ws; ix++) {
        const a = start + iy * stride + ix;
        const b = a + 1;
        const c = a + stride + 1;
        const d = a + stride;
        if (iy > 0) this.addTriangle(a, d, b);
        if (iy < hs - 1) this.addTriangle(b, d, c);
      }
    }
  }

  /**
   * Revolve a `(radius, y)` profile around Y centered at `(cx, cz)`.
   * Points should progress along the profile cleanly; outward normal is computed
   * from profile tangent (bottom-to-top -> outward; top-to-bottom -> inward,
   * ideal for hollow vessel interiors!).
   */
  addLatheY(
    cx: number,
    cz: number,
    profile: readonly Vec2[],
    radialSegments = 40,
    uvScale = 1.0,
  ): void {
    if (profile.length < 2) return;
    const segs = Math.max(6, radialSegments | 0);
    const arcLengths: number[] = [0];
    for (let i = 1; i < profile.length; i++) {
      const prev = profile[i - 1]!;
      const curr = profile[i]!;
      arcLengths.push(arcLengths[i - 1]! + Math.hypot(curr[0] - prev[0], curr[1] - prev[1]));
    }
    const start = this.vertexCount;
    for (let row = 0; row < profile.length; row++) {
      const [r, y] = profile[row]!;
      const prev = profile[Math.max(0, row - 1)]!;
      const next = profile[Math.min(profile.length - 1, row + 1)]!;
      const dr = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.hypot(dr, dy) || 1;
      // Tangent along profile = (dr, dy). Outward normal when going bottom->top (dy>0) is (dy, -dr).
      const nr = dy / len;
      const ny = -dr / len;
      const v = arcLengths[row]! * uvScale;
      const ringCircum = Math.max(0.25, 2 * Math.PI * r);
      for (let col = 0; col <= segs; col++) {
        const u = col / segs;
        const theta = u * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        this.addVertex([cx + r * c, y, cz + r * s], [nr * c, ny, nr * s], [u * ringCircum * uvScale, v]);
      }
    }
    const stride = segs + 1;
    for (let row = 0; row < profile.length - 1; row++) {
      const [r0] = profile[row]!;
      const [r1] = profile[row + 1]!;
      for (let col = 0; col < segs; col++) {
        const a = start + row * stride + col;
        const b = a + 1;
        const c = a + stride + 1;
        const d = a + stride;
        if (r0 > 1e-6) this.addTriangle(a, d, b);
        if (r1 > 1e-6) this.addTriangle(b, d, c);
      }
    }
  }

  /**
   * Add a smooth torus centered at `(cx, cy, cz)`, lying in the chosen plane
   * (`'xy'`, `'xz'`, or `'yz'`).
   */
  addTorus(
    cx: number,
    cy: number,
    cz: number,
    majorRadius: number,
    tubeRadius: number,
    plane: 'xy' | 'xz' | 'yz' = 'xz',
    tubularSegments = 48,
    radialSegments = 24,
  ): void {
    const ts = Math.max(8, tubularSegments | 0);
    const rs = Math.max(6, radialSegments | 0);
    const start = this.vertexCount;
    for (let j = 0; j <= rs; j++) {
      const v = j / rs;
      const phi = v * Math.PI * 2;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);
      for (let i = 0; i <= ts; i++) {
        const u = i / ts;
        const theta = u * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        const radial = majorRadius + tubeRadius * cosP;
        const aPos = radial * cosT;
        const bPos = radial * sinT;
        const cPos = tubeRadius * sinP;
        const aN = cosP * cosT;
        const bN = cosP * sinT;
        const cN = sinP;

        let p: Vec3;
        let n: Vec3;
        if (plane === 'xz') {
          p = [cx + aPos, cy + cPos, cz + bPos];
          n = [aN, cN, bN];
        } else if (plane === 'xy') {
          p = [cx + aPos, cy + bPos, cz + cPos];
          n = [aN, bN, cN];
        } else {
          p = [cx + cPos, cy + aPos, cz + bPos];
          n = [cN, aN, bN];
        }
        this.addVertex(p, n, [u * 4, v * 2]);
      }
    }
    const stride = ts + 1;
    for (let j = 0; j < rs; j++) {
      for (let i = 0; i < ts; i++) {
        const a = start + j * stride + i;
        const b = a + 1;
        const c = a + stride + 1;
        const d = a + stride;
        this.addTriangle(a, b, c);
        this.addTriangle(a, c, d);
      }
    }
  }

  /**
   * Add a machined chamfered rectangular-section ring (gimbal ring, lantern crown,
   * architectural collar) lying in the chosen plane centered at `(cx, cy, cz)`.
   */
  addMachinedRing(
    cx: number,
    cy: number,
    cz: number,
    meanRadius: number,
    radialThickness: number,
    axialDepth: number,
    bevel: number,
    plane: 'xy' | 'xz' | 'yz' = 'xy',
    segments = 48,
  ): void {
    const rOut = meanRadius + radialThickness * 0.5;
    const rIn = Math.max(0.01, meanRadius - radialThickness * 0.5);
    const hz = axialDepth * 0.5;
    const b = Math.min(bevel, radialThickness * 0.3, axialDepth * 0.3);

    // 8-point chamfered rectangle cross-section in (radial, axial) space, CCW
    const section: Vec2[] = [
      [rOut - b, -hz],
      [rOut, -hz + b],
      [rOut, hz - b],
      [rOut - b, hz],
      [rIn + b, hz],
      [rIn, hz - b],
      [rIn, -hz + b],
      [rIn + b, -hz],
    ];
    const segs = Math.max(6, segments | 0);
    const mapPoint = (r: number, z: number, theta: number): Vec3 => {
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      if (plane === 'xy') return [cx + r * c, cy + r * s, cz + z];
      if (plane === 'xz') return [cx + r * c, cy + z, cz + r * s];
      return [cx + z, cy + r * c, cz + r * s];
    };
    const mapNormal = (nr: number, nz: number, theta: number): Vec3 => {
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      if (plane === 'xy') return [nr * c, nr * s, nz];
      if (plane === 'xz') return [nr * c, nz, nr * s];
      return [nz, nr * c, nr * s];
    };

    const m = section.length;
    for (let si = 0; si < m; si++) {
      const pA = section[si]!;
      const pB = section[(si + 1) % m]!;
      const dr = pB[0] - pA[0];
      const dz = pB[1] - pA[1];
      const segLen = Math.hypot(dr, dz) || 1;
      // Outward normal of CCW 2D section in (r, z): (dz, -dr)
      const nr = dz / segLen;
      const nz = -dr / segLen;

      const start = this.vertexCount;
      for (let i = 0; i <= segs; i++) {
        const u = i / segs;
        const theta = u * Math.PI * 2;
        this.addVertex(mapPoint(pA[0], pA[1], theta), mapNormal(nr, nz, theta), [u * 4, si / m]);
        this.addVertex(mapPoint(pB[0], pB[1], theta), mapNormal(nr, nz, theta), [u * 4, (si + 1) / m]);
      }
      for (let i = 0; i < segs; i++) {
        const a0 = start + i * 2;
        const b0 = a0 + 1;
        const a1 = a0 + 2;
        const b1 = a0 + 3;
        this.addTriangle(a0, a1, b1);
        this.addTriangle(a0, b1, b0);
      }
    }
  }

  /**
   * Add a slender cylindrical strut between two arbitrary 3D points `p0` and `p1`.
   */
  addStrut(p0: Vec3, p1: Vec3, radius0: number, radius1 = radius0, sides = 8): void {
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const dz = p1[2] - p0[2];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) return;
    const tx = dx / len;
    const ty = dy / len;
    const tz = dz / len;

    // Build orthonormal basis (u, v, t)
    const ref: Vec3 = Math.abs(ty) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = ty * ref[2] - tz * ref[1];
    let uy = tz * ref[0] - tx * ref[2];
    let uz = tx * ref[1] - ty * ref[0];
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
    const vx = ty * uz - tz * uy;
    const vy = tz * ux - tx * uz;
    const vz = tx * uy - ty * ux;

    const segs = Math.max(4, sides | 0);
    const start = this.vertexCount;
    for (let row = 0; row <= 1; row++) {
      const p = row === 0 ? p0 : p1;
      const r = row === 0 ? radius0 : radius1;
      for (let i = 0; i <= segs; i++) {
        const theta = (i / segs) * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const nx = ux * c + vx * s;
        const ny = uy * c + vy * s;
        const nz = uz * c + vz * s;
        this.addVertex([p[0] + r * nx, p[1] + r * ny, p[2] + r * nz], [nx, ny, nz], [i / segs, row * len]);
      }
    }
    const stride = segs + 1;
    for (let i = 0; i < segs; i++) {
      const a = start + i;
      const b = a + 1;
      const c = a + stride + 1;
      const d = a + stride;
      this.addTriangle(a, b, c);
      this.addTriangle(a, c, d);
    }
  }

  /**
   * Add a flat-shaded faceted boulder or foliage crown by perturbing a subdivided
   * icosahedron deterministically and flattening its underside at `minY`.
   */
  addFacetedBlob(
    cx: number,
    cy: number,
    cz: number,
    scaleX: number,
    scaleY: number,
    scaleZ: number,
    seed: number,
    roughness = 0.24,
    flattenBottomY?: number,
  ): void {
    const phi = (1 + Math.sqrt(5)) / 2;
    const baseVerts: Vec3[] = [
      [-1, phi, 0],
      [1, phi, 0],
      [-1, -phi, 0],
      [1, -phi, 0],
      [0, -1, phi],
      [0, 1, phi],
      [0, -1, -phi],
      [0, 1, -phi],
      [phi, 0, -1],
      [phi, 0, 1],
      [-phi, 0, -1],
      [-phi, 0, 1],
    ];

    const baseFaces: readonly (readonly [number, number, number])[] = [
      [0, 11, 5],
      [0, 5, 1],
      [0, 1, 7],
      [0, 7, 10],
      [0, 10, 11],
      [1, 5, 9],
      [5, 11, 4],
      [11, 10, 2],
      [10, 7, 6],
      [7, 1, 8],
      [3, 9, 4],
      [3, 4, 2],
      [3, 2, 6],
      [3, 6, 8],
      [3, 8, 9],
      [4, 9, 5],
      [2, 4, 11],
      [6, 2, 10],
      [8, 6, 7],
      [9, 8, 1],
    ];

    // Subdivide once (80 crisp stone/foliage facets)
    const verts = baseVerts.map(([x, y, z]): Vec3 => {
      const length = Math.hypot(x, y, z);
      return [x / length, y / length, z / length];
    });
    const midCache = new Map<string, number>();
    const mid = (a: number, b: number): number => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const found = midCache.get(key);
      if (found !== undefined) return found;
      const va = verts[a]!;
      const vb = verts[b]!;
      const mx = va[0] + vb[0];
      const my = va[1] + vb[1];
      const mz = va[2] + vb[2];
      const l = Math.hypot(mx, my, mz) || 1;
      const idx = verts.length;
      verts.push([mx / l, my / l, mz / l]);
      midCache.set(key, idx);
      return idx;
    };

    const faces: (readonly [number, number, number])[] = [];
    for (const [a, b, c] of baseFaces) {
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      faces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }

    const displaced: Vec3[] = verts.map(([nx, ny, nz]) => {
      const wave =
        Math.sin(nx * 3.7 + seed * 1.9) * Math.cos(ny * 4.1 - seed * 0.7) +
        0.5 * Math.sin(nz * 5.3 + seed * 2.3);
      const factor = 1 + wave * roughness;
      let px = cx + nx * scaleX * factor;
      let py = cy + ny * scaleY * factor;
      let pz = cz + nz * scaleZ * factor;
      if (flattenBottomY !== undefined && py < flattenBottomY) {
        py = flattenBottomY;
      }
      return [px, py, pz];
    });

    const uvOf = (p: Vec3): Vec2 => [
      (p[0] - cx) * 0.75 + 0.5,
      (p[2] - cz) * 0.75 + (p[1] - cy) * 0.5 + 0.5,
    ];

    for (const [a, b, c] of faces) {
      const pa = displaced[a]!;
      const pb = displaced[b]!;
      const pc = displaced[c]!;
      const hint: Vec3 = [
        (pa[0] + pb[0] + pc[0]) / 3 - cx,
        (pa[1] + pb[1] + pc[1]) / 3 - cy,
        (pa[2] + pb[2] + pc[2]) / 3 - cz,
      ];
      this.addFlatTriangle(pa, pb, pc, uvOf(pa), uvOf(pb), uvOf(pc), hint);
    }
  }

  /**
   * Finalize into a validated ForgeaX `MeshAsset` with canonical tangents,
   * interleaved vertex storage, exact AABB, and default material slot.
   */
  build(material: AssetGuid, sourceKey: string): Result<MeshAsset, AssetError> {
    return createMeshBuilder({
      attributes: {
        position: new Float32Array(this.positions),
        normal: new Float32Array(this.normals),
        uv: new Float32Array(this.uvs),
      },
      indices: new Uint32Array(this.indices),
      materialSlots: [
        {
          slotName: 'surface',
          sourceKey,
          defaultMaterial: material,
        },
      ],
    }).build();
  }
}

/** Unwrap helper for build-time procedural meshes so pack assembly stays clean. */
export function unwrapMesh(result: Result<MeshAsset, AssetError>, label: string): MeshAsset {
  if (!result.ok) {
    throw new Error(`Failed to build procedural mesh "${label}": ${result.error.message}`);
  }
  return result.value;
}
