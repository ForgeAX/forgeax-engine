import type { App } from '@forgeax/engine/app';
import {
  buildFrameModel,
  decodeTape,
  openReplay,
  type ReplayBackend,
  type V7Tape,
} from '@forgeax/engine/rhi-debug';

export async function captureAndInspectFirstWork(
  app: App,
  createFreshBackend: (tape: V7Tape) => Promise<ReplayBackend>,
) {
  if (!app.rhiCapture) return undefined;
  const captured = await app.rhiCapture.captureFrame();
  if (!captured.ok) return captured;
  const tape = decodeTape(captured.value.bytes);
  if (!tape.ok) return tape;
  const model = buildFrameModel(tape.value);
  const firstWork = model.works[0];
  if (!firstWork) return undefined;

  const replay = await openReplay(tape.value, await createFreshBackend(tape.value));
  if (!replay.ok) return replay;
  try {
    return await replay.value.inspectWork(firstWork.workIndex, ['pipeline', 'bindings', 'pixels']);
  } finally {
    await replay.value.dispose();
  }
}
