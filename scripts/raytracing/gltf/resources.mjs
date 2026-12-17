import { numMipLevels } from '../../../packages/types/dist/index.mjs';

const SRGB_TO_LINEAR = Float32Array.from({ length: 256 }, (_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const linearToSrgb = (c) =>
  Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));

/**
 * The next mip of tightly packed RGBA8 texels: a 2x2 box filter, clamped at odd edges. Colour
 * channels of an sRGB image are averaged in linear light, as a filtered GPU blit of an
 * `rgba8unorm-srgb` texture does; alpha is always linear.
 */
export function boxDownsampleRgba8(bytes, width, height, srgb) {
  const w = Math.max(1, width >> 1);
  const h = Math.max(1, height >> 1);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.min(height - 1, y * 2);
    const y1 = Math.min(height - 1, y * 2 + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.min(width - 1, x * 2);
      const x1 = Math.min(width - 1, x * 2 + 1);
      const taps = [y0 * width + x0, y0 * width + x1, y1 * width + x0, y1 * width + x1];
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (const tap of taps) {
          const v = bytes[tap * 4 + c];
          sum += srgb && c < 3 ? SRGB_TO_LINEAR[v] : v;
        }
        out[(y * w + x) * 4 + c] = srgb && c < 3 ? linearToSrgb(sum / 4) : Math.round(sum / 4);
      }
    }
  }
  return { bytes: out, width: w, height: h };
}
/** Original imported textures, mip chains and scene snapshot shared by reference carriers. */
export async function createGltfResources(device, _compile, prepared, load, progress = () => {}) {
  const owned = [];
  const graphTextures = [];
  const dispose = () => {
    for (const texture of owned) device.destroyTexture(texture);
    owned.length = 0;
  };
  try {
    const scene = {
      ...prepared.scene,
      instanceAttributes: new Map(prepared.scene.instanceAttributes),
    };
    for (const key of ['triangles', 'nodes', 'attributes']) scene[key] = await load(`${key}.bin`);
    const textures = new Map(),
      samplers = new Map();
    const address = (v) =>
      v === 33071 ? 'clamp-to-edge' : v === 33648 ? 'mirror-repeat' : 'repeat';
    for (const [id, s] of (prepared.samplers ?? []).entries())
      samplers.set(
        id,
        device
          .createSampler({
            addressModeU: address(s.wrapS),
            addressModeV: address(s.wrapT),
            magFilter: s.magFilter === 9728 ? 'nearest' : 'linear',
            minFilter: [9728, 9984, 9986].includes(s.minFilter) ? 'nearest' : 'linear',
            mipmapFilter: [9984, 9985].includes(s.minFilter) ? 'nearest' : 'linear',
          })
          .unwrap(),
      );
    const defaultSampler = device
      .createSampler({
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
      })
      .unwrap();
    progress('Uploading original textures and building mip chains');
    for (const image of prepared.images) {
      const format = image.colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
      const levels = numMipLevels(image);
      const texture = device
        .createTexture({
          label: `gltf.image-${image.id}`,
          size: { width: image.width, height: image.height },
          format,
          usage: 23,
          mipLevelCount: levels,
        })
        .unwrap();
      owned.push(texture);
      // The engine builds mip chains in its kernel; this reference carrier owns a bare
      // device, so it fills the chain on the CPU.
      let level = {
        bytes: new Uint8Array(await load(`image-${image.id}.bin`)),
        width: image.width,
        height: image.height,
      };
      for (let mipLevel = 0; mipLevel < levels; mipLevel++) {
        if (mipLevel > 0) {
          level = boxDownsampleRgba8(
            level.bytes,
            level.width,
            level.height,
            image.colorSpace === 'srgb',
          );
        }
        device.queue
          .writeTexture(
            { texture, mipLevel },
            level.bytes,
            { bytesPerRow: level.width * 4 },
            { width: level.width, height: level.height },
          )
          .unwrap();
      }
      const view = device.createTextureView(texture, {}).unwrap();
      textures.set(image.id, view);
      graphTextures.push({
        texture,
        view,
        label: `gltf.image-${image.id}`,
        descriptor: {
          size: { width: image.width, height: image.height },
          format,
          usage: 23,
          mipLevelCount: levels,
        },
      });
    }
    const resolveTexture = (value) => {
      const view = textures.get(value.texture);
      if (!view) throw new Error(`Missing original texture ${value.texture}`);
      return { ok: true, value: { view, sampler: samplers.get(value.sampler) ?? defaultSampler } };
    };
    return {
      scene,
      resolveTexture,
      dispose,
      importTextures(graph) {
        return new Map(
          graphTextures.map(({ texture, view, label, descriptor }) => {
            const imported = graph.importTexture(label, descriptor, () => texture).unwrap();
            return [view, graph.importView(imported, {}, () => view).unwrap()];
          }),
        );
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
