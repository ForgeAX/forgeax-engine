import { describe, expect, it, vi } from 'vitest';
import { createNativeUiBundle, openNativeUiBundle } from '../native-bundle.js';

describe('native UI bundle', () => {
  it('resolves emitted CSS URLs and validates explicit dynamic assets', async () => {
    const stage = vi.fn(() => true);
    const manifest = createNativeUiBundle({
      stylesheet: '/assets/ui.css',
      css: 'div { background: url(./icon.svg#part); mask: url(#clip); }',
      emitted: ['/assets/ui.css', '/assets/icon.svg'],
      stage,
      dynamic: [{ source: 'icons/index.json', paths: ['/icons/gear.webp'] }],
    });
    expect(stage).toHaveBeenCalledExactlyOnceWith('/icons/gear.webp');
    const file = Uint8Array.of(42);
    const read = vi.fn(async () => file);
    const bundle = openNativeUiBundle(manifest, 'https://example.invalid/', read);
    expect(await bundle.read('https://example.invalid/assets/icon.svg?rev=1#part')).toBe(file);
    expect(read).toHaveBeenCalledExactlyOnceWith('assets/icon.svg');
    expect(bundle.resolve('/icons/gear.webp')).toBe('icons/gear.webp');
    await expect(bundle.read('https://foreign.invalid/assets/icon.svg')).rejects.toThrow('not in');
  });

  it('reports missing resource URLs at build time', () => {
    expect(() =>
      createNativeUiBundle({
        stylesheet: '/assets/ui.css',
        css: 'div { background: url(./missing.svg); }',
        emitted: ['/assets/ui.css'],
        stage: () => false,
        dynamic: [{ source: 'icons/index.json', paths: ['/icons/gear.webp'] }],
      }),
    ).toThrow(/\/assets\/ui\.css:1:.*missing\.svg[\s\S]*icons\/index\.json: \/icons\/gear\.webp/);
  });
});
