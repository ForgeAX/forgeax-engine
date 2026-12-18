import WebGLCubeRenderTarget from 'three/src/renderers/common/CubeRenderTarget.js';
import {
  HalfFloatType,
  type RenderTarget,
  type Scene,
  CubeCamera as SourceCubeCamera,
  Texture,
  type Vector3,
} from 'three/src/Three.Core.js';
import { invalid, unsupported } from './errors';

const filteredSources = new WeakMap<Texture, Texture>();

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

export const captureThreeCubeCamera = Symbol('captureThreeCubeCamera');
export const filterThreeEnvironment = Symbol('filterThreeEnvironment');

interface EnvironmentRenderer {
  [captureThreeCubeCamera](camera: SourceCubeCamera, scene: Scene, sigma?: number): void;
  [filterThreeEnvironment](texture: Texture): Texture;
}

function environmentRenderer(renderer: object): EnvironmentRenderer | undefined {
  return captureThreeCubeCamera in renderer ? (renderer as EnvironmentRenderer) : undefined;
}

export class CubeCamera extends SourceCubeCamera {
  override update(renderer: object, scene: Scene): void {
    const owner = environmentRenderer(renderer);
    if (owner === undefined) {
      super.update(renderer as Parameters<SourceCubeCamera['update']>[0], scene);
    } else {
      owner[captureThreeCubeCamera](this, scene);
    }
  }
}

export class PMREMGenerator {
  private readonly renderer: EnvironmentRenderer;
  constructor(renderer: object) {
    this.renderer =
      environmentRenderer(renderer) ??
      unsupported('PMREMGenerator requires a ForgeaX WebGLRenderer or WebGPURenderer').unwrap();
  }
  fromCubemap(cubemap: Texture): { readonly texture: Texture; dispose(): void } {
    const texture = this.renderer[filterThreeEnvironment](cubemap);
    return { texture, dispose: () => texture.dispose() };
  }
  fromScene(
    scene: Scene,
    sigma = 0,
    near = 0.1,
    far = 100,
    options: {
      readonly size?: number;
      readonly position?: Vector3;
      readonly renderTarget?: RenderTarget | { readonly _cubeTarget?: WebGLCubeRenderTarget };
    } = {},
  ): {
    readonly texture: Texture;
    readonly _cubeTarget: WebGLCubeRenderTarget;
    dispose(): void;
  } {
    if (!Number.isFinite(sigma) || sigma < 0) {
      invalid('PMREMGenerator.fromScene sigma must be a finite non-negative number').unwrap();
    }
    const reused =
      options.renderTarget instanceof WebGLCubeRenderTarget
        ? options.renderTarget
        : options.renderTarget && '_cubeTarget' in options.renderTarget
          ? options.renderTarget._cubeTarget
          : undefined;
    const ownsTarget = reused === undefined;
    const target =
      reused ?? new WebGLCubeRenderTarget(options.size ?? 256, { type: HalfFloatType });
    const camera = new CubeCamera(near, far, target);
    if (options.position !== undefined) camera.position.copy(options.position);
    this.renderer[captureThreeCubeCamera](camera, scene, sigma > 0 ? sigma : undefined);
    const texture = this.renderer[filterThreeEnvironment](target.texture);
    return {
      texture,
      _cubeTarget: target,
      dispose: () => {
        texture.dispose();
        if (ownsTarget) target.dispose();
      },
    };
  }
  fromEquirectangular(): never {
    return unsupported(
      'PMREMGenerator.fromEquirectangular; assign the equirect texture to scene.environment',
    ).unwrap();
  }
  compileCubemapShader(): void {}
  compileEquirectangularShader(): void {}
  dispose(): void {}
}
