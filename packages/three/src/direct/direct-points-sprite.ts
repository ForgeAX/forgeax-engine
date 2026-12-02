// Custom ShaderMaterial THREE.Points helpers for direct-kernel:
// packs arbitrary per-point BufferAttributes into an instanced vertex buffer and rewrites
// GLSL ES 3.00 gl_PointSize / gl_PointCoord into a 6-vertex instanced point-sprite quad.

import type {
  BufferAttribute,
  BufferGeometry,
  InterleavedBufferAttribute,
} from 'three/src/Three.Core.js';
import type { DirectMeshEntry } from './direct-asset-cache';

type ThreeAttr = BufferAttribute | InterleavedBufferAttribute;

export const POINT_VIEWPORT_UNIFORM = '_fxPointViewport';

export interface DirectPointsAttrSpec {
  readonly name: string;
  readonly attr: ThreeAttr;
  readonly itemSize: 1 | 2 | 3 | 4;
  readonly floatOffset: number;
  readonly location: number;
  readonly version: number;
}

export interface DirectPointsLayout {
  readonly layoutKey: string;
  readonly strideFloats: number;
  readonly specs: readonly DirectPointsAttrSpec[];
  readonly inputLocations: Readonly<Record<string, number>>;
  readonly vertexBufferLayout: GPUVertexBufferLayout;
}

export interface DirectPointsMeshEntry {
  readonly meshEntry: DirectMeshEntry;
  readonly layoutKey: string;
  readonly inputLocations: Readonly<Record<string, number>>;
  readonly vertexBufferLayout: GPUVertexBufferLayout;
  readonly pointCount: number;
  readonly firstPoint: number;
}

export interface DirectCustomAttrMeshEntry {
  readonly meshEntry: DirectMeshEntry;
  readonly layoutKey: string;
  readonly inputLocations: Readonly<Record<string, number>>;
  readonly vertexBufferLayout: GPUVertexBufferLayout;
}

const STANDARD_ATTR_NAMES = new Set<string>(['position', 'normal', 'uv', 'color', 'tangent']);

export function hasCustomVertexAttributes(geometry: BufferGeometry): boolean {
  const attrs = geometry.attributes as Record<string, ThreeAttr | undefined>;
  for (const key in attrs) {
    if (!STANDARD_ATTR_NAMES.has(key) && attrs[key] !== undefined) return true;
  }
  return false;
}

function itemSizeToFormat(size: 1 | 2 | 3 | 4): GPUVertexFormat {
  if (size === 1) return 'float32';
  if (size === 2) return 'float32x2';
  if (size === 3) return 'float32x3';
  return 'float32x4';
}

function readAttrVersion(attr: ThreeAttr): number {
  if ('data' in attr && attr.data !== undefined) {
    return (attr.data as { version?: number }).version ?? 0;
  }
  return (attr as BufferAttribute).version ?? 0;
}

export function inspectPointsGeometryLayout(
  geometry: BufferGeometry,
): { readonly layout: DirectPointsLayout; readonly totalPoints: number } | undefined {
  return inspectGeometryAttributeLayout(geometry, 'instance');
}

