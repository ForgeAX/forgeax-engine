import { expect, it } from 'vitest';
import * as THREE from '../index';

function centrePixel(canvas: HTMLCanvasElement): number[] {
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  const context = copy.getContext('2d', { willReadFrequently: true });
  if (context === null) throw new Error('2d context unavailable');
  context.drawImage(canvas, 0, 0);
  return [...context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data];
}

it('clears the canvas to the current clear colour without a render call', {
  timeout: 120000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const renderer = new THREE.WebGPURenderer({ canvas, alpha: false });
  try {
    await renderer.init();
    renderer.setSize(64, 64, false);
    renderer.setClearColor(0xff0000, 1);
    renderer.clear();
    expect(centrePixel(canvas)).toEqual([255, 0, 0, 255]);
    // A second clear replaces the first, so the surface is written each time.
    renderer.setClearColor(0x00ff00, 1);
    renderer.clear();
    expect(centrePixel(canvas)).toEqual([0, 255, 0, 255]);
  } finally {
    renderer.dispose();
  }
});
