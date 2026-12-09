import { expect, it } from 'vitest';
import { createKernelJournalRecorder } from '../recorder/kernel-journal';

it('returns the journal of the frame between two boundaries after arming', async () => {
  let frame = 0;
  const recorder = createKernelJournalRecorder(() => ({
    ok: true,
    bytes: new Uint8Array([frame]),
  }));
  // A boundary with no armed capture changes nothing.
  (await recorder.frameBoundary()).unwrap();
  expect(recorder.isRecordingCapture(recorder.captureGeneration)).toBe(false);

  const pending = recorder.captureFrame();
  const generation = recorder.captureGeneration;
  (await recorder.frameBoundary()).unwrap();
  expect(recorder.isRecordingCapture(generation)).toBe(true);
  frame = 7;
  (await recorder.frameBoundary()).unwrap();
  const captured = (await pending).unwrap();
  expect([...captured.bytes]).toEqual([7]);
  expect(captured.byteLength).toBe(1);
  expect(captured.digest).toMatch(/^sha256:/);
  expect([...captured.chunks(1)].map((chunk) => chunk.offset)).toEqual([0]);
  expect(recorder.isRecordingCapture(generation)).toBe(false);
});

it('refuses a second capture while one is active and reports why a journal is missing', async () => {
  const recorder = createKernelJournalRecorder(() => ({ ok: false, reason: 'over budget' }));
  const pending = recorder.captureFrame();
  const busy = await recorder.captureFrame();
  expect(busy.ok ? undefined : busy.error.code).toBe('capture-busy');
  (await recorder.frameBoundary()).unwrap();
  (await recorder.frameBoundary()).unwrap();
  const failed = await pending;
  expect(failed.ok ? undefined : failed.error.code).toBe('capture-unavailable');
  expect(failed.ok ? undefined : JSON.stringify(failed.error)).toContain('over budget');
});

it('ends an active capture when the device is lost', async () => {
  const recorder = createKernelJournalRecorder(() => ({ ok: true, bytes: new Uint8Array(1) }));
  const pending = recorder.captureFrame();
  recorder.deviceLost();
  const failed = await pending;
  expect(failed.ok ? undefined : failed.error.code).toBe('capture-unavailable');
});

it('closes a multi-frame capture after that many frames', async () => {
  let frame = 0;
  const recorder = createKernelJournalRecorder(() => ({
    ok: true,
    bytes: new Uint8Array([frame]),
  }));
  const pending = recorder.captureFrames?.(3);
  for (frame = 0; frame < 3; frame++) (await recorder.frameBoundary()).unwrap();
  expect(recorder.isRecordingCapture(recorder.captureGeneration)).toBe(true);
  frame = 9;
  (await recorder.frameBoundary()).unwrap();
  expect([...((await pending)?.unwrap().bytes ?? [])]).toEqual([9]);
});
