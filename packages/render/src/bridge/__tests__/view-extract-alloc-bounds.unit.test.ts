import { World } from '@forgeax/engine-ecs';
import {
  DirectionalShadowFilterChoice,
  DirectionalShadowFilterValue,
} from '@forgeax/engine-render-kernel';
import {
  ChildOf,
  GlobalTransform,
  projectHierarchy,
  propagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight, MotionBlur, PointLight, SpotLight } from '../../components/index';
import { resolveVisibility } from '../../components/visibility';
import { extractWorldViewToKernel } from '../view-extract';

describe('view-extract authoritative parity & empty-visibility contract', () => {
  it('matches matrix fallback for identity Transform + non-zero GlobalTransform on root PointLight', () => {
    const world = new World();
    world.spawn({
      component: Camera,
      data: perspective({ fov: 1, aspect: 1.5, near: 0.1, far: 200 }),
    });
    const pt = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: GlobalTransform,
          data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 8, 9, 1]) },
        },
        { component: PointLight, data: { color: [1, 1, 1], intensity: 2, range: 10 } },
      )
      .unwrap();
    const view = extractWorldViewToKernel(world, { width: 320, height: 180 });
    const light = view.lights.find((l) => l.kind === 'point');
    expect(light?.position).toEqual([7, 8, 9]);
    expect(light?.color).toEqual([1, 1, 1]);
    expect(view.lightEntities?.[0]).toBe(Number(pt));
  });

  it('keeps authoritative builders for rotated zero-dir lights, explicit-dir lights, inactive MotionBlur, and parented lights', () => {
    const world = new World();
    world.spawn(
      {
        component: Camera,
        data: perspective({ fov: 1, aspect: 1.5, near: 0.1, far: 200 }),
      },
      {
        component: MotionBlur,
        data: { shutterAngle: 0, maxRadiusPixels: 8, sampleCount: 4, targetFps: 60 },
      },
    );
    const halfSqrt2 = Math.SQRT1_2;
    const parent = world.spawn({ component: Transform, data: { pos: [5, 0, 0] } }).unwrap();
    world.spawn(
      { component: Transform, data: { pos: [0, 10, 0], quat: [-halfSqrt2, 0, 0, halfSqrt2] } },
      {
        component: DirectionalLight,
        data: {
          direction: [0, 0, 0],
          color: [1, 1, 1],
          useTemperature: true,
          temperature: 5000,
          intensity: 3,
          shadowFilter: DirectionalShadowFilterChoice.auto,
        },
      },
    );
    world.spawn(
      { component: Transform, data: { pos: [0, 5, 0], quat: [-halfSqrt2, 0, 0, halfSqrt2] } },
      {
        component: DirectionalLight,
        data: {
          direction: [0, -2, 0],
          color: [1, 1, 1],
          useTemperature: false,
          intensity: 1,
          shadowFilter: DirectionalShadowFilterChoice.pcfVogel,
        },
      },
    );
    world.spawn(
      { component: Transform, data: { pos: [1, 2, 3], quat: [0, 0, halfSqrt2, halfSqrt2] } },
      { component: ChildOf, data: { parent } },
      {
        component: PointLight,
        data: { color: [1, 0.5, 0.25], intensity: 4, range: 12, sourceLength: 2 },
      },
    );
    world.spawn(
      { component: Transform, data: { pos: [0, 4, 0], quat: [-halfSqrt2, 0, 0, halfSqrt2] } },
      {
        component: SpotLight,
        data: {
          direction: [0, 0, 0],
          color: [0.8, 0.9, 1],
          intensity: 5,
          range: 20,
          sourceLength: 1,
        },
      },
    );
    propagateTransforms(world);

    const autoView = extractWorldViewToKernel(world, {
      width: 320,
      height: 180,
      defaultDirectionalShadowFilter: 'pcfMobile3',
    });
    expect(autoView.camera.motionBlur).toBeUndefined();
    const dirs = autoView.lights.filter((l) => l.kind === 'directional');
    const pt = autoView.lights.find((l) => l.kind === 'point');
    const sp = autoView.lights.find((l) => l.kind === 'spot');
    expect(dirs[0]?.shadowFilter).toBe(DirectionalShadowFilterValue.pcfMobile3);
    expect(dirs[0]?.direction?.[1] ?? 0).toBeCloseTo(-1, 4);
    expect(dirs[1]?.shadowFilter).toBe(DirectionalShadowFilterValue.pcfVogel);
    expect(dirs[1]?.direction).toEqual([0, -1, 0]);
    expect(dirs[1]?.color).toEqual([1, 1, 1]);
    expect(pt?.position).toEqual([6, 2, 3]);
    expect(pt?.sourceHalfAxis?.[0] ?? 0).toBeCloseTo(-1, 4);
    expect(sp?.direction?.[1] ?? 0).toBeCloseTo(-1, 4);
    expect(sp?.sourceHalfAxis?.[1] ?? 0).toBeCloseTo(-0.5, 4);
  });

  it('preserves empty visibility own-property spread, destructuring, no leaked world field, and lazy hierarchy updates', () => {
    const world = new World();
    const a = world.spawn({ component: Transform, data: { pos: [0, 0, 0] } }).unwrap();
    const b = world.spawn({ component: Transform, data: { pos: [1, 0, 0] } }).unwrap();

    const vis = resolveVisibility(world);
    expect(Object.keys(vis)).toEqual([
      'diagnostics',
      'hasAnyIntent',
      'hasAnyHiddenIntent',
      'get',
      'effective',
    ]);
    expect('world' in vis).toBe(false);
    expect('hierarchy' in vis).toBe(false);

    const spread = { ...vis };
    expect(spread.hasAnyIntent).toBe(false);
    expect(spread.hasAnyHiddenIntent).toBe(false);
    expect(spread.get(a)).toBeUndefined();
    expect(spread.effective(a)).toBe('visible');
    expect(spread.diagnostics).toEqual([]);

    const { get, effective } = vis;
    expect(get(a)).toBeUndefined();
    expect(effective(a)).toBe('visible');

    const diagDesc = Object.getOwnPropertyDescriptor(vis, 'diagnostics');
    expect(typeof diagDesc?.get).toBe('function');
    expect(diagDesc?.enumerable).toBe(true);

    // Hierarchy change after resolveVisibility must still be observed lazily via diagnostics.
    const beforeDiags = vis.diagnostics;
    world.addComponent(a, { component: ChildOf, data: { parent: b } }).unwrap();
    const afterDiags = vis.diagnostics;
    expect(afterDiags).toBe(projectHierarchy(world).diagnostics);
    expect(afterDiags).not.toBe(beforeDiags);
    expect(afterDiags).toEqual([]);

    // Explicit hierarchy argument keeps returning its own diagnostics.
    const explicit = resolveVisibility(world, {
      diagnostics: [],
      getParent: () => undefined,
    } as never);
    expect(explicit.diagnostics).toEqual([]);
  });
});
