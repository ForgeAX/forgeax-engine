// WebGL2 (wgpu without DownlevelFlags::BUFFER_BINDINGS_NOT_16_BYTE_ALIGNED)
// rejects a pipeline whose uniform binding type does not span a multiple of 16
// bytes. Phone validation hit this as a TAA resolve pipeline failure, so every
// built-in uniform binding type is sized here with the WGSL host-shareable layout.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ATMOSPHERE_CLOUD_AERIAL_CORE_WGSL,
  ATMOSPHERE_FOG_SEGMENT_WGSL,
  ATMOSPHERE_SAMPLING_CORE_WGSL,
} from '../atmosphere-source.js';
import {
  AUTO_EXPOSURE_FRAGMENT_WGSL,
  AUTO_EXPOSURE_METER_WGSL,
  buildVolumeComposite3dWgsl,
  buildVolumeScatterTemporal3dWgsl,
  preprocessWgslDefines,
  VOLUME_INJECT_3D_WGSL,
  VOLUME_INTEGRATE_3D_WGSL,
} from '../embedded-wgsl.js';
import {
  WGSL_KERNEL_BLOOM_BLUR_H,
  WGSL_KERNEL_BLOOM_BLUR_V,
  WGSL_KERNEL_BLOOM_EXTRACT_H,
} from '../feature-bloom.js';
import { buildScaledForwardSsaoResolveWgsl } from '../kernel/ao-ssr-wgsl.js';
import {
  buildForwardDepthPrepassCustomWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_STANDARD_MATERIAL_UNIFORM,
  KERNEL_STANDARD_VIEW_UNIFORM,
} from '../kernel/index.js';
import { gaussianBloomKernel } from '../kernel-frame/bloom-kernels.js';
import { RENDER_WGSL_ASSETS } from '../render-wgsl-assets.js';
import {
  TEMPORAL_UPSCALER_ANALYZE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_ANALYZE_WGSL,
  TEMPORAL_UPSCALER_CLAMP_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_CLAMP_WGSL,
  TEMPORAL_UPSCALER_CLEAR_PREV_WGSL,
  TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_WGSL,
  TEMPORAL_UPSCALER_DETECT_THIN_GEOMETRY_WGSL,
  TEMPORAL_UPSCALER_DILATE_FRAGMENT_VELOCITY_WGSL,
  TEMPORAL_UPSCALER_DILATE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_DILATE_VELOCITY_WGSL,
  TEMPORAL_UPSCALER_DILATE_WGSL,
  TEMPORAL_UPSCALER_FLICKER_LUMA_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_FLICKER_LUMA_WGSL,
  TEMPORAL_UPSCALER_MEASURE_COVERAGE_WGSL,
  TEMPORAL_UPSCALER_MEASURE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_MEASURE_WGSL,
  TEMPORAL_UPSCALER_MOIRE_CLAMP_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_MOIRE_CLAMP_WGSL,
  TEMPORAL_UPSCALER_MOIRE_HISTORY_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_MOIRE_HISTORY_WGSL,
  TEMPORAL_UPSCALER_MOIRE_MEASURE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_MOIRE_MEASURE_THIN_WGSL,
  TEMPORAL_UPSCALER_MOIRE_MEASURE_WGSL,
  TEMPORAL_UPSCALER_MOIRE_UPDATE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_MOIRE_UPDATE_WGSL,
  TEMPORAL_UPSCALER_MOIRE_WGSL,
  TEMPORAL_UPSCALER_OPAQUE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_OPAQUE_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_VELOCITY_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_HALF_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_VELOCITY_WGSL,
  TEMPORAL_UPSCALER_RECONSTRUCT_WGSL,
  TEMPORAL_UPSCALER_REJECT_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_REJECT_FUSED_WGSL,
  TEMPORAL_UPSCALER_REJECT_WGSL,
  TEMPORAL_UPSCALER_RESOLVE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_RESOLVE_WGSL,
  TEMPORAL_UPSCALER_RESURRECT_CLAMP_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_RESURRECT_CLAMP_WGSL,
  TEMPORAL_UPSCALER_RESURRECT_GUIDE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_RESURRECT_GUIDE_WGSL,
  TEMPORAL_UPSCALER_RESURRECT_MEASURE_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_RESURRECT_MEASURE_WGSL,
  TEMPORAL_UPSCALER_SPATIAL_FRAGMENT_WGSL,
  TEMPORAL_UPSCALER_SPATIAL_WGSL,
  TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL,
} from '../temporal-upscaler-source.js';

