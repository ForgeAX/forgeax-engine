import * as THREE from '@forgeax/engine/three';
import { AfterimagePass } from '@forgeax/engine/three/addons/postprocessing/AfterimagePass.js';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import type { Pass } from '@forgeax/engine/three/addons/postprocessing/Pass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { SMAAPass } from '@forgeax/engine/three/addons/postprocessing/SMAAPass.js';
import { expect, it } from 'vitest';

const deadlineMs = 120_000;

/**
 * Afterimage and SMAA create DOM images, so they run only in a browser. Like
 * the Dawn gate, this covers that r187's passes compile and run frame after
 * frame; their pixels are r187's own programs.
 */
it.each([
  ['AfterimagePass', () => new AfterimagePass(0.9)],
  ['SMAAPass', () => new SMAAPass()],
] as [string, () => Pass][])(
  'runs r187 %s as written in a browser',
  { timeout: deadlineMs },
  async (_name, make) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    document.body.append(canvas);
    const renderer = new THREE.WebGLRenderer({ canvas });
    renderer.setSize(64, 64, false);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 50);
    camera.position.z = 3;
    const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    scene.add(box, new THREE.DirectionalLight(0xffffff, 2));
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(make());
    composer.addPass(new OutputPass());
    try {
      await renderer.init();
      // Device startup and SMAA lookup image decoding can outlast 60 timer ticks on CI.
      // Drive the ordinary composer until it submits a native draw, then run the full sequence.
      const startup = AbortSignal.timeout(deadlineMs);
      while (renderer.info.render.calls === 0) {
        startup.throwIfAborted();
        composer.render();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The default direct renderer exposes completion through inspect().receipt.
      let previous = renderer.inspect().receipt;
      for (let frame = 0; frame < 60; frame++) {
        box.rotation.y = frame * 0.05;
        const deadline = performance.now() + 20_000;
        for (;;) {
          startup.throwIfAborted();
          composer.render();
          const receipt = renderer.inspect().receipt;
          if (receipt && receipt !== previous) {
            previous = receipt;
            const completed = await receipt.completed;
            if (!completed.ok) throw completed.error;
            if (receipt.presentation === 'ready' && renderer.info.render.calls > 0) break;
            if (receipt.preparationCompleted) {
              const prepared = await receipt.preparationCompleted;
              if (!prepared.ok) throw prepared.error;
            }
          }
          if (performance.now() >= deadline)
            throw new Error(
              `Composer frame ${frame} did not draw: ${JSON.stringify(receipt?.presentationPendingReason)}`,
            );
          await new Promise(requestAnimationFrame);
        }
      }
      expect(renderer.info.render.calls).toBeGreaterThan(0);
    } finally {
      for (const pass of composer.passes) pass.dispose();
      composer.dispose();
      box.geometry.dispose();
      box.material.dispose();
      await renderer.dispose();
      canvas.remove();
    }
  },
);
