import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';

export const vfxPreview = nativePreviewTool('vfx', async (args, input) => {
  const { executeVfxPreview } = await import('./domains/vfx.js');
  return executeVfxPreview(args, input);
});
export const vfxPreviewPlugin = nativePreviewPlugin('vfx', vfxPreview);
export default vfxPreviewPlugin;
