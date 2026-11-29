import {
  BasicShadowMap,
  DirectionalLight,
  PCFShadowMap,
  PCFSoftShadowMap,
  VSMShadowMap,
} from 'three/src/Three.Core.js';
import { expect, it } from 'vitest';
import { directionalShadow } from '../shadow';

it('draws each r187 shadow map type with its r187 filter', () => {
  const light = new DirectionalLight();
  light.castShadow = true;
  const filter = (type: number) =>
    JSON.stringify(directionalShadow(light, { enabled: true, type } as never));
  expect(filter(PCFShadowMap)).not.toBe(filter(BasicShadowMap));
  // r187 removed PCFSoftShadowMap: it draws as PCFShadowMap.
  expect(filter(PCFSoftShadowMap)).toBe(filter(PCFShadowMap));
  expect(() => filter(VSMShadowMap)).toThrow(/VSMShadowMap requires native variance shadow maps/);
});