interface Layout {
  readonly size: number;
  readonly align: number;
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const roundUp = (align: number, value: number) => Math.ceil(value / align) * align;

function wgslFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : wgslFiles(path);
    return entry.name.endsWith('.wgsl') ? [path] : [];
  });
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '<' || c === '(') depth++;
    else if (c === '>' || c === ')') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

// Preprocessor directive lines are dropped, so every conditional member counts.
const stripNonCode = (source: string) => source.replace(/\/\/.*$|^\s*#.*$/gm, '');

const SCALARS: Record<string, string> = { f: 'f32', i: 'i32', u: 'u32' };
function canonical(type: string): string {
  const shorthand = /^(vec[234]|mat[234]x[234])([fiu])$/.exec(type);
  return shorthand ? `${shorthand[1]}<${SCALARS[shorthand[2] ?? 'f']}>` : type;
}

function createLayouter(source: string, modules: ReadonlyMap<string, string>) {
  const declarations = new Map<
    string,
    {
      structs: Map<string, string>;
      aliases: Map<string, string>;
      imports: Map<string, string>;
      integerConstants: Map<string, number>;
    }
  >();
  const parse = (owner: string) => {
    const existing = declarations.get(owner);
    if (existing !== undefined) return existing;
    const structs = new Map<string, string>();
    const aliases = new Map<string, string>();
    const imports = new Map<string, string>();
    const text = stripNonCode(owner);
    for (const match of text.matchAll(/\bstruct\s+(\w+)\s*\{([^}]*)\}/g)) {
      structs.set(match[1] ?? '', match[2] ?? '');
    }
    for (const match of text.matchAll(/\balias\s+(\w+)\s*=\s*([^;]+);/g))
      aliases.set(match[1] ?? '', match[2]?.trim() ?? '');
    for (const match of owner.matchAll(/^\s*#import\s+([\w:]+)::(?:\{([^}]+)\}|(\w+))/gm)) {
      const module = match[1] ?? '';
      for (const symbol of (match[2] ?? match[3] ?? '').split(',').map((value) => value.trim()))
        imports.set(symbol, module);
    }
    const integerConstants = new Map<string, number>();
    for (const match of text.matchAll(/\bconst\s+(\w+)\s*(?::\s*[iu]32\s*)?=\s*(\d+)[iu]?\s*;/g)) {
      integerConstants.set(match[1] ?? '', Number(match[2]));
    }
    const result = { structs, aliases, imports, integerConstants };
    declarations.set(owner, result);
    return result;
  };
  const layout = (raw: string, owner = source): Layout => {
    const declared = parse(owner);
    const type = canonical(raw.trim());
    const alias = declared.aliases.get(type);
    if (alias !== undefined) return layout(alias, owner);
    if (/^(f32|i32|u32|atomic<(u32|i32)>)$/.test(type)) return { size: 4, align: 4 };
    const vec = /^vec([234])<\w+>$/.exec(type);
    if (vec) {
      const n = Number(vec[1]);
      return { size: 4 * n, align: n === 2 ? 8 : 16 };
    }
    const mat = /^mat([234])x([234])<f32>$/.exec(type);
    if (mat) {
      const column = layout(`vec${mat[2]}<f32>`, owner);
      return { size: Number(mat[1]) * roundUp(column.align, column.size), align: column.align };
    }
    const array = /^array<(.+),\s*(\d+[iu]?|\w+)>$/.exec(type);
    if (array) {
      const count = array[2] ?? '';
      const length = /^\d/.test(count)
        ? Number.parseInt(count, 10)
        : declared.integerConstants.get(count);
      if (length === undefined) throw new Error(`unknown uniform array length ${count}`);
      const element = layout(array[1] ?? '', owner);
      return {
        size: length * roundUp(element.align, element.size),
        align: element.align,
      };
    }
    const structBody = declared.structs.get(type);
    if (structBody === undefined) {
      const imported = declared.imports.get(type);
      if (imported !== undefined) {
        const module = modules.get(imported);
        if (module === undefined) throw new Error(`unknown imported module ${imported}`);
        return layout(type, module);
      }
      throw new Error(`unknown uniform member type ${type}`);
    }
    const members = splitTopLevel(structBody).map((member) => {
      const memberType = member.replace(/@\w+(\([^)]*\))?/g, '').split(':')[1];
      if (memberType === undefined) throw new Error(`unparsed member ${member} in ${type}`);
      return memberType.trim();
    });
    let offset = 0;
    let align = 1;
    for (const member of members) {
      const field = layout(member, owner);
      offset = roundUp(field.align, offset) + field.size;
      align = Math.max(align, field.align);
    }
    return { size: roundUp(align, offset), align };
  };
  return layout;
}

