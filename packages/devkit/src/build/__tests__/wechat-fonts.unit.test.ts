import { expect, it } from 'vitest';
import { emitNativeUiFonts } from '../native-game-source.js';
import { wechatFonts } from '../wechat-fonts.js';

async function publication(points?: ReadonlySet<number>) {
  const files = new Map<string, Uint8Array>();
  await emitNativeUiFonts((name, data) => files.set(name, data), points);
  const css = new TextDecoder().decode(files.get('ui-fonts/index.css'));
  const ranges = [...css.matchAll(/U\+([\da-f]+)(?:-([\da-f]+))?/gi)];
  for (const [, path] of css.matchAll(/url\(\.\/(files\/[\w-]+\.woff2)\)/g))
    expect(files.has(`ui-fonts/${path}`)).toBe(true);
  return {
    files,
    covers: (point: number) =>
      ranges.some(
        ([, lo, hi]) =>
          lo !== undefined &&
          Number.parseInt(lo, 16) <= point &&
          Number.parseInt(hi ?? lo, 16) >= point,
      ),
  };
}

it('emits the stylesheet and exact Noto blocks for authored and escaped glyphs', async () => {
  const fonts = wechatFonts();
  fonts.observe('target.isContentEditable || "\u6e38\u620f"');
  fonts.observe('"\\u5fae\\u{4fe1}"');
  const selected = await publication(fonts.points());
  const latin = await publication(new Set());
  const all = await publication(wechatFonts('all').points());
  expect(selected.files.has('ui-fonts/LICENSE')).toBe(true);
  expect(selected.files.has('ui-fonts/files/noto-sans-sc-latin-wght-normal.woff2')).toBe(true);
  for (const glyph of '\u6e38\u620f\u5fae\u4fe1') {
    expect(latin.covers(glyph.charCodeAt(0))).toBe(false);
    expect(selected.covers(glyph.charCodeAt(0))).toBe(true);
  }
  expect(selected.files.size).toBeLessThan(all.files.size);
  for (const [path, bytes] of selected.files)
    if (path.endsWith('.woff2')) expect(bytes).toEqual(all.files.get(path));
});

it.each([
  '<input type="text">',
  '<textarea>',
  'box.contentEditable = true',
  'document.createElement("input")',
])('preserves runtime input coverage for %s', (source) => {
  const auto = wechatFonts();
  const fixed = wechatFonts('project');
  auto.observe(source);
  fixed.observe(source);
  expect(auto.points()).toBeUndefined();
  expect(fixed.points()).toBeDefined();
});
