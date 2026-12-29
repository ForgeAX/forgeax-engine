import { encodePng } from '@forgeax/engine-image/png';
import { halfFloat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import type { RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { linearChannelToSrgb } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { base64Bytes } from './helpers/forward-gtao-capture';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { PHYSICAL_SKY_IBL_SIZE, verifyPhysicalSkyIbl } from './helpers/physical-sky-ibl';

it.each([
  'webgpu',
  'wgpu-webgl2',
] as const)('lights diffuse and specular surfaces from raster physical sky IBL on %s', {
  timeout: 180_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = PHYSICAL_SKY_IBL_SIZE.width;
  canvas.height = PHYSICAL_SKY_IBL_SIZE.height;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  let signalLoss: (() => void) | undefined;
  const created = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    ...recording.options,
    deviceFaults: {
      deviceLost: () =>
        new Promise((resolve) => {
          signalLoss = () => {
            resolve({ reason: 'unknown', message: 'host-injected sky IBL recovery' });
          };
        }),
    },
  });
  if (!created.ok) {
    canvas.remove();
    await recording.dispose();
    throw created.error;
  }
  const save = (name: string, bytes: Uint8Array) =>
    commands.writeFile(
      `artifacts/webgl2-six/sky-ibl/${backend}-${name}`,
      base64Bytes(bytes),
      'base64',
    );
  // Recovery replaces the kernel's device and recorder; delegate through a proxy
  // so verifyPhysicalSkyIbl always targets the active recorder.
  const activeRecorder = new Proxy({} as RecorderAttachment, {
    get(_target, property) {
      const current = recording.recorder;
      const member = Reflect.get(current, property, current);
      return typeof member === 'function' ? member.bind(current) : member;
    },
  });
  try {
    const initialized = await created.value.initialization;
    if (!initialized.ok) throw initialized.error;
    expect(created.value.renderer.inspect().capabilities.backendKind).toBe(backend);
    await verifyPhysicalSkyIbl(
      created.value.renderer,
      activeRecorder,
      save,
      async (name, capture) => {
        const rgba = new Uint8Array(capture.width * capture.height * 4),
          view = new DataView(
            capture.bytes.buffer,
            capture.bytes.byteOffset,
            capture.bytes.byteLength,
          );
        for (let y = 0; y < capture.height; y++)
          for (let x = 0; x < capture.width; x++)
            for (let c = 0; c < 4; c++)
              rgba[(y * capture.width + x) * 4 + c] =
                c === 3
                  ? 255
                  : Math.round(
                      linearChannelToSrgb(
                        Math.min(
                          1,
                          Math.max(
                            0,
                            halfFloat.f16ToF32(
                              view.getUint16(y * capture.bytesPerRow + x * 8 + c * 2, true),
                            ) / 5000,
                          ),
                        ),
                      ) * 255,
                    );
        await save(`${name}.png`, encodePng(capture.width, capture.height, rgba));
      },
      async () => {
        if (signalLoss === undefined) throw new Error('missing sky IBL host loss observer');
        signalLoss();
        for (
          let attempt = 0;
          attempt < 100 && created.value.renderer.state() !== 'device-lost';
          attempt++
        )
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(created.value.renderer.state()).toBe('device-lost');
        expect((await created.value.renderer.recover()).ok).toBe(true);
      },
    );
  } finally {
    expect((await created.value.renderer.dispose()).ok).toBe(true);
    await recording.dispose();
    canvas.remove();
  }
});