// These stages specialize both their varying lists and MaterialUniform at composition time.
const depthLayouts = [
  { skinned: false, extraVec4Count: 0 },
  { skinned: true, extraVec4Count: 1 },
  { skinned: false, extraVec4Count: 1, surfaceCoverage: { timeSlot: 0 } },
] as const;
const shadowStages = depthLayouts.map(buildKernel4BglCustomShadowCasterWgsl);
const prepassStages = depthLayouts.map(buildForwardDepthPrepassCustomWgsl);

// Cloud lighting borrows the atmosphere and fog structs. Only the aerial view
// extends the lighting uniform with the sky occlusion map and factor.
function cloudLightingStage(aerial: boolean): string {
  const optics = aerial ? ATMOSPHERE_CLOUD_AERIAL_CORE_WGSL : ATMOSPHERE_SAMPLING_CORE_WGSL;
  const flags = new Set(aerial ? ['CLOUD_AP_ONLY'] : []);
  const lighting = preprocessWgslDefines(
    RENDER_WGSL_ASSETS['cloud/kernel/kernel-real-atmosphere'],
    flags,
  );
  return `${optics}\n${lighting}`;
}

const composedStages: Readonly<Record<string, readonly string[]>> = {
  'kernel/pipeline-assets/core/passes/bloom-extract-h.wgsl': [WGSL_KERNEL_BLOOM_EXTRACT_H],
  'kernel/pipeline-assets/core/passes/bloom-blur-h.wgsl': [WGSL_KERNEL_BLOOM_BLUR_H],
  'kernel/pipeline-assets/core/passes/bloom-blur-v.wgsl': [WGSL_KERNEL_BLOOM_BLUR_V],
  'kernel/pipeline-assets/pbr/shared/deform-block.wgsl': shadowStages,
  'kernel/pipeline-assets/shadows/forward-screen/vs-deform.wgsl': prepassStages,
  'kernel/pipeline-assets/ao/screen/fs-ssao-upsample.wgsl': [buildScaledForwardSsaoResolveWgsl()],
  'auto-exposure-fragment.wgsl': [AUTO_EXPOSURE_FRAGMENT_WGSL],
  'auto-exposure-meter.wgsl': [AUTO_EXPOSURE_METER_WGSL],
  'render-assets/cloud/kernel/kernel-real-atmosphere.wgsl': [
    cloudLightingStage(false),
    cloudLightingStage(true),
  ],
  'render-assets/cloud/kernel/probe-atmo-bindings.wgsl': [
    `${ATMOSPHERE_FOG_SEGMENT_WGSL}\n${RENDER_WGSL_ASSETS['cloud/kernel/probe-atmo-bindings']}`,
  ],
  'volume/volume-inject-3d.wgsl': [VOLUME_INJECT_3D_WGSL],
  'volume/volume-scatter-temporal-3d.wgsl': [buildVolumeScatterTemporal3dWgsl()],
  'volume/volume-integrate-3d.wgsl': [VOLUME_INTEGRATE_3D_WGSL],
  'volume/volume-composite-3d.wgsl': [buildVolumeComposite3dWgsl(false)],
  'temporal-upscaler-clear-prev.wgsl': [TEMPORAL_UPSCALER_CLEAR_PREV_WGSL],
  'temporal-upscaler-compose-translucency.wgsl': [
    TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_WGSL,
    TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL,
  ],
  'temporal-upscaler-analyze.wgsl': [TEMPORAL_UPSCALER_ANALYZE_WGSL],
  'temporal-upscaler-analyze-fragment.wgsl': [TEMPORAL_UPSCALER_ANALYZE_FRAGMENT_WGSL],
  'temporal-upscaler-dilate.wgsl': [
    TEMPORAL_UPSCALER_DILATE_WGSL,
    TEMPORAL_UPSCALER_DILATE_VELOCITY_WGSL,
  ],
  'temporal-upscaler-dilate-fragment.wgsl': [
    TEMPORAL_UPSCALER_DILATE_FRAGMENT_WGSL,
    TEMPORAL_UPSCALER_DILATE_FRAGMENT_VELOCITY_WGSL,
  ],
  'temporal-upscaler-clamp.wgsl': [TEMPORAL_UPSCALER_CLAMP_WGSL],
  'temporal-upscaler-clamp-fragment.wgsl': [TEMPORAL_UPSCALER_CLAMP_FRAGMENT_WGSL],
  'temporal-upscaler-measure-coverage.wgsl': [TEMPORAL_UPSCALER_MEASURE_COVERAGE_WGSL],
  'temporal-upscaler-detect-thin-geometry.wgsl': [TEMPORAL_UPSCALER_DETECT_THIN_GEOMETRY_WGSL],
  'temporal-upscaler-weight-relaxation.wgsl': [TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL],
  'temporal-upscaler-measure.wgsl': [TEMPORAL_UPSCALER_MEASURE_WGSL],
  'temporal-upscaler-measure-fragment.wgsl': [TEMPORAL_UPSCALER_MEASURE_FRAGMENT_WGSL],
  'temporal-upscaler-moire.wgsl': [TEMPORAL_UPSCALER_MOIRE_WGSL],
  'temporal-upscaler-moire-clamp.wgsl': [TEMPORAL_UPSCALER_MOIRE_CLAMP_WGSL],
  'temporal-upscaler-moire-clamp-fragment.wgsl': [TEMPORAL_UPSCALER_MOIRE_CLAMP_FRAGMENT_WGSL],
  'temporal-upscaler-moire-measure.wgsl': [TEMPORAL_UPSCALER_MOIRE_MEASURE_WGSL],
  'temporal-upscaler-moire-measure-thin.wgsl': [TEMPORAL_UPSCALER_MOIRE_MEASURE_THIN_WGSL],
  'temporal-upscaler-moire-measure-fragment.wgsl': [TEMPORAL_UPSCALER_MOIRE_MEASURE_FRAGMENT_WGSL],
  'temporal-upscaler-moire-update.wgsl': [TEMPORAL_UPSCALER_MOIRE_UPDATE_WGSL],
  'temporal-upscaler-moire-update-fragment.wgsl': [TEMPORAL_UPSCALER_MOIRE_UPDATE_FRAGMENT_WGSL],
  'temporal-upscaler-moire-history.wgsl': [TEMPORAL_UPSCALER_MOIRE_HISTORY_WGSL],
  'temporal-upscaler-moire-history-fragment.wgsl': [TEMPORAL_UPSCALER_MOIRE_HISTORY_FRAGMENT_WGSL],
  'temporal-upscaler-reject.wgsl': [TEMPORAL_UPSCALER_REJECT_WGSL],
  'temporal-upscaler-reject-fused.wgsl': [TEMPORAL_UPSCALER_REJECT_FUSED_WGSL],
  'temporal-upscaler-reject-fragment.wgsl': [TEMPORAL_UPSCALER_REJECT_FRAGMENT_WGSL],
  'temporal-upscaler-resolve.wgsl': [TEMPORAL_UPSCALER_RESOLVE_WGSL],
  'temporal-upscaler-resolve-fragment.wgsl': [TEMPORAL_UPSCALER_RESOLVE_FRAGMENT_WGSL],
  'temporal-upscaler-resurrect-clamp.wgsl': [TEMPORAL_UPSCALER_RESURRECT_CLAMP_WGSL],
  'temporal-upscaler-resurrect-clamp-fragment.wgsl': [
    TEMPORAL_UPSCALER_RESURRECT_CLAMP_FRAGMENT_WGSL,
  ],
  'temporal-upscaler-resurrect-guide.wgsl': [TEMPORAL_UPSCALER_RESURRECT_GUIDE_WGSL],
  'temporal-upscaler-resurrect-guide-fragment.wgsl': [
    TEMPORAL_UPSCALER_RESURRECT_GUIDE_FRAGMENT_WGSL,
  ],
  'temporal-upscaler-resurrect-measure.wgsl': [TEMPORAL_UPSCALER_RESURRECT_MEASURE_WGSL],
  'temporal-upscaler-resurrect-measure-fragment.wgsl': [
    TEMPORAL_UPSCALER_RESURRECT_MEASURE_FRAGMENT_WGSL,
  ],
  'temporal-upscaler-flicker-luma.wgsl': [TEMPORAL_UPSCALER_FLICKER_LUMA_WGSL],
  'temporal-upscaler-flicker-luma-fragment.wgsl': [TEMPORAL_UPSCALER_FLICKER_LUMA_FRAGMENT_WGSL],
  'temporal-upscaler-spatial.wgsl': [TEMPORAL_UPSCALER_SPATIAL_WGSL],
  'temporal-upscaler-spatial-fragment.wgsl': [TEMPORAL_UPSCALER_SPATIAL_FRAGMENT_WGSL],
  'temporal-upscaler-opaque.wgsl': [TEMPORAL_UPSCALER_OPAQUE_WGSL],
  'temporal-upscaler-opaque-fragment.wgsl': [TEMPORAL_UPSCALER_OPAQUE_FRAGMENT_WGSL],
  'temporal-upscaler-reconstruct.wgsl': [
    TEMPORAL_UPSCALER_RECONSTRUCT_WGSL,
    TEMPORAL_UPSCALER_RECONSTRUCT_VELOCITY_WGSL,
  ],
  'temporal-upscaler-reconstruct-lean.wgsl': [
    TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_WGSL,
    TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_HALF_WGSL,
  ],
  'temporal-upscaler-reconstruct-fragment.wgsl': [
    TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_WGSL,
    TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_VELOCITY_WGSL,
  ],
};

