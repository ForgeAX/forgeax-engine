import { executeMaterialPreview } from './domains/material.js';
import { nativePreviewPlugin, nativePreviewTool } from './domains/subject.js';

export const materialPreview = nativePreviewTool('material', executeMaterialPreview);
export const materialPreviewPlugin = nativePreviewPlugin('material', materialPreview);
export default materialPreviewPlugin;
