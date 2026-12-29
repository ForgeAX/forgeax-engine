import depthOfFieldSource from '../depth-of-field.wgsl?raw';
import tileHelpers from '../depth-of-field-tiles.wgsl?raw';
import tileCompute from '../depth-of-field-tiles-compute.wgsl?raw';
import { FULLSCREEN_TRIANGLE_HEADER_WGSL, joinWgsl } from './helpers.js';

export const DEPTH_OF_FIELD_TILES_WGSL = /*#__PURE__*/ (() =>
  [tileHelpers.replace(/^#.*$/gm, ''), tileCompute].join('\n'))();
function preprocessDofWgsl(source: string, msaa: boolean, standardZ: boolean): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '#ifndef DOF_MSAA') {
      stack.push(!msaa);
      continue;
    }
    if (trimmed === '#ifdef DOF_MSAA') {
      stack.push(msaa);
      continue;
    }
    if (trimmed === '#ifdef DOF_STANDARD_Z') {
      stack.push(standardZ);
      continue;
    }
    if (trimmed === '#ifndef DOF_STANDARD_Z') {
      stack.push(!standardZ);
      continue;
    }
    if (trimmed === '#else') {
      if (stack.length > 0) stack[stack.length - 1] = !stack[stack.length - 1];
      continue;
    }
    if (trimmed === '#endif') {
      stack.pop();
      continue;
    }
    if (trimmed.startsWith('#define_import_path') || trimmed.startsWith('#import')) {
      continue;
    }
    if (stack.every(Boolean)) out.push(line);
  }
  return out.join('\n');
}
export const DEPTH_OF_FIELD_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    FULLSCREEN_TRIANGLE_HEADER_WGSL,
    tileHelpers.replace(/^#.*$/gm, ''),
    preprocessDofWgsl(depthOfFieldSource, false, false),
  ))();
export const DEPTH_OF_FIELD_MSAA_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    FULLSCREEN_TRIANGLE_HEADER_WGSL,
    tileHelpers.replace(/^#.*$/gm, ''),
    preprocessDofWgsl(depthOfFieldSource, true, false),
  ))();
