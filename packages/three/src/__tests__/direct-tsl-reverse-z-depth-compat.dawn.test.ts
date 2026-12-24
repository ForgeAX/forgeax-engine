import {
  type KernelAssetApi,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';
import {
  clamp,
  Fn,
  float,
  If,
  oneMinus,
  pass,
  screenUV,
  texture,
  uniform,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { DepthTexture, PostProcessing, WebGPURenderer } from '../index';
import { compileTslPostGraph } from '../tsl/post-feature-adapter';

function sampleRgba(
  pixels: Uint8Array,
  width: number,
  height: number,
  u: number,
  v: number,
): readonly [number, number, number, number] {
  const x = Math.min(width - 1, Math.max(0, Math.floor(width * u)));
  const y = Math.min(height - 1, Math.max(0, Math.floor(height * v)));
  const idx = (y * width + x) * 4;
  return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0, pixels[idx + 3] ?? 0];
}

function computeWebGpuStandardZProjInv(camera: PerspectiveCamera): Matrix4 {
  const top = camera.near * Math.tan((camera.fov * Math.PI) / 360);
  const height = 2 * top;
  const width = camera.aspect * height;
  const proj = new Matrix4().makePerspective(
    -width * 0.5,
    width * 0.5,
    top,
    -top,
    camera.near,
    camera.far,
    WebGPUCoordinateSystem,
  );
  return proj.invert();
}

describe('Reverse-Z Three.js TSL depth compat on Dawn GPU (#5944)', () => {
  for (const antialias of [false, true] as const) {
    it(`restores Standard-Z sky test (d >= 0.999999) and fx_tsl getViewPosition(uv, d, projInv) distance (antialias=${String(antialias)})`, async () => {
      if (!isNativeRenderKernelAvailable()) return;
      const width = 160;
      const height = 100;
      const kernel = createNativeRenderKernel({ width, height }).unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
        antialias,
      });
      await renderer.init();
      renderer.setSize(width, height, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      const camera = new PerspectiveCamera(60, width / height, 0.5, 50);
      camera.position.set(0, 0, 0);
      camera.lookAt(0, 0, -1);
      camera.updateProjectionMatrix();

      // Foreground wall strictly on the left half (world z = -5.0 -> distance = 5.0m);
      // right half stays clear sky (raw Reverse-Z depth = 0.0 -> Standard-Z 1.0).
      const wall = new Mesh(
        new PlaneGeometry(4.0, 6.0),
        new MeshBasicMaterial({ color: 0x224466 }),
      );
      wall.position.set(-2.2, 0, -5.0);
      scene.add(wall);

      const uProjInv = uniform(computeWebGpuStandardZProjInv(camera));
      const scenePass = pass(scene, camera);

      const postOut = Fn(() => {
        const d = scenePass.getTextureNode('depth').sample(screenUV).r;
        const outColor = vec4(0.0, 0.0, 1.0, 1.0).toVar();
        If(d.lessThan(0.999999), () => {
          const ndc = vec4(
            screenUV.x.mul(2.0).sub(1.0),
            oneMinus(screenUV.y).mul(2.0).sub(1.0),
            d,
            float(1.0),
          );
          const v4 = uProjInv.mul(ndc);
          const viewDist = v4.z.div(v4.w).negate();
          outColor.assign(vec4(clamp(viewDist.div(10.0), 0.0, 1.0), d, float(0.0), float(1.0)));
        });
        return outColor;
      })();

      const post = new PostProcessing(renderer, postOut);
      post.outputColorTransform = false;

      try {
        const plan = compileTslPostGraph(postOut, {
          outputColorTransform: false,
          toneMapping: NoToneMapping,
        });
        expect(plan).toBeDefined();
        const harness = renderer as unknown as {
          readyDirect(): {
            renderAndReadback(
              s: Scene,
              c: PerspectiveCamera,
              o: Record<string, unknown>,
            ): Promise<{ readonly pixels: Uint8Array }>;
          };
          buildDirectRenderOptions(
            h: unknown,
            s: Scene,
            c: PerspectiveCamera,
          ): Record<string, unknown>;
        };
        const host = harness.readyDirect();
        const opts = {
          ...harness.buildDirectRenderOptions(host, scene, camera),
          postPlan: plan,
        };
        const rb = await host.renderAndReadback(scene, camera, opts);

        // Right half (open sky): d >= 0.999999 -> blue (0, 0, 255).
        const [skyR, skyG, skyB] = sampleRgba(rb.pixels, width, height, 0.8, 0.5);
        expect(skyR).toBeLessThan(8);
        expect(skyG).toBeLessThan(8);
        expect(skyB).toBeGreaterThan(247);

        // Left half (wall at z = -5.0): d_std = 50*(5-0.5)/(5*(50-0.5)) = 0.90909 (~232/255),
        // linear viewDist / 10.0 = 0.50 (~128/255), and blue = 0 (not misclassified as sky).
        const [wallR, wallG, wallB] = sampleRgba(rb.pixels, width, height, 0.25, 0.5);
        expect(wallB).toBeLessThan(8);
        expect(wallR).toBeGreaterThan(118);
        expect(wallR).toBeLessThan(138);
        expect(wallG).toBeGreaterThan(222);
        expect(wallG).toBeLessThan(242);
      } finally {
        post.dispose();
        renderer.dispose();
        kernel.dispose();
      }
    });
  }

  it('keeps external non-main-scene DepthTexture raw depth un-flipped on Dawn GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 64;
    const height = 64;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = NoToneMapping;

    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.5, 50);
    const scenePass = pass(scene, camera);
    const extDepth = new DepthTexture(width, height);
    const tExt = texture(extDepth);

    const postOut = Fn(() => {
      const extD = tExt.sample(screenUV).r;
      const base = scenePass.getTextureNode().sample(screenUV).rgb.mul(0.0);
      return vec4(base.add(vec4(extD, extD, extD, 1.0).xyz), 1.0);
    })();
    const post = new PostProcessing(renderer, postOut);
    post.outputColorTransform = false;

    const kernelRenderer = renderer.getKernelSceneRenderer();
    const assets = (kernel as unknown as { readonly assets?: KernelAssetApi }).assets;
    expect(kernelRenderer).toBeDefined();
    expect(assets).toBeDefined();
    if (!kernelRenderer || !assets) {
      post.dispose();
      renderer.dispose();
      kernel.dispose();
      return;
    }

    // Create a non-Reverse-Z GPU DEPTH32_FLOAT texture and clear it to raw depth 0.25.
    const createdTex = assets.createTexture({
      width,
      height,
      format: TEXTURE_FORMAT_DEPTH32_FLOAT,
      mipLevelCount: 1,
      usage: 0x04 | 0x10,
      label: 'test.external.non-revz-depth',
    });
    expect(createdTex.ok).toBe(true);
    if (!createdTex.ok) return;
    const extTexId: TextureId = createdTex.value;

    const featReg = kernelRenderer.registerFeature({
      name: 'test.clear-ext-depth',
      stage: 'before-post',
      enabled: true,
      install(builder) {
        const imp = builder.importTexture(
          'test.external.non-revz-depth',
          { format: 'depth32float', width, height },
          () => extTexId,
        );
        if (!imp.ok) return imp;
        return builder.addRasterPass('test.clear-ext-depth-pass', {
          colorAttachments: [],
          depthAttachment: {
            target: imp.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 0.25,
          },
          encode() {},
        });
      },
    });

    try {
      const harness = renderer as unknown as {
        readyDirect(): {
          assets: {
            registerExternalTargetTexture(
              tex: DepthTexture,
              id: TextureId,
              isDepth: boolean,
              mips: number,
              isRevZ?: boolean,
            ): void;
          };
          renderAndReadback(
            s: Scene,
            c: PerspectiveCamera,
            o: Record<string, unknown>,
          ): Promise<{ readonly pixels: Uint8Array }>;
        };
        buildDirectRenderOptions(
          h: unknown,
          s: Scene,
          c: PerspectiveCamera,
        ): Record<string, unknown>;
      };
      const host = harness.readyDirect();
      host.assets.registerExternalTargetTexture(extDepth, extTexId, true, 1, false);

      const plan = compileTslPostGraph(postOut, {
        outputColorTransform: false,
        toneMapping: NoToneMapping,
      });
      expect(plan).toBeDefined();
      const opts = {
        ...harness.buildDirectRenderOptions(host, scene, camera),
        postPlan: plan,
      };
      const rb = await host.renderAndReadback(scene, camera, opts);
      const [r] = sampleRgba(rb.pixels, width, height, 0.5, 0.5);
      // Must stay ~0.25 (64/255), NOT flipped to ~0.75 (191/255).
      expect(featReg.ok).toBe(true);
      expect(r).toBeGreaterThan(55);
      expect(r).toBeLessThan(75);
    } finally {
      assets.destroyTexture(extTexId);
      post.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
