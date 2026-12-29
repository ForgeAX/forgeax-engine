// Bake small UE source previews once. The HUD never opens the full volume on the UI thread.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { linearChannelToSrgb } from '@forgeax/engine/types';
import { ueCloudRefs } from '@forgeax-assets/ue-volumetric-clouds/references';

export function cloudThumbnails() {
  const manifest = createRequire(resolve(process.cwd(), 'package.json')).resolve(
    '@forgeax-assets/ue-volumetric-clouds/package.json',
  );
  const result: Record<string, string> = {};
  function preview(id: string, name: string, size: number, half: boolean, volume: boolean) {
    const bytes = readFileSync(resolve(dirname(manifest), 'assets/textures', name + '.raw'));
    const pixels = Buffer.alloc(48 * 48 * 3);
    const base = volume ? Math.floor(size / 2) * size * size : 0;
    for (let i = 0; i < 48 * 48; i++) {
      const x = Math.floor((((i % 48) + 0.5) * size) / 48),
        y = Math.floor(((Math.floor(i / 48) + 0.5) * size) / 48);
      const first = (base + x + y * size) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const offset = first + channel;
        const value = half ? halfChannel(bytes.readUInt16LE(offset * 2)) : bytes[offset] / 255;
        pixels[3 * i + channel] = Math.round(255 * (volume ? value : linearChannelToSrgb(value)));
      }
    }
    result[id] = pixels.toString('base64');
  }
  preview(ueCloudRefs.profile.$asset, 'T_Profile_08', 256, true, false);
  preview(ueCloudRefs.pattern.$asset, 'T_CloudPattern', 256, true, false);
  preview(ueCloudRefs.mask.$asset, 'T_CloudMask', 1024, false, false);
  preview(ueCloudRefs.noise.$asset, 'VT_PerlinWorley_Balanced', 128, false, true);
  preview(ueCloudRefs.lightning.$asset, 'VT_Lightning', 64, false, true);
  preview(ueCloudRefs.defaultVolume.$asset, 'DefaultVolumeTexture', 4, false, true);
  preview(ueCloudRefs.black.$asset, 'Black_1x1_EXR_Texture', 1, true, false);
  return result;
}
function halfChannel(bits: number): number {
  if (bits & 0x8000) return 0;
  const exponent = bits >>> 10;
  if (exponent >= 15) return 1;
  const mantissa = bits & 0x3ff;
  return exponent ? (1024 + mantissa) * 2 ** (exponent - 25) : mantissa * 2 ** -24;
}
