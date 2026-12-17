import { expect, it } from 'vitest';
import { emitDesktopAudioPayload } from '../build/desktop.js';
import { desktopGameAddons, desktopRenderAddonFile } from '../build/native-layout.js';
import { windowsNativeTarget } from '../native-package.js';
import { macosNativeTarget } from '../native-package-macos.js';

async function emittedAddons(platform: 'win32' | 'darwin', arch: string): Promise<string[]> {
  const emitted = [`native/${desktopRenderAddonFile(platform, arch)}`];
  await emitDesktopAudioPayload(platform, arch, (name) => {
    if (name.endsWith('.node')) emitted.push(name);
  });
  return emitted.sort();
}

it('requires in a Windows package exactly the native binaries the desktop build emits', async () => {
  const emitted = await emittedAddons('win32', 'x64');
  expect([...windowsNativeTarget.addons].sort()).toEqual(emitted);
  expect([...desktopGameAddons('win32', 'x64')].sort()).toEqual(emitted);
});

it('requires in a macOS package exactly the native binaries the desktop build emits', async () => {
  const emitted = await emittedAddons('darwin', 'arm64');
  expect([...macosNativeTarget.addons].sort()).toEqual(emitted);
  expect([...desktopGameAddons('darwin', 'arm64')].sort()).toEqual(emitted);
});
