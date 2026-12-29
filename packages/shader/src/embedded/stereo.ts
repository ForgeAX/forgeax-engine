import stereoComposite from '../stereo-composite.wgsl?raw';
import stereoEyeBlit from '../stereo-eye-blit.wgsl?raw';

/** Single-authority Stereo composite and eye-blit WGSL passes. */
export const STEREO_EYE_BLIT_WGSL = stereoEyeBlit;
export const STEREO_COMPOSITE_WGSL = stereoComposite;
