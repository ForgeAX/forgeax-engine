import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
import { Transform } from '../components/transform';

export const PathParameterization = { uniform: 0, centripetal: 1, chordal: 2 } as const;
export const PathAxis = {
  positiveX: 0,
  negativeX: 1,
  positiveY: 2,
  negativeY: 3,
  positiveZ: 4,
  negativeZ: 5,
} as const;

/** Authored through an ordinary SceneAsset; points are local XYZ triples. */
export const Path = defineComponent(
  'Path',
  {
    points: { type: 'array<f32>', default: new Float32Array(0) },
    closed: { type: 'bool', default: false },
    parameterization: {
      type: 'enum',
      default: PathParameterization.centripetal,
      labels: PathParameterization,
    },
    subdivisions: { type: 'u32', default: 2048 },
    up: { type: 'array<f32, 3>', default: new Float32Array([0, 1, 0]) },
  },
  { requires: [Transform] },
);
export type PathDefinition = ShapeOf<SchemaOf<typeof Path>>;
