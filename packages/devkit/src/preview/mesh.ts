import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';

export const meshPreview = nativePreviewTool('mesh', async (args, input) => {
  const { executeMeshPreview } = await import('./domains/mesh.js');
  return executeMeshPreview(args, input);
});
export const meshPreviewPlugin = nativePreviewPlugin('mesh', meshPreview);
export default meshPreviewPlugin;
