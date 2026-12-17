import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createMeshBuilder,
  createPlaneGeometry,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  DirectionalShadowFilterValue,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  ScreenSpaceReflection,
  type SsrAdmissionIdentity,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { expect } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { luminanceRgba16f } from './contact-shadow.fixture';

export const CURVED_SHADOW_SIZE = 256;
type Surface = 'wave' | 'fold';
interface ReceiverCase {
  readonly kind: Surface;
  readonly mapSize: number;
  readonly filter: number;
  readonly renderPath: 'forward' | 'deferred';
  readonly projected?: true;
  readonly compact?: true;
  readonly ssr?: true;
  readonly blocker?: true;
  readonly mixedChannels?: 'three' | 'four';
  readonly normalMappedGrazing?: true;
  readonly coloredSpecular?: true;
}
export const CURVED_SHADOW_CASES: readonly ReceiverCase[] = (['wave', 'fold'] as const).flatMap(
  (kind) =>
    [512, 2048].flatMap((mapSize) =>
      Object.values(DirectionalShadowFilterValue).flatMap((filter) =>
        (['forward', 'deferred'] as const).map((renderPath) => ({
          kind,
          mapSize,
          filter,
          renderPath,
        })),
      ),
    ),
);

/** Keep both render paths per filter, with complementary receivers and map sizes. */
export const CURVED_SHADOW_REPRESENTATIVES = CURVED_SHADOW_CASES.filter(
  ({ kind, mapSize, filter, renderPath }) => {
    const forward = renderPath === 'forward';
    const even = filter % 2 === 0;
    const large = filter % 4 < 2;
    return (
      kind === (even === forward ? 'wave' : 'fold') && mapSize === (large === forward ? 2048 : 512)
    );
  },
);

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function surface(kind: Surface) {
  const grid = createPlaneGeometry(20, 20, 128, 128).unwrap();
  const original = grid.attributes.position;
  if (!(original instanceof Float32Array)) throw new Error('Missing plane positions');
  const position = new Float32Array(original.length);
  const normal = new Float32Array(original.length);
  for (let i = 0; i < original.length; i += 3) {
    const x = original[i] ?? 0,
      z = -(original[i + 1] ?? 0);
    const wave = kind === 'wave';
    const h = wave ? 0.02 * Math.sin(8 * x) * Math.sin(8 * z) : 0.15 * Math.abs(x);
    const hx = wave ? 0.16 * Math.cos(8 * x) * Math.sin(8 * z) : x < 0 ? -0.15 : 0.15;
    const hz = wave ? 0.16 * Math.sin(8 * x) * Math.cos(8 * z) : 0;
    position.set([x, h, z], i);
    const length = Math.hypot(hx, 1, hz);
    normal.set([-hx / length, 1 / length, -hz / length], i);
  }
  const uv = grid.attributes.uv,
    indices = grid.indices;
  if (uv === undefined || indices === undefined) throw new Error('Missing indexed plane UVs');
  return createMeshBuilder({
    attributes: { position, normal, uv },
    indices,
    submeshes: grid.submeshes,
    materialSlots: grid.materialSlots,
  })
    .build()
    .unwrap();
}

/** Every triangle has |grad h| <= 0.227 < tan(20 degrees): sunlight cannot be occluded. */
function ratios(off: Float32Array, on: Float32Array) {
  const values: number[] = [];
  for (let i = 0; i < off.length; i++) {
    const reference = off[i] ?? 0;
    if (reference > 0.01) values.push((on[i] ?? 0) / reference);
  }
  values.sort((a, b) => a - b);
  return {
    samples: values.length,
    min: values[0] ?? 0,
    p01: values[Math.floor(values.length * 0.01)] ?? 0,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
  };
}

