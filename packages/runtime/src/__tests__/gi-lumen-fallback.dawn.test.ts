import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

describe('createKernelCompatRenderer GI configuration, fallback, and inspect().gi', () => {
  it('falls back honestly on a no-HWRT backend, renders frames, and toggles ON/OFF on the same scene', {
    timeout: 180_000,
  }, async () => {
    const compatRes = await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
      width: 64,
      height: 64,
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        gi: { mode: 'lumen-hwrt', gather: 'screen-probe', reflectionsEnabled: true },
      },
    });
    expect(compatRes.ok).toBe(true);
    if (!compatRes.ok) return;
    const { renderer, host, assets } = compatRes.value;

    const world = new World({ assets });
    const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const mat = assets.create(Materials.standard({ baseColor: [0.8, 0.3, 0.2, 1] })).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 1, 4]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.5, -1, -0.5]),
          color: new Float32Array([1, 1, 1]),
          intensity: 2,
        },
      })
      .unwrap();
    world
      .spawn({
        component: Skylight,
        data: { color: new Float32Array([0.4, 0.6, 0.9]), intensity: 0.8 },
      })
      .unwrap();

    const lease = renderer.attach(world).unwrap();
    try {
      // Initial request: lumen-hwrt on a kernel without a scene TLAS -> honest fallback to off.
      const onInspect = renderer.inspect();
      expect(onInspect.gi).toEqual({
        requestedMode: 'lumen-hwrt',
        effectiveMode: 'off',
        gather: 'screen-probe',
        fallbackReason: 'backend-has-no-ray-query',
        active: false,
        activePasses: [],
      });
      expect(host.getFeatureDiagnostics().gi).toEqual(onInspect.gi);

      // Continues rendering frames cleanly without crashing or compiling HWRT shaders.
      const frameOn = renderer.draw({ source: lease });
      expect(frameOn.ok).toBe(true);
      if (frameOn.ok) {
        expect((await frameOn.value.completed).ok).toBe(true);
      }

      // Toggle GI OFF on the exact same scene without modifying any scene content.
      const offRes = renderer.setProfile({
        ...renderer.inspect().profile,
        gi: { mode: 'off' },
      });
      expect(offRes.ok).toBe(true);
      const offInspect = renderer.inspect();
      expect(offInspect.gi).toEqual({
        requestedMode: 'off',
        effectiveMode: 'off',
        gather: null,
        fallbackReason: 'disabled-by-config',
        active: false,
        activePasses: [],
      });
      expect(host.getFeatureDiagnostics().gi).toEqual(offInspect.gi);

      const frameOff = renderer.draw({ source: lease });
      expect(frameOff.ok).toBe(true);
      if (frameOff.ok) {
        expect((await frameOff.value.completed).ok).toBe(true);
      }

      // Toggle GI back ON with irradiance-field gather on the same scene.
      const fieldRes = renderer.setProfile({
        ...renderer.inspect().profile,
        gi: { mode: 'lumen-hwrt', gather: 'irradiance-field' },
      });
      expect(fieldRes.ok).toBe(true);
      expect(renderer.inspect().gi).toEqual({
        requestedMode: 'lumen-hwrt',
        effectiveMode: 'off',
        gather: 'irradiance-field',
        fallbackReason: 'backend-has-no-ray-query',
        active: false,
        activePasses: [],
      });

      // Rejects invalid GI profile cleanly via structured Result error.
      const badRes = renderer.setProfile({
        ...renderer.inspect().profile,
        gi: { mode: 'invalid-mode' as never },
      });
      expect(badRes.ok).toBe(false);
    } finally {
      lease.dispose();
      await renderer.dispose();
    }
  });
});
