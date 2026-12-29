import {
  DECAL_PROJECT_DEPTH_WGSL,
  DECAL_PROJECT_WGSL,
  STANDARD_GBUFFER_WGSL,
  TBN_NORMAL_BUMP_WGSL,
} from '../../embedded-wgsl.js';
import { DECALS_WGSL_ASSETS } from '../wgsl-slices/decals.js';

// --- Projected Decal ---
const DECAL_DEFERRED_VIEW_STRUCT_WGSL = DECALS_WGSL_ASSETS['material/decal/deferred-view-struct'];

function buildDeferredDecalProjectWgsl(normalLayout: 1 | 2): string {
  const gbufferBody = STANDARD_GBUFFER_WGSL.replace(/^#define_import_path[^\n]*\n/, '').replace(
    /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
    `const standardSceneNormalLayout : u32 = ${normalLayout}u;`,
  );
  const projectBody = DECAL_PROJECT_WGSL.replace(/^\s*#import[^\n]*\n/gm, '')
    .replace(
      'depth < 1.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
      'depth > 0.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
    )
    .replace(/@fragment\s+fn\s+fs_depth[\s\S]*$/m, '');
  return [DECAL_DEFERRED_VIEW_STRUCT_WGSL, TBN_NORMAL_BUMP_WGSL, gbufferBody, projectBody].join(
    '\n',
  );
}

export const WGSL_DECAL_PROJECT_DEPTH = DECAL_PROJECT_DEPTH_WGSL;
export const WGSL_DECAL_PROJECT_DEFERRED_FULL = /*#__PURE__*/ buildDeferredDecalProjectWgsl(1);
export const WGSL_DECAL_PROJECT_DEFERRED_COMPACT = /*#__PURE__*/ buildDeferredDecalProjectWgsl(2);