export async function createCurvedShadowReceiverFixture(
  canvas: { readonly width: number; readonly height: number },
  manifestUrl: string,
  ssrIdentity?: SsrAdmissionIdentity,
) {
  const host = value(
    await constructRuntimeRendererHost(canvas, { ssrIdentity }, { shaderManifestUrl: manifestUrl }),
  );
  const world = new World({ assets: host.assets });
  const renderer = host.renderer,
    errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const meshes = {
    wave: host.assets.create(surface('wave')).unwrap(),
    fold: host.assets.create(surface('fold')).unwrap(),
  };
  const material = host.assets
    .create(Materials.standard({ baseColor: [0.7, 0.7, 0.7, 1], roughness: 1 }))
    .unwrap();
  const normalTexture = host.assets
    .create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: new Uint8Array([
        213, 145, 220, 255, 79, 156, 238, 255, 83, 200, 222, 255, 222, 90, 207, 255,
      ]),
    } satisfies TextureAsset)
    .unwrap();
  const normalMappedMaterial = host.assets
    .create(
      Materials.standard({
        baseColor: [0.7, 0.6, 0.5, 1],
        roughness: 0.31,
        normalTexture: { texture: normalTexture },
      }),
    )
    .unwrap();
  const initialProfile = renderer.inspect().profile;
  return {
    async verify(scene: ReceiverCase) {
      const firstError = errors.length;
      value(
        renderer.setProfile({
          ...initialProfile,
          ...(scene.projected === true ? { deferredDirectionalShadowReceiver: 'projected' } : {}),
          ...(scene.compact === true ? { gbufferFormat: 'default' } : {}),
          renderPath: scene.renderPath,
          ambientOcclusion: { enabled: false },
        }),
      );
      const receiverMaterial =
        scene.coloredSpecular === true
          ? host.assets
              .create(
                Materials.standard({
                  baseColor: [0.7, 0.7, 0.7, 1],
                  roughness: 1,
                  specularColor: [0.9, 0.3, 0.2],
                }),
              )
              .unwrap()
          : scene.normalMappedGrazing === true
            ? normalMappedMaterial
            : material;
      const receiver = world
        .spawn(
          { component: Transform, data: {} },
          { component: MeshFilter, data: { assetHandle: meshes[scene.kind] } },
          {
            component: MeshRenderer,
            data: {
              materials: [receiverMaterial],
              ...(scene.mixedChannels === undefined
                ? {}
                : { lightingChannels: scene.mixedChannels === 'three' ? 0x80001000 : 0x80001008 }),
            },
          },
        )
        .unwrap();
      if (scene.blocker === true) {
        const box = host.assets.create(createBoxGeometry(0.8, 0.6, 0.8).unwrap()).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0.4, 0.3, 0.1] } },
            { component: MeshFilter, data: { assetHandle: box } },
            { component: MeshRenderer, data: { materials: [material] } },
          )
          .unwrap();
      }
      const eye = [0, scene.normalMappedGrazing === true ? 2 : 4, 7];
      const camera = world
        .spawn(
          {
            component: Transform,
            data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, [0, 0.1, 0], [0, 1, 0]) },
          },
          {
            component: Camera,
            data: {
              fov: Math.PI / 3,
              aspect: 1,
              near: 0.1,
              far: 160,
              antialias: 0,
              bloom: 0,
            },
          },
        )
        .unwrap();
      if (scene.ssr === true)
        world
          .addComponent(camera, {
            component: ScreenSpaceReflection,
            data: { maxDistance: 10, thickness: 0.18, maxRoughness: 0.8 },
          })
          .unwrap();
      const elevation = Math.PI / 9,
        yaw = (Math.PI * 35) / 180;
      const sun = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: [
              Math.cos(elevation) * Math.sin(yaw),
              -Math.sin(elevation),
              Math.cos(elevation) * Math.cos(yaw),
            ],
            intensity: 3,
            mapSize: scene.mapSize,
            shadowFilter: scene.filter,
            shadowDistance: 160,
            ...(scene.mixedChannels === undefined ? {} : { lightingChannels: 0x1000 }),
          },
        })
        .unwrap();
      if (scene.mixedChannels !== undefined) {
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: [0, -1, 0],
              color: [0.2, 0.4, 1],
              intensity: 1,
              castShadow: false,
              lightingChannels: 0x80000000,
            },
          })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 2, 0] } },
            {
              component: PointLight,
              data: {
                color: [1, 0.4, 0.2],
                intensity: 3,
                lightingChannels: 4,
              },
            },
          )
          .unwrap();
      }
      expect(world.get(sun, DirectionalLight).unwrap().contactShadowLength).toBe(0);
      const lease = value(renderer.attach(world));
      const capture = async (castShadow: boolean) => {
        world.set(sun, DirectionalLight, { castShadow }).unwrap();
        let capture: { image: Float32Array; bytes: Uint8Array } | undefined;
        for (let frame = 0; frame < 3; frame++) {
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const receipt = await drawReadyFrame(
            renderer,
            { source: lease },
            frame === 2 ? ['linear-hdr'] : undefined,
          );
          if (frame !== 2) continue;
          const hdr = value(
            await renderer.observe(receipt, { include: ['linear-hdr'] }),
          ).observations?.find((item) => item.domain === 'linear-hdr');
          if (hdr === undefined) throw new Error('Missing curved receiver HDR observation');
          capture = {
            image: luminanceRgba16f(
              hdr.bytes,
              canvas.width,
              canvas.height,
              hdr.metadata.bytesPerRow,
            ),
            bytes: hdr.bytes,
          };
        }
        if (capture === undefined) throw new Error('Missing complete curved receiver frame');
        return capture;
      };
      try {
        const { image: off, bytes: offBytes } = await capture(false);
        const { image: on, bytes: onBytes } = await capture(true);
        const metrics = { ...scene, ...ratios(off, on) },
          detail = JSON.stringify(metrics);
        expect(errors.slice(firstError), detail).toEqual([]);
        expect(metrics.samples, detail).toBeGreaterThan(10000);
        if (scene.blocker !== true) expect(metrics.min, detail).toBeGreaterThanOrEqual(1 - 2 / 255);
        const inspectLayout = () => {
          const key = renderer.inspect({ fields: ['featureGraph'] }).featureGraph?.last.topologyKey;
          const topology =
            key === undefined
              ? undefined
              : (
                  JSON.parse(key) as {
                    topology?: { compactGbuffer?: string; compactReceiver?: string };
                  }
                ).topology;
          return {
            layout: topology?.compactGbuffer,
            channels: topology?.compactReceiver === 'channels',
          };
        };
        const { layout, channels } = inspectLayout();
        const { ssr, ssrDependencies } = renderer.inspect({ fields: ['ssr', 'ssrDependencies'] });
        const activeAllocation = renderer.inspect({
          fields: ['renderGraphResourceAllocation'],
        }).renderGraphResourceAllocation;
        const layoutTransitions: (ReturnType<typeof inspectLayout> & { image: Float32Array })[] =
          [];
        if (scene.mixedChannels === 'three' && scene.compact === true) {
          for (const lightingChannels of [0xffffffff, 0x80001000]) {
            world.set(receiver, MeshRenderer, { lightingChannels }).unwrap();
            const { image } = await capture(false);
            layoutTransitions.push({ ...inspectLayout(), image });
          }
          expect(errors.slice(firstError)).toEqual([]);
        }
        return {
          metrics,
          off,
          on,
          offBytes,
          onBytes,
          layout,
          channels,
          activeAllocation,
          layoutTransitions,
          ssr,
          ssrDependencies,
        };
      } finally {
        lease.dispose();
        world.despawnAll().unwrap();
      }
    },
    async dispose() {
      world.despawnAll().unwrap();
      unsubscribe();
      await renderer.dispose();
    },
  };
}
