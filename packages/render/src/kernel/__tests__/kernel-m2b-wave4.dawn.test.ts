// Wave M2B-4 real Dawn Metal GPU parity tests on KernelRenderHost:
//   1. ANTIALIAS_MSAA 4x hardware MSAA sprite pixel diff (rotated quad, TONEMAP_NONE, 0 RhiErrors)
//   2. LightShafts screen-space god rays ('standard-light-shafts', far sky unchanged < 0.5, near > 2)
//   3. EditorAssistance occluded vs always-on-top overlay rendering + submitted hit picking
//   4. Offscreen shadow caster behind camera (at origin AND translated world coords: shadow/lit < 0.8)

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_MSAA,
  ANTIALIAS_NONE,
  Camera,
  perspective,
  TONEMAP_ACES_FILMIC,
  TONEMAP_NONE,
} from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { LightShafts } from '../../components/light-shafts';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Skylight } from '../../components/skylight';
import { pickSubmittedEditorAssistance } from '../../features/editor-assistance/picking';
import { editorAssistance } from '../../features/editor-assistance/state';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';

async function createDawnKernel() {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  return (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
}

function meanRectDiff(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  [x0, y0, x1, y1]: readonly [number, number, number, number],
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      for (let c = 0; c < 3; c++) {
        const i = (y * width + x) * 4 + c;
        sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
        count += 1;
      }
    }
  }
  return count > 0 ? sum / count : 0;
}

function meanCenterLuma(pixels: Uint8Array, size: number): number {
  let sum = 0;
  let count = 0;
  const half = size >>> 1;
  for (let y = half - 4; y <= half + 4; y++) {
    for (let x = half - 4; x <= half + 4; x++) {
      const i = (y * size + x) * 4;
      sum += ((pixels[i] ?? 0) + (pixels[i + 1] ?? 0) + (pixels[i + 2] ?? 0)) / 3;
      count += 1;
    }
  }
  return sum / Math.max(count, 1);
}

