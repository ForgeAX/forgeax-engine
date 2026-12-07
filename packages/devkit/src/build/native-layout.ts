/**
 * Paths inside a native game directory. The build emits them; every packager,
 * launcher and presentation reads them from here.
 */

export const NATIVE_GAME_ENTRY = 'game.mjs';

/** Window and identity facts the Player reads before it starts the game entry. */
export const PLAYER_CONFIG_FILE = 'player.json';
export const PLAYER_CONFIG_SCHEMA = 'forgeax-player/1';
/** One JSON line after 60 completed frames and one at exit. */
export const PLAYER_RECEIPT_SCHEMA = 'forgeax-player-receipt/1';

export type DesktopAddonPlatform = 'win32' | 'darwin' | 'linux';

export function desktopRenderAddonFile(platform: string, arch: string): string {
  return `forgeax-rhi-wgpu-native.${platform}-${arch}.node`;
}

export const DESKTOP_AUDIO_PACKAGE = 'node-web-audio-api';

export function desktopAudioAddonFile(platform: string, arch: string): string {
  const suffix = platform === 'win32' ? '-msvc' : platform === 'linux' ? '-gnu' : '';
  return `${DESKTOP_AUDIO_PACKAGE}.${platform}-${arch}${suffix}.node`;
}

/** Native binaries the desktop build places in the game directory, relative to its root. */
export function desktopGameAddons(platform: DesktopAddonPlatform, arch: string): readonly string[] {
  return [
    `native/${desktopRenderAddonFile(platform, arch)}`,
    `audio/${desktopAudioAddonFile(platform, arch)}`,
  ];
}
