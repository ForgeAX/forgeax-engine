import type { RendererOptions } from '@forgeax/engine-render';
import type { RhiCanvasTarget } from '@forgeax/engine-types/internal/rhi';
import { describe, expect, it } from 'vitest';
import { buildKernelCompatOptions } from '../createRenderer';

const canvas = { width: 320, height: 180 } as unknown as RhiCanvasTarget;

describe('RendererOptions projection', () => {
  it('forwards the requested output colour space to the kernel host', () => {
    const options = { outputColorSpace: 'display-p3' } satisfies RendererOptions;
    expect(buildKernelCompatOptions(canvas, options, undefined)).toMatchObject({
      outputColorSpace: 'display-p3',
      width: 320,
      height: 180,
    });
  });
});
