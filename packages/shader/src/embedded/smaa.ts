import smaaBlend from '../smaa-blend.wgsl?raw';
import smaaBlendPass from '../smaa-blend-pass.wgsl?raw';
import smaaEdges from '../smaa-edges.wgsl?raw';
import smaaWeights from '../smaa-weights.wgsl?raw';
import { withoutImportPath } from './helpers.js';

export const SMAA_BLEND_WGSL = /*#__PURE__*/ withoutImportPath(smaaBlend);
/** Single-authority UE 5.9 SMAA edge, weight, and neighborhood-blend WGSL passes. */
export const SMAA_EDGES_WGSL = smaaEdges;
export const SMAA_WEIGHTS_WGSL = smaaWeights;
export const SMAA_BLEND_PASS_WGSL = smaaBlendPass;