export function inspectGeometryAttributeLayout(
  geometry: BufferGeometry,
  stepMode: GPUVertexStepMode,
): { readonly layout: DirectPointsLayout; readonly totalPoints: number } | undefined {
  const attrs = geometry.attributes as Record<string, ThreeAttr | undefined>;
  const pos = attrs.position;
  if (pos === undefined || pos.count <= 0) return undefined;
  const totalPoints = pos.count;

  const names = Object.keys(attrs)
    .filter((k) => k !== 'position' && attrs[k] !== undefined)
    .sort();
  const ordered = ['position', ...names];

  const specs: DirectPointsAttrSpec[] = [];
  const gpuAttrs: GPUVertexAttribute[] = [];
  const inputLocations: Record<string, number> = {};
  let floatOffset = 0;
  let nextLoc = 0;
  const keyParts: string[] = [];

  for (const name of ordered) {
    const attr = attrs[name];
    if (attr === undefined || attr.count < totalPoints) continue;
    const rawSize = attr.itemSize;
    if (rawSize < 1 || rawSize > 4) continue;
    const itemSize = rawSize as 1 | 2 | 3 | 4;
    const location = nextLoc++;
    specs.push({
      name,
      attr,
      itemSize,
      floatOffset,
      location,
      version: readAttrVersion(attr),
    });
    gpuAttrs.push({
      shaderLocation: location,
      offset: floatOffset * 4,
      format: itemSizeToFormat(itemSize),
    });
    inputLocations[name] = location;
    keyParts.push(`${name}:${itemSize}`);
    floatOffset += itemSize;
  }

  if (specs.length === 0 || floatOffset === 0) return undefined;

  // Assign non-conflicting locations for standard built-ins that may be declared in vertex GLSL.
  const FALLBACK_FORMATS: Readonly<Record<string, GPUVertexFormat>> = {
    normal: 'float32x3',
    uv: 'float32x2',
    color: 'float32x3',
    tangent: 'float32x4',
  };
  let needsMinStride4 = false;
  for (const fallback of ['normal', 'uv', 'color', 'tangent'] as const) {
    if (inputLocations[fallback] === undefined) {
      const location = nextLoc++;
      inputLocations[fallback] = location;
      if (stepMode === 'vertex') {
        gpuAttrs.push({
          shaderLocation: location,
          offset: 0,
          format: FALLBACK_FORMATS[fallback] as GPUVertexFormat,
        });
        if (fallback === 'tangent') needsMinStride4 = true;
      }
    }
  }
  if (needsMinStride4 && floatOffset < 4) floatOffset = 4;

  return {
    totalPoints,
    layout: {
      layoutKey: stepMode === 'instance' ? keyParts.join(',') : `${stepMode}:${keyParts.join(',')}`,
      strideFloats: floatOffset,
      specs,
      inputLocations,
      vertexBufferLayout: {
        arrayStride: floatOffset * 4,
        stepMode,
        attributes: gpuAttrs,
      },
    },
  };
}

export function pointsVersionsMatch(
  prevSpecs: readonly DirectPointsAttrSpec[],
  nextSpecs: readonly DirectPointsAttrSpec[],
): boolean {
  if (prevSpecs.length !== nextSpecs.length) return false;
  for (let i = 0; i < prevSpecs.length; i++) {
    const a = prevSpecs[i] as DirectPointsAttrSpec;
    const b = nextSpecs[i] as DirectPointsAttrSpec;
    if (a.name !== b.name || a.version !== b.version || a.itemSize !== b.itemSize) return false;
  }
  return true;
}

export function packPointsGeometryAttributes(
  specs: readonly DirectPointsAttrSpec[],
  strideFloats: number,
  totalPoints: number,
  reuse?: Float32Array,
): Float32Array {
  const needed = totalPoints * strideFloats;
  const out = reuse !== undefined && reuse.length === needed ? reuse : new Float32Array(needed);
  for (let s = 0; s < specs.length; s++) {
    const spec = specs[s] as DirectPointsAttrSpec;
    const { attr, itemSize, floatOffset } = spec;
    const raw = 'data' in attr && attr.data !== undefined ? undefined : attr.array;
    if (raw instanceof Float32Array) {
      for (let i = 0; i < totalPoints; i++) {
        const dst = i * strideFloats + floatOffset;
        const src = i * itemSize;
        out[dst] = raw[src] as number;
        if (itemSize >= 2) out[dst + 1] = raw[src + 1] as number;
        if (itemSize >= 3) out[dst + 2] = raw[src + 2] as number;
        if (itemSize >= 4) out[dst + 3] = raw[src + 3] as number;
      }
    } else {
      for (let i = 0; i < totalPoints; i++) {
        const dst = i * strideFloats + floatOffset;
        out[dst] = attr.getX(i);
        if (itemSize >= 2) out[dst + 1] = attr.getY(i);
        if (itemSize >= 3) out[dst + 2] = attr.getZ(i);
        if (itemSize >= 4) out[dst + 3] = attr.getW(i);
      }
    }
  }
  return out;
}

