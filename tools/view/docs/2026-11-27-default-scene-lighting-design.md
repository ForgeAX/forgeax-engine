# Default scene lighting

The viewport plugin mounts **Default scene lighting** when the active asset-pack
scene preview reports an available lighting owner. Scenes with authored lighting
keep their own lighting. The panel groups environment and directional key light
settings, and the switch and reset act on the current preview.

The Engine App calls the optional scene-preview hook after it instantiates the
asset and prepares a fallback camera. The interactive View host contributes a
DevKit owner for that hook. The owner manages temporary lights and environment
references through the existing preview refresh and close lifecycle. View reads
and updates the owner through `preview.lighting.get` and `preview.lighting.set`.

This implementation updates the panel and preset in the Harness design.
It uses both the built-in HDR environment and the mesh preview's directional key
light. The toolbar omits the entry when the preview cannot supply lighting.
A temporary camera frames the asset to 80% of the limiting viewport dimension
and uses SMAA. DevKit configures device pixel density up to 2× on its workspace
preview App and its inline resource preview Apps. Play and game entry points own
their own rendering configuration.

Browser acceptance covered live key-light strength, toggle and reset in the
wardrobe GLB, a standalone scene with the entry absent, and a 1274 × 1576 drawing
buffer for a 637 × 788 CSS-pixel viewport at device pixel ratio 2.
