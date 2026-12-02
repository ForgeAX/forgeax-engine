// parse-material.ts — FBX JSON POD to MaterialPod bridge (t40).

import type { MaterialPod } from '@forgeax/engine-types';

/** JSON shape emitted by binding.cc WriteMaterials for a single material. */
export interface FbxRawMaterial {
  readonly name?: string;
  readonly kind: 'stingray-pbs' | 'phong' | 'lambert' | 'fallback';
  readonly baseColor?: readonly [number, number, number];
  readonly diffuse?: readonly [number, number, number];
  readonly shininess?: number;
  readonly specular?: readonly [number, number, number];
  readonly stingrayProps?: {
    readonly baseColor?: readonly [number, number, number];
    readonly metallic?: number;
    readonly roughness?: number;
    readonly emissive?: readonly [number, number, number];
  };
}

function rgbOrDefault(rgb: readonly [number, number, number] | undefined) {
  return [rgb?.[0] ?? 0.5, rgb?.[1] ?? 0.5, rgb?.[2] ?? 0.5, 1] as const;
}

/** Parse a single FBX raw material JSON node into a MaterialPod. */
export function parseMaterial(raw: FbxRawMaterial): MaterialPod {
  if (raw.kind === 'stingray-pbs') {
    const sp = raw.stingrayProps ?? {};
    return {
      ...(raw.name !== undefined && { name: raw.name }),
      baseColorFactor: rgbOrDefault(sp.baseColor),
      metallicFactor: sp.metallic ?? 0,
      roughnessFactor: sp.roughness ?? 0.5,
    };
  }
  if (raw.kind === 'phong' || raw.kind === 'lambert') {
    const roughness =
      raw.kind === 'phong'
        ? Math.min(1, Math.max(0, 1 - Math.sqrt((raw.shininess ?? 100) / 100)))
        : 0.5;
    return {
      ...(raw.name !== undefined && { name: raw.name }),
      baseColorFactor: rgbOrDefault(raw.diffuse ?? raw.baseColor),
      metallicFactor: 0,
      roughnessFactor: roughness,
    };
  }
  return { baseColorFactor: [0.5, 0.5, 0.5, 1], metallicFactor: 0, roughnessFactor: 0.5 };
}
