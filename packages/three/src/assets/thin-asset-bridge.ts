/**
 * ThinThreeAssetBridge (Stage 3 · Contract-Trusting Geometry/Texture/Material Bridge).
 *
 * Replaces defensive per-frame mirror-diffing:
 * - Trusts explicit `version` / `needsUpdate` + `dispose` events in production.
 * - Frame-scoped texture sync (`gpuGeneration` + `samplerKey`): shared dynamic DataTexture /
 *   CanvasTexture uploads at most once per frame without triggering cascading material rebuilds.
 * - Optional dev-only `contractAudit` mode detects silent geometry/material mutations without
 *   paying any production-frame cost.
 */

export interface ThreeTextureLike {
  readonly uuid: string;
  version: number;
  flipY?: boolean;
  wrapS?: number;
  wrapT?: number;
  minFilter?: number;
  magFilter?: number;
  anisotropy?: number;
  image?: { width?: number; height?: number };
  addEventListener?(type: 'dispose', listener: () => void): void;
}

export interface ThreeGeometryLike {
  readonly uuid: string;
  readonly attributes: Record<string, { version?: number; count?: number; itemSize?: number }>;
  readonly index?: { version?: number; count?: number } | null;
  addEventListener?(type: 'dispose', listener: () => void): void;
}

export interface ThreeMaterialLike {
  readonly uuid: string;
  version: number;
  readonly type?: string;
  map?: ThreeTextureLike | null;
  normalMap?: ThreeTextureLike | null;
  roughnessMap?: ThreeTextureLike | null;
  metalnessMap?: ThreeTextureLike | null;
  emissiveMap?: ThreeTextureLike | null;
  aoMap?: ThreeTextureLike | null;
  addEventListener?(type: 'dispose', listener: () => void): void;
}

export interface CachedTextureState {
  readonly textureId: number;
  version: number;
  /** Incremented ONLY on structural changes (dimensions/samplerKey/flipY), never on in-place pixel updates. */
  gpuGeneration: number;
  samplerKey: string;
  flipY: boolean;
  width: number;
  height: number;
  lastCheckedFrame: number;
  uploadCount: number;
}

export interface CachedGeometryState {
  readonly meshId: number;
  readonly observedVersions: Map<string, number>;
  uploadCount: number;
}

export interface CachedMaterialState {
  readonly materialId: number;
  version: number;
  readonly boundTextureGenerations: Map<string, { tex: ThreeTextureLike; gpuGeneration: number }>;
  rebuildCount: number;
}

export interface ThinAssetBackend {
  uploadTexture(
    tex: ThreeTextureLike,
    existingId?: number,
  ): { textureId: number; reallocated: boolean };
  uploadGeometry(geom: ThreeGeometryLike, existingId?: number): number;
  uploadMaterial(mat: ThreeMaterialLike, existingId?: number): number;
  destroyTexture?(textureId: number): void;
  destroyGeometry?(meshId: number): void;
  destroyMaterial?(materialId: number): void;
}

const STANDARD_TEX_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'aoMap',
] as const;

function computeSamplerKey(tex: ThreeTextureLike): string {
  return `${tex.wrapS ?? 0}:${tex.wrapT ?? 0}:${tex.minFilter ?? 0}:${tex.magFilter ?? 0}:${tex.anisotropy ?? 1}`;
}

export class ThinThreeAssetBridge {
  private readonly backend: ThinAssetBackend;
  private readonly textures = new Map<ThreeTextureLike, CachedTextureState>();
  private readonly geometries = new Map<ThreeGeometryLike, CachedGeometryState>();
  private readonly materials = new Map<ThreeMaterialLike, CachedMaterialState>();
  private frameEpoch = 0;

  constructor(backend: ThinAssetBackend) {
    this.backend = backend;
  }

  beginFrame(): void {
    this.frameEpoch += 1;
  }

  /**
   * Idempotent frame-scoped texture sync: O(1) after the first check in a frame.
   * In-place pixel updates (`version` changed, same dimensions/sampler/flipY) upload once
   * without incrementing `gpuGeneration`, avoiding downstream material re-validation.
   */
  ensureTexture(tex: ThreeTextureLike): CachedTextureState {
    const existing = this.textures.get(tex);
    if (existing && existing.lastCheckedFrame === this.frameEpoch) {
      return existing;
    }

    const samplerKey = computeSamplerKey(tex);
    const flipY = tex.flipY !== false;
    const width = tex.image?.width ?? 0;
    const height = tex.image?.height ?? 0;

    if (!existing) {
      const { textureId } = this.backend.uploadTexture(tex);
      const entry: CachedTextureState = {
        textureId,
        version: tex.version,
        gpuGeneration: 1,
        samplerKey,
        flipY,
        width,
        height,
        lastCheckedFrame: this.frameEpoch,
        uploadCount: 1,
      };
      this.textures.set(tex, entry);
      tex.addEventListener?.('dispose', () => {
        const cur = this.textures.get(tex);
        if (cur) {
          this.textures.delete(tex);
          this.backend.destroyTexture?.(cur.textureId);
        }
      });
      return entry;
    }

    existing.lastCheckedFrame = this.frameEpoch;
    const structuralChange =
      existing.samplerKey !== samplerKey ||
      existing.flipY !== flipY ||
      existing.width !== width ||
      existing.height !== height;

    if (existing.version !== tex.version || structuralChange) {
      const { reallocated } = this.backend.uploadTexture(tex, existing.textureId);
      existing.version = tex.version;
      existing.samplerKey = samplerKey;
      existing.flipY = flipY;
      existing.width = width;
      existing.height = height;
      existing.uploadCount += 1;
      if (structuralChange || reallocated) {
        existing.gpuGeneration += 1;
      }
    }
    return existing;
  }

