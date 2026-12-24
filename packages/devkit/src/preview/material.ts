import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';

export const materialPreview = nativePreviewTool('material', async (args, input) => {
  const { executeMaterialPreview } = await import('./domains/material.js');
  return executeMaterialPreview(args, input);
});
export const materialPreviewPlugin = nativePreviewPlugin('material', materialPreview);
export default materialPreviewPlugin;
