/** Collect text before minification, including escaped Unicode in project modules.
 * Open user input admits the whole family unless the author selected a fixed corpus.
 */
export function wechatFonts(coverage?: 'project' | 'all') {
  const glyphs = new Set<number>();
  let allFonts = coverage === 'all';
  const observe = (code: string) => {
    if (allFonts) return;
    if (
      coverage !== 'project' &&
      /<(?:textarea|input)\b|\bcontentEditable\s*=(?!=)|createElement\(\s*['"](?:input|textarea)['"]\)/i.test(
        code,
      )
    ) {
      allFonts = true;
      return;
    }
    const text = code.replace(
      /\\u(?:\{([\da-fA-F]{1,6})\}|([\da-fA-F]{4}))/g,
      (encoded, braced, fixed) => {
        const value = Number.parseInt(braced ?? fixed, 16);
        return value <= 0x10ffff ? String.fromCodePoint(value) : encoded;
      },
    );
    for (const character of text) {
      const point = character.codePointAt(0) ?? 0;
      if (point > 127) glyphs.add(point);
    }
  };
  return { observe, points: () => (allFonts ? undefined : glyphs) };
}