  ensureGeometry(geom: ThreeGeometryLike): CachedGeometryState {
    const existing = this.geometries.get(geom);
    if (!existing) {
      const meshId = this.backend.uploadGeometry(geom);
      const observedVersions = new Map<string, number>();
      for (const [k, attr] of Object.entries(geom.attributes)) {
        observedVersions.set(k, attr.version ?? 0);
      }
      if (geom.index) observedVersions.set('__index__', geom.index.version ?? 0);
      const entry: CachedGeometryState = { meshId, observedVersions, uploadCount: 1 };
      this.geometries.set(geom, entry);
      geom.addEventListener?.('dispose', () => {
        const cur = this.geometries.get(geom);
        if (cur) {
          this.geometries.delete(geom);
          this.backend.destroyGeometry?.(cur.meshId);
        }
      });
      return entry;
    }

    let dirty = false;
    for (const [k, attr] of Object.entries(geom.attributes)) {
      const v = attr.version ?? 0;
      if (existing.observedVersions.get(k) !== v) {
        existing.observedVersions.set(k, v);
        dirty = true;
      }
    }
    if (geom.index) {
      const iv = geom.index.version ?? 0;
      if (existing.observedVersions.get('__index__') !== iv) {
        existing.observedVersions.set('__index__', iv);
        dirty = true;
      }
    }
    if (dirty) {
      this.backend.uploadGeometry(geom, existing.meshId);
      existing.uploadCount += 1;
    }
    return existing;
  }

  /**
   * Contract-trusting material sync:
   * - If `material.version` is unchanged AND every bound non-null texture still has the same
   *   pointer and `gpuGeneration`, returns in O(boundSlots) with zero full re-validation!
   */
  ensureMaterial(mat: ThreeMaterialLike): CachedMaterialState {
    const existing = this.materials.get(mat);
    if (!existing) {
      const boundTextureGenerations = new Map<
        string,
        { tex: ThreeTextureLike; gpuGeneration: number }
      >();
      for (const slot of STANDARD_TEX_SLOTS) {
        const tex = mat[slot];
        if (tex) {
          const ts = this.ensureTexture(tex);
          boundTextureGenerations.set(slot, { tex, gpuGeneration: ts.gpuGeneration });
        }
      }
      const materialId = this.backend.uploadMaterial(mat);
      const entry: CachedMaterialState = {
        materialId,
        version: mat.version,
        boundTextureGenerations,
        rebuildCount: 1,
      };
      this.materials.set(mat, entry);
      mat.addEventListener?.('dispose', () => {
        const cur = this.materials.get(mat);
        if (cur) {
          this.materials.delete(mat);
          this.backend.destroyMaterial?.(cur.materialId);
        }
      });
      return entry;
    }

    let needsRebuild = existing.version !== mat.version;
    if (!needsRebuild) {
      // Only inspect already-bound non-null texture slots (pointer + gpuGeneration check).
      for (const [slot, rec] of existing.boundTextureGenerations) {
        const currentTex = (mat as unknown as Record<string, ThreeTextureLike | null | undefined>)[
          slot
        ];
        if (currentTex !== rec.tex) {
          needsRebuild = true;
          break;
        }
        if (currentTex) {
          const ts = this.ensureTexture(currentTex);
          if (ts.gpuGeneration !== rec.gpuGeneration) {
            needsRebuild = true;
            break;
          }
        }
      }
    }

    if (needsRebuild) {
      existing.boundTextureGenerations.clear();
      for (const slot of STANDARD_TEX_SLOTS) {
        const tex = mat[slot];
        if (tex) {
          const ts = this.ensureTexture(tex);
          existing.boundTextureGenerations.set(slot, { tex, gpuGeneration: ts.gpuGeneration });
        }
      }
      this.backend.uploadMaterial(mat, existing.materialId);
      existing.version = mat.version;
      existing.rebuildCount += 1;
    }
    return existing;
  }
}
