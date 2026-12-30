import { EngineBaseContent } from './manifest.js';

export {
  CONTENT_CLOUD_PRESET_NAMES,
  type ContentCloudPresetName,
  VOLUMETRIC_CLOUD_PARAMETERS,
  VOLUMETRIC_CLOUD_PRESETS,
  type VolumetricCloudParameterOverrides,
} from './clouds.js';
export * from './ids.js';
export * from './manifest.js';

/**
 * Stable GUID strings of the base Engine Content library (including the built-in four-texture
 * volumetric cloud Volume material, procedural GPU textures, and presets). Water assets are
 * selected explicitly from `@forgeax/engine/water/content` (or composed via
 * `@forgeax/engine/content/full`) so importing base content never evaluates `@forgeax/engine-water`.
 */
export const EngineContent = EngineBaseContent;
