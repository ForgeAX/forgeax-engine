import { World } from '@forgeax/engine-ecs';
import { Camera, perspective, type RenderError } from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { kernelDeviceError } from '../createKernelRenderer';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

it('reports a validation error of the kernel-owned device as a renderer error and keeps drawing', {
  timeout: 180_000,
}, async () => {
  let device: GPUDevice | undefined;
  const created = await createKernelCompatRenderer(null, {
    width: 64,
    height: 64,
    bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    gpuDeviceObserver: {
      deviceCreated(created) {
        device = created;
      },
    },
  });
  if (!created.ok) throw created.error;
  const host = created.value;
  (await host.initialization).unwrap();
  try {
    const errors: RenderError[] = [];
    host.renderer.onError((error) => errors.push(error));
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
        },
      )
      .unwrap();
    const lease = host.renderer.attach(world).unwrap();
    const draw = async () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      await drawReadyFrame(host.renderer, { source: lease }, []);
    };
    await draw();
    expect(errors).toEqual([]);

    // Work on the kernel's device that fails validation: a command that uses a destroyed buffer.
    if (device === undefined) throw new Error('the kernel reported no device');
    const destroyed = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST });
    destroyed.destroy();
    const encoder = device.createCommandEncoder();
    encoder.clearBuffer(destroyed);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();

    // The frames after it still complete; the error arrives through `onError`, once.
    await draw();
    await draw();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe('queue-submit-failed');
    expect(errors[0]?.hint).toMatch(/destroyed/i);
    await draw();
    expect(errors).toHaveLength(1);
    lease.dispose();
  } finally {
    await host.renderer.dispose();
  }
});

it('rejects one submit and reports an injected loss through deviceFaults on the kernel-owned device', {
  timeout: 180_000,
}, async () => {
  let rejectNext = false;
  let loseDevice: ((info: { reason: string; message: string }) => void) | undefined;
  const created = await createKernelCompatRenderer(null, {
    width: 64,
    height: 64,
    bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    deviceFaults: {
      beforeSubmit() {
        if (!rejectNext) return undefined;
        rejectNext = false;
        return { code: 'queue-submit-failed', hint: 'fixture submit fault' };
      },
      deviceLost: () =>
        new Promise((resolve) => {
          loseDevice = resolve;
        }),
    },
  });
  if (!created.ok) throw created.error;
  const host = created.value;
  (await host.initialization).unwrap();
  try {
    const errors: RenderError[] = [];
    host.renderer.onError((error) => errors.push(error));
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
        },
      )
      .unwrap();
    const lease = host.renderer.attach(world).unwrap();
    const prepare = () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
    };
    prepare();
    await drawReadyFrame(host.renderer, { source: lease }, []);

    // The armed fault rejects exactly one frame; the next one is submitted normally.
    rejectNext = true;
    prepare();
    const rejected = host.renderer.draw({ source: lease });
    const failure = rejected.ok ? await rejected.value.completed : rejected;
    expect(failure.ok).toBe(false);
    expect(JSON.stringify(failure.ok ? '' : failure.error)).toContain('fixture submit fault');
    prepare();
    await drawReadyFrame(host.renderer, { source: lease }, []);
    expect(host.renderer.inspect().state).toBe('alive');

    // The injected loss is this device's loss.
    if (loseDevice === undefined) throw new Error('deviceLost was not asked for a signal');
    loseDevice({ reason: 'unknown', message: 'fixture loss' });
    await expect.poll(() => host.renderer.inspect().state).toBe('device-lost');
    expect(
      errors.some((error) => String(error.hint ?? error.message).includes('fixture loss')),
    ).toBe(true);
    lease.dispose();
  } finally {
    await host.renderer.dispose();
  }
});

it('classifies kernel device errors by the wgpu error kind', () => {
  expect(kernelDeviceError('OutOfMemory { source: .. }').code).toBe('oom');
  expect(kernelDeviceError('Internal { description: "driver" }').code).toBe('internal-error');
  expect(kernelDeviceError('Validation { description: "WGSL parse" }').code).toBe(
    'shader-compile-failed',
  );
  expect(kernelDeviceError('Validation { description: "buffer destroyed" }').code).toBe(
    'queue-submit-failed',
  );
});
