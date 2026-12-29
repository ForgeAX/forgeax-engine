import {
  bakeClothSurface,
  createBoxGeometry,
  createSphereGeometry,
} from '@forgeax/engine/geometry';
import { quat } from '@forgeax/engine/math';
import { model, sel } from '@forgeax/engine/modeling/edit';
import { definePack, gpuTextureOutputs } from '@forgeax/engine/pack/source';
import {
  Collider,
  ColliderShapeValue,
  Deformable,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '@forgeax/engine/render';
import { Cloth, Name, Transform } from '@forgeax/engine/scene';
import { ok, type MeshAsset, type SceneAsset } from '@forgeax/engine/types';
import { skirtGuid, skirtPackage } from '../src/skirt-ids';
import {
  buildBodyProfiles,
  FIT_CAPSULES,
  fitCapsuleRest,
  fitCapsuleRestQuat,
  CLOTH_CONTACT_SKIN,
  CLOTH_SURFACE_RADIUS,
  GROIN_Y,
  HEAD,
  LEG_X,
  type RingProfile,
} from '../src/skirt-wear-body';
import {
  buildSkirtTopology,
  CONTROL_GEARS,
  controlResolution,
  fabricGeneratorValues,
  fabricMaterialValues,
  SKIRT_BASE_MASS,
  SKIRT_SHAPES,
  type SkirtShapeSpec,
  skirtDisplayProfiles,
  skirtFabricById,
  skirtTextureById,
} from '../src/skirt-wear-spec';

const SHEER_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

const FABRIC_TEXTURE_SIZE = 512;
// Modeling loft writes physical meter UVs, so weave tiling stays physically consistent across skirt lengths.
const FABRIC_UV_TRANSFORM = { scale: [3.2, 3.6] as [number, number] };

function rgba(hex: number): [number, number, number, number] {
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255, 1];
}

function loftMesh(profiles: readonly RingProfile[], caps: boolean, tag: string): MeshAsset {
  const m = model();
  m.loft({
    profiles: profiles.map((ring) => ring.map(([x, y, z]) => [x, y, z] as [number, number, number])),
    caps,
    match: 'index',
    tag,
  });
  return m.toMesh({ normals: { mode: 'smooth' } }).unwrap().mesh;
}

function sculptMannequinHead(): MeshAsset {
  const m = model();
  m.box({ size: [0.19, 0.23, 0.21], tag: 'head' });
  m.subdivide(sel.all(), { levels: 2 });
  m.spherize(sel.all(), { factor: 0.82, radii: [0.096, 0.118, 0.104] });
  m.uv.project({ mode: 'box', scale: 1 });
  return m.toMesh({ normals: { mode: 'smooth' } }).unwrap().mesh;
}

function buildSkirtDisplayMesh(spec: SkirtShapeSpec): MeshAsset {
  return loftMesh(skirtDisplayProfiles({ ...spec, waistY: 1.12 }), false, `skirt-${spec.id}`);
}

function clothMaterial(sheer: boolean) {
  const defaults = fabricMaterialValues(skirtFabricById(sheer ? 'chiffon' : 'twill'));
  return Materials.surface({
    shadingModel: 'cloth',
    baseColor: [...defaults.baseColor],
    baseColorTexture: {
      texture: skirtGuid('gpu-texture/fabric/albedo'),
      sampler: skirtGuid('sampler/cloth'),
      coordinates: { transform: FABRIC_UV_TRANSFORM },
    },
    normalTexture: {
      texture: skirtGuid('gpu-texture/fabric/normal'),
      sampler: skirtGuid('sampler/cloth'),
      coordinates: { transform: FABRIC_UV_TRANSFORM },
    },
    roughness: defaults.roughness,
    metallic: 0,
    clothWeight: defaults.clothWeight,
    sheenColor: [...defaults.sheenColor],
    sheenRoughness: defaults.sheenRoughness,
    ...(sheer ? { queue: 3000 } : {}),
    renderState: {
      cullMode: 'none',
      ...(sheer ? { depthWriteEnabled: false, blend: SHEER_BLEND } : {}),
    },
  });
}

const eye: [number, number, number] = [1.75, 1.38, 3.25];
// Pack rebuild token: control-gears-10. Compact 8-capsule oriented PhysicsAsset-style body rig.

