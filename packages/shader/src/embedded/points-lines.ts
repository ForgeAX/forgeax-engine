import pointsLinesSource from '../points-lines.wgsl?raw';
import textureCoordinates from '../texture-coordinates.wgsl?raw';
import { joinWgsl } from './helpers.js';

const POINTS_LINES_KERNEL_PREAMBLE = /* wgsl */ `
const view : u32 = 0u;
fn applyViewClipping(_worldPos : vec3<f32>, _invert : bool) {}
fn vertex_height_fog(_v : u32, _worldPos : vec3<f32>) -> f32 { return 0.0; }
fn forward_fog(_v : u32, _worldPos : vec3<f32>, _vh : f32, color : vec3<f32>, _alpha : f32) -> vec3<f32> { return color; }
`;

/** Authoritative standalone kernel WGSL composed directly from points-lines.wgsl + texture-coordinates.wgsl. */
export const POINTS_LINES_KERNEL_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    textureCoordinates.replace(/^#.*$/gm, ''),
    POINTS_LINES_KERNEL_PREAMBLE,
    pointsLinesSource.replace(/^#.*$/gm, ''),
  ))();
