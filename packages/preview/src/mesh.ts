import { executeMeshPreview } from './domains/mesh.js';
import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';

export const meshPreview = nativePreviewTool('mesh', executeMeshPreview);
export const meshPreviewPlugin = nativePreviewPlugin('mesh', meshPreview);
export default meshPreviewPlugin;
