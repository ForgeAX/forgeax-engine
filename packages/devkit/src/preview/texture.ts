import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';
import { executeTexturePreview } from './domains/texture.js';

export const texturePreview = nativePreviewTool('texture', executeTexturePreview);
export const texturePreviewPlugin = nativePreviewPlugin('texture', texturePreview);
export default texturePreviewPlugin;
