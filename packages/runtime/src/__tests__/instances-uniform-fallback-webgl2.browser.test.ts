import { expect, it } from 'vitest';
import { createRenderer } from '../createRenderer';
import {
  expectInstanceGridPixels,
  INSTANCE_GRID_SIZE,
  renderInstanceGrid,
} from './instance-grid.fixture';

// WebGL2 has no storage buffers, so instance matrices take the uniform-page route. 12 x 12
// crosses the 128-instance page.
it.each([
  { grid: 8, sceneDirect: true },
  { grid: 12, sceneDirect: true },
  { grid: 8, sceneDirect: false },
  { grid: 12, sceneDirect: false },
])('renders $grid x $grid instances on WebGL2 with sceneDirect=$sceneDirect', {
  timeout: 120_000,
}, async ({ grid, sceneDirect }) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = INSTANCE_GRID_SIZE;
  document.body.append(canvas);
  const renderer = (await createRenderer(canvas, { renderBackend: 'webgl2' })).unwrap();
  try {
    expect(renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
    expect(renderer.inspect().capabilities.storageBuffer).toBe(false);
    expectInstanceGridPixels(await renderInstanceGrid(renderer, grid, sceneDirect), grid);
  } finally {
    await renderer.dispose();
    canvas.remove();
  }
});
