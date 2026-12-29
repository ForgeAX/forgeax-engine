import commonSource from '../common.wgsl?raw';
import decalApply from '../decal-apply.wgsl?raw';
import decalApplyHdrSource from '../decal-apply-hdr.wgsl?raw';
import decalProject from '../decal-project.wgsl?raw';
import standardGBufferSource from '../standard-gbuffer.wgsl?raw';
import tbnSource from '../tbn.wgsl?raw';
import { joinWgsl, preprocessWgslDefines, shaderSection, withoutImportPath } from './helpers.js';

export const DECAL_PROJECT_WGSL = decalProject;

const DECAL_VIEW_STRUCT_WGSL = /* wgsl */ `
struct View {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>,
};
struct ReconstructedDepthSurface {
  position : vec3<f32>,
  normal : vec3<f32>,
};
`;

const DECAL_DEPTH_HELPERS_WGSL = /*#__PURE__*/ shaderSection(
  commonSource,
  'fn depthSurfaceCameraFacing',
  'fn sampleMaterialTextureLinear',
);

const DECAL_TBN_HELPERS_WGSL = /*#__PURE__*/ shaderSection(
  tbnSource,
  'fn decodeTangentSpaceNormalRg',
  'fn perturbBumpNormal',
);

const DECAL_PROJECT_BODY_WGSL = /*#__PURE__*/ (() =>
  decalProject
    .replace(/^\s*#import[^\n]*\n/gm, '')
    .replace(/^\s*@group\(1\)\s*@binding\(2\)\s*var\s+sceneNormal[^\n]*\n/m, '')
    .replace(/@fragment\s+fn\s+fs_main[\s\S]*?(?=@fragment\s+fn\s+fs_depth)/m, ''))();

export const DECAL_PROJECT_DEPTH_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    DECAL_VIEW_STRUCT_WGSL,
    DECAL_TBN_HELPERS_WGSL,
    DECAL_DEPTH_HELPERS_WGSL,
    DECAL_PROJECT_BODY_WGSL,
  ))();

const DECAL_APPLY_DEFERRED_FULL_BODY_WGSL = /*#__PURE__*/ (() =>
  decalApply.replace(/^\s*#import[^\n]*\n/gm, ''))();

const DECAL_APPLY_DEFERRED_BODY_WGSL = /*#__PURE__*/ (() =>
  DECAL_APPLY_DEFERRED_FULL_BODY_WGSL.replace(/\nstruct DefaultDecalSurfaceOutput[\s\S]*$/m, ''))();

/** Single-authority Deferred G-Buffer DBuffer decal apply WGSL composed from `decal-apply.wgsl`. */
export const DECAL_APPLY_DEFERRED_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(withoutImportPath(standardGBufferSource), DECAL_APPLY_DEFERRED_BODY_WGSL))();

/** Single-authority Compact Deferred (`standard-gbuffer/4`, `r32uint` `gbuffer-a`) DBuffer decal apply WGSL. */
export const DECAL_APPLY_DEFERRED_COMPACT_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(withoutImportPath(standardGBufferSource), DECAL_APPLY_DEFERRED_FULL_BODY_WGSL))();

/** Single-authority Forward/Float-GBuffer HDR DBuffer decal apply WGSL composed from `decal-apply-hdr.wgsl`. */
export const DECAL_APPLY_HDR_FORWARD_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(decalApplyHdrSource, new Set()))();
export const DECAL_APPLY_HDR_GBUFFER_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(decalApplyHdrSource, new Set(['DECAL_APPLY_GBUFFER'])))();
