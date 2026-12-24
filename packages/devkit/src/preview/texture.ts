import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';

export const texturePreview = nativePreviewTool('texture', async (args, input) => {
  const { executeTexturePreview } = await import('./domains/texture.js');
  return executeTexturePreview(args, input);
});
export const texturePreviewPlugin = nativePreviewPlugin('texture', texturePreview);
export default texturePreviewPlugin;
