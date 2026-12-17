import { expect, it } from 'vitest';
import { BOTTOM, nativeImageFixture, TOP } from './native-binding-image.fixture';

it('a kernel on the native binding copies a real html canvas into its texture', async () => {
  const fixture = await nativeImageFixture('html');
  try {
    expect(fixture.copy().ok).toBe(true);
    expect(await fixture.read()).toEqual({ top: TOP, bottom: BOTTOM });
    expect(fixture.deviceErrors).toEqual([]);
    expect(fixture.gl.getError()).toBe(fixture.gl.NO_ERROR);
  } finally {
    fixture.dispose();
  }
});

it('preserves the WebGL downlevel rejection of OffscreenCanvas copies', async () => {
  const fixture = await nativeImageFixture('offscreen');
  try {
    const copied = fixture.copy();
    await fixture.read();
    const reported = copied.ok ? fixture.deviceErrors.join('\n') : JSON.stringify(copied.error);
    expect(reported).toMatch(/UNRESTRICTED_EXTERNAL_TEXTURE_COPIES/);
  } finally {
    fixture.dispose();
  }
});
