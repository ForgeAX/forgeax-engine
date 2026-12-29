import { World } from '@forgeax/engine-ecs';
import {
  DEFAULT_BROWSER_TARGET_CAPABILITIES,
  mountRenderPluginsSync,
  RenderPluginSlotRegistry,
} from '@forgeax/engine-render-kernel';
import { cloudsPlugin } from '@forgeax/engine-render-kernel/plugins/clouds';
import { oitPlugin } from '@forgeax/engine-render-kernel/plugins/oit';
import { waterSlwPlugin } from '@forgeax/engine-render-kernel/plugins/water-slw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOitSubsurfaceFeatureSyncer } from '../../bridge/feature-syncers';
import { getMediumSurfaceCompiler } from '../../bridge/medium-surface-registry';
import { getCloudHostDriverRegistration } from '../../cloud/host-registry';
import { cloudSyncPlugin } from '../../cloud/plugin';
import { Camera, TRANSPARENCY_WEIGHTED_BLENDED } from '../../components/camera';
import { glyphGeometryPlugin } from '../../glyph/index';
import { glyphTextGeometry } from '../../glyph-geometry';

const registries: RenderPluginSlotRegistry[] = [];

function makeSlots(): RenderPluginSlotRegistry {
  const s = new RenderPluginSlotRegistry();
  registries.push(s);
  return s;
}

afterEach(() => {
  while (registries.length > 0) {
    registries.pop()?.dispose();
  }
  vi.restoreAllMocks();
});

describe('render plugin companion wiring mount contract (Audit D)', () => {
  it('mounts cloudsPlugin + cloudSyncPlugin via mountRenderPluginsSync and cleans up on dispose', () => {
    const slots = makeSlots();
    expect(getCloudHostDriverRegistration()).toBeUndefined();
    expect(getMediumSurfaceCompiler()).toBeUndefined();

    mountRenderPluginsSync(
      slots,
      [cloudsPlugin, cloudSyncPlugin],
      DEFAULT_BROWSER_TARGET_CAPABILITIES,
    );
    expect(slots.has('clouds')).toBe(true);
    expect(slots.hasPlugin('forgeax.render.cloud-sync')).toBe(true);
    expect(getCloudHostDriverRegistration()).toBeDefined();
    expect(getMediumSurfaceCompiler()).toBeDefined();

    slots.dispose();
    expect(getCloudHostDriverRegistration()).toBeUndefined();
    expect(getMediumSurfaceCompiler()).toBeUndefined();
  });

  it('keeps cloud driver absent when only marker cloudsPlugin is mounted', () => {
    const slots = makeSlots();
    mountRenderPluginsSync(slots, [cloudsPlugin], DEFAULT_BROWSER_TARGET_CAPABILITIES);
    expect(slots.has('clouds')).toBe(true);
    expect(getCloudHostDriverRegistration()).toBeUndefined();
    expect(getMediumSurfaceCompiler()).toBeUndefined();
  });

  it('mounts oitPlugin, waterSlwPlugin, and glyphGeometryPlugin cleanly via mountRenderPluginsSync', () => {
    const slots = makeSlots();
    mountRenderPluginsSync(
      slots,
      [oitPlugin, waterSlwPlugin, glyphGeometryPlugin],
      DEFAULT_BROWSER_TARGET_CAPABILITIES,
    );
    expect(slots.get('oit')?.addStandardOitPasses).toBeTypeOf('function');
    expect(slots.get('water-slw')?.createShaders).toBeTypeOf('function');
    expect(slots.hasPlugin('forgeax.render.glyph-geometry')).toBe(true);

    const world = new World();
    expect(glyphTextGeometry(world, 999 as never)).toBeUndefined();
  });

  it('reports oitActive=false and subsurfaceActive=false and warns once when plugins are missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const world = new World();
    world.components.register(Camera);
    world.spawn({
      component: Camera,
      data: { fov: 1, aspect: 1, transparency: TRANSPARENCY_WEIGHTED_BLENDED },
    });

    const states: Array<{ oitActive: boolean; subsurfaceActive: boolean }> = [];
    const fakeBridge = {
      materialUse: {
        materialCount: 1,
        materials: () => [1],
        usersOfAnySlot: () => new Set([1]),
      },
      assets: {
        materialCache: {
          size: 1,
          read: () => ({
            isTransparent: true,
            oitEligible: true,
            oitIneligibleReason: undefined,
            asset: { domain: 'surface', passes: [] },
          }),
          collectSubsurfaceProfiles: () => [
            { key: 1, radiusPx: 4, profileRgb: [1, 0.4, 0.2], strength: 1 },
          ],
          retainHandles: () => {},
        },
      },
      syncSubsurfaceProfileSlots: () => {},
    };
    const syncer = createOitSubsurfaceFeatureSyncer(
      fakeBridge as never,
      () => ({ subsurface: undefined, oit: undefined, r16floatRenderable: true }),
      (st) => states.push(st),
    );
    syncer.sync({ world } as never);
    syncer.sync({ world } as never);
    expect(states).toHaveLength(2);
    expect(states[0]?.oitActive).toBe(false);
    expect(states[0]?.subsurfaceActive).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toContain('oitPlugin');
    expect(String(warn.mock.calls[1]?.[0])).toContain('sssPlugin');
  });
});
