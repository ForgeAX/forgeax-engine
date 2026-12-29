import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { buildClusterLod } from '../../../../import/src/cluster-lod/index';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
  ProjectedDecal,
  Visibility,
  VisibilityStateValue,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

it.each([
  'ordinary',
  'instances',
  'cluster',
])('projects before forward lighting (%s)', async (mode) => {
  const clustered = mode === 'cluster';
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 256,
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    // Author in small units while keeping a unit world radius. Switching to the
    // screen atlas must preserve the smooth normal outside decal coverage.
    const radius = 2048;
    const scale = 1 / radius;
    const sphere = createSphereGeometry(radius, 32, 24).unwrap();
    const mesh = assets
      .create(
        clustered
          ? {
              ...sphere,
              clusterLod: buildClusterLod(sphere, { maxClusterTriangles: 64 }).unwrap().bytes,
            }
          : sphere,
      )
      .unwrap();
    const mat = assets
      .create(Materials.standard({ baseColor: [0.3, 0.3, 0.3, 1], roughness: 0.8 }))
      .unwrap();
    const receiver = world
      .spawn(
        { component: Transform, data: { scale: [scale, scale, scale] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
    if (mode === 'instances') {
      const transforms = new Float32Array(33 * 16);
      for (let i = 0; i < 33; i++) {
        const start = i * 16;
        for (const offset of [0, 5, 10, 15]) transforms[start + offset] = 1;
        transforms[start + 12] = i * 3 * radius;
      }
      world.addComponent(receiver, { component: Instances, data: { transforms } }).unwrap();
    }
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        { component: Camera, data: perspective({ fov: 1, aspect: 1, near: 0.1, far: 30 }) },
      )
      .unwrap();
    const light = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.6, 0, -1],
          intensity: 2,
          castShadow: true,
          mapSize: 256,
          cascadeCount: 1,
          shadowDistance: 9,
        },
      })
      .unwrap();
    const red = assets.create(Materials.decal({ baseColor: [0.8, 0.01, 0.01, 1] })).unwrap();
    const decal = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 1], scale: [1, 1, 0.5] } },
        {
          component: ProjectedDecal,
          data: { material: red, opacity: 1, normalOpacity: 0, roughnessOpacity: 0 },
        },
      )
      .unwrap();
    // Read the same material attachment consumed by indirect lighting.
    host
      .installKernelFeature({
        name: 'test.receiver-diffuse',
        stage: 'before-post',
        install(builder, targets) {
          const source = targets.extras?.gbufDiffuse;
          if (!source) throw new Error('Missing Forward GBuffer');
          return builder.addReadbackPass('test.diffuse', {
            source,
            ticketId: (frame) => (frame.readbackTicketId ?? 0) + 1000,
          });
        },
      })
      .unwrap();
    let ticket = 100;
    async function draw(forwardPrepass?: boolean) {
      host.setFeatureEnabled('test.receiver-diffuse', forwardPrepass !== false);
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      host
        .renderWorld(world, {
          width: 96,
          height: 96,
          renderPath: 'forward',
          ...(forwardPrepass === undefined ? {} : { forwardPrepass }),
          mrtGBuffer: true,
          clusterLod: { enabled: clustered, targetPixelsPerEdge: 1 },
          deltaSeconds: 1 / 60,
          elapsedSeconds: ticket / 60,
          readbackTicketId: ++ticket,
        })
        .unwrap();
      const rb = (await host.readbackTicket(ticket)).unwrap();
      const passes = host.getExecutedPassNames().slice();
      const center = 4 * (48 * rb.width + 48);
      const pixel = [...rb.pixels.slice(center, center + 3)];

      const diffuse =
        forwardPrepass === false ? undefined : (await host.readbackTicket(ticket + 1000)).unwrap();
      const base = diffuse ? [...diffuse.pixels.slice(center, center + 3)] : [];
      const resources = host.inspectGraph()?.resources ?? [];
      return { pixel, passes, base, resources };
    }
    const lit = await draw();
    expect(lit.resources.find((r) => r.name === 'forward-screen-data')).toMatchObject({
      width: 192,
      height: 192,
      format: 'rgba16float',
    });
    expect(lit.passes.some((p) => p.startsWith('hzb-'))).toBe(false);
    expect(lit.passes.filter((p) => p === 'decal-project')).toHaveLength(1);
    expect(lit.passes.filter((p) => p === 'forward-screen-compose')).toHaveLength(1);
    if (clustered) {
      const diag = host.getClusterLodDiagnostics();
      expect(diag?.active).toBe(true);
      expect(diag?.selectedClusters).toBeGreaterThan(0);
      expect(diag?.submittedTriangles).toBeGreaterThan(0);
      expect(lit.passes).toContain('cluster-lod-select');
    }
    world.set(decal, Transform, { quat: [0, 1, 0, 0] }).unwrap();
    const reversed = await draw();
    world.set(decal, Transform, { quat: [0, 0, 0, 1] }).unwrap();
    world.set(light, DirectionalLight, { intensity: 0 }).unwrap();
    const dark = await draw();
    world.set(decal, ProjectedDecal, { opacity: 0 }).unwrap();
    const off = await draw();
    world.set(light, DirectionalLight, { intensity: 2 }).unwrap();
    const plain = await draw();
    world.set(decal, ProjectedDecal, { opacity: 1 }).unwrap();
    const relit = await draw();
    expect(lit.base[0]).toBeGreaterThan(Number(plain.base[0]));
    expect(lit.base[1]).toBeLessThan(Number(plain.base[1]));
    expect(plain.base[0]).toEqual(plain.base[1]);
    expect(plain.base[0]).toBeGreaterThan(0);
    expect(reversed.base).toEqual(plain.base);
    expect(dark.base).toEqual(lit.base);
    expect(off.base).toEqual(plain.base);
    expect(relit.base).toEqual(lit.base);
    world.set(decal, ProjectedDecal, { opacity: 0.5 }).unwrap();
    const half = await draw();
    for (const channel of [0, 1, 2]) {
      const midpoint = (Number(plain.base[channel]) + Number(lit.base[channel])) / 2;
      expect(Math.abs(Number(half.base[channel]) - midpoint)).toBeLessThanOrEqual(1);
    }
    world.set(decal, ProjectedDecal, { opacity: 1 }).unwrap();
    expect(
      plain.resources.filter(
        (r) => r.name.startsWith('decal-') || r.name.startsWith('forward-screen-'),
      ),
    ).toEqual([]);
    expect(host.setFeatureEnabled('kernel.projected-decals', false)).toBe(true);
    const disabled = await draw();
    expect(disabled.base).toEqual(plain.base);
    expect(disabled.pixel).toEqual(plain.pixel);
    expect(disabled.resources.map((r) => r.name)).not.toContain('forward-screen-data');
    expect(disabled.passes.some((p) => p.startsWith('decal-'))).toBe(false);
    expect(host.setFeatureEnabled('kernel.projected-decals', true)).toBe(true);
    // The same screen ray now hits the receiver behind the projector.
    world.set(receiver, Transform, { pos: [0, 0, -1] }).unwrap();
    const behind = await draw();
    expect(behind.base).toEqual(plain.base);
    expect(behind.pixel[0]).toEqual(behind.pixel[1]);
    expect(behind.pixel[0]).toBeGreaterThan(0);
    world.set(receiver, Transform, { pos: [0, 0, 0] }).unwrap();
    // Eye inside the projection volume, near plane still in front of the surface.
    world.set(camera, Transform, { pos: [0, 0, 1.2] }).unwrap();
    const close = await draw();
    expect(close.base).toEqual(lit.base);
    expect(close.pixel[0]).toBeGreaterThan(Number(close.pixel[1]));
    world.set(camera, Transform, { pos: [0, 0, 4] }).unwrap();
    const returned = await draw();
    expect(returned.base).toEqual(lit.base);
    expect(returned.pixel).toEqual(lit.pixel);
    const fallback = await draw(false);
    expect(fallback.passes).toContain('decal-apply');
    expect(fallback.passes).not.toContain('forward-screen-compose');
    expect(fallback.pixel[0]).toBeGreaterThan(Number(fallback.pixel[1]));
    // Block the ray from the front of the sphere to the sun without covering the camera ray.
    const blocker = assets.create(createBoxGeometry(1.1, 1.1, 0.3).unwrap()).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0.9, 0, 2.5] } },
        { component: MeshFilter, data: { assetHandle: blocker } },
        { component: MeshRenderer, data: { materials: [mat] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
    const shadow = await draw();
    world.set(decal, ProjectedDecal, { opacity: 0 }).unwrap();
    const shadowOff = await draw();
    expect(lit.passes.indexOf('forward-screen-compose')).toBeGreaterThan(
      lit.passes.indexOf('decal-project'),
    );
    expect(lit.passes.indexOf('standard-forward-opaque')).toBeGreaterThan(
      lit.passes.indexOf('forward-screen-compose'),
    );
    expect(off.passes).not.toContain('forward-screen-compose');
    expect(dark.pixel).toEqual([0, 0, 0]);
    expect(shadow.passes).toContain('standard-shadow-csm-0');
    expect(shadow.passes).toContain('forward-screen-compose');
    expect(shadow.base).toEqual(lit.base);
    expect(shadowOff.base).toEqual(plain.base);
    expect(shadow.pixel).toEqual(shadowOff.pixel);
    expect(shadow.pixel[0]).toBeLessThan(Number(lit.pixel[0]));
    expect(plain.pixel).toEqual(reversed.pixel);
    expect(relit.pixel).toEqual(lit.pixel);
    expect(lit.passes).toContain('decal-project');
    expect(lit.passes).not.toContain('decal-apply');
    expect(lit.pixel[0]).toBeGreaterThan(Number(reversed.pixel[0]));
    expect(dark.pixel).toEqual(off.pixel);
    expect(off.passes).not.toContain('decal-project');
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 120000);