function insertAfterVersionLine(source: string, snippet: string): string {
  const match = /^#version[^\n]*\n/.exec(source);
  if (match !== null) {
    return `${match[0]}${snippet}\n${source.slice(match[0].length)}`;
  }
  return `${snippet}\n${source}`;
}

/**
 * Rewrites assembled GLSL ES 3.00 point vertex & fragment shaders into 6-vertex instanced
 * screen-aligned quads expanding `gl_PointSize` (in pixels) and interpolating `gl_PointCoord`.
 */
export function transformGlslForPointSprites(
  vertexGlsl: string,
  fragmentGlsl: string,
  presentAttrs?: ReadonlySet<string>,
): { readonly vertex: string; readonly fragment: string } {
  const usesPointCoord = /\bgl_PointCoord\b/.test(fragmentGlsl);
  const vsDecls = [
    `uniform highp vec2 ${POINT_VIEWPORT_UNIFORM};`,
    'highp float _fxPointSize = 1.0;',
    ...(usesPointCoord ? ['out highp vec2 _fxPointCoord;'] : []),
  ].join('\n');

  let vs = vertexGlsl;
  if (presentAttrs !== undefined) {
    // Strip unused Three.js built-in vertex inputs not present on the Points geometry so Naga
    // does not emit dead @location(N) inputs missing from the instanced VertexBufferLayout.
    for (const builtin of ['normal', 'uv', 'color', 'tangent']) {
      if (!presentAttrs.has(builtin)) {
        const reDecl = new RegExp(
          `^\\s*(?:in|attribute)\\s+(?:(?:lowp|mediump|highp)\\s+)?vec[234]\\s+${builtin}\\s*;\\s*$`,
          'gm',
        );
        const withoutDecl = vs.replace(reDecl, '');
        if (!new RegExp(`\\b${builtin}\\b`).test(withoutDecl)) {
          vs = withoutDecl;
        }
      }
    }
  }
  vs = insertAfterVersionLine(vs, vsDecls);
  vs = vs.replace(/\bgl_PointSize\b/g, '_fxPointSize');
  vs = vs.replace(/\bvoid\s+main\s*\(\s*(?:void\s*)?\)/, 'void _fx_user_main()');
  vs += `
void main() {
  _fxPointSize = 1.0;
  _fx_user_main();
  highp vec2 _fxCorner;
  if (gl_VertexIndex == 0) _fxCorner = vec2(-1.0, -1.0);
  else if (gl_VertexIndex == 1) _fxCorner = vec2(1.0, -1.0);
  else if (gl_VertexIndex == 2) _fxCorner = vec2(1.0, 1.0);
  else if (gl_VertexIndex == 3) _fxCorner = vec2(-1.0, -1.0);
  else if (gl_VertexIndex == 4) _fxCorner = vec2(1.0, 1.0);
  else _fxCorner = vec2(-1.0, 1.0);
${usesPointCoord ? '  _fxPointCoord = vec2(_fxCorner.x * 0.5 + 0.5, 0.5 - _fxCorner.y * 0.5);\n' : ''}  if (_fxPointSize <= 0.0 || gl_Position.w <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  } else {
    highp vec2 _fxNdcOff = (_fxCorner * _fxPointSize) / max(${POINT_VIEWPORT_UNIFORM}, vec2(1.0));
    gl_Position.xy += _fxNdcOff * gl_Position.w;
  }
}
`;

  let fs = fragmentGlsl;
  if (usesPointCoord) {
    fs = insertAfterVersionLine(fs, 'in highp vec2 _fxPointCoord;');
    fs = fs.replace(/\bgl_PointCoord\b/g, '_fxPointCoord');
  }
  return { vertex: vs, fragment: fs };
}
