/** Typed `MaterialAsset.values` shape for the `forgeax::sprite` shader. */
export type SpriteParamValues = {
  baseColorTexture: string;
  colorTint?: readonly [number, number, number, number];
  region?: readonly [number, number, number, number];
  pivotAndSize?: readonly [number, number, number, number];
  slicesAndMode?: readonly [number, number, number, number];
};
