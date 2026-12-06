import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import { executeVfxPreview } from './domains/vfx.js';

export const vfxPreview = nativePreviewTool('vfx', executeVfxPreview);
export const vfxPreviewPlugin = nativePreviewPlugin('vfx', vfxPreview);
export default vfxPreviewPlugin;
