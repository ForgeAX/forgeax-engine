import editorAssistanceCopy from '../editor-assistance-copy.wgsl?raw';
import editorAssistanceTri from '../editor-assistance-tri.wgsl?raw';
import { preprocessWgslDefines } from './helpers.js';

/** Single-authority Editor Assistance overlay copy and triangle WGSL passes. */
export const EDITOR_ASSISTANCE_COPY_WGSL = editorAssistanceCopy;
export const EDITOR_ASSISTANCE_TRI_ALWAYS_WGSL = /*#__PURE__*/ preprocessWgslDefines(
  editorAssistanceTri,
  new Set(),
);
export const EDITOR_ASSISTANCE_TRI_OCCLUDED_WGSL = /*#__PURE__*/ preprocessWgslDefines(
  editorAssistanceTri,
  new Set(['EDITOR_ASSISTANCE_OCCLUDED']),
);
export const EDITOR_ASSISTANCE_TRI_OCCLUDED_MSAA_WGSL = /*#__PURE__*/ preprocessWgslDefines(
  editorAssistanceTri,
  new Set(['EDITOR_ASSISTANCE_OCCLUDED', 'EDITOR_ASSISTANCE_MSAA']),
);
