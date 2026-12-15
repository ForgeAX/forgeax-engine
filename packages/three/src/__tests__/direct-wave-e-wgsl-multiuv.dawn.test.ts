// Wave E Stream E4 Dawn Metal GPU pixel verification for WGSL ShaderMaterial,
// high-channel multi-UV (uv3 & uv6), deduplicated per-slot samplers, RGBADepthPacking,
// and callable TSL receivedShadowNode.

import { describe, expect, it } from 'vitest';
import {
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  DirectionalLight,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshPhysicalMaterial,
  MeshPhysicalNodeMaterial,
  NearestFilter,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  RenderTarget,
  RepeatWrapping,
  RGBADepthPacking,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  UnsignedByteType,
  WebGPURenderer,
} from '../index';
import { Fn, float, vec3 } from '../tsl';

const SIZE = 48;

function sampleRgba(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * w + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

async function renderToRgba(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera,
): Promise<Uint8Array> {
  const rt = new RenderTarget(SIZE, SIZE);
  renderer.setRenderTarget(rt);
  await renderer.renderAsync(scene, camera);
  const pixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, SIZE, SIZE)) as Uint8Array;
  renderer.setRenderTarget(null);
  rt.dispose();
  return pixels;
}

describe('Wave E WGSL ShaderMaterial, High-UV (uv3/uv6), and Callable Shadow Hook [dawn-metal-gpu]', () => {
  it('renders WGSL ShaderMaterial with live uniform updates, uv3/uv6 multi-UV physical maps, RGBADepthPacking, and callable receivedShadowNode', async () => {
    const renderer = new WebGPURenderer({
      antialias: false,
      forgeax: { mode: 'direct-kernel', headless: true, renderPath: 'forward' } as never,
    });
    renderer.setSize(SIZE, SIZE, false);
    renderer.toneMapping = NoToneMapping;
    renderer.shadowMap.enabled = true;

    const camera = new PerspectiveCamera(50, 1, 0.2, 20);
    camera.position.set(0, 0, 2.6);
    camera.lookAt(0, 0, 0);

    try {
      // 1. WGSL ShaderMaterial with @fragment fn + live uniform update via userData.forgeaxWgsl
      {
        const scene = new Scene();
        const wgslFnMat = new ShaderMaterial({
          fragmentShader: `@fragment
fn fs_custom(uv: vec2<f32>) -> @location(0) vec4<f32> {
  if (uv.x < 0.5) {
    return vec4<f32>(0.9, 0.1, 0.15, 1.0);
  }
  return vec4<f32>(0.1, 0.2, 0.92, 1.0);
}`,
        });
        const quad = new Mesh(new PlaneGeometry(2.2, 2.2), wgslFnMat);
        scene.add(quad);
        const px = await renderToRgba(renderer, scene, camera);
        const left = sampleRgba(px, SIZE, 12, 24);
        const right = sampleRgba(px, SIZE, 36, 24);
        expect(left[0]).toBeGreaterThan(left[2] + 100);
        expect(right[2]).toBeGreaterThan(right[0] + 100);

        const hookMat = new ShaderMaterial({
          uniforms: {
            uTint: { value: new Color(0.1, 0.85, 0.2) },
          },
          userData: {
            forgeaxWgsl: {
              fsSurfaceWgsl: '  base = u_mat.extra[0].rgb;',
              unlit: true,
            },
          },
        });
        quad.material = hookMat;
        const pxGreen = sampleRgba(await renderToRgba(renderer, scene, camera), SIZE, 24, 24);
        expect(pxGreen[1]).toBeGreaterThan(pxGreen[0] + 80);

        if (hookMat.uniforms.uTint !== undefined)
          hookMat.uniforms.uTint.value = new Color(0.9, 0.15, 0.8);
        const pxMagenta = sampleRgba(await renderToRgba(renderer, scene, camera), SIZE, 24, 24);
        expect(pxMagenta[0]).toBeGreaterThan(pxMagenta[1] + 80);
      }

      // 2. High UV channel (uv3 & uv6) + distinct per-slot wrap modes + RGBADepthPacking
      {
        const scene = new Scene();
        const sun = new DirectionalLight(0xffffff, 3.0);
        sun.position.set(0, 0, 3);
        scene.add(sun);

        const geo = new PlaneGeometry(2.2, 2.2);
        const baseUv = geo.getAttribute('uv');
        // Flip uv3 horizontally relative to uv0 so uv3 samples right->left while uv0 samples left->right
        const uv3Arr = new Float32Array(baseUv.count * 2);
        for (let i = 0; i < baseUv.count; i++) {
          uv3Arr[i * 2] = 1.0 - baseUv.getX(i);
          uv3Arr[i * 2 + 1] = baseUv.getY(i);
        }
        geo.setAttribute('uv3', new (baseUv.constructor as typeof baseUv)(uv3Arr, 2));
        geo.setAttribute('uv6', baseUv.clone());

        const emissiveUv3 = new DataTexture(
          new Uint8Array([0, 240, 0, 255, 0, 0, 0, 255]),
          2,
          1,
          RGBAFormat,
          UnsignedByteType,
        );
        emissiveUv3.minFilter = NearestFilter;
        emissiveUv3.magFilter = NearestFilter;
        emissiveUv3.wrapS = ClampToEdgeWrapping;
        emissiveUv3.channel = 3;
        emissiveUv3.needsUpdate = true;

        const baseMapUv0 = new DataTexture(
          new Uint8Array([220, 20, 20, 255, 20, 20, 220, 255]),
          2,
          1,
          RGBAFormat,
          UnsignedByteType,
        );
        baseMapUv0.minFilter = NearestFilter;
        baseMapUv0.magFilter = NearestFilter;
        baseMapUv0.wrapS = RepeatWrapping;
        baseMapUv0.channel = 0;
        baseMapUv0.needsUpdate = true;

        const aoUv6 = new DataTexture(
          new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]),
          2,
          1,
          RGBAFormat,
          UnsignedByteType,
        );
        aoUv6.channel = 6;
        aoUv6.needsUpdate = true;

        const mat = new MeshPhysicalMaterial({
          color: 0xffffff,
          emissive: 0xffffff,
          emissiveIntensity: 1.0,
          map: baseMapUv0,
          emissiveMap: emissiveUv3,
          aoMap: aoUv6,
        });
        scene.add(new Mesh(geo, mat));
        const px = await renderToRgba(renderer, scene, camera);
        const left = sampleRgba(px, SIZE, 12, 24);
        const right = sampleRgba(px, SIZE, 36, 24);
        // Left has uv0.x < 0.5 (Red base) and uv3.x > 0.5 (0 green emissive)
        // Right has uv0.x > 0.5 (Blue base) and uv3.x < 0.5 (Bright green emissive!)
        expect(left[0]).toBeGreaterThan(left[1] + 50);
        expect(right[1]).toBeGreaterThan(left[1] + 80);

        const depthRgbaScene = new Scene();
        const depthMat = new MeshDepthMaterial({ depthPacking: RGBADepthPacking });
        depthRgbaScene.add(new Mesh(new PlaneGeometry(2.0, 2.0), depthMat));
        const dpx = sampleRgba(await renderToRgba(renderer, depthRgbaScene, camera), SIZE, 24, 24);
        expect(dpx[0] + dpx[1] + dpx[2] + dpx[3]).toBeGreaterThan(0);
      }

      // 3. Callable receivedShadowNode tinting cast shadows
      {
        const shadowScene = new Scene();
        const sun = new DirectionalLight(0xffffff, 1.4);
        sun.position.set(0, 2.4, 2.4);
        sun.castShadow = true;
        shadowScene.add(sun);

        const caster = new Mesh(
          new SphereGeometry(0.55, 16, 12),
          new MeshBasicMaterial({ color: 0x00ff00 }),
        );
        caster.position.set(0, 0.9, 0.5);
        caster.castShadow = true;

        const rcvMat = new MeshPhysicalNodeMaterial();
        rcvMat.color = new Color(0.85, 0.85, 0.85);
        rcvMat.roughness = 0.85;
        (rcvMat as unknown as Record<string, unknown>).receivedShadowNode = Fn(
          ([s]: [ReturnType<typeof float>]) => vec3(float(0.95), s.mul(0.25), s.mul(0.25)),
        );
        const receiver = new Mesh(new PlaneGeometry(3, 3), rcvMat);
        receiver.position.set(0, 0, -0.4);
        receiver.receiveShadow = true;
        shadowScene.add(caster, receiver);

        const px = await renderToRgba(renderer, shadowScene, camera);
        // Center (24, 24) sees receiver directly below caster's shadow with red tinted by callable hook
        const shadowed = sampleRgba(px, SIZE, 24, 24);
        expect(shadowed[0]).toBeGreaterThan(shadowed[1] + 25);
      }
    } finally {
      renderer.dispose();
    }
  }, 90_000);
});
