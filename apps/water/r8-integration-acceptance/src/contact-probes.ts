import { defineComponent, type EntityHandle, type InputShapeOf, type SchemaOf, type World } from '@forgeax/engine/ecs';
import { Transform } from '@forgeax/engine/scene';
import { rotateWaterVector, type Vec3 } from '@forgeax/engine/water';

export const WaterContactProbeSet = defineComponent('WaterContactProbeSet', {
  enabled: { type: 'bool', default: true },
  body: { type: 'string', default: 'ocean' },
  centersM: { type: 'array<f32>' },
  radiiM: { type: 'array<f32>' },
  contactCoverage: { type: 'f32', default: 0.34 },
});

export type WaterContactProbeInput = Partial<InputShapeOf<SchemaOf<typeof WaterContactProbeSet>>>;

export interface DemoVisualContactRow {
  readonly contact: {
    readonly positionM: Vec3;
    readonly radiusM: number;
  };
}

export interface DemoVisualContactState {
  readonly contacts: readonly DemoVisualContactRow[];
}

export function sampleDemoVisualContacts(
  world: World,
  entity: EntityHandle,
): DemoVisualContactState {
  if (!world.hasComponent(entity, WaterContactProbeSet)) {
    return { contacts: [] };
  }
  const probes = world.get(entity, WaterContactProbeSet).unwrap();
  if (!probes.enabled) {
    return { contacts: [] };
  }
  const transform = world.hasComponent(entity, Transform)
    ? world.get(entity, Transform).unwrap()
    : undefined;
  const pos = transform?.pos ?? [0, 0, 0];
  const rot = transform?.quat ?? [0, 0, 0, 1];
  const contacts: DemoVisualContactRow[] = [];
  for (let i = 0; i < probes.radiiM.length; i++) {
    const radiusM = probes.radiiM[i] ?? 0;
    const local: Vec3 = [
      probes.centersM[i * 3] ?? 0,
      probes.centersM[i * 3 + 1] ?? 0,
      probes.centersM[i * 3 + 2] ?? 0,
    ];
    const rotated = rotateWaterVector(
      [rot[0] ?? 0, rot[1] ?? 0, rot[2] ?? 0, rot[3] ?? 1],
      local,
    );
    contacts.push({
      contact: {
        positionM: [
          (pos[0] ?? 0) + rotated[0],
          (pos[1] ?? 0) + rotated[1],
          (pos[2] ?? 0) + rotated[2],
        ],
        radiusM,
      },
    });
  }
  return { contacts };
}
