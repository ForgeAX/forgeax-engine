# `@forgeax/engine-geometry/skinning`

> [!IMPORTANT]
> Owner: skeletal binding, joint resolution and CPU four-influence vertex blending. This package is renderer-independent and is optional until a world contains a `Skin` component.

```ts
import { Skin, resolveSkinJoints, skinningPlugin } from '@forgeax/engine-geometry/skinning';

const plugins = [skinningPlugin()];

const binding = resolveSkinJoints(jointPaths, names, skinEntity);
if (!binding.ok) {
  // binding.error.code is the recovery key; keep the structured detail.
}
void [Skin, plugins];
```

| This package owns | Excluded concepts |
|:--|:--|
| `Skin`, `skinningPlugin`, joint path binding, skinning error union | Renderer lifecycle, animation playback, material or GPU policy |

`SkinError` is a closed union. It also owns the automatic Scene hook's
`SkinAssetUnresolvedError` and `SkinJointPathUnresolvedError`; Render returns
these original classes and Assets preserves them through rollback and Result.
 Use the `code`, `expected`, `hint`, and `detail` fields from [`src/errors.ts`](errors.ts) to recover.

Hosts that instantiate skinned scenes add `skinningPlugin()` to their World/App plugin list. The component remains optional and is not registered by renderer assembly. Load `Skin` and `resolveSkinJoints` from `@forgeax/engine-geometry/skinning`; no compatibility alias is provided.

Ordinary Scene assets may author `Skin.joints` as explicit entity references.
Scene remaps them per instance, and the post-spawn renderer hook preserves a
nonempty list, including multiple same-name rigs in one Scene. An empty list
uses the existing matching SkinAsset's joint-path resolution. Render extraction
still validates the skeleton, joint count and live propagated joint transforms
before publishing a palette; explicit references do not bypass those checks.

`compactSkinJoints(jointCount, meshes)` returns the joints that carry weight in any
mesh bound to a skin, in their original order, with an old-to-new index map.
`remapSkinJoints` rewrites a mesh's four-influence joint indices through it, and
`compactJointRows` keeps the matching inverse bind rows. Importers call these at
load time, so palette length and palette build work scale with weighted joints.
Skinned results are unchanged: the kept joints' matrices and the vertices' weighted
influences are the same values in the same order. Joint entities are not removed.

`skinVertexPosition` writes a caller-owned `Float64Array` XYZW from four joint
indices and weights plus a world-space palette. It retains influence order,
non-unit weight sums and zero-weight index validation. Picking rounds XYZ into
its Float32 vertex output; Render uses both XYZ and homogeneous projection to
form a conservative envelope. Neither query path normalizes the source weights.
Set `Skin.affinePoint` when the affine world palette already includes the mesh
world transform and the blended local XYZ should transform as a point. Render
and picking apply the mesh translation once, independent of the weight sum.
The default retains homogeneous world-palette behavior for glTF. Bounds
include the translation correction when a conservative envelope is available.
Affine-point bindings use mesh shadow casters, since one joint capsule cannot
encode an independently weighted translation.

Set `Skin.dualQuaternion` to blend joints as dual quaternions (Kavan et al.
2008), which keeps volume under twist where linear blending collapses to
`r·|cos(θ/2)|`. The palette producer calls `encodeDualQuaternionPalette` on
the finished linear palette; it rewrites each 16-float slot as
`[q, 0.5·(t,0)·q, (s,0,0,0), (0,0,0,-1)]` with unit rotation `q`, translation
`t` and uniform scale `s`. The trailing -1 marks the slot; an affine slot
always ends in 1. Every palette
reader (the Render kernel shaders, velocity and `skinVertexPosition`) tests
the marker on the slot it already loads, so the blend mode travels with the
palette and no per-draw flag exists. Influences are aligned to the first
influence's hemisphere, the blended rotation is normalized, and scale is the
weight-normalized mean. When any joint has shear, reflection or non-uniform
scale, the encoder returns that joint's index and leaves the palette linear;
the producer reports it. DQS bulges slightly at strongly bent joints (Kim and
Han 2014); per-vertex mixing is not provided.

Palette acquisition, cache lifetime and World reads remain with the consumer.
