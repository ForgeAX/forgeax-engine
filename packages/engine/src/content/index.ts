import { EngineBaseContent } from './manifest.js';

export {
  CONTENT_CLOUD_PRESET_NAMES,
  type ContentCloudPresetName,
  SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
  SIMPLE_VOLUMETRIC_CLOUD_PRESETS,
  type SimpleVolumetricCloudParameterOverrides,
} from './clouds.js';
export * from './ids.js';
export * from './manifest.js';

/**
 * Stable GUID strings of the 28 base Engine Content assets (including built-in volumetric cloud
 * material and presets). Water assets are selected explicitly from `@forgeax/engine/water/content`
 * (or composed via `@forgeax/engine/content/full`) so importing base content never evaluates
 * `@forgeax/engine-water`.
 */
export const EngineContent = EngineBaseContent;