describe('KernelRenderHost Wave M2B-4 Parity [dawn-metal-gpu]', () => {
  it('renders genuine 4x MSAA edge smoothing on a rotated quad sprite (ANTIALIAS_MSAA vs NONE)', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
      const mat = assets.create(Materials.unlit([0.92, 0.42, 0.18, 1])).unwrap();
      // 45-degree rotated quad produces diagonal edges for MSAA coverage smoothing.
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 0]),
              quat: new Float32Array([0, 0, 0.3826834, 0.9238795]),
              scale: new Float32Array([1.4, 1.4, 1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      const camEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 3]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              antialias: ANTIALIAS_NONE,
              clearColor: new Float32Array([0.05, 0.08, 0.14, 1]),
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 4401 }).unwrap();
      const noneImg = (await host.readbackTicket(4401)).unwrap();

      world.set(camEntity, Camera, { antialias: ANTIALIAS_MSAA }).unwrap();
      host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 4402 }).unwrap();
      const msaaImg = (await host.readbackTicket(4402)).unwrap();

      expect(host.getSubsystemsStatus().msaaSampleCount).toBe(4);
      let diffPixels = 0;
      for (let i = 0; i < noneImg.pixels.length; i += 4) {
        const dr = Math.abs((noneImg.pixels[i] ?? 0) - (msaaImg.pixels[i] ?? 0));
        const dg = Math.abs((noneImg.pixels[i + 1] ?? 0) - (msaaImg.pixels[i + 1] ?? 0));
        const db = Math.abs((noneImg.pixels[i + 2] ?? 0) - (msaaImg.pixels[i + 2] ?? 0));
        if (dr + dg + db > 2) diffPixels += 1;
      }
      expect(diffPixels).toBeGreaterThan(20);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('adds radial LightShafts near the sun while keeping far open sky unchanged', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const postBox = assets.create(createBoxGeometry(0.3, 1.6, 0.3).unwrap()).unwrap();
      const darkMat = assets.create(Materials.unlit([0.02, 0.02, 0.02, 1])).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([-1.2, -0.6, -4]) } },
          { component: MeshFilter, data: { assetHandle: postBox } },
          { component: MeshRenderer, data: { materials: [darkMat] } },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0.35, -0.3, 0.89]),
            intensity: 3,
            castShadow: false,
          },
        })
        .unwrap();
      const camEntity = world
        .spawn(
          { component: Transform, data: {} },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 2, near: 0.1, far: 100 }),
              tonemap: TONEMAP_ACES_FILMIC,
              antialias: ANTIALIAS_NONE,
              bloom: 0,
              clearColor: new Float32Array([1.2, 1.1, 0.9, 1]),
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: 128, height: 64, readbackTicketId: 4403 }).unwrap();
      const offImg = (await host.readbackTicket(4403)).unwrap();

      world.addComponent(camEntity, { component: LightShafts, data: {} }).unwrap();
      host.renderWorld(world, { width: 128, height: 64, readbackTicketId: 4404 }).unwrap();
      const onImg = (await host.readbackTicket(4404)).unwrap();

      expect(host.getSubsystemsStatus().lightShaftsActive).toBe(true);
      const passNames = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
      expect(passNames).toContain('standard-light-shafts');

      const far = meanRectDiff(offImg.pixels, onImg.pixels, 128, [104, 48, 128, 64]);
      const near = meanRectDiff(offImg.pixels, onImg.pixels, 128, [48, 14, 56, 22]);
      expect(far).toBeLessThan(0.5);
      expect(near).toBeGreaterThan(2);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders EditorAssistance occluded vs always overlays and answers submitted picking', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      // Opaque grey occluder wall at z = -2 covering the entire screen.
      const wall = assets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
      const wallMat = assets.create(Materials.unlit([0.2, 0.2, 0.2, 1])).unwrap();
      const wallEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -2]) } },
          { component: MeshFilter, data: { assetHandle: wall } },
          { component: MeshRenderer, data: { materials: [wallMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 2]) } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0.05, 0.05, 0.05, 1]),
            },
          },
        )
        .unwrap();

      const ea = editorAssistance(world);
      ea.configure({ enabled: true }).unwrap();
      ea.contribute('overlay-test', [
        // Occluded bright green line BEHIND the wall (z = -4) -> must be depth-rejected.
        {
          kind: 'line',
          start: [-1.5, -0.5, -4],
          end: [1.5, -0.5, -4],
          color: [0, 1, 0, 1],
          depth: 'occluded',
        },
        // Always-visible bright red gizmo line BEHIND the wall (z = -4) -> must render on top!
        {
          kind: 'line',
          start: [-1.5, 0, -4],
          end: [1.5, 0, -4],
          color: [1, 0, 0, 1],
          depth: 'always',
          action: { kind: 'gizmo', entity: wallEntity, handle: 'translate-x' },
        },
      ]).unwrap();

      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 4405 }).unwrap();
      const img = (await host.readbackTicket(4405)).unwrap();

      // Center pixel (48, 48) is on the red always-on-top gizmo line.
      const ci = (48 * 96 + 48) * 4;
      expect(img.pixels[ci] ?? 0).toBeGreaterThan(200);
      expect(img.pixels[ci + 1] ?? 0).toBeLessThan(60);

      // Lower band around y = 60..72 where the green occluded line sits must stay dark wall (G < 160).
      let maxGreen = 0;
      for (let y = 58; y <= 76; y++) {
        const gi = (y * 96 + 48) * 4;
        const g = (img.pixels[gi + 1] ?? 0) - (img.pixels[gi] ?? 0);
        if (g > maxGreen) maxGreen = g;
      }
      expect(maxGreen).toBeLessThan(40);

      const submitted = host.getLastEditorAssistance();
      expect(submitted).toBeDefined();
      const pick = pickSubmittedEditorAssistance(submitted, {
        frameId: submitted?.frameId ?? 0,
        deviceGeneration: submitted?.deviceGeneration ?? 1,
        sourceIdentity: world.identity,
        sourceMutationEpoch: submitted?.sourceMutationEpoch ?? 0,
        viewIdentity: 'main',
        x: 48,
        y: 48,
      });
      expect(pick.status).toBe('hit');
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('retains ground shadow when caster moves behind camera at origin and translated coords', async () => {
    const kernel = await createDawnKernel();
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const mat = assets
        .create(Materials.standard({ baseColor: [0.6, 0.6, 0.6, 1], roughness: 1 }))
        .unwrap();
      const floor = assets.create(createBoxGeometry(40, 0.2, 40).unwrap()).unwrap();
      const caster = assets.create(createBoxGeometry(2, 3, 1).unwrap()).unwrap();

      const floorEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, -0.1, 0]) } },
          { component: MeshFilter, data: { assetHandle: floor } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      const casterEnt = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 1.5, 0]) } },
          { component: MeshFilter, data: { assetHandle: caster } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      const sun = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, -1, 1]),
            intensity: 4,
            castShadow: true,
            cascadeCount: 4,
            shadowDistance: 35,
          },
        })
        .unwrap();
      world
        .spawn({
          component: Skylight,
          data: { intensity: 0.1, color: new Float32Array([1, 1, 1]) },
        })
        .unwrap();
      const cam = world
        .spawn(
          { component: Transform, data: {} },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.05, far: 160 }),
              antialias: ANTIALIAS_NONE,
            },
          },
        )
        .unwrap();

      let ticket = 4410;
      for (const [offset, eyeZ] of [
        [0, 5],
        [0, 1], // caster at (0, 1.5, 0) is BEHIND camera at (0, 1, 1) looking at (0, 0, 2)
        [0, 5],
        [40, 1], // translated far from world origin with caster behind camera!
      ] as const) {
        world.set(floorEnt, Transform, { pos: new Float32Array([offset, -0.1, offset]) }).unwrap();
        world.set(casterEnt, Transform, { pos: new Float32Array([offset, 1.5, offset]) }).unwrap();
        const eye: [number, number, number] = [offset, 1, offset + eyeZ];
        const target: [number, number, number] = [offset, 0, offset + 2];
        const rot = quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]);
        world.set(cam, Transform, { pos: new Float32Array(eye), quat: rot }).unwrap();
        propagateTransforms(world).unwrap();

        world.set(sun, DirectionalLight, { castShadow: true }).unwrap();
        const tSh = ticket++;
        host.renderWorld(world, { width: 96, height: 96, readbackTicketId: tSh }).unwrap();
        const shadowLuma = meanCenterLuma((await host.readbackTicket(tSh)).unwrap().pixels, 96);

        world.set(sun, DirectionalLight, { castShadow: false }).unwrap();
        const tLit = ticket++;
        host.renderWorld(world, { width: 96, height: 96, readbackTicketId: tLit }).unwrap();
        const litLuma = meanCenterLuma((await host.readbackTicket(tLit)).unwrap().pixels, 96);

        expect(litLuma).toBeGreaterThan(30);
        expect(shadowLuma / litLuma).toBeLessThan(0.8);
      }
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