export default definePack({
  schemaVersion: '2.0.0',
  packageId: skirtPackage,
  name: 'Skirt wear',
  sceneComponents: [
    Name,
    Transform,
    Cloth,
    Deformable,
    RigidBody,
    Collider,
    MeshFilter,
    MeshRenderer,
    DirectionalLight,
    Skylight,
    Camera,
  ],
  build() {
    const body = buildBodyProfiles(26, 18, 14);
    const torsoMesh = loftMesh(body.torso, true, 'torso');
    const legMesh = loftMesh(body.leg, true, 'leg');
    const headMesh = sculptMannequinHead();
    const bodyHits: Record<
      string,
      {
        components: {
          Name: { value: string };
          Transform: {
            pos: [number, number, number];
            quat: [number, number, number, number];
          };
          RigidBody: { type: typeof RigidBodyTypeValue.kinematic; canSleep: false };
          Collider: {
            shape: typeof ColliderShapeValue.capsule;
            radius: number;
            halfHeight: number;
            friction: number;
            restitution: number;
          };
        };
      }
    > = {};
    for (const cap of FIT_CAPSULES) {
      const pos = fitCapsuleRest(cap);
      const rot = fitCapsuleRestQuat(cap);
      bodyHits[`hit-${cap.id}`] = {
        components: {
          Name: { value: `hit-${cap.id}` },
          Transform: { pos: [pos[0], pos[1], pos[2]], quat: [rot[0], rot[1], rot[2], rot[3]] },
          RigidBody: { type: RigidBodyTypeValue.kinematic, canSleep: false },
          Collider: {
            shape: ColliderShapeValue.capsule,
            radius: cap.radius,
            halfHeight: cap.halfHeight,
            friction: 0.62,
            restitution: 0.02,
          },
        },
      };
    }
    const initialFabric = skirtFabricById('chiffon');
    const initialTexture = skirtTextureById(initialFabric.texture);

    const assets: Record<string, unknown> = {
      // Procedural GPU fabric texture generator (zero external image files).
      ...gpuTextureOutputs(skirtPackage, 'fabric', {
        values: fabricGeneratorValues(initialTexture),
        inputs: {},
        transient: {},
        outputs: {
          albedo: {
            shape: {
              viewDimension: '2d',
              extent: { width: FABRIC_TEXTURE_SIZE, height: FABRIC_TEXTURE_SIZE },
            },
            format: 'rgba8unorm-srgb',
            colorSpace: 'srgb',
            mips: { kind: 'generate' },
          },
          normal: {
            shape: {
              viewDimension: '2d',
              extent: { width: FABRIC_TEXTURE_SIZE, height: FABRIC_TEXTURE_SIZE },
            },
            format: 'rgba8unorm',
            colorSpace: 'linear',
            mips: { kind: 'generate' },
          },
        },
        passes: [
          {
            kind: 'raster',
            program: { module: 'hello_skirt_wear::fabric_texture', fragmentEntry: 'fabricSurface' },
            reads: {},
            writes: ['albedo', 'normal'],
          },
        ],
      }),
      'sampler/cloth': {
        kind: 'sampler',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        addressModeW: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 8,
      },
      // Two structural cloth material roots (sheer vs opaque); fabric parameters update live at runtime.
      'material/skirt-sheer': clothMaterial(true),
      'material/skirt-opaque': clothMaterial(false),
      'mesh/torso-view': torsoMesh,
      'mesh/leg-view': legMesh,
      'mesh/head': headMesh,
      'mesh/ground': createBoxGeometry(12, 0.16, 12).unwrap(),
      'mesh/ball': createSphereGeometry(1, 16, 12).unwrap(),
      'material/skin': Materials.standard({
        baseColor: Materials.srgb([...rgba(0xd8a88c)]),
        roughness: 0.72,
        metallic: 0,
      }),
      'material/ground': Materials.standard({
        baseColor: Materials.srgb([...rgba(0x1c2c34)]),
        roughness: 0.92,
        metallic: 0,
      }),
      'material/ball': Materials.standard({
        baseColor: Materials.srgb([...rgba(0xf8fafc)]),
        roughness: 0.45,
        metallic: 0.08,
      }),
    };

    // One lofted high-res display mesh per shape; Full / 1/2 / 1/4 bind that same mesh to different control shells.
    for (const shape of SKIRT_SHAPES) {
      const displayMesh = buildSkirtDisplayMesh(shape);
      const meshKey = `mesh/${shape.id}`;
      const meshGuid = skirtGuid(meshKey);
      assets[meshKey] = displayMesh;
      for (const gear of CONTROL_GEARS) {
        const topo = buildSkirtTopology({
          ...shape,
          ...controlResolution(shape, gear),
          waistY: 1.12,
        });
        const suffix = gear === 'full' ? '' : `-${gear}`;
        const baked = bakeClothSurface(
          meshGuid,
          displayMesh,
          Array.from(topo.vertices),
          Array.from(topo.indices),
          {
            // One-switch proxy binding: coarse gears automatically enable shell + nearest + 5-tri metaball blend.
            proxy: gear === 'full' ? { influences: 1 } : true,
            pinnedNodes: topo.pinned,
            edges: Array.from(topo.structEdges),
            bendEdges: Array.from(topo.bendEdges),
            physics: {
              stretch: {
                naturalFrequency: initialFabric.edgeHz,
                dampingRatio: initialFabric.damp,
              },
              bend: {
                naturalFrequency: Math.max(0.05, initialFabric.bendHz),
                dampingRatio: initialFabric.damp,
              },
              particleMass: SKIRT_BASE_MASS / topo.numParticles,
              particleRadius: 0.01,
              linearDamping: 0.62,
              friction: 0.62,
              restitution: 0.16,
              selfContacts: false,
              tensionOnly: true,
              oriented: false,
              surfaceRadius: CLOTH_SURFACE_RADIUS,
              contactSkin: CLOTH_CONTACT_SKIN,
              additionalIterations: 2,
            },
          },
        );
        if (!baked.ok) throw baked.error;
        assets[`cloth/${shape.id}${suffix}`] = baked.value;
      }
    }

    const scene: SceneAsset = {
      kind: 'scene',
      entities: {
        skirt: {
          components: {
            Name: { value: 'skirt' },
            Transform: { pos: [0, 0, 0] },
            MeshFilter: { assetHandle: skirtGuid('mesh/pleat') },
            MeshRenderer: { materials: [skirtGuid('material/skirt-sheer')] },
            Cloth: { asset: skirtGuid('cloth/pleat') },
            Deformable: { enabled: true, useAssetPins: true },
          },
        },
        torso: {
          components: {
            Name: { value: 'torso' },
            Transform: { pos: [0, 0, 0] },
            MeshFilter: { assetHandle: skirtGuid('mesh/torso-view') },
            MeshRenderer: { materials: [skirtGuid('material/skin')] },
          },
        },
        ...bodyHits,
        left: {
          components: {
            Name: { value: 'left' },
            Transform: { pos: [-LEG_X, GROIN_Y, 0] },
            MeshFilter: { assetHandle: skirtGuid('mesh/leg-view') },
            MeshRenderer: { materials: [skirtGuid('material/skin')] },
          },
        },
        right: {
          components: {
            Name: { value: 'right' },
            Transform: { pos: [LEG_X, GROIN_Y, 0] },
            MeshFilter: { assetHandle: skirtGuid('mesh/leg-view') },
            MeshRenderer: { materials: [skirtGuid('material/skin')] },
          },
        },
        head: {
          components: {
            Name: { value: 'head' },
            Transform: { pos: [0, HEAD.y, HEAD.z] },
            MeshFilter: { assetHandle: skirtGuid('mesh/head') },
            MeshRenderer: { materials: [skirtGuid('material/skin')] },
            RigidBody: { type: RigidBodyTypeValue.kinematic, canSleep: false },
            Collider: {
              shape: ColliderShapeValue.sphere,
              radius: HEAD.radius,
              friction: 0.4,
              restitution: 0,
            },
          },
        },
        ground: {
          components: {
            Name: { value: 'ground' },
            Transform: { pos: [0, -0.08, 0] },
            MeshFilter: { assetHandle: skirtGuid('mesh/ground') },
            MeshRenderer: { materials: [skirtGuid('material/ground')] },
            Collider: {
              shape: ColliderShapeValue.cuboid,
              halfExtents: [6, 0.08, 6],
              friction: 0.7,
              restitution: 0.15,
            },
          },
        },
        sun: {
          components: {
            DirectionalLight: {
              direction: [-0.48, -0.72, -0.5],
              color: [...rgba(0xfff5e8).slice(0, 3)],
              intensity: 2.2,
              castShadow: true,
              shadowDistance: 8,
              mapSize: 1024,
              shadowIntensity: 0.75,
            },
          },
        },
        rim: {
          components: {
            DirectionalLight: {
              direction: [0.45, -0.4, 0.8],
              color: [...rgba(0xadd6f2).slice(0, 3)],
              intensity: 0.55,
            },
          },
        },
        fill: {
          components: {
            DirectionalLight: {
              direction: [0.68, -0.35, -0.64],
              color: [...rgba(0xc2d8f8).slice(0, 3)],
              intensity: 0.35,
            },
          },
        },
        sky: {
          components: {
            Skylight: {
              color: [0.78, 0.85, 0.95],
              intensity: 0.32,
            },
          },
        },
        camera: {
          components: {
            Name: { value: 'camera' },
            Transform: {
              pos: eye,
              quat: Array.from(quat.fromLookAt(quat.create(), eye, [0, 0.96, 0], [0, 1, 0])),
            },
            Camera: {
              ...perspective({ fov: (38 * Math.PI) / 180, aspect: 16 / 9, near: 0.05, far: 40 }),
              clearColor: [...rgba(0x233640)],
              transparency: TRANSPARENCY_WEIGHTED_BLENDED,
            },
          },
        },
      },
    };
    assets.scene = scene;
    return ok(assets as never);
  },
});
