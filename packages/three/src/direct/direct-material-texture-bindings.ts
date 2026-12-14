import type { Texture } from 'three/src/Three.Core.js';
import { filteredEnvironmentSource } from '../environment-source';
import type { DirectMatEnvSetupLike } from './direct-asset-cache-gc';
import type {
  BoundMaterialTexture,
  MaterialTextures,
  ThreeMaterialLike,
} from './direct-material-packing';
import { type DirectNodeSurfacePlan, FLAT_DYN_AUX_TEX_ONLY } from './direct-node-surface';
import type { DirectTextureEntry } from './direct-texture-packing';

export function buildBoundMaterialTextures(
  m: ThreeMaterialLike,
  textures: MaterialTextures,
  tslPlan: DirectNodeSurfacePlan | undefined,
  tslTexRefs: readonly (Texture | undefined)[] | undefined,
  matEnv: DirectMatEnvSetupLike | undefined,
  textureCache: WeakMap<Texture, DirectTextureEntry>,
): readonly BoundMaterialTexture[] | undefined {
  let list: BoundMaterialTexture[] | undefined;
  const matRec = m as unknown as Record<string, unknown>;
  const pushTex = (
    tex: Texture | null | undefined,
    isPrimaryMap: boolean,
    refOwner?: Record<string, unknown>,
    refProp?: string,
  ): void => {
    if (tex == null) return;
    const trackOwner =
      refOwner !== undefined && refProp !== undefined && refOwner[refProp] === tex
        ? refOwner
        : undefined;
    const trackProp = trackOwner !== undefined ? refProp : undefined;
    if (list !== undefined) {
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (
          item !== undefined &&
          item.tex === tex &&
          item.envSrc === undefined &&
          item.refOwner === trackOwner &&
          item.refProp === trackProp
        ) {
          return;
        }
      }
    } else {
      list = [];
    }
    list.push({
      tex,
      version: tex.version,
      gpuGen: textureCache.get(tex)?.gpuGeneration ?? 0,
      isPrimaryMap,
      flipY: tex.flipY === true,
      ...(trackOwner === undefined ? {} : { refOwner: trackOwner, refProp: trackProp }),
    });
  };
  const pushEnv = (envTex: Texture | null | undefined): void => {
    if (envTex == null) return;
    if (list === undefined) list = [];
    list.push({
      tex: envTex,
      version: envTex.version,
      gpuGen: 0,
      isPrimaryMap: false,
      flipY: false,
      envSrc: filteredEnvironmentSource(envTex) ?? envTex,
      ...(m.envMap === envTex ? { refOwner: matRec, refProp: 'envMap' } : {}),
    });
  };

  pushTex(textures.mapTex?.source, true, matRec, 'map');
  pushTex(textures.normTex?.source, false, matRec, 'normalMap');
  const mrSrc = textures.mrTex?.source;
  if (mrSrc !== undefined) {
    pushTex(mrSrc, false, matRec, m.roughnessMap === mrSrc ? 'roughnessMap' : 'metalnessMap');
  }
  pushTex(textures.emTex?.source, false, matRec, 'emissiveMap');
  pushTex(textures.aoTex?.source, false, matRec, 'aoMap');
  if (tslTexRefs !== undefined) {
    const bindings = tslPlan?.textureBindings;
    if (bindings !== undefined) {
      for (let i = 0; i < bindings.length; i++) {
        const tb = bindings[i];
        if (tb === undefined) continue;
        const t = tslTexRefs[tb.slot];
        if (t === undefined) continue;
        if (tb.materialRef !== undefined) {
          const owner = (tb.materialRef.explicitMaterial ?? m) as unknown as Record<
            string,
            unknown
          >;
          let matchedProp: string | undefined;
          for (let p = 0; p < tb.materialRef.properties.length; p++) {
            const prop = tb.materialRef.properties[p];
            if (prop !== undefined && owner[prop] === t) {
              matchedProp = prop;
              break;
            }
          }
          pushTex(t, t === m.map, owner, matchedProp);
        } else if (
          tb.textureNode !== undefined &&
          tb.reflectorBase === undefined &&
          tb.viewportKind === undefined
        ) {
          pushTex(t, t === m.map, tb.textureNode as unknown as Record<string, unknown>, 'value');
        } else {
          pushTex(t, t === m.map);
        }
      }
    } else {
      for (let i = 0; i < tslTexRefs.length; i++) {
        const t = tslTexRefs[i];
        if (t !== undefined) pushTex(t, t === m.map);
      }
    }
  }
  if (matEnv !== undefined) {
    pushEnv(matEnv.envMap);
    pushTex(matEnv.specIntensityMap, false, matRec, 'specularIntensityMap');
    pushTex(matEnv.alphaMap, false, matRec, 'alphaMap');
    pushTex(matEnv.matcapMap, false, matRec, 'matcap');
    pushTex(matEnv.lightMap, false, matRec, 'lightMap');
    pushTex(matEnv.bumpMap, false, matRec, 'bumpMap');
    pushTex(matEnv.clearcoatMap, false, matRec, 'clearcoatMap');
  }
  return list;
}

export function isDefaultTextureUvTransform(tex: Texture): boolean {
  return (
    tex.matrixAutoUpdate === true &&
    tex.offset.x === 0 &&
    tex.offset.y === 0 &&
    tex.repeat.x === 1 &&
    tex.repeat.y === 1 &&
    tex.rotation === 0
  );
}

export function allAuxiliaryTextureUvsAreDefault(
  flat: DirectNodeSurfacePlan['flatUniformPlan'],
  textureRefs: readonly (Texture | undefined)[],
  material: ThreeMaterialLike,
): boolean {
  if (flat?.auxReaders === undefined || ((flat.dynamicKindMask ?? 0) & FLAT_DYN_AUX_TEX_ONLY) === 0)
    return false;
  for (const reader of flat.auxReaders) {
    const source = reader?.source;
    if (
      source === undefined ||
      (source.kind !== 'texture-matrix' && source.kind !== 'texture-flipy')
    ) {
      return false;
    }
    const binding = source.binding;
    const tex = textureRefs[binding.slot];
    if (
      tex === undefined ||
      binding.reflectorBase !== undefined ||
      !isDefaultTextureUvTransform(tex)
    ) {
      return false;
    }
    const ref = binding.materialRef;
    if (ref !== undefined) {
      const owner = (ref.explicitMaterial ?? material) as unknown as Record<string, unknown>;
      if (ref.properties.length !== 1 || owner[ref.properties[0] as string] !== tex) return false;
    }
  }
  return true;
}

export function matchesBoundTextureReference(binding: BoundMaterialTexture): boolean {
  const { refOwner, refProp, tex } = binding;
  return refOwner === undefined || refProp === undefined || refOwner[refProp] === tex;
}