const KERNEL_PIPELINE_UNIFORM_HEADERS = [
  'planar-reflection.wgsl',
  '../../water/src/shaders/water-waves.wgsl',
  'kernel/pipeline-assets/core/passes/temporal-group3-structs.wgsl',
  'kernel/pipeline-assets/core/passes/ext-opaque-fog-expr.wgsl',
  'kernel/pipeline-assets/lighting/baked-field/baked-view-struct.wgsl',
  'kernel/pipeline-assets/dynamic-gi/common/shared-common.wgsl',
  'kernel/pipeline-assets/dynamic-gi/surface-cache/direct-common.wgsl',
  'kernel/pipeline-assets/dynamic-gi/translucency-volume/common.wgsl',
  'kernel/pipeline-assets/material/decal/deferred-view-struct.wgsl',
  'kernel/pipeline-assets/shadows/capsule/shadow-fallback-uniform.wgsl',
  'kernel/pipeline-assets/post/motion-blur/uniform-header.wgsl',
];

describe('built-in shaders on WebGL2', () => {
  it('checks fully expanded camera and shadow depth layouts', () => {
    for (const stage of [...prepassStages, ...shadowStages]) {
      expect(stage).not.toMatch(/__FX_\w+__/);
      expect(stage).toContain('var<uniform> u_view:');
      expect(stage).toContain('var<uniform> u_mat: MaterialUniform');
    }
  });

  it('matches both composed bloom kernels to their uploaded uniform spans', () => {
    const kernel = gaussianBloomKernel(1280, 0, 2);
    for (const [stage, bytes] of [
      [WGSL_KERNEL_BLOOM_BLUR_H, kernel.horizontal],
      [WGSL_KERNEL_BLOOM_BLUR_V, kernel.vertical],
    ] as const) {
      expect(stage).not.toMatch(/__FX_\w+__/);
      const type = /var<uniform>\s+kernel\s*:\s*([^;]+);/.exec(stripNonCode(stage))?.[1];
      expect(type).toBeDefined();
      expect(createLayouter(stage, new Map())(type ?? '').size).toBe(bytes.byteLength);
    }
  });

  it('sizes duplicate type names in their defining module and follows explicit imports', () => {
    const shared = '#define_import_path fixture::shared\nstruct Params { value: vec4<f32> }';
    const unrelated =
      '#define_import_path fixture::storage\nstruct Params { rows: array<vec4<u32>> }';
    const modules = new Map([
      ['fixture::shared', shared],
      ['fixture::storage', unrelated],
    ]);
    const imported = createLayouter(
      '#import fixture::shared::Params\nstruct Uniform { params: Params }',
      modules,
    );
    expect(imported('Uniform').size).toBe(16);
    const local = createLayouter('struct Params { value: vec4<f32> }', modules);
    expect(local('Params').size).toBe(16);
    expect(() => createLayouter(unrelated, modules)('Params')).toThrow(
      'unknown uniform member type',
    );
    expect(createLayouter('struct Params { value: f32 }', modules)('Params').size).toBe(4);
    expect(() => createLayouter('', modules)('Missing')).toThrow('unknown uniform member type');
  });
  it('give every uniform binding a 16-byte-multiple span', () => {
    const files = wgslFiles(SRC);
    const sources = files.map((file) => readFileSync(file, 'utf8'));
    const modules = new Map(
      sources.flatMap((source) => {
        const id = /^\s*#define_import_path\s+(\S+)/m.exec(source)?.[1];
        return id === undefined ? [] : [[id, source] as const];
      }),
    );
    const bindings: string[] = [];
    const unaligned: string[] = [];
    const sharedKernelPrelude = `${KERNEL_STANDARD_VIEW_UNIFORM}\n${KERNEL_STANDARD_MATERIAL_UNIFORM}\n${KERNEL_PLANAR_REFLECTION_STRUCT_WGSL}\n${KERNEL_PIPELINE_UNIFORM_HEADERS.map((rel) => readFileSync(join(SRC, rel), 'utf8')).join('\n')}\n`;
    files.forEach((file, index) => {
      const name = relative(SRC, file);
      const kernelPrelude =
        name.startsWith('kernel/pipeline-assets/') || name.startsWith('render-assets/')
          ? sharedKernelPrelude
          : '';
      const stages = composedStages[name] ?? [
        name.startsWith('kernel/pipeline-assets/') || name.startsWith('render-assets/')
          ? kernelPrelude + (sources[index] ?? '')
          : (sources[index] ?? ''),
      ];
      for (const [variant, source] of stages.entries()) {
        const layout = createLayouter(source, modules);
        for (const match of stripNonCode(source).matchAll(/var<uniform>\s+(\w+)\s*:\s*([^;]+);/g)) {
          const binding = `${name}[${variant}] ${match[1]}`;
          bindings.push(binding);
          try {
            const { size } = layout(match[2] ?? '');
            if (size % 16 !== 0) unaligned.push(`${binding}: ${match[2]} = ${size} bytes`);
          } catch (cause) {
            throw new Error(`Cannot size ${binding}: ${match[2]}`, { cause });
          }
        }
      }
    });
    expect(bindings.length).toBeGreaterThan(50);
    expect(unaligned).toEqual([]);
  });

  // naga lowers these to GLSL ES 3.1 builtins (findLSB, bitCount, ...), which
  // GLSL ES 3.0 rejects; only compute modules, absent on WebGL2, may use them.
  it('keep GLSL ES 3.1 bit builtins out of raster modules', () => {
    const offenders = wgslFiles(SRC).flatMap((file) => {
      const text = stripNonCode(readFileSync(file, 'utf8'));
      if (text.includes('@compute')) return [];
      const uses = text.match(
        /\b(firstTrailingBit|firstLeadingBit|countOneBits|countTrailingZeros|countLeadingZeros|reverseBits|extractBits|insertBits)\s*\(/g,
      );
      return uses ? [`${relative(SRC, file)}: ${uses.join(' ')}`] : [];
    });
    expect(offenders).toEqual([]);
  });
});
