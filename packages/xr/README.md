# `@forgeax/engine-xr`

Vendor-neutral OpenXR 1.1 Full-Space ECS core for ForgeAX.

- **Vendor-neutral core**: Exposes only OpenXR/XR contracts and capability gates. Vendor loaders, Android build flavors, and commercial SDK bridges live outside this package.
- **Zero-allocation binary frame transport**: `FXR1` (runtime -> JS) and `FXS1` (JS -> runtime) fixed-layout codecs reuse pre-allocated buffers.
- **ECS-first surface**: `XrOrigin`, `XrHead`, `XrController`, `XrHand`, `XrUiPanel`, `XR_SESSION_RESOURCE_KEY`, `XR_FRAME_RESOURCE_KEY`, and `createXrPlugin`.
- **Spatial UI ray bridge**: `intersectRayXrUiPanel` projects 3D controller/hand rays onto oriented `XrUiPanel` rectangles in logical pixel space for `@forgeax/engine/ui-blitz`.
- **Tier 1 verification**: `MockXrTransport` provides deterministic 6DoF trajectory replay, `frameToken` fencing checks, and closed `XrErrorCode` failure paths without physical hardware.
