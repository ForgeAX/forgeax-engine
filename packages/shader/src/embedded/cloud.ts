import cloudAerial from '../cloud/aerial.wgsl?raw';
import cloudCompose from '../cloud/compose.wgsl?raw';
import cloudCoordinates from '../cloud/coordinates.wgsl?raw';
import cloudDepthMinMax from '../cloud/depth-minmax.wgsl?raw';
import cloudEmptySpace from '../cloud/empty-space.wgsl?raw';
import cloudFrame from '../cloud/frame.wgsl?raw';
import cloudGeometry from '../cloud/geometry.wgsl?raw';
import cloudLighting from '../cloud/lighting.wgsl?raw';
import cloudReconstruct from '../cloud/reconstruct.wgsl?raw';
import cloudShadowFilter from '../cloud/shadow-filter.wgsl?raw';
import cloudTrace from '../cloud/trace.wgsl?raw';
import cloudTraceEntry from '../cloud/trace-entry.wgsl?raw';

export { CLOUD_SHADOW_WGSL } from './cloud-shadow.js';

// Complete cloud modules. The renderer chooses entry points and the cooked volume
// program before registration. Every binding is declared by its owning module.
export const CLOUD_WGSL = {
  frame: cloudFrame,
  emptySpace: cloudEmptySpace,
  coordinates: cloudCoordinates,
  geometry: cloudGeometry,
  depth: cloudDepthMinMax,
  lighting: cloudLighting,
  trace: cloudTrace,
  traceEntry: cloudTraceEntry,
  reconstruct: cloudReconstruct,
  compose: cloudCompose,
} as const;
export const CLOUD_SHADOW_FILTER_WGSL = cloudShadowFilter;
export const CLOUD_AERIAL_WGSL = cloudAerial;
