import WebGLCubeRenderTarget from 'three/src/renderers/common/CubeRenderTarget.js';
import {
  HalfFloatType,
  type Scene,
  CubeCamera as SourceCubeCamera,
  type Texture,
  type Vector3,
} from 'three/src/Three.Core.js';
import { unsupported } from './errors';

/** Capture a cube camera through the renderer's own ordered operations. */
export const captureThreeCubeCamera = Symbol('captureThreeCubeCamera');
/** The filtered environment of a cube render target's texture. */
export const filterThreeEnvironment = Symbol('filterThreeEnvironment');

interface EnvironmentRenderer {
  [captureThreeCubeCamera](camera: SourceCubeCamera, scene: Scene): void;
  [filterThreeEnvironment](texture: Texture): Texture;
}

function environmentRenderer(renderer: object): EnvironmentRenderer | undefined {
  return captureThreeCubeCamera in renderer ? (renderer as EnvironmentRenderer) : undefined;
}

/**
 * r187 `CubeCamera`. With a `WebGLRenderer`, `update` hands the six faces and
 * their filtering to the renderer as one native capture, which completes on a
 * later frame; any other renderer keeps the r187 face-by-face update.
 */
export class CubeCamera extends SourceCubeCamera {
  override update(renderer: object, scene: Scene): void {
    const owner = environmentRenderer(renderer);
    if (owner === undefined)
      super.update(renderer as Parameters<SourceCubeCamera['update']>[0], scene);
    else owner[captureThreeCubeCamera](this, scene);
  }
}

/**
 * The r187 `PMREMGenerator` name for a `WebGLRenderer`. Filtering is native:
 * `fromCubemap` returns the filtered environment of a cube render target,
 * ready for `scene.environment` once the renderer has completed it, and
 * `fromScene` captures a scene into such a target first. Three's own PMREM
 * programs are never run, so its other sources stay rejected.
 */
export class PMREMGenerator {
  private readonly renderer: EnvironmentRenderer;

  constructor(renderer: object) {
    this.renderer =
      environmentRenderer(renderer) ??
      unsupported('PMREMGenerator requires a WebGLRenderer').unwrap();
  }

  fromCubemap(cubemap: Texture): { readonly texture: Texture; dispose(): void } {
    const texture = this.renderer[filterThreeEnvironment](cubemap);
    return { texture, dispose: () => texture.dispose() };
  }

  /**
   * r187 `fromScene`: the scene seen from `position` in six faces, filtered
   * natively. The capture runs with the renderer's next ordered operations.
   */
  fromScene(
    scene: Scene,
    sigma = 0,
    near = 0.1,
    far = 100,
    options: { readonly size?: number; readonly position?: Vector3 } = {},
  ): { readonly texture: Texture; dispose(): void } {
    // r187 blurs the base level by sigma with its own Gaussian; native filtering has none.
    if (sigma !== 0)
      unsupported(
        'PMREMGenerator.fromScene sigma: native environment filtering has no base-level blur; pass 0',
      ).unwrap();
    const target = new WebGLCubeRenderTarget(options.size ?? 256, { type: HalfFloatType });
    const camera = new CubeCamera(near, far, target);
    if (options.position !== undefined) camera.position.copy(options.position);
    this.renderer[captureThreeCubeCamera](camera, scene);
    const texture = this.renderer[filterThreeEnvironment](target.texture);
    return {
      texture,
      dispose: () => {
        texture.dispose();
        target.dispose();
      },
    };
  }

  fromEquirectangular(): never {
    return unsupported(
      'PMREMGenerator.fromEquirectangular; assign the equirect texture to scene.environment',
    ).unwrap();
  }

  /** Native filtering needs no program warm-up. */
  compileCubemapShader(): void {}

  compileEquirectangularShader(): void {}

  dispose(): void {}
}
