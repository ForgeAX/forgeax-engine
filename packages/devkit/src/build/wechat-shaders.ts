import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import MagicString from 'magic-string';
import { normalizePath, parseAst } from 'vite';

export const WECHAT_SHADER_TABLE = 'shaders/builtin-sources.json';

// This module is statically linked to the entry and must have no runtime imports.
// The host chunk can itself evaluate shader constants before its exports are available.
export const wechatShaderModule = `let sources;
export async function loadWechatShaders(wx) {
  if (sources !== undefined) return;
  const data = await new Promise((resolve, reject) => {
    wx.getFileSystemManager().readCompressedFile({
      filePath: 'payload/${WECHAT_SHADER_TABLE}.br', compressionAlgorithm: 'br',
      success: result => resolve(result.data),
      fail: cause => reject(new Error('Cannot load packaged WeChat shader sources', { cause })),
    });
  });
  const table = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  if (!table || typeof table !== 'object' || Array.isArray(table) || Object.values(table).some(text => typeof text !== 'string'))
    throw new Error('Invalid packaged WeChat shader source table');
  sources = table;
}
export function builtinShader(key) {
  const text = sources?.[key];
  if (typeof text !== 'string') throw new Error('Missing packaged WeChat shader source ' + key);
  return text;
}`;

/** Externalize only the shader owner's raw WGSL imports. Leave game code, JS
 * expressions, generated shader variants and other package owners untouched. */
export function wechatShaderTable(modulePath: string) {
  const sources = new Map<string, string>();
  return {
    encode: () =>
      JSON.stringify(
        Object.fromEntries([...sources].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      ),
    transform(code: string, id: string, shaderDist: string) {
      if (dirname(id) !== shaderDist || !code.includes('.wgsl?raw')) return null;
      const result = new MagicString(code);
      for (const statement of parseAst(code).body) {
        if (statement.type !== 'VariableDeclaration' || statement.declarations.length !== 1)
          continue;
        const init = statement.declarations[0]?.init;
        if (init?.type !== 'Literal' || typeof init.value !== 'string') continue;
        // The shader publisher marks the exact origin of each raw module. If the
        // publisher changes shape the value stays inline and the size gate still runs.
        if (
          !/\/\/ src\/[^\r\n]+\.wgsl\?raw\r?\n$/.test(
            code.slice(Math.max(0, statement.start - 512), statement.start),
          )
        )
          continue;
        const key = createHash('sha256').update(init.value).digest('hex');
        sources.set(key, init.value);
        result.overwrite(init.start, init.end, `/* @__PURE__ */ __forgeaxBuiltinShader("${key}")`);
      }
      if (!result.hasChanged()) return null;
      result.prepend(
        `import { builtinShader as __forgeaxBuiltinShader } from ${JSON.stringify(normalizePath(modulePath))};\n`,
      );
      return { code: result.toString(), map: result.generateMap({ hires: 'boundary' }) };
    },
  };
}
