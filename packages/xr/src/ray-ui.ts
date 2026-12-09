/**
 * 3D ray -> oriented `XrUiPanel` intersection producing normalized UV and
 * `@forgeax/engine/ui-blitz` logical viewport pixel coordinates (top-left origin).
 */
export interface XrRay3 {
  readonly origin: readonly [number, number, number];
  /** Normalized ray direction in world space. */
  readonly direction: readonly [number, number, number];
}

export interface XrUiPanelHitTarget {
  /** Column-major 4x4 world matrix (`GlobalTransform.world`) of the panel entity. */
  readonly worldMatrix: ArrayLike<number>;
  readonly widthMeters: number;
  readonly heightMeters: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly doubleSided?: boolean;
}

export interface XrUiPanelRayHit {
  readonly distance: number;
  /** Normalized [0, 1] horizontal coordinate (0 = left edge, 1 = right edge). */
  readonly u: number;
  /** Normalized [0, 1] vertical coordinate (0 = top edge, 1 = bottom edge). */
  readonly v: number;
  /** Logical pixel X for `ui.input` pointer events. */
  readonly logicalX: number;
  /** Logical pixel Y for `ui.input` pointer events. */
  readonly logicalY: number;
}

interface PanelFrameBasis {
  readonly ux: number;
  readonly uy: number;
  readonly uz: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly rLen: number;
  readonly yLen: number;
}

function extractPanelBasis(m: ArrayLike<number>): PanelFrameBasis | null {
  const rx = m[0] ?? 1;
  const ry = m[1] ?? 0;
  const rz = m[2] ?? 0;
  const rLen = Math.hypot(rx, ry, rz);
  if (!(rLen > 1e-6)) return null;
  const ux = rx / rLen;
  const uy = ry / rLen;
  const uz = rz / rLen;

  const yx = m[4] ?? 0;
  const yy = m[5] ?? 1;
  const yz = m[6] ?? 0;
  const yLen = Math.hypot(yx, yy, yz);
  if (!(yLen > 1e-6)) return null;
  const vx = yx / yLen;
  const vy = yy / yLen;
  const vz = yz / yLen;

  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const nLen = Math.hypot(nx, ny, nz);
  if (!(nLen > 1e-6)) return null;

  return {
    ux,
    uy,
    uz,
    vx,
    vy,
    vz,
    nx: nx / nLen,
    ny: ny / nLen,
    nz: nz / nLen,
    px: m[12] ?? 0,
    py: m[13] ?? 0,
    pz: m[14] ?? 0,
    rLen,
    yLen,
  };
}

/**
 * Intersects a 3D world ray with an `XrUiPanel` centered at its entity origin on
 * the local XY plane facing `+Z` (`+X` right, `+Y` up).
 */
export function intersectRayXrUiPanel(
  ray: XrRay3,
  panel: XrUiPanelHitTarget,
): XrUiPanelRayHit | null {
  if (!(panel.widthMeters > 0) || !(panel.heightMeters > 0)) return null;
  const basis = extractPanelBasis(panel.worldMatrix);
  if (!basis) return null;

  const dx = ray.direction[0];
  const dy = ray.direction[1];
  const dz = ray.direction[2];
  const denom = dx * basis.nx + dy * basis.ny + dz * basis.nz;
  if (Math.abs(denom) < 1e-6) return null;
  // Front-facing rays travel opposite to panel +Z normal (denom < 0).
  if (!panel.doubleSided && denom > 0) return null;

  const ox = basis.px - ray.origin[0];
  const oy = basis.py - ray.origin[1];
  const oz = basis.pz - ray.origin[2];
  const t = (ox * basis.nx + oy * basis.ny + oz * basis.nz) / denom;
  if (t < 0) return null;

  const hx = ray.origin[0] + dx * t - basis.px;
  const hy = ray.origin[1] + dy * t - basis.py;
  const hz = ray.origin[2] + dz * t - basis.pz;

  const localX = hx * basis.ux + hy * basis.uy + hz * basis.uz;
  const localY = hx * basis.vx + hy * basis.vy + hz * basis.vz;
  const halfW = panel.widthMeters * basis.rLen * 0.5;
  const halfH = panel.heightMeters * basis.yLen * 0.5;
  if (Math.abs(localX) > halfW || Math.abs(localY) > halfH) return null;

  const u = localX / (2 * halfW) + 0.5;
  // Flip Y so top edge (+halfH) maps to v = 0 (UI top-left origin).
  const v = 0.5 - localY / (2 * halfH);
  return {
    distance: t,
    u,
    v,
    logicalX: u * panel.pixelWidth,
    logicalY: v * panel.pixelHeight,
  };
}
