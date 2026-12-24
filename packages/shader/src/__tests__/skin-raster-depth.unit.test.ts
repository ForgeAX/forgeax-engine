import { expect, it } from 'vitest';
import {
  buildCustomSurfaceSceneVelocityWgsl,
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
} from '../scene-velocity-source.js';

it.each([
  false,
  true,
])('keeps the color pass skinning order for velocity and depth (uniform palette %s)', (uniform) => {
  const builtIn = uniform ? SCENE_VELOCITY_SKINNED_UNIFORM_WGSL : SCENE_VELOCITY_SKINNED_WGSL;
  const custom = buildCustomSurfaceSceneVelocityWgsl({
    mode: 'skinned',
    useUniformPalette: uniform,
    extraVec4Count: 1,
    helperWgsl: '',
    hasPreviousHook: true,
    usesFrameTime: false,
  });
  for (const code of [builtIn, custom]) {
    expect(code).toContain(
      uniform ? 'var<uniform> u_curr_joints' : 'var<storage, read> u_curr_joints',
    );
    expect(code).toContain('let w = in.weights;');
    expect(code).not.toContain('in.weights /');
    for (const frame of ['curr', 'prev']) {
      const offset = frame === 'curr' ? 'u32(u_vel.skinBase.x) + ' : '';
      expect(code).toContain(`u_${frame}_joints[${offset}j0] * w.x`);
      expect(code).toContain(`let skin_dq_d = u_${frame}_joints[${offset}j3];`);
      expect(code).toContain(`${frame}Blended = skin_dq_matrix;`);
      expect(code).toContain(`${frame}Skin = u_vel.${frame}Model * affine;`);
      expect(code).toContain(
        `let ${frame}World = ${frame}Skin * ${code === builtIn ? 'localPos' : `${frame}LocalPos`};`,
      );
    }
    expect(code).toContain('out.position = u_vel.jitteredCurrViewProj * currWorld;');
    expect(code).toContain('out.clipDelta = currentClip - previousClip;');
  }
  const depth = custom.split('fn vs_scene_velocity_depth(')[1]?.split('return out;')[0];
  expect(depth).toContain('let currWorld = currSkin * currLocalPos;');
  expect(depth).not.toContain('prevSkin');
});
