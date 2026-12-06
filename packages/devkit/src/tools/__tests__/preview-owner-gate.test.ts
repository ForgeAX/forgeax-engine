import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const toolsDir = dirname(fileURLToPath(import.meta.url));
const sourceRoot = resolve(toolsDir, '..');

describe('preview owner gate', () => {
  it('keeps the generic preview convenience wrapper and legacy registries out of domain preview catalog', async () => {
    const source = await readFile(resolve(sourceRoot, 'preview-catalog.ts'), 'utf8');

    expect(source).not.toMatch(/asset\.preview/);
    expect(source).not.toMatch(/PreviewSpec|previewRegistry|previewDispatcher/);
    expect(source).not.toMatch(/legacy.*preview|preview.*legacy/i);
    expect(source).not.toContain('new ToolRegistry');
    expect(source).not.toContain('new PreviewRegistry');
  });
});
