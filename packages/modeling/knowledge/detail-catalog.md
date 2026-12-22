# Choosing how to build a small feature

Check the nearest game camera, then move away. A bolt that breaks the silhouette
needs a different representation from a screw head seen only on a flat panel.

| Feature | Try first | Inspect after the edit |
|:--|:--|:--|
| Fastener or hinge that sticks out | Adapt a [hardware builder](../examples/local-hardware.ts) and repeat it with `arrayGeometry`. | Check the seats and clearance when the pitch or count changes. |
| Groove or panel joint | Use `cutPanelLine` for a groove. For moving panels, leave a real gap and use `measureShutLines`. | Check reflections along the cut and the gap through the motion. |
| Hole or vent | Cut the opening with [booleans](../examples/panel/) if the interior is visible. Compare an [opacity cutout](../examples/thin-vent/) at a distance. | Compare the silhouette at grazing angles and check shadows. |
| Embossing, recessed text or small ribs | Bake the detail onto the [low mesh](../examples/armor-bake/). | Inspect missed rays by group and the normal map along seams. |
| Repeating trim or flat colour | Map an atlas strip with `m.uv.trim` or a palette region with `m.uv.swatch`. | Compare checker size along the strip and sample a distant mip. |
| Spring or cable | Sweep a profile along a path as in the [suspension](../examples/suspension/). | Change the span and check both attachments. |

Import `arrayGeometry`, `cutPanelLine` and `measureShutLines` from
`@forgeax/engine/modeling/recipes`. Read `assetStats` on the exported parts
before and after changing a representation. The vertex and buffer counts include
splits from UVs and normals. Count any new texture separately with `textureBytes`.

## Edge treatment

A real hard edge is slightly rounded; the highlight on that radius is what reads as "metal" or
"moulded". Weigh, in order of cost:

- `bevel(edges, { width, segments })`: a flat chamfer at `segments: 1`, a tangent round for
  more. Use width around a millimetre to a few millimetres on a part metres across; keep
  widths consistent across a model, since mixed radii read as sloppy. Corners where three or
  four selected edges meet get a patched `corner` automatically. Interior edges only;
  widths past the adjacent faces are clamped with a warning. Tag/label what you bevel so a
  later pass can select the strips (`role` `bevel`, `corner`).
  Where a design does want mixed radii (a heavy outer rim, fine inner edges, a size gradient
  along a row of teeth), pass `width` as a list of `{ edges, width }` entries in one call
  rather than several calls: one call keeps each corner a single patch, and the first entry
  holding an edge wins, so order entries from specific to general. Change the width at a
  sharp corner; along a smooth rim the step shows as a kink and very different widths
  meeting at a shallow corner clamp.
- Use `m.attributes(edges, { sharp: true })` for a hard shading boundary. Use
  `m.attributes(edges, { crease: 0.5 })` for a crease that softens under subdivision.
  [Support loops](../reference/detail.md) add geometry when the silhouette needs it.
