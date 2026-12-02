// Pure Font metric layout. Emits canonical position/UV quads with normal/tangent
// defaults; newlines move by lineHeight, missing glyphs use notdef when available.
// Renderer and Picking consume the same kernel without creating asset identities.

import { packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { err, type FontAsset, type GlyphMetric, type MeshAsset, ok } from '@forgeax/engine-types';

/** Layout output: per-glyph quad geometry + conservative sphere radius. */
export interface GlyphLayoutResult {
  /** Four vertices per glyph, in Geometry's canonical attribute vocabulary. */
  readonly attributes: Readonly<Record<'position' | 'normal' | 'uv' | 'tangent', Float32Array>>;
  /** Triangle indices (6 per glyph: two triangles). */
  readonly indices: Uint16Array | Uint32Array;
  readonly radius: number;
}

const NEWLINE = '\n'.codePointAt(0) as number;

export function createGlyphBuffers(glyphCount: number) {
  return {
    attributes: {
      position: new Float32Array(glyphCount * 12),
      normal: new Float32Array(glyphCount * 12),
      uv: new Float32Array(glyphCount * 8),
      tangent: new Float32Array(glyphCount * 16),
    },
    indices:
      glyphCount * 4 > 65536 ? new Uint32Array(glyphCount * 6) : new Uint16Array(glyphCount * 6),
  };
}

export function writeGlyphQuad(
  attributes: GlyphLayoutResult['attributes'],
  indices: Uint16Array | Uint32Array,
  g: number,
  x0: number,
  x1: number,
  yTop: number,
  yBot: number,
  region: GlyphMetric['region'],
  atlasWidth: number,
  atlasHeight: number,
): void {
  const u0 = region.x / atlasWidth;
  const u1 = (region.x + region.w) / atlasWidth;
  const v0 = region.y / atlasHeight;
  const v1 = (region.y + region.h) / atlasHeight;
  const vbase = g * 4;
  writeVertex(attributes, vbase, x0, yTop, u0, v0);
  writeVertex(attributes, vbase + 1, x1, yTop, u1, v0);
  writeVertex(attributes, vbase + 2, x1, yBot, u1, v1);
  writeVertex(attributes, vbase + 3, x0, yBot, u0, v1);
  indices.set([vbase, vbase + 1, vbase + 2, vbase, vbase + 2, vbase + 3], g * 6);
}

const maxQuadRadius = (r: number, x0: number, x1: number, y0: number, y1: number) =>
  Math.max(r, Math.hypot(x0, y0), Math.hypot(x1, y0), Math.hypot(x0, y1), Math.hypot(x1, y1));

export function layoutGlyphText(
  font: FontAsset,
  text: string,
  fontSize: number,
): GlyphLayoutResult {
  const s = fontSize;
  const { atlasWidth, atlasHeight, lineHeight } = font.common;
  const quads: Array<{ x0: number; y0: number; x1: number; y1: number; m: GlyphMetric }> = [];
  let penX = 0;
  let penY = 0;
  let maxCornerDist = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (cp === NEWLINE) {
      penX = 0;
      penY -= lineHeight * s;
      continue;
    }
    const metric = font.glyphs[cp] ?? font.notdef;
    if (metric === undefined) continue;
    const x0 = penX + metric.bearingX * s;
    const yBot = penY - metric.bearingY * s;
    const yTop = yBot + metric.size.h * s;
    const x1 = x0 + metric.size.w * s;
    quads.push({ x0, y0: yBot, x1, y1: yTop, m: metric });
    maxCornerDist = maxQuadRadius(maxCornerDist, x0, x1, yBot, yTop);
    penX += metric.advance * s;
  }

  const { attributes, indices } = createGlyphBuffers(quads.length);
  for (let g = 0; g < quads.length; g++) {
    const q = quads[g] as (typeof quads)[number];
    writeGlyphQuad(
      attributes,
      indices,
      g,
      q.x0,
      q.x1,
      q.y1,
      q.y0,
      q.m.region,
      atlasWidth,
      atlasHeight,
    );
  }
  return { attributes, indices, radius: maxCornerDist };
}

function writeVertex(
  out: GlyphLayoutResult['attributes'],
  vertexIndex: number,
  x: number,
  y: number,
  u: number,
  v: number,
): void {
  out.position[vertexIndex * 3] = x;
  out.position[vertexIndex * 3 + 1] = y;
  out.normal[vertexIndex * 3 + 2] = 1;
  out.uv[vertexIndex * 2] = u;
  out.uv[vertexIndex * 2 + 1] = v;
  out.tangent[vertexIndex * 4 + 3] = 1;
}

