import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const bootstrapSource = readFileSync(
  new URL('../tool-preview/bootstrap.ts', import.meta.url),
  'utf8',
);

describe('tool preview runtime contract', () => {
  it('captures one rendered frame after warmup and the live-resource snapshot', () => {
    const finalFrame = bootstrapSource.indexOf('if (frame === recipe.frames - 1)');
    const armed = bootstrapSource.indexOf('encodedCapture = attachment.captureFrame()', finalFrame);
    const snapshot = bootstrapSource.indexOf('attachment.frameBoundary()', armed);
    const rendered = bootstrapSource.indexOf(
      'stepToolPreviewFrame(app, recipe.deltaSeconds)',
      snapshot,
    );
    const finalized = bootstrapSource.indexOf(
      'const finalized = await attachment.frameBoundary()',
      rendered,
    );

    expect(finalFrame).toBeGreaterThan(-1);
    expect(armed).toBeGreaterThan(finalFrame);
    expect(snapshot).toBeGreaterThan(armed);
    expect(rendered).toBeGreaterThan(snapshot);
    expect(finalized).toBeGreaterThan(rendered);
  });

  it('requests replay features and limits from the recorded tape', () => {
    // requestReplayBackend derives the device request from the tape; its own tests cover that.
    expect(bootstrapSource).toContain('requestReplayBackend(parsed.value, gpu)');
    expect(bootstrapSource).toContain('openReplay(parsed.value, backend.value)');
  });

  it('publishes owner identity only after the recorded tape proves a subject draw', () => {
    expect(bootstrapSource).toContain('toolPreviewSubjectDrawn(resource.kind, drawCalls)');
    expect(bootstrapSource).toContain('material: 2');
    expect(bootstrapSource).toContain('mesh: 0');
    expect(bootstrapSource).toContain('observation: capture.resource.ownerFacts');
  });
});
