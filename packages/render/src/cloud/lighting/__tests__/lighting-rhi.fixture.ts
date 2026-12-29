import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { createOwnedHeadlessKernelWithDevice } from '../../../kernel/__tests__/owned-kernel.fixture';

export async function lightingKernel() {
  const directory = process.env.FORGEAX_SKY_RHI_DIR;
  const session = directory ? kernelDeviceRecorder() : undefined;
  const { kernel } = await createOwnedHeadlessKernelWithDevice(
    session
      ? {
          deviceCreated: session.observer.deviceCreated,
        }
      : {},
  );
  async function capture<T>(label: string, draw: () => T | Promise<T>): Promise<T> {
    if (!session || !directory) return draw();
    await mkdir(directory, { recursive: true });
    const recorder = session.recorder;
    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    const result = await draw();
    (await recorder.frameBoundary()).unwrap();
    await writeFile(join(directory, `${label}.rhitape`), (await pending).unwrap().bytes);
    return result;
  }
  async function dispose() {
    await session?.dispose();
    kernel.dispose();
  }
  return { kernel, capture, dispose };
}
