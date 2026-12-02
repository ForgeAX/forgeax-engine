import { Texture } from 'three/src/Three.Core.js';

/** A filtered environment's texture and the cube target texture it was filtered from. */
const filteredSources = new WeakMap<Texture, Texture>();

/**
 * A texture that stands for the filtered environment of `source`, as r187
 * `PMREMGenerator.fromCubemap` returns one. It names the environment the
 * source's capture or preparation publishes, and none until then.
 */
export function filteredEnvironmentTexture(source: Texture): Texture {
  const texture = new Texture();
  texture.name = 'PMREM.cubeUv';
  texture.isRenderTargetTexture = true;
  filteredSources.set(texture, source);
  return texture;
}

export function filteredEnvironmentSource(texture: Texture): Texture | undefined {
  return filteredSources.get(texture);
}
