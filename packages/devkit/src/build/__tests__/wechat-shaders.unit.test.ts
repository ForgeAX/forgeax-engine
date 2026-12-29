import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { expect, it } from 'vitest';
import { WECHAT_SHADER_TABLE, wechatShaderModule, wechatShaderTable } from '../wechat-shaders.js';

it('round trips raw WGSL from the shader dist modules through a single native resource', async () => {
  const require = createRequire(import.meta.url);
  const shader = require.resolve('@forgeax/engine-shader/package.json');
  const dist = resolve(dirname(shader), 'dist');
  const table = wechatShaderTable(resolve(dist, 'wechat-shaders.ts'));
  const references: string[] = [];
  let transformedFiles = 0;
  for (const file of (await readdir(dist)).filter((name) => name.endsWith('.mjs')).sort()) {
    const path = resolve(dist, file);
    const source = await readFile(path, 'utf8');
    const transformed = table.transform(source, path, dist);
    if (!transformed) continue;
    transformedFiles += 1;
    for (const match of transformed.code.matchAll(/__forgeaxBuiltinShader\("([a-f0-9]{64})"\)/g))
      references.push(match[1] ?? '');
  }
  const encoded = table.encode();
  const decoded = JSON.parse(encoded) as Record<string, string>;
  expect(transformedFiles).toBeGreaterThan(0);
  expect(Object.keys(decoded).length).toBeGreaterThan(0);
  expect(new Set(references)).toEqual(new Set(Object.keys(decoded)));
  const compressed = brotliCompressSync(encoded, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 1 },
  });
  const bindings = runInNewContext(
    `${wechatShaderModule.replaceAll('export ', '')}\n({ loadWechatShaders, builtinShader })`,
    { TextDecoder },
  ) as { loadWechatShaders(wx: unknown): Promise<void>; builtinShader(key: string): string };
  const paths: string[] = [];
  const wx = {
    getFileSystemManager: () => ({
      readCompressedFile(o: {
        compressionAlgorithm: string;
        filePath: string;
        success(data: { data: Uint8Array }): void;
        fail(error: Error): void;
      }) {
        paths.push(`${o.compressionAlgorithm}:${o.filePath}`);
        if (paths.length === 1) o.fail(new Error('unavailable'));
        else o.success({ data: brotliDecompressSync(compressed) });
      },
    }),
  };
  await expect(bindings.loadWechatShaders(wx)).rejects.toThrow('Cannot load packaged');
  await bindings.loadWechatShaders(wx);
  await bindings.loadWechatShaders(wx);
  expect(paths).toEqual(Array(2).fill(`br:payload/${WECHAT_SHADER_TABLE}.br`));
  for (const key of Object.keys(decoded))
    expect(createHash('sha256').update(bindings.builtinShader(key)).digest('hex')).toBe(key);
  expect(() => bindings.builtinShader('absent')).toThrow('Missing packaged');
});

it('preserves the original string, including line offsets, and ignores foreign modules', () => {
  const dist = resolve('shader/dist');
  const table = wechatShaderTable(resolve('wechat-shaders.ts'));
  const text = '\n\n// sample\r\nfn f() {}\n';
  const source = `// src/basic.wgsl?raw\nvar raw = ${JSON.stringify(text)};\nvar other = "keep";`;
  expect(table.transform(source, resolve('game/dist/main.js'), dist)).toBeNull();
  expect(table.transform(source, resolve(dist, 'index.mjs'), dist)?.code).toContain(
    'var other = "keep"',
  );
  expect(Object.values(JSON.parse(table.encode()))).toEqual([text]);
});