/** Build the MeshAsset POD (12-float stride) from a glyph layout. */
export function buildGlyphMeshAsset(layout: GlyphLayoutResult): MeshAsset {
  const { attributes, indices, radius } = layout;
  const vertexCount = attributes.position.length / 3;
  const packed = packInterleavedVertexAttributes(attributes, vertexCount).unwrap();
  return {
    kind: 'mesh',
    vertices: packed.vertices,
    indices,
    attributes,
    aabb: conservativeCubeAabb(radius),
    submeshes: [
      {
        indexOffset: 0,
        indexCount: indices.length,
        vertexCount,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Default' }],
  };
}

/** Conservative cube AABB centered at the anchor with half-side = layout radius. */
export function conservativeCubeAabb(radius: number): Float32Array {
  return Float32Array.of(-radius, -radius, -radius, radius, radius, radius);
}

export interface GlyphFontRun {
  readonly fontIndex: number;
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly vertexCount: number;
}
export interface GlyphFamilyLayout extends GlyphLayoutResult {
  readonly runs: readonly GlyphFontRun[];
  readonly advance: number;
  readonly ascent: number;
  readonly descent: number;
}
export interface GlyphFamilyLayoutOptions {
  readonly scale: number;
  readonly baseline?: number;
  readonly alignment?: 'left' | 'center';
  readonly letterSpacing?: number;
  readonly kerning?: readonly Readonly<Record<string, number>>[];
}

function validFamilyOptions(fonts: readonly FontAsset[], o: GlyphFamilyLayoutOptions): boolean {
  return (
    fonts.length > 0 &&
    Number.isFinite(o.scale) &&
    o.scale > 0 &&
    Number.isFinite(o.baseline ?? 0) &&
    Number.isFinite(o.letterSpacing ?? 0)
  );
}

export function layoutGlyphFamilyText(
  fonts: readonly FontAsset[],
  text: string,
  o: GlyphFamilyLayoutOptions,
) {
  if (!validFamilyOptions(fonts, o))
    return err({
      code: 'glyph-family-options-invalid' as const,
      expected: 'nonempty native FontAsset family and finite positive metric scale',
      hint: 'Resolve the source faces and pass actual layout metrics',
    });
  const primaryFont = fonts[0] as FontAsset;
  const quads: { fontIndex: number; metric: GlyphMetric; x: number; y: number }[] = [];
  const lines: { start: number; end: number; advance: number }[] = [];
  const spacing = o.letterSpacing ?? 0;
  let pen = 0,
    line = 0,
    lineStart = 0,
    previous = -1,
    previousFont = -1,
    ascent = 0,
    descent = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (ch === '\n') {
      lines.push({ start: lineStart, end: quads.length, advance: Math.max(0, pen - spacing) });
      lineStart = quads.length;
      line++;
      pen = 0;
      previous = previousFont = -1;
      continue;
    }
    const fontIndex = fonts.findIndex((font) => font.glyphs[cp] !== undefined);
    if (fontIndex < 0)
      return err({
        code: 'glyph-family-glyph-missing' as const,
        expected: 'a real glyph in the declared source fallback chain',
        hint: 'Import the missing glyph from the source face rather than substituting a system font',
        detail: { codepoint: cp, text },
      });
    if (previousFont === fontIndex)
      pen += (o.kerning?.[fontIndex]?.[`${previous},${cp}`] ?? 0) * o.scale;
    const font = fonts[fontIndex] as FontAsset;
    const metric = font.glyphs[cp] as GlyphMetric;
    ascent = Math.max(ascent, font.common.base);
    descent = Math.max(descent, font.common.lineHeight - font.common.base);
    quads.push({
      fontIndex,
      metric,
      x: pen + metric.bearingX * o.scale,
      y:
        (o.baseline ?? 0) -
        line * primaryFont.common.lineHeight * o.scale +
        (font.common.base - metric.bearingY) * o.scale,
    });
    pen += metric.advance * o.scale + spacing;
    previous = cp;
    previousFont = fontIndex;
  }
  lines.push({
    start: lineStart,
    end: quads.length,
    advance: Math.max(0, pen - (text.endsWith('\n') ? 0 : spacing)),
  });
  const { attributes, indices } = createGlyphBuffers(quads.length);
  const runs: {
    fontIndex: number;
    indexOffset: number;
    indexCount: number;
    vertexCount: number;
  }[] = [];
  let radius = 0,
    advance = 0;
  for (const row of lines) {
    advance = Math.max(advance, row.advance);
    for (let g = row.start; g < row.end; g++) {
      const q = quads[g] as (typeof quads)[number];
      const font = fonts[q.fontIndex] as FontAsset;
      const m = q.metric;
      const x = q.x - (o.alignment === 'center' ? row.advance / 2 : 0),
        x1 = x + m.size.w * o.scale,
        top = q.y,
        bottom = top - m.size.h * o.scale;
      writeGlyphQuad(
        attributes,
        indices,
        g,
        x,
        x1,
        top,
        bottom,
        m.region,
        font.common.atlasWidth,
        font.common.atlasHeight,
      );
      radius = maxQuadRadius(radius, x, x1, bottom, top);
      const last = runs.at(-1);
      if (last?.fontIndex === q.fontIndex) {
        last.indexCount += 6;
        last.vertexCount += 4;
      } else
        runs.push({ fontIndex: q.fontIndex, indexOffset: g * 6, indexCount: 6, vertexCount: 4 });
    }
  }
  return ok<GlyphFamilyLayout>({ attributes, indices, radius, runs, advance, ascent, descent });
}

export function buildGlyphFamilyMeshAsset(layout: GlyphFamilyLayout, fontCount: number): MeshAsset {
  const mesh = buildGlyphMeshAsset(layout);
  return {
    ...mesh,
    submeshes: layout.runs.map((run) => ({
      indexOffset: run.indexOffset,
      indexCount: run.indexCount,
      vertexCount: run.vertexCount,
      topology: 'triangle-list' as const,
      materialSlot: run.fontIndex,
    })),
    materialSlots: Array.from({ length: fontCount }, (_, index) => ({ slotName: `Font ${index}` })),
  };
}
