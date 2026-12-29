import { STANDARD_GBUFFER_WGSL } from '../../embedded-wgsl.js';
import { KERNEL_WGSL_IBL_ENERGY_COMP } from '../shared-pbr-wgsl.js';
import { BAKED_FIELD_WGSL_ASSETS } from '../wgsl-slices/baked-field.js';
import { POST_SHARED_WGSL_ASSETS } from '../wgsl-slices/post-shared.js';

// --- Baked Field ---
export type BakedFieldGBufferMode = 'float' | 'packed-full' | 'packed-compact';
const BAKED_FIELD_STANDARD_GBUFFER = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

const WGSL_BAKED_VIEW_STRUCT = BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/baked-view-struct'];

const WGSL_BAKED_FIELD_SAMPLER = BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/sampler'];

function buildNormalDecl(mode: BakedFieldGBufferMode): string {
  return mode === 'float'
    ? '@group(0) @binding(6) var gbufferNormal: texture_2d<f32>;'
    : BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/build-normal-decl'].replaceAll(
        '__FX_TPL_0__',
        String(BAKED_FIELD_STANDARD_GBUFFER),
      );
}

function buildNormalDecodeSnippet(
  mode: BakedFieldGBufferMode,
  pixelVar: string,
  depthVar: string,
  posVar: string,
  normalVar: string,
  abortStmt: string,
): string {
  if (mode === 'packed-compact') {
    return POST_SHARED_WGSL_ASSETS['post/shared/abort-stmt']
      .replaceAll('__FX_TPL_0__', String(pixelVar))
      .replaceAll('__FX_TPL_1__', String(pixelVar))
      .replaceAll('__FX_TPL_2__', String(depthVar))
      .replaceAll('__FX_TPL_3__', String(depthVar))
      .replaceAll('__FX_TPL_4__', String(pixelVar))
      .replaceAll('__FX_TPL_5__', String(abortStmt))
      .replaceAll('__FX_TPL_6__', String(posVar))
      .replaceAll('__FX_TPL_7__', String(pixelVar))
      .replaceAll('__FX_TPL_8__', String(depthVar))
      .replaceAll('__FX_TPL_9__', String(normalVar))
      .replaceAll('__FX_TPL_10__', String(pixelVar));
  }
  if (mode === 'packed-full') {
    return POST_SHARED_WGSL_ASSETS['post/shared/gbuffer-normal-decode-packed']
      .replaceAll('__FX_TPL_0__', String(pixelVar))
      .replaceAll('__FX_TPL_1__', String(pixelVar))
      .replaceAll('__FX_TPL_2__', String(depthVar))
      .replaceAll('__FX_TPL_3__', String(depthVar))
      .replaceAll('__FX_TPL_4__', String(pixelVar))
      .replaceAll('__FX_TPL_5__', String(abortStmt))
      .replaceAll('__FX_TPL_6__', String(posVar))
      .replaceAll('__FX_TPL_7__', String(pixelVar))
      .replaceAll('__FX_TPL_8__', String(depthVar))
      .replaceAll('__FX_TPL_9__', String(normalVar))
      .replaceAll('__FX_TPL_10__', String(pixelVar));
  }
  return POST_SHARED_WGSL_ASSETS['post/shared/gbuffer-normal-decode-float']
    .replaceAll('__FX_TPL_0__', String(pixelVar))
    .replaceAll('__FX_TPL_1__', String(pixelVar))
    .replaceAll('__FX_TPL_2__', String(depthVar))
    .replaceAll('__FX_TPL_3__', String(depthVar))
    .replaceAll('__FX_TPL_4__', String(pixelVar))
    .replaceAll('__FX_TPL_5__', String(abortStmt))
    .replaceAll('__FX_TPL_6__', String(posVar))
    .replaceAll('__FX_TPL_7__', String(pixelVar))
    .replaceAll('__FX_TPL_8__', String(depthVar))
    .replaceAll('__FX_TPL_9__', String(pixelVar))
    .replaceAll('__FX_TPL_10__', String(normalVar))
    .replaceAll('__FX_TPL_11__', String(pixelVar))
    .replaceAll('__FX_TPL_12__', String(pixelVar));
}

export function buildBakedFieldGatherWgsl(mode: BakedFieldGBufferMode): string {
  const normalDecl = buildNormalDecl(mode);
  const decodeNormal = buildNormalDecodeSnippet(
    mode,
    'pixel',
    'depth',
    'position',
    'normal',
    'return',
  );
  return BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/decode-normal']
    .replaceAll('__FX_TPL_0__', String(WGSL_BAKED_VIEW_STRUCT))
    .replaceAll('__FX_TPL_1__', String(WGSL_BAKED_FIELD_SAMPLER))
    .replaceAll('__FX_TPL_2__', String(normalDecl))
    .replaceAll('__FX_TPL_3__', String(decodeNormal));
}

export function buildBakedFieldUpsampleWgsl(mode: BakedFieldGBufferMode): string {
  const normalDecl = buildNormalDecl(mode);
  const decodePixelNormal = buildNormalDecodeSnippet(
    mode,
    'pixel',
    'depth',
    'position',
    'normal',
    'return',
  );
  const decodeSourceNormal = buildNormalDecodeSnippet(
    mode,
    'source',
    'sourceDepth',
    'sourcePosition',
    'sourceNormal',
    'continue',
  );
  return BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/decode-source-normal']
    .replaceAll('__FX_TPL_0__', String(WGSL_BAKED_VIEW_STRUCT))
    .replaceAll('__FX_TPL_1__', String(WGSL_BAKED_FIELD_SAMPLER))
    .replaceAll('__FX_TPL_2__', String(normalDecl))
    .replaceAll('__FX_TPL_3__', String(decodePixelNormal))
    .replaceAll('__FX_TPL_4__', String(decodeSourceNormal));
}

function buildCompositeDecodeSurface(mode: BakedFieldGBufferMode): string {
  if (mode === 'packed-compact') {
    return POST_SHARED_WGSL_ASSETS['post/shared/compact'];
  }
  if (mode === 'packed-full') {
    return POST_SHARED_WGSL_ASSETS['post/shared/build-composite-decode-surface'];
  }
  return POST_SHARED_WGSL_ASSETS['post/shared/baked-composite-surface-decode'];
}

export function buildBakedFieldCompositeWgsl(mode: BakedFieldGBufferMode): string {
  const gbufBindings =
    mode === 'float'
      ? BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/gbuf-bindings']
      : BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/gbuf-bindings-packed'].replaceAll(
          '__FX_TPL_0__',
          String(BAKED_FIELD_STANDARD_GBUFFER),
        );
  const decodeSurface = buildCompositeDecodeSurface(mode);
  return BAKED_FIELD_WGSL_ASSETS['lighting/baked-field/decode-surface']
    .replaceAll('__FX_TPL_0__', String(WGSL_BAKED_VIEW_STRUCT))
    .replaceAll('__FX_TPL_1__', String(gbufBindings))
    .replaceAll('__FX_TPL_2__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_3__', String(decodeSurface));
}
